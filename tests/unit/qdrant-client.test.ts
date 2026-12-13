import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildQdrantFilter,
  DEFAULT_QDRANT_COLLECTION,
  loadQdrantConfigFromEnv,
  QdrantClient,
  type QdrantConfig,
  type QdrantPointUpsert,
} from '../../src/rag/qdrant-client';

const dbMock = vi.hoisted(() => ({
  dbEnqueueJob: vi.fn(),
  dbGetDocumentTitleForQdrant: vi.fn(),
  dbHydrateChunksForSearch: vi.fn(),
  dbMatchChunksLexicalOnly: vi.fn(),
  dbReadVersionChunksForQdrant: vi.fn(),
}));

vi.mock('../../src/server/db', () => dbMock);

import {
  buildQdrantPointsFromRows,
  parseVectorText,
  runQdrantSyncJob,
  searchWorkspaceWithQdrant,
} from '../../src/server/qdrant-sync';

const WS_A = '11111111-1111-4111-8111-111111111111';
const DOC_1 = '22222222-2222-4222-8222-222222222222';
const VER_1 = '33333333-3333-4333-8333-333333333333';
const CHUNK_1 = '44444444-4444-4444-8444-444444444444';
const CHUNK_2 = '55555555-5555-4555-8555-555555555555';
const CHUNK_GHOST = '66666666-6666-4666-8666-666666666666';

function makeConfig(overrides: Partial<QdrantConfig> = {}): QdrantConfig {
  return {
    url: 'http://octo-qdrant:6333',
    collection: DEFAULT_QDRANT_COLLECTION,
    textDimensions: 1024,
    multimodalDimensions: 1024,
    multiVectorDimensions: 128,
    timeoutMs: 5000,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('loadQdrantConfigFromEnv', () => {
  it('returns null when OCTO_QDRANT_URL is unset or blank', () => {
    expect(loadQdrantConfigFromEnv({})).toBeNull();
    expect(loadQdrantConfigFromEnv({ OCTO_QDRANT_URL: '   ' })).toBeNull();
  });

  it('parses URL, optional API key, collection, and dimension overrides', () => {
    const cfg = loadQdrantConfigFromEnv({
      OCTO_QDRANT_URL: 'http://octo-qdrant:6333///',
      OCTO_QDRANT_API_KEY: 'secret-token',
      OCTO_QDRANT_COLLECTION: 'custom_chunks',
      OCTO_QDRANT_TEXT_DIM: '768',
      OCTO_QDRANT_MULTIMODAL_DIM: '512',
      OCTO_QDRANT_MUVERA_DIM: '1024',
      OCTO_QDRANT_MULTIVECTOR_DIM: '320',
      OCTO_QDRANT_TIMEOUT_MS: '9000',
    });
    expect(cfg).toEqual({
      url: 'http://octo-qdrant:6333',
      apiKey: 'secret-token',
      collection: 'custom_chunks',
      textDimensions: 768,
      multimodalDimensions: 512,
      muveraDimensions: 1024,
      multiVectorDimensions: 320,
      audioDimensions: 768,
      timeoutMs: 9000,
    });
  });
});

describe('buildQdrantFilter', () => {
  it('throws when workspaceId is empty', () => {
    expect(() => buildQdrantFilter('')).toThrow(/QDRANT_WORKSPACE_REQUIRED/);
    expect(() => buildQdrantFilter('   ')).toThrow(/QDRANT_WORKSPACE_REQUIRED/);
  });

  it('always injects workspace_id and translates core + metadata operators', () => {
    const filter = buildQdrantFilter(WS_A, {
      documentIds: [DOC_1],
      collection: 'research',
      collections: ['research', 'notes'],
      modality: 'pdf_page',
      latestVersionOnly: true,
      metadata: {
        author: 'pujan',
        deletedAt: null,
        tags: { $in: ['finance', 'q4'] },
        status: { $ne: 'archived' },
        year: { $gte: 2025, $lt: 2027 },
        reviewedBy: { $exists: true },
        obsoleteFlag: { $exists: false },
      },
    });

    expect(filter.must).toEqual(
      expect.arrayContaining([
        { key: 'workspace_id', match: { value: WS_A } },
        { key: 'document_id', match: { any: [DOC_1] } },
        { key: 'collection', match: { value: 'research' } },
        { key: 'collection', match: { any: ['research', 'notes'] } },
        { key: 'modality', match: { value: 'pdf_page' } },
        { key: 'is_latest', match: { value: true } },
        { key: 'metadata.author', match: { value: 'pujan' } },
        { is_null: { key: 'metadata.deletedAt' } },
        { key: 'metadata.tags', match: { any: ['finance', 'q4'] } },
        { key: 'metadata.year', range: { gte: 2025, lt: 2027 } },
        { is_empty: { key: 'metadata.obsoleteFlag' } },
      ])
    );
    expect(filter.must_not).toEqual(
      expect.arrayContaining([
        { key: 'metadata.status', match: { value: 'archived' } },
        { is_empty: { key: 'metadata.reviewedBy' } },
      ])
    );
  });
});

describe('QdrantClient', () => {
  it('bootstraps named vectors (text, multimodal, multi_vector max_sim), int8 quantization, and is_tenant index', async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, headers: (init?.headers as Record<string, string>) ?? {}, body });
      if (method === 'GET' && url.endsWith('/collections/octo_chunks_v1')) {
        return jsonResponse({ status: { error: 'Not found' } }, 404);
      }
      return jsonResponse({ result: true, status: 'ok' }, 200);
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeConfig({ apiKey: 'my-key' }), { fetchImpl: fetchMock });
    await client.ensureCollection();
    // Second call should be cached and trigger no new HTTP calls.
    await client.ensureCollection();

    const createCall = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/collections/octo_chunks_v1'));
    expect(createCall).toBeDefined();
    expect(createCall!.headers['api-key']).toBe('my-key');
    const expectedStage1Quant = {
      binary: { encoding: 'two_bits', query_encoding: 'scalar8bits', always_ram: true },
    };
    expect(createCall!.body).toMatchObject({
      on_disk_payload: true,
      vectors: {
        text: { size: 1024, distance: 'Cosine', on_disk: true, quantization_config: expectedStage1Quant },
        multimodal: { size: 1024, distance: 'Cosine', on_disk: true, quantization_config: expectedStage1Quant },
        muvera: { size: 1024, distance: 'Cosine', on_disk: true, quantization_config: expectedStage1Quant },
        audio: { size: 768, distance: 'Cosine', on_disk: true, quantization_config: expectedStage1Quant },
        multi_vector: {
          size: 128,
          distance: 'Cosine',
          on_disk: true,
          hnsw_config: { m: 0 },
          multivector_config: { comparator: 'max_sim' },
        },
      },
    });

    const tenantIndexCall = calls.find(
      (c) =>
        c.method === 'PUT' &&
        c.url.includes('/collections/octo_chunks_v1/index') &&
        (c.body as { field_name?: string })?.field_name === 'workspace_id'
    );
    expect(tenantIndexCall?.body).toEqual({
      field_name: 'workspace_id',
      field_schema: { type: 'keyword', is_tenant: true },
    });
    // 1 GET + 1 PUT collection + 6 PUT payload indexes = 8 calls total
    expect(calls).toHaveLength(8);
  });

  it('batches upserts above 128 points and supports single + multi-vector queries', async () => {
    const requests: Array<{ method: string; url: string; body: any }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url, body });
      if (url.endsWith('/points/query')) {
        return jsonResponse({
          result: {
            points: [
              { id: CHUNK_1, score: 0.92 },
              { id: CHUNK_2, score: 0.81 },
            ],
          },
        });
      }
      return jsonResponse({ result: { points_count: 150 }, status: 'ok' });
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeConfig(), { fetchImpl: fetchMock });
    const points: QdrantPointUpsert[] = Array.from({ length: 150 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
      vector: { text: [0.1, 0.2] },
      payload: {
        workspace_id: WS_A,
        document_id: DOC_1,
        document_version_id: VER_1,
        collection: 'default',
        modality: 'text',
        title: 'Doc',
        version_number: 1,
        is_latest: true,
        metadata: {},
      },
    }));

    const upserted = await client.upsertPoints(points);
    expect(upserted).toBe(150);
    const putPointCalls = requests.filter((r) => r.method === 'PUT' && r.url.includes('/points?wait=true'));
    expect(putPointCalls).toHaveLength(2);
    expect(putPointCalls[0]!.body.points).toHaveLength(128);
    expect(putPointCalls[1]!.body.points).toHaveLength(22);

    const multiHits = await client.queryNamedVector({
      workspaceId: WS_A,
      vectorName: 'multi_vector',
      vector: [
        [0.1, 0.2],
        [0.3, 0.4],
      ],
      limit: 5,
      scoreThreshold: 0.5,
    });
    expect(multiHits).toEqual([
      { chunkId: CHUNK_1, score: 0.92 },
      { chunkId: CHUNK_2, score: 0.81 },
    ]);
    const queryReq = requests.find((r) => r.url.endsWith('/points/query'));
    expect(queryReq?.body).toMatchObject({
      using: 'multi_vector',
      limit: 5,
      score_threshold: 0.5,
      with_payload: false,
      with_vector: false,
      filter: { must: [{ key: 'workspace_id', match: { value: WS_A } }] },
    });

    await client.setPayloadByDocument(WS_A, DOC_1, { title: 'Renamed' });
    await client.deleteByDocumentIds(WS_A, [DOC_1]);
    await client.deleteByVersionId(WS_A, VER_1);
    await client.deleteByWorkspace(WS_A);

    const health = await client.health();
    expect(health).toEqual({
      configured: true,
      healthy: true,
      collection: DEFAULT_QDRANT_COLLECTION,
      pointsCount: 150,
    });
  });

  it('reports unhealthy gracefully when Qdrant is unreachable', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const client = new QdrantClient(makeConfig(), { fetchImpl: fetchMock });
    const status = await client.health();
    expect(status.configured).toBe(true);
    expect(status.healthy).toBe(false);
    expect(status.error).toContain('ECONNREFUSED');
  });
});

describe('qdrant-sync helpers & hybrid search', () => {
  it('parses pgvector literals and merges text + multimodal rows per chunk UUID', () => {
    expect(parseVectorText('[0.25,-0.5,1]')).toEqual([0.25, -0.5, 1]);
    expect(parseVectorText('[]')).toEqual([]);

    const points = buildQdrantPointsFromRows([
      {
        chunkId: CHUNK_1,
        workspaceId: WS_A,
        documentId: DOC_1,
        documentVersionId: VER_1,
        collection: 'specs',
        modality: 'pdf_page',
        title: 'Blueprint',
        versionNumber: 2,
        isLatest: true,
        metadata: { rev: 'B' },
        embeddingSpace: 'text',
        embeddingText: '[0.1,0.2]',
      },
      {
        chunkId: CHUNK_1,
        workspaceId: WS_A,
        documentId: DOC_1,
        documentVersionId: VER_1,
        collection: 'specs',
        modality: 'pdf_page',
        title: 'Blueprint',
        versionNumber: 2,
        isLatest: true,
        metadata: { rev: 'B' },
        embeddingSpace: 'multimodal',
        embeddingText: '[0.9,0.8]',
      },
    ]);

    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      id: CHUNK_1,
      vector: { text: [0.1, 0.2], multimodal: [0.9, 0.8] },
      payload: {
        workspace_id: WS_A,
        document_id: DOC_1,
        collection: 'specs',
        modality: 'pdf_page',
        is_latest: true,
        metadata: { rev: 'B' },
      },
    });
  });

  it('fuses Qdrant dense hits with Postgres lexical hits and drops ghost/deleted chunks missing from RLS hydration', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/points/query')) {
        return jsonResponse({
          result: {
            points: [
              { id: CHUNK_GHOST, score: 0.99 },
              { id: CHUNK_1, score: 0.88 },
            ],
          },
        });
      }
      return jsonResponse({ result: true, status: 'ok' });
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeConfig(), { fetchImpl: fetchMock });

    // Live RLS hydration omits CHUNK_GHOST (e.g. deleted in Postgres before sync caught up).
    dbMock.dbHydrateChunksForSearch.mockResolvedValue(
      new Map([
        [
          CHUNK_1,
          {
            chunkId: CHUNK_1,
            documentId: DOC_1,
            documentVersionId: VER_1,
            title: 'Active Policy',
            collection: 'default',
            metadata: {},
            modality: 'text',
            mediaFileId: null,
            locator: {},
            versionNumber: 1,
            chunkIndex: 0,
            content: 'Live canonical text from Postgres',
          },
        ],
      ])
    );
    dbMock.dbMatchChunksLexicalOnly.mockResolvedValue([
      {
        chunkId: CHUNK_1,
        documentId: DOC_1,
        documentVersionId: VER_1,
        title: 'Active Policy',
        collection: 'default',
        metadata: {},
        modality: 'text',
        mediaFileId: null,
        locator: {},
        versionNumber: 1,
        chunkIndex: 0,
        content: 'Live canonical text from Postgres',
        lexicalScore: 4.2,
      },
      {
        chunkId: CHUNK_2,
        documentId: DOC_1,
        documentVersionId: VER_1,
        title: 'Lexical Only',
        collection: 'default',
        metadata: {},
        modality: 'text',
        mediaFileId: null,
        locator: {},
        versionNumber: 1,
        chunkIndex: 1,
        content: 'Exact keyword hit',
        lexicalScore: 2.1,
      },
    ]);

    const hits = await searchWorkspaceWithQdrant(client, WS_A, 'canonical policy', [0.1, 0.2], 5);
    expect(hits).not.toBeNull();
    expect(hits!.map((h) => h.chunkId)).toEqual([CHUNK_1, CHUNK_2]);
    // CHUNK_GHOST must never appear even though Qdrant scored it 0.99.
    expect(hits!.find((h) => h.chunkId === CHUNK_GHOST)).toBeUndefined();
    // CHUNK_1 appeared in both dense (rank 1 after ghost drop) and lexical (rank 1) => 2/61.
    expect(hits![0]!.score).toBeCloseTo(2 / 61, 6);
    expect(hits![0]!.similarity).toBe(0.88);
    expect(hits![0]!.lexicalScore).toBe(4.2);
  });

  it('returns null (fail-open to Postgres hybrid) when Qdrant fails during search', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('Qdrant restarting');
    }) as unknown as typeof fetch;
    const client = new QdrantClient(makeConfig(), { fetchImpl: fetchMock });
    dbMock.dbMatchChunksLexicalOnly.mockResolvedValue([]);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await searchWorkspaceWithQdrant(client, WS_A, 'test query', [0.1, 0.2], 5);
    warnSpy.mockRestore();

    expect(result).toBeNull();
  });

  it('handles retry jobs cleanly (success, invalid payload non-retryable, network failure retryable)', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ result: true, status: 'ok' })) as unknown as typeof fetch;
    const client = new QdrantClient(makeConfig(), { fetchImpl: fetchMock });

    const invalid = await runQdrantSyncJob(client, {
      jobType: 'qdrant_sync_version',
      workspaceId: WS_A,
      payload: {},
    });
    expect(invalid).toMatchObject({ ok: false, retryable: false });

    dbMock.dbGetDocumentTitleForQdrant.mockResolvedValueOnce('Canonical Latest Name');
    const renameOk = await runQdrantSyncJob(client, {
      jobType: 'qdrant_sync_rename',
      workspaceId: WS_A,
      payload: { documentId: DOC_1, title: 'Stale Old Name' },
    });
    expect(renameOk.ok).toBe(true);

    const deleteOk = await runQdrantSyncJob(client, {
      jobType: 'qdrant_delete_documents',
      workspaceId: WS_A,
      payload: { documentIds: [DOC_1] },
    });
    expect(deleteOk.ok).toBe(true);

    const brokenClient = new QdrantClient(makeConfig(), {
      fetchImpl: vi.fn(async () => {
        throw new Error('temporary network drop');
      }) as unknown as typeof fetch,
    });
    const transient = await runQdrantSyncJob(brokenClient, {
      jobType: 'qdrant_delete_documents',
      workspaceId: WS_A,
      payload: { documentIds: [DOC_1] },
    });
    expect(transient).toMatchObject({ ok: false, retryable: true });
  });
});
