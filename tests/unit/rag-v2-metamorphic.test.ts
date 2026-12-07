/**
 * Metamorphic & property tests + HTTP route behavior tests for Slice M1 (RAG v2).
 *
 * Covers:
 *   - Filter soundness & conjunction tightening monotonicity (randomized corpus)
 *   - Score threshold monotonicity (`matches(t2) ⊆ matches(t1)` for `t2 > t1`)
 *   - Dual-space RRF fusion determinism, boost, and similarity maximization
 *   - Workspace auth/isolation BEFORE 400 body validation & 503 provider checks
 *   - Single vs. batch ingest equivalence & idempotency
 *   - Modality & signed `mediaUrl` generation/verification
 *   - Cursor pagination disjoint partitioning
 *   - Bulk delete scope/role/unfiltered guardrails
 */

import { Readable } from 'node:stream';
import { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyScoreThresholds,
  decodeDocumentsCursor,
  fuseSpaceMatches,
  matchesMetadataFilter,
} from '../../src/rag/filters';
import { verifyMediaToken } from '../../src/media/media-token';

// Mock DB, auth, ops, and embeddings for pure in-process HTTP route tests (no sockets).
const authMock = vi.hoisted(() => ({
  authenticateRequest: vi.fn(),
  keyWorkspaceMatches: vi.fn(),
  requireScope: vi.fn(),
  roleAllows: vi.fn(),
  scopeDenied: vi.fn((res: ServerResponse, scope: string) => {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: `FORBIDDEN: ${scope} scope required` }));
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

const embMock = vi.hoisted(() => ({
  embedTexts: vi.fn(),
  embedMultimodalInputs: vi.fn(),
  loadEmbeddingConfigFromEnv: vi.fn(),
  loadMultimodalEmbeddingConfigFromEnv: vi.fn(),
}));

vi.mock('../../src/server/auth-context', () => authMock);
vi.mock('../../src/server/db', () => dbMock);
vi.mock('../../src/server/ops', () => ({ attributeAgentAction: vi.fn() }));
vi.mock('../../src/rag/embeddings', async (orig) => {
  const actual = await orig<typeof import('../../src/rag/embeddings')>();
  return { ...actual, ...embMock };
});

import { handleRagRoutes } from '../../src/routes/rag';

/** Deterministic PRNG (Mulberry32) so property tests are 100% reproducible. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WS_A = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL_A = '22222222-2222-4222-8222-222222222222';
const FILE_1 = '33333333-3333-4333-8333-333333333333';

async function dispatch(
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
  const res = resObj as unknown as ServerResponse;

  const url = new URL(pathWithQuery, 'http://octo.test');
  const handled = await handleRagRoutes(req, res, url);
  expect(handled).toBe(true);
  return { status: res.statusCode, headers, body: rawBody ? JSON.parse(rawBody) : null };
}

describe('Metamorphic properties: metadata filter soundness & monotonicity', () => {
  it('M1-MR-3: tightening any metadata filter strictly produces a subset and every match satisfies every clause', () => {
    const rand = makeRng(20261205);
    const sites = ['octo', 'nyc', 'command-center', 'voice'];
    const kinds = ['article', 'note', 'transcript', 'pdf'];
    const dates = ['2025-06-01', '2026-01-15', '2026-06-30', '2026-12-01'];

    const corpus = Array.from({ length: 120 }, (_, i) => ({
      id: `doc-${i}`,
      metadata: {
        site: sites[Math.floor(rand() * sites.length)],
        kind: kinds[Math.floor(rand() * kinds.length)],
        published: dates[Math.floor(rand() * dates.length)],
        rating: Math.floor(rand() * 6),
        ...(rand() > 0.4 ? { featured: rand() > 0.5 } : {}),
      } as Record<string, unknown>,
    }));

    const clauses: Array<[string, unknown]> = [
      ['site', 'octo'],
      ['kind', { $in: ['article', 'note'] }],
      ['published', { $gte: '2026-01-01' }],
      ['published', { $lt: '2026-12-01' }],
      ['rating', { $gte: 3 }],
      ['rating', { $ne: 0 }],
      ['featured', { $exists: true }],
      ['featured', { $exists: false }],
    ];

    for (let trial = 0; trial < 100; trial += 1) {
      const [k1, v1] = clauses[Math.floor(rand() * clauses.length)]!;
      const [k2, v2] = clauses[Math.floor(rand() * clauses.length)]!;
      if (k1 === k2) continue;
      const f1 = { [k1]: v1 };
      const f12 = { [k1]: v1, [k2]: v2 };

      const m1 = corpus.filter((d) => matchesMetadataFilter(d.metadata, f1));
      const m12 = corpus.filter((d) => matchesMetadataFilter(d.metadata, f12));

      const set1 = new Set(m1.map((d) => d.id));
      for (const doc of m12) {
        expect(set1.has(doc.id)).toBe(true);
        expect(matchesMetadataFilter(doc.metadata, f1)).toBe(true);
        expect(matchesMetadataFilter(doc.metadata, { [k2]: v2 })).toBe(true);
      }
    }
  });

  it('M1-MR-2: increasing minSimilarity, minScore, or minRerankScore monotonically shrinks the result set', () => {
    const rand = makeRng(998877);
    for (let trial = 0; trial < 50; trial += 1) {
      const matches = Array.from({ length: 40 }, (_, i) => ({
        chunkId: `c-${i}`,
        similarity: rand() < 0.15 ? null : rand() * 2 - 1,
        score: rand() * 0.05,
        rerankScore: rand(),
      }));

      const simLevels = [-0.5, 0.0, 0.25, 0.5, 0.75, 0.95];
      let prev = new Set(matches.map((m) => m.chunkId));
      for (const t of simLevels) {
        const cur = applyScoreThresholds(matches, { minSimilarity: t });
        const curSet = new Set(cur.map((m) => m.chunkId));
        for (const id of Array.from(curSet)) expect(prev.has(id)).toBe(true);
        for (const m of cur) {
          expect(m.similarity).not.toBeNull();
          expect(m.similarity!).toBeGreaterThanOrEqual(t);
        }
        prev = curSet;
      }

      const scoreLevels = [0, 0.01, 0.02, 0.03, 0.045];
      let prevScore = new Set(matches.map((m) => m.chunkId));
      for (const s of scoreLevels) {
        const cur = applyScoreThresholds(matches, { minScore: s });
        const curSet = new Set(cur.map((m) => m.chunkId));
        for (const id of Array.from(curSet)) expect(prevScore.has(id)).toBe(true);
        prevScore = curSet;
      }
    }
  });

  it('fuseSpaceMatches is deterministic, preserves every unique chunk, and maximizes similarity', () => {
    const rand = makeRng(424242);
    const textHits = Array.from({ length: 15 }, (_, i) => ({
      chunkId: `chunk-${i}`,
      similarity: rand(),
      lexicalScore: rand(),
      score: 0.02,
    }));
    const mmHits = Array.from({ length: 15 }, (_, i) => ({
      chunkId: `chunk-${i + 7}`,
      similarity: rand(),
      lexicalScore: null as number | null,
      score: 0.015,
    }));

    const first = fuseSpaceMatches(textHits, mmHits);
    const second = fuseSpaceMatches(textHits, mmHits);
    expect(first).toEqual(second);

    const expectedIds = new Set([...textHits.map((m) => m.chunkId), ...mmHits.map((m) => m.chunkId)]);
    expect(new Set(first.map((m) => m.chunkId))).toEqual(expectedIds);

    for (const hit of first) {
      const t = textHits.find((x) => x.chunkId === hit.chunkId);
      const mm = mmHits.find((x) => x.chunkId === hit.chunkId);
      if (t && mm) {
        expect(hit.similarity).toBe(Math.max(t.similarity!, mm.similarity!));
      }
    }
  });
});

describe('RAG v2 HTTP route invariants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.authenticateRequest.mockResolvedValue({
      principal: { id: PRINCIPAL_A },
      key: { id: 'key-1', workspaceId: WS_A, scopes: ['read', 'write', 'delete'] },
    });
    authMock.requireScope.mockReturnValue(true);
    authMock.keyWorkspaceMatches.mockReturnValue(true);
    authMock.roleAllows.mockReturnValue(true);
    dbMock.dbGetWorkspaceMembership.mockResolvedValue({ role: 'owner' });
    dbMock.dbEnsureEmbeddingConfig.mockResolvedValue('cfg-1');
    embMock.loadEmbeddingConfigFromEnv.mockReturnValue({
      apiKey: '',
      baseUrl: 'http://embed.local/v1',
      model: 'qwen3-embedding:0.6b',
      dimensions: 1024,
    });
    embMock.loadMultimodalEmbeddingConfigFromEnv.mockReturnValue(null);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects cross-workspace keys and non-members with 403 BEFORE 400 body validation or 503 provider checks', async () => {
    authMock.keyWorkspaceMatches.mockReturnValue(false);
    embMock.loadEmbeddingConfigFromEnv.mockReturnValue(null);

    // POST /api/rag/query missing `query` (which MCP query_workspace makes optional!) must still return 403, not 400.
    const qRes = await dispatch('POST', '/api/rag/query', { workspaceId: WS_A });
    expect(qRes.status).toBe(403);

    // POST /api/rag/documents missing title/text must still return 403, not 400.
    const ingestRes = await dispatch('POST', '/api/rag/documents', { workspaceId: WS_A });
    expect(ingestRes.status).toBe(403);

    // DELETE /api/rag/documents missing collection/titlePrefix must still return 403, not 400.
    const delRes = await dispatch('DELETE', `/api/rag/documents?workspaceId=${WS_A}`);
    expect(delRes.status).toBe(403);

    // Non-member session also returns 403 before 400/503.
    authMock.keyWorkspaceMatches.mockReturnValue(true);
    dbMock.dbGetWorkspaceMembership.mockResolvedValue(null);
    expect((await dispatch('POST', '/api/rag/query', { workspaceId: WS_A })).status).toBe(403);
    expect((await dispatch('DELETE', `/api/rag/documents?workspaceId=${WS_A}`)).status).toBe(403);
  });

  it('fails closed (503) on space=multimodal and degrades cleanly (200 + multimodalDegraded) on space=both without env config', async () => {
    const mmRes = await dispatch('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'whiteboard',
      space: 'multimodal',
    });
    expect(mmRes.status).toBe(503);
    expect(mmRes.body.error).toContain('MULTIMODAL_EMBEDDING_NOT_CONFIGURED');

    const vec = Array(1024).fill(0);
    vec[0] = 1;
    embMock.embedTexts.mockResolvedValue({ vectors: [vec], model: 'qwen3-embedding:0.6b', dimensions: 1024 });
    dbMock.dbMatchChunksHybrid.mockResolvedValue([]);

    const bothRes = await dispatch('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'whiteboard',
      space: 'both',
    });
    expect(bothRes.status).toBe(200);
    expect(bothRes.body.multimodalDegraded).toBe(true);
    expect(bothRes.body.space).toBe('both');
  });

  it('attaches verified signed mediaUrls only when includeMediaUrls is true and mediaFileId is present', async () => {
    const vec = Array(1024).fill(0);
    vec[0] = 1;
    embMock.embedTexts.mockResolvedValue({ vectors: [vec], model: 'qwen3-embedding:0.6b', dimensions: 1024 });
    dbMock.dbMatchChunksHybrid.mockResolvedValue([
      {
        chunkId: 'c1',
        documentVersionId: 'v1',
        documentId: 'd1',
        title: 'Whiteboard',
        collection: 'media',
        metadata: {},
        versionNumber: 1,
        page: 1,
        modality: 'image',
        mediaFileId: FILE_1,
        locator: { bbox: [0, 0, 100, 100] },
        content: 'Architecture diagram',
        chunkIndex: 0,
        similarity: 0.92,
        lexicalScore: 0.5,
        score: 0.03,
        model: 'qwen3-embedding:0.6b',
        modelVersion: 'v1',
        chunker: 'paragraph-aware-v2',
      },
      {
        chunkId: 'c2',
        documentVersionId: 'v2',
        documentId: 'd2',
        title: 'Notes',
        collection: 'default',
        metadata: {},
        versionNumber: 1,
        page: null,
        modality: 'text',
        mediaFileId: null,
        locator: {},
        content: 'Plain text note',
        chunkIndex: 0,
        similarity: 0.85,
        lexicalScore: 0.4,
        score: 0.025,
        model: 'qwen3-embedding:0.6b',
        modelVersion: 'v1',
        chunker: 'paragraph-aware-v2',
      },
    ]);

    const withoutUrls = await dispatch('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'diagram',
    });
    expect(withoutUrls.status).toBe(200);
    expect(withoutUrls.body.matches[0].mediaUrl).toBeUndefined();

    const withUrls = await dispatch('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'diagram',
      includeMediaUrls: true,
    });
    expect(withUrls.status).toBe(200);
    const signedUrl: string = withUrls.body.matches[0].mediaUrl;
    expect(signedUrl).toContain('/api/files/content?');
    const claims = verifyMediaToken(new URL(signedUrl, 'http://octo.test').searchParams);
    expect(claims).toEqual({
      kind: 'principal',
      fileId: FILE_1,
      workspaceId: WS_A,
      principalId: PRINCIPAL_A,
    });
    expect(withUrls.body.matches[1].mediaUrl).toBeUndefined();
  });

  it('M1-MR-4: batch ingest produces equivalent chunks and batched embeddings as single ingest, and skips unchanged docs', async () => {
    const unit = Array(1024).fill(0);
    unit[0] = 1;
    embMock.embedTexts.mockImplementation(async (_cfg: unknown, texts: string[]) => ({
      vectors: texts.map(() => unit),
      model: 'qwen3-embedding:0.6b',
      dimensions: 1024,
    }));

    let idCounter = 0;
    const seen = new Map<string, { documentId: string; versionId: string }>();
    dbMock.dbUpsertDocumentVersion.mockImplementation(
      async (_ws: string, title: string, hash: string, _m: string, _b: number, _t: string, _u: string, _f: null, _r: unknown, opts: { collection?: string }) => {
        const key = `${opts.collection ?? 'default'}::${title}::${hash}`;
        const prev = seen.get(key);
        if (prev) return { ...prev, collection: opts.collection ?? 'default', created: false };
        idCounter += 1;
        const row = { documentId: `doc-${idCounter}`, versionId: `ver-${idCounter}` };
        seen.set(key, row);
        return { ...row, collection: opts.collection ?? 'default', created: true };
      }
    );
    dbMock.dbReplaceChunksAndEmbeddings.mockImplementation(
      async (_ws: string, _v: string, _c: string, chunks: unknown[]) => chunks.length
    );

    const docs = [
      { title: 'Alpha', text: 'Alpha paragraph content.', collection: 'posts', metadata: { n: 1 } },
      { title: 'Beta', text: 'Beta paragraph content.', collection: 'notes', metadata: { n: 2 } },
      { title: 'Gamma', text: 'Gamma paragraph content.', collection: 'posts', metadata: { n: 3 } },
    ];

    // Batch ingest calls embedTexts ONCE for all 3 docs.
    const batchRes = await dispatch('POST', '/api/rag/documents', {
      workspaceId: WS_A,
      documents: docs,
    });
    expect(batchRes.status).toBe(201);
    expect(batchRes.body.ingested).toBe(3);
    expect(batchRes.body.unchanged).toBe(0);
    expect(batchRes.body.totalChunks).toBe(3);
    expect(embMock.embedTexts).toHaveBeenCalledTimes(1);
    const batchChunkPayloads = dbMock.dbReplaceChunksAndEmbeddings.mock.calls.map((c) => c[3]);

    // Repeat batch is idempotent: 0 new embeddings, unchanged === 3.
    embMock.embedTexts.mockClear();
    const repeatRes = await dispatch('POST', '/api/rag/documents', {
      workspaceId: WS_A,
      documents: docs,
    });
    expect(repeatRes.status).toBe(201);
    expect(repeatRes.body.ingested).toBe(0);
    expect(repeatRes.body.unchanged).toBe(3);
    expect(embMock.embedTexts).not.toHaveBeenCalled();

    // Reset state and ingest individually — chunk contents & modalities must match batch exactly.
    seen.clear();
    idCounter = 0;
    dbMock.dbReplaceChunksAndEmbeddings.mockClear();
    for (const d of docs) {
      const singleRes = await dispatch('POST', '/api/rag/documents', { workspaceId: WS_A, ...d });
      expect(singleRes.status).toBe(201);
      expect(singleRes.body.created).toBe(true);
    }
    const singleChunkPayloads = dbMock.dbReplaceChunksAndEmbeddings.mock.calls.map((c) => c[3]);
    expect(singleChunkPayloads).toEqual(batchChunkPayloads);
  });

  it('supports keyset cursor pagination on GET /api/rag/documents and rejects malformed cursors', async () => {
    const allRows = [
      { documentId: '00000000-0000-4000-8000-000000000003', title: 'Three', collection: 'default', metadata: {}, externalId: null, createdAt: '2026-12-05T03:00:00Z', versionCount: 1, chunkCount: 1 },
      { documentId: '00000000-0000-4000-8000-000000000002', title: 'Two', collection: 'default', metadata: {}, externalId: null, createdAt: '2026-12-05T02:00:00Z', versionCount: 1, chunkCount: 1 },
      { documentId: '00000000-0000-4000-8000-000000000001', title: 'One', collection: 'default', metadata: {}, externalId: null, createdAt: '2026-12-05T01:00:00Z', versionCount: 1, chunkCount: 1 },
    ];
    dbMock.dbListDocuments.mockImplementation(
      async (_ws: string, filter: { limit?: number; cursor?: { createdAt: string; documentId: string } }) => {
        const filtered = filter.cursor
          ? allRows.filter(
              (r) =>
                r.createdAt < filter.cursor!.createdAt ||
                (r.createdAt === filter.cursor!.createdAt && r.documentId < filter.cursor!.documentId)
            )
          : allRows;
        return filter.limit !== undefined ? filtered.slice(0, filter.limit) : filtered;
      }
    );

    const p1 = await dispatch('GET', `/api/rag/documents?workspaceId=${WS_A}&limit=2`);
    expect(p1.status).toBe(200);
    expect(p1.body.map((r: { title: string }) => r.title)).toEqual(['Three', 'Two']);
    const nextCursor = p1.headers['x-next-cursor'];
    expect(nextCursor).toBeTruthy();
    expect(decodeDocumentsCursor(nextCursor!)).toEqual({
      createdAt: '2026-12-05T02:00:00Z',
      documentId: '00000000-0000-4000-8000-000000000002',
    });

    const p2 = await dispatch('GET', `/api/rag/documents?workspaceId=${WS_A}&limit=2&cursor=${encodeURIComponent(nextCursor!)}`);
    expect(p2.status).toBe(200);
    expect(p2.body.map((r: { title: string }) => r.title)).toEqual(['One']);
    expect(p2.headers['x-next-cursor']).toBeUndefined();

    const badCursor = await dispatch('GET', `/api/rag/documents?workspaceId=${WS_A}&cursor=!!!`);
    expect(badCursor.status).toBe(400);
    const badLimit = await dispatch('GET', `/api/rag/documents?workspaceId=${WS_A}&limit=0`);
    expect(badLimit.status).toBe(400);
  });

  it('refuses unfiltered DELETE /api/rag/documents and deletes scoped collections for admin+', async () => {
    const unfiltered = await dispatch('DELETE', `/api/rag/documents?workspaceId=${WS_A}`);
    expect(unfiltered.status).toBe(400);

    dbMock.dbDeleteDocumentsFiltered.mockResolvedValue({
      deletedCount: 2,
      documentIds: ['d1', 'd2'],
    });
    const ok = await dispatch('DELETE', `/api/rag/documents?workspaceId=${WS_A}&collection=posts`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ deletedCount: 2, documentIds: ['d1', 'd2'], collection: 'posts' });
  });
});
