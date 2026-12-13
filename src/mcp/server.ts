/**
 * Octo MCP adapter.
 *
 * Exposes the workspace surface as MCP tools so an agent can drive Octo with the
 * same token a human or script would use: an account-wide key
 * (`octo_live_acc_`) manages every workspace the principal belongs to, while a
 * workspace-scoped key (`octo_live_ws_`) is confined to its own workspace by the
 * server. The adapter adds no policy of its own — it forwards to the API and
 * reports what the API decided.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  buildPhoenixPromptVersionData,
  type PhoenixModelProvider,
  type PhoenixPromptMessage,
  type PhoenixTemplateFormat,
} from '../lib/phoenix-prompts';
import { OctoApi } from './client';

type ToolCallResult = {
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
};

function asText(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function asError(error: unknown): {
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
} {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/** Explicit allowlist of MCP surface groups selectable via `/mcp?surfaces=...`. */
export const MCP_SURFACES = [
  'workspaces',
  'keys',
  'sql',
  'files',
  'rag',
  'graph',
  'ledger',
  'analytics',
  'ops',
  'traces',
  'ux',
] as const;

export type McpSurface = (typeof MCP_SURFACES)[number];
export type McpMode = 'full' | 'thin';

export interface OctoMcpServerOptions {
  mode?: McpMode;
  surfaces?: readonly McpSurface[];
}

export type ParsedMcpQueryResult =
  | { ok: true; mode: McpMode; surfaces?: McpSurface[] }
  | { ok: false; status: 400; error: string };

const MCP_SURFACE_SET = new Set<string>(MCP_SURFACES);

/**
 * Validates `/mcp` query parameters (`mode` and `surfaces`) fail-closed before
 * constructing an MCP server.
 */
export function parseMcpQueryParams(searchParams: URLSearchParams): ParsedMcpQueryResult {
  const modeValues = searchParams.getAll('mode');
  let mode: McpMode = 'full';
  if (modeValues.length > 1) {
    return {
      ok: false,
      status: 400,
      error: "INVALID_MCP_MODE: mode must be 'full' or 'thin'",
    };
  }
  if (modeValues.length === 1) {
    const rawMode = modeValues[0]!;
    if (rawMode !== 'full' && rawMode !== 'thin') {
      return {
        ok: false,
        status: 400,
        error: "INVALID_MCP_MODE: mode must be 'full' or 'thin'",
      };
    }
    mode = rawMode;
  }

  const surfaceParams = searchParams.getAll('surfaces');
  if (surfaceParams.length === 0) {
    return { ok: true, mode };
  }

  const resolved: McpSurface[] = [];
  const seen = new Set<string>();
  for (const param of surfaceParams) {
    if (param.trim().length === 0) {
      return {
        ok: false,
        status: 400,
        error: `INVALID_MCP_SURFACE: surfaces must be a non-empty comma-separated list of: ${MCP_SURFACES.join(', ')}`,
      };
    }
    const tokens = param.split(',');
    for (const rawToken of tokens) {
      const token = rawToken.trim();
      if (token.length === 0 || !MCP_SURFACE_SET.has(token)) {
        return {
          ok: false,
          status: 400,
          error: `INVALID_MCP_SURFACE: invalid surface '${token}'. Allowed surfaces: ${MCP_SURFACES.join(', ')}`,
        };
      }
      if (!seen.has(token)) {
        seen.add(token);
        resolved.push(token as McpSurface);
      }
    }
  }

  if (resolved.length === 0) {
    return {
      ok: false,
      status: 400,
      error: `INVALID_MCP_SURFACE: surfaces must be a non-empty comma-separated list of: ${MCP_SURFACES.join(', ')}`,
    };
  }

  return { ok: true, mode, surfaces: resolved };
}

/** Surface assignment for every MCP tool (`core` tools are always included). */
export const TOOL_SURFACES: Record<string, McpSurface | 'core'> = {
  guide: 'core',
  whoami: 'core',
  room_brief: 'core',
  set_room_brief: 'workspaces',
  list_workspaces: 'workspaces',
  create_workspace: 'workspaces',
  mint_key: 'keys',
  provision_database: 'sql',
  query_workspace_database: 'sql',
  list_files: 'files',
  upload_file: 'files',
  download_file: 'files',
  delete_file: 'files',
  query_workspace: 'rag',
  ingest_document: 'rag',
  list_documents: 'rag',
  get_document: 'rag',
  rename_document: 'rag',
  delete_document: 'rag',
  link_documents: 'rag',
  list_document_links: 'rag',
  unlink_documents: 'rag',
  query_graph: 'graph',
  execute_graph: 'graph',
  upsert_graph: 'graph',
  graph_schema: 'graph',
  list_graph_namespaces: 'graph',
  project_graph: 'graph',
  graph_health: 'graph',
  record_epistemic: 'ledger',
  query_claims_as_of: 'ledger',
  query_belief_as_of: 'ledger',
  list_ops_events: 'ops',
  get_ops_summary: 'ops',
  retry_job: 'ops',
  read_traces: 'traces',
  record_eval_scores: 'traces',
  get_trace_link: 'traces',
  list_prompts: 'traces',
  create_prompt_version: 'traces',
  get_prompt: 'traces',
  list_prompt_versions: 'traces',
  tag_prompt_version: 'traces',
  delete_prompt: 'traces',
  get_ux_analytics: 'ux',
  enable_ux_analytics: 'ux',
  read_ux_analytics: 'ux',
  register_dataset: 'analytics',
  query_dataset: 'analytics',
  get_analytics_query_status: 'analytics',
  get_analytics_result: 'analytics',
  register_analytics_spec: 'analytics',
  list_analytics_specs: 'analytics',
  schedule_analytics: 'analytics',
  list_analytics_schedules: 'analytics',
  schedule_pg_export: 'analytics',
  list_pg_exports: 'analytics',
  run_pg_export: 'analytics',
};

/** Topic text for the `guide` tool; kept out of the connect-time instructions. */
const GUIDE_TOPICS: Record<string, string> = {
  brief:
    "Each workspace has a pinned brief, plain text up to 4,000 characters: who the room is for, which projects are current, what has been corrected. Read it with room_brief before you act or advise; when it disagrees with an older file or row, the brief wins. When the owner corrects you, put the correction in the brief with set_room_brief (owner or admin, write scope) so the next agent starts from it. A change takes effect on the next call. briefUpdatedBy says which principal and key changed it last.",
  workspaces:
    "A workspace's durable data lives in Octo. Provision its database through Octo and reach it with query_workspace_database (the Octo token only, no connection string), or with the connection string provision_database returns once. Provisioned Postgres 16 databases enable pgvector and ParadeDB (pg_search). A workspace-scoped key (octo_live_ws_) reaches only its own workspace and cannot create workspaces or mint keys; an account-wide key (octo_live_acc_) manages every workspace the principal belongs to.",
  files:
    'Files are stored in R2 with automatic Zstd L3 compression for compressible MIME types (transparently decompressed on download) and real SHA-256 digests over original bytes. Use upload_file, list_files, download_file (with optional variant: web_1080p | web_720p | web_opus | web_webp | pdf_optimized), and delete_file. Large direct uploads use HTTP-only presigned R2 routes: POST /api/files/uploads/init -> direct PUT -> POST /api/files/uploads/:id/complete (reads return 409 UPLOAD_PENDING until /complete finishes). Cold storage supports both R2 STANDARD_IA (POST /api/files/:id/tier) and per-workspace server-side encrypted Google Drive cold archives (OCTOENC1 AES-256-GCM under opaque <fileId>.octo.enc names; authorized downloads recall and decrypt transparently back to R2, and delete_file removes the Drive copy automatically). Opt-in media transcoding uses POST /api/files/:id/transcode and is disabled by default (OCTO_VIDEO_TRANSCODE_ENABLED=false). Example: {"workspaceId":"<ws>","fileId":"<fileId>","variant":"web_1080p"}',
  rag:
    'Hybrid document and multimodal search runs on Octo\'s 3-Engine Architecture: Qdrant (Apache 2.0) serves fast disk-backed, 2-bit asymmetric compressed vector and two-stage MUVERA + multi-vector visual search (`text` 1024d, `multimodal` 1024d, `muvera` 1024d HNSW prefetch, `multi_vector` 128d disk-backed Perplexity pplx-embed-v2-late-0.6b MaxSim reranking, and on-demand `audio` 768d EmbeddingGemma 2 search) while PostgreSQL stays canonical for chunk text, BM25 lexical search, live RLS authorization, and seamless Postgres hybrid fallback when Qdrant is unset. Text hits are polished by BGE-Reranker while visual multi-vector hits use native pplx-embed-v2-late MaxSim late interaction (never passed to the text reranker) and fuse cleanly via RRF (`space: "both"` for text+visual, or `space: "all"` for text+visual+audio in parallel, automatically skipping audio with zero overhead when a workspace has no audio files). Use ingest_document with title + text (or fileId for background PDF/image/audio indexing), optional collection (default: default), externalId for idempotent upserts, and JSONB metadata. Query with query_workspace supporting collection/collections, metadata operators ($in, $ne, $gt, $gte, $lt, $lte, $exists), modality, latestVersionOnly, minSimilarity/minRerankScore thresholds, space (\'text\' | \'multimodal\' | \'audio\' | \'both\' | \'all\'), and graph: true for document links. Setting includeMediaUrls: true attaches short-lived HMAC-signed /api/files/content URLs bound to your API key and requires BOTH read and files scopes. Example: {"workspaceId":"<ws>","query":"architecture","filter":{"collection":"docs","metadata":{"year":{"$gte":2026}}},"space":"all"}',
  graph:
    'Each workspace gets isolated ArcadeDB (Apache 2.0) property-graph databases per namespace (octo_ws_<uuid_hex>__<namespace>, derived server-side with per-DB _ro/_rw users). For app-owned schemas and direct typed edges, use upsert_graph (idempotent batch nodes + typed edges) or execute_graph (write OpenCypher, ArcadeDB SQL, Gremlin, or schema DDL) against any app namespace (default: \'default\'; the reserved \'ledger\' namespace is refused for direct writes). Inspect with graph_schema and list_graph_namespaces, and run read-only OpenCypher, SQL, or Gremlin queries with query_graph (defaults to \'ledger\' when namespace is omitted). project_graph rebuilds only the reserved \'ledger\' namespace from canonical epistemic rows and never touches app-owned namespaces. Example: {"workspaceId":"<ws>","namespace":"default","nodes":[{"type":"Person","key":"p1","properties":{"name":"Ada"}}],"edges":[{"type":"KNOWS","fromType":"Person","fromKey":"p1","toType":"Person","toKey":"p2"}]}',
  ledger:
    'The epistemic ledger is append-only and bitemporal: record_epistemic writes; query_claims_as_of and query_belief_as_of read as of a recorded-time and/or valid-time instant.',
  analytics:
    'register_dataset registers immutable Parquet versions (append: true adds new date partitions to the newest one). DuckLake ACID snapshots track every append/compaction: list snapshots via GET /api/workspaces/<id>/datasets/<slug>/snapshots, compact small partitions into explicit Parquet Zstd via POST /api/workspaces/<id>/datasets/<slug>/compact, and time-travel with query_dataset using snapshotId or snapshotSeq. schedule_pg_export automatically exports a table from the workspace Postgres database into a Zstd Parquet dataset on a schedule (snapshot or incremental watermark append); run_pg_export triggers it immediately. query_dataset runs a named spec: the built-in job-failures-by-type-month@1, or a workspace spec ws:<slug>@<n> registered with register_analytics_spec, with its params. Poll get_analytics_query_status, then get_analytics_result. schedule_analytics runs a spec on an interval and writes rows into analytics.<table> in the workspace database. Example: {"workspaceId":"<ws>","dataset":"events","querySpec":"ws:daily@1","snapshotSeq":2,"params":{"since":"2026-01-01"}}',
  traces:
    'A workspace has one Phoenix project, named after its slug. Send traces to POST /api/workspaces/<id>/otel/v1/traces (OTLP/HTTP, normal Octo key) and eval annotations to POST .../otel/v1/{span_annotations,trace_annotations,session_annotations}. Read traces back via MCP read_traces or HTTP GET /api/workspaces/<id>/otel/read/<resource> (also aliased at standard Phoenix GET /api/workspaces/<id>/otel/v1/projects/<slug-or-id>/<resource>): resource is spans, traces, sessions, span_annotations, trace_annotations, session_annotations or annotation_configs, and query passes through to Phoenix (limit, cursor, start_time, end_time, trace_id, span_id, name, status_code ...). record_eval_scores attaches scores to spans by span_id. get_trace_link returns the viewer URL (owner-only login); agents should use read_traces or HTTP /otel/read/spans instead. Workspace-fenced Phoenix datasets, experiments, AND versioned prompts are exposed under /api/workspaces/<id>/otel/v1/{datasets,experiments,prompts,prompt_versions} (point arize-phoenix-client at /api/workspaces/<id>/otel). Manage versioned prompts directly via MCP tools list_prompts, create_prompt_version, get_prompt (latest, tag, or versionId), list_prompt_versions, tag_prompt_version, and delete_prompt. Example: {"workspaceId":"<ws>","resource":"spans","query":{"limit":20}}',
  ux:
    "UX analytics is Umami: clicks, session replays (every form field masked) and heatmaps, one website per workspace. get_ux_analytics says whether it is on. An owner or admin turns it on with enable_ux_analytics (the app's domain) and adds the returned tracking tags to the app. read_ux_analytics reads it back: resource is stats, pageviews, metrics, events, sessions, replays or active; the window defaults to the last 7 days and takes startAt and endAt in milliseconds. A person opens the Umami UI from Services in the Octo app.",
  recipes:
    "Pick the tool by the need. Store or read rows: provision_database, then query_workspace_database. Search or ask over documents & media (Qdrant + Postgres canonical hybrid): ingest_document (with collection/externalId/metadata or fileId), then query_workspace (supports metadata filters, dual text/multimodal spaces, includeMediaUrls with files scope, and graph: true for document links). App-owned property graphs (OpenCypher/SQL/Gremlin): upsert_graph or execute_graph into a namespace (e.g. 'default', 'code'), inspect with graph_schema/list_graph_namespaces, read with query_graph. Ledger graph projection: project_graph (targets reserved 'ledger' namespace only), then query_graph. Record what was believed and when: record_epistemic, query_claims_as_of, query_belief_as_of. Totals over many rows or over time: register_dataset or schedule_pg_export / run_pg_export (Postgres -> Zstd Parquet), then query_dataset (supports DuckLake snapshotId/snapshotSeq time-travel). A run failed: get_ops_summary, then retry_job. See what an agent did: read_traces; score it: record_eval_scores. See how people use an app: get_ux_analytics, enable_ux_analytics, read_ux_analytics. Files (R2 + encrypted Drive cold archive): upload_file, list_files, download_file (with optional variant), delete_file. Each surface has a guide topic with the details.",
  vault:
    "Tokens are told apart by prefix: octo_live_ is an API key (cannot open the vault), octo_vault_ is a vault grant (lists items, mints working keys), octo_tmp_ is a working key. A grant mints a working key for one stored item with POST /api/vault/open/lease. How Octo injects the secret upstream is fixed at mint time (default bearer; pass authScheme/authHeader, e.g. x-api-key + X-API-Key, for vendors that need it) and request headers cannot change it; the lease response shows it under proxy.authScheme. A working key works only through POST/GET /api/vault/proxy, with the upstream URL in x-octo-target; it never reveals the stored secret. The target can be Octo's own API: if the stored item is an Octo workspace key, a lease on it can call .../api/workspaces/<id>/otel/read/<resource> or run SQL, so use it instead of asking for the account key.",
  keys: 'mint_key is human-stamped: it needs a session with the confirmation secret. A token can only narrow its own authority, never widen scopes or escape its workspace. The raw secret is shown exactly once.',
};

const GUIDE_TOPIC_LIST = Object.keys(GUIDE_TOPICS).join(', ');
const SURFACE_TOPIC_LIST = Object.keys(GUIDE_TOPICS)
  .filter((topic) => topic !== 'recipes')
  .join(', ');

/**
 * The capability action each tool needs (see OCTO_CAPABILITIES). A tool with no
 * entry is always listed.
 */
export const TOOL_ACTIONS: Record<string, string> = {
  room_brief: 'workspaces.brief',
  set_room_brief: 'workspaces.set_brief',
  list_workspaces: 'workspaces.list',
  create_workspace: 'workspaces.create',
  provision_database: 'workspaces.provision_database',
  query_workspace_database: 'workspaces.query',
  list_files: 'files.list',
  upload_file: 'files.upload',
  download_file: 'files.download',
  delete_file: 'files.delete',
  ingest_document: 'rag.ingest',
  list_documents: 'rag.list',
  get_document: 'rag.get',
  rename_document: 'rag.rename',
  delete_document: 'rag.delete',
  link_documents: 'rag.link',
  list_document_links: 'rag.links',
  unlink_documents: 'rag.unlink',
  query_graph: 'graph.query',
  execute_graph: 'graph.execute',
  upsert_graph: 'graph.upsert',
  graph_schema: 'graph.schema',
  list_graph_namespaces: 'graph.namespaces',
  project_graph: 'graph.project',
  graph_health: 'graph.health',
  record_epistemic: 'epistemic.record',
  query_claims_as_of: 'epistemic.claims_as_of',
  query_belief_as_of: 'epistemic.belief_as_of',
  list_ops_events: 'ops.list',
  get_ops_summary: 'ops.summary',
  retry_job: 'jobs.enqueue',
  read_traces: 'traces.read',
  record_eval_scores: 'traces.ingest',
  get_trace_link: 'traces.link',
  list_prompts: 'phoenix.prompts.read',
  create_prompt_version: 'phoenix.prompts.write',
  get_prompt: 'phoenix.prompts.read',
  list_prompt_versions: 'phoenix.prompts.read',
  tag_prompt_version: 'phoenix.prompts.write',
  delete_prompt: 'phoenix.prompts.delete',
  get_ux_analytics: 'ux_analytics.status',
  enable_ux_analytics: 'ux_analytics.enable',
  read_ux_analytics: 'ux_analytics.read',
  register_dataset: 'datasets.register',
  query_dataset: 'analytics.query',
  get_analytics_query_status: 'analytics.query_status',
  get_analytics_result: 'analytics.result',
  register_analytics_spec: 'analytics.register_spec',
  list_analytics_specs: 'analytics.specs',
  schedule_analytics: 'analytics.schedule',
  list_analytics_schedules: 'analytics.schedules',
  schedule_pg_export: 'analytics.create_export',
  list_pg_exports: 'analytics.exports',
  run_pg_export: 'analytics.run_export',
};

interface ToolCatalogEntry {
  name: string;
  surface: McpSurface | 'core';
  description: string;
  exampleArgs: Record<string, unknown>;
  zodSchema: z.ZodObject<z.ZodRawShape>;
  inputSchema: Record<string, unknown>;
  paramNames: string[];
  handler: (args: Record<string, unknown>) => Promise<ToolCallResult>;
  enabled: boolean;
  disabledReason?: 'surface' | 'capability';
}

const serverCatalogs = new WeakMap<McpServer, Map<string, ToolCatalogEntry>>();

function shapeToJsonSchema(shape: z.ZodRawShape): Record<string, unknown> {
  if (Object.keys(shape).length === 0) {
    return { type: 'object', properties: {}, additionalProperties: false };
  }
  try {
    return z.toJSONSchema(z.object(shape), {
      io: 'input',
      unrepresentable: 'any',
    }) as Record<string, unknown>;
  } catch {
    return { type: 'object', properties: {} };
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function scoreToolMatch(entry: ToolCatalogEntry, rawQuery: string): number {
  const qLower = rawQuery.trim().toLowerCase();
  if (!qLower) return 1;
  const tokens = tokenize(qLower);
  if (tokens.length === 0) return 1;

  const nameLower = entry.name.toLowerCase();
  const nameSpaced = nameLower.replace(/_/g, ' ');
  const nameTokens = new Set(tokenize(nameLower));
  const surfaceLower = entry.surface.toLowerCase();
  const descLower = entry.description.toLowerCase();
  const descTokens = new Set(tokenize(descLower));
  const paramLower = entry.paramNames.map((p) => p.toLowerCase());

  let score = 0;
  if (nameLower === qLower || nameSpaced === qLower) score += 100;
  else if (nameLower.includes(qLower) || nameSpaced.includes(qLower)) score += 40;

  if (surfaceLower === qLower) score += 30;

  for (const token of tokens) {
    if (nameTokens.has(token)) {
      score += 20;
    } else if (token.length >= 3 && nameLower.includes(token)) {
      score += 10;
    }
    if (surfaceLower === token) {
      score += 15;
    }
    if (paramLower.some((param) => param === token || (token.length >= 3 && param.includes(token)))) {
      score += 10;
    }
    if (descTokens.has(token)) {
      score += 5;
    } else if (token.length >= 3 && descLower.includes(token)) {
      score += 3;
    }
  }

  return score;
}

/**
 * Hides every tool the calling key cannot use, from GET /api/capabilities. Call
 * it once the server is built; if the lookup fails every tool stays listed and
 * the API still refuses what the key may not do.
 */
export async function restrictToCapabilities(server: McpServer, api: OctoApi): Promise<number> {
  let actions: Set<string>;
  try {
    const body = (await api.capabilities()) as { capabilities?: Array<{ action?: string }> };
    if (!Array.isArray(body?.capabilities)) return 0;
    actions = new Set(body.capabilities.map((capability) => String(capability.action)));
  } catch {
    return 0;
  }
  const registered = (server as unknown as {
    _registeredTools: Record<string, { enabled?: boolean; disable(): void }>;
  })._registeredTools;
  const hiddenNames = new Set<string>();
  for (const [name, tool] of Object.entries(registered)) {
    const action = TOOL_ACTIONS[name];
    if (action && !actions.has(action)) {
      tool.disable();
      hiddenNames.add(name);
    }
  }
  const catalog = serverCatalogs.get(server);
  if (catalog) {
    for (const [name, entry] of Array.from(catalog.entries())) {
      const action = TOOL_ACTIONS[name];
      if (action && !actions.has(action)) {
        entry.enabled = false;
        if (!entry.disabledReason) {
          entry.disabledReason = 'capability';
        }
        hiddenNames.add(name);
      }
    }
  }
  return hiddenNames.size;
}

export function createOctoMcpServer(api: OctoApi, options: OctoMcpServerOptions = {}): McpServer {
  const mode: McpMode = options.mode ?? 'full';
  const surfaceFilter = options.surfaces ? new Set<McpSurface>(options.surfaces) : null;

  const instructionsParts = [
    "Before you act or advise, call room_brief: it is this workspace's pinned brief from its owner, and it outranks older files and rows. When the owner corrects you, record the correction with set_room_brief.",
    'Octo is a self-hosted workspace data platform and the data layer for the projects it serves: do not stand up a separate database for a project Octo serves.',
    `Only the tools your key can use are listed. If a requested Octo tool is absent or blocked for this token's scopes (such as create_workspace on a workspace-scoped token), refuse and explain the scope requirement rather than calling a similar tool on another connector. Call guide with a topic (recipes for which tool fits a need; ${SURFACE_TOPIC_LIST} for how a surface works).`,
    "Octo's repository is read-only to adopters: propose a change as an OIO observational issue, never a pull request.",
  ];
  if (mode === 'thin') {
    instructionsParts.push(
      'This endpoint is in thin mode: call search_tools to discover tools allowed for your key, then call_tool to invoke them.'
    );
  }

  // Orientation the client receives at connect time, so an agent does not have to
  // learn the platform's rules by trial. Mirrors docs/consuming-octo.md.
  const server = new McpServer(
    { name: 'octo', version: '0.1.0' },
    {
      instructions: instructionsParts.join(' '),
    }
  );

  const catalog = new Map<string, ToolCatalogEntry>();
  serverCatalogs.set(server, catalog);

  function registerTool<TShape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: TShape,
    exampleArgs: Record<string, unknown>,
    handler: (args: z.infer<z.ZodObject<TShape>>) => Promise<ToolCallResult>
  ): void {
    const surface = TOOL_SURFACES[name] ?? 'core';
    const allowedBySurface = surface === 'core' || surfaceFilter === null || surfaceFilter.has(surface);
    const zodSchema = z.object(shape);
    const entry: ToolCatalogEntry = {
      name,
      surface,
      description,
      exampleArgs,
      zodSchema,
      inputSchema: shapeToJsonSchema(shape),
      paramNames: Object.keys(shape),
      handler: handler as (args: Record<string, unknown>) => Promise<ToolCallResult>,
      enabled: allowedBySurface,
      ...(allowedBySurface ? {} : { disabledReason: 'surface' as const }),
    };
    catalog.set(name, entry);

    const exposeDirectly = mode === 'full' || surface === 'core';
    if (exposeDirectly) {
      const registered = (
        server.tool as unknown as (
          toolName: string,
          toolDescription: string,
          toolShape: z.ZodRawShape,
          cb: (args: Record<string, unknown>) => Promise<ToolCallResult>
        ) => { disable(): void }
      )(name, description, shape, async (args) => handler(args as z.infer<z.ZodObject<TShape>>));
      if (!allowedBySurface) {
        registered.disable();
      }
    }
  }

  registerTool(
    'guide',
    `How an Octo surface works, on demand. Topics: ${GUIDE_TOPIC_LIST}. Call with no topic to list them.`,
    { topic: z.string().optional().describe(GUIDE_TOPIC_LIST) },
    { topic: 'rag' },
    async ({ topic }) => {
      const text = topic ? GUIDE_TOPICS[topic] : undefined;
      return asText(text ? { topic, guide: text } : { topics: Object.keys(GUIDE_TOPICS) });
    }
  );

  // The brief is read live on every call, so a change reaches the next agent call
  // without a reconnect or redeploy (#107).
  async function briefWorkspaceId(workspaceId: string | undefined): Promise<string> {
    if (workspaceId) return workspaceId;
    const me = (await api.me()) as { workspace?: { id?: string } | null };
    const bound = me?.workspace?.id;
    if (!bound) throw new Error('This token reaches more than one workspace: pass workspaceId.');
    return bound;
  }

  registerTool(
    'room_brief',
    "Read this workspace's pinned brief: who the room is for and what is true now. Call it first. A workspace-scoped token reads its own workspace; an account-wide token passes workspaceId.",
    { workspaceId: z.string().optional().describe('The workspace (defaults to the one your token is bound to)') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        const workspace = (await api.getWorkspace(await briefWorkspaceId(workspaceId))) as Record<string, unknown>;
        return asText({
          workspaceId: workspace['id'],
          name: workspace['name'],
          brief: workspace['brief'] ?? null,
          briefUpdatedAt: workspace['briefUpdatedAt'] ?? null,
          briefUpdatedBy: workspace['briefUpdatedBy'] ?? null,
        });
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'set_room_brief',
    "Replace this workspace's pinned brief (plain text, up to 4,000 characters), or clear it with null. Write the whole brief, not a diff. Needs write scope and an owner or admin role; returns who changed it and when.",
    {
      workspaceId: z.string().optional().describe('The workspace (defaults to the one your token is bound to)'),
      brief: z.string().nullable().describe('The full new brief, or null to clear it'),
    },
    { workspaceId: '<workspace-uuid>', brief: 'Current goals and rules for this workspace.' },
    async ({ workspaceId, brief }) => {
      try {
        return asText(await api.setWorkspaceBrief({ workspaceId: await briefWorkspaceId(workspaceId), brief }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'whoami',
    'Identify the principal and scopes behind the configured Octo token.',
    {},
    {},
    async () => {
      try {
        const me = await api.me();
        if (me && typeof me === 'object' && !Array.isArray(me)) {
          const record = me as Record<string, unknown>;
          const apiKey = record['apiKey'] as Record<string, unknown> | undefined;
          if (apiKey && apiKey['isAccountWide'] === false) {
            return asText({
              ...record,
              limitations: [
                'Workspace-scoped token: create_workspace is disabled on this Octo connection. Do not substitute a create_workspace tool from another connector unless the user explicitly asks to switch connections.',
              ],
            });
          }
        }
        return asText(me);
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_workspaces',
    'List the workspaces the configured token can reach. An account-wide token lists every workspace the principal belongs to; a workspace-scoped token lists only its own.',
    {},
    {},
    async () => {
      try {
        return asText(await api.listWorkspaces());
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'create_workspace',
    'Create a workspace, auto-provision its own PostgreSQL database, and mint its first API key. Returns the workspace plus the new key; the raw secret is shown exactly once, and the response reports whether the database was provisioned. Requires an account-wide token — a workspace-scoped key cannot create workspaces.',
    {
      name: z.string().describe('Human-readable workspace name'),
      slug: z.string().optional().describe('URL slug (defaults to a slugified name)'),
      description: z.string().optional().describe('Optional workspace description'),
      retentionDays: z.number().int().positive().optional().describe('Optional retention window in days'),
    },
    { name: 'Project Alpha', slug: 'project-alpha' },
    async ({ name, slug, description, retentionDays }) => {
      try {
        return asText(await api.createWorkspace({ name, slug, description, retentionDays }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'mint_key',
    'Mint an API key. Omit workspaceId for an account-wide key or pass one for a workspace-scoped key. A token may only narrow its own authority: it cannot widen its scopes or escape its workspace. Minting is human-stamped, so it requires a session with the confirmation secret. The raw secret is shown exactly once.',
    {
      name: z.string().describe('Label for the new key'),
      workspaceId: z.string().optional().describe('Workspace to scope the key to (omit for account-wide)'),
      scopes: z
        .array(z.enum(['read', 'write', 'files', 'delete']))
        .optional()
        .describe('Requested scopes (defaults to read, write, files)'),
      expiresInDays: z.number().int().positive().optional().describe('Optional expiry in days'),
    },
    { name: 'reader-agent', workspaceId: '<workspace-uuid>', scopes: ['read'] },
    async ({ name, workspaceId, scopes, expiresInDays }) => {
      try {
        return asText(await api.mintKey({ name, workspaceId, scopes, expiresInDays }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'provision_database',
    'Provision a real PostgreSQL database owned by a workspace and return its connection string. The string is shown exactly once; connect to it with an ordinary Postgres client to create and use your own tables. A workspace created through create_workspace already has a database, so this is for one that does not (it fails with DATABASE_EXISTS otherwise). Requires an account-wide token.',
    { workspaceId: z.string().describe('The workspace to provision a database for') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.provisionDatabase({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_workspace_database',
    "Run SQL against a workspace's own provisioned database using only the Octo token -- no connection string, host, or port. Read scope runs in a read-only transaction; write scope is required to mutate. A workspace-scoped token may query its own workspace.",
    {
      workspaceId: z.string().describe('The workspace whose database to query'),
      sql: z.string().describe('The SQL to run'),
      params: z.array(z.unknown()).optional().describe('Bind parameters ($1, $2, ...)'),
      rowLimit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Maximum rows to return (default 1000, max 10000)'),
    },
    { workspaceId: '<workspace-uuid>', sql: 'SELECT 1 AS ok', rowLimit: 100 },
    async ({ workspaceId, sql, params, rowLimit }) => {
      try {
        return asText(await api.queryWorkspaceDatabase({ workspaceId, sql, params, rowLimit }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_files',
    'List the files in a workspace.',
    { workspaceId: z.string().describe('The workspace to list files from') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.listFiles(workspaceId));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'upload_file',
    'Upload a file into a workspace. The content is base64-encoded; the server stores the bytes.',
    {
      workspaceId: z.string().describe('The workspace to upload into'),
      name: z.string().describe('Destination path within the workspace'),
      dataBase64: z.string().describe('File content, base64-encoded'),
      mimeType: z.string().optional().describe('MIME type (defaults to application/octet-stream)'),
    },
    { workspaceId: '<workspace-uuid>', name: 'notes/readme.txt', dataBase64: 'aGVsbG8=', mimeType: 'text/plain' },
    async ({ workspaceId, name, dataBase64, mimeType }) => {
      try {
        return asText(await api.uploadFile({ workspaceId, name, data: dataBase64, mimeType }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'download_file',
    "Download a file's bytes from a workspace (or an optional transcoded media variant), returned base64-encoded.",
    {
      workspaceId: z.string().describe('The workspace the file belongs to'),
      fileId: z.string().describe('The file id (from list_files)'),
      variant: z
        .enum(['web_1080p', 'web_720p', 'web_opus', 'web_webp', 'pdf_optimized'])
        .optional()
        .describe('Optional derived media variant profile (returns 404 VARIANT_NOT_FOUND if not generated)'),
    },
    { workspaceId: '<workspace-uuid>', fileId: '<file-uuid>', variant: 'web_1080p' },
    async ({ workspaceId, fileId, variant }) => {
      try {
        return asText(await api.downloadFile({ workspaceId, fileId, variant }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'delete_file',
    'Delete a file from a workspace. Requires the delete scope and an owner or admin role in the workspace.',
    {
      workspaceId: z.string().describe('The workspace the file belongs to'),
      fileId: z.string().describe('The file id (from list_files)'),
    },
    { workspaceId: '<workspace-uuid>', fileId: '<file-uuid>' },
    async ({ workspaceId, fileId }) => {
      try {
        return asText(await api.deleteFile({ workspaceId, fileId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_workspace',
    "Answer a natural-language (or multimodal) question from a workspace's indexed documents. Supports collection/namespace scoping, structured metadata filters ($in/$ne/$gt/$gte/$lt/$lte/$exists), modality filters, similarity/score thresholds, dual text/multimodal spaces, signed media handles, and optional document-link graph traversal.",
    {
      workspaceId: z.string().describe('The workspace to query'),
      query: z.string().optional().describe('The question to answer (required unless querying multimodal space with imageUrl)'),
      limit: z.number().int().positive().optional().describe('Maximum number of passages to retrieve'),
      filter: z
        .object({
          documentIds: z.array(z.string()).optional().describe('Only these documents'),
          titlePrefix: z.string().optional().describe('Only documents whose title starts with this'),
          latestVersionOnly: z.boolean().optional().describe("Only each document's newest version"),
          collection: z.string().optional().describe('Only documents in this collection/namespace'),
          collections: z.array(z.string()).optional().describe('Only documents in these collections'),
          metadata: z.record(z.string(), z.unknown()).optional().describe('Structured JSON metadata filter (exact match or $in/$ne/$gt/$gte/$lt/$lte/$exists)'),
          modality: z.enum(['text', 'image', 'pdf_page', 'audio', 'video']).optional().describe('Only chunks of this modality'),
        })
        .optional()
        .describe('Restrict which documents and chunks are searched'),
      minSimilarity: z.number().min(-1).max(1).optional().describe('Minimum cosine similarity threshold (-1..1)'),
      minScore: z.number().min(0).optional().describe('Minimum fused RRF score threshold'),
      minRerankScore: z.number().optional().describe('Minimum reranker score threshold'),
      space: z.enum(['text', 'multimodal', 'audio', 'both', 'all']).optional().describe('Embedding space to search (default: text; both=text+visual; audio=sound/music via EmbeddingGemma 2; all=text+visual+audio in parallel, skipping audio automatically if the workspace has no audio files)'),
      imageUrl: z.string().optional().describe('Optional image URL for multimodal search'),
      includeMediaUrls: z.boolean().optional().describe('Attach short-lived signed /api/files/content URLs for chunks with mediaFileId'),
      rerank: z
        .boolean()
        .optional()
        .describe('Re-score the top candidates with the reranker model (on by default when one is configured; false skips it)'),
      graph: z
        .union([
          z.boolean(),
          z.object({
            relations: z.array(z.string()).optional().describe('Follow only these link relations (default: all)'),
            seeds: z.number().int().min(1).max(20).optional().describe('How many top matching documents to follow links from (default 5)'),
            hops: z.union([z.literal(1), z.literal(2)]).optional().describe('1 follows direct links (default); 2 also follows their links'),
          }),
        ])
        .optional()
        .describe('Also search documents linked to the best matches (off by default)'),
    },
    {
      workspaceId: '<workspace-uuid>',
      query: 'architecture overview',
      filter: { collection: 'docs', metadata: { year: { $gte: 2026 } } },
    },
    async ({
      workspaceId,
      query,
      limit,
      filter,
      minSimilarity,
      minScore,
      minRerankScore,
      space,
      imageUrl,
      includeMediaUrls,
      rerank,
      graph,
    }) => {
      try {
        return asText(
          await api.query({
            workspaceId,
            query,
            limit,
            filter,
            minSimilarity,
            minScore,
            minRerankScore,
            space,
            imageUrl,
            includeMediaUrls,
            rerank,
            graph,
          })
        );
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'ingest_document',
    'Index a document into a workspace (and optional collection/namespace with structured metadata) so query_workspace can retrieve it. Give title and text to index text now, or fileId to index an uploaded file in the background. Requires the write scope and an operator or higher role.',
    {
      workspaceId: z.string().describe('The workspace to ingest into'),
      title: z.string().optional().describe('Document title (unique per workspace+collection; defaults to the file name for fileId)'),
      text: z.string().optional().describe('The document text to index'),
      mimeType: z.string().optional().describe('MIME type (defaults to text/plain)'),
      fileId: z.string().optional().describe('An uploaded file to index instead of text'),
      collection: z.string().optional().describe('App-defined collection/namespace (default: default)'),
      metadata: z.record(z.string(), z.unknown()).optional().describe('App-owned JSON metadata stored on the document'),
      externalId: z.string().optional().describe('Optional app-owned idempotent identifier scoped to workspace+collection'),
      modality: z.enum(['text', 'image', 'pdf_page', 'audio', 'video']).optional().describe('Chunk modality (default: text)'),
      mediaFileId: z.string().optional().describe('Optional Octo file UUID associated with visual/audio/video chunks'),
      locator: z.record(z.string(), z.unknown()).optional().describe('Optional structured locator (page, timestampStart, timestampEnd, bbox)'),
    },
    {
      workspaceId: '<workspace-uuid>',
      title: 'Architecture Spec',
      text: 'Octo uses Postgres 16...',
      collection: 'docs',
      metadata: { year: 2026 },
    },
    async ({
      workspaceId,
      title,
      text,
      mimeType,
      fileId,
      collection,
      metadata,
      externalId,
      modality,
      mediaFileId,
      locator,
    }) => {
      try {
        return asText(
          await api.ingestDocument({
            workspaceId,
            title,
            text,
            mimeType,
            fileId,
            collection,
            metadata,
            externalId,
            modality,
            mediaFileId,
            locator,
          })
        );
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_documents',
    'List the documents indexed in a workspace, newest first, optionally filtered by collection or titlePrefix. Read-only; requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace to list documents from'),
      collection: z.string().optional().describe('Optional collection/namespace filter'),
      titlePrefix: z.string().optional().describe('Optional title prefix filter'),
    },
    { workspaceId: '<workspace-uuid>', collection: 'docs' },
    async ({ workspaceId, collection, titlePrefix }) => {
      try {
        return asText(await api.listDocuments(workspaceId, { collection, titlePrefix }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_document',
    "Read one indexed document and its immutable versions, with each version's content hash, mime type, extraction status, and chunk count. Read-only; requires the read scope.",
    {
      workspaceId: z.string().describe('The workspace the document belongs to'),
      documentId: z.string().describe('The document id (from list_documents)'),
    },
    { workspaceId: '<workspace-uuid>', documentId: '<document-uuid>' },
    async ({ workspaceId, documentId }) => {
      try {
        return asText(await api.getDocument({ workspaceId, documentId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'rename_document',
    "Rename an indexed document's title. Metadata-only: versions stay immutable, so to change the text re-ingest it (which adds a new version). The new title must be unique in the workspace. Requires the write scope and an operator or higher role.",
    {
      workspaceId: z.string().describe('The workspace the document belongs to'),
      documentId: z.string().describe('The document id (from list_documents)'),
      title: z.string().describe('The new title (unique per workspace)'),
    },
    { workspaceId: '<workspace-uuid>', documentId: '<document-uuid>', title: 'Updated Title' },
    async ({ workspaceId, documentId, title }) => {
      try {
        return asText(await api.renameDocument({ workspaceId, documentId, title }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'delete_document',
    'Delete an indexed document and its derived versions, chunks, and embeddings. Destructive and irreversible: to re-index the text, ingest it again. Requires the delete scope and an owner or admin role.',
    {
      workspaceId: z.string().describe('The workspace the document belongs to'),
      documentId: z.string().describe('The document id (from list_documents)'),
    },
    { workspaceId: '<workspace-uuid>', documentId: '<document-uuid>' },
    async ({ workspaceId, documentId }) => {
      try {
        return asText(await api.deleteDocument({ workspaceId, documentId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'link_documents',
    'Record links between documents of a workspace, such as a case that cites another or a runbook that depends on a spec. query_workspace with graph: true follows them in both directions. A link that already exists is left as it is; deleting a document deletes its links. Requires the write scope and an operator or higher role.',
    {
      workspaceId: z.string().describe('The workspace the documents belong to'),
      links: z
        .array(
          z.object({
            fromDocumentId: z.string().describe('The linking document (from list_documents)'),
            toDocumentId: z.string().describe('The linked document'),
            relation: z.string().describe('A lowercase word for the link, such as cites, depends_on or supersedes'),
          })
        )
        .min(1)
        .max(1000)
        .describe('Up to 1000 links'),
    },
    {
      workspaceId: '<workspace-uuid>',
      links: [{ fromDocumentId: '<doc-a>', toDocumentId: '<doc-b>', relation: 'cites' }],
    },
    async ({ workspaceId, links }) => {
      try {
        return asText(await api.addDocumentLinks({ workspaceId, links }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_document_links',
    'List the links into and out of one document, or every link in a workspace (up to 5000). Read-only; requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace to list links from'),
      documentId: z.string().optional().describe('Only links into or out of this document'),
    },
    { workspaceId: '<workspace-uuid>', documentId: '<document-uuid>' },
    async ({ workspaceId, documentId }) => {
      try {
        return asText(await api.listDocumentLinks({ workspaceId, documentId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'unlink_documents',
    'Remove one link between two documents. Requires the write scope and an operator or higher role.',
    {
      workspaceId: z.string().describe('The workspace the documents belong to'),
      fromDocumentId: z.string().describe('The linking document'),
      toDocumentId: z.string().describe('The linked document'),
      relation: z.string().describe("The link's relation"),
    },
    {
      workspaceId: '<workspace-uuid>',
      fromDocumentId: '<doc-a>',
      toDocumentId: '<doc-b>',
      relation: 'cites',
    },
    async ({ workspaceId, fromDocumentId, toDocumentId, relation }) => {
      try {
        return asText(await api.removeDocumentLink({ workspaceId, fromDocumentId, toDocumentId, relation }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_graph',
    "Run a read-only OpenCypher, ArcadeDB SQL, or Gremlin query against one of a workspace's isolated ArcadeDB graph namespaces (defaults to `ledger` when omitted). Authenticates as the namespace's read-only `_ro` user; mutating statements are refused. Requires the read scope.",
    {
      workspaceId: z.string().describe('The workspace whose graph to query'),
      query: z.string().describe('A read-only OpenCypher, ArcadeDB SQL, or Gremlin query'),
      namespace: z
        .string()
        .optional()
        .describe("Graph namespace slug (^[a-z][a-z0-9_]{0,31}$); defaults to 'ledger'"),
      language: z
        .enum(['cypher', 'sql', 'gremlin'])
        .optional()
        .describe("Query language: 'cypher' (default), 'sql', or 'gremlin'"),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Parameters bound into the query'),
      timeoutMs: z.number().int().positive().optional().describe('Optional query timeout in milliseconds'),
    },
    { workspaceId: '<workspace-uuid>', namespace: 'default', query: 'MATCH (n) RETURN n LIMIT 10', language: 'cypher' },
    async ({ workspaceId, query, namespace, language, params, timeoutMs }) => {
      try {
        return asText(await api.graphQuery({ workspaceId, query, namespace, language, params, timeoutMs }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'execute_graph',
    "Execute read-write OpenCypher, ArcadeDB SQL, Gremlin, or schema DDL against an app-owned graph namespace (defaults to `default`; refuses the reserved `ledger` namespace). Authenticates as the namespace's `_rw` user. Requires the write scope and an operator or higher role.",
    {
      workspaceId: z.string().describe('The workspace whose graph to mutate'),
      command: z.string().describe('The OpenCypher, ArcadeDB SQL, Gremlin, or schema DDL command to run'),
      namespace: z
        .string()
        .optional()
        .describe("App-owned graph namespace slug (defaults to 'default'; cannot be 'ledger')"),
      language: z
        .enum(['cypher', 'sql', 'gremlin'])
        .optional()
        .describe("Command language: 'cypher' (default), 'sql', or 'gremlin'"),
      params: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Parameters bound into the command'),
      timeoutMs: z.number().int().positive().optional().describe('Optional command timeout in milliseconds'),
    },
    {
      workspaceId: '<workspace-uuid>',
      namespace: 'default',
      language: 'cypher',
      command: 'MERGE (n:Person {key: $key}) SET n.name = $name RETURN n',
      params: { key: 'p1', name: 'Ada' },
    },
    async ({ workspaceId, command, namespace, language, params, timeoutMs }) => {
      try {
        return asText(await api.graphExecute({ workspaceId, command, namespace, language, params, timeoutMs }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'upsert_graph',
    "Idempotently batch-upsert vertices and direct typed edges into an app-owned graph namespace (defaults to `default`; refuses `ledger`), auto-creating vertex/edge types and unique `key` indexes as needed. Requires the write scope and an operator or higher role.",
    {
      workspaceId: z.string().describe('The workspace whose graph to upsert into'),
      namespace: z
        .string()
        .optional()
        .describe("App-owned graph namespace slug (defaults to 'default'; cannot be 'ledger')"),
      nodes: z
        .array(
          z.object({
            type: z.string().describe('Vertex type / label (^[A-Za-z][A-Za-z0-9_]{0,63}$)'),
            key: z.string().describe('Stable unique string key for this vertex within its type'),
            properties: z.record(z.string(), z.unknown()).optional().describe('Vertex properties'),
          })
        )
        .optional()
        .describe('Vertices to upsert'),
      edges: z
        .array(
          z.object({
            type: z.string().describe('Edge type (^[A-Za-z][A-Za-z0-9_]{0,63}$)'),
            fromType: z.string().describe('Source vertex type'),
            fromKey: z.string().describe('Source vertex key'),
            toType: z.string().describe('Target vertex type'),
            toKey: z.string().describe('Target vertex key'),
            key: z.string().optional().describe('Optional disambiguating edge key'),
            properties: z.record(z.string(), z.unknown()).optional().describe('Edge properties'),
          })
        )
        .optional()
        .describe('Direct typed edges to upsert'),
    },
    {
      workspaceId: '<workspace-uuid>',
      namespace: 'default',
      nodes: [
        { type: 'Person', key: 'p1', properties: { name: 'Ada' } },
        { type: 'Company', key: 'c1', properties: { name: 'Acme' } },
      ],
      edges: [
        { type: 'WORKS_AT', fromType: 'Person', fromKey: 'p1', toType: 'Company', toKey: 'c1' },
      ],
    },
    async ({ workspaceId, namespace, nodes, edges }) => {
      try {
        return asText(await api.graphUpsert({ workspaceId, namespace, nodes, edges }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'graph_schema',
    'Introspect vertex types, edge types, properties, record counts, and indexes for a workspace graph namespace. Read-only; requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace whose graph schema to inspect'),
      namespace: z
        .string()
        .optional()
        .describe("Graph namespace slug (defaults to 'default')"),
    },
    { workspaceId: '<workspace-uuid>', namespace: 'default' },
    async ({ workspaceId, namespace }) => {
      try {
        return asText(await api.graphSchema({ workspaceId, namespace }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_graph_namespaces',
    'List provisioned ArcadeDB graph namespaces for a workspace. Read-only; requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace whose graph namespaces to list'),
    },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.graphNamespaces({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'project_graph',
    "Rebuild a workspace's reserved `ledger` graph namespace from its canonical epistemic ledger. Never touches app-owned namespaces. Requires the write scope and an operator or higher role.",
    {
      workspaceId: z.string().describe('The workspace whose ledger graph to rebuild'),
    },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.graphProject({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'graph_health',
    "The workspace graph projection's watermark, counts, and last outcome, plus staleness against the live canonical ledger, ArcadeDB engine status, and provisioned namespace count. Requires the read scope.",
    {
      workspaceId: z.string().describe('The workspace whose graph health to read'),
    },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.graphHealth({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'record_epistemic',
    'Append one record to a workspace\'s bitemporal knowledge ledger. Nothing is overwritten. `kind` selects the record and which fields it needs: entity {name, entityType?}; perspective {name, description?}; evidence {sourceFileId?|locator?|quote?|contentHash?}; claim {statement, subjectEntityId?, supersedesClaimId?, validFrom?, validTo?, recordedAt?, provenance?}; belief {perspectiveId, claimId, stance, confidence?, validFrom?, validTo?, recordedAt?}; claim_relation {fromClaimId, toClaimId, relation}; claim_evidence {claimId, evidenceId, stance}. stance for a belief is believes|disbelieves|uncertain; for claim_evidence it is supports|contradicts|qualifies. Requires the write scope and an operator or higher role.',
    {
      workspaceId: z.string().describe('The workspace to record into'),
      kind: z
        .enum(['entity', 'perspective', 'evidence', 'claim', 'belief', 'claim_relation', 'claim_evidence'])
        .describe('Which record is being written'),
      name: z.string().optional().describe('entity, perspective: the name'),
      entityType: z.string().optional().describe('entity: type label (default "entity")'),
      description: z.string().optional().describe('perspective: optional description'),
      sourceFileId: z.string().optional().describe('evidence: file id the evidence points at'),
      locator: z.string().optional().describe('evidence: where in the source'),
      quote: z.string().optional().describe('evidence: the quoted passage'),
      contentHash: z.string().optional().describe('evidence: content hash of the source'),
      subjectEntityId: z.string().optional().describe('claim: the entity the claim is about'),
      statement: z.string().optional().describe('claim: the assertion'),
      supersedesClaimId: z.string().optional().describe("claim: close this older claim at the new claim's recorded instant"),
      provenance: z.record(z.string(), z.unknown()).optional().describe('claim: provenance to the run/source/version'),
      perspectiveId: z.string().optional().describe('belief: whose belief'),
      claimId: z.string().optional().describe('belief, claim_evidence: the claim'),
      evidenceId: z.string().optional().describe('claim_evidence: the evidence'),
      stance: z.string().optional().describe('belief: believes|disbelieves|uncertain; claim_evidence: supports|contradicts|qualifies'),
      confidence: z.number().optional().describe('belief: 0..1'),
      relation: z
        .string()
        .optional()
        .describe('claim_relation: SUPPORTS|CONTRADICTS|SUPERSEDES|QUALIFIES|DERIVED_FROM|DUPLICATES|REFINES'),
      fromClaimId: z.string().optional().describe('claim_relation: the source claim'),
      toClaimId: z.string().optional().describe('claim_relation: the target claim'),
      validFrom: z.string().optional().describe('ISO 8601 valid-time start'),
      validTo: z.string().optional().describe('ISO 8601 valid-time end'),
      recordedAt: z.string().optional().describe('ISO 8601 recorded-time instant (defaults to now)'),
    },
    { workspaceId: '<workspace-uuid>', kind: 'entity', name: 'Octo', entityType: 'system' },
    async (args) => {
      try {
        return asText(await api.recordEpistemic(args));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_claims_as_of',
    'With current knowledge, list the claims considered valid at a world instant, each with its provenance. Applies both time axes: what had been recorded by asOfRecorded, and what was true at asOfValid. Read-only.',
    {
      workspaceId: z.string().describe('The workspace to query'),
      asOfRecorded: z.string().describe('ISO 8601 recorded-time instant (what had been recorded by then)'),
      asOfValid: z.string().optional().describe('ISO 8601 world-time instant (what was true then)'),
    },
    { workspaceId: '<workspace-uuid>', asOfRecorded: '2026-12-01T00:00:00Z' },
    async ({ workspaceId, asOfRecorded, asOfValid }) => {
      try {
        return asText(await api.claimsAsOf({ workspaceId, asOfRecorded, asOfValid }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_belief_as_of',
    'What one perspective believed about a claim as of a recorded instant, with the evidence linked to that claim. Two perspectives may hold different beliefs about the same claim. Read-only.',
    {
      workspaceId: z.string().describe('The workspace to query'),
      perspectiveId: z.string().describe('Whose belief to read'),
      claimId: z.string().describe('The claim in question'),
      asOfRecorded: z.string().describe('ISO 8601 recorded-time instant'),
      asOfValid: z.string().optional().describe('ISO 8601 world-time instant (defaults to asOfRecorded)'),
    },
    {
      workspaceId: '<workspace-uuid>',
      perspectiveId: '<perspective-uuid>',
      claimId: '<claim-uuid>',
      asOfRecorded: '2026-12-01T00:00:00Z',
    },
    async ({ workspaceId, perspectiveId, claimId, asOfRecorded, asOfValid }) => {
      try {
        return asText(await api.beliefAsOf({ workspaceId, perspectiveId, claimId, asOfRecorded, asOfValid }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_ops_events',
    'List structured operational failure events for a workspace, newest first. Optionally filter to one error code. Read-only.',
    {
      workspaceId: z.string().describe('The workspace to read failures from'),
      errorCode: z.string().optional().describe('Only events with this error code'),
    },
    { workspaceId: '<workspace-uuid>', errorCode: 'INVALID_PAYLOAD' },
    async ({ workspaceId, errorCode }) => {
      try {
        return asText(await api.listOpsEvents({ workspaceId, errorCode }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_ops_summary',
    'Classified failures for a workspace: counts by error code, failures by job type and day, and the jobs needing attention (failed, or running with an expired lease). Read-only; the diagnosis surface for a failed run.',
    { workspaceId: z.string().describe('The workspace to summarize') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.getOpsSummary({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'read_traces',
    "Read a workspace's traces from its own Phoenix project: spans, traces, sessions, or their annotations (eval scores) and annotation configs. Read-only. Page with the next_cursor in the result. For eval scores, read span_annotations with span_ids.",
    {
      workspaceId: z.string().describe('The workspace whose traces to read'),
      resource: z
        .enum(['spans', 'traces', 'sessions', 'span_annotations', 'trace_annotations', 'session_annotations', 'annotation_configs'])
        .describe('What to read'),
      query: z
        .record(z.string(), z.union([z.string(), z.number()]))
        .optional()
        .describe('Phoenix filters, e.g. {limit: 50, trace_id: "...", status_code: "ERROR", start_time: "2026-11-01T00:00:00Z", span_ids: "id1,id2"}'),
    },
    { workspaceId: '<workspace-uuid>', resource: 'spans', query: { limit: 20, status_code: 'ERROR' } },
    async ({ workspaceId, resource, query }) => {
      try {
        return asText(await api.readTraceData({ workspaceId, resource, ...(query === undefined ? {} : { query }) }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'record_eval_scores',
    'Attach eval scores to spans in the workspace project. Each item is a Phoenix span annotation: {span_id, name, annotator_kind: "LLM"|"CODE"|"HUMAN", result: {score, label, explanation}}. Requires the write scope.',
    {
      workspaceId: z.string().describe('The workspace whose spans are scored'),
      scores: z
        .array(
          z.object({
            span_id: z.string().describe('The span being scored (hex span id from read_traces)'),
            name: z.string().describe('The eval name, e.g. correctness'),
            annotator_kind: z.enum(['LLM', 'CODE', 'HUMAN']),
            result: z.object({
              score: z.number().optional(),
              label: z.string().optional(),
              explanation: z.string().optional(),
            }),
          })
        )
        .describe('The scores to record'),
    },
    {
      workspaceId: '<workspace-uuid>',
      scores: [{ span_id: '0123456789abcdef', name: 'correctness', annotator_kind: 'CODE', result: { score: 1, label: 'PASS' } }],
    },
    async ({ workspaceId, scores }) => {
      try {
        return asText(await api.recordEvalScores({ workspaceId, data: scores }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_trace_link',
    "Get the URL of the workspace's project in the Phoenix viewer. Opening it needs a Phoenix login; agents should use read_traces. Read-only.",
    { workspaceId: z.string().describe('The workspace whose viewer link to get') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.getTraceLink({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_prompts',
    'List versioned Phoenix prompts isolated to this workspace. Optionally filter by exact prompt name. Read-only.',
    {
      workspaceId: z.string().describe('The workspace whose private prompt bucket to list'),
      name: z.string().optional().describe('Optional exact prompt name filter'),
      limit: z.number().int().min(1).max(1000).optional().describe('Maximum prompts to return'),
    },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId, name, limit }) => {
      try {
        return asText(await api.listPrompts({ workspaceId, name, limit }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'create_prompt_version',
    "Create a new versioned prompt in this workspace's private Phoenix prompt bucket (or append a new immutable version if the prompt name already exists). Optionally attach a release tag (e.g. production, staging) immediately. Requires the write scope.",
    {
      workspaceId: z.string().describe('The workspace owning the prompt'),
      name: z.string().describe('Prompt slug matching ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$, e.g. rag-answer'),
      system: z.string().optional().describe('System prompt text (shorthand if messages is omitted)'),
      user: z.string().optional().describe('User template text, e.g. Answer: {{question}} (shorthand if messages is omitted)'),
      messages: z
        .array(
          z.object({
            role: z.enum(['system', 'developer', 'user', 'assistant', 'model', 'ai', 'tool']),
            content: z.string(),
          })
        )
        .optional()
        .describe('Explicit chat template messages (overrides system/user shorthands)'),
      modelProvider: z
        .enum([
          'OPENAI',
          'AZURE_OPENAI',
          'ANTHROPIC',
          'GOOGLE',
          'DEEPSEEK',
          'XAI',
          'OLLAMA',
          'AWS',
          'CEREBRAS',
          'FIREWORKS',
          'GROQ',
          'MOONSHOT',
          'MINIMAX',
          'PERPLEXITY',
          'TOGETHER',
          'ZAI',
          'META',
        ])
        .optional()
        .describe('Model provider (default: OPENAI)'),
      modelName: z.string().optional().describe('Model name (default: gpt-4o-mini)'),
      templateFormat: z.enum(['MUSTACHE', 'F_STRING', 'NONE']).optional().describe('Template syntax (default: MUSTACHE)'),
      description: z.string().optional().describe('Version notes or change description'),
      promptDescription: z.string().optional().describe('Prompt-level description'),
      tag: z.string().optional().describe('Optional release tag to attach to the created version (e.g. production, staging)'),
    },
    {
      workspaceId: '<workspace-uuid>',
      name: 'rag-answer',
      system: 'You answer strictly from the provided workspace sources.',
      user: 'Question: {{question}}',
      tag: 'staging',
    },
    async ({
      workspaceId,
      name,
      system,
      user,
      messages,
      modelProvider,
      modelName,
      templateFormat,
      description,
      promptDescription,
      tag,
    }) => {
      try {
        const version = buildPhoenixPromptVersionData({
          messages: messages as PhoenixPromptMessage[] | undefined,
          system,
          user,
          modelProvider: modelProvider as PhoenixModelProvider | undefined,
          modelName,
          templateFormat: templateFormat as PhoenixTemplateFormat | undefined,
          description,
        });
        const created = (await api.createPromptVersion({
          workspaceId,
          name,
          promptDescription,
          version,
        })) as { data?: { id?: string } };
        if (tag && created?.data?.id) {
          await api.tagPromptVersion({ workspaceId, versionId: created.data.id, tag });
        }
        return asText(tag ? { ...created, appliedTag: tag } : created);
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_prompt',
    "Fetch a prompt version from this workspace's private Phoenix prompt bucket by latest version, release tag (e.g. production), or explicit versionId. Read-only.",
    {
      workspaceId: z.string().describe('The workspace owning the prompt'),
      name: z.string().optional().describe('Prompt name (required unless versionId is set)'),
      tag: z.string().optional().describe('Optional release tag (e.g. production, staging); defaults to latest when omitted'),
      versionId: z.string().optional().describe('Specific prompt version ID owned by this workspace'),
    },
    { workspaceId: '<workspace-uuid>', name: 'rag-answer', tag: 'production' },
    async ({ workspaceId, name, tag, versionId }) => {
      try {
        return asText(await api.getPrompt({ workspaceId, name, tag, versionId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_prompt_versions',
    "List immutable version history for a prompt in this workspace's private Phoenix prompt bucket. Read-only.",
    {
      workspaceId: z.string().describe('The workspace owning the prompt'),
      name: z.string().describe('Prompt name'),
      limit: z.number().int().min(1).max(1000).optional().describe('Maximum versions to return'),
    },
    { workspaceId: '<workspace-uuid>', name: 'rag-answer', limit: 20 },
    async ({ workspaceId, name, limit }) => {
      try {
        return asText(await api.listPromptVersions({ workspaceId, name, limit }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'tag_prompt_version',
    'Attach or move a release tag (e.g. production, staging) on a workspace-owned Phoenix prompt version. Requires the write scope.',
    {
      workspaceId: z.string().describe('The workspace owning the prompt version'),
      versionId: z.string().describe('Prompt version ID returned by create_prompt_version or list_prompt_versions'),
      tag: z.string().describe('Release tag name matching ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$, e.g. production'),
      description: z.string().optional().describe('Optional tag description'),
    },
    { workspaceId: '<workspace-uuid>', versionId: '<prompt-version-id>', tag: 'production' },
    async ({ workspaceId, versionId, tag, description }) => {
      try {
        return asText(await api.tagPromptVersion({ workspaceId, versionId, tag, description }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'delete_prompt',
    "Delete a prompt and its versions from this workspace's private Phoenix prompt bucket. Requires the delete scope.",
    {
      workspaceId: z.string().describe('The workspace owning the prompt'),
      name: z.string().describe('Prompt name to delete'),
    },
    { workspaceId: '<workspace-uuid>', name: 'old-draft-prompt' },
    async ({ workspaceId, name }) => {
      try {
        return asText(await api.deletePrompt({ workspaceId, name }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_ux_analytics',
    'Whether UX analytics (clicks, session replays with form fields masked, heatmaps) is on for a workspace, its website id and the tracking tags to add to the app. Read-only.',
    { workspaceId: z.string().describe('The workspace to check') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.getUxAnalytics({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'enable_ux_analytics',
    "Turn on UX analytics for a workspace and get the tracking tags to add to its app. Creates the workspace's website once. Needs the write scope and an owner or admin role.",
    {
      workspaceId: z.string().describe('The workspace to turn it on for'),
      domain: z.string().describe("The app's host name, e.g. app.example.com"),
    },
    { workspaceId: '<workspace-uuid>', domain: 'app.example.com' },
    async ({ workspaceId, domain }) => {
      try {
        return asText(await api.enableUxAnalytics({ workspaceId, domain }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'read_ux_analytics',
    "Read a workspace's UX analytics: stats (totals), pageviews (a series), metrics (top pages, referrers, browsers ... by type), events, sessions, replays, or active (visitors now). Read-only; the window defaults to the last 7 days.",
    {
      workspaceId: z.string().describe('The workspace whose analytics to read'),
      resource: z.enum(['stats', 'pageviews', 'metrics', 'events', 'sessions', 'replays', 'active']).describe('What to read'),
      query: z
        .record(z.string(), z.union([z.string(), z.number()]))
        .optional()
        .describe('Umami filters, e.g. {startAt: 1793000000000, endAt: 1793600000000, unit: "day", type: "path", limit: 20}'),
    },
    { workspaceId: '<workspace-uuid>', resource: 'stats' },
    async ({ workspaceId, resource, query }) => {
      try {
        return asText(await api.readUxAnalytics({ workspaceId, resource, ...(query === undefined ? {} : { query }) }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'retry_job',
    'Requeue a failed job so the worker runs it again. Requires the write scope and an owner or admin role in the workspace; a read-only key cannot call it. Use get_ops_summary to find the job id.',
    {
      workspaceId: z.string().describe('The workspace the job belongs to'),
      jobId: z.string().describe('The failed job id (from get_ops_summary or list_ops_events)'),
    },
    { workspaceId: '<workspace-uuid>', jobId: '<job-uuid>' },
    async ({ workspaceId, jobId }) => {
      try {
        return asText(await api.retryJob({ workspaceId, jobId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'register_dataset',
    'Register an immutable Parquet dataset version for historical analytics. Supply base64-encoded Parquet parts, the declared column schema, and provenance; the server inspects every footer, rejects a mismatch, assigns the next version, and derives the object keys itself. A re-export is a new version, never a mutation. Any schema is accepted; the built-in spec job-failures-by-type-month@1 needs job_type TEXT, state TEXT, created_at TIMESTAMP. Pass append: true to add new date partitions to the newest version without re-uploading earlier ones. Requires the write scope.',
    {
      workspaceId: z.string().describe('The workspace that owns the dataset'),
      dataset: z.string().describe('Lowercase dataset slug ([a-z0-9-]), stable across versions'),
      name: z.string().optional().describe('Human-readable dataset name'),
      schema: z
        .array(z.object({ name: z.string(), type: z.string() }))
        .describe('Declared columns in file order, e.g. [{name:"job_type",type:"TEXT"}]'),
      provenance: z
        .record(z.string(), z.unknown())
        .describe('Where the export came from: at least { source, exportedAt }'),
      watermark: z.string().optional().describe('Newest source instant included in the export'),
      idempotencyKey: z.string().optional().describe('Retry key; a repeat returns the same version'),
      append: z.boolean().optional().describe('Extend the newest version with these new partitions'),
      parts: z
        .array(z.object({ partition: z.string(), dataBase64: z.string() }))
        .describe('Parquet parts: partition is a YYYY-MM-DD date, dataBase64 is the file bytes'),
    },
    {
      workspaceId: '<workspace-uuid>',
      dataset: 'events',
      schema: [{ name: 'event_type', type: 'TEXT' }],
      provenance: { source: 'app', exportedAt: '2026-12-01T00:00:00Z' },
      parts: [{ partition: '2026-12-01', dataBase64: '<base64-parquet>' }],
    },
    async ({ workspaceId, dataset, name, schema, provenance, watermark, idempotencyKey, append, parts }) => {
      try {
        return asText(
          await api.registerDataset({
            workspaceId,
            dataset,
            name,
            schema,
            provenance,
            watermark,
            idempotencyKey,
            append,
            parts,
          })
        );
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'query_dataset',
    'Submit one analytical query over a dataset and return the enqueued job. Name a built-in spec (job-failures-by-type-month@1) or a workspace spec you registered (ws:<slug>@<n>, with its params). Give either datasetVersionId or dataset (a slug, which uses the newest version, pinned at submission), and optionally pin a historical DuckLake snapshot via snapshotId or snapshotSeq for time-travel queries. Poll with get_analytics_query_status. Requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace that owns the dataset'),
      datasetVersionId: z.string().optional().describe('The dataset version id returned by register_dataset'),
      dataset: z.string().optional().describe('Dataset slug; runs over its newest version'),
      snapshotId: z.string().optional().describe('Optional DuckLake snapshot UUID for time-travel queries'),
      snapshotSeq: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional DuckLake snapshot sequence number (1, 2, ...) for time-travel queries; requires dataset or datasetVersionId'),
      querySpec: z.string().describe('Spec id, e.g. job-failures-by-type-month@1 or ws:transit-error@1'),
      params: z.record(z.string(), z.unknown()).optional().describe("Values for the spec's declared params"),
      idempotencyKey: z.string().optional().describe('Retry key; defaults to one derived from the version, spec and params'),
    },
    {
      workspaceId: '<workspace-uuid>',
      dataset: 'events',
      querySpec: 'ws:daily@1',
      snapshotSeq: 2,
      params: { since: '2026-01-01' },
    },
    async ({ workspaceId, datasetVersionId, dataset, snapshotId, snapshotSeq, querySpec, params, idempotencyKey }) => {
      try {
        return asText(
          await api.submitAnalyticsQuery({
            workspaceId,
            datasetVersionId,
            dataset,
            snapshotId,
            snapshotSeq,
            querySpec,
            params,
            idempotencyKey,
          })
        );
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'register_analytics_spec',
    'Register a workspace query spec: one SELECT over a dataset, which the SQL reads as the view "data", with typed $name params (text, integer, double, boolean, date, timestamp; cast dates, e.g. CAST($since AS DATE)). It is validated against the dataset\'s schema and stored as an immutable version ws:<slug>@<n>; run it with query_dataset. Requires the write scope.',
    {
      workspaceId: z.string().describe('The workspace'),
      slug: z.string().describe('Spec slug ([a-z0-9-])'),
      dataset: z.string().describe("A registered dataset slug whose schema the SQL is checked against"),
      sql: z.string().describe('A single SELECT over the view "data"'),
      params: z
        .array(z.object({ name: z.string(), type: z.enum(['text', 'integer', 'double', 'boolean', 'date', 'timestamp']) }))
        .optional()
        .describe('Declared params; every $name in the SQL must be listed'),
    },
    { workspaceId: '<workspace-uuid>', slug: 'daily', dataset: 'events', sql: 'SELECT count(*) AS n FROM data', params: [] },
    async ({ workspaceId, slug, dataset, sql, params }) => {
      try {
        return asText(await api.registerAnalyticsSpec({ workspaceId, slug, dataset, sql, params }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_analytics_specs',
    "List the workspace's registered analytics specs with their SQL and params. Requires the read scope.",
    { workspaceId: z.string().describe('The workspace') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.listAnalyticsSpecs({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'schedule_analytics',
    "Run a spec on a schedule over a dataset's newest version and write the rows into analytics.<table> in the workspace database (replace, or upsert by key columns). Runs every everyMinutes (5 to 10080), only when a new dataset version has landed. Requires the write scope and a provisioned workspace database.",
    {
      workspaceId: z.string().describe('The workspace'),
      spec: z.string().describe('Spec id, e.g. ws:transit-error@1'),
      dataset: z.string().describe('Dataset slug'),
      params: z.record(z.string(), z.unknown()).optional().describe("Values for the spec's declared params"),
      everyMinutes: z.number().int().describe('Interval in minutes, 5 to 10080'),
      sink: z
        .object({ table: z.string(), mode: z.enum(['replace', 'upsert']), keys: z.array(z.string()).optional() })
        .describe('Where results land; keys are required for upsert'),
    },
    {
      workspaceId: '<workspace-uuid>',
      spec: 'ws:daily@1',
      dataset: 'events',
      everyMinutes: 60,
      sink: { table: 'daily_counts', mode: 'replace' },
    },
    async ({ workspaceId, spec, dataset, params, everyMinutes, sink }) => {
      try {
        return asText(await api.createAnalyticsSchedule({ workspaceId, spec, dataset, params, everyMinutes, sink }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_analytics_schedules',
    "List the workspace's analytics schedules with their next run time and the dataset version each last ran on. Requires the read scope.",
    { workspaceId: z.string().describe('The workspace') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.listAnalyticsSchedules({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'schedule_pg_export',
    'Schedule a read-only export from a table in the workspace Postgres database into a Zstd-compressed Parquet DuckLake dataset in R2. Supports snapshot mode (full snapshot each run) or incremental append mode (requires watermarkColumn; exports only rows where watermarkColumn > lastWatermark). Runs every everyMinutes (5 to 10080). Requires the write scope and a provisioned workspace database.',
    {
      workspaceId: z.string().describe('The workspace'),
      dataset: z.string().describe('Target DuckLake dataset slug, e.g. events-archive'),
      sourceSchema: z.string().optional().describe('Source Postgres schema (defaults to public)'),
      sourceTable: z.string().describe('Source Postgres table name'),
      watermarkColumn: z.string().optional().describe('Monotonic column (e.g. id or created_at); required for append mode'),
      mode: z.enum(['snapshot', 'append']).optional().describe('Export mode: snapshot (default) or incremental append'),
      everyMinutes: z.number().int().describe('Interval in minutes, 5 to 10080'),
    },
    {
      workspaceId: '<workspace-uuid>',
      dataset: 'events-archive',
      sourceSchema: 'public',
      sourceTable: 'events',
      watermarkColumn: 'id',
      mode: 'append',
      everyMinutes: 60,
    },
    async ({ workspaceId, dataset, sourceSchema, sourceTable, watermarkColumn, mode, everyMinutes }) => {
      try {
        return asText(
          await api.createAnalyticsExport({
            workspaceId,
            dataset,
            sourceSchema,
            sourceTable,
            watermarkColumn,
            mode,
            everyMinutes,
          })
        );
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'list_pg_exports',
    "List the workspace's scheduled Postgres -> Parquet exports with their last run time, watermark, row count, and error status. Requires the read scope.",
    { workspaceId: z.string().describe('The workspace') },
    { workspaceId: '<workspace-uuid>' },
    async ({ workspaceId }) => {
      try {
        return asText(await api.listAnalyticsExports({ workspaceId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'run_pg_export',
    'Trigger an immediate Postgres -> Parquet export run for an existing export schedule. Requires the write scope.',
    {
      workspaceId: z.string().describe('The workspace'),
      exportId: z.string().describe('The export schedule id'),
      idempotencyKey: z.string().optional().describe('Optional idempotency key for safe retries'),
    },
    { workspaceId: '<workspace-uuid>', exportId: '<export-uuid>' },
    async ({ workspaceId, exportId, idempotencyKey }) => {
      try {
        return asText(await api.runAnalyticsExport({ workspaceId, exportId, idempotencyKey }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_analytics_query_status',
    'Read one analytics job: its state (queued, running, completed, failed), error code and summary on failure, and -- once completed -- the result id and artifact metadata. Requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace that owns the job'),
      jobId: z.string().describe('The job id returned by query_dataset'),
    },
    { workspaceId: '<workspace-uuid>', jobId: '<job-uuid>' },
    async ({ workspaceId, jobId }) => {
      try {
        return asText(await api.getAnalyticsQueryStatus({ workspaceId, jobId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  registerTool(
    'get_analytics_result',
    'Fetch a completed analytics result: its metadata plus a short-lived download URL for the derived Parquet artifact (the content route on a local backend). Requires the read scope.',
    {
      workspaceId: z.string().describe('The workspace that owns the result'),
      resultId: z.string().describe('The result id from get_analytics_query_status'),
    },
    { workspaceId: '<workspace-uuid>', resultId: '<result-uuid>' },
    async ({ workspaceId, resultId }) => {
      try {
        return asText(await api.getAnalyticsResult({ workspaceId, resultId }));
      } catch (error) {
        return asError(error);
      }
    }
  );

  if (mode === 'thin') {
    server.tool(
      'search_tools',
      'Search tools available to your current API key and surface scope. Returns matching tool names, descriptions, example arguments, and JSON input schemas so you can invoke them with call_tool.',
      {
        query: z.string().describe('Keywords, surface name (rag, graph, files, analytics, sql, ledger, ops, traces, ux, workspaces, keys), or task description'),
        limit: z.number().int().min(1).max(20).optional().describe('Maximum matching tools to return (default 8, max 20)'),
      },
      async ({ query, limit }) => {
        const cap = limit ?? 8;
        const available = Array.from(catalog.values()).filter((entry) => entry.enabled);
        const scored = available
          .map((entry, index) => ({ entry, index, score: scoreToolMatch(entry, query) }))
          .filter((item) => item.score > 0)
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
          .slice(0, cap);

        const blocked = Array.from(catalog.values())
          .filter((entry) => !entry.enabled && entry.disabledReason === 'capability')
          .map((entry, index) => ({ entry, index, score: scoreToolMatch(entry, query) }))
          .filter((item) => item.score > 0)
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
          .slice(0, 5)
          .map(({ entry }) => ({
            name: entry.name,
            surface: entry.surface,
            reason:
              entry.name === 'create_workspace'
                ? "Disabled for workspace-scoped tokens (requires an account-wide Octo token). Ask a human/owner to create the workspace or connect an account-wide Octo key — do not substitute another connector's tool."
                : `Disabled for this key's scopes/capabilities (missing required action '${TOOL_ACTIONS[entry.name] ?? 'unknown'}'). Do not substitute another connector's tool.`,
          }));

        return asText({
          query,
          totalAvailable: available.length,
          matches: scored.map(({ entry }) => ({
            name: entry.name,
            surface: entry.surface,
            description: entry.description,
            exampleArgs: entry.exampleArgs,
            inputSchema: entry.inputSchema,
          })),
          ...(blocked.length > 0 ? { blockedMatches: blocked } : {}),
        });
      }
    );

    server.tool(
      'call_tool',
      'Invoke one Octo tool discovered via search_tools. Refuses tools outside your key scopes/capabilities or configured surfaces.',
      {
        name: z.string().describe('Exact tool name from search_tools'),
        arguments: z.record(z.string(), z.unknown()).optional().describe('JSON arguments matching the tool inputSchema'),
      },
      async ({ name, arguments: rawArgs }) => {
        const entry = catalog.get(name);
        if (!entry || !entry.enabled) {
          return asError(`Tool ${name} is not available for this key's scopes/capabilities`);
        }
        const parsed = entry.zodSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          const summary = parsed.error.issues
            .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
            .join('; ');
          return asError(`Invalid arguments for tool ${name}: ${summary}`);
        }
        return entry.handler(parsed.data);
      }
    );
  }

  return server;
}
