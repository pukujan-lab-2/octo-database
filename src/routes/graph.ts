/**
 * Workspace graph machinery (Slice M2 — ArcadeDB).
 *
 * Seven routes, one family, dispatched by src/server/index.ts:
 *   - POST /api/graph/query       (read,  member+)   read-only Cypher/SQL/Gremlin as `_ro`
 *   - POST /api/graph/execute     (write, operator+) read-write Cypher/SQL/Gremlin/DDL as `_rw` (refuses `ledger`)
 *   - POST /api/graph/upsert      (write, operator+) idempotent batch node + typed edge upsert (refuses `ledger`)
 *   - GET  /api/graph/schema      (read,  member+)   vertex types, edge types, properties, indexes, counts
 *   - GET  /api/graph/namespaces  (read,  member+)   provisioned graph namespaces for the workspace
 *   - POST /api/graph/project     (write, operator+) rebuild reserved `ledger` namespace from epistemic ledger
 *   - GET  /api/graph/health      (read,  member+)   projection staleness/watermark + ArcadeDB status & namespace count
 *
 * Every route enforces authentication, scope, workspace binding, and workspace
 * membership BEFORE input validation of non-workspace fields and BEFORE checking
 * whether the graph engine is configured (`503 GRAPH_NOT_CONFIGURED`).
 */

import {
  assertReadOnlyQuery,
  DEFAULT_APP_NAMESPACE,
  GraphError,
  GraphParam,
  LEDGER_NAMESPACE,
  validateGraphLanguage,
  validateNamespace,
} from '../graph/arcadedb-client';
import { GRAPH_SCHEMA_VERSION, projectWorkspaceGraph } from '../graph/projector';
import {
  authenticateRequest,
  keyWorkspaceMatches,
  requireScope,
  roleAllows,
  scopeDenied,
} from '../server/auth-context';
import {
  dbEpistemicWatermark,
  dbFindRelatedNotesForEntity,
  dbGetGraphProjection,
  dbGetGraphSummary,
  dbGetWorkspaceMembership,
  dbListGraphNamespaces,
  dbReadEpistemicGraph,
  dbUpsertGraphProjection,
  dbUpsertGraphSummary,
  type GraphSummaryGalaxyRecord,
} from '../server/db';
import { readJsonObject, requireUuid, sendJson } from '../server/http';
import { graphClient } from '../server/runtime';
import type { GraphUpsertEdge, GraphUpsertNode } from '../types/graph';
import { IncomingMessage, ServerResponse } from 'http';

function sendGraphError(
  res: ServerResponse,
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string
): void {
  if (error instanceof GraphError) {
    if (
      error.code === 'INVALID_NAMESPACE' ||
      error.code === 'INVALID_LANGUAGE' ||
      error.code === 'RESERVED_NAMESPACE' ||
      error.code === 'INVALID_UPSERT_PAYLOAD' ||
      error.code === 'INVALID_WORKSPACE_ID'
    ) {
      sendJson(res, 400, { error: error.code, message: error.message });
      return;
    }
    if (error.code === 'READ_ONLY_VIOLATION') {
      sendJson(res, 403, { error: error.code, message: error.message });
      return;
    }
    sendJson(res, 502, { error: fallbackCode, message: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 502, { error: fallbackCode, message: message || fallbackMessage });
}

function sanitizeReadParams(raw: unknown): Record<string, GraphParam> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, GraphParam> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
      out[name] = value as string | number | boolean | null;
    } else if (
      Array.isArray(value) &&
      value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
    ) {
      out[name] = value as Array<string | number | boolean | null>;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTimeoutMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

/**
 * Resolves a JSON-body namespace field: absent/null falls back, present values must
 * be strings — `String(...)` coercion of numbers/objects/arrays is rejected instead.
 */
function parseNamespaceField(raw: unknown, fallback: string): string {
  if (raw === undefined || raw === null) return validateNamespace(fallback);
  if (typeof raw !== 'string') {
    throw new GraphError('INVALID_NAMESPACE', 'namespace must be a string');
  }
  return validateNamespace(raw);
}

export async function handleGraphRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const pathname = url.pathname;

  // 1. POST /api/graph/project -- rebuild reserved `ledger` namespace from canonical epistemic rows.
  if (pathname === '/api/graph/project' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const body = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = body['workspaceId'];

    if (!workspaceId || typeof workspaceId !== 'string') {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to project a graph' });
      return true;
    }

    if (!graphClient) {
      sendJson(res, 503, {
        error: 'GRAPH_NOT_CONFIGURED: set OCTO_GRAPH_URL to project a workspace graph',
      });
      return true;
    }

    const data = await dbReadEpistemicGraph(workspaceId);
    const watermark = (await dbEpistemicWatermark(workspaceId)) ?? new Date(0).toISOString();

    try {
      const counts = await projectWorkspaceGraph(graphClient, workspaceId, data);
      await dbUpsertGraphProjection({
        workspaceId,
        schemaVersion: GRAPH_SCHEMA_VERSION,
        sourceWatermark: watermark,
        ...counts,
        status: 'projected',
        lastError: null,
      });
      sendJson(res, 200, {
        workspaceId,
        namespace: LEDGER_NAMESPACE,
        sourceWatermark: watermark,
        schemaVersion: GRAPH_SCHEMA_VERSION,
        ...counts,
        status: 'projected',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[graph/project] workspace=${workspaceId} failed:`, message);
      await dbUpsertGraphProjection({
        workspaceId,
        schemaVersion: GRAPH_SCHEMA_VERSION,
        sourceWatermark: watermark,
        entityCount: 0,
        claimCount: 0,
        evidenceCount: 0,
        relationCount: 0,
        status: 'failed',
        lastError: message,
      });
      sendJson(res, 502, { error: 'GRAPH_PROJECTION_FAILED', message });
    }
    return true;
  }

  // 2. GET /api/graph/health -- projection staleness/watermark + ArcadeDB engine & namespace count.
  if (pathname === '/api/graph/health' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId') ?? '';
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const [projection, liveWatermark, namespaces] = await Promise.all([
      dbGetGraphProjection(workspaceId),
      dbEpistemicWatermark(workspaceId),
      dbListGraphNamespaces(workspaceId),
    ]);
    const stale =
      !projection ||
      (liveWatermark !== null &&
        new Date(liveWatermark).getTime() > new Date(projection.sourceWatermark).getTime());

    sendJson(res, 200, {
      workspaceId,
      engine: 'arcadedb',
      configured: Boolean(graphClient),
      stale,
      liveWatermark,
      projection,
      namespaceCount: namespaces.length,
      namespaces: namespaces.map((entry) => entry.namespace),
    });
    return true;
  }

  // 3. POST /api/graph/query -- mediated read-only Cypher/SQL/Gremlin query as `_ro`.
  if (pathname === '/api/graph/query' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = parsed['workspaceId'];

    if (!workspaceId || typeof workspaceId !== 'string') {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const rawQuery = parsed['query'];
    if (!rawQuery || typeof rawQuery !== 'string' || rawQuery.trim().length === 0) {
      sendJson(res, 400, { error: 'workspaceId and query are required' });
      return true;
    }

    let namespace: string;
    let language: 'cypher' | 'sql' | 'gremlin';
    try {
      namespace = parseNamespaceField(parsed['namespace'], LEDGER_NAMESPACE);
      language = validateGraphLanguage(parsed['language'] ?? 'cypher');
      assertReadOnlyQuery(language, rawQuery);
    } catch (error) {
      sendGraphError(res, error, 'INVALID_GRAPH_QUERY', 'Invalid graph query');
      return true;
    }

    if (!graphClient) {
      sendJson(res, 503, {
        error: 'GRAPH_NOT_CONFIGURED: set OCTO_GRAPH_URL to query a workspace graph',
      });
      return true;
    }

    const safeParams = sanitizeReadParams(parsed['params']);
    const timeoutMs = parseTimeoutMs(parsed['timeoutMs']);

    try {
      const result = await graphClient.roQuery(workspaceId, rawQuery, safeParams, {
        namespace,
        language,
        timeoutMs,
      });
      sendJson(res, 200, {
        query: rawQuery,
        namespace,
        language,
        rows: result.rows,
        metadata: result.metadata,
      });
    } catch (error) {
      sendGraphError(res, error, 'GRAPH_QUERY_FAILED', 'the graph engine rejected the query');
    }
    return true;
  }

  // 4. POST /api/graph/execute -- read-write Cypher/SQL/Gremlin or schema DDL as `_rw` (refuses `ledger`).
  if (pathname === '/api/graph/execute' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = parsed['workspaceId'];

    if (!workspaceId || typeof workspaceId !== 'string') {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to execute graph commands' });
      return true;
    }

    const rawCommand = parsed['command'] ?? parsed['query'];
    if (!rawCommand || typeof rawCommand !== 'string' || rawCommand.trim().length === 0) {
      sendJson(res, 400, { error: 'command is required' });
      return true;
    }

    let namespace: string;
    let language: 'cypher' | 'sql' | 'gremlin';
    try {
      namespace = parseNamespaceField(parsed['namespace'], DEFAULT_APP_NAMESPACE);
      if (namespace === LEDGER_NAMESPACE) {
        throw new GraphError(
          'RESERVED_NAMESPACE',
          "The 'ledger' namespace is reserved and managed by project_graph (POST /api/graph/project) and cannot be mutated directly. Use an app-owned namespace such as 'default' or 'code'."
        );
      }
      language = validateGraphLanguage(parsed['language'] ?? 'cypher');
    } catch (error) {
      sendGraphError(res, error, 'INVALID_GRAPH_COMMAND', 'Invalid graph command');
      return true;
    }

    if (!graphClient) {
      sendJson(res, 503, {
        error: 'GRAPH_NOT_CONFIGURED: set OCTO_GRAPH_URL to execute graph commands',
      });
      return true;
    }

    const rawParams = parsed['params'];
    const params =
      rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? (rawParams as Record<string, unknown>)
        : undefined;
    const timeoutMs = parseTimeoutMs(parsed['timeoutMs']);

    try {
      const result = await graphClient.execute(workspaceId, rawCommand, params, {
        namespace,
        language,
        timeoutMs,
      });
      sendJson(res, 200, {
        command: rawCommand,
        namespace,
        language,
        rows: result.rows,
        metadata: result.metadata,
      });
    } catch (error) {
      sendGraphError(res, error, 'GRAPH_EXECUTE_FAILED', 'the graph engine rejected the command');
    }
    return true;
  }

  // 5. POST /api/graph/upsert -- structured idempotent batch node + typed edge upsert (refuses `ledger`).
  if (pathname === '/api/graph/upsert' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = parsed['workspaceId'];

    if (!workspaceId || typeof workspaceId !== 'string') {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to upsert graph data' });
      return true;
    }

    let namespace: string;
    try {
      namespace = parseNamespaceField(parsed['namespace'], DEFAULT_APP_NAMESPACE);
      if (namespace === LEDGER_NAMESPACE) {
        throw new GraphError(
          'RESERVED_NAMESPACE',
          "The 'ledger' namespace is reserved and managed by project_graph (POST /api/graph/project) and cannot be mutated directly. Use an app-owned namespace such as 'default' or 'code'."
        );
      }
    } catch (error) {
      sendGraphError(res, error, 'INVALID_GRAPH_UPSERT', 'Invalid graph upsert');
      return true;
    }

    const nodes = parsed['nodes'] === undefined ? [] : parsed['nodes'];
    const edges = parsed['edges'] === undefined ? [] : parsed['edges'];
    if (!Array.isArray(nodes) || !Array.isArray(edges)) {
      sendJson(res, 400, { error: 'INVALID_UPSERT_PAYLOAD', message: 'nodes and edges must be arrays' });
      return true;
    }

    if (!graphClient) {
      sendJson(res, 503, {
        error: 'GRAPH_NOT_CONFIGURED: set OCTO_GRAPH_URL to upsert graph data',
      });
      return true;
    }

    try {
      const result = await graphClient.upsert(workspaceId, {
        namespace,
        nodes: nodes as GraphUpsertNode[],
        edges: edges as GraphUpsertEdge[],
      });
      sendJson(res, 200, { workspaceId, ...result });
    } catch (error) {
      sendGraphError(res, error, 'GRAPH_UPSERT_FAILED', 'the graph engine rejected the upsert');
    }
    return true;
  }

  // 6. GET /api/graph/schema -- introspect vertex types, edge types, properties, indexes, and counts.
  if (pathname === '/api/graph/schema' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId') ?? '';
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const rawNamespace = url.searchParams.get('namespace');
    let namespace: string;
    try {
      // `null` means the param is absent (use the default); an explicit `?namespace=`
      // empty string must fail validation instead of silently coercing to 'default'.
      namespace = validateNamespace(rawNamespace === null ? DEFAULT_APP_NAMESPACE : rawNamespace);
    } catch (error) {
      sendGraphError(res, error, 'INVALID_NAMESPACE', 'Invalid graph namespace');
      return true;
    }

    if (!graphClient) {
      sendJson(res, 503, {
        error: 'GRAPH_NOT_CONFIGURED: set OCTO_GRAPH_URL to inspect a workspace graph schema',
      });
      return true;
    }

    try {
      const schema = await graphClient.getSchema(workspaceId, namespace);
      sendJson(res, 200, { workspaceId, ...schema });
    } catch (error) {
      sendGraphError(res, error, 'GRAPH_SCHEMA_FAILED', 'the graph engine rejected the schema lookup');
    }
    return true;
  }

  // 7. GET /api/graph/namespaces -- list provisioned graph namespaces for the workspace.
  if (pathname === '/api/graph/namespaces' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId') ?? '';
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const namespaces = await dbListGraphNamespaces(workspaceId);
    sendJson(res, 200, {
      workspaceId,
      engine: 'arcadedb',
      configured: Boolean(graphClient),
      namespaces,
    });
    return true;
  }

  // 8. POST /api/graph/summary -- cached, self-updating Universe & Galaxy brief.
  if (pathname === '/api/graph/summary' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const body = (await readJsonObject(req)) as Record<string, unknown>;

    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    let namespace: string;
    try {
      namespace = validateNamespace(
        typeof body.namespace === 'string' && body.namespace.trim() ? body.namespace : DEFAULT_APP_NAMESPACE
      );
    } catch (error) {
      sendGraphError(res, error, 'INVALID_GRAPH_NAMESPACE', 'invalid namespace');
      return true;
    }

    const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, 128) : '';
    const forceRefresh = body.forceRefresh === true;
    if (!fingerprint) {
      sendJson(res, 400, { error: 'fingerprint is required' });
      return true;
    }

    const existing = await dbGetGraphSummary(workspaceId, namespace).catch(() => null);
    if (existing && existing.fingerprint === fingerprint && !forceRefresh) {
      sendJson(res, 200, { ...existing, cached: true });
      return true;
    }

    const totalVertices = typeof body.totalVertices === 'number' && Number.isFinite(body.totalVertices) ? body.totalVertices : 0;
    const totalEdges = typeof body.totalEdges === 'number' && Number.isFinite(body.totalEdges) ? body.totalEdges : 0;
    const rawGalaxies = Array.isArray(body.galaxies) ? body.galaxies.slice(0, 12) : [];

    interface GalaxySummaryInput {
      id: string;
      name: string;
      dominantType: string;
      nodeCount: number;
      sampleLabels: string[];
      topRelations: string[];
      fallbackSummary: string;
      highlights: string[];
    }

    const galaxyInputs: GalaxySummaryInput[] = rawGalaxies
      .filter((g): g is Record<string, unknown> => Boolean(g) && typeof g === 'object')
      .map((g, idx) => ({
        id: typeof g.id === 'string' ? g.id : `galaxy-${idx + 1}`,
        name: typeof g.name === 'string' ? g.name.slice(0, 64) : `Galaxy ${idx + 1}`,
        dominantType: typeof g.dominantType === 'string' ? g.dominantType.slice(0, 40) : 'Vertex',
        nodeCount: typeof g.nodeCount === 'number' ? g.nodeCount : 0,
        sampleLabels: Array.isArray(g.sampleLabels)
          ? g.sampleLabels.filter((x): x is string => typeof x === 'string').slice(0, 6)
          : [],
        topRelations: Array.isArray(g.topRelations)
          ? g.topRelations.filter((x): x is string => typeof x === 'string').slice(0, 4)
          : [],
        fallbackSummary: typeof g.fallbackSummary === 'string' ? g.fallbackSummary.slice(0, 320) : '',
        highlights: Array.isArray(g.highlights)
          ? g.highlights.filter((x): x is string => typeof x === 'string').slice(0, 4)
          : [],
      }));

    // Build deterministic fallback brief first (always 100% factual & zero-error)
    const galaxyNames = galaxyInputs.slice(0, 3).map((g) => g.name);
    let overview =
      galaxyInputs.length > 0
        ? `This "${namespace}" graph maps ${totalVertices} stars and ${totalEdges} connections organized into ${galaxyInputs.length} natural ${galaxyInputs.length === 1 ? 'galaxy' : 'galaxies'}${galaxyNames.length > 0 ? ` — led by ${galaxyNames.join(', ')}` : ''}. Click any galaxy to fly straight to it or click a star to inspect its story and direct links.`
        : `This "${namespace}" graph currently has ${totalVertices} stars and ${totalEdges} connections.`;

    let summarizedGalaxies: GraphSummaryGalaxyRecord[] = galaxyInputs.map((g) => ({
      id: g.id,
      name: g.name,
      summary: g.fallbackSummary || `Groups ${g.nodeCount} ${g.dominantType.toLowerCase()} stars.`,
      highlights: g.highlights,
    }));
    let modelUsed = 'heuristic';

    // Optional AI enrichment when a chat summary endpoint is configured
    const summaryBaseUrl = (process.env.OCTO_GRAPH_SUMMARY_URL || process.env.OCTO_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
    const summaryModel = (process.env.OCTO_GRAPH_SUMMARY_MODEL || process.env.OCTO_LLM_MODEL || '').trim();
    const summaryApiKey = (process.env.OCTO_GRAPH_SUMMARY_API_KEY || process.env.OCTO_LLM_API_KEY || '').trim();

    if (summaryBaseUrl && summaryModel && galaxyInputs.length > 0) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        const llmRes = await fetch(`${summaryBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(summaryApiKey ? { Authorization: `Bearer ${summaryApiKey}` } : {}),
          },
          body: JSON.stringify({
            model: summaryModel,
            temperature: 0.2,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content:
                  'You write concise, plain-English summaries of knowledge graphs. Return strict JSON: {"overview":"2-sentence plain-English brief","galaxies":[{"id":"...","summary":"1-2 sentence plain-English summary"}]}. Only state facts present in the input.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  namespace,
                  totalVertices,
                  totalEdges,
                  galaxies: galaxyInputs.map((g) => ({
                    id: g.id,
                    name: g.name,
                    dominantType: g.dominantType,
                    nodeCount: g.nodeCount,
                    sampleLabels: g.sampleLabels,
                    topRelations: g.topRelations,
                  })),
                }),
              },
            ],
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (llmRes.ok) {
          const payload = (await llmRes.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const content = payload.choices?.[0]?.message?.content;
          if (typeof content === 'string' && content.trim()) {
            const parsed = JSON.parse(content) as {
              overview?: string;
              galaxies?: Array<{ id?: string; summary?: string }>;
            };
            if (typeof parsed.overview === 'string' && parsed.overview.trim()) {
              overview = parsed.overview.trim().slice(0, 600);
              modelUsed = summaryModel;
            }
            if (Array.isArray(parsed.galaxies)) {
              const byId = new Map(
                parsed.galaxies
                  .filter((g) => typeof g?.id === 'string' && typeof g?.summary === 'string')
                  .map((g) => [g.id!, g.summary!.trim().slice(0, 320)])
              );
              summarizedGalaxies = summarizedGalaxies.map((g) => ({
                ...g,
                summary: byId.get(g.id) || g.summary,
              }));
            }
          }
        }
      } catch {
        // Fail open to deterministic factual summary
      }
    }

    try {
      const saved = await dbUpsertGraphSummary(workspaceId, namespace, {
        fingerprint,
        overview,
        galaxies: summarizedGalaxies,
        model: modelUsed,
      });
      sendJson(res, 200, { ...saved, cached: false });
    } catch {
      sendJson(res, 200, {
        workspaceId,
        namespace,
        fingerprint,
        overview,
        galaxies: summarizedGalaxies,
        model: modelUsed,
        updatedAt: new Date().toISOString(),
        cached: false,
      });
    }
    return true;
  }

  // 9. POST /api/graph/node-summary -- cached, human-prose summary for a clicked planet/person/project.
  if (pathname === '/api/graph/node-summary' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const body = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : '';
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    let namespace: string;
    try {
      namespace = validateNamespace(
        typeof body.namespace === 'string' && body.namespace.trim() ? body.namespace : DEFAULT_APP_NAMESPACE
      );
    } catch (error) {
      sendGraphError(res, error, 'INVALID_GRAPH_NAMESPACE', 'invalid namespace');
      return true;
    }

    const nodeId = typeof body.nodeId === 'string' ? body.nodeId.trim().slice(0, 80) : '';
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 120) : '';
    const nodeType = typeof body.nodeType === 'string' ? body.nodeType.trim().slice(0, 60) : 'Item';
    const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, 128) : '';
    const forceRefresh = body.forceRefresh === true;

    if (!nodeId || !label || !fingerprint) {
      sendJson(res, 400, { error: 'nodeId, label, and fingerprint are required' });
      return true;
    }

    const cacheKey = `${namespace}::node::${nodeId}`.slice(0, 160);
    const isMultiNode = Array.isArray(body.pinnedNodes) && body.pinnedNodes.length >= 2;
    const relatedNotes = !isMultiNode
      ? await dbFindRelatedNotesForEntity(workspaceId, label, 5).catch(() => [])
      : [];

    const fullFingerprint = `${fingerprint}::notes:${relatedNotes.length}`.slice(0, 128);
    const existing = await dbGetGraphSummary(workspaceId, cacheKey).catch(() => null);
    if (existing && existing.fingerprint === fullFingerprint && !forceRefresh) {
      sendJson(res, 200, {
        nodeId,
        summary: existing.overview,
        relatedNotes,
        model: existing.model,
        updatedAt: existing.updatedAt,
        cached: true,
      });
      return true;
    }

    const rawProps = body.properties && typeof body.properties === 'object' ? (body.properties as Record<string, unknown>) : {};
    const rawRelated = Array.isArray(body.related) ? body.related.slice(0, 20) : [];
    const rawTwoHop = Array.isArray(body.twoHopPaths)
      ? body.twoHopPaths.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 12)
      : [];
    const rawPinned = Array.isArray(body.pinnedNodes)
      ? body.pinnedNodes
          .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === 'object')
          .slice(0, 8)
          .map((p) => ({
            label: typeof p.label === 'string' ? p.label : '',
            type: typeof p.type === 'string' ? p.type : '',
          }))
          .filter((p) => p.label)
      : [];

    // Strip ugly technical database keys before summarizing
    const cleanProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (['@rid', '@type', '@cat', 'key', 'id', 'rid', 'sql_node_type', 'node_type', 'vertex_type'].includes(k.toLowerCase())) {
        continue;
      }
      if (v !== null && v !== undefined && String(v).trim() !== '' && v !== 'not_checked') {
        cleanProps[k] = v;
      }
    }

    const relatedClean = rawRelated
      .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
      .map((r) => ({
        relation: typeof r.relation === 'string' ? r.relation.replace(/_/g, ' ').toLowerCase() : 'connected to',
        label: typeof r.label === 'string' ? r.label : '',
        type: typeof r.type === 'string' ? r.type : '',
      }))
      .filter((r) => r.label);

    // Build a clean human-readable fallback first
    const company = typeof cleanProps.company === 'string' ? cleanProps.company : typeof cleanProps.organization === 'string' ? cleanProps.organization : null;
    const status = typeof cleanProps.opportunity_status === 'string' ? cleanProps.opportunity_status.replace(/_/g, ' ') : typeof cleanProps.status === 'string' ? cleanProps.status.replace(/_/g, ' ') : null;
    const relSample = relatedClean.slice(0, 3).map((r) => `${r.label} (${r.relation})`).join(', ');

    let summary = isMultiNode
      ? `Comparing ${rawPinned.map((p) => p.label).join(', ')}${rawTwoHop.length > 0 ? ` — linked via ${rawTwoHop.slice(0, 2).join('; ')}` : ''}.`
      : `${label} is a ${nodeType.toLowerCase()}${company ? ` at ${company}` : ''}${status ? ` — currently marked as ${status}` : ''}.${relSample ? ` Connected to ${relSample}.` : ''}${rawTwoHop.length > 0 ? ` Broader 2-hop reach: ${rawTwoHop.slice(0, 2).join('; ')}.` : ''}`;
    let modelUsed = 'heuristic';

    const summaryBaseUrl = (process.env.OCTO_GRAPH_SUMMARY_URL || process.env.OCTO_LLM_BASE_URL || '').trim().replace(/\/+$/, '');
    const summaryModel = (process.env.OCTO_GRAPH_SUMMARY_MODEL || process.env.OCTO_LLM_MODEL || '').trim();
    const summaryApiKey = (process.env.OCTO_GRAPH_SUMMARY_API_KEY || process.env.OCTO_LLM_API_KEY || '').trim();

    if (summaryBaseUrl && summaryModel) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        const llmRes = await fetch(`${summaryBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(summaryApiKey ? { Authorization: `Bearer ${summaryApiKey}` } : {}),
          },
          body: JSON.stringify({
            model: summaryModel,
            temperature: 0.25,
            messages: [
              {
                role: 'system',
                content: isMultiNode
                  ? 'Write a clear 3-sentence plain-English synthesis explaining how these selected people, companies, projects, or opportunities relate to each other across 1-hop and 2-hop connections. Highlight shared bridges, people, or themes. Never mention database IDs, technical keys, or JSON. Only use facts provided.'
                  : 'Write a warm, insightful 2-4 sentence plain-English summary of this person, company, project, event, or opportunity in the user\'s personal knowledge graph. Prioritize facts from the user\'s saved workspace notes/documents if present, along with where they work or what it relates to, current status, and direct + 2-hop connected people/projects. Never mention database IDs, technical keys, or JSON.',
              },
              {
                role: 'user',
                content: JSON.stringify(
                  isMultiNode
                    ? {
                        selectedItems: rawPinned,
                        connectingPaths: rawTwoHop,
                        directConnections: relatedClean,
                      }
                    : {
                        name: label,
                        category: nodeType,
                        details: cleanProps,
                        directConnections: relatedClean,
                        twoHopConnections: rawTwoHop,
                        workspaceNotes: relatedNotes.map((n) => ({
                          title: n.title,
                          excerpt: n.snippet,
                        })),
                      }
                ),
              },
            ],
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (llmRes.ok) {
          const payload = (await llmRes.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const content = payload.choices?.[0]?.message?.content;
          if (typeof content === 'string' && content.trim()) {
            summary = content.trim().replace(/^["']|["']$/g, '').slice(0, 600);
            modelUsed = summaryModel;
          }
        }
      } catch {
        // Fail open to clean factual summary
      }
    }

    try {
      const saved = await dbUpsertGraphSummary(workspaceId, cacheKey, {
        fingerprint: fullFingerprint,
        overview: summary,
        galaxies: [],
        model: modelUsed,
      });
      sendJson(res, 200, {
        nodeId,
        summary: saved.overview,
        relatedNotes,
        model: saved.model,
        updatedAt: saved.updatedAt,
        cached: false,
      });
    } catch {
      sendJson(res, 200, {
        nodeId,
        summary,
        relatedNotes,
        model: modelUsed,
        updatedAt: new Date().toISOString(),
        cached: false,
      });
    }
    return true;
  }

  return false;
}
