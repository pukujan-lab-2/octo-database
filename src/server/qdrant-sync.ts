/**
 * Server-side Postgres <-> Qdrant sync & hybrid search orchestration.
 *
 * Architecture contract:
 *   - PostgreSQL is canonical (documents, chunks, metadata, RLS, deletions).
 *   - Qdrant is a rebuildable derived search index holding chunk UUIDs, named
 *     vectors (`text`, `multimodal`, `multi_vector`), and tenant-fenced payload.
 *   - Mutations try an immediate inline sync for low latency and automatically
 *     enqueue a durable retryable Postgres job (`qdrant_sync_*`) if Qdrant is
 *     transiently unreachable.
 *   - Searches ALWAYS hydrate final chunk rows from Postgres under live RLS and
 *     drop any chunk missing from Postgres, so sync lag can never leak a deleted
 *     or unauthorized document.
 */

import { randomUUID } from 'node:crypto';
import {
  QdrantClient,
  loadQdrantConfigFromEnv,
  type QdrantPointUpsert,
  type QdrantVectorName,
} from '../rag/qdrant-client';
import {
  dbEnqueueJob,
  dbGetDocumentTitleForQdrant,
  dbHydrateChunksForSearch,
  dbListEmbeddedChunkIdsForWorkspace,
  dbListWorkspaceEmbeddedChunkCounts,
  dbMatchChunksLexicalOnly,
  dbReadSpecificChunksForQdrant,
  dbReadVersionChunksForQdrant,
  type QdrantSyncChunkRow,
  type RagDbFilter,
  type RagSearchMatch,
} from './db';

const RRF_K = 60;

let cachedQdrantKey: string | null = null;
let cachedQdrantClient: QdrantClient | null = null;

/**
 * Returns a process-scoped QdrantClient whenever `OCTO_QDRANT_URL` is configured
 * in the environment, or `null` when running in Postgres-only fallback mode.
 * Re-reads env changes cleanly so tests can toggle `OCTO_QDRANT_URL` freely.
 */
export function getConfiguredQdrantClient(env: NodeJS.ProcessEnv = process.env): QdrantClient | null {
  const cfg = loadQdrantConfigFromEnv(env);
  if (!cfg) {
    cachedQdrantKey = null;
    cachedQdrantClient = null;
    return null;
  }
  const key = `${cfg.url}|${cfg.collection}|${cfg.apiKey ?? ''}|${cfg.textDimensions}|${cfg.multimodalDimensions}|${cfg.muveraDimensions ?? ''}|${cfg.multiVectorDimensions}|${cfg.timeoutMs}`;
  if (cachedQdrantClient && cachedQdrantKey === key) {
    return cachedQdrantClient;
  }
  cachedQdrantKey = key;
  cachedQdrantClient = new QdrantClient(cfg);
  return cachedQdrantClient;
}

/** Parses a pgvector/halfvec text literal like `[0.1,-0.2,...]` into a number array. */
export function parseVectorText(raw: string): number[] {
  const trimmed = raw.trim();
  const inner = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (!inner) return [];
  return inner.split(',').map((part) => Number(part));
}

/**
 * Groups raw `(chunk, embedding_space)` rows into one complete Qdrant point per
 * chunk UUID carrying all available named vectors (`text`, `multimodal`,
 * `muvera`, and/or `multi_vector`).
 */
export function buildQdrantPointsFromRows(
  rows: QdrantSyncChunkRow[],
  multiVectorsByChunkKey?: Map<string, number[][]>
): QdrantPointUpsert[] {
  const byChunk = new Map<string, QdrantPointUpsert>();
  for (const row of rows) {
    const vec = parseVectorText(row.embeddingText);
    if (vec.length === 0) continue;
    let point = byChunk.get(row.chunkId);
    if (!point) {
      point = {
        id: row.chunkId,
        vector: {},
        payload: {
          workspace_id: row.workspaceId,
          document_id: row.documentId,
          document_version_id: row.documentVersionId,
          collection: row.collection,
          modality: row.modality,
          title: row.title,
          version_number: row.versionNumber,
          is_latest: row.isLatest,
          metadata: row.metadata ?? {},
        },
      };
      byChunk.set(row.chunkId, point);
    }
    if (row.embeddingSpace === 'audio') {
      point.vector.audio = vec;
    } else if (row.embeddingSpace === 'multimodal') {
      const multiVec = row.chunkKey ? multiVectorsByChunkKey?.get(row.chunkKey) : undefined;
      const isMuveraRow =
        Boolean(multiVec) ||
        Boolean(row.chunker && (row.chunker.startsWith('colqwen3-muvera') || row.chunker.includes('-muvera-')));
      if (isMuveraRow) {
        point.vector.muvera = vec;
        if (multiVec && multiVec.length > 0) {
          point.vector.multi_vector = multiVec;
        }
      } else {
        point.vector.multimodal = vec;
      }
    } else {
      point.vector.text = vec;
    }
  }
  return Array.from(byChunk.values());
}

/**
 * Syncs all chunks + embeddings for one document version from Postgres into Qdrant.
 * Deletes prior points for that version first so re-chunking never leaves orphans,
 * and demotes older versions' `is_latest` flag when this version is the newest.
 */
export async function syncVersionToQdrant(
  client: QdrantClient,
  workspaceId: string,
  documentVersionId: string,
  multiVectorsByChunkKey?: Map<string, number[][]>
): Promise<number> {
  const rows = await dbReadVersionChunksForQdrant(workspaceId, documentVersionId);
  await client.deleteByVersionId(workspaceId, documentVersionId);
  if (rows.length === 0) return 0;

  const first = rows[0]!;
  if (first.isLatest && first.versionNumber > 1) {
    await client.setPayload(
      workspaceId,
      { is_latest: false },
      [{ key: 'document_id', match: { value: first.documentId } }]
    );
  }
  const points = buildQdrantPointsFromRows(rows, multiVectorsByChunkKey);
  return client.upsertPoints(points);
}

/**
 * Best-effort immediate sync of a freshly ingested version; if Qdrant fails or
 * is restarting, enqueues a durable `qdrant_sync_version` job so it converges.
 */
export async function syncVersionBestEffortOrEnqueue(
  client: QdrantClient | null,
  workspaceId: string,
  documentVersionId: string,
  createdBy: string | null,
  multiVectorsByChunkKey?: Map<string, number[][]>
): Promise<void> {
  if (!client) return;
  try {
    await syncVersionToQdrant(client, workspaceId, documentVersionId, multiVectorsByChunkKey);
  } catch (err) {
    console.warn(
      `[qdrant] inline version sync failed for ${documentVersionId}, queueing retry:`,
      err instanceof Error ? err.message : String(err)
    );
    await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'qdrant_sync_version',
      `qdrant:sync:ver:${documentVersionId}:${Math.floor(Date.now() / 10_000)}`,
      { documentVersionId },
      createdBy
    ).catch(() => undefined);
  }
}

/** Best-effort immediate document title sync, falling back to a durable retry job. */
export async function syncDocumentRenameBestEffortOrEnqueue(
  client: QdrantClient | null,
  workspaceId: string,
  documentId: string,
  title: string,
  createdBy: string | null
): Promise<void> {
  if (!client) return;
  try {
    await client.setPayloadByDocument(workspaceId, documentId, { title });
  } catch (err) {
    console.warn(
      `[qdrant] inline rename sync failed for ${documentId}, queueing retry:`,
      err instanceof Error ? err.message : String(err)
    );
    await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'qdrant_sync_rename',
      `qdrant:rename:${documentId}:${Math.floor(Date.now() / 10_000)}`,
      { documentId, title },
      createdBy
    ).catch(() => undefined);
  }
}

/** Best-effort immediate delete sync, falling back to a durable retry job. */
export async function syncDeleteDocumentsBestEffortOrEnqueue(
  client: QdrantClient | null,
  workspaceId: string,
  documentIds: string[],
  createdBy: string | null
): Promise<void> {
  if (!client || documentIds.length === 0) return;
  try {
    await client.deleteByDocumentIds(workspaceId, documentIds);
  } catch (err) {
    console.warn(
      `[qdrant] inline delete sync failed for ${documentIds.length} doc(s), queueing retry:`,
      err instanceof Error ? err.message : String(err)
    );
    await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'qdrant_delete_documents',
      `qdrant:del:${workspaceId}:${randomUUID()}`,
      { documentIds },
      createdBy
    ).catch(() => undefined);
  }
}

/**
 * Worker handler for durable Qdrant sync retry jobs (`qdrant_sync_version`,
 * `qdrant_sync_rename`, `qdrant_delete_documents`).
 */
export async function runQdrantSyncJob(
  client: QdrantClient,
  job: { jobType: string; workspaceId: string; payload: Record<string, unknown> }
): Promise<{ ok: true; detail: string } | { ok: false; code: string; summary: string; retryable?: boolean }> {
  try {
    if (job.jobType === 'qdrant_sync_version') {
      const versionId = job.payload['documentVersionId'];
      if (typeof versionId !== 'string' || !versionId) {
        return { ok: false, code: 'INVALID_PAYLOAD', summary: 'missing documentVersionId', retryable: false };
      }
      const count = await syncVersionToQdrant(client, job.workspaceId, versionId);
      return { ok: true, detail: `synced ${count} chunk point(s) for version ${versionId} to Qdrant` };
    }
    if (job.jobType === 'qdrant_sync_rename') {
      const documentId = job.payload['documentId'];
      if (typeof documentId !== 'string' || !documentId) {
        return { ok: false, code: 'INVALID_PAYLOAD', summary: 'missing documentId', retryable: false };
      }
      // Always re-read canonical title from PostgreSQL so out-of-order rename retries
      // never regress a newer title, and a deleted document cleans up stale points.
      const canonicalTitle = await dbGetDocumentTitleForQdrant(job.workspaceId, documentId);
      if (canonicalTitle === null) {
        await client.deleteByDocumentIds(job.workspaceId, [documentId]);
        return { ok: true, detail: `cleaned up Qdrant points for deleted document ${documentId}` };
      }
      await client.setPayloadByDocument(job.workspaceId, documentId, { title: canonicalTitle });
      return { ok: true, detail: `updated Qdrant title payload for document ${documentId}` };
    }
    if (job.jobType === 'qdrant_delete_documents') {
      const rawIds = job.payload['documentIds'];
      if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== 'string')) {
        return { ok: false, code: 'INVALID_PAYLOAD', summary: 'missing documentIds array', retryable: false };
      }
      const ids = rawIds as string[];
      await client.deleteByDocumentIds(job.workspaceId, ids);
      return { ok: true, detail: `deleted Qdrant points for ${ids.length} document(s)` };
    }
    return { ok: false, code: 'UNKNOWN_JOB_TYPE', summary: `unsupported qdrant job ${job.jobType}`, retryable: false };
  } catch (err) {
    return {
      ok: false,
      code: 'QDRANT_SYNC_FAILED',
      summary: err instanceof Error ? err.message : String(err),
      retryable: true,
    };
  }
}

/**
 * Hybrid search using Qdrant for the vector arm + Postgres for lexical search
 * and live RLS-enforced canonical hydration. Returns `null` on Qdrant error so
 * the caller transparently falls back to `dbMatchChunksHybrid` in Postgres.
 */
export async function searchWorkspaceWithQdrant(
  client: QdrantClient,
  workspaceId: string,
  queryText: string,
  queryVector: number[],
  matchCount = 10,
  filter: RagDbFilter = {}
): Promise<RagSearchMatch[] | null> {
  const vectorName: QdrantVectorName =
    filter.embeddingSpace === 'audio'
      ? 'audio'
      : filter.embeddingSpace === 'multimodal'
        ? 'multimodal'
        : 'text';
  const oversample = Math.min(Math.max(matchCount * 4, 40), 200);
  const runLexical = Boolean(queryText.trim()) && vectorName === 'text';

  let vectorHits: Array<{ chunkId: string; score: number }>;
  let lexicalRows: Awaited<ReturnType<typeof dbMatchChunksLexicalOnly>>;
  try {
    [vectorHits, lexicalRows] = await Promise.all([
      client.queryNamedVector({
        workspaceId,
        vectorName,
        vector: queryVector,
        limit: filter.titlePrefix ? Math.min(oversample * 2, 400) : oversample,
        filter,
        ...(typeof filter.minSimilarity === 'number' ? { scoreThreshold: filter.minSimilarity } : {}),
      }),
      runLexical
        ? dbMatchChunksLexicalOnly(workspaceId, queryText, oversample, filter)
        : Promise.resolve([]),
    ]);
  } catch (err) {
    console.warn(
      `[qdrant] search failed for workspace ${workspaceId}, falling back to Postgres hybrid:`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }

  // Hydrate Qdrant vector hit IDs strictly through RLS-fenced Postgres so any
  // deleted document, unauthorized workspace, or titlePrefix mismatch is dropped.
  const hydratedById = await dbHydrateChunksForSearch(
    workspaceId,
    vectorHits.map((h) => h.chunkId),
    filter
  );

  // Build dense rank map ONLY over chunks verified alive in Postgres.
  const vecRank = new Map<string, { rank: number; similarity: number }>();
  let vRank = 0;
  for (const hit of vectorHits) {
    if (!hydratedById.has(hit.chunkId)) continue;
    if (typeof filter.minSimilarity === 'number' && hit.score < filter.minSimilarity) continue;
    vRank += 1;
    vecRank.set(hit.chunkId, { rank: vRank, similarity: hit.score });
  }

  // Build lexical rank map from Postgres lexical rows.
  const lexRank = new Map<string, { rank: number; lexicalScore: number }>();
  for (let i = 0; i < lexicalRows.length; i += 1) {
    const row = lexicalRows[i]!;
    lexRank.set(row.chunkId, { rank: i + 1, lexicalScore: row.lexicalScore });
    if (!hydratedById.has(row.chunkId)) {
      const { lexicalScore: _ignored, ...base } = row;
      hydratedById.set(row.chunkId, base);
    }
  }

  // Fuse both arms with Reciprocal Rank Fusion (k = 60), matching Postgres RRF.
  const allIds = new Set<string>([...Array.from(vecRank.keys()), ...Array.from(lexRank.keys())]);
  const fused: RagSearchMatch[] = [];
  for (const chunkId of Array.from(allIds)) {
    const base = hydratedById.get(chunkId);
    if (!base) continue;
    const v = vecRank.get(chunkId);
    const l = lexRank.get(chunkId);
    const score =
      (v ? 1 / (RRF_K + v.rank) : 0) +
      (l ? 1 / (RRF_K + l.rank) : 0);
    if (typeof filter.minScore === 'number' && score < filter.minScore) continue;
    fused.push({
      ...base,
      similarity: v ? v.similarity : null,
      lexicalScore: l ? l.lexicalScore : null,
      score,
    });
  }

  fused.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.chunkId.localeCompare(b.chunkId);
  });
  return fused.slice(0, matchCount);
}

/**
 * Two-stage visual multi-vector search via Qdrant (`muvera` HNSW prefetch ->
 * disk-backed `multi_vector` exact MaxSim rerank) followed strictly by live
 * RLS-enforced Postgres hydration (`dbHydrateChunksForSearch`).
 *
 * Any ghost-deleted or unauthorized chunk is dropped before returning. Returns
 * `null` on Qdrant outage so the caller can fall back to Postgres `halfvec`
 * MUVERA similarity search transparently.
 */
export async function searchWorkspaceMultiVectorWithQdrant(
  client: QdrantClient,
  workspaceId: string,
  muveraVector: number[],
  multiVector: number[][],
  matchCount = 10,
  filter: RagDbFilter = {}
): Promise<RagSearchMatch[] | null> {
  const oversample = Math.min(Math.max(matchCount * 2, 20), 200);
  const prefetchLimit = Math.min(Math.max(matchCount * 8, 60), 400);

  let hits: Array<{ chunkId: string; score: number }>;
  try {
    hits = await client.queryMultiVectorTwoStage({
      workspaceId,
      muveraVector,
      multiVector,
      limit: filter.titlePrefix ? Math.min(oversample * 2, 400) : oversample,
      prefetchLimit,
      filter,
      ...(typeof filter.minSimilarity === 'number' ? { scoreThreshold: filter.minSimilarity } : {}),
    });
  } catch (err) {
    console.warn(
      `[qdrant] two-stage multi-vector search failed for workspace ${workspaceId}, falling back to Postgres MUVERA:`,
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }

  const hydratedById = await dbHydrateChunksForSearch(
    workspaceId,
    hits.map((h) => h.chunkId),
    filter
  );

  const matches: RagSearchMatch[] = [];
  for (const hit of hits) {
    const base = hydratedById.get(hit.chunkId);
    if (!base) continue;
    if (typeof filter.minSimilarity === 'number' && hit.score < filter.minSimilarity) continue;
    if (typeof filter.minScore === 'number' && hit.score < filter.minScore) continue;
    matches.push({
      ...base,
      similarity: hit.score,
      lexicalScore: null,
      score: hit.score,
    });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.chunkId.localeCompare(b.chunkId);
  });
  return matches.slice(0, matchCount);
}

export interface WorkspaceDriftReport {
  workspaceId: string;
  postgresCount: number;
  qdrantCount: number;
  missingIds: number;
  orphanedIds: number;
  repaired: boolean;
}

export interface QdrantDriftReport {
  checkedWorkspaces: number;
  driftedWorkspaces: WorkspaceDriftReport[];
  orphanedDeadWorkspacePoints: number;
  repairedDeadWorkspaces: boolean;
  totalMissingRepaired: number;
  totalOrphansRemoved: number;
}

/**
 * Compares canonical Postgres embedded chunk counts against Qdrant per workspace
 * (plus detects points belonging to deleted workspaces). When `repair: true` (or
 * `deepCheck: true`), diffs exact chunk IDs for any drifted workspace and repairs
 * missing points + deletes orphaned points idempotently.
 */
export async function checkAndRepairQdrantDrift(
  client: QdrantClient,
  options: { workspaceId?: string; repair?: boolean; deepCheck?: boolean } = {}
): Promise<QdrantDriftReport> {
  const repair = options.repair === true;
  const deepCheck = options.deepCheck === true;
  const allWorkspaces = await dbListWorkspaceEmbeddedChunkCounts();
  const targetWorkspaces = options.workspaceId
    ? allWorkspaces.filter((w) => w.workspaceId === options.workspaceId)
    : allWorkspaces;

  const driftedWorkspaces: WorkspaceDriftReport[] = [];
  let sumLiveQdrant = 0;
  let totalMissingRepaired = 0;
  let totalOrphansRemoved = 0;

  for (const ws of targetWorkspaces) {
    const qdrantCount = await client.countPoints(ws.workspaceId);
    sumLiveQdrant += qdrantCount;

    if (qdrantCount === ws.chunkCount && !deepCheck) {
      continue;
    }

    const [pgIdList, qIdList] = await Promise.all([
      dbListEmbeddedChunkIdsForWorkspace(ws.workspaceId),
      client.scrollPointIdsByWorkspace(ws.workspaceId),
    ]);
    const pgSet = new Set(pgIdList);
    const qSet = new Set(qIdList);

    const missing = pgIdList.filter((id) => !qSet.has(id));
    const orphaned = qIdList.filter((id) => !pgSet.has(id));
    if (missing.length === 0 && orphaned.length === 0) {
      continue;
    }

    let didRepair = false;
    if (repair) {
      if (orphaned.length > 0) {
        await client.deleteByPointIds(orphaned);
        totalOrphansRemoved += orphaned.length;
      }
      if (missing.length > 0) {
        for (let i = 0; i < missing.length; i += 256) {
          const slice = missing.slice(i, i + 256);
          const rows = await dbReadSpecificChunksForQdrant(ws.workspaceId, slice);
          const pts = buildQdrantPointsFromRows(rows);
          if (pts.length > 0) {
            await client.upsertPoints(pts);
            totalMissingRepaired += pts.length;
          }
        }
      }
      didRepair = true;
    }

    driftedWorkspaces.push({
      workspaceId: ws.workspaceId,
      postgresCount: ws.chunkCount,
      qdrantCount,
      missingIds: missing.length,
      orphanedIds: orphaned.length,
      repaired: didRepair,
    });
  }

  let orphanedDeadWorkspacePoints = 0;
  let repairedDeadWorkspaces = false;
  if (!options.workspaceId) {
    const totalInQdrant = await client.countPoints();
    // Adjust sumLiveQdrant for any repairs made above before comparing collection total.
    const liveExpectedAfter = sumLiveQdrant + totalMissingRepaired - totalOrphansRemoved;
    orphanedDeadWorkspacePoints = Math.max(0, totalInQdrant - liveExpectedAfter);
    if (orphanedDeadWorkspacePoints > 0 && repair) {
      await client.deleteOrphanedWorkspaces(allWorkspaces.map((w) => w.workspaceId));
      repairedDeadWorkspaces = true;
    }
  }

  return {
    checkedWorkspaces: targetWorkspaces.length,
    driftedWorkspaces,
    orphanedDeadWorkspacePoints,
    repairedDeadWorkspaces,
    totalMissingRepaired,
    totalOrphansRemoved,
  };
}
