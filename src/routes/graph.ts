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
  dbGetGraphProjection,
  dbGetWorkspaceMembership,
  dbListGraphNamespaces,
  dbReadEpistemicGraph,
  dbUpsertGraphProjection,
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

  return false;
}
