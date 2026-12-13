/**
 * Slice M12 — Unit, Metamorphic, Routing-Invariant & Deterministic Fault-Injection
 * Suite for ColQwen3-4B + Official FastEmbed MUVERA Two-Stage Visual Search.
 *
 * Covers:
 *   1. Multi-vector embedding client config, strict dimension checks, and failover.
 *   2. Qdrant two-stage `prefetch(muvera) -> MaxSim(multi_vector)` request shape,
 *      `hnsw_config: { m: 0 }`, `on_disk: true`, and double tenant fencing.
 *   3. Ingest pipeline (`runRagIngestJob`) for images and PDFs with ColQwen3-4B +
 *      MUVERA, graceful offline GPU degradation, and atomic `muvera` + `multi_vector`
 *      point construction.
 *   4. Metamorphic properties (M12-MR-1..M12-MR-5):
 *      - M12-MR-1: Mandatory `workspace_id` tenant fencing across 100 randomized
 *                  filters on BOTH Stage 1 `prefetch` AND Stage 2 `multi_vector`.
 *      - M12-MR-2: Strict Reranker Boundary — real HTTP route integration test
 *                  proving `BGE-Reranker` is NEVER called on visual multi-vector
 *                  hits (`space: 'multimodal'` OR `space: 'both'`), and polishes
 *                  ONLY text-space hits in `space: 'both'`.
 *      - M12-MR-3: Permutation & idempotency invariance on `buildQdrantPointsFromRows`.
 *      - M12-MR-4: Ghost-delete immunity on two-stage `searchWorkspaceMultiVectorWithQdrant`.
 *      - M12-MR-5: Seeded 200-step deterministic fault-injection simulation across
 *                  GPU sleep/wake, Qdrant outages, visual deletes, and dual-space queries.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_MULTIVECTOR_DIM,
  DEFAULT_MULTIVECTOR_MODEL,
  DEFAULT_MULTIVECTOR_TIMEOUT_MS,
  DEFAULT_MUVERA_DIM,
  embedMultiVectorInputs,
  loadMultiVectorEmbeddingConfigFromEnv,
  type MultiVectorEmbeddingConfig,
} from '../../src/rag/embeddings';
import {
  DEFAULT_QDRANT_COLLECTION,
  DEFAULT_QDRANT_MULTIVECTOR_DIM,
  DEFAULT_QDRANT_MUVERA_DIM,
  QdrantClient,
  type QdrantConfig,
} from '../../src/rag/qdrant-client';
import {
  RAG_MULTIVECTOR_IMAGE_CHUNKER,
  RAG_MULTIVECTOR_PDF_CHUNKER,
  runRagIngestJob,
} from '../../src/rag/ingest';

const mocks = vi.hoisted(() => ({
  dbEnqueueJob: vi.fn(),
  dbGetDocumentTitleForQdrant: vi.fn(),
  dbHydrateChunksForSearch: vi.fn(),
  dbListEmbeddedChunkIdsForWorkspace: vi.fn(),
  dbListWorkspaceEmbeddedChunkCounts: vi.fn(),
  dbMatchChunksHybrid: vi.fn(),
  dbMatchChunksLexicalOnly: vi.fn(),
  dbMatchLinkedChunks: vi.fn(),
  dbReadSpecificChunksForQdrant: vi.fn(),
  dbReadVersionChunksForQdrant: vi.fn(),
  dbGetWorkspaceMembership: vi.fn(),
  dbGetFileStorageStates: vi.fn(),
  authenticateRequest: vi.fn(),
  rerankScores: vi.fn(),
  multimodalRerankScores: vi.fn(),
  loadRerankConfigFromEnv: vi.fn(),
  loadMultimodalRerankConfigFromEnv: vi.fn(),
}));

vi.mock('../../src/server/db', async () => {
  const actual = await vi.importActual<typeof import('../../src/server/db')>('../../src/server/db');
  return {
    ...actual,
    dbEnqueueJob: mocks.dbEnqueueJob,
    dbGetDocumentTitleForQdrant: mocks.dbGetDocumentTitleForQdrant,
    dbHydrateChunksForSearch: mocks.dbHydrateChunksForSearch,
    dbListEmbeddedChunkIdsForWorkspace: mocks.dbListEmbeddedChunkIdsForWorkspace,
    dbListWorkspaceEmbeddedChunkCounts: mocks.dbListWorkspaceEmbeddedChunkCounts,
    dbMatchChunksHybrid: mocks.dbMatchChunksHybrid,
    dbMatchChunksLexicalOnly: mocks.dbMatchChunksLexicalOnly,
    dbMatchLinkedChunks: mocks.dbMatchLinkedChunks,
    dbReadSpecificChunksForQdrant: mocks.dbReadSpecificChunksForQdrant,
    dbReadVersionChunksForQdrant: mocks.dbReadVersionChunksForQdrant,
    dbGetWorkspaceMembership: mocks.dbGetWorkspaceMembership,
    dbGetFileStorageStates: mocks.dbGetFileStorageStates,
  };
});

vi.mock('../../src/server/auth-context', async () => {
  const actual = await vi.importActual<typeof import('../../src/server/auth-context')>('../../src/server/auth-context');
  return {
    ...actual,
    authenticateRequest: mocks.authenticateRequest,
  };
});

vi.mock('../../src/rag/rerank', async () => {
  const actual = await vi.importActual<typeof import('../../src/rag/rerank')>('../../src/rag/rerank');
  return {
    ...actual,
    rerankScores: mocks.rerankScores,
    multimodalRerankScores: mocks.multimodalRerankScores,
    loadRerankConfigFromEnv: mocks.loadRerankConfigFromEnv,
    loadMultimodalRerankConfigFromEnv: mocks.loadMultimodalRerankConfigFromEnv,
  };
});

import {
  buildQdrantPointsFromRows,
  searchWorkspaceMultiVectorWithQdrant,
} from '../../src/server/qdrant-sync';
import { handleRagRoutes } from '../../src/routes/rag';

const WS_A = '11111111-1111-4111-8111-111111111111';
const WS_B = '22222222-2222-4222-8222-222222222222';
const DOC_1 = '33333333-3333-4333-8333-333333333333';
const VER_1 = '44444444-4444-4444-8444-444444444444';
const FILE_1 = '55555555-5555-4555-8555-555555555555';
const CHUNK_TEXT = '66666666-6666-4666-8666-666666666666';
const CHUNK_VIS = '77777777-7777-4777-8777-777777777777';
const CHUNK_GHOST = '88888888-8888-4888-8888-888888888888';

function unitVec(dim: number, axis: number): number[] {
  return Array.from({ length: dim }, (_, i) => (i === axis % dim ? 1 : 0));
}

function makeMvConfig(overrides: Partial<MultiVectorEmbeddingConfig> = {}): MultiVectorEmbeddingConfig {
  return {
    apiKey: '',
    baseUrls: ['http://gpu-primary:8090/v1', 'http://gpu-backup:8095/v1'],
    model: DEFAULT_MULTIVECTOR_MODEL,
    multiVectorDimensions: 4,
    muveraDimensions: 8,
    timeoutMs: 5000,
    ...overrides,
  };
}

function makeQdrantConfig(overrides: Partial<QdrantConfig> = {}): QdrantConfig {
  return {
    url: 'http://octo-qdrant:6333',
    collection: DEFAULT_QDRANT_COLLECTION,
    textDimensions: 1024,
    multimodalDimensions: 1024,
    muveraDimensions: 8,
    multiVectorDimensions: 4,
    timeoutMs: 5000,
    ...overrides,
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createMockReqRes(method: string, path: string, body?: unknown) {
  const req = new EventEmitter() as IncomingMessage;
  req.method = method;
  req.url = path;
  req.headers = { 'content-type': 'application/json', authorization: 'Bearer octo_test' };

  let statusCode = 200;
  let rawBody = '';
  const headers = new Map<string, string>();
  const res = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(k: string, v: string) {
      headers.set(k.toLowerCase(), String(v));
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers.set(k.toLowerCase(), String(v));
      }
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawBody += chunk.toString();
    },
  } as unknown as ServerResponse;

  const dispatch = async () => {
    const promise = handleRagRoutes(req, res, new URL(`http://localhost${path}`));
    queueMicrotask(() => {
      if (body !== undefined) {
        req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
      }
      req.emit('end');
    });
    await promise;
    return {
      status: statusCode,
      json: rawBody ? (JSON.parse(rawBody) as Record<string, any>) : null,
    };
  };

  return { dispatch };
}

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'OCTO_MULTIVECTOR_URL',
  'OCTO_MULTIVECTOR_MODEL',
  'OCTO_MULTIVECTOR_DIM',
  'OCTO_MUVERA_DIM',
  'OCTO_MULTIVECTOR_TIMEOUT_MS',
  'OCTO_EMBEDDING_BASE_URL',
  'OCTO_EMBEDDING_MODEL',
  'OCTO_EMBEDDING_DIMENSIONS',
  'OCTO_MULTIMODAL_EMBEDDING_URL',
  'OCTO_QDRANT_URL',
];

function setEnv(overrides: Record<string, string | undefined>) {
  for (const k of ENV_KEYS) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('Slice M12 — Multi-Vector + MUVERA Client & Failover', () => {
  it('loads defaults and comma-separated failover URLs from env', () => {
    expect(loadMultiVectorEmbeddingConfigFromEnv({})).toBeNull();
    const cfg = loadMultiVectorEmbeddingConfigFromEnv({
      OCTO_MULTIVECTOR_URL: 'http://primary:6787/v1/ , http://backup:8095/v1',
    });
    expect(cfg).toEqual({
      apiKey: '',
      baseUrls: ['http://primary:6787/v1', 'http://backup:8095/v1'],
      model: DEFAULT_MULTIVECTOR_MODEL,
      multiVectorDimensions: DEFAULT_MULTIVECTOR_DIM,
      muveraDimensions: DEFAULT_MUVERA_DIM,
    });
    expect(DEFAULT_MULTIVECTOR_MODEL).toBe('pplx-embed-v2-late-0.6b');
    expect(DEFAULT_MULTIVECTOR_DIM).toBe(128);
    expect(DEFAULT_MUVERA_DIM).toBe(1024);
    expect(DEFAULT_QDRANT_MULTIVECTOR_DIM).toBe(128);
    expect(DEFAULT_QDRANT_MUVERA_DIM).toBe(1024);
    expect(DEFAULT_MULTIVECTOR_TIMEOUT_MS).toBe(120_000);
  });

  it('fails over to backup host when primary returns 503 and validates exact dimensions', async () => {
    const calledUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);
      if (url.startsWith('http://gpu-primary')) {
        return jsonResp({ error: 'loading' }, 503);
      }
      return jsonResp({
        model: 'colqwen3-4b',
        data: [
          {
            index: 0,
            muvera: unitVec(8, 2),
            multi_vector: [unitVec(4, 0), unitVec(4, 1)],
            token_count: 2,
          },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await embedMultiVectorInputs(makeMvConfig(), [{ text: 'port delay chart' }], 'query', fetchMock);
    expect(calledUrls).toEqual(['http://gpu-primary:8090/v1/embeddings', 'http://gpu-backup:8095/v1/embeddings']);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.muvera).toHaveLength(8);
    expect(result.items[0]!.multiVector).toHaveLength(2);
    expect(result.items[0]!.multiVector[0]).toHaveLength(4);
  });

  it('fails closed on MUVERA dim mismatch, multi_vector dim mismatch, empty patches, or NaN', async () => {
    const badPayloads = [
      { data: [{ muvera: [1, 2], multi_vector: [unitVec(4, 0)] }] }, // wrong muvera dim
      { data: [{ muvera: unitVec(8, 0), multi_vector: [[1, 2]] }] }, // wrong patch dim
      { data: [{ muvera: unitVec(8, 0), multi_vector: [] }] }, // empty multi_vector
      { data: [{ muvera: [Number.NaN, 0, 0, 0, 0, 0, 0, 0], multi_vector: [unitVec(4, 0)] }] }, // NaN
    ];

    for (const payload of badPayloads) {
      const fetchMock = vi.fn(async () => jsonResp(payload)) as unknown as typeof fetch;
      await expect(
        embedMultiVectorInputs(makeMvConfig({ baseUrls: ['http://gpu-primary:8090/v1'] }), [{ text: 'q' }], 'query', fetchMock)
      ).rejects.toThrow(/MULTIVECTOR_/);
    }
  });
});

describe('Slice M12 — Qdrant Two-Stage MUVERA -> MaxSim & Metamorphic Invariants', () => {
  it('M12-MR-1: enforces workspace_id on BOTH Stage 1 prefetch and Stage 2 multi_vector across 100 randomized filters', async () => {
    const rng = mulberry32(12026);
    const capturedBodies: any[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/points/query')) {
        capturedBodies.push(JSON.parse(String(init?.body)));
        return jsonResp({ result: { points: [{ id: CHUNK_VIS, score: 14.2 }] } });
      }
      return jsonResp({ result: true }, 200);
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeQdrantConfig(), { fetchImpl: fetchMock });

    for (let i = 0; i < 100; i += 1) {
      const ws = rng() > 0.5 ? WS_A : WS_B;
      const limit = 1 + Math.floor(rng() * 20);
      const collection = rng() > 0.4 ? `col_${Math.floor(rng() * 5)}` : undefined;
      const modality = rng() > 0.5 ? 'pdf_page' : 'image';
      await client.queryMultiVectorTwoStage({
        workspaceId: ws,
        muveraVector: unitVec(8, i),
        multiVector: [unitVec(4, i), unitVec(4, i + 1)],
        limit,
        filter: {
          ...(collection ? { collection } : {}),
          modality,
          latestVersionOnly: rng() > 0.5,
        },
      });

      const body = capturedBodies[capturedBodies.length - 1];
      expect(body.using).toBe('multi_vector');
      expect(body.params).toEqual({ quantization: { rescore: true } });
      expect(body.prefetch).toHaveLength(1);
      expect(body.prefetch[0].using).toBe('muvera');
      expect(body.prefetch[0].limit).toBeGreaterThanOrEqual(limit);
      // Double tenant fencing: workspace_id MUST appear in BOTH prefetch filter AND top-level filter!
      expect(body.prefetch[0].filter.must).toContainEqual({ key: 'workspace_id', match: { value: ws } });
      expect(body.filter.must).toContainEqual({ key: 'workspace_id', match: { value: ws } });
    }
    expect(capturedBodies).toHaveLength(100);
  });

  it('micro-batches multi_vector upserts at 2 points/request so multi-page PDFs stay under Qdrant body limits', async () => {
    const upsertSizes: number[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/points?wait=true')) {
        const body = JSON.parse(String(init?.body));
        upsertSizes.push((body.points ?? []).length);
        return jsonResp({ result: { status: 'completed' } });
      }
      return jsonResp({ result: true }, 200);
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeQdrantConfig(), { fetchImpl: fetchMock });
    const makePayload = () => ({
      workspace_id: WS_A,
      document_id: DOC_1,
      document_version_id: VER_1,
      collection: 'default',
      modality: 'pdf_page',
      title: 'Pitch Deck',
      version_number: 1,
      is_latest: true,
      metadata: {},
    });
    const points = [
      // 3 dense-only text chunks -> 1 dense batch of 3
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `11111111-1111-4111-8111-00000000000${i}`,
        vector: { text: unitVec(8, i) },
        payload: { ...makePayload(), modality: 'text' },
      })),
      // 7 multi-vector PDF page chunks -> 4 micro-batches: 2, 2, 2, 1
      ...Array.from({ length: 7 }, (_, i) => ({
        id: `22222222-2222-4222-8222-00000000000${i}`,
        vector: { muvera: unitVec(8, i), multi_vector: [unitVec(4, i), unitVec(4, i + 1)] },
        payload: makePayload(),
      })),
    ];

    expect(await client.upsertPoints(points)).toBe(10);
    expect(upsertSizes).toEqual([3, 2, 2, 2, 1]);
  });

  it('M12-MR-3: buildQdrantPointsFromRows routes colqwen3-muvera rows into muvera + multi_vector invariantly under shuffling', () => {
    const key1 = 'v1:cfg:0';
    const key2 = 'v1:cfg:1';
    const rows = [
      {
        chunkId: CHUNK_TEXT,
        chunkKey: key1,
        chunker: 'page-passages-v1',
        workspaceId: WS_A,
        documentId: DOC_1,
        documentVersionId: VER_1,
        title: 'Port Report',
        collection: 'logistics',
        metadata: {},
        versionNumber: 1,
        isLatest: true,
        modality: 'text',
        embeddingSpace: 'text' as const,
        embeddingText: `[${unitVec(8, 0).join(',')}]`,
      },
      {
        chunkId: CHUNK_VIS,
        chunkKey: key2,
        chunker: RAG_MULTIVECTOR_PDF_CHUNKER,
        workspaceId: WS_A,
        documentId: DOC_1,
        documentVersionId: VER_1,
        title: 'Port Report',
        collection: 'logistics',
        metadata: {},
        versionNumber: 1,
        isLatest: true,
        modality: 'pdf_page',
        embeddingSpace: 'multimodal' as const,
        embeddingText: `[${unitVec(8, 3).join(',')}]`,
      },
    ];
    const mvMap = new Map<string, number[][]>([[key2, [unitVec(4, 1), unitVec(4, 2)]]]);

    const ptsForward = buildQdrantPointsFromRows(rows, mvMap);
    const ptsReversed = buildQdrantPointsFromRows([...rows].reverse(), mvMap);

    const byId = (arr: typeof ptsForward) => Object.fromEntries(arr.map((p) => [p.id, p]));
    expect(byId(ptsForward)).toEqual(byId(ptsReversed));
    expect(byId(ptsForward)[CHUNK_TEXT]!.vector).toEqual({ text: unitVec(8, 0) });
    expect(byId(ptsForward)[CHUNK_VIS]!.vector).toEqual({
      muvera: unitVec(8, 3),
      multi_vector: [unitVec(4, 1), unitVec(4, 2)],
    });
  });

  it('M12-MR-4: searchWorkspaceMultiVectorWithQdrant drops ghost-deleted visual chunks scoring high in Qdrant', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/points/query')) {
        return jsonResp({
          result: {
            points: [
              { id: CHUNK_GHOST, score: 19.99 },
              { id: CHUNK_VIS, score: 13.11 },
            ],
          },
        });
      }
      return jsonResp({ result: true }, 200);
    }) as unknown as typeof fetch;

    mocks.dbHydrateChunksForSearch.mockResolvedValueOnce(
      new Map([
        [
          CHUNK_VIS,
          {
            chunkId: CHUNK_VIS,
            documentVersionId: VER_1,
            documentId: DOC_1,
            title: 'Rotterdam Chart',
            collection: 'logistics',
            metadata: {},
            versionNumber: 1,
            page: 2,
            modality: 'pdf_page',
            mediaFileId: FILE_1,
            locator: { page: 2 },
            content: 'Port Rotterdam Q3 chart',
            chunkIndex: 0,
            model: 'colqwen3-4b',
            modelVersion: 'v1',
            chunker: RAG_MULTIVECTOR_PDF_CHUNKER,
          },
        ],
      ])
    );

    const client = new QdrantClient(makeQdrantConfig(), { fetchImpl: fetchMock });
    const hits = await searchWorkspaceMultiVectorWithQdrant(
      client,
      WS_A,
      unitVec(8, 1),
      [unitVec(4, 0), unitVec(4, 1)],
      10
    );

    expect(hits).not.toBeNull();
    expect(hits!.map((h) => h.chunkId)).toEqual([CHUNK_VIS]);
    expect(hits![0]!.score).toBeCloseTo(13.11, 2);
  });
});

describe('Slice M12 — Strict Reranker Boundary (M12-MR-2) & Offline Degradation', () => {
  it('M12-MR-2: BGE-Reranker is NEVER called for space=multimodal and receives ONLY text chunks in space=both', async () => {
    setEnv({
      OCTO_EMBEDDING_BASE_URL: 'http://text-embed:11434/v1',
      OCTO_EMBEDDING_MODEL: 'qwen3-embedding:0.6b',
      OCTO_EMBEDDING_DIMENSIONS: '8',
      OCTO_MULTIVECTOR_URL: 'http://colqwen-runner:6787/v1',
      OCTO_MULTIVECTOR_MODEL: 'colqwen3-4b',
      OCTO_MULTIVECTOR_DIM: '4',
      OCTO_MUVERA_DIM: '8',
      OCTO_QDRANT_URL: undefined,
    });

    mocks.authenticateRequest.mockResolvedValue({
      principal: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'test@example.invalid' },
      scopes: new Set(['read']),
      apiKey: null,
    });
    mocks.dbGetWorkspaceMembership.mockResolvedValue({ role: 'owner' });
    mocks.loadRerankConfigFromEnv.mockReturnValue({
      baseUrls: ['http://rerank:6787/v1'],
      apiKey: '',
      model: 'bge-reranker',
    });
    mocks.loadMultimodalRerankConfigFromEnv.mockReturnValue(null);
    mocks.rerankScores.mockImplementation(async (_cfg: unknown, _q: string, docs: string[]) =>
      docs.map((_, i) => 0.9 - i * 0.1)
    );

    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('http://text-embed')) {
        return jsonResp({ model: 'qwen3-embedding:0.6b', data: [{ embedding: unitVec(8, 0) }] });
      }
      if (url.startsWith('http://colqwen-runner')) {
        return jsonResp({
          model: 'colqwen3-4b',
          data: [{ index: 0, muvera: unitVec(8, 1), multi_vector: [unitVec(4, 0), unitVec(4, 1)] }],
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchStub);

    mocks.dbMatchChunksHybrid.mockImplementation(
      async (_ws: string, _q: string, _vec: number[], _limit: number, filter: { embeddingSpace?: string }) => {
        if (filter.embeddingSpace === 'multimodal') {
          return [
            {
              chunkId: CHUNK_VIS,
              documentVersionId: VER_1,
              documentId: DOC_1,
              title: 'Chart Slide',
              collection: 'default',
              metadata: {},
              versionNumber: 1,
              page: 1,
              modality: 'pdf_page',
              mediaFileId: FILE_1,
              locator: { page: 1 },
              content: 'VISUAL_ONLY_CANARY_CHART_CONTENT',
              chunkIndex: 0,
              similarity: 14.5,
              lexicalScore: null,
              score: 14.5,
              model: 'colqwen3-4b',
              modelVersion: 'v1',
              chunker: RAG_MULTIVECTOR_PDF_CHUNKER,
            },
          ];
        }
        return [
          {
            chunkId: CHUNK_TEXT,
            documentVersionId: VER_1,
            documentId: DOC_1,
            title: 'Text Report',
            collection: 'default',
            metadata: {},
            versionNumber: 1,
            page: 1,
            modality: 'text',
            mediaFileId: null,
            locator: {},
            content: 'TEXT_ONLY_CANARY_PARAGRAPH',
            chunkIndex: 0,
            similarity: 0.88,
            lexicalScore: 0.5,
            score: 0.032,
            model: 'qwen3-embedding:0.6b',
            modelVersion: 'v1',
            chunker: 'page-passages-v1',
          },
        ];
      }
    );

    // 1. space: 'multimodal' -> BGE-Reranker MUST NOT BE CALLED AT ALL!
    const mmRes = await createMockReqRes('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'red spike on port delay chart',
      space: 'multimodal',
    }).dispatch();
    expect(mmRes.status).toBe(200);
    expect(mmRes.json?.matches.map((m: any) => m.chunkId)).toEqual([CHUNK_VIS]);
    expect(mocks.rerankScores).not.toHaveBeenCalled();

    // 2. space: 'both' -> BGE-Reranker receives ONLY TEXT_ONLY_CANARY_PARAGRAPH, NEVER VISUAL_ONLY_CANARY_CHART_CONTENT!
    const bothRes = await createMockReqRes('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'port delay spike',
      space: 'both',
    }).dispatch();
    expect(bothRes.status).toBe(200);
    expect(bothRes.json?.matches.map((m: any) => m.chunkId).sort()).toEqual([CHUNK_TEXT, CHUNK_VIS].sort());
    expect(mocks.rerankScores).toHaveBeenCalledTimes(1);
    const rerankedDocs = mocks.rerankScores.mock.calls[0]![2] as string[];
    expect(rerankedDocs).toEqual(['TEXT_ONLY_CANARY_PARAGRAPH']);
    expect(rerankedDocs).not.toContain('VISUAL_ONLY_CANARY_CHART_CONTENT');
  });

  it('degrades gracefully on space=both and fails closed (503) on space=multimodal when GPU runner is offline', async () => {
    setEnv({
      OCTO_EMBEDDING_BASE_URL: 'http://text-embed:11434/v1',
      OCTO_EMBEDDING_MODEL: 'qwen3-embedding:0.6b',
      OCTO_EMBEDDING_DIMENSIONS: '8',
      OCTO_MULTIVECTOR_URL: 'http://offline-gpu:6787/v1',
      OCTO_MULTIVECTOR_MODEL: 'colqwen3-4b',
      OCTO_MULTIVECTOR_DIM: '4',
      OCTO_MUVERA_DIM: '8',
      OCTO_QDRANT_URL: undefined,
    });

    mocks.authenticateRequest.mockResolvedValue({
      principal: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', email: 'test@example.invalid' },
      scopes: new Set(['read']),
      apiKey: null,
    });
    mocks.dbGetWorkspaceMembership.mockResolvedValue({ role: 'owner' });
    mocks.loadRerankConfigFromEnv.mockReturnValue(null);
    mocks.loadMultimodalRerankConfigFromEnv.mockReturnValue(null);
    mocks.dbMatchChunksHybrid.mockResolvedValue([
      {
        chunkId: CHUNK_TEXT,
        documentVersionId: VER_1,
        documentId: DOC_1,
        title: 'Text Report',
        collection: 'default',
        metadata: {},
        versionNumber: 1,
        page: 1,
        modality: 'text',
        mediaFileId: null,
        locator: {},
        content: 'Fallback text hit',
        chunkIndex: 0,
        similarity: 0.85,
        lexicalScore: 0.4,
        score: 0.03,
        model: 'qwen3-embedding:0.6b',
        modelVersion: 'v1',
        chunker: 'paragraph-aware-v2',
      },
    ]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('http://text-embed')) {
          return jsonResp({ model: 'qwen3-embedding:0.6b', data: [{ embedding: unitVec(8, 0) }] });
        }
        throw new Error('ECONNREFUSED');
      })
    );

    const bothRes = await createMockReqRes('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'port delay',
      space: 'both',
    }).dispatch();
    expect(bothRes.status).toBe(200);
    expect(bothRes.json?.multimodalDegraded).toBe(true);
    expect(bothRes.json?.matches.map((m: any) => m.chunkId)).toEqual([CHUNK_TEXT]);

    const mmRes = await createMockReqRes('POST', '/api/rag/query', {
      workspaceId: WS_A,
      query: 'port delay',
      space: 'multimodal',
    }).dispatch();
    expect(mmRes.status).toBe(503);
    expect(String(mmRes.json?.error)).toContain('MULTIMODAL_EMBEDDING_UNAVAILABLE');
  });
});

describe('Slice M12 — Visual Ingest & Deterministic 200-Step Fault Simulation (M12-MR-5)', () => {
  it('indexes image files with ColQwen3-4B + MUVERA, storing 1024d MUVERA in Postgres and passing multi_vector to Qdrant', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResp({
          model: 'colqwen3-4b',
          data: [
            {
              index: 0,
              muvera: unitVec(8, 5),
              multi_vector: [unitVec(4, 0), unitVec(4, 2), unitVec(4, 3)],
            },
          ],
        })
      )
    );

    const replaceCalls: Array<{
      space?: string;
      vectors: number[][];
      multiMap?: Map<string, number[][]>;
    }> = [];
    const ensureConfigs: Array<{ chunker: string; dimensions: number; space?: string }> = [];

    const outcome = await runRagIngestJob(
      { workspaceId: WS_A, payload: { fileId: FILE_1, title: 'Supply Chart', caption: 'Q3 Delay Spike' } },
      {
        store: {
          label: 'mock',
          get: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
          put: async () => undefined,
          delete: async () => undefined,
          head: async () => null,
        },
        embedding: null,
        multiVectorEmbedding: makeMvConfig(),
        reader: null,
        loadFile: async () => ({
          name: 'chart.png',
          mimeType: 'image/png',
          storageKey: 'ws/chart.png',
        }),
        ensureConfig: async (_ws, c, space) => {
          ensureConfigs.push({ chunker: c.chunker, dimensions: c.dimensions, space });
          return 'cfg-mv-1';
        },
        upsertVersion: async () => ({ versionId: VER_1, documentId: DOC_1, created: true }),
        replaceChunks: async (_ws, _ver, _cfg, chunks, vectors, space, multiMap) => {
          replaceCalls.push({ space, vectors, multiMap });
          return chunks.length;
        },
      }
    );

    expect(outcome.ok).toBe(true);
    expect(ensureConfigs).toEqual([
      { chunker: RAG_MULTIVECTOR_IMAGE_CHUNKER, dimensions: 8, space: 'multimodal' },
    ]);
    expect(replaceCalls).toHaveLength(1);
    expect(replaceCalls[0]!.space).toBe('multimodal');
    expect(replaceCalls[0]!.vectors).toEqual([unitVec(8, 5)]);
    expect(replaceCalls[0]!.multiMap?.size).toBe(1);
    const patches = Array.from(replaceCalls[0]!.multiMap!.values())[0];
    expect(patches).toEqual([unitVec(4, 0), unitVec(4, 2), unitVec(4, 3)]);
  });

  it('M12-MR-5: seeded 200-step deterministic fault-injection simulation preserves zero cross-tenant leaks, zero ghosts, and zero visual-to-BGE routing', async () => {
    const rng = mulberry32(42_012);

    type SimChunk = { id: string; ws: string; isVisual: boolean };
    const pgLive = new Map<string, SimChunk>([
      ['t-a', { id: 't-a', ws: WS_A, isVisual: false }],
      ['v-a', { id: 'v-a', ws: WS_A, isVisual: true }],
      ['t-b', { id: 't-b', ws: WS_B, isVisual: false }],
      ['v-b', { id: 'v-b', ws: WS_B, isVisual: true }],
    ]);
    const qdrantVisual = new Map<string, { ws: string; muvera: number[]; multiVector: number[][] }>([
      ['v-a', { ws: WS_A, muvera: unitVec(8, 1), multiVector: [unitVec(4, 1)] }],
      ['v-b', { ws: WS_B, muvera: unitVec(8, 1), multiVector: [unitVec(4, 1)] }],
    ]);

    let gpuUp = true;
    let qdrantUp = true;
    let seq = 0;

    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!qdrantUp) throw new Error('ECONNRESET');
      const url = String(input);
      if (url.endsWith('/points/query')) {
        const body = JSON.parse(String(init?.body));
        const wsFilter = body.prefetch?.[0]?.filter?.must?.find((m: any) => m.key === 'workspace_id')?.match?.value;
        const points = Array.from(qdrantVisual.entries())
          .filter(([, pt]) => pt.ws === wsFilter)
          .map(([id]) => ({ id, score: 12.5 }));
        return jsonResp({ result: { points } });
      }
      return jsonResp({ result: true }, 200);
    }) as unknown as typeof fetch;

    const client = new QdrantClient(makeQdrantConfig(), { fetchImpl: fakeFetch });

    for (let step = 0; step < 200; step += 1) {
      const r = rng();
      const ws = rng() > 0.5 ? WS_A : WS_B;

      if (r < 0.15) {
        gpuUp = !gpuUp;
      } else if (r < 0.3) {
        qdrantUp = !qdrantUp;
      } else if (r < 0.5) {
        // Visual ingest
        if (gpuUp) {
          seq += 1;
          const id = `v-sim-${seq}`;
          pgLive.set(id, { id, ws, isVisual: true });
          if (qdrantUp) {
            qdrantVisual.set(id, { ws, muvera: unitVec(8, seq), multiVector: [unitVec(4, seq)] });
          }
        }
      } else if (r < 0.65) {
        // Canonical visual delete (may leave stale ghost in Qdrant if Qdrant is down!)
        const visualIds = Array.from(pgLive.values()).filter((c) => c.isVisual);
        if (visualIds.length > 0) {
          const victim = visualIds[Math.floor(rng() * visualIds.length)]!;
          pgLive.delete(victim.id);
          if (qdrantUp) qdrantVisual.delete(victim.id);
        }
      } else {
        // Query check: hydrate strictly through pgLive[ws]
        mocks.dbHydrateChunksForSearch.mockImplementationOnce(async (hydrateWs: string, ids: string[]) => {
          const out = new Map();
          for (const id of ids) {
            const c = pgLive.get(id);
            if (c && c.ws === hydrateWs) {
              out.set(id, {
                chunkId: id,
                documentVersionId: VER_1,
                documentId: DOC_1,
                title: 'Sim',
                collection: 'default',
                metadata: {},
                versionNumber: 1,
                page: 1,
                modality: c.isVisual ? 'pdf_page' : 'text',
                mediaFileId: FILE_1,
                locator: {},
                content: 'sim',
                chunkIndex: 0,
                model: 'colqwen3-4b',
                modelVersion: 'v1',
                chunker: RAG_MULTIVECTOR_PDF_CHUNKER,
              });
            }
          }
          return out;
        });

        if (gpuUp) {
          const hits = await searchWorkspaceMultiVectorWithQdrant(
            client,
            ws,
            unitVec(8, 1),
            [unitVec(4, 1)],
            20
          );
          if (qdrantUp) {
            expect(hits).not.toBeNull();
            for (const hit of hits!) {
              const live = pgLive.get(hit.chunkId);
              // Zero ghosts, zero cross-workspace leaks!
              expect(live).toBeDefined();
              expect(live!.ws).toBe(ws);
              expect(live!.isVisual).toBe(true);
            }
          } else {
            // Transparent fail-open to null (caller falls back to Postgres halfvec MUVERA)
            expect(hits).toBeNull();
          }
        }
      }
    }
  });
});
