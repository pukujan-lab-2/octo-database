/**
 * Reranking for retrieval (issue #365, part 3).
 *
 * When OCTO_RERANK_URL is set, every query (unless it sends `rerank: false`) takes a
 * wider hybrid candidate set and a small cross-encoder (bge-reranker-v2-m3 served by
 * llama.cpp `llama-server --reranking`, behind llama-swap so it starts cold on
 * demand) re-scores each candidate against the query. The response shape is unchanged apart from
 * `rerankScore` on each match and `reranked` on the response.
 *
 * Env:
 *   OCTO_RERANK_URL                 base URL of a `/v1/rerank` server, e.g. http://host.docker.internal:8095/v1.
 *                                   Several comma-separated URLs are tried in order.
 *   OCTO_RERANK_MODEL               model name sent to the server (default bge-reranker)
 *   OCTO_MULTIMODAL_RERANK_URL      optional comma-separated failover list for a visual/multimodal
 *                                   reranker (e.g. Qwen3-VL-Reranker-2B)
 *   OCTO_MULTIMODAL_RERANK_MODEL    model name sent to the multimodal reranker (default Qwen/Qwen3-VL-Reranker-2B)
 *   OCTO_MULTIMODAL_RERANK_API_KEY  optional bearer token for the multimodal reranker
 */

export interface RerankConfig {
  baseUrls: string[];
  model: string;
}

export interface MultimodalRerankConfig {
  baseUrls: string[];
  model: string;
  apiKey?: string;
}

export interface MultimodalRerankQuery {
  text?: string;
  imageUrl?: string;
  imageBase64?: string;
}

export interface MultimodalRerankCandidate {
  text?: string;
  imageUrl?: string;
  imageBase64?: string;
  modality?: string;
}

/**
 * How many hybrid candidates the reranker sees for a final `limit`. Kept small: on
 * the Pro's M1 the cross-encoder scores about 2,000 tokens a second, so 20
 * candidates add roughly 2-4 s to a warm query.
 */
export function rerankCandidateCount(limit: number): number {
  return Math.min(Math.max(limit * 2, 20), 50);
}

export function loadRerankConfigFromEnv(): RerankConfig | null {
  const baseUrls = (process.env['OCTO_RERANK_URL'] ?? '')
    .split(',')
    .map((url) => url.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;
  return { baseUrls, model: process.env['OCTO_RERANK_MODEL'] ?? 'bge-reranker' };
}

export function loadMultimodalRerankConfigFromEnv(): MultimodalRerankConfig | null {
  const baseUrls = (process.env['OCTO_MULTIMODAL_RERANK_URL'] ?? '')
    .split(',')
    .map((url) => url.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;
  const apiKey = process.env['OCTO_MULTIMODAL_RERANK_API_KEY'] ?? '';
  return {
    baseUrls,
    model: process.env['OCTO_MULTIMODAL_RERANK_MODEL'] ?? 'Qwen/Qwen3-VL-Reranker-2B',
    ...(apiKey ? { apiKey } : {}),
  };
}

/**
 * Scores each document against the query. Returns one score per document, in the
 * documents' order, from the first server that answers; null when none does, so
 * the caller can keep the hybrid order instead of failing the query.
 */
export async function rerankScores(config: RerankConfig, query: string, documents: string[]): Promise<number[] | null> {
  if (documents.length === 0) return [];
  for (const baseUrl of config.baseUrls) {
    try {
      // llama-swap answers /models before the model is loaded, so a cold GPU
      // machine is picked over a warm fallback; an unreachable one fails fast.
      const probe = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(5000) });
      if (!probe.ok) continue;
      const response = await fetch(`${baseUrl}/rerank`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.model, query, documents, top_n: documents.length }),
        // Covers a cold start (the model loads on the first request).
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { results?: Array<{ index: number; relevance_score: number }> };
      const scores = new Array<number>(documents.length).fill(Number.NEGATIVE_INFINITY);
      for (const result of body.results ?? []) {
        if (result.index >= 0 && result.index < documents.length) scores[result.index] = result.relevance_score;
      }
      return scores;
    } catch {
      // Unreachable or timed out: try the next one.
    }
  }
  return null;
}

function serializeMultimodalRerankItem(item: MultimodalRerankQuery | MultimodalRerankCandidate): unknown {
  if (item.imageUrl || item.imageBase64) {
    return {
      ...(item.text ? { text: item.text } : {}),
      ...(item.imageUrl ? { image_url: item.imageUrl } : {}),
      ...(item.imageBase64 ? { image_base64: item.imageBase64 } : {}),
    };
  }
  return item.text ?? '';
}

/**
 * Scores multimodal/visual candidates against a text or multimodal query, trying
 * configured endpoints in order with bounded timeouts. Returns null when no
 * server answers so the caller keeps the fused RRF order cleanly.
 */
export async function multimodalRerankScores(
  config: MultimodalRerankConfig,
  query: string | MultimodalRerankQuery,
  candidates: MultimodalRerankCandidate[]
): Promise<number[] | null> {
  if (candidates.length === 0) return [];
  const serializedQuery = typeof query === 'string' ? query : serializeMultimodalRerankItem(query);
  const documents = candidates.map(serializeMultimodalRerankItem);
  const authHeaders: Record<string, string> = config.apiKey
    ? { Authorization: `Bearer ${config.apiKey}` }
    : {};

  for (const baseUrl of config.baseUrls) {
    try {
      const probe = await fetch(`${baseUrl}/models`, {
        headers: authHeaders,
        signal: AbortSignal.timeout(5000),
      });
      if (!probe.ok) continue;
      const response = await fetch(`${baseUrl}/rerank`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          model: config.model,
          query: serializedQuery,
          documents,
          top_n: documents.length,
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) continue;
      const body = (await response.json()) as { results?: Array<{ index: number; relevance_score: number }> };
      const scores = new Array<number>(candidates.length).fill(Number.NEGATIVE_INFINITY);
      for (const result of body.results ?? []) {
        if (result.index >= 0 && result.index < candidates.length) {
          scores[result.index] = result.relevance_score;
        }
      }
      return scores;
    } catch {
      // Unreachable or timed out: try the next endpoint in the failover list.
    }
  }
  return null;
}

/**
 * Orders hybrid results by their rerank scores, highest first; equal scores keep
 * the hybrid order. Only reorders: it never adds, drops or changes a result.
 */
export function applyRerankScores<T>(results: T[], scores: number[]): Array<T & { rerankScore: number }> {
  return results
    .map((result, i) => ({ ...result, rerankScore: scores[i]! }))
    .sort((a, b) => b.rerankScore - a.rerankScore);
}
