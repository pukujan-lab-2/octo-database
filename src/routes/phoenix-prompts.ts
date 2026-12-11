/**
 * Workspace-isolated Phoenix Prompts through a workspace's otel routes.
 *
 * One Phoenix instance serves every Octo workspace. Phoenix's `/v1/prompts` and
 * `/v1/prompt_versions` endpoints live in one global bucket with no built-in
 * workspace separation. Octo creates a strict per-workspace prompt bucket:
 *
 * - Every prompt name is validated against Phoenix's Identifier grammar
 *   (`^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$`) and prefixed upstream with
 *   `ws_<workspace_uuid_hex>__<name>`. On responses, Octo strips that prefix so
 *   each workspace sees clean names (`rag-answer`) and two workspaces can both
 *   own a prompt with the same name without colliding.
 * - Prompt listing (`GET /v1/prompts`) paginates Phoenix and returns ONLY rows
 *   whose upstream name begins with this workspace's `ws_<hex>__` prefix.
 * - Global Relay IDs (`prompt_identifier` when not a workspace-local name,
 *   `source_prompt_id`, and every `prompt_version_id`) are verified against
 *   `octo.phoenix_resources` (protected by RLS + `tenant_scope_fence`). Any ID
 *   not owned by this workspace answers `404` without contacting Phoenix.
 * - Prompt/version creation and reads automatically record returned IDs in
 *   `octo.phoenix_resources` (`prompt`, `prompt_version`).
 *
 * Compatible with `@arizeai/phoenix-client` / `arize-phoenix-client` pointed at
 * `/api/workspaces/<id>/otel` using a normal Octo workspace key.
 */

import { authenticateRequest, keyWorkspaceMatches, requireScope, scopeDenied } from '../server/auth-context';
import {
  dbDeletePhoenixResource,
  dbGetWorkspaceById,
  dbGetWorkspaceMembership,
  dbPhoenixResourceOwned,
  dbRecordPhoenixResources,
  type PhoenixResourceKind,
} from '../server/db';
import { sendJson } from '../server/http';
import { UUID_PATTERN } from '../server/runtime';
import type { IncomingMessage, ServerResponse } from 'http';

const BODY_MAX_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 30_000;
const LIST_PAGE = 100;
const LIST_MAX_PAGES = 50;

const ROUTE = /^\/api\/workspaces\/([^/]+)\/otel\/(v1\/(?:prompts|prompt_versions)(?:\/[^/]+){0,3})$/;

/** Phoenix Identifier grammar (from Phoenix v20 OpenAPI spec). */
export const PHOENIX_IDENTIFIER_RE = /^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$/;
/** Reserved workspace-bucket prefix so callers cannot forge another workspace's bucket name. */
const RESERVED_BUCKET_PREFIX_RE = /^ws_[0-9a-f]{32}__/;
/** Phoenix global Relay IDs are base64 strings (e.g. UHJvbXB0OjE=). */
const ID_SEGMENT_RE = /^[A-Za-z0-9+=_-]{1,200}$/;

export function workspacePromptPrefix(workspaceId: string): string {
  return `ws_${workspaceId.toLowerCase().replace(/-/g, '')}__`;
}

export function isValidLocalPromptName(name: string): boolean {
  return name.length >= 1 && name.length <= 120 && PHOENIX_IDENTIFIER_RE.test(name) && !RESERVED_BUCKET_PREFIX_RE.test(name);
}

type Op =
  | 'listPrompts'
  | 'createPrompt'
  | 'patchPrompt'
  | 'deletePrompt'
  | 'listVersions'
  | 'createVersion'
  | 'getLatest'
  | 'getByTag'
  | 'getVersion'
  | 'listVersionTags'
  | 'createVersionTag'
  | 'deleteVersionTag';

const OPS: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; pattern: RegExp; op: Op }> = [
  { method: 'GET', pattern: /^v1\/prompts$/, op: 'listPrompts' },
  { method: 'POST', pattern: /^v1\/prompts$/, op: 'createPrompt' },
  { method: 'PATCH', pattern: /^v1\/prompts\/([^/]+)$/, op: 'patchPrompt' },
  { method: 'DELETE', pattern: /^v1\/prompts\/([^/]+)$/, op: 'deletePrompt' },
  { method: 'GET', pattern: /^v1\/prompts\/([^/]+)\/versions$/, op: 'listVersions' },
  { method: 'POST', pattern: /^v1\/prompts\/([^/]+)\/versions$/, op: 'createVersion' },
  { method: 'GET', pattern: /^v1\/prompts\/([^/]+)\/latest$/, op: 'getLatest' },
  { method: 'GET', pattern: /^v1\/prompts\/([^/]+)\/tags\/([^/]+)$/, op: 'getByTag' },
  { method: 'GET', pattern: /^v1\/prompt_versions\/([^/]+)$/, op: 'getVersion' },
  { method: 'GET', pattern: /^v1\/prompt_versions\/([^/]+)\/tags$/, op: 'listVersionTags' },
  { method: 'POST', pattern: /^v1\/prompt_versions\/([^/]+)\/tags$/, op: 'createVersionTag' },
  { method: 'DELETE', pattern: /^v1\/prompt_versions\/([^/]+)\/tags\/([^/]+)$/, op: 'deleteVersionTag' },
];

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer | null>();
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) {
      resolve(null);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
  return promise;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringAt(value: unknown, ...path: string[]): string | null {
  let node: unknown = value;
  for (const key of path) {
    if (!isObject(node)) return null;
    node = node[key];
  }
  return typeof node === 'string' && node.length > 0 ? node : null;
}

export async function handlePhoenixPromptRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  const workspaceId = match[1]!;
  const rest = match[2]!;

  let found: { op: Op; args: string[] } | null = null;
  for (const entry of OPS) {
    if (entry.method !== req.method) continue;
    const hit = entry.pattern.exec(rest);
    if (hit) {
      found = { op: entry.op, args: hit.slice(1) };
      break;
    }
  }
  if (!found) return false;
  const { op, args } = found;

  const auth = await authenticateRequest(req);
  if (!auth) {
    sendJson(res, 401, { error: 'UNAUTHENTICATED' });
    return true;
  }
  const requiredScope = req.method === 'GET' ? 'read' : req.method === 'DELETE' ? 'delete' : 'write';
  if (!requireScope(auth, requiredScope)) {
    scopeDenied(res, requiredScope);
    return true;
  }
  if (!UUID_PATTERN.test(workspaceId)) {
    sendJson(res, 400, { error: 'BAD_REQUEST: workspaceId must be a valid UUID' });
    return true;
  }
  if (!keyWorkspaceMatches(auth, workspaceId)) {
    sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
    return true;
  }
  const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
  if (!mem && !auth.principal.isPlatformOwner) {
    sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
    return true;
  }
  const workspace = await dbGetWorkspaceById(workspaceId);
  if (!workspace) {
    sendJson(res, 404, { error: 'WORKSPACE_NOT_FOUND' });
    return true;
  }

  const base = process.env['OCTO_PHOENIX_URL']?.replace(/\/+$/, '');
  const secret = process.env['OCTO_PHOENIX_SECRET'];
  if (!base) {
    sendJson(res, 503, { error: 'TRACES_NOT_CONFIGURED: set OCTO_PHOENIX_URL' });
    return true;
  }
  const authHeader: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const prefix = workspacePromptPrefix(workspaceId);

  const notFound = () => sendJson(res, 404, { error: 'NOT_FOUND: no such prompt resource in this workspace' });

  async function phoenix(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: string
  ): Promise<Response | null> {
    try {
      return await fetch(`${base}${path}`, {
        method,
        headers: { ...authHeader, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch {
      sendJson(res, 502, { error: 'TRACES_UPSTREAM_UNREACHABLE' });
      return null;
    }
  }

  function relay(upstream: Response, text: string): void {
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(text);
  }

  function stripPromptName(node: unknown): unknown {
    if (isObject(node) && typeof node['name'] === 'string' && node['name'].startsWith(prefix)) {
      return { ...node, name: node['name'].slice(prefix.length) };
    }
    return node;
  }

  async function jsonBody(): Promise<{ object: Record<string, unknown>; text: string } | null> {
    if (!String(req.headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
      sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE: send application/json' });
      return null;
    }
    const raw = await readBody(req);
    if (!raw) {
      sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
      return null;
    }
    const text = raw.toString('utf8');
    try {
      const parsed: unknown = JSON.parse(text);
      if (isObject(parsed)) return { object: parsed, text };
    } catch {
      // fall through
    }
    sendJson(res, 400, { error: 'BAD_REQUEST: body must be a JSON object' });
    return null;
  }

  async function recordIds(resources: Array<{ kind: PhoenixResourceKind; id: string }>): Promise<void> {
    const valid = resources.filter((r) => ID_SEGMENT_RE.test(r.id));
    if (valid.length > 0) await dbRecordPhoenixResources(workspaceId, valid);
  }

  /**
   * Resolves a caller-supplied `{prompt_identifier}` strictly inside this workspace's bucket:
   * - If it is a valid local prompt name (e.g. `rag-answer`), maps to `ws_<hex>__rag-answer`.
   * - If it is a global Relay ID (e.g. `UHJvbXB0OjE=`), allows it ONLY if owned in
   *   `octo.phoenix_resources` for this workspace; otherwise answers 404 without calling Phoenix.
   */
  async function resolveOwnedPromptIdentifier(rawIdentifier: string | undefined): Promise<{
    upstreamId: string;
    isGlobalId: boolean;
  } | null> {
    if (!rawIdentifier) {
      notFound();
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawIdentifier);
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST: malformed prompt identifier' });
      return null;
    }
    if (RESERVED_BUCKET_PREFIX_RE.test(decoded)) {
      // Never let callers address another workspace's prefixed bucket directly.
      notFound();
      return null;
    }
    if (isValidLocalPromptName(decoded)) {
      return { upstreamId: `${prefix}${decoded}`, isGlobalId: false };
    }
    if (ID_SEGMENT_RE.test(decoded) && (await dbPhoenixResourceOwned(workspaceId, 'prompt', decoded))) {
      return { upstreamId: decoded, isGlobalId: true };
    }
    notFound();
    return null;
  }

  async function ownsVersion(rawVersionId: string | undefined): Promise<string | null> {
    if (!rawVersionId) {
      notFound();
      return null;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawVersionId);
    } catch {
      sendJson(res, 400, { error: 'BAD_REQUEST: malformed prompt version id' });
      return null;
    }
    if (!ID_SEGMENT_RE.test(decoded) || !(await dbPhoenixResourceOwned(workspaceId, 'prompt_version', decoded))) {
      notFound();
      return null;
    }
    return decoded;
  }

  /** Records prompt_version id(s) returned by Phoenix so subsequent version/tag operations succeed. */
  async function recordVersionResponse(upstream: Response, text: string): Promise<void> {
    if (upstream.status < 200 || upstream.status >= 300) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const items: Array<{ kind: PhoenixResourceKind; id: string }> = [];
    const singleId = stringAt(parsed, 'data', 'id');
    if (singleId) items.push({ kind: 'prompt_version', id: singleId });
    if (isObject(parsed) && Array.isArray(parsed['data'])) {
      for (const row of parsed['data']) {
        const rowId = stringAt(row, 'id');
        if (rowId) items.push({ kind: 'prompt_version', id: rowId });
      }
    }
    await recordIds(items);
  }

  switch (op) {
    case 'listPrompts': {
      const wantedName = url.searchParams.get('name');
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 1000);
      const matched: unknown[] = [];
      const toRecord: Array<{ kind: PhoenixResourceKind; id: string }> = [];
      let cursor: string | null = null;
      for (let page = 0; page < LIST_MAX_PAGES; page++) {
        const qs = `limit=${LIST_PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const upstream = await phoenix('GET', `/v1/prompts?${qs}`);
        if (!upstream) return true;
        const text = await upstream.text();
        if (!upstream.ok) {
          relay(upstream, text);
          return true;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          sendJson(res, 502, { error: 'TRACES_UPSTREAM_BAD_RESPONSE' });
          return true;
        }
        const rows = isObject(parsed) && Array.isArray(parsed['data']) ? (parsed['data'] as unknown[]) : [];
        for (const row of rows) {
          if (isObject(row) && typeof row['name'] === 'string' && row['name'].startsWith(prefix)) {
            const stripped = stripPromptName(row);
            const rowId = stringAt(row, 'id');
            if (rowId) toRecord.push({ kind: 'prompt', id: rowId });
            if (!wantedName || (isObject(stripped) && stripped['name'] === wantedName)) {
              matched.push(stripped);
            }
          }
        }
        cursor = isObject(parsed) && typeof parsed['next_cursor'] === 'string' ? parsed['next_cursor'] : null;
        if (!cursor) break;
      }
      await recordIds(toRecord);
      sendJson(res, 200, { data: matched.slice(0, limit), next_cursor: null });
      return true;
    }

    case 'createPrompt': {
      const body = await jsonBody();
      if (!body) return true;
      const promptObj = body.object['prompt'];
      const versionObj = body.object['version'];
      if (!isObject(promptObj) || !isObject(versionObj)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: body must include prompt and version objects' });
        return true;
      }
      const rawName = promptObj['name'];
      if (typeof rawName !== 'string' || !isValidLocalPromptName(rawName)) {
        sendJson(res, 400, {
          error:
            'BAD_REQUEST: prompt.name must match ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$ (1-120 chars, lowercase letters/digits/hyphens/underscores)',
        });
        return true;
      }
      const sourcePromptId = promptObj['source_prompt_id'];
      if (typeof sourcePromptId === 'string' && sourcePromptId.length > 0) {
        if (!ID_SEGMENT_RE.test(sourcePromptId) || !(await dbPhoenixResourceOwned(workspaceId, 'prompt', sourcePromptId))) {
          notFound();
          return true;
        }
      }
      const rewritten = {
        ...body.object,
        prompt: { ...promptObj, name: `${prefix}${rawName}` },
      };
      const upstream = await phoenix('POST', '/v1/prompts', JSON.stringify(rewritten));
      if (!upstream) return true;
      const text = await upstream.text();
      await recordVersionResponse(upstream, text);
      relay(upstream, text);
      return true;
    }

    case 'patchPrompt': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const body = await jsonBody();
      if (!body) return true;
      // Never allow renaming a prompt out of its workspace bucket via PATCH.
      if ('name' in body.object) {
        sendJson(res, 400, { error: 'BAD_REQUEST: prompt name cannot be modified via PATCH' });
        return true;
      }
      const upstream = await phoenix(
        'PATCH',
        `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}`,
        JSON.stringify(body.object)
      );
      if (!upstream) return true;
      const text = await upstream.text();
      if (upstream.ok) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (isObject(parsed) && isObject(parsed['data'])) {
            const promptId = stringAt(parsed, 'data', 'id');
            if (promptId) await recordIds([{ kind: 'prompt', id: promptId }]);
            sendJson(res, upstream.status, { ...parsed, data: stripPromptName(parsed['data']) });
            return true;
          }
        } catch {
          // fall through to raw relay
        }
      }
      relay(upstream, text);
      return true;
    }

    case 'deletePrompt': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const upstream = await phoenix('DELETE', `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}`);
      if (!upstream) return true;
      const text = await upstream.text();
      if (upstream.ok && resolved.isGlobalId) {
        await dbDeletePhoenixResource(workspaceId, 'prompt', resolved.upstreamId);
      }
      if (upstream.status === 204) {
        res.writeHead(204);
        res.end();
        return true;
      }
      relay(upstream, text);
      return true;
    }

    case 'listVersions': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const params = new URLSearchParams();
      const cursor = url.searchParams.get('cursor');
      const limit = url.searchParams.get('limit');
      if (cursor) params.set('cursor', cursor);
      if (limit) params.set('limit', limit);
      const qs = params.toString();
      const upstream = await phoenix(
        'GET',
        `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}/versions${qs ? `?${qs}` : ''}`
      );
      if (!upstream) return true;
      const text = await upstream.text();
      await recordVersionResponse(upstream, text);
      relay(upstream, text);
      return true;
    }

    case 'createVersion': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const body = await jsonBody();
      if (!body) return true;
      if (!isObject(body.object['version'])) {
        sendJson(res, 400, { error: 'BAD_REQUEST: body must include a version object' });
        return true;
      }
      const upstream = await phoenix(
        'POST',
        `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}/versions`,
        JSON.stringify(body.object)
      );
      if (!upstream) return true;
      const text = await upstream.text();
      await recordVersionResponse(upstream, text);
      relay(upstream, text);
      return true;
    }

    case 'getLatest': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const upstream = await phoenix('GET', `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}/latest`);
      if (!upstream) return true;
      const text = await upstream.text();
      await recordVersionResponse(upstream, text);
      relay(upstream, text);
      return true;
    }

    case 'getByTag': {
      const resolved = await resolveOwnedPromptIdentifier(args[0]);
      if (!resolved) return true;
      const tag = args[1] ?? '';
      let decodedTag: string;
      try {
        decodedTag = decodeURIComponent(tag);
      } catch {
        sendJson(res, 400, { error: 'BAD_REQUEST: malformed tag name' });
        return true;
      }
      if (!PHOENIX_IDENTIFIER_RE.test(decodedTag)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: tag name must match ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$' });
        return true;
      }
      const upstream = await phoenix(
        'GET',
        `/v1/prompts/${encodeURIComponent(resolved.upstreamId)}/tags/${encodeURIComponent(decodedTag)}`
      );
      if (!upstream) return true;
      const text = await upstream.text();
      await recordVersionResponse(upstream, text);
      relay(upstream, text);
      return true;
    }

    case 'getVersion': {
      const versionId = await ownsVersion(args[0]);
      if (!versionId) return true;
      const upstream = await phoenix('GET', `/v1/prompt_versions/${encodeURIComponent(versionId)}`);
      if (!upstream) return true;
      relay(upstream, await upstream.text());
      return true;
    }

    case 'listVersionTags': {
      const versionId = await ownsVersion(args[0]);
      if (!versionId) return true;
      const params = new URLSearchParams();
      const cursor = url.searchParams.get('cursor');
      const limit = url.searchParams.get('limit');
      if (cursor) params.set('cursor', cursor);
      if (limit) params.set('limit', limit);
      const qs = params.toString();
      const upstream = await phoenix(
        'GET',
        `/v1/prompt_versions/${encodeURIComponent(versionId)}/tags${qs ? `?${qs}` : ''}`
      );
      if (!upstream) return true;
      relay(upstream, await upstream.text());
      return true;
    }

    case 'createVersionTag': {
      const versionId = await ownsVersion(args[0]);
      if (!versionId) return true;
      const body = await jsonBody();
      if (!body) return true;
      const tagName = body.object['name'];
      if (typeof tagName !== 'string' || !PHOENIX_IDENTIFIER_RE.test(tagName)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: tag name must match ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$' });
        return true;
      }
      const upstream = await phoenix(
        'POST',
        `/v1/prompt_versions/${encodeURIComponent(versionId)}/tags`,
        JSON.stringify(body.object)
      );
      if (!upstream) return true;
      const text = await upstream.text();
      if (upstream.status === 204) {
        res.writeHead(204);
        res.end();
        return true;
      }
      relay(upstream, text);
      return true;
    }

    case 'deleteVersionTag': {
      const versionId = await ownsVersion(args[0]);
      if (!versionId) return true;
      const tag = args[1] ?? '';
      let decodedTag: string;
      try {
        decodedTag = decodeURIComponent(tag);
      } catch {
        sendJson(res, 400, { error: 'BAD_REQUEST: malformed tag name' });
        return true;
      }
      if (!PHOENIX_IDENTIFIER_RE.test(decodedTag)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: tag name must match ^[a-z0-9]([_a-z0-9-]*[a-z0-9])?$' });
        return true;
      }
      const upstream = await phoenix(
        'DELETE',
        `/v1/prompt_versions/${encodeURIComponent(versionId)}/tags/${encodeURIComponent(decodedTag)}`
      );
      if (!upstream) return true;
      const text = await upstream.text();
      if (upstream.status === 204) {
        res.writeHead(204);
        res.end();
        return true;
      }
      relay(upstream, text);
      return true;
    }
  }
}
