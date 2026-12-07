/**
 * Playwright E2E: Slice M6 File Data Plane — Native Zstd compression, real SHA-256,
 * transparent decompression on download, and direct presigned upload auth/isolation.
 */

import { expect, test, APIRequestContext } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';

interface GuestSession {
  principal: { id: string };
  workspace: { id: string };
  sessionToken: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

// Minimal valid 1x1 transparent PNG
const REAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

async function createGuest(request: APIRequestContext, label: string): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `M6 ${label} ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const session = (await response.json()) as GuestSession;
  await setConfirmSecret(request, session.sessionToken);
  return session;
}

async function mintKey(
  request: APIRequestContext,
  guest: GuestSession,
  scopes: string[]
): Promise<string> {
  const response = await request.post('/api/keys', {
    headers: bearer(guest.sessionToken),
    data: {
      name: `m6-${randomUUID()}`,
      workspaceId: guest.workspace.id,
      scopes,
      confirmSecret: CONFIRM_SECRET,
    },
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { rawSecret: string };
  return body.rawSecret;
}

test.describe('File data plane compression & presigned upload (Slice M6)', () => {
  test('compresses JSON with Zstd L3, stores real SHA-256, and decompresses transparently on download', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'zstd-json');
    const records = Array.from({ length: 120 }, (_, i) => ({
      index: i,
      workspace: alice.workspace.id,
      status: 'active',
      summary: 'Repetitive structured JSON payload for Zstd level 3 storage compression check.',
    }));
    const rawJson = JSON.stringify(records, null, 2);
    const rawBytes = Buffer.from(rawJson, 'utf-8');
    const expectedSha256 = createHash('sha256').update(rawBytes).digest('hex');

    const uploadRes = await request.post('/api/files/upload', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        name: 'telemetry.json',
        mimeType: 'application/json',
        data: rawJson,
        dataEncoding: 'utf8',
      },
    });
    expect(uploadRes.status()).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      id: string;
      sizeBytes: number;
      originalSizeBytes: number;
      storedSizeBytes: number;
      compressionAlgorithm: string;
      originalSha256: string;
      storedSha256: string;
      uploadStatus: string;
    };

    expect(uploaded.compressionAlgorithm).toBe('zstd');
    expect(uploaded.originalSizeBytes).toBe(rawBytes.byteLength);
    expect(uploaded.sizeBytes).toBe(rawBytes.byteLength);
    expect(uploaded.storedSizeBytes).toBeLessThan(uploaded.originalSizeBytes);
    expect(uploaded.originalSha256).toBe(expectedSha256);
    expect(uploaded.storedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(uploaded.storedSha256).not.toBe(uploaded.originalSha256);
    expect(uploaded.uploadStatus).toBe('ready');

    // Download metadata must route zstd files through /api/files/content (never raw R2 blob)
    const dlMetaRes = await request.get(
      `/api/files/download?workspaceId=${alice.workspace.id}&fileId=${uploaded.id}`,
      { headers: bearer(alice.sessionToken) }
    );
    expect(dlMetaRes.status()).toBe(200);
    const dlMeta = (await dlMetaRes.json()) as { downloadUrl: string };
    expect(dlMeta.downloadUrl).toBe(
      `/api/files/content?fileId=${uploaded.id}&workspaceId=${alice.workspace.id}`
    );

    // Content endpoint transparently decompresses to exact original JSON bytes
    const contentRes = await request.get(dlMeta.downloadUrl, {
      headers: bearer(alice.sessionToken),
    });
    expect(contentRes.status()).toBe(200);
    expect(contentRes.headers()['etag']).toBe(`"${expectedSha256}"`);
    const downloadedBytes = await contentRes.body();
    expect(downloadedBytes.equals(rawBytes)).toBe(true);
    expect(createHash('sha256').update(downloadedBytes).digest('hex')).toBe(expectedSha256);
  });

  test('skips compression for PNG images while computing real SHA-256', async ({ request }) => {
    const alice = await createGuest(request, 'png-skip');
    const pngBytes = Buffer.from(REAL_PNG_BASE64, 'base64');
    const expectedSha256 = createHash('sha256').update(pngBytes).digest('hex');

    const uploadRes = await request.post('/api/files/upload', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        name: 'pixel.png',
        mimeType: 'image/png',
        data: REAL_PNG_BASE64,
        dataEncoding: 'base64',
      },
    });
    expect(uploadRes.status()).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      id: string;
      originalSizeBytes: number;
      storedSizeBytes: number;
      compressionAlgorithm: string;
      originalSha256: string;
      storedSha256: string;
    };

    expect(uploaded.compressionAlgorithm).toBe('none');
    expect(uploaded.originalSizeBytes).toBe(pngBytes.byteLength);
    expect(uploaded.storedSizeBytes).toBe(pngBytes.byteLength);
    expect(uploaded.originalSha256).toBe(expectedSha256);
    expect(uploaded.storedSha256).toBe(expectedSha256);

    const contentRes = await request.get(
      `/api/files/content?workspaceId=${alice.workspace.id}&fileId=${uploaded.id}`,
      { headers: bearer(alice.sessionToken) }
    );
    expect(contentRes.status()).toBe(200);
    const downloadedBytes = await contentRes.body();
    expect(downloadedBytes.equals(pngBytes)).toBe(true);
  });

  test('enforces auth, scope, and workspace isolation on direct presigned upload init & complete', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'presign-alice');
    const bob = await createGuest(request, 'presign-bob');
    const aliceReadKey = await mintKey(request, alice, ['read']);
    const bobWriteKey = await mintKey(request, bob, ['read', 'write', 'files']);
    const fakeFileId = randomUUID();

    // Unauthenticated -> 401
    expect(
      (
        await request.post('/api/files/uploads/init', {
          data: {
            workspaceId: alice.workspace.id,
            filename: 'large.json',
            mimeType: 'application/json',
            sizeBytes: 1024,
          },
        })
      ).status()
    ).toBe(401);
    expect(
      (
        await request.post(`/api/files/uploads/${fakeFileId}/complete`, {
          data: { workspaceId: alice.workspace.id },
        })
      ).status()
    ).toBe(401);

    // Read-only key -> 403
    expect(
      (
        await request.post('/api/files/uploads/init', {
          headers: bearer(aliceReadKey),
          data: {
            workspaceId: alice.workspace.id,
            filename: 'large.json',
            mimeType: 'application/json',
            sizeBytes: 1024,
          },
        })
      ).status()
    ).toBe(403);
    expect(
      (
        await request.post(`/api/files/uploads/${fakeFileId}/complete`, {
          headers: bearer(aliceReadKey),
          data: { workspaceId: alice.workspace.id },
        })
      ).status()
    ).toBe(403);

    // Cross-workspace key & non-member session -> 403
    for (const token of [bobWriteKey, bob.sessionToken]) {
      expect(
        (
          await request.post('/api/files/uploads/init', {
            headers: bearer(token),
            data: {
              workspaceId: alice.workspace.id,
              filename: 'large.json',
              mimeType: 'application/json',
              sizeBytes: 1024,
            },
          })
        ).status()
      ).toBe(403);
      expect(
        (
          await request.post(`/api/files/uploads/${fakeFileId}/complete`, {
            headers: bearer(token),
            data: { workspaceId: alice.workspace.id },
          })
        ).status()
      ).toBe(403);
    }

    // Authorized owner: init returns 201 (R2) or 501 DIRECT_UPLOAD_UNSUPPORTED (local CI)
    const initRes = await request.post('/api/files/uploads/init', {
      headers: bearer(alice.sessionToken),
      data: {
        workspaceId: alice.workspace.id,
        filename: 'large.json',
        mimeType: 'application/json',
        sizeBytes: 1024,
      },
    });
    expect([201, 501]).toContain(initRes.status());

    // Authorized owner completing unknown/cross-workspace fileId -> 404 FILE_NOT_FOUND
    const completeRes = await request.post(`/api/files/uploads/${fakeFileId}/complete`, {
      headers: bearer(alice.sessionToken),
      data: { workspaceId: alice.workspace.id },
    });
    expect(completeRes.status()).toBe(404);
  });
});
