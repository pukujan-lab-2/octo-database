/**
 * Traces and eval scores (#268, #342).
 *
 * One Phoenix runs next to Octo. An agent sends OTLP/HTTP traces here with its
 * normal Octo key; Octo checks the key and the workspace, then forwards the bytes
 * unchanged to Phoenix with the project set to the workspace's slug. Phoenix
 * creates the project on its first span. Eval scores (span annotations) go the
 * same way. The Phoenix secret stays in Octo.
 *
 * Reads go the same way: GET .../otel/read/<resource> asks Phoenix for the
 * workspace's own project only. The project is the workspace slug in the Phoenix
 * path, never a caller value, and only project-scoped resources are allowed:
 * Phoenix's prompts and lookups by global id are not separated per workspace, so
 * they are not exposed (#442). Datasets and experiments are not project-scoped
 * either; they have their own routes that track ownership (phoenix-datasets.ts).
 *
 *   OCTO_PHOENIX_URL         internal Phoenix base URL, e.g. http://octo-phoenix:6006.
 *   OCTO_PHOENIX_SECRET      Phoenix's PHOENIX_ADMIN_SECRET (bearer token).
 *   OCTO_PHOENIX_PUBLIC_URL  where people open Phoenix, for the dashboard link.
 */

import { authenticateRequest, keyWorkspaceMatches, requireScope, scopeDenied } from '../server/auth-context';
import { dbGetWorkspaceById, dbGetWorkspaceMembership } from '../server/db';
import { sendJson } from '../server/http';
import { UUID_PATTERN } from '../server/runtime';
import type { IncomingMessage, ServerResponse } from 'http';

const BODY_MAX_BYTES = 8 * 1024 * 1024;
/** Phoenix resources that live under /v1/projects/<project>/, so the project fences them. */
const READ_RESOURCES = [
  'spans',
  'traces',
  'sessions',
  'span_annotations',
  'trace_annotations',
  'session_annotations',
  'annotation_configs',
];
const RESOURCE_ALT = READ_RESOURCES.join('|');
const ROUTE = new RegExp(
  `^/api/workspaces/([^/]+)/otel/(v1/traces|v1/span_annotations|v1/trace_annotations|v1/session_annotations|link|read/(?:${RESOURCE_ALT})|v1/projects/[^/]+/(?:${RESOURCE_ALT})|v1/(?:${RESOURCE_ALT}))$`
);

/** Phoenix project global IDs are base64 Relay IDs like "Project:23". */
function isPhoenixProjectGlobalId(value: string): boolean {
  if (!/^[A-Za-z0-9+/=_-]{4,128}$/.test(value)) return false;
  try {
    return /^Project:\d+$/.test(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    return false;
  }
}

function readRaw(req: IncomingMessage): Promise<Buffer | null> {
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

export async function handleTracesRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const match = ROUTE.exec(url.pathname);
  if (!match) return false;
  const [, workspaceId, action] = match as unknown as [string, string, string];
  const isLink = action === 'link';
  const isRead = action.startsWith('read/');
  const projectReadMatch = /^v1\/projects\/([^/]+)\/(.+)$/.exec(action);
  const bareV1ReadMatch =
    !isLink &&
    !isRead &&
    !projectReadMatch &&
    req.method === 'GET' &&
    action.startsWith('v1/')
      ? action.slice('v1/'.length)
      : null;
  const isGetAction = isLink || isRead || Boolean(projectReadMatch) || Boolean(bareV1ReadMatch);
  const isPostAction =
    action === 'v1/traces' ||
    action === 'v1/span_annotations' ||
    action === 'v1/trace_annotations' ||
    action === 'v1/session_annotations';
  if (req.method === 'GET' ? !isGetAction : req.method === 'POST' ? !isPostAction : true) {
    return false;
  }

  const auth = await authenticateRequest(req);
  if (!auth) {
    sendJson(res, 401, { error: 'UNAUTHENTICATED' });
    return true;
  }
  const scope = req.method === 'GET' ? 'read' : 'write';
  if (!requireScope(auth, scope)) {
    scopeDenied(res, scope);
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

  if (bareV1ReadMatch) {
    sendJson(res, 404, {
      error: `NOT_FOUND: Read workspace ${bareV1ReadMatch} via GET /api/workspaces/${workspaceId}/otel/read/${bareV1ReadMatch} or GET /api/workspaces/${workspaceId}/otel/v1/projects/${workspace.slug}/${bareV1ReadMatch}. Allowed resources: ${READ_RESOURCES.join(', ')}.`,
    });
    return true;
  }

  const base = process.env['OCTO_PHOENIX_URL']?.replace(/\/+$/, '');
  const secret = process.env['OCTO_PHOENIX_SECRET'];
  if (!base) {
    sendJson(res, 503, { error: 'TRACES_NOT_CONFIGURED: set OCTO_PHOENIX_URL' });
    return true;
  }
  const authHeader: Record<string, string> = secret ? { authorization: `Bearer ${secret}` } : {};
  const project = workspace.slug;

  if (isRead || projectReadMatch) {
    let resource: string;
    if (projectReadMatch) {
      let requestedProject = projectReadMatch[1]!;
      resource = projectReadMatch[2]!;
      try {
        requestedProject = decodeURIComponent(requestedProject);
      } catch {
        // keep raw segment; will not match slug or project id
      }
      if (requestedProject !== project) {
        if (!isPhoenixProjectGlobalId(requestedProject)) {
          sendJson(res, 404, {
            error: `NOT_FOUND: Project does not belong to this workspace. Use GET /api/workspaces/${workspaceId}/otel/read/${resource} (or project '${project}').`,
          });
          return true;
        }
        let projectLookup: Response;
        try {
          projectLookup = await fetch(`${base}/v1/projects/${encodeURIComponent(project)}`, {
            headers: authHeader,
          });
        } catch {
          sendJson(res, 502, { error: 'TRACES_UPSTREAM_UNREACHABLE' });
          return true;
        }
        const found = projectLookup.ok
          ? ((await projectLookup.json().catch(() => null)) as { data?: { id?: string } } | null)
          : null;
        if (!found?.data?.id || found.data.id !== requestedProject) {
          sendJson(res, 404, {
            error: `NOT_FOUND: Project does not belong to this workspace. Use GET /api/workspaces/${workspaceId}/otel/read/${resource} (or project '${project}').`,
          });
          return true;
        }
      }
    } else {
      resource = action.slice('read/'.length);
    }
    // The caller's query (limit, cursor, filters) goes through; the project is always workspace.slug.
    let upstream: Response;
    try {
      upstream = await fetch(`${base}/v1/projects/${encodeURIComponent(project)}/${resource}${url.search}`, {
        headers: authHeader,
      });
    } catch {
      sendJson(res, 502, { error: 'TRACES_UPSTREAM_UNREACHABLE' });
      return true;
    }
    const text = await upstream.text();
    // A project with no spans yet does not exist in Phoenix; that is an empty result, not an error.
    if (upstream.status === 404) {
      sendJson(res, 200, { data: [], next_cursor: null });
      return true;
    }
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(text);
    return true;
  }

  if (isLink) {
    const publicUrl = (process.env['OCTO_PHOENIX_PUBLIC_URL'] ?? base).replace(/\/+$/, '');
    const found = await fetch(`${base}/v1/projects/${encodeURIComponent(project)}`, { headers: authHeader })
      .then((r) => (r.ok ? (r.json() as Promise<{ data?: { id?: string } }>) : null))
      .catch(() => null);
    const id = found?.data?.id;
    sendJson(res, 200, { project, url: id ? `${publicUrl}/projects/${id}` : `${publicUrl}/projects` });
    return true;
  }

  const body = await readRaw(req);
  if (!body) {
    sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
    return true;
  }
  const headers: Record<string, string> = { ...authHeader, 'x-project-name': project };
  for (const name of ['content-type', 'content-encoding']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  // Annotations forward query string (e.g. ?sync=true); traces go to /v1/traces with x-project-name.
  const target =
    action === 'v1/traces' ? `${base}/v1/traces` : `${base}/${action}${url.search}`;
  let upstream: Response;
  try {
    upstream = await fetch(target, { method: 'POST', headers, body: new Uint8Array(body) });
  } catch {
    sendJson(res, 502, { error: 'TRACES_UPSTREAM_UNREACHABLE' });
    return true;
  }
  const out = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
    'access-control-allow-origin': '*',
  });
  res.end(out);
  return true;
}
