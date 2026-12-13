/**
 * Embedding provider client (Slice 8)
 *
 * Embeddings come from the configured provider. There is no silent fake fallback:
 * if the provider is not configured the call fails closed, so a deployment cannot
 * quietly index meaningless vectors and later serve nonsense results.
 *
 * The deterministic local embedding lives in the pipeline module and is used by
 * tests only; it is never selected implicitly at runtime.
 */

export interface EmbeddingConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  dimensions: number;
}

// Stored as halfvec(1024) (Slice M1). qwen3-embedding:0.6b and Qwen3-VL-Embedding-2B
// both produce 1024d vectors (MRL-truncated when a model returns wider vectors).
export const DEFAULT_EMBEDDING_DIMENSIONS = 1024;

/**
 * Loads embedding provider configuration from the environment.
 * Returns null when unconfigured so callers can report a clear, non-fatal state.
 */
export function loadEmbeddingConfigFromEnv(): EmbeddingConfig | null {
  // A local provider (Ollama, llama.cpp, TEI) needs no credential, so naming either
  // a key or a base URL counts as configured. Requiring a key would make the
  // keyless local case indistinguishable from "no provider at all".
  //
  // Deliberately separate from the chat/completions credentials: the configured
  // InferHub gateway exposes no embeddings endpoint, so borrowing its key would
  // silently fail at ingest time. Point these at any OpenAI-compatible embeddings
  // provider.
  const apiKey = process.env['OCTO_EMBEDDING_API_KEY'] ?? '';
  const baseUrl = process.env['OCTO_EMBEDDING_BASE_URL'];
  if (!apiKey && !baseUrl) return null;

  return {
    apiKey,
    // host.docker.internal reaches the host from inside the container; a host-side
    // run uses http://localhost:11434/v1 instead.
    baseUrl: baseUrl ?? 'http://host.docker.internal:11434/v1',
    model: process.env['OCTO_EMBEDDING_MODEL'] ?? 'qwen3-embedding:0.6b',
    dimensions: Number(process.env['OCTO_EMBEDDING_DIMENSIONS'] ?? DEFAULT_EMBEDDING_DIMENSIONS),
  };
}

export interface EmbeddingResult {
  vectors: number[][];
  model: string;
  dimensions: number;
}

/**
 * Requests embeddings for a batch of texts.
 * Throws on provider failure or a dimension mismatch rather than returning a
 * partially valid batch.
 */
export async function embedTexts(
  config: EmbeddingConfig,
  texts: string[]
): Promise<EmbeddingResult> {
  if (texts.length === 0) {
    return { vectors: [], model: config.model, dimensions: config.dimensions };
  }

  const response = await fetch(`${config.baseUrl}/embeddings`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // A keyless local provider ignores auth; an empty bearer is just noise.
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: config.model, input: texts }),
  });

  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`EMBEDDING_PROVIDER_ERROR: ${response.status} ${detail.slice(0, 200)}`);
  }

  const payload = (await response.json()) as {
    data?: Array<{ embedding?: number[] }>;
    model?: string;
  };

  const vectors = (payload.data ?? []).map((item) =>
    truncateEmbedding(item.embedding ?? [], config.dimensions)
  );
  if (vectors.length !== texts.length) {
    throw new Error(
      `EMBEDDING_COUNT_MISMATCH: requested ${texts.length} embeddings, received ${vectors.length}`
    );
  }

  for (const vector of vectors) {
    if (vector.length !== config.dimensions) {
      throw new Error(
        `EMBEDDING_DIMENSION_MISMATCH: expected ${config.dimensions}, received ${vector.length}`
      );
    }
  }

  return {
    vectors,
    model: payload.model ?? config.model,
    dimensions: config.dimensions,
  };
}

/**
 * Cuts a Matryoshka embedding to its first `dimensions` values and L2-normalizes
 * the result. A vector already at (or below) that length is returned unchanged,
 * so a short vector still fails the dimension check.
 */
export function truncateEmbedding(vector: number[], dimensions: number): number[] {
  if (vector.length <= dimensions) return vector;
  const head = vector.slice(0, dimensions);
  const norm = Math.sqrt(head.reduce((sum, x) => sum + x * x, 0));
  return norm > 0 ? head.map((x) => x / norm) : head;
}

export const DEFAULT_MULTIMODAL_TIMEOUT_MS = 30_000;

export interface MultimodalEmbeddingConfig {
  apiKey: string;
  baseUrls: string[];
  model: string;
  dimensions: number;
  timeoutMs?: number;
}

export interface MultimodalInput {
  text?: string;
  imageUrl?: string;
  imageBase64?: string;
  mimeType?: string;
}

/**
 * Loads optional multimodal embedding configuration (e.g., Qwen3-VL-Embedding-2B
 * served via vLLM or an OpenAI-compatible multimodal endpoint). Supports a
 * comma-separated failover list of URLs, matching OCTO_READER_URL / OCTO_RERANK_URL.
 */
export function loadMultimodalEmbeddingConfigFromEnv(): MultimodalEmbeddingConfig | null {
  const rawUrls = process.env['OCTO_MULTIMODAL_EMBEDDING_URL'] ?? '';
  const baseUrls = rawUrls
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;

  const rawTimeout = process.env['OCTO_MULTIMODAL_EMBEDDING_TIMEOUT_MS'];
  const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : Number.NaN;
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined;

  return {
    apiKey: process.env['OCTO_MULTIMODAL_EMBEDDING_API_KEY'] ?? '',
    baseUrls,
    model: process.env['OCTO_MULTIMODAL_EMBEDDING_MODEL'] ?? 'Qwen/Qwen3-VL-Embedding-2B',
    dimensions: Number(
      process.env['OCTO_MULTIMODAL_EMBEDDING_DIMENSIONS'] ?? DEFAULT_EMBEDDING_DIMENSIONS
    ),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function serializeMultimodalItem(item: MultimodalInput): unknown {
  if (item.imageUrl || item.imageBase64) {
    const parts: Array<Record<string, unknown>> = [];
    if (item.text) parts.push({ type: 'text', text: item.text });
    if (item.imageUrl) parts.push({ type: 'image_url', image_url: { url: item.imageUrl } });
    if (item.imageBase64) {
      const mime = item.mimeType || 'image/png';
      const url = item.imageBase64.startsWith('data:')
        ? item.imageBase64
        : `data:${mime};base64,${item.imageBase64}`;
      parts.push({ type: 'image_url', image_url: { url } });
    }
    return { content: parts };
  }
  return item.text ?? '';
}

/**
 * Embeds text and/or visual inputs into the workspace's multimodal vector space,
 * trying configured endpoints in order with bounded timeouts so an asleep GPU
 * host falls back cleanly.
 */
export async function embedMultimodalInputs(
  config: MultimodalEmbeddingConfig,
  items: MultimodalInput[]
): Promise<EmbeddingResult> {
  if (items.length === 0) {
    return { vectors: [], model: config.model, dimensions: config.dimensions };
  }

  let lastError: Error | null = null;
  const input = items.map(serializeMultimodalItem);
  const timeoutMs = config.timeoutMs ?? DEFAULT_MULTIMODAL_TIMEOUT_MS;

  for (const baseUrl of config.baseUrls) {
    try {
      const response = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, input }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        const detail = await response.text();
        lastError = new Error(`MULTIMODAL_EMBEDDING_ERROR: ${response.status} ${detail.slice(0, 200)}`);
        continue;
      }

      const payload = (await response.json()) as {
        data?: Array<{ embedding?: number[] }>;
        model?: string;
      };
      const vectors = (payload.data ?? []).map((item) =>
        truncateEmbedding(item.embedding ?? [], config.dimensions)
      );
      if (vectors.length !== items.length) {
        throw new Error(
          `MULTIMODAL_EMBEDDING_COUNT_MISMATCH: requested ${items.length} embeddings, received ${vectors.length}`
        );
      }
      for (const vector of vectors) {
        if (vector.length !== config.dimensions) {
          throw new Error(
            `MULTIMODAL_EMBEDDING_DIMENSION_MISMATCH: expected ${config.dimensions}, received ${vector.length}`
          );
        }
      }
      return {
        vectors,
        model: payload.model ?? config.model,
        dimensions: config.dimensions,
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  throw lastError ?? new Error('MULTIMODAL_EMBEDDING_UNAVAILABLE: no multimodal embedding endpoint answered');
}

export const DEFAULT_MULTIVECTOR_MODEL = 'pplx-embed-v2-late-0.6b';
export const DEFAULT_MULTIVECTOR_DIM = 128;
export const DEFAULT_MUVERA_DIM = 1024;
export const DEFAULT_MULTIVECTOR_TIMEOUT_MS = 120_000;

export const DEFAULT_AUDIO_EMBEDDING_MODEL = 'embeddinggemma-2';
export const DEFAULT_AUDIO_EMBEDDING_DIM = 768;
export const DEFAULT_AUDIO_EMBEDDING_TIMEOUT_MS = 120_000;

export interface MultiVectorEmbeddingConfig {
  apiKey: string;
  baseUrls: string[];
  model: string;
  multiVectorDimensions: number;
  muveraDimensions: number;
  timeoutMs?: number;
}

export interface MultiVectorEmbeddingItem {
  muvera: number[];
  multiVector: number[][];
  tokenCount?: number;
}

export interface MultiVectorEmbeddingResult {
  items: MultiVectorEmbeddingItem[];
  model: string;
  multiVectorDimensions: number;
  muveraDimensions: number;
}

/**
 * Loads optional Phase 2 ColQwen3-4B + MUVERA multi-vector visual embedding config.
 * Supports a comma-separated failover list of URLs (`OCTO_MULTIVECTOR_URL`),
 * matching `OCTO_READER_URL` and `OCTO_RERANK_URL`.
 */
export function loadMultiVectorEmbeddingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): MultiVectorEmbeddingConfig | null {
  const rawUrls = env['OCTO_MULTIVECTOR_URL'] ?? '';
  const baseUrls = rawUrls
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;

  const parsePosInt = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };

  const rawTimeout = env['OCTO_MULTIVECTOR_TIMEOUT_MS'];
  const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : Number.NaN;
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined;

  return {
    apiKey: env['OCTO_MULTIVECTOR_API_KEY'] ?? '',
    baseUrls,
    model: (env['OCTO_MULTIVECTOR_MODEL'] ?? DEFAULT_MULTIVECTOR_MODEL).trim() || DEFAULT_MULTIVECTOR_MODEL,
    multiVectorDimensions: parsePosInt(
      env['OCTO_MULTIVECTOR_DIM'] ?? env['OCTO_QDRANT_MULTIVECTOR_DIM'],
      DEFAULT_MULTIVECTOR_DIM
    ),
    muveraDimensions: parsePosInt(
      env['OCTO_MUVERA_DIM'] ?? env['OCTO_QDRANT_MUVERA_DIM'],
      DEFAULT_MUVERA_DIM
    ),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function validateFiniteVector(vec: unknown, expectedDim: number, label: string): number[] {
  if (!Array.isArray(vec) || vec.length !== expectedDim) {
    throw new Error(
      `MULTIVECTOR_DIMENSION_MISMATCH: ${label} expected length ${expectedDim}, received ${Array.isArray(vec) ? vec.length : 'non-array'}`
    );
  }
  const out = new Array<number>(expectedDim);
  for (let i = 0; i < expectedDim; i += 1) {
    const raw = vec[i];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      throw new Error(`MULTIVECTOR_INVALID_VALUE: ${label}[${i}] is not a finite number`);
    }
    out[i] = raw;
  }
  return out;
}

/**
 * Embeds visual documents (images / PDF pages) or queries via the ColQwen3-4B +
 * MUVERA runner, returning both the compact 1024d MUVERA vector (Stage 1 prefetch)
 * and the N x 320d multi-vector patch embeddings (Stage 2 MaxSim).
 *
 * Fails closed on count/dimension mismatch; fails over across configured URLs on
 * HTTP/network/timeout errors so an asleep primary GPU falls back cleanly.
 */
export async function embedMultiVectorInputs(
  config: MultiVectorEmbeddingConfig,
  items: MultimodalInput[],
  inputType: 'document' | 'query',
  fetchImpl: typeof fetch = fetch
): Promise<MultiVectorEmbeddingResult> {
  if (items.length === 0) {
    return {
      items: [],
      model: config.model,
      multiVectorDimensions: config.multiVectorDimensions,
      muveraDimensions: config.muveraDimensions,
    };
  }

  let lastError: Error | null = null;
  const input = items.map(serializeMultimodalItem);
  const timeoutMs = config.timeoutMs ?? DEFAULT_MULTIVECTOR_TIMEOUT_MS;

  for (const baseUrl of config.baseUrls) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: config.model, input_type: inputType, input }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      continue;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      lastError = new Error(`MULTIVECTOR_EMBEDDING_ERROR: ${response.status} ${detail.slice(0, 200)}`);
      continue;
    }

    const payload = (await response.json()) as {
      data?: Array<{
        muvera?: unknown;
        embedding?: unknown;
        multi_vector?: unknown;
        token_count?: unknown;
      }>;
      model?: string;
    };

    const rawData = payload.data ?? [];
    if (rawData.length !== items.length) {
      throw new Error(
        `MULTIVECTOR_COUNT_MISMATCH: requested ${items.length} embeddings, received ${rawData.length}`
      );
    }

    const parsedItems: MultiVectorEmbeddingItem[] = rawData.map((entry, idx) => {
      const rawMuvera = entry.muvera ?? entry.embedding;
      const muvera = validateFiniteVector(rawMuvera, config.muveraDimensions, `data[${idx}].muvera`);
      const rawMulti = entry.multi_vector;
      if (!Array.isArray(rawMulti) || rawMulti.length === 0) {
        throw new Error(`MULTIVECTOR_EMPTY: data[${idx}].multi_vector must be a non-empty array of patch vectors`);
      }
      const multiVector = rawMulti.map((patch, pIdx) =>
        validateFiniteVector(patch, config.multiVectorDimensions, `data[${idx}].multi_vector[${pIdx}]`)
      );
      return {
        muvera,
        multiVector,
        ...(typeof entry.token_count === 'number' ? { tokenCount: entry.token_count } : {}),
      };
    });

    return {
      items: parsedItems,
      model: payload.model ?? config.model,
      multiVectorDimensions: config.multiVectorDimensions,
      muveraDimensions: config.muveraDimensions,
    };
  }

  throw lastError ?? new Error('MULTIVECTOR_EMBEDDING_UNAVAILABLE: no multi-vector embedding endpoint answered');
}

export interface AudioEmbeddingConfig {
  apiKey: string;
  baseUrls: string[];
  model: string;
  dimensions: number;
  timeoutMs?: number;
}

export interface AudioEmbeddingInput {
  text?: string;
  audioBase64?: string;
  audioUrl?: string;
  mimeType?: string;
}

export interface AudioEmbeddingResult {
  vectors: number[][];
  model: string;
  dimensions: number;
}

/**
 * Loads optional per-workspace EmbeddingGemma 2 (Apache 2.0, 768d) audio embedding config.
 * Supports a comma-separated failover list (`OCTO_AUDIO_EMBEDDING_URL`).
 */
export function loadAudioEmbeddingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): AudioEmbeddingConfig | null {
  const rawUrls = env['OCTO_AUDIO_EMBEDDING_URL'] ?? '';
  const baseUrls = rawUrls
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;

  const rawDim = env['OCTO_AUDIO_EMBEDDING_DIM'] ?? env['OCTO_QDRANT_AUDIO_DIM'];
  const parsedDim = rawDim ? Number.parseInt(rawDim, 10) : Number.NaN;
  const dimensions = Number.isFinite(parsedDim) && parsedDim > 0 ? parsedDim : DEFAULT_AUDIO_EMBEDDING_DIM;

  const rawTimeout = env['OCTO_AUDIO_EMBEDDING_TIMEOUT_MS'];
  const parsedTimeout = rawTimeout !== undefined ? Number(rawTimeout) : Number.NaN;
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : undefined;

  return {
    apiKey: env['OCTO_AUDIO_EMBEDDING_API_KEY'] ?? '',
    baseUrls,
    model:
      (env['OCTO_AUDIO_EMBEDDING_MODEL'] ?? DEFAULT_AUDIO_EMBEDDING_MODEL).trim() ||
      DEFAULT_AUDIO_EMBEDDING_MODEL,
    dimensions,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export async function embedAudioInputs(
  config: AudioEmbeddingConfig,
  items: AudioEmbeddingInput[],
  inputType: 'document' | 'query' = 'query',
  fetchImpl: typeof fetch = fetch
): Promise<AudioEmbeddingResult> {
  if (items.length === 0) {
    return { vectors: [], model: config.model, dimensions: config.dimensions };
  }

  const formattedInputs = items.map((item) => {
    if (item.audioBase64) {
      const mime = item.mimeType || 'audio/wav';
      return { audio_url: `data:${mime};base64,${item.audioBase64}`, ...(item.text ? { text: item.text } : {}) };
    }
    if (item.audioUrl) {
      return { audio_url: item.audioUrl, ...(item.text ? { text: item.text } : {}) };
    }
    return item.text ?? '';
  });

  const timeoutMs = config.timeoutMs ?? DEFAULT_AUDIO_EMBEDDING_TIMEOUT_MS;
  let lastError: Error | null = null;

  for (const baseUrl of config.baseUrls) {
    const endpoint = baseUrl.endsWith('/embeddings') ? baseUrl : `${baseUrl}/embeddings`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`;

    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config.model, input: formattedInputs, input_type: inputType }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      continue;
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      lastError = new Error(`AUDIO_EMBEDDING_ERROR: ${response.status} ${detail.slice(0, 200)}`);
      continue;
    }

    const payload = (await response.json()) as {
      data?: Array<{ embedding?: unknown }>;
      model?: string;
    };
    const rawData = payload.data ?? [];
    if (rawData.length !== items.length) {
      throw new Error(`AUDIO_EMBEDDING_COUNT_MISMATCH: requested ${items.length}, received ${rawData.length}`);
    }

    const vectors = rawData.map((entry, idx) =>
      validateFiniteVector(entry.embedding, config.dimensions, `audio[${idx}]`)
    );
    return {
      vectors,
      model: payload.model ?? config.model,
      dimensions: config.dimensions,
    };
  }

  throw lastError ?? new Error('AUDIO_EMBEDDING_UNAVAILABLE: no audio embedding endpoint answered');
}
