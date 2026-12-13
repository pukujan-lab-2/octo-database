/**
 * Unit & Metamorphic Tests for Slice M4 — Multimodal Retrieval-to-Reasoning Loop
 * & Live Cutover.
 *
 * Covers:
 *   1. Image ingest (`image/png`, `image/jpeg`, `image/webp`) into `multimodal`
 *      space with `modality = 'image'`, `media_file_id = fileId`, 1024d MRL
 *   2. PDF rendered page multimodal ingest (`modality = 'pdf_page'`, `locator: { page }`)
 *      alongside `text` space passages + graceful degradation on multimodal outage
 *   3. Multi-endpoint failover & bounded timeout in `OCTO_MULTIMODAL_EMBEDDING_URL`
 *   4. Graceful image ingest fallback when multimodal endpoints fail or are unset
 *   5. Optional multimodal reranker (`OCTO_MULTIMODAL_RERANK_URL`) failover & RRF fallback
 *   6. Scope boundary: `includeMediaUrls: true` requires BOTH `read` AND `files`
 *      checked BEFORE probing embedding/rerank providers (M4-MR-1)
 *   7. Query multi-space degradation: `space: 'both'` -> 200 + `multimodalDegraded: true`,
 *      `space: 'multimodal'` -> 503, `space: 'text'` -> never touches multimodal (M4-MR-3)
 *   8. ArcadeDB online `BACKUP DATABASE` hook (`backupArcadeDbDatabases`)
 */

import { Readable } from 'node:stream';
import { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasScope } from '../../src/api/capabilities';
import { backupArcadeDbDatabases } from '../../src/backup/arcadedb';
import { signMediaUrl, verifyMediaToken } from '../../src/media/media-token';
import {
  embedMultimodalInputs,
  loadMultimodalEmbeddingConfigFromEnv,
  type MultimodalEmbeddingConfig,
} from '../../src/rag/embeddings';
import { isIndexableImage, runRagIngestJob, type IngestChunk, type RagIngestOpsNote } from '../../src/rag/ingest';
import {
  loadMultimodalRerankConfigFromEnv,
  multimodalRerankScores,
} from '../../src/rag/rerank';
import type { ObjectStore } from '../../src/storage/object-store';

// Route-level mocks (pure in-process, no sockets).
const authMock = vi.hoisted(() => ({
  authenticateRequest: vi.fn(),
  keyWorkspaceMatches: vi.fn(),
  requireScope: vi.fn(),
  roleAllows: vi.fn(),
  scopeDenied: vi.fn((res: ServerResponse, scope: string) => {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: `FORBIDDEN: Token is missing the required '${scope}' scope` }));
  }),
}));

const dbMock = vi.hoisted(() => ({
  dbAddDocumentLinks: vi.fn(),
  dbDeleteDocument: vi.fn(),
  dbDeleteDocumentsFiltered: vi.fn(),
  dbEnqueueJob: vi.fn(),
  dbEnsureEmbeddingConfig: vi.fn(),
  dbGetArchiveRecord: vi.fn(),
  dbGetDocument: vi.fn(),
  dbGetFileStorageStates: vi.fn(async () => new Map()),
  dbGetWorkspaceMembership: vi.fn(),
  dbListDocumentLinks: vi.fn(),
  dbListDocuments: vi.fn(),
  dbMatchChunksHybrid: vi.fn(),
  dbMatchLinkedChunks: vi.fn(),
  dbRemoveDocumentLink: vi.fn(),
  dbRenameDocument: vi.fn(),
  dbReplaceChunksAndEmbeddings: vi.fn(),
  dbUpsertDocumentVersion: vi.fn(),
}));

vi.mock('../../src/server/auth-context', () => authMock);
vi.mock('../../src/server/db', () => dbMock);
vi.mock('../../src/server/ops', () => ({ attributeAgentAction: vi.fn() }));

import { handleRagRoutes } from '../../src/routes/rag';

const WS_ID = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL_ID = '22222222-2222-4222-8222-222222222222';
const FILE_ID = '33333333-3333-4333-8333-333333333333';

function oneHot(dims: number, axis: number): number[] {
  return Array.from({ length: dims }, (_, i) => (i === axis ? 1 : 0));
}

function makeMemoryStore(entries: Record<string, Buffer>): ObjectStore {
  const map = new Map(Object.entries(entries));
  return {
    label: 'memory',
    async put(key, bytes) {
      map.set(key, bytes);
    },
    async get(key) {
      return map.get(key) ?? null;
    },
    async head(key) {
      return map.get(key)?.byteLength ?? null;
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function dispatchRag(
  method: string,
  pathWithQuery: string,
  body?: unknown
): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage;
  req.method = method;
  req.url = pathWithQuery;
  req.headers = { 'content-type': 'application/json' };

  const headers: Record<string, string> = {};
  let rawBody = '';
  const resObj = {
    statusCode: 200,
    setHeader(k: string, v: string | number) {
      headers[k.toLowerCase()] = String(v);
    },
    writeHead(status: number, hdrs?: Record<string, string>) {
      resObj.statusCode = status;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
      }
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawBody += chunk.toString();
    },
  };

  const url = new URL(pathWithQuery, 'http://octo.test');
  const handled = await handleRagRoutes(req, resObj as unknown as ServerResponse, url);
  expect(handled).toBe(true);
  return { status: resObj.statusCode, headers, body: rawBody ? JSON.parse(rawBody) : null };
}

describe('Multimodal embedding failover & bounded timeouts', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  it('parses comma-separated OCTO_MULTIMODAL_EMBEDDING_URL failover list and timeout', () => {
    process.env['OCTO_MULTIMODAL_EMBEDDING_URL'] = ' http://gpu-a.test/v1/ , http://gpu-b.test/v1 ';
    process.env['OCTO_MULTIMODAL_EMBEDDING_MODEL'] = 'Qwen/Qwen3-VL-Embedding-2B';
    process.env['OCTO_MULTIMODAL_EMBEDDING_TIMEOUT_MS'] = '7500';

    const cfg = loadMultimodalEmbeddingConfigFromEnv();
    expect(cfg).toEqual({
      apiKey: '',
      baseUrls: ['http://gpu-a.test/v1', 'http://gpu-b.test/v1'],
      model: 'Qwen/Qwen3-VL-Embedding-2B',
      dimensions: 1024,
      timeoutMs: 7500,
    });
  });

  it('fails over to the second URL when the first returns 503 or rejects, MRL-truncating to 1024d', async () => {
    const called: string[] = [];
    const bodies: Array<{ model?: string; input?: unknown }> = [];
    const wideVector = Array.from({ length: 2048 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        called.push(url);
        if (init?.body) bodies.push(JSON.parse(String(init.body)));
        expect(init?.signal).toBeDefined();
        if (url.startsWith('http://asleep-gpu.test')) {
          return new Response('service unavailable', { status: 503 });
        }
        return new Response(
          JSON.stringify({
            data: [{ embedding: wideVector }],
            model: 'Qwen/Qwen3-VL-Embedding-2B',
          }),
          { status: 200 }
        );
      })
    );

    const cfg: MultimodalEmbeddingConfig = {
      apiKey: '',
      baseUrls: ['http://asleep-gpu.test/v1', 'http://fallback-gpu.test/v1'],
      model: 'Qwen/Qwen3-VL-Embedding-2B',
      dimensions: 1024,
      timeoutMs: 5000,
    };

    const res = await embedMultimodalInputs(cfg, [{ imageBase64: 'iVBORw0KGgo=', mimeType: 'image/png' }]);
    expect(called).toEqual(['http://asleep-gpu.test/v1/embeddings', 'http://fallback-gpu.test/v1/embeddings']);
    expect(bodies[0]?.input).toEqual([
      {
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
      },
    ]);
    expect(res.vectors).toHaveLength(1);
    expect(res.vectors[0]).toHaveLength(1024);
    // MRL truncation + L2 normalization of (3, 4, 0, ...) -> (0.6, 0.8, 0, ...)
    expect(res.vectors[0]![0]).toBeCloseTo(0.6, 5);
    expect(res.vectors[0]![1]).toBeCloseTo(0.8, 5);
  });
});

describe('Multimodal file/image/PDF-page ingest (runRagIngestJob)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('recognizes PNG, JPEG, and WebP as indexable images', () => {
    expect(isIndexableImage('image/png')).toBe(true);
    expect(isIndexableImage('image/jpeg; charset=binary')).toBe(true);
    expect(isIndexableImage('IMAGE/WEBP')).toBe(true);
    expect(isIndexableImage('application/pdf')).toBe(false);
    expect(isIndexableImage('video/mp4')).toBe(false);
  });

  it('indexes an image file into the multimodal space with modality=image and mediaFileId', async () => {
    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const store = makeMemoryStore({ 'ws/img.png': pngBytes });
    const capturedBody: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        capturedBody.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ data: [{ embedding: oneHot(1024, 3) }], model: 'Qwen/Qwen3-VL-Embedding-2B' }),
          { status: 200 }
        );
      })
    );

    const ensuredSpaces: Array<'text' | 'multimodal' | 'audio' | undefined> = [];
    const writtenCalls: Array<{ space: string | undefined; chunks: IngestChunk[]; vectors: number[][] }> = [];
    const opsNotes: RagIngestOpsNote[] = [];

    const outcome = await runRagIngestJob(
      {
        workspaceId: WS_ID,
        payload: {
          fileId: FILE_ID,
          caption: 'System architecture diagram showing API and database layers',
          locator: { bbox: [0, 0, 800, 600] },
        },
      },
      {
        store,
        // Intentionally null text embedder: image ingest only needs multimodalEmbedding.
        embedding: null,
        multimodalEmbedding: {
          apiKey: '',
          baseUrls: ['http://mm.test/v1'],
          model: 'Qwen/Qwen3-VL-Embedding-2B',
          dimensions: 1024,
        },
        reader: null,
        loadFile: async () => ({ name: 'arch.png', mimeType: 'image/png', storageKey: 'ws/img.png' }),
        ensureConfig: async (_ws, _cfg, space) => {
          ensuredSpaces.push(space);
          return 'mm-cfg-1';
        },
        upsertVersion: async () => ({ versionId: 'ver-1', documentId: 'doc-1', created: true }),
        replaceChunks: async (_ws, _v, _c, chunks, vectors, space) => {
          writtenCalls.push({ space, chunks, vectors });
          return chunks.length;
        },
        recordOpsNote: async (note) => {
          opsNotes.push(note);
        },
      }
    );

    expect(outcome.ok).toBe(true);
    expect(opsNotes).toHaveLength(0);
    expect(ensuredSpaces).toEqual(['multimodal']);
    expect(writtenCalls).toHaveLength(1);
    expect(writtenCalls[0]!.space).toBe('multimodal');
    expect(writtenCalls[0]!.chunks).toHaveLength(1);
    expect(writtenCalls[0]!.chunks[0]!.modality).toBe('image');
    expect(writtenCalls[0]!.chunks[0]!.mediaFileId).toBe(FILE_ID);
    expect(writtenCalls[0]!.chunks[0]!.locator).toEqual({ bbox: [0, 0, 800, 600] });
    expect(writtenCalls[0]!.chunks[0]!.content).toContain('System architecture diagram');
    expect(writtenCalls[0]!.vectors[0]).toHaveLength(1024);
    expect(capturedBody[0].input[0]).toEqual({
      content: [
        { type: 'text', text: 'System architecture diagram showing API and database layers' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}` } },
      ],
    });
  });

  it('gracefully degrades image ingest when all multimodal endpoints return 503 or are unset', async () => {
    const jpegBytes = Buffer.from('ffd8ffe000104a464946', 'hex');
    const store = makeMemoryStore({ 'ws/photo.jpg': jpegBytes });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 503 }))
    );

    const opsNotes: RagIngestOpsNote[] = [];
    const replaceChunks = vi.fn();

    const degraded = await runRagIngestJob(
      { workspaceId: WS_ID, payload: { fileId: FILE_ID } },
      {
        store,
        embedding: null,
        multimodalEmbedding: {
          apiKey: '',
          baseUrls: ['http://mm-1.test/v1', 'http://mm-2.test/v1'],
          model: 'Qwen/Qwen3-VL-Embedding-2B',
          dimensions: 1024,
        },
        reader: null,
        loadFile: async () => ({ name: 'photo.jpg', mimeType: 'image/jpeg', storageKey: 'ws/photo.jpg' }),
        ensureConfig: async () => 'cfg-1',
        upsertVersion: async () => ({ versionId: 'ver-1', documentId: 'doc-1', created: true }),
        replaceChunks,
        recordOpsNote: async (note) => {
          opsNotes.push(note);
        },
      }
    );

    expect(degraded.ok).toBe(true);
    if (degraded.ok) expect(degraded.detail).toContain('degraded');
    expect(replaceChunks).not.toHaveBeenCalled();
    expect(opsNotes).toHaveLength(1);
    expect(opsNotes[0]!.errorCode).toBe('MULTIMODAL_EMBEDDING_UNAVAILABLE');
    expect(opsNotes[0]!.severity).toBe('warning');

    // Unset multimodal config also completes cleanly with an ops warning.
    opsNotes.length = 0;
    const skipped = await runRagIngestJob(
      { workspaceId: WS_ID, payload: { fileId: FILE_ID } },
      {
        store,
        embedding: null,
        multimodalEmbedding: null,
        reader: null,
        loadFile: async () => ({ name: 'photo.jpg', mimeType: 'image/jpeg', storageKey: 'ws/photo.jpg' }),
        ensureConfig: async () => 'cfg-1',
        upsertVersion: async () => ({ versionId: 'ver-1', documentId: 'doc-1', created: true }),
        replaceChunks,
        recordOpsNote: async (note) => {
          opsNotes.push(note);
        },
      }
    );
    expect(skipped.ok).toBe(true);
    expect(opsNotes).toHaveLength(1);
    expect(opsNotes[0]!.errorCode).toBe('MULTIMODAL_EMBEDDING_NOT_CONFIGURED');
  });

  it('indexes PDF rendered pages into multimodal space alongside text passages, and degrades cleanly if multimodal fails', async () => {
    const pdfBytes = Buffer.from('%PDF-1.4 mock');
    const page1Png = Buffer.from('png-page-1');
    const page2Png = Buffer.from('png-page-2');
    const store = makeMemoryStore({ 'ws/spec.pdf': pdfBytes });

    let failMultimodal = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { input: unknown[] };
        if (url.startsWith('http://mm.test')) {
          if (failMultimodal) return new Response('offline', { status: 503 });
          return new Response(
            JSON.stringify({
              data: body.input.map((_, i) => ({ embedding: oneHot(1024, 10 + i) })),
              model: 'Qwen/Qwen3-VL-Embedding-2B',
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            data: body.input.map((_, i) => ({ embedding: oneHot(1024, i) })),
            model: 'qwen3-embedding:0.6b',
          }),
          { status: 200 }
        );
      })
    );

    const writtenSpaces: Array<{ space: string | undefined; chunks: IngestChunk[] }> = [];
    const opsNotes: RagIngestOpsNote[] = [];

    const ok = await runRagIngestJob(
      { workspaceId: WS_ID, payload: { fileId: FILE_ID } },
      {
        store,
        embedding: {
          apiKey: '',
          baseUrl: 'http://text.test/v1',
          model: 'qwen3-embedding:0.6b',
          dimensions: 1024,
        },
        multimodalEmbedding: {
          apiKey: '',
          baseUrls: ['http://mm.test/v1'],
          model: 'Qwen/Qwen3-VL-Embedding-2B',
          dimensions: 1024,
        },
        reader: null,
        readPdfPages: async () => [
          { page: 1, textLayer: 'Page 1 architecture overview', markdown: null, png: page1Png },
          { page: 2, textLayer: 'Page 2 sequence diagram', markdown: null, png: page2Png },
        ],
        loadFile: async () => ({ name: 'spec.pdf', mimeType: 'application/pdf', storageKey: 'ws/spec.pdf' }),
        ensureConfig: async (_ws, _c, space) => (space === 'multimodal' ? 'mm-cfg' : 'txt-cfg'),
        upsertVersion: async () => ({ versionId: 'ver-pdf', documentId: 'doc-pdf', created: true }),
        replaceChunks: async (_ws, _v, _c, chunks, _vecs, space) => {
          writtenSpaces.push({ space, chunks });
          return chunks.length;
        },
        recordOpsNote: async (note) => {
          opsNotes.push(note);
        },
      }
    );

    expect(ok.ok).toBe(true);
    expect(opsNotes).toHaveLength(0);
    expect(writtenSpaces.map((w) => w.space)).toEqual(['text', 'multimodal']);
    const mmChunks = writtenSpaces[1]!.chunks;
    expect(mmChunks).toHaveLength(2);
    expect(mmChunks[0]!.modality).toBe('pdf_page');
    expect(mmChunks[0]!.mediaFileId).toBe(FILE_ID);
    expect(mmChunks[0]!.locator).toEqual({ page: 1 });
    expect(mmChunks[1]!.locator).toEqual({ page: 2 });

    // Now simulate multimodal outage during PDF ingest: text chunks still succeed + warning ops note recorded.
    failMultimodal = true;
    writtenSpaces.length = 0;
    const degraded = await runRagIngestJob(
      { workspaceId: WS_ID, payload: { fileId: FILE_ID } },
      {
        store,
        embedding: {
          apiKey: '',
          baseUrl: 'http://text.test/v1',
          model: 'qwen3-embedding:0.6b',
          dimensions: 1024,
        },
        multimodalEmbedding: {
          apiKey: '',
          baseUrls: ['http://mm.test/v1'],
          model: 'Qwen/Qwen3-VL-Embedding-2B',
          dimensions: 1024,
        },
        reader: null,
        readPdfPages: async () => [
          { page: 1, textLayer: 'Page 1 architecture overview', markdown: null, png: page1Png },
        ],
        loadFile: async () => ({ name: 'spec.pdf', mimeType: 'application/pdf', storageKey: 'ws/spec.pdf' }),
        ensureConfig: async (_ws, _c, space) => (space === 'multimodal' ? 'mm-cfg' : 'txt-cfg'),
        upsertVersion: async () => ({ versionId: 'ver-pdf', documentId: 'doc-pdf', created: true }),
        replaceChunks: async (_ws, _v, _c, chunks, _vecs, space) => {
          writtenSpaces.push({ space, chunks });
          return chunks.length;
        },
        recordOpsNote: async (note) => {
          opsNotes.push(note);
        },
      }
    );

    expect(degraded.ok).toBe(true);
    expect(writtenSpaces.map((w) => w.space)).toEqual(['text']);
    expect(opsNotes).toHaveLength(1);
    expect(opsNotes[0]!.errorCode).toBe('MULTIMODAL_EMBEDDING_UNAVAILABLE');
  });
});

describe('Optional multimodal reranker failover & RRF fallback', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  it('parses OCTO_MULTIMODAL_RERANK_URL failover list and fails over to the second server', async () => {
    process.env['OCTO_MULTIMODAL_RERANK_URL'] = 'http://rr-dead.test/v1, http://rr-live.test/v1/';
    const cfg = loadMultimodalRerankConfigFromEnv();
    expect(cfg).toEqual({
      baseUrls: ['http://rr-dead.test/v1', 'http://rr-live.test/v1'],
      model: 'Qwen/Qwen3-VL-Reranker-2B',
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('http://rr-dead.test')) throw new Error('ECONNREFUSED');
        if (url.endsWith('/models')) return new Response('{}', { status: 200 });
        return new Response(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.95 },
              { index: 0, relevance_score: 0.25 },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const scores = await multimodalRerankScores(cfg!, { text: 'diagram' }, [
      { text: 'plain note', modality: 'text' },
      { text: 'architecture diagram', modality: 'image' },
    ]);
    expect(scores).toEqual([0.25, 0.95]);
  });

  it('returns null when every multimodal reranker endpoint fails (falls back to fused RRF)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('down', { status: 503 }))
    );

    const scores = await multimodalRerankScores(
      { baseUrls: ['http://rr-1.test/v1', 'http://rr-2.test/v1'], model: 'Qwen/Qwen3-VL-Reranker-2B' },
      'diagram',
      [{ text: 'a', modality: 'image' }]
    );
    expect(scores).toBeNull();
  });
});

describe('POST /api/rag/query M4 invariants: scope boundary, multi-space degradation, multimodal rerank', () => {
  const savedEnv = { ...process.env };
  let activeScopes: string[] = ['read', 'files'];

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...savedEnv };
    activeScopes = ['read', 'files'];
    authMock.authenticateRequest.mockImplementation(async () => ({
      principal: { id: PRINCIPAL_ID },
      apiKey: {
        keyId: 'key-1',
        prefix: 'octo_live_ws',
        name: 'test',
        workspaceId: WS_ID,
        role: 'owner',
        scopes: activeScopes,
        isAccountWide: false,
      },
    }));
    authMock.requireScope.mockImplementation((auth: { apiKey?: { scopes: string[] } }, scope: string) =>
      auth.apiKey ? hasScope(auth.apiKey.scopes, scope as 'read' | 'write' | 'files' | 'delete') : true
    );
    authMock.keyWorkspaceMatches.mockReturnValue(true);
    authMock.roleAllows.mockReturnValue(true);
    dbMock.dbGetWorkspaceMembership.mockResolvedValue({ role: 'owner' });
    dbMock.dbMatchChunksHybrid.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...savedEnv };
  });

  it('M4-MR-1: refuses includeMediaUrls=true with 403 for read-only keys BEFORE probing providers across all query options', async () => {
    activeScopes = ['read'];
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    // Intentionally leave embedding/rerank env unset to prove 403 fires before 503 provider probes.
    delete process.env['OCTO_EMBEDDING_BASE_URL'];
    delete process.env['OCTO_MULTIMODAL_EMBEDDING_URL'];
    delete process.env['OCTO_RERANK_URL'];

    for (const space of ['text', 'multimodal', 'both'] as const) {
      for (const graph of [false, true] as const) {
        const res = await dispatchRag('POST', '/api/rag/query', {
          workspaceId: WS_ID,
          query: 'architecture diagram',
          space,
          graph,
          includeMediaUrls: true,
        });
        expect(res.status, `space=${space} graph=${graph}`).toBe(403);
        expect(res.body.error).toContain('files');
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Without includeMediaUrls, a read-only key succeeds and never receives mediaUrl.
    process.env['OCTO_EMBEDDING_BASE_URL'] = 'http://text-emb.test/v1';
    fetchSpy.mockImplementation(
      async () => new Response(JSON.stringify({ data: [{ embedding: oneHot(1024, 0) }] }), { status: 200 })
    );
    dbMock.dbMatchChunksHybrid.mockResolvedValue([
      {
        chunkId: 'c1',
        documentVersionId: 'v1',
        documentId: 'd1',
        title: 'Arch',
        collection: 'default',
        metadata: {},
        versionNumber: 1,
        page: null,
        modality: 'image',
        mediaFileId: FILE_ID,
        locator: {},
        content: 'Architecture diagram',
        chunkIndex: 0,
        similarity: 0.9,
        lexicalScore: 0.4,
        score: 0.03,
        model: 'qwen3-embedding:0.6b',
        modelVersion: 'v1',
        chunker: 'multimodal-asset-v1',
      },
    ]);

    const readOnlyOk = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'architecture diagram',
      space: 'text',
      includeMediaUrls: false,
    });
    expect(readOnlyOk.status).toBe(200);
    expect(readOnlyOk.body.matches[0].mediaUrl).toBeUndefined();

    // With ['read', 'files'], includeMediaUrls=true succeeds and returns a valid signed URL
    // bound to the issuing DB-backed API key UUID.
    const KEY_UUID = '44444444-4444-4444-8444-444444444444';
    activeScopes = ['read', 'files'];
    authMock.authenticateRequest.mockResolvedValueOnce({
      principal: { id: PRINCIPAL_ID },
      apiKey: {
        keyId: KEY_UUID,
        prefix: 'octo_live_ws',
        name: 'test',
        workspaceId: WS_ID,
        role: 'owner',
        scopes: activeScopes,
        isAccountWide: false,
      },
    });
    const withFilesOk = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'architecture diagram',
      space: 'text',
      includeMediaUrls: true,
    });
    expect(withFilesOk.status).toBe(200);
    const signed = withFilesOk.body.matches[0].mediaUrl as string;
    expect(signed).toContain('/api/files/content?');
    expect(signed).toContain(`keyId=${KEY_UUID}`);
    expect(verifyMediaToken(new URL(signed, 'http://octo.test').searchParams)).toEqual({
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
      keyId: KEY_UUID,
    });
  });

  it('M4-MR-3: space=both degrades to text + multimodalDegraded=true when multimodal is down; space=multimodal fails closed with 503; space=text never calls multimodal', async () => {
    process.env['OCTO_EMBEDDING_BASE_URL'] = 'http://text-emb.test/v1';
    process.env['OCTO_MULTIMODAL_EMBEDDING_URL'] = 'http://mm-down.test/v1';

    const hit = {
      chunkId: 'txt-1',
      documentVersionId: 'v1',
      documentId: 'd1',
      title: 'Text Note',
      collection: 'default',
      metadata: {},
      versionNumber: 1,
      page: null,
      modality: 'text',
      mediaFileId: null,
      locator: {},
      content: 'Architecture overview',
      chunkIndex: 0,
      similarity: 0.88,
      lexicalScore: 0.5,
      score: 0.03,
      model: 'qwen3-embedding:0.6b',
      modelVersion: 'v1',
      chunker: 'paragraph-aware-v2',
    };
    dbMock.dbMatchChunksHybrid.mockResolvedValue([hit]);

    const calledUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calledUrls.push(url);
        if (url.startsWith('http://mm-down.test')) {
          return new Response('gpu asleep', { status: 503 });
        }
        return new Response(JSON.stringify({ data: [{ embedding: oneHot(1024, 0) }] }), { status: 200 });
      })
    );

    // 1. space='text' never touches multimodal endpoint.
    const textRes = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'architecture',
      space: 'text',
    });
    expect(textRes.status).toBe(200);
    expect(textRes.body.multimodalDegraded).toBeUndefined();
    expect(textRes.body.matches).toHaveLength(1);
    expect(calledUrls.some((u) => u.includes('mm-down.test'))).toBe(false);

    // 2. space='both' fails open to text matches with multimodalDegraded: true.
    const bothRes = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'architecture',
      space: 'both',
    });
    expect(bothRes.status).toBe(200);
    expect(bothRes.body.multimodalDegraded).toBe(true);
    expect(bothRes.body.matches).toHaveLength(1);
    expect(bothRes.body.matches[0].chunkId).toBe('txt-1');

    // 3. space='multimodal' fails closed with 503.
    const mmRes = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'architecture',
      space: 'multimodal',
    });
    expect(mmRes.status).toBe(503);
    expect(mmRes.body.error).toContain('MULTIMODAL_EMBEDDING_UNAVAILABLE');
  });

  it('uses OCTO_MULTIMODAL_RERANK_URL for visual hits and falls back cleanly to RRF order when unreachable', async () => {
    process.env['OCTO_MULTIMODAL_EMBEDDING_URL'] = 'http://mm-live.test/v1';
    process.env['OCTO_MULTIMODAL_RERANK_URL'] = 'http://mm-rerank.test/v1';

    const hitA = {
      chunkId: 'img-a',
      documentVersionId: 'v1',
      documentId: 'd1',
      title: 'Diagram A',
      collection: 'default',
      metadata: {},
      versionNumber: 1,
      page: null,
      modality: 'image',
      mediaFileId: FILE_ID,
      locator: {},
      content: 'First diagram',
      chunkIndex: 0,
      similarity: 0.9,
      lexicalScore: null,
      score: 0.03,
      model: 'Qwen/Qwen3-VL-Embedding-2B',
      modelVersion: 'v1',
      chunker: 'multimodal-asset-v1',
    };
    const hitB = { ...hitA, chunkId: 'img-b', title: 'Diagram B', content: 'Second diagram', score: 0.02 };
    dbMock.dbMatchChunksHybrid.mockResolvedValue([hitA, hitB]);

    let rerankDown = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('http://mm-live.test')) {
          return new Response(JSON.stringify({ data: [{ embedding: oneHot(1024, 0) }] }), { status: 200 });
        }
        if (rerankDown) return new Response('offline', { status: 503 });
        if (url.endsWith('/models')) return new Response('{}', { status: 200 });
        return new Response(
          JSON.stringify({
            results: [
              { index: 0, relevance_score: 0.1 },
              { index: 1, relevance_score: 0.99 },
            ],
          }),
          { status: 200 }
        );
      })
    );

    const rerankedRes = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'second diagram',
      space: 'multimodal',
    });
    expect(rerankedRes.status).toBe(200);
    expect(rerankedRes.body.reranked).toBe(true);
    expect(rerankedRes.body.matches.map((m: { chunkId: string }) => m.chunkId)).toEqual(['img-b', 'img-a']);

    // When multimodal reranker goes down, falls back cleanly to fused RRF order.
    rerankDown = true;
    const fallbackRes = await dispatchRag('POST', '/api/rag/query', {
      workspaceId: WS_ID,
      query: 'second diagram',
      space: 'multimodal',
    });
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body.reranked).toBe(false);
    expect(fallbackRes.body.matches.map((m: { chunkId: string }) => m.chunkId)).toEqual(['img-a', 'img-b']);
  });
});

describe('ArcadeDB online BACKUP DATABASE hook', () => {
  it('lists databases and executes BACKUP DATABASE per database, reporting failures without aborting remaining DBs', async () => {
    const commands: Array<{ url: string; body?: unknown }> = [];
    const mockFetch: typeof fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/v1/databases')) {
        return new Response(
          JSON.stringify({ result: ['octo_ws_aaa__ledger', 'octo_ws_aaa__default', 'octo_ws_bbb__ledger'] }),
          { status: 200 }
        );
      }
      commands.push({ url: target, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (target.includes('octo_ws_aaa__default')) {
        return new Response('disk full', { status: 500 });
      }
      return new Response(
        JSON.stringify({ result: [{ result: 'OK', backupFile: 'backup-20261205.zip' }] }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const config = {
      baseUrl: 'http://octo-graph:2480',
      rootUser: 'root',
      rootPassword: 'secret',
      queryTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    };

    const dry = await backupArcadeDbDatabases(config, { fetchImpl: mockFetch, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.succeeded).toBe(3);
    expect(dry.failed).toBe(0);
    expect(commands).toHaveLength(0);

    const run = await backupArcadeDbDatabases(config, { fetchImpl: mockFetch });
    expect(run.dryRun).toBe(false);
    expect(run.succeeded).toBe(2);
    expect(run.failed).toBe(1);
    expect(commands).toHaveLength(3);
    for (const cmd of commands) {
      expect(cmd.body).toEqual({ language: 'sql', command: 'BACKUP DATABASE' });
    }
    expect(run.databases[0]).toEqual({
      database: 'octo_ws_aaa__ledger',
      ok: true,
      backupFile: 'backup-20261205.zip',
    });
    expect(run.databases[1]!.ok).toBe(false);
    expect(run.databases[2]!.ok).toBe(true);
  });
});

describe('Signed media URL keyId HMAC binding', () => {
  const KEY_A = '55555555-5555-4555-8555-555555555555';
  const KEY_B = '66666666-6666-4666-8666-666666666666';

  it('binds keyId into the HMAC so stripping or tampering with keyId invalidates the token', () => {
    const signed = signMediaUrl('/api/files/content', {
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
      keyId: KEY_A,
    });
    const params = new URL(signed, 'http://octo.test').searchParams;
    expect(params.get('keyId')).toBe(KEY_A);
    expect(verifyMediaToken(params)).toEqual({
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
      keyId: KEY_A,
    });

    // Stripping keyId breaks HMAC verification.
    const stripped = new URLSearchParams(params);
    stripped.delete('keyId');
    expect(verifyMediaToken(stripped)).toBeNull();

    // Swapping keyId to another key breaks HMAC verification.
    const tampered = new URLSearchParams(params);
    tampered.set('keyId', KEY_B);
    expect(verifyMediaToken(tampered)).toBeNull();
  });

  it('keeps tokens without keyId valid for session callers and rejects injected keyId', () => {
    const signed = signMediaUrl('/api/files/content', {
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
    });
    const params = new URL(signed, 'http://octo.test').searchParams;
    expect(params.get('keyId')).toBeNull();
    expect(verifyMediaToken(params)).toEqual({
      kind: 'principal',
      fileId: FILE_ID,
      workspaceId: WS_ID,
      principalId: PRINCIPAL_ID,
    });

    // Injecting a keyId onto a session-signed URL breaks HMAC verification.
    const injected = new URLSearchParams(params);
    injected.set('keyId', KEY_A);
    expect(verifyMediaToken(injected)).toBeNull();
  });
});
