/**
 * Playwright API/E2E Suite: Slice M8 — R2 Infrequent Access (STANDARD_IA) Cold
 * Tiering & Cold-Aware Multimodal Rehydration.
 *
 * Spawns a real `octo-api` server against live CI PostgreSQL 16 + RLS + local
 * ObjectStore + mock text/multimodal embedding server (with Google Drive archival
 * disabled) and verifies:
 *
 *   1. `POST /api/files/:id/tier`: transitions `standard -> infrequent_access -> standard`,
 *      preserving `originalSha256` and `compressionAlgorithm` (including Zstd-compressed JSON).
 *   2. Auth/scope/workspace/role checked BEFORE body validation (`403` on read-only key,
 *      workspace member, cross-workspace key; `404` on cross-workspace file; `400` on invalid
 *      `targetTier`; `409` on pending or archived files).
 *   3. `POST /api/rag/query` with `includeMediaUrls: true` annotates matched files with live
 *      `storageTier: 'infrequent_access'`; following `match.mediaUrl` transparently serves
 *      `200` + exact original SHA-256 bytes and updates `octo.files.last_accessed_at`.
 *   4. Legacy `archived_drive` files report `storageTier: 'archived_drive'` in RAG matches,
 *      return `409 FILE_ARCHIVED` on `/tier`, and fail cleanly with `503 ARCHIVE_UNAVAILABLE`
 *      (never `500`) on `GET /api/files/content` when Drive archival is disabled.
 */

import { expect, test } from '@playwright/test';
import { ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { queryService } from '../../src/server/db';
import { CONFIRM_SECRET } from './confirm-secret';

const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64'
);
const REAL_PNG_SHA256 = createHash('sha256').update(REAL_PNG_BYTES).digest('hex');

const COMPRESSIBLE_JSON = JSON.stringify({
  kind: 'telemetry-batch',
  records: Array.from({ length: 80 }, (_, i) => ({
    index: i,
    service: 'octo-storage-tiering',
    region: 'auto',
    status: 'active_r2',
    note: 'Repeated structured JSON payload so Zstd level 3 compresses cleanly.',
  })),
});
const COMPRESSIBLE_JSON_SHA256 = createHash('sha256')
  .update(Buffer.from(COMPRESSIBLE_JSON, 'utf-8'))
  .digest('hex');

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
    displayName: `M8 ${label} ${randomUUID()}`,
  });
  expect(res.status).toBe(201);
  const session = res.body as GuestSession;
  const confirm = await apiJson(baseUrl, 'POST', '/api/me/confirm-secret', session.sessionToken, {
    secret: CONFIRM_SECRET,
  });
  expect(confirm.status).toBe(200);
  return session;
}

async function mintKey(
  baseUrl: string,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<string> {
  const res = await apiJson(baseUrl, 'POST', '/api/keys', sessionToken, {
    name: `m8-${randomUUID()}`,
    workspaceId,
    scopes,
    confirmSecret: CONFIRM_SECRET,
  });
  expect(res.status).toBe(201);
  return res.body.rawSecret as string;
}

test.describe('Slice M8: R2 IA cold tiering & cold-aware multimodal rehydration', () => {
  let mockServer: Server;
  let apiProc: ChildProcess;
  let apiBaseUrl: string;

  const createdWorkspaces: string[] = [];
  const createdPrincipals: string[] = [];

  test.beforeAll(async () => {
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

      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockServer.address() as AddressInfo).port;

    const apiPort = await getFreePort();
    apiBaseUrl = `http://127.0.0.1:${apiPort}`;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: String(apiPort),
      OCTO_STORAGE_BACKEND: 'local',
      OCTO_MEDIA_SECRET: process.env['OCTO_MEDIA_SECRET'] ?? 'm8-e2e-media-secret',
      OCTO_MFA_SECRET: process.env['OCTO_MFA_SECRET'] ?? 'm8-e2e-mfa-secret',
      OCTO_SESSION_SECRET: process.env['OCTO_SESSION_SECRET'] ?? 'm8-e2e-session-secret',
      OCTO_OAUTH_SECRET: process.env['OCTO_OAUTH_SECRET'] ?? 'm8-e2e-oauth-secret',
      DATABASE_URL: process.env['DATABASE_URL'] ?? 'postgresql://postgres:postgres@localhost:54329/postgres',
      OCTO_EMBEDDING_BASE_URL: `http://127.0.0.1:${mockPort}/text/v1`,
      OCTO_EMBEDDING_MODEL: 'qwen3-embedding:0.6b',
      OCTO_EMBEDDING_DIMENSIONS: '1024',
      OCTO_MULTIMODAL_EMBEDDING_URL: `http://127.0.0.1:${mockPort}/mm/v1`,
      OCTO_MULTIMODAL_EMBEDDING_MODEL: 'Qwen/Qwen3-VL-Embedding-2B',
      OCTO_MULTIMODAL_EMBEDDING_DIMENSIONS: '1024',
    };
    // Ensure Google Drive archival is disabled for this test suite.
    delete env['GOOGLE_DRIVE_CLIENT_ID'];
    delete env['GOOGLE_DRIVE_CLIENT_SECRET'];
    delete env['GOOGLE_DRIVE_REFRESH_TOKEN'];
    delete env['GOOGLE_DRIVE_FOLDER_ID'];

    apiProc = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
      cwd: process.cwd(),
      env,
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

  test('transitions Zstd JSON standard -> infrequent_access -> standard, enforces authz/validation, annotates multimodal RAG hits, updates last_accessed_at, and refuses archived_drive cleanly with 503', async () => {
    const alice = await createGuest(apiBaseUrl, 'alice');
    const bob = await createGuest(apiBaseUrl, 'bob');
    const member = await createGuest(apiBaseUrl, 'member');
    const operator = await createGuest(apiBaseUrl, 'operator');
    createdWorkspaces.push(alice.workspace.id, bob.workspace.id, member.workspace.id, operator.workspace.id);
    createdPrincipals.push(alice.principal.id, bob.principal.id, member.principal.id, operator.principal.id);

    const workspaceId = alice.workspace.id;

    // Add `member` (read-only) and `operator` (operator+) to Alice's workspace.
    await queryService(
      `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'operator')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now()`,
      [workspaceId, member.principal.id, operator.principal.id]
    );

    const aliceFullKey = await mintKey(apiBaseUrl, alice.sessionToken, workspaceId, ['read', 'write', 'files', 'delete']);
    const aliceReadFilesKey = await mintKey(apiBaseUrl, alice.sessionToken, workspaceId, ['read', 'files']);
    const operatorWriteKey = await mintKey(apiBaseUrl, operator.sessionToken, workspaceId, ['read', 'write', 'files']);
    const bobFullKey = await mintKey(apiBaseUrl, bob.sessionToken, bob.workspace.id, ['read', 'write', 'files', 'delete']);

    // 1. Upload compressible JSON (triggers Zstd level 3 compression).
    const jsonUpload = await apiJson(apiBaseUrl, 'POST', '/api/files/upload', aliceFullKey, {
      workspaceId,
      name: 'telemetry.json',
      mimeType: 'application/json',
      data: COMPRESSIBLE_JSON,
      dataEncoding: 'utf8',
    });
    expect(jsonUpload.status).toBe(201);
    expect(jsonUpload.body.compressionAlgorithm).toBe('zstd');
    expect(jsonUpload.body.originalSha256).toBe(COMPRESSIBLE_JSON_SHA256);
    expect(jsonUpload.body.storageTier).toBe('standard');
    const jsonFileId = jsonUpload.body.id as string;

    // 2. Auth/scope/role/workspace checks BEFORE body validation on POST /api/files/:id/tier.
    // 2a. Read-only key (no write scope) -> 403 even with invalid targetTier.
    const readOnlyRefusal = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, aliceReadFilesKey, {
      workspaceId,
      targetTier: 'not-a-valid-tier',
    });
    expect(readOnlyRefusal.status).toBe(403);

    // 2b. Workspace member (below operator) -> 403 even with invalid targetTier.
    const memberRefusal = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, member.sessionToken, {
      workspaceId,
      targetTier: 'not-a-valid-tier',
    });
    expect(memberRefusal.status).toBe(403);

    // 2c. Cross-workspace key -> 403.
    const crossKeyRefusal = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, bobFullKey, {
      workspaceId,
      targetTier: 'infrequent_access',
    });
    expect(crossKeyRefusal.status).toBe(403);

    // 2d. Cross-workspace file lookup using Bob's own workspace -> 404 FILE_NOT_FOUND.
    const crossFileRefusal = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, bobFullKey, {
      workspaceId: bob.workspace.id,
      targetTier: 'infrequent_access',
    });
    expect(crossFileRefusal.status).toBe(404);
    expect(String(crossFileRefusal.body.error)).toContain('FILE_NOT_FOUND');

    // 2e. Authorized operator with invalid targetTier -> 400 INVALID_STORAGE_TIER.
    const invalidTierRes = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, aliceFullKey, {
      workspaceId,
      targetTier: 'glacier',
    });
    expect(invalidTierRes.status).toBe(400);
    expect(String(invalidTierRes.body.error)).toContain('INVALID_STORAGE_TIER');

    // 3. Transition Zstd JSON: standard -> infrequent_access -> standard.
    const toIaRes = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, aliceFullKey, {
      workspaceId,
      targetTier: 'infrequent_access',
    });
    expect(toIaRes.status).toBe(200);
    expect(toIaRes.body.storageTier).toBe('infrequent_access');
    expect(toIaRes.body.tieredAt).toBeTruthy();
    expect(toIaRes.body.originalSha256).toBe(COMPRESSIBLE_JSON_SHA256);
    expect(toIaRes.body.compressionAlgorithm).toBe('zstd');

    // Transparently serve Zstd JSON while in infrequent_access -> 200 + exact original SHA-256 + updates last_accessed_at.
    const jsonContentRes = await fetch(
      `${apiBaseUrl}/api/files/content?workspaceId=${workspaceId}&fileId=${jsonFileId}`,
      { headers: bearer(aliceReadFilesKey) }
    );
    expect(jsonContentRes.status).toBe(200);
    const jsonBytes = Buffer.from(await jsonContentRes.arrayBuffer());
    expect(createHash('sha256').update(jsonBytes).digest('hex')).toBe(COMPRESSIBLE_JSON_SHA256);

    const jsonAccessRows = await queryService<{ last_accessed_at: string | null }>(
      `SELECT last_accessed_at FROM octo.files WHERE id = $1 AND workspace_id = $2`,
      [jsonFileId, workspaceId]
    );
    expect(jsonAccessRows[0]?.last_accessed_at).toBeTruthy();

    // Transition back: infrequent_access -> standard.
    const toStdRes = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, aliceFullKey, {
      workspaceId,
      targetTier: 'standard',
    });
    expect(toStdRes.status).toBe(200);
    expect(toStdRes.body.storageTier).toBe('standard');
    expect(toStdRes.body.originalSha256).toBe(COMPRESSIBLE_JSON_SHA256);
    expect(toStdRes.body.compressionAlgorithm).toBe('zstd');

    // 3b. Workspace `operator` (not owner/admin) succeeds on POST /api/files/:id/tier under live octo_app RLS,
    //     and an idempotent same-tier call short-circuits cleanly with 200.
    const opToIa = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, operatorWriteKey, {
      workspaceId,
      targetTier: 'infrequent_access',
    });
    expect(opToIa.status).toBe(200);
    expect(opToIa.body.storageTier).toBe('infrequent_access');
    expect(opToIa.body.originalSha256).toBe(COMPRESSIBLE_JSON_SHA256);

    const opSameTier = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, operatorWriteKey, {
      workspaceId,
      targetTier: 'infrequent_access',
    });
    expect(opSameTier.status).toBe(200);
    expect(opSameTier.body.storageTier).toBe('infrequent_access');
    expect(opSameTier.body.tieredAt).toBe(opToIa.body.tieredAt);

    const opToStd = await apiJson(apiBaseUrl, 'POST', `/api/files/${jsonFileId}/tier`, operatorWriteKey, {
      workspaceId,
      targetTier: 'standard',
    });
    expect(opToStd.status).toBe(200);
    expect(opToStd.body.storageTier).toBe('standard');

    // 4. Cold-aware multimodal RAG retrieval & transparent rehydration.
    const pngUpload = await apiJson(apiBaseUrl, 'POST', '/api/files/upload', aliceFullKey, {
      workspaceId,
      name: 'cold-diagram.png',
      mimeType: 'image/png',
      data: REAL_PNG_BYTES.toString('base64'),
      dataEncoding: 'base64',
    });
    expect(pngUpload.status).toBe(201);
    const pngFileId = pngUpload.body.id as string;

    // Drain rag_ingest_file job so PNG is indexed in multimodal space.
    const runJobs = await apiJson(apiBaseUrl, 'POST', `/api/jobs/run?workspaceId=${workspaceId}`, aliceFullKey);
    expect(runJobs.status).toBe(200);
    expect(runJobs.body.outcomes.some((o: { status: string }) => o.status === 'completed')).toBe(true);

    // Transition PNG to infrequent_access.
    const pngToIa = await apiJson(apiBaseUrl, 'POST', `/api/files/${pngFileId}/tier`, aliceFullKey, {
      workspaceId,
      targetTier: 'infrequent_access',
    });
    expect(pngToIa.status).toBe(200);
    expect(pngToIa.body.storageTier).toBe('infrequent_access');

    // Confirm last_accessed_at is initially null before mediaUrl fetch.
    const beforeMediaRead = await queryService<{ last_accessed_at: string | null }>(
      `SELECT last_accessed_at FROM octo.files WHERE id = $1 AND workspace_id = $2`,
      [pngFileId, workspaceId]
    );
    expect(beforeMediaRead[0]?.last_accessed_at).toBeNull();

    // Query multimodal RAG with includeMediaUrls: true -> annotates storageTier: 'infrequent_access'.
    const ragRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', aliceReadFilesKey, {
      workspaceId,
      query: 'cold diagram',
      space: 'multimodal',
      includeMediaUrls: true,
    });
    expect(ragRes.status).toBe(200);
    const visualHit = (ragRes.body.matches as Array<any>).find((m) => m.mediaFileId === pngFileId);
    expect(visualHit).toBeTruthy();
    expect(visualHit.storageTier).toBe('infrequent_access');
    expect(typeof visualHit.mediaUrl).toBe('string');

    // Follow signed mediaUrl (no Bearer header) -> 200 + exact PNG SHA-256 + updates last_accessed_at.
    const mediaFetch = await fetch(`${apiBaseUrl}${visualHit.mediaUrl}`);
    expect(mediaFetch.status).toBe(200);
    const fetchedPng = Buffer.from(await mediaFetch.arrayBuffer());
    expect(createHash('sha256').update(fetchedPng).digest('hex')).toBe(REAL_PNG_SHA256);

    const afterMediaRead = await queryService<{ last_accessed_at: string | null }>(
      `SELECT last_accessed_at FROM octo.files WHERE id = $1 AND workspace_id = $2`,
      [pngFileId, workspaceId]
    );
    expect(afterMediaRead[0]?.last_accessed_at).toBeTruthy();

    // 5. Archived Drive file (active R2 bytes pruned) when Google Drive archival is disabled:
    //    - POST /api/files/:id/tier -> 409 FILE_ARCHIVED
    //    - POST /api/rag/query (includeMediaUrls: true) -> storageTier: 'archived_drive'
    //    - GET /api/files/content -> 503 ARCHIVE_UNAVAILABLE (never 500)
    await queryService(
      `UPDATE octo.files
          SET archive_state = 'archived_drive',
              storage_key = 'archived/pruned/' || id::text
        WHERE id = $1 AND workspace_id = $2`,
      [pngFileId, workspaceId]
    );

    const archivedTierRes = await apiJson(apiBaseUrl, 'POST', `/api/files/${pngFileId}/tier`, aliceFullKey, {
      workspaceId,
      targetTier: 'standard',
    });
    expect(archivedTierRes.status).toBe(409);
    expect(String(archivedTierRes.body.error)).toContain('FILE_ARCHIVED');

    const archivedRagRes = await apiJson(apiBaseUrl, 'POST', '/api/rag/query', aliceReadFilesKey, {
      workspaceId,
      query: 'cold diagram',
      space: 'multimodal',
      includeMediaUrls: true,
    });
    expect(archivedRagRes.status).toBe(200);
    const archivedHit = (archivedRagRes.body.matches as Array<any>).find((m) => m.mediaFileId === pngFileId);
    expect(archivedHit).toBeTruthy();
    expect(archivedHit.storageTier).toBe('archived_drive');

    const archivedContentRes = await fetch(`${apiBaseUrl}${archivedHit.mediaUrl}`);
    expect(archivedContentRes.status).toBe(503);
    const archivedErrBody = await archivedContentRes.json();
    expect(String(archivedErrBody.error)).toContain('ARCHIVE_UNAVAILABLE');
  });
});
