/**
 * Qdrant dedicated search backend client (3-Engine Architecture).
 *
 * Pure HTTP client (`fetch`, zero extra npm dependencies) targeting Qdrant's
 * REST API. Manages one tenant-fenced collection with four named vector spaces:
 *   - `text`:         dense single-vector text embeddings (default 1024d, Cosine, HNSW + int8)
 *   - `multimodal`:   legacy dense single-vector image/PDF-page embeddings (default 1024d, Cosine)
 *   - `muvera`:       compact MUVERA Fixed-Dimension Encoding proxy for visual multi-vectors
 *                     (default 1024d, Cosine, HNSW + int8) — Stage 1 fast candidate prefetch
 *   - `multi_vector`: full-precision ColQwen3 patch/token vectors (default 320d, Cosine,
 *                     `on_disk: true`, `hnsw_config: { m: 0 }`, `comparator: 'max_sim'`)
 *                     — Stage 2 exact late-interaction reranking on prefetched finalists
 *
 * Security invariants:
 *   - Every query, payload update, and delete ALWAYS injects a mandatory
 *     `workspace_id == workspaceId` `must` condition (`is_tenant: true` index).
 *   - Qdrant is strictly a rebuildable derived index: callers MUST hydrate
 *     canonical text, metadata, and media links from Postgres under live RLS.
 */

import type { RagQueryFilter } from './filters';

export const DEFAULT_QDRANT_COLLECTION = 'octo_chunks_v1';
export const DEFAULT_QDRANT_TEXT_DIM = 1024;
export const DEFAULT_QDRANT_MULTIMODAL_DIM = 1024;
export const DEFAULT_QDRANT_MUVERA_DIM = 1024;
export const DEFAULT_QDRANT_MULTIVECTOR_DIM = 128;
export const DEFAULT_QDRANT_AUDIO_DIM = 768;
export const DEFAULT_QDRANT_TIMEOUT_MS = 15_000;
const UPSERT_BATCH_SIZE = 128;
// Multi-vector points carry hundreds of patch vectors per page,
// so micro-batching keeps every HTTP PUT comfortably under Qdrant's 32 MB body cap.
const MULTIVECTOR_UPSERT_BATCH_SIZE = 2;

export type QdrantVectorName = 'text' | 'multimodal' | 'muvera' | 'multi_vector' | 'audio';

export interface QdrantConfig {
  url: string;
  apiKey?: string;
  collection: string;
  textDimensions: number;
  multimodalDimensions: number;
  muveraDimensions?: number;
  multiVectorDimensions: number;
  audioDimensions?: number;
  timeoutMs: number;
}

export interface QdrantPointPayload {
  workspace_id: string;
  document_id: string;
  document_version_id: string;
  collection: string;
  modality: string;
  title: string;
  version_number: number;
  is_latest: boolean;
  metadata: Record<string, unknown>;
}

export interface QdrantPointUpsert {
  id: string;
  vector: {
    text?: number[];
    multimodal?: number[];
    muvera?: number[];
    multi_vector?: number[][];
    audio?: number[];
  };
  payload: QdrantPointPayload;
}

export interface QdrantScoredHit {
  chunkId: string;
  score: number;
}

export interface QdrantFilterCondition {
  key?: string;
  match?: { value?: string | number | boolean; any?: Array<string | number | boolean> };
  range?: { gt?: number | string; gte?: number | string; lt?: number | string; lte?: number | string };
  is_null?: { key: string };
  is_empty?: { key: string };
}

export interface QdrantFilter {
  must: QdrantFilterCondition[];
  must_not?: QdrantFilterCondition[];
}

export interface QdrantHealthStatus {
  configured: boolean;
  healthy: boolean;
  collection: string;
  pointsCount?: number;
  error?: string;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Loads Qdrant settings from env, or null when `OCTO_QDRANT_URL` is unset. */
export function loadQdrantConfigFromEnv(env: NodeJS.ProcessEnv = process.env): QdrantConfig | null {
  const rawUrl = (env['OCTO_QDRANT_URL'] ?? '').trim().replace(/\/+$/, '');
  if (!rawUrl) return null;
  const apiKey = (env['OCTO_QDRANT_API_KEY'] ?? '').trim();
  const collection = (env['OCTO_QDRANT_COLLECTION'] ?? DEFAULT_QDRANT_COLLECTION).trim() || DEFAULT_QDRANT_COLLECTION;
  const textDimensions = parsePositiveInt(
    env['OCTO_QDRANT_TEXT_DIM'] ?? env['OCTO_EMBEDDING_DIMENSIONS'],
    DEFAULT_QDRANT_TEXT_DIM
  );
  const multimodalDimensions = parsePositiveInt(
    env['OCTO_QDRANT_MULTIMODAL_DIM'] ?? env['OCTO_MULTIMODAL_EMBEDDING_DIMENSIONS'],
    DEFAULT_QDRANT_MULTIMODAL_DIM
  );
  const muveraDimensions = parsePositiveInt(
    env['OCTO_QDRANT_MUVERA_DIM'] ?? env['OCTO_MUVERA_DIM'],
    DEFAULT_QDRANT_MUVERA_DIM
  );
  const multiVectorDimensions = parsePositiveInt(
    env['OCTO_QDRANT_MULTIVECTOR_DIM'] ?? env['OCTO_MULTIVECTOR_DIM'],
    DEFAULT_QDRANT_MULTIVECTOR_DIM
  );
  const audioDimensions = parsePositiveInt(
    env['OCTO_QDRANT_AUDIO_DIM'] ?? env['OCTO_AUDIO_EMBEDDING_DIM'],
    DEFAULT_QDRANT_AUDIO_DIM
  );
  const timeoutMs = parsePositiveInt(env['OCTO_QDRANT_TIMEOUT_MS'], DEFAULT_QDRANT_TIMEOUT_MS);
  return {
    url: rawUrl,
    ...(apiKey ? { apiKey } : {}),
    collection,
    textDimensions,
    multimodalDimensions,
    muveraDimensions,
    multiVectorDimensions,
    audioDimensions,
    timeoutMs,
  };
}

export type QdrantQueryFilter = Omit<RagQueryFilter, 'modality'> & { modality?: string };

/**
 * Translates an authenticated `workspaceId` and Octo's `RagQueryFilter` into a
 * Qdrant filter object. `workspace_id` is unconditionally enforced in `must`.
 */
export function buildQdrantFilter(workspaceId: string, filter: QdrantQueryFilter = {}): QdrantFilter {
  if (!workspaceId || !workspaceId.trim()) {
    throw new Error('QDRANT_WORKSPACE_REQUIRED: workspaceId is required on every Qdrant filter');
  }
  const must: QdrantFilterCondition[] = [{ key: 'workspace_id', match: { value: workspaceId } }];
  const mustNot: QdrantFilterCondition[] = [];

  if (filter.documentIds && filter.documentIds.length > 0) {
    must.push({ key: 'document_id', match: { any: filter.documentIds } });
  }
  if (filter.collection) {
    must.push({ key: 'collection', match: { value: filter.collection } });
  }
  if (filter.collections && filter.collections.length > 0) {
    must.push({ key: 'collection', match: { any: filter.collections } });
  }
  if (filter.modality) {
    must.push({ key: 'modality', match: { value: filter.modality } });
  }
  if (filter.latestVersionOnly === true) {
    must.push({ key: 'is_latest', match: { value: true } });
  }

  if (filter.metadata && Object.keys(filter.metadata).length > 0) {
    for (const [rawKey, cond] of Object.entries(filter.metadata)) {
      const payloadKey = `metadata.${rawKey}`;
      if (cond === null) {
        must.push({ is_null: { key: payloadKey } });
        continue;
      }
      if (typeof cond === 'string' || typeof cond === 'number' || typeof cond === 'boolean') {
        must.push({ key: payloadKey, match: { value: cond } });
        continue;
      }
      if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
        const opObj = cond as Record<string, unknown>;
        const range: NonNullable<QdrantFilterCondition['range']> = {};
        let hasRange = false;

        for (const [op, val] of Object.entries(opObj)) {
          if (op === '$in' && Array.isArray(val)) {
            const scalars = val.filter(
              (v): v is string | number | boolean =>
                typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
            );
            must.push({ key: payloadKey, match: { any: scalars } });
          } else if (op === '$ne') {
            if (val === null) {
              mustNot.push({ is_null: { key: payloadKey } });
            } else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
              mustNot.push({ key: payloadKey, match: { value: val } });
            }
          } else if (op === '$gt' && (typeof val === 'number' || typeof val === 'string')) {
            range.gt = val;
            hasRange = true;
          } else if (op === '$gte' && (typeof val === 'number' || typeof val === 'string')) {
            range.gte = val;
            hasRange = true;
          } else if (op === '$lt' && (typeof val === 'number' || typeof val === 'string')) {
            range.lt = val;
            hasRange = true;
          } else if (op === '$lte' && (typeof val === 'number' || typeof val === 'string')) {
            range.lte = val;
            hasRange = true;
          } else if (op === '$exists') {
            if (val === true) {
              mustNot.push({ is_empty: { key: payloadKey } });
            } else if (val === false) {
              must.push({ is_empty: { key: payloadKey } });
            }
          }
        }
        if (hasRange) {
          must.push({ key: payloadKey, range });
        }
      }
    }
  }

  return mustNot.length > 0 ? { must, must_not: mustNot } : { must };
}

export class QdrantClient {
  readonly config: QdrantConfig;
  private readonly fetchImpl: typeof fetch;
  private collectionReadyPromise: Promise<void> | null = null;

  constructor(config: QdrantConfig, options: { fetchImpl?: typeof fetch } = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'api-key': this.config.apiKey } : {}),
    };
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    options: { allow404?: boolean } = {}
  ): Promise<{ status: number; data: T | null }> {
    const response = await this.fetchImpl(`${this.config.url}${path}`, {
      method,
      headers: this.headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.config.timeoutMs),
    });
    if (options.allow404 && response.status === 404) {
      return { status: 404, data: null };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Qdrant ${method} ${path} failed (${response.status}): ${text.slice(0, 300)}`);
    }
    const text = await response.text();
    if (!text) return { status: response.status, data: null };
    return { status: response.status, data: JSON.parse(text) as T };
  }

  /**
   * Idempotently creates the collection with named vector spaces (`text`,
   * `multimodal`, `multi_vector`), disk-backed storage, int8 scalar quantization,
   * and tenant-aware payload indexes. Cached once ready; resets on failure.
   */
  async ensureCollection(): Promise<void> {
    if (!this.collectionReadyPromise) {
      this.collectionReadyPromise = this.bootstrapCollection().catch((err) => {
        this.collectionReadyPromise = null;
        throw err;
      });
    }
    return this.collectionReadyPromise;
  }

  private async bootstrapCollection(): Promise<void> {
    const col = encodeURIComponent(this.config.collection);
    const existing = await this.requestJson<{ result?: unknown }>('GET', `/collections/${col}`, undefined, {
      allow404: true,
    });
    if (existing.status === 404) {
      const muveraDimensions = this.config.muveraDimensions ?? DEFAULT_QDRANT_MUVERA_DIM;
      const stage1Quantization = {
        binary: {
          encoding: 'two_bits',
          query_encoding: 'scalar8bits',
          always_ram: true,
        },
      };
      await this.requestJson('PUT', `/collections/${col}`, {
        vectors: {
          text: {
            size: this.config.textDimensions,
            distance: 'Cosine',
            on_disk: true,
            quantization_config: stage1Quantization,
          },
          multimodal: {
            size: this.config.multimodalDimensions,
            distance: 'Cosine',
            on_disk: true,
            quantization_config: stage1Quantization,
          },
          muvera: {
            size: muveraDimensions,
            distance: 'Cosine',
            on_disk: true,
            quantization_config: stage1Quantization,
          },
          multi_vector: {
            size: this.config.multiVectorDimensions,
            distance: 'Cosine',
            on_disk: true,
            hnsw_config: { m: 0 },
            multivector_config: { comparator: 'max_sim' },
          },
          audio: {
            size: this.config.audioDimensions ?? DEFAULT_QDRANT_AUDIO_DIM,
            distance: 'Cosine',
            on_disk: true,
            quantization_config: stage1Quantization,
          },
        },
        on_disk_payload: true,
      });
    }

    const indexes: Array<{ field_name: string; field_schema: unknown }> = [
      { field_name: 'workspace_id', field_schema: { type: 'keyword', is_tenant: true } },
      { field_name: 'document_id', field_schema: 'keyword' },
      { field_name: 'document_version_id', field_schema: 'keyword' },
      { field_name: 'collection', field_schema: 'keyword' },
      { field_name: 'modality', field_schema: 'keyword' },
      { field_name: 'is_latest', field_schema: 'bool' },
    ];
    for (const idx of indexes) {
      await this.requestJson('PUT', `/collections/${col}/index?wait=true`, idx);
    }
  }

  /**
   * Idempotently upserts chunk points in bounded batches. Dense-only points
   * batch at 128/request; points carrying `multi_vector` patch matrices are
   * micro-batched at 2/request so large multi-page PDFs never exceed Qdrant's
   * HTTP request size limit.
   */
  async upsertPoints(points: QdrantPointUpsert[]): Promise<number> {
    if (points.length === 0) return 0;
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const densePoints: QdrantPointUpsert[] = [];
    const multiVectorPoints: QdrantPointUpsert[] = [];
    for (const pt of points) {
      if (pt.vector.multi_vector && pt.vector.multi_vector.length > 0) {
        multiVectorPoints.push(pt);
      } else {
        densePoints.push(pt);
      }
    }
    for (let i = 0; i < densePoints.length; i += UPSERT_BATCH_SIZE) {
      const batch = densePoints.slice(i, i + UPSERT_BATCH_SIZE);
      await this.requestJson('PUT', `/collections/${col}/points?wait=true`, { points: batch });
    }
    for (let i = 0; i < multiVectorPoints.length; i += MULTIVECTOR_UPSERT_BATCH_SIZE) {
      const batch = multiVectorPoints.slice(i, i + MULTIVECTOR_UPSERT_BATCH_SIZE);
      await this.requestJson('PUT', `/collections/${col}/points?wait=true`, { points: batch });
    }
    return points.length;
  }

  /** Updates payload fields on all points matching a workspace-fenced filter. */
  async setPayload(
    workspaceId: string,
    payload: Record<string, unknown>,
    extraMust: QdrantFilterCondition[] = []
  ): Promise<void> {
    if (!workspaceId.trim()) throw new Error('QDRANT_WORKSPACE_REQUIRED');
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    await this.requestJson('POST', `/collections/${col}/points/payload?wait=true`, {
      payload,
      filter: {
        must: [{ key: 'workspace_id', match: { value: workspaceId } }, ...extraMust],
      },
    });
  }

  /** Updates payload on every chunk belonging to one document inside a workspace. */
  async setPayloadByDocument(
    workspaceId: string,
    documentId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.setPayload(workspaceId, payload, [{ key: 'document_id', match: { value: documentId } }]);
  }

  /** Deletes all points for one or more documents inside a workspace. */
  async deleteByDocumentIds(workspaceId: string, documentIds: string[]): Promise<void> {
    if (documentIds.length === 0) return;
    if (!workspaceId.trim()) throw new Error('QDRANT_WORKSPACE_REQUIRED');
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    await this.requestJson('POST', `/collections/${col}/points/delete?wait=true`, {
      filter: {
        must: [
          { key: 'workspace_id', match: { value: workspaceId } },
          { key: 'document_id', match: { any: documentIds } },
        ],
      },
    });
  }

  /** Deletes all points for one document version inside a workspace. */
  async deleteByVersionId(workspaceId: string, documentVersionId: string): Promise<void> {
    if (!workspaceId.trim()) throw new Error('QDRANT_WORKSPACE_REQUIRED');
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    await this.requestJson('POST', `/collections/${col}/points/delete?wait=true`, {
      filter: {
        must: [
          { key: 'workspace_id', match: { value: workspaceId } },
          { key: 'document_version_id', match: { value: documentVersionId } },
        ],
      },
    });
  }

  /** Deletes every point belonging to a deleted workspace. */
  async deleteByWorkspace(workspaceId: string): Promise<void> {
    if (!workspaceId.trim()) throw new Error('QDRANT_WORKSPACE_REQUIRED');
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    await this.requestJson('POST', `/collections/${col}/points/delete?wait=true`, {
      filter: {
        must: [{ key: 'workspace_id', match: { value: workspaceId } }],
      },
    });
  }

  /** Deletes specific chunk point IDs directly (used by drift auto-repair for orphans). */
  async deleteByPointIds(pointIds: string[]): Promise<void> {
    if (pointIds.length === 0) return;
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    for (let i = 0; i < pointIds.length; i += UPSERT_BATCH_SIZE) {
      const batch = pointIds.slice(i, i + UPSERT_BATCH_SIZE);
      await this.requestJson('POST', `/collections/${col}/points/delete?wait=true`, {
        points: batch,
      });
    }
  }

  /** Exact point count in Qdrant for one workspace (or whole collection if omitted). */
  async countPoints(workspaceId?: string): Promise<number> {
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const body: Record<string, unknown> = {
      exact: true,
      ...(workspaceId
        ? { filter: { must: [{ key: 'workspace_id', match: { value: workspaceId } }] } }
        : {}),
    };
    const { data } = await this.requestJson<{ result?: { count?: number } }>(
      'POST',
      `/collections/${col}/points/count`,
      body
    );
    return Number(data?.result?.count ?? 0);
  }

  /** Scrolls all point IDs belonging to one workspace (payload & vectors omitted). */
  async scrollPointIdsByWorkspace(workspaceId: string, pageSize = 512): Promise<string[]> {
    if (!workspaceId.trim()) throw new Error('QDRANT_WORKSPACE_REQUIRED');
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const ids: string[] = [];
    let offset: string | number | null | undefined = undefined;
    while (true) {
      const body: Record<string, unknown> = {
        filter: { must: [{ key: 'workspace_id', match: { value: workspaceId } }] },
        limit: pageSize,
        with_payload: false,
        with_vector: false,
        ...(offset !== undefined && offset !== null ? { offset } : {}),
      };
      const { data } = await this.requestJson<{
        result?: {
          points?: Array<{ id: string | number }>;
          next_page_offset?: string | number | null;
        };
      }>('POST', `/collections/${col}/points/scroll`, body);
      const pts = data?.result?.points ?? [];
      for (const pt of pts) ids.push(String(pt.id));
      offset = data?.result?.next_page_offset;
      if (!offset || pts.length === 0) break;
    }
    return ids;
  }

  /** Deletes any points whose workspace_id is NOT in the set of live workspaces. */
  async deleteOrphanedWorkspaces(liveWorkspaceIds: string[]): Promise<void> {
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const body =
      liveWorkspaceIds.length > 0
        ? {
            filter: {
              must_not: [{ key: 'workspace_id', match: { any: liveWorkspaceIds } }],
            },
          }
        : { filter: {} };
    await this.requestJson('POST', `/collections/${col}/points/delete?wait=true`, body);
  }

  /**
   * Queries a named vector space (`text`, `multimodal`, or `multi_vector`) with
   * strict `workspace_id` tenant fencing. Returns chunk UUIDs + similarity scores.
   */
  async queryNamedVector(input: {
    workspaceId: string;
    vectorName: QdrantVectorName;
    vector: number[] | number[][];
    limit: number;
    filter?: QdrantQueryFilter;
    scoreThreshold?: number;
  }): Promise<QdrantScoredHit[]> {
    if (input.limit <= 0) return [];
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const qdrantFilter = buildQdrantFilter(input.workspaceId, input.filter);
    const body: Record<string, unknown> = {
      query: input.vector,
      using: input.vectorName,
      filter: qdrantFilter,
      limit: input.limit,
      with_payload: false,
      with_vector: false,
      ...(typeof input.scoreThreshold === 'number' ? { score_threshold: input.scoreThreshold } : {}),
    };
    const { data } = await this.requestJson<{
      result?: { points?: Array<{ id: string | number; score: number }> } | Array<{ id: string | number; score: number }>;
    }>('POST', `/collections/${col}/points/query`, body);

    const rawPoints = Array.isArray(data?.result)
      ? data.result
      : Array.isArray(data?.result?.points)
        ? data.result.points
        : [];
    return rawPoints.map((pt) => ({
      chunkId: String(pt.id),
      score: Number(pt.score),
    }));
  }

  /**
   * Executes Qdrant's official two-stage MUVERA + Multi-Vector late-interaction
   * search in one round trip:
   *   - Stage 1 (`prefetch`): fast HNSW scan over compact 1024d `muvera` vectors
   *     strictly fenced by `workspace_id` + caller metadata filters.
   *   - Stage 2 (`query`): exact full-precision `MaxSim` scoring over disk-backed
   *     320d `multi_vector` patches (`hnsw_config: { m: 0 }`) on the finalists,
   *     again fenced by `workspace_id`.
   */
  async queryMultiVectorTwoStage(input: {
    workspaceId: string;
    muveraVector: number[];
    multiVector: number[][];
    limit: number;
    prefetchLimit?: number;
    filter?: QdrantQueryFilter;
    scoreThreshold?: number;
  }): Promise<QdrantScoredHit[]> {
    if (input.limit <= 0) return [];
    await this.ensureCollection();
    const col = encodeURIComponent(this.config.collection);
    const qdrantFilter = buildQdrantFilter(input.workspaceId, input.filter);
    const prefetchLimit = Math.max(
      input.limit,
      Math.min(input.prefetchLimit ?? Math.max(input.limit * 8, 60), 400)
    );
    const body: Record<string, unknown> = {
      prefetch: [
        {
          query: input.muveraVector,
          using: 'muvera',
          filter: qdrantFilter,
          limit: prefetchLimit,
        },
      ],
      query: input.multiVector,
      using: 'multi_vector',
      filter: qdrantFilter,
      limit: input.limit,
      params: { quantization: { rescore: true } },
      with_payload: false,
      with_vector: false,
      ...(typeof input.scoreThreshold === 'number' ? { score_threshold: input.scoreThreshold } : {}),
    };
    const { data } = await this.requestJson<{
      result?: { points?: Array<{ id: string | number; score: number }> } | Array<{ id: string | number; score: number }>;
    }>('POST', `/collections/${col}/points/query`, body);

    const rawPoints = Array.isArray(data?.result)
      ? data.result
      : Array.isArray(data?.result?.points)
        ? data.result.points
        : [];
    return rawPoints.map((pt) => ({
      chunkId: String(pt.id),
      score: Number(pt.score),
    }));
  }

  /** Probes Qdrant liveness and collection point count for `/health`. */
  async health(): Promise<QdrantHealthStatus> {
    try {
      const ready = await this.fetchImpl(`${this.config.url}/readyz`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(Math.min(this.config.timeoutMs, 3000)),
      });
      if (!ready.ok) {
        return {
          configured: true,
          healthy: false,
          collection: this.config.collection,
          error: `readyz returned ${ready.status}`,
        };
      }
      const col = encodeURIComponent(this.config.collection);
      const info = await this.requestJson<{ result?: { points_count?: number } }>(
        'GET',
        `/collections/${col}`,
        undefined,
        { allow404: true }
      );
      return {
        configured: true,
        healthy: true,
        collection: this.config.collection,
        ...(typeof info.data?.result?.points_count === 'number'
          ? { pointsCount: info.data.result.points_count }
          : {}),
      };
    } catch (err) {
      return {
        configured: true,
        healthy: false,
        collection: this.config.collection,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
