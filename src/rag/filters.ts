/**
 * Validation and scoring helpers for RAG v2 (collections, structured metadata filters,
 * similarity/score thresholds, modalities, and dual-space RRF fusion).
 */

export const DEFAULT_COLLECTION = 'default';
export const COLLECTION_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const VALID_MODALITIES = ['text', 'image', 'pdf_page', 'audio', 'video'] as const;
export type ChunkModality = (typeof VALID_MODALITIES)[number];

export const VALID_EMBEDDING_SPACES = ['text', 'multimodal'] as const;
export type EmbeddingSpace = (typeof VALID_EMBEDDING_SPACES)[number];

export type QuerySpace = EmbeddingSpace | 'both';

const METADATA_OPERATORS = new Set(['$in', '$ne', '$gt', '$gte', '$lt', '$lte', '$exists']);
const MAX_METADATA_BYTES = 16_384;
const MAX_FILTER_KEYS = 32;
const MAX_IN_ITEMS = 100;

export interface RagQueryFilter {
  documentIds?: string[];
  titlePrefix?: string;
  latestVersionOnly?: boolean;
  collection?: string;
  collections?: string[];
  metadata?: Record<string, unknown>;
  modality?: ChunkModality;
}

export interface ScoreThresholds {
  minSimilarity?: number;
  minScore?: number;
  minRerankScore?: number;
}

export function validateCollection(value: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: DEFAULT_COLLECTION };
  }
  if (typeof value !== 'string' || !COLLECTION_RE.test(value)) {
    return {
      ok: false,
      error: 'collection must match ^[a-z0-9][a-z0-9._-]{0,63}$',
    };
  }
  return { ok: true, value };
}

export function validateExternalId(value: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
    return { ok: false, error: 'externalId must be a non-empty string up to 256 characters' };
  }
  return { ok: true, value: value.trim() };
}

export function validateModality(value: unknown): { ok: true; value: ChunkModality } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: 'text' };
  }
  if (typeof value !== 'string' || !(VALID_MODALITIES as readonly string[]).includes(value)) {
    return { ok: false, error: `modality must be one of ${VALID_MODALITIES.join(', ')}` };
  }
  return { ok: true, value: value as ChunkModality };
}

export function validateQuerySpace(value: unknown): { ok: true; value: QuerySpace } | { ok: false; error: string } {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: 'text' };
  }
  if (value !== 'text' && value !== 'multimodal' && value !== 'both') {
    return { ok: false, error: 'space must be one of text, multimodal, both' };
  }
  return { ok: true, value };
}

export function validateMetadataObject(
  value: unknown,
  field = 'metadata'
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return { ok: true, value: {} };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: `${field} must be a JSON object` };
  }
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, 'utf-8') > MAX_METADATA_BYTES) {
    return { ok: false, error: `${field} must be at most ${MAX_METADATA_BYTES} bytes` };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

function isScalar(v: unknown): boolean {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

export function validateMetadataFilter(
  value: unknown
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, error: 'filter.metadata must be a JSON object' };
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_FILTER_KEYS) {
    return { ok: false, error: `filter.metadata may contain at most ${MAX_FILTER_KEYS} keys` };
  }
  for (const [key, cond] of entries) {
    if (!key || key.startsWith('$') || key.length > 128) {
      return { ok: false, error: `filter.metadata key "${key}" is invalid` };
    }
    if (isScalar(cond)) continue;
    if (typeof cond !== 'object' || cond === null || Array.isArray(cond)) {
      return { ok: false, error: `filter.metadata.${key} must be a scalar or operator object` };
    }
    const opEntries = Object.entries(cond as Record<string, unknown>);
    if (opEntries.length === 0) {
      return { ok: false, error: `filter.metadata.${key} operator object cannot be empty` };
    }
    const hasDollar = opEntries.some(([op]) => op.startsWith('$'));
    if (!hasDollar) continue; // plain nested JSON object equality
    for (const [op, operand] of opEntries) {
      if (!METADATA_OPERATORS.has(op)) {
        return { ok: false, error: `filter.metadata.${key} has unsupported operator "${op}"` };
      }
      if (op === '$in') {
        if (!Array.isArray(operand) || operand.length === 0 || operand.length > MAX_IN_ITEMS || !operand.every(isScalar)) {
          return { ok: false, error: `filter.metadata.${key}.$in must be 1-${MAX_IN_ITEMS} scalar values` };
        }
      } else if (op === '$exists') {
        if (typeof operand !== 'boolean') {
          return { ok: false, error: `filter.metadata.${key}.$exists must be a boolean` };
        }
      } else if (op === '$ne') {
        if (!isScalar(operand)) {
          return { ok: false, error: `filter.metadata.${key}.$ne must be a scalar` };
        }
      } else {
        if (typeof operand !== 'number' && typeof operand !== 'string') {
          return { ok: false, error: `filter.metadata.${key}.${op} must be a number or string` };
        }
      }
    }
  }
  return { ok: true, value: value as Record<string, unknown> };
}

export function validateThresholds(input: {
  minSimilarity?: unknown;
  minScore?: unknown;
  minRerankScore?: unknown;
}): { ok: true; value: ScoreThresholds } | { ok: false; error: string } {
  const out: ScoreThresholds = {};
  if (input.minSimilarity !== undefined) {
    if (typeof input.minSimilarity !== 'number' || Number.isNaN(input.minSimilarity) || input.minSimilarity < -1 || input.minSimilarity > 1) {
      return { ok: false, error: 'minSimilarity must be a number between -1 and 1' };
    }
    out.minSimilarity = input.minSimilarity;
  }
  if (input.minScore !== undefined) {
    if (typeof input.minScore !== 'number' || Number.isNaN(input.minScore) || input.minScore < 0) {
      return { ok: false, error: 'minScore must be a non-negative number' };
    }
    out.minScore = input.minScore;
  }
  if (input.minRerankScore !== undefined) {
    if (typeof input.minRerankScore !== 'number' || Number.isNaN(input.minRerankScore)) {
      return { ok: false, error: 'minRerankScore must be a number' };
    }
    out.minRerankScore = input.minRerankScore;
  }
  return { ok: true, value: out };
}

/** Filters matches after reranking/fusion using caller-supplied score thresholds. */
export function applyScoreThresholds<
  T extends { similarity: number | null; score: number; rerankScore?: number }
>(matches: T[], thresholds: ScoreThresholds): T[] {
  return matches.filter((m) => {
    if (thresholds.minSimilarity !== undefined) {
      if (m.similarity === null || m.similarity < thresholds.minSimilarity) return false;
    }
    if (thresholds.minScore !== undefined && m.score < thresholds.minScore) {
      return false;
    }
    if (thresholds.minRerankScore !== undefined && m.rerankScore !== undefined && m.rerankScore < thresholds.minRerankScore) {
      return false;
    }
    return true;
  });
}

/**
 * Fuses matches from the `text` and `multimodal` embedding spaces by RRF (k=60),
 * keeping the highest similarity and merging provenance cleanly.
 */
export function fuseSpaceMatches<
  T extends { chunkId: string; similarity: number | null; lexicalScore: number | null; score: number }
>(textMatches: T[], multimodalMatches: T[]): T[] {
  const fused = new Map<string, T>();
  textMatches.forEach((m, i) => {
    fused.set(m.chunkId, { ...m, score: 1 / (60 + i + 1) });
  });
  multimodalMatches.forEach((m, i) => {
    const bonus = 1 / (60 + i + 1);
    const existing = fused.get(m.chunkId);
    if (existing) {
      const bestSim =
        existing.similarity === null
          ? m.similarity
          : m.similarity === null
            ? existing.similarity
            : Math.max(existing.similarity, m.similarity);
      fused.set(m.chunkId, { ...existing, similarity: bestSim, score: existing.score + bonus });
    } else {
      fused.set(m.chunkId, { ...m, score: bonus });
    }
  });
  return Array.from(fused.values()).sort(
    (a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0)
  );
}
