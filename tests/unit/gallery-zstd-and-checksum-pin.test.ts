import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const WS_ID = '00000000-0000-4000-8000-000000000001';
const FILE_ID = '00000000-0000-4000-8000-000000000002';
const PNG_ID = '00000000-0000-4000-8000-000000000003';
const KEY_ID = '00000000-0000-4000-8000-000000000004';
const PRINCIPAL_ID = '00000000-0000-4000-8000-000000000005';

const mockGeneratePresignedDownloadUrl = vi.fn(async (key: string) => `https://r2.example/${key}`);
const mockObjectStoreHead = vi.fn(async () => 128);
const mockObjectStoreGet = vi.fn(async () => Buffer.from('hello world'));
const mockDbListWorkspaceFiles = vi.fn();
const mockDbGetFile = vi.fn();
const mockDbCompleteFileUpload = vi.fn();

vi.mock('../../src/server/auth-context', () => ({
  authenticateRequest: vi.fn(async () => ({
    principal: { id: PRINCIPAL_ID, email: 'test@example.com', displayName: 'Test', isGuest: false },
    apiKey: { keyId: KEY_ID, workspaceId: WS_ID, scopes: ['read', 'write', 'files', 'delete'] },
  })),
  authorizeMediaRequest: vi.fn(),
  keyWorkspaceMatches: vi.fn(() => true),
  requireScope: vi.fn(() => true),
  roleAllows: vi.fn(() => true),
  scopeDenied: vi.fn(),
}));

vi.mock('../../src/server/db', () => ({
  dbGetWorkspaceMembership: vi.fn(async () => ({ role: 'owner' })),
  dbListWorkspaceFiles: (...args: unknown[]) => mockDbListWorkspaceFiles(...args),
  dbGetFile: (...args: unknown[]) => mockDbGetFile(...args),
  dbCompleteFileUpload: (...args: unknown[]) => mockDbCompleteFileUpload(...args),
  dbClearFilePublished: vi.fn(),
  dbDeleteFileIfIdle: vi.fn(),
  dbEnqueueJob: vi.fn(),
  dbFinishFileDelete: vi.fn(),
  dbInsertFile: vi.fn(),
  dbMarkFilePublished: vi.fn(),
  dbRecordActivity: vi.fn(),
  dbTouchFileAccessedAt: vi.fn(),
  dbUpdateFileStorageTier: vi.fn(),
}));

vi.mock('../../src/server/runtime', () => ({
  UUID_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  r2Provider: {
    generatePresignedDownloadUrl: (key: string) => mockGeneratePresignedDownloadUrl(key),
  },
  objectStore: {
    label: 'r2',
    head: () => mockObjectStoreHead(),
    get: () => mockObjectStoreGet(),
    put: vi.fn(),
    delete: vi.fn(),
  },
  archiveDeps: null,
  publicLocalStore: null,
  publicTarget: null,
}));

import { verifyMediaToken } from '../../src/media/media-token';
import { handleFilesRoutes } from '../../src/routes/files';
import { handleGalleryRoutes } from '../../src/routes/gallery';

function makeReq(method: string, body?: unknown): IncomingMessage {
  const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf-8')] : [];
  const req = Readable.from(chunks) as unknown as IncomingMessage;
  req.method = method;
  req.headers = body !== undefined ? { 'content-type': 'application/json' } : {};
  return req;
}

function makeRes(): { res: ServerResponse; getStatus: () => number; getJson: () => unknown } {
  let statusCode = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) body += chunk.toString();
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    getStatus: () => statusCode,
    getJson: () => (body ? JSON.parse(body) : null),
  };
}

describe('Slice M6 post-merge fixes: gallery zstd routing & init/complete checksum pin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /api/gallery routes zstd-compressed image/svg+xml via signed /api/files/content (with keyId) instead of raw R2 presigned URL', async () => {
    mockDbListWorkspaceFiles.mockResolvedValueOnce([
      {
        id: FILE_ID,
        name: 'vector.svg',
        sizeBytes: 4096,
        originalSizeBytes: 4096,
        storedSizeBytes: 900,
        compressionAlgorithm: 'zstd',
        originalSha256: 'a'.repeat(64),
        storedSha256: 'b'.repeat(64),
        uploadStatus: 'ready',
        mimeType: 'image/svg+xml',
        storageKey: `workspaces/${WS_ID}/${FILE_ID}/vector.svg`,
        createdAt: '2026-01-01T00:00:00Z',
        archiveState: 'active_r2',
        publishedAt: null,
      },
      {
        id: PNG_ID,
        name: 'photo.png',
        sizeBytes: 2048,
        originalSizeBytes: 2048,
        storedSizeBytes: 2048,
        compressionAlgorithm: 'none',
        originalSha256: 'c'.repeat(64),
        storedSha256: 'c'.repeat(64),
        uploadStatus: 'ready',
        mimeType: 'image/png',
        storageKey: `workspaces/${WS_ID}/${PNG_ID}/photo.png`,
        createdAt: '2026-01-01T00:00:00Z',
        archiveState: 'active_r2',
        publishedAt: null,
      },
    ]);

    const req = makeReq('GET');
    const { res, getStatus, getJson } = makeRes();
    const handled = await handleGalleryRoutes(
      req,
      res,
      new URL(`http://localhost:3001/api/gallery?workspaceId=${WS_ID}`)
    );

    expect(handled).toBe(true);
    expect(getStatus()).toBe(200);
    const items = getJson() as Array<{ id: string; fullUrl: string }>;
    expect(items).toHaveLength(2);

    const svg = items.find((item) => item.id === FILE_ID)!;
    const png = items.find((item) => item.id === PNG_ID)!;

    // SVG (zstd) MUST be a signed /api/files/content URL carrying keyId, NOT a raw R2 URL
    expect(svg.fullUrl.startsWith('/api/files/content?')).toBe(true);
    const verified = verifyMediaToken(new URL(`http://localhost${svg.fullUrl}`).searchParams);
    expect(verified).toMatchObject({
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
      keyId: KEY_ID,
    });

    // PNG (none) still uses R2 presigned download URL
    expect(png.fullUrl).toBe(`https://r2.example/workspaces/${WS_ID}/${PNG_ID}/photo.png`);
    expect(mockGeneratePresignedDownloadUrl).toHaveBeenCalledTimes(1);
    expect(mockGeneratePresignedDownloadUrl).toHaveBeenCalledWith(
      `workspaces/${WS_ID}/${PNG_ID}/photo.png`
    );
  });

  it('POST /api/files/uploads/:id/complete rejects with 422 CHECKSUM_MISMATCH when body expectedSha256 differs from init expectedSha256', async () => {
    const initSha = '1'.repeat(64);
    const completeSha = '2'.repeat(64);

    mockDbGetFile.mockResolvedValueOnce({
      id: FILE_ID,
      name: 'payload.json',
      storageKey: `workspaces/${WS_ID}/${FILE_ID}/payload.json`,
      sizeBytes: 128,
      originalSizeBytes: 128,
      storedSizeBytes: 128,
      compressionAlgorithm: 'none',
      originalSha256: null,
      storedSha256: null,
      uploadStatus: 'pending',
      mimeType: 'application/json',
      archiveState: 'active_r2',
      archiveLocator: null,
      archiveHash: null,
      publishedAt: null,
      publicKey: null,
      metadata: { expectedSha256: initSha },
    });

    const req = makeReq('POST', { workspaceId: WS_ID, expectedSha256: completeSha });
    const { res, getStatus, getJson } = makeRes();
    const handled = await handleFilesRoutes(
      req,
      res,
      new URL(`http://localhost:3001/api/files/uploads/${FILE_ID}/complete`)
    );

    expect(handled).toBe(true);
    expect(getStatus()).toBe(422);
    expect(getJson()).toMatchObject({
      error: expect.stringContaining('CHECKSUM_MISMATCH'),
      expectedSha256: initSha,
      providedSha256: completeSha,
    });
    expect(mockObjectStoreHead).not.toHaveBeenCalled();
    expect(mockDbCompleteFileUpload).not.toHaveBeenCalled();
  });
});
