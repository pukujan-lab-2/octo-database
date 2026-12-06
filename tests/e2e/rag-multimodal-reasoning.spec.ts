/**
 * Playwright API/E2E & Metamorphic Suite: Slice M4 — Multimodal Retrieval-to-Reasoning
 * Loop & Scope/Revocation Boundaries.
 *
 * Spawns a real `octo-api` server process against the live CI PostgreSQL 16 + RLS
 * (`octo_app` / `octo_service`) + local ObjectStore, wired to a controllable in-test
 * mock text/multimodal embedding + rerank HTTP server, and verifies:
 *
 *   1. Real PNG upload -> `rag_ingest_file` job indexes `modality = 'image'`,
 *      `media_file_id = fileId`, 1024d vector into `embedding_space = 'multimodal'`
 *   2. M4-MR-2 (Byte Fidelity Round-Trip): `['read', 'files']` key queries
 *      `includeMediaUrls: true`, follows returned `mediaUrl` without Bearer header,
 *      and receives HTTP 200 with exact SHA-256 original PNG bytes
 *   3. M4-MR-1 (Scope Non-Escalation): `['read']`-only key can never obtain a signed
 *      byte URL across any combination of `space`, `graph`, `includeMediaUrls`
 *   4. Revocation boundary: revoking workspace membership invalidates previously
 *      issued signed `mediaUrl` immediately (`403`), and deleting the file
 *      invalidates it immediately (`404`), never serving stale bytes
 *   5. M4-MR-3 (Graceful Multi-Space Degradation): taking `OCTO_MULTIMODAL_EMBEDDING_URL`
 *      offline leaves `space: 'text'` working, degrades `space: 'both'` to text hits
 *      with `multimodalDegraded: true`, fails closed (`503`) on `space: 'multimodal'`,
 *      and never blocks PNG upload or fails the ingest job
 */

import { expect, test } from '@playwright/test';
import { ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { queryService } from '../../src/server/db';
import { CONFIRM_SECRET } from './confirm-secret';

// Minimal valid 1x1 red PNG (68 bytes).
const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64'
);
const REAL_PNG_SHA256 = createHash('sha256').update(REAL_PNG_BYTES).digest('hex');

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

function oneHot(axis: number): number[] {
  return Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : 0));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // keep polling until server binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

interface GuestSession {
  principal: { id: string };
  workspace: { id: string };
  sessionToken: string;
}

async function apiJson(
  baseUrl: string,
  method: string,
  path: string,
  token?: string,
  body?: unknown
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? bearer(token) : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function createGuest(baseUrl: string, label: string): Promise<GuestSession> {
  const res = await apiJson(baseUrl, 'POST', '/api/auth/guest', undefined, {
    displayName: `M4 ${label} ${randomUUID()}`,
  });
  expect(res.status).toBe(201);
  const session = res.body as GuestSession;
  const confirm = await apiJson(baseUrl, 'POST', '/api/me/confirm-secret', session.sessionToken, {
    secret: CONFIRM_SECRET,
  });
  expect(confirm.status).toBe(200);
  return session;
}

async function mintKeyWithId(
  baseUrl: string,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<{ keyId: string; rawSecret: string }> {
  const res = await apiJson(baseUrl, 'POST', '/api/keys', sessionToken, {
    name: `m4-${randomUUID()}`,
    workspaceId,
    scopes,
    confirmSecret: CONFIRM_SECRET,
  });
  expect(res.status).toBe(201);
  return { keyId: res.body.apiKey.id as string, rawSecret: res.body.rawSecret as string };
}

async function mintKey(
  baseUrl: string,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<string> {
  return (await mintKeyWithId(baseUrl, sessionToken, workspaceId, scopes)).rawSecret;
}

test.describe('Slice M4: Multimodal retrieval-to-reasoning loop', () => {
  let mockServer: Server;
  let apiProc: ChildProcess;
  let apiBaseUrl: string;
  let mmOnline = true;
  let mmRerankOnline = true;
  let mmEmbedCalls = 0;

  const createdWorkspaces: string[] = [];
  const createdPrincipals: string[] = [];

  test.beforeAll(async () => {
    // 1. Start controllable mock text/multimodal embedder + multimodal reranker.
    mockServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '/';

      if (url === '/text/v1/embeddings' && req.method === 'POST') {
        const body = JSON.parse(raw) as { input: string[] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'qwen3-embedding:0.6b',
            data: body.input.map(() => ({ embedding: oneHot(1) })),
          })
        );
        return;
      }

      if (url === '/mm/v1/embeddings' && req.method === 'POST') {
        mmEmbedCalls += 1;
        if (!mmOnline) {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('multimodal gpu host asleep');
          return;
        }
        const body = JSON.parse(raw) as { input: unknown[] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'Qwen/Qwen3-VL-Embedding-2B',
            data: body.input.map(() => ({ embedding: oneHot(1) })),
          })
        );
        return;
      }

      if (url === '/mm-rerank/v1/models' && req.method === 'GET') {
        if (!mmRerankOnline) {
          res.writeHead(503);
          res.end('offline');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'Qwen/Qwen3-VL-Reranker-2B' }] }));
        return;
      }

      if (url === '/mm-rerank/v1/rerank' && req.method === 'POST') {
        if (!mmRerankOnline) {
          res.writeHead(503);
          res.end('offline');
          return;
        }
        const body = JSON.parse(raw) as { documents: unknown[] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: body.documents.map((_doc, index) => ({
              index,
              relevance_score: 0.95 - index * 0.05,
            })),
          })
        );
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockServer.address() as AddressInfo).port;

    // 2. Spawn a real octo-api server wired to the real CI Postgres + our mock providers.
    const apiPort = await getFreePort();
    apiBaseUrl = `http://127.0.0.1:${apiPort}`;

    apiProc = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(apiPort),
        OCTO_STORAGE_BACKEND: process.env['OCTO_STORAGE_BACKEND'] ?? 'local',
        OCTO_MEDIA_SECRET: process.env['OCTO_MEDIA_SECRET'] ?? 'm4-e2e-media-secret',
        OCTO_MFA_SECRET: process.env['OCTO_MFA_SECRET'] ?? 'm4-e2e-mfa-secret',
        OCTO_SESSION_SECRET: process.env['OCTO_SESSION_SECRET'] ?? 'm4-e2e-session-secret',
        OCTO_OAUTH_SECRET: process.env['OCTO_OAUTH_SECRET'] ?? 'm4-e2e-oauth-secret',
        DATABASE_URL: process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:54329/postgres',
        OCTO_EMBEDDING_BASE_URL: `http://127.0.0.1:${mockPort}/text/v1`,
        OCTO_EMBEDDING_MODEL: 'qwen3-embedding:0.6b',
        OCTO_EMBEDDING_DIMENSIONS: '1024',
        OCTO_MULTIMODAL_EMBEDDING_URL: `http://127.0.0.1:${mockPort}/mm/v1`,
        OCTO_MULTIMODAL_EMBEDDING_MODEL: 'Qwen/Qwen3-VL-Embedding-2B',
        OCTO_MULTIMODAL_EMBEDDING_DIMENSIONS: '1024',
        OCTO_MULTIMODAL_RERANK_URL: `http://127.0.0.1:${mockPort}/mm-rerank/v1`,
        OCTO_MULTIMODAL_RERANK_MODEL: 'Qwen/Qwen3-VL-Reranker-2B',
      },
      stdio: 'pipe',
    });

    await waitForHealth(apiBaseUrl);
  });

  test.afterAll(async () => {
    if (createdWorkspaces.length > 0) {
      await queryService('DELETE FROM octo.workspaces WHERE id = ANY($1)', [createdWorkspaces]);
    }
    if (createdPrincipals.length > 0) {
      await queryService('DELETE FROM octo.principals WHERE id = ANY($1)', [createdPrincipals]);
    }
    if (apiProc && !apiProc.killed) {
      apiProc.kill('SIGTERM');
    }
    if (mockServer) {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  test('uploads PNG -> indexes multimodal chunk -> enforces files scope (M4-MR-1), SHA-256 byte fidelity (M4-MR-2), revocation, and graceful degradation (M4-MR-3)', async () => {
    mmOnline = true;
    mmRerankOnline = true;

    const owner = await createGuest(apiBaseUrl, 'owner');
    const member = await createGuest(apiBaseUrl, 'member');
    createdWorkspaces.push(owner.workspace.id, member.workspace.id);
    createdPrincipals.push(owner.principal.id, member.principal.id);

    const workspaceId = owner.workspace.id;

    // Add second principal as a workspace member to test membership revocation later.
    await queryService(
      `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
       VALUES ($1, $2, 'member')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = 'member', updated_at = now()`,
      [workspaceId, member.principal.id]
    );

    const ownerReadFilesKey = await mintKey(apiBaseUrl, owner.sessionToken, workspaceId, ['read', 'files']);
    const ownerReadOnlyKey = await mintKey(apiBaseUrl, owner.sessionToken, workspaceId, ['read']);
    const ownerFullKey = await mintKey(apiBaseUrl, owner.sessionToken, workspaceId, ['read', 'write', 'files', 'delete']);
    const memberReadFilesKey = await mintKey(apiBaseUrl, member.sessionToken, workspaceId, ['read', 'files']);

    // 1. Upload a real PNG image -> automatically queues rag_ingest_file for multimodal indexing.
    const uploadRes = await apiJson(apiBaseUrl, 'POST', '/api/files/upload', ownerFullKey, {
      workspaceId,
      name: 'architecture-diagram.png',
      mimeType: 'image/png',
      data: REAL_PNG_BYTES.toString('base64'),
      dataEncoding: 'base64',
    });
    expect(uploadRes.status).toBe(201);
    const fileId = uploadRes.body.id as string;

    // Drain the workspace job queue so the worker indexes the PNG into multimodal space.
    const runJobsRes = await apiJson(apiBaseUrl, 'POST', `/api/jobs/run?workspaceId=${workspaceId}`, ownerFullKey);
    expect(runJobsRes.status).toBe(200);
    expect(runJobsRes.body.outcomes.some((o: { status: string }) => o.status === 'completed')).toBe(true);

    // Verify chunk & embedding landed in Postgres with modality='image', media_file_id=fileId, embedding_space='multimodal'.
    const indexedRows = await queryService<{
      modality: string;
      media_file_id: string | null;
      embedding_space: string;
    }>(
      `SELECT c.modality, c.media_file_id, e.embedding_space
         FROM octo.chunks c
         JOIN octo.embeddings e ON e.chunk_id = c.id
        WHERE c.workspace_id = $1 AND c.media_file_id = $2`,
      [workspaceId, fileId]
    );
    expect(indexedRows).toHaveLength(1);
    expect(indexedRows[0]).toEqual({
      modality: 'image',
      media_file_id: fileId,
      embedding_space: 'multimodal',
    });

    // Also ingest a text document into `text` space so space='both' mixes text + image hits.
    const textIngestRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/documents', ownerFullKey, {
      workspaceId,
      title: 'Architecture Notes',
      text: 'Architecture diagram overview describing control plane and storage engines.',
    });
    expect(textIngestRes.status).toBe(201);

    // 2. M4-MR-2 (Byte Fidelity Round-Trip): ['read', 'files'] key queries with includeMediaUrls: true.
    const queryOk = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadFilesKey, {
      workspaceId,
      query: 'architecture diagram',
      space: 'both',
      includeMediaUrls: true,
    });
    expect(queryOk.status).toBe(200);
    expect(queryOk.body.multimodalDegraded).toBeUndefined();
    expect(queryOk.body.reranked).toBe(true);

    const visualHit = (queryOk.body.matches as Array<any>).find((m) => m.mediaFileId === fileId);
    expect(visualHit).toBeTruthy();
    expect(visualHit.modality).toBe('image');
    expect(typeof visualHit.mediaUrl).toBe('string');
    expect(visualHit.mediaUrl).toContain('/api/files/content?');

    // Follow signed mediaUrl WITHOUT Bearer header -> 200 + exact SHA-256 PNG bytes!
    const mediaFetch = await fetch(`${apiBaseUrl}${visualHit.mediaUrl}`);
    expect(mediaFetch.status).toBe(200);
    expect(mediaFetch.headers.get('content-type')).toContain('image/png');
    const fetchedBytes = Buffer.from(await mediaFetch.arrayBuffer());
    expect(createHash('sha256').update(fetchedBytes).digest('hex')).toBe(REAL_PNG_SHA256);

    // 3. M4-MR-1 (Scope Non-Escalation): ['read']-only key can NEVER obtain a signed byte URL.
    for (const space of ['text', 'multimodal', 'both'] as const) {
      for (const graph of [false, true] as const) {
        const denied = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadOnlyKey, {
          workspaceId,
          query: 'architecture diagram',
          space,
          graph,
          includeMediaUrls: true,
        });
        expect(denied.status, `space=${space} graph=${graph}`).toBe(403);
        expect(String(denied.body.error)).toContain('files');
      }
    }
    const readOnlyNoMedia = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadOnlyKey, {
      workspaceId,
      query: 'architecture diagram',
      space: 'both',
      includeMediaUrls: false,
    });
    expect(readOnlyNoMedia.status).toBe(200);
    for (const m of readOnlyNoMedia.body.matches as Array<any>) {
      expect(m.mediaUrl).toBeUndefined();
    }

    // 4. Revocation boundary:
    // 4a. Member's signed mediaUrl works before revocation, returns 403 immediately after membership removal.
    const memberQuery = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', memberReadFilesKey, {
      workspaceId,
      query: 'architecture diagram',
      space: 'multimodal',
      includeMediaUrls: true,
    });
    expect(memberQuery.status).toBe(200);
    const memberMediaUrl = memberQuery.body.matches[0].mediaUrl as string;
    expect((await fetch(`${apiBaseUrl}${memberMediaUrl}`)).status).toBe(200);

    await queryService(
      'DELETE FROM octo.workspace_memberships WHERE workspace_id = $1 AND principal_id = $2',
      [workspaceId, member.principal.id]
    );
    const afterRevoke = await fetch(`${apiBaseUrl}${memberMediaUrl}`);
    expect(afterRevoke.status).toBe(403);

    // 4b. Revoking the issuing API key immediately invalidates its previously minted mediaUrl (403)
    //     even while the owning principal remains an active workspace owner.
    const revocableKey = await mintKeyWithId(apiBaseUrl, owner.sessionToken, workspaceId, ['read', 'files']);
    const revocableQuery = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', revocableKey.rawSecret, {
      workspaceId,
      query: 'architecture diagram',
      space: 'multimodal',
      includeMediaUrls: true,
    });
    expect(revocableQuery.status).toBe(200);
    const revocableMediaUrl = revocableQuery.body.matches[0].mediaUrl as string;
    expect(revocableMediaUrl).toContain(`keyId=${revocableKey.keyId}`);
    expect((await fetch(`${apiBaseUrl}${revocableMediaUrl}`)).status).toBe(200);

    const revokeKeyRes = await apiJson(
      apiBaseUrl,
      'DELETE',
      `/api/keys/${revocableKey.keyId}`,
      owner.sessionToken
    );
    expect(revokeKeyRes.status).toBe(200);
    expect((await fetch(`${apiBaseUrl}${revocableMediaUrl}`)).status).toBe(403);

    // Attempting to strip keyId from the signed URL fails HMAC verification (401).
    const strippedUrl = new URL(revocableMediaUrl, apiBaseUrl);
    strippedUrl.searchParams.delete('keyId');
    expect((await fetch(strippedUrl.toString())).status).toBe(401);

    // 4c. Stripping 'files' scope from the issuing API key immediately invalidates its previously
    //     minted mediaUrl (403) even while the key itself remains active with 'read'.
    const narrowableKey = await mintKeyWithId(apiBaseUrl, owner.sessionToken, workspaceId, ['read', 'files']);
    const narrowableQuery = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', narrowableKey.rawSecret, {
      workspaceId,
      query: 'architecture diagram',
      space: 'multimodal',
      includeMediaUrls: true,
    });
    expect(narrowableQuery.status).toBe(200);
    const narrowableMediaUrl = narrowableQuery.body.matches[0].mediaUrl as string;
    expect((await fetch(`${apiBaseUrl}${narrowableMediaUrl}`)).status).toBe(200);

    const stripScopeRes = await apiJson(
      apiBaseUrl,
      'PATCH',
      `/api/keys/${narrowableKey.keyId}`,
      owner.sessionToken,
      { scopes: ['read'], confirmSecret: CONFIRM_SECRET }
    );
    expect(stripScopeRes.status).toBe(200);
    expect((await fetch(`${apiBaseUrl}${narrowableMediaUrl}`)).status).toBe(403);

    // 5. M4-MR-3 (Graceful Multi-Space Degradation): take multimodal endpoint offline (503).
    mmOnline = false;
    mmRerankOnline = false;

    const callsBeforeText = mmEmbedCalls;
    const textOnlyRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadOnlyKey, {
      workspaceId,
      query: 'Architecture diagram overview',
      space: 'text',
    });
    expect(textOnlyRes.status).toBe(200);
    expect(textOnlyRes.body.multimodalDegraded).toBeUndefined();
    expect(textOnlyRes.body.matches.length).toBeGreaterThanOrEqual(1);
    expect(mmEmbedCalls).toBe(callsBeforeText);

    const bothDegradedRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadOnlyKey, {
      workspaceId,
      query: 'Architecture diagram overview',
      space: 'both',
    });
    expect(bothDegradedRes.status).toBe(200);
    expect(bothDegradedRes.body.multimodalDegraded).toBe(true);
    expect(bothDegradedRes.body.matches.length).toBeGreaterThanOrEqual(1);

    const mmFailClosedRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', ownerReadOnlyKey, {
      workspaceId,
      query: 'architecture diagram',
      space: 'multimodal',
    });
    expect(mmFailClosedRes.status).toBe(503);

    // Uploading another PNG while multimodal is offline still succeeds (201) and degrades cleanly in worker.
    const offlineUpload = await apiJson(apiBaseUrl, 'POST', '/api/files/upload', ownerFullKey, {
      workspaceId,
      name: 'offline-diagram.png',
      mimeType: 'image/png',
      data: REAL_PNG_BYTES.toString('base64'),
      dataEncoding: 'base64',
    });
    expect(offlineUpload.status).toBe(201);
    const offlineDrain = await apiJson(apiBaseUrl, 'POST', `/api/jobs/run?workspaceId=${workspaceId}`, ownerFullKey);
    expect(offlineDrain.status).toBe(200);
    expect(offlineDrain.body.outcomes.some((o: { status: string; detail: string }) => o.status === 'completed' && o.detail.includes('degraded'))).toBe(true);

    // 6. Deleting the original file immediately invalidates the owner's previously issued signed mediaUrl (404).
    const deleteRes = await apiJson(apiBaseUrl, 'DELETE', `/api/files/${fileId}?workspaceId=${workspaceId}`, ownerFullKey);
    expect(deleteRes.status).toBe(200);
    const afterDelete = await fetch(`${apiBaseUrl}${visualHit.mediaUrl}`);
    expect(afterDelete.status).toBe(404);
  });
});
