/**
 * Metamorphic & property-based test suite for Slice M11 (Qdrant Dedicated AI Search).
 *
 * Uses a deterministic PRNG (Mulberry32) and a faithful in-memory Qdrant REST
 * simulator to prove:
 *   - M11-MR-1 (Tenant Fencing Invariance): Every generated filter unconditionally
 *     enforces `workspace_id == ws`, and multi-workspace queries never leak a single
 *     point from another workspace.
 *   - M11-MR-2 (Filter Conjunction Tightening Monotonicity): For any randomized base
 *     filter F and added constraint C (collection, modality, latestVersionOnly,
 *     metadata exact/$in/$ne/range/$exists), `matches(F ∧ C) ⊆ matches(F)`.
 *   - M11-MR-3 (Upsert Permutation & Idempotency): Shuffling raw chunk rows or
 *     upserting the same batch twice yields identical Qdrant point maps with zero
 *     duplicate points or lost named vectors.
 *   - M11-MR-4 (Ghost-Delete & Canonical-Title Immunity): Even when Qdrant returns
 *     deleted chunk IDs with score 1.0 or stale titles, live RLS hydration drops all
 *     deleted chunks and surfaces Postgres's live canonical title and content.
 *   - M11-MR-5 (Out-of-Order Retry Convergence): Replaying queued `qdrant_sync_rename`
 *     and `qdrant_sync_version` jobs after newer inline writes or deletes always
 *     converges to Postgres's canonical state (never regresses title, never resurrects
 *     deleted documents).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildQdrantFilter,
  DEFAULT_QDRANT_COLLECTION,
  QdrantClient,
  type QdrantFilter,
  type QdrantFilterCondition,
  type QdrantPointUpsert,
  type QdrantQueryFilter,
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
  runQdrantSyncJob,
  searchWorkspaceWithQdrant,
  syncDeleteDocumentsBestEffortOrEnqueue,
  syncDocumentRenameBestEffortOrEnqueue,
  syncVersionBestEffortOrEnqueue,
} from '../../src/server/qdrant-sync';

function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)]!;
}

function dot(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) sum += a[i]! * b[i]!;
  return sum;
}

function getNestedValue(obj: Record<string, unknown>, dottedKey: string): unknown {
  const parts = dottedKey.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function evalCondition(payload: Record<string, unknown>, cond: QdrantFilterCondition): boolean {
  if (cond.is_null) {
    return getNestedValue(payload, cond.is_null.key) === null;
  }
  if (cond.is_empty) {
    const val = getNestedValue(payload, cond.is_empty.key);
    return val === undefined || val === null || (Array.isArray(val) && val.length === 0);
  }
  if (!cond.key) return true;
  const val = getNestedValue(payload, cond.key);
  if (cond.match) {
    if (cond.match.value !== undefined) {
      return Array.isArray(val) ? val.includes(cond.match.value) : val === cond.match.value;
    }
    if (cond.match.any !== undefined) {
      return Array.isArray(val)
        ? val.some((item) => cond.match!.any!.includes(item as string | number | boolean))
        : cond.match.any.includes(val as string | number | boolean);
    }
  }
  if (cond.range) {
    if (typeof val !== 'number' && typeof val !== 'string') return false;
    if (cond.range.gt !== undefined && !(val > cond.range.gt)) return false;
    if (cond.range.gte !== undefined && !(val >= cond.range.gte)) return false;
    if (cond.range.lt !== undefined && !(val < cond.range.lt)) return false;
    if (cond.range.lte !== undefined && !(val <= cond.range.lte)) return false;
    return true;
  }
  return true;
}

function evalFilter(payload: Record<string, unknown>, filter?: QdrantFilter): boolean {
  if (!filter) return true;
  for (const cond of filter.must ?? []) {
    if (!evalCondition(payload, cond)) return false;
  }
  for (const cond of filter.must_not ?? []) {
    if (evalCondition(payload, cond)) return false;
  }
  return true;
}

/** Faithful in-memory Qdrant REST server simulator for metamorphic & race testing. */
class InMemoryQdrantServer {
  readonly points = new Map<string, QdrantPointUpsert>();
  down = false;

  readonly fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (this.down) throw new Error('ECONNREFUSED: Qdrant simulated outage');
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url.endsWith('/readyz')) {
      return new Response('all shards are ready', { status: 200 });
    }
    if (method === 'GET' && url.includes('/collections/')) {
      return new Response(JSON.stringify({ result: { points_count: this.points.size } }), { status: 200 });
    }
    if (method === 'PUT' && url.includes('/points?wait=true')) {
      for (const pt of body.points as QdrantPointUpsert[]) {
        this.points.set(pt.id, structuredClone(pt));
      }
      return new Response(JSON.stringify({ result: { status: 'completed' } }), { status: 200 });
    }
    if (method === 'POST' && url.includes('/points/payload')) {
      const filter = body.filter as QdrantFilter | undefined;
      const patch = body.payload as Record<string, unknown>;
      for (const pt of Array.from(this.points.values())) {
        if (evalFilter(pt.payload as unknown as Record<string, unknown>, filter)) {
          pt.payload = { ...pt.payload, ...patch };
        }
      }
      return new Response(JSON.stringify({ result: { status: 'completed' } }), { status: 200 });
    }
    if (method === 'POST' && url.includes('/points/delete')) {
      const filter = body.filter as QdrantFilter | undefined;
      for (const [id, pt] of Array.from(this.points.entries())) {
        if (evalFilter(pt.payload as unknown as Record<string, unknown>, filter)) {
          this.points.delete(id);
        }
      }
      return new Response(JSON.stringify({ result: { status: 'completed' } }), { status: 200 });
    }
    if (method === 'POST' && url.endsWith('/points/query')) {
      const filter = body.filter as QdrantFilter | undefined;
      const using = body.using as 'text' | 'multimodal';
      const queryVec = body.query as number[];
      const limit = Number(body.limit ?? 10);
      const threshold = typeof body.score_threshold === 'number' ? body.score_threshold : -Infinity;
      const scored: Array<{ id: string; score: number }> = [];
      for (const pt of Array.from(this.points.values())) {
        const vec = pt.vector[using];
        if (!vec) continue;
        if (!evalFilter(pt.payload as unknown as Record<string, unknown>, filter)) continue;
        const score = dot(queryVec, vec);
        if (score >= threshold) scored.push({ id: pt.id, score });
      }
      scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
      return new Response(JSON.stringify({ result: { points: scored.slice(0, limit) } }), { status: 200 });
    }
    return new Response(JSON.stringify({ result: true }), { status: 200 });
  }) as unknown as typeof fetch;

  makeClient(): QdrantClient {
    return new QdrantClient(
      {
        url: 'http://sim-qdrant:6333',
        collection: DEFAULT_QDRANT_COLLECTION,
        textDimensions: 4,
        multimodalDimensions: 4,
        multiVectorDimensions: 4,
        timeoutMs: 5000,
      },
      { fetchImpl: this.fetchImpl }
    );
  }
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('Slice M11 Metamorphic Properties (Qdrant Dedicated AI Search)', () => {
  const WS_1 = '11111111-1111-4111-8111-111111111111';
  const WS_2 = '22222222-2222-4222-8222-222222222222';
  const WS_3 = '33333333-3333-4333-8333-333333333333';
  const WORKSPACES = [WS_1, WS_2, WS_3] as const;
  const COLLECTIONS = ['compliance', 'logistics', 'research', 'contracts'] as const;
  const MODALITIES = ['text', 'image', 'pdf_page'] as const;
  const REGIONS = ['US', 'EU', 'CN', 'JP'] as const;

  it('M11-MR-1 & M11-MR-2: Tenant fencing invariance and filter conjunction monotonicity across 100 randomized queries', async () => {
    const rng = makeRng(20261210);
    const sim = new InMemoryQdrantServer();
    const client = sim.makeClient();

    // Seed 90 points across 3 workspaces, 4 collections, 3 modalities, and structured metadata.
    const seeded: QdrantPointUpsert[] = [];
    for (let i = 0; i < 90; i += 1) {
      const ws = pick(rng, WORKSPACES);
      const v = [rng(), rng(), rng(), rng()];
      const norm = Math.hypot(...v) || 1;
      const unit = v.map((x) => x / norm);
      const hasOwner = rng() > 0.35;
      seeded.push({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        vector: { text: unit },
        payload: {
          workspace_id: ws,
          document_id: `10000000-0000-4000-8000-${String(i % 30).padStart(12, '0')}`,
          document_version_id: `20000000-0000-4000-8000-${String(i % 45).padStart(12, '0')}`,
          collection: pick(rng, COLLECTIONS),
          modality: pick(rng, MODALITIES),
          title: `Doc ${i}`,
          version_number: (i % 3) + 1,
          is_latest: rng() > 0.4,
          metadata: {
            region: pick(rng, REGIONS),
            year: 2023 + Math.floor(rng() * 5),
            status: pick(rng, ['active', 'pending', 'archived']),
            ...(hasOwner ? { owner: pick(rng, ['alice', 'bob']) } : {}),
          },
        },
      });
    }
    await client.upsertPoints(seeded);

    const queryVec = [0.5, 0.5, 0.5, 0.5];
    for (let trial = 0; trial < 100; trial += 1) {
      const targetWs = pick(rng, WORKSPACES);
      const baseFilter: QdrantQueryFilter = {};
      if (rng() > 0.5) baseFilter.collection = pick(rng, COLLECTIONS);
      if (rng() > 0.6) baseFilter.latestVersionOnly = true;

      // M11-MR-1: buildQdrantFilter ALWAYS puts workspace_id == targetWs in `must`.
      const built = buildQdrantFilter(targetWs, baseFilter);
      expect(built.must).toContainEqual({ key: 'workspace_id', match: { value: targetWs } });

      const baseHits = await client.queryNamedVector({
        workspaceId: targetWs,
        vectorName: 'text',
        vector: queryVec,
        limit: 200,
        filter: baseFilter,
      });

      // Every returned point MUST belong strictly to targetWs (zero cross-tenant leakage).
      for (const hit of baseHits) {
        expect(sim.points.get(hit.chunkId)?.payload.workspace_id).toBe(targetWs);
      }

      // M11-MR-2: Tightening F with an extra random constraint C ALWAYS returns a subset of F.
      const tightened: QdrantQueryFilter = {
        ...baseFilter,
        modality: pick(rng, MODALITIES),
        metadata: {
          region: { $in: [pick(rng, REGIONS), pick(rng, REGIONS)] },
          status: { $ne: 'archived' },
          year: { $gte: 2024, $lte: 2026 },
          owner: { $exists: rng() > 0.5 },
        },
      };
      const tightHits = await client.queryNamedVector({
        workspaceId: targetWs,
        vectorName: 'text',
        vector: queryVec,
        limit: 200,
        filter: tightened,
      });
      const baseIds = new Set(baseHits.map((h) => h.chunkId));
      for (const hit of tightHits) {
        expect(baseIds.has(hit.chunkId)).toBe(true);
        expect(sim.points.get(hit.chunkId)?.payload.workspace_id).toBe(targetWs);
      }
    }
  });

  it('M11-MR-3: Upsert permutation and idempotency preserve exact points and dual named vectors', async () => {
    const rng = makeRng(9911);
    const rows = Array.from({ length: 40 }, (_, i) => {
      const chunkId = `30000000-0000-4000-8000-${String(Math.floor(i / 2)).padStart(12, '0')}`;
      return {
        chunkId,
        workspaceId: WS_1,
        documentId: `40000000-0000-4000-8000-${String(Math.floor(i / 4)).padStart(12, '0')}`,
        documentVersionId: `50000000-0000-4000-8000-${String(Math.floor(i / 4)).padStart(12, '0')}`,
        collection: 'compliance',
        modality: 'pdf_page',
        title: `Cert ${Math.floor(i / 4)}`,
        versionNumber: 1,
        isLatest: true,
        metadata: { idx: Math.floor(i / 2) },
        embeddingSpace: (i % 2 === 0 ? 'text' : 'multimodal') as 'text' | 'multimodal',
        embeddingText: `[${(i % 5) * 0.2},0.4,0.6,0.8]`,
      };
    });

    const shuffled = [...rows].sort(() => rng() - 0.5);
    const simA = new InMemoryQdrantServer();
    const simB = new InMemoryQdrantServer();

    const ptsA = buildQdrantPointsFromRows(rows);
    const ptsB = buildQdrantPointsFromRows(shuffled);

    await simA.makeClient().upsertPoints(ptsA);
    // Re-upserting twice must be idempotent.
    await simB.makeClient().upsertPoints(ptsB);
    await simB.makeClient().upsertPoints(ptsB);

    expect(simA.points.size).toBe(20);
    expect(simB.points.size).toBe(20);
    for (const [id, ptA] of Array.from(simA.points.entries())) {
      expect(simB.points.get(id)).toEqual(ptA);
      expect(ptA.vector.text).toHaveLength(4);
      expect(ptA.vector.multimodal).toHaveLength(4);
    }
  });

  it('M11-MR-4: Ghost-delete immunity and canonical title freshness hold regardless of Qdrant drift', async () => {
    const sim = new InMemoryQdrantServer();
    const client = sim.makeClient();
    const docLive = '60000000-0000-4000-8000-000000000001';
    const docDeleted = '60000000-0000-4000-8000-000000000002';
    const chunkLive = '70000000-0000-4000-8000-000000000001';
    const chunkDeleted = '70000000-0000-4000-8000-000000000002';

    // Put deleted chunk with higher similarity (1.0) and stale title on live chunk in Qdrant.
    await client.upsertPoints([
      {
        id: chunkDeleted,
        vector: { text: [1, 0, 0, 0] },
        payload: {
          workspace_id: WS_1,
          document_id: docDeleted,
          document_version_id: '80000000-0000-4000-8000-000000000002',
          collection: 'default',
          modality: 'text',
          title: 'Deleted Secret Doc',
          version_number: 1,
          is_latest: true,
          metadata: {},
        },
      },
      {
        id: chunkLive,
        vector: { text: [0.6, 0.8, 0, 0] },
        payload: {
          workspace_id: WS_1,
          document_id: docLive,
          document_version_id: '80000000-0000-4000-8000-000000000001',
          collection: 'default',
          modality: 'text',
          title: 'Stale Old Title In Qdrant',
          version_number: 1,
          is_latest: true,
          metadata: {},
        },
      },
    ]);

    // Live RLS Postgres hydration returns ONLY chunkLive with its latest canonical title.
    dbMock.dbHydrateChunksForSearch.mockResolvedValue(
      new Map([
        [
          chunkLive,
          {
            chunkId: chunkLive,
            documentId: docLive,
            documentVersionId: '80000000-0000-4000-8000-000000000001',
            title: 'Fresh Canonical Title From Postgres',
            collection: 'default',
            metadata: {},
            modality: 'text',
            mediaFileId: null,
            locator: {},
            versionNumber: 1,
            chunkIndex: 0,
            content: 'Authoritative content',
          },
        ],
      ])
    );
    dbMock.dbMatchChunksLexicalOnly.mockResolvedValue([]);

    const hits = await searchWorkspaceWithQdrant(client, WS_1, 'secret', [1, 0, 0, 0], 10);
    expect(hits).not.toBeNull();
    expect(hits!.map((h) => h.chunkId)).toEqual([chunkLive]);
    expect(hits![0]!.title).toBe('Fresh Canonical Title From Postgres');
  });

  it('M11-MR-5: Out-of-order rename & version sync retries converge to canonical Postgres state across outages', async () => {
    const sim = new InMemoryQdrantServer();
    const client = sim.makeClient();
    const docId = '90000000-0000-4000-8000-000000000001';
    const ver1 = '91000000-0000-4000-8000-000000000001';
    const ver2 = '91000000-0000-4000-8000-000000000002';
    const chunk1 = '92000000-0000-4000-8000-000000000001';
    const chunk2 = '92000000-0000-4000-8000-000000000002';

    // Initial v1 synced cleanly.
    await client.upsertPoints([
      {
        id: chunk1,
        vector: { text: [1, 0, 0, 0] },
        payload: {
          workspace_id: WS_1,
          document_id: docId,
          document_version_id: ver1,
          collection: 'default',
          modality: 'text',
          title: 'Initial Title',
          version_number: 1,
          is_latest: true,
          metadata: {},
        },
      },
    ]);

    // 1. Simulate Qdrant outage: rename to "Title A", ingest v2, and delete attempt all enqueue retry jobs without throwing.
    sim.down = true;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dbMock.dbEnqueueJob.mockResolvedValue({ job: { id: 'job-1', state: 'queued' } });

    await syncDocumentRenameBestEffortOrEnqueue(client, WS_1, docId, 'Title A', null);
    await syncVersionBestEffortOrEnqueue(client, WS_1, ver2, null);
    await syncDeleteDocumentsBestEffortOrEnqueue(client, WS_1, [docId], null);
    // Search during outage fails open (returns null for transparent Postgres fallback).
    const duringOutage = await searchWorkspaceWithQdrant(client, WS_1, 'hello', [1, 0, 0, 0], 5);
    expect(duringOutage).toBeNull();
    warnSpy.mockRestore();

    expect(dbMock.dbEnqueueJob).toHaveBeenCalledTimes(3);

    // 2. Qdrant recovers; inline rename to "Title B" succeeds BEFORE stale queued "Title A" job runs.
    sim.down = false;
    await syncDocumentRenameBestEffortOrEnqueue(client, WS_1, docId, 'Title B', null);
    expect(sim.points.get(chunk1)?.payload.title).toBe('Title B');

    // Now the stale queued rename job ("Title A") drains: Postgres has "Title B", so it MUST keep "Title B"!
    dbMock.dbGetDocumentTitleForQdrant.mockResolvedValueOnce('Title B');
    const renameDrain = await runQdrantSyncJob(client, {
      jobType: 'qdrant_sync_rename',
      workspaceId: WS_1,
      payload: { documentId: docId, title: 'Title A' },
    });
    expect(renameDrain.ok).toBe(true);
    expect(sim.points.get(chunk1)?.payload.title).toBe('Title B');

    // 3. Now suppose the document is deleted in Postgres BEFORE the queued v2 sync job drains.
    // Postgres returns [] for ver2 and null for document title -> neither job resurrects or leaves orphans!
    dbMock.dbReadVersionChunksForQdrant.mockResolvedValueOnce([]);
    const v2Drain = await runQdrantSyncJob(client, {
      jobType: 'qdrant_sync_version',
      workspaceId: WS_1,
      payload: { documentVersionId: ver2 },
    });
    expect(v2Drain.ok).toBe(true);
    expect(sim.points.has(chunk2)).toBe(false);

    dbMock.dbGetDocumentTitleForQdrant.mockResolvedValueOnce(null);
    const renameAfterDelete = await runQdrantSyncJob(client, {
      jobType: 'qdrant_sync_rename',
      workspaceId: WS_1,
      payload: { documentId: docId, title: 'Title B' },
    });
    expect(renameAfterDelete.ok).toBe(true);
    expect(sim.points.size).toBe(0);
  });
});
