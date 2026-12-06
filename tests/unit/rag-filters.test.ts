/**
 * Unit tests: RAG v2 collections, structured metadata filters, thresholds,
 * modalities, and dual-space RRF fusion.
 */

import { describe, expect, it } from 'vitest';
import {
  applyScoreThresholds,
  fuseSpaceMatches,
  validateCollection,
  validateExternalId,
  validateMetadataFilter,
  validateMetadataObject,
  validateModality,
  validateQuerySpace,
  validateThresholds,
} from '../../src/rag/filters';

describe('RAG v2 validators', () => {
  it('validates collections and defaults empty values to "default"', () => {
    expect(validateCollection(undefined)).toEqual({ ok: true, value: 'default' });
    expect(validateCollection('')).toEqual({ ok: true, value: 'default' });
    expect(validateCollection('editorial.posts_v2')).toEqual({ ok: true, value: 'editorial.posts_v2' });
    expect(validateCollection('Bad Space')).toMatchObject({ ok: false });
    expect(validateCollection('-starts-with-dash')).toMatchObject({ ok: false });
  });

  it('validates externalId, modality, space, and metadata objects', () => {
    expect(validateExternalId(undefined)).toEqual({ ok: true, value: null });
    expect(validateExternalId('post:octo/launch')).toEqual({ ok: true, value: 'post:octo/launch' });
    expect(validateExternalId('   ')).toMatchObject({ ok: false });

    expect(validateModality(undefined)).toEqual({ ok: true, value: 'text' });
    expect(validateModality('pdf_page')).toEqual({ ok: true, value: 'pdf_page' });
    expect(validateModality('hologram')).toMatchObject({ ok: false });

    expect(validateQuerySpace(undefined)).toEqual({ ok: true, value: 'text' });
    expect(validateQuerySpace('both')).toEqual({ ok: true, value: 'both' });
    expect(validateQuerySpace('invalid')).toMatchObject({ ok: false });

    expect(validateMetadataObject({ site: 'octo', year: 2026 })).toEqual({
      ok: true,
      value: { site: 'octo', year: 2026 },
    });
    expect(validateMetadataObject(['not-an-object'])).toMatchObject({ ok: false });
  });

  it('validates structured metadata filters with operators', () => {
    expect(
      validateMetadataFilter({
        site: 'octo',
        kind: { $in: ['article', 'news'] },
        date: { $gte: '2026-01-01', $lt: '2027-01-01' },
        archived: { $ne: true },
        videoUrl: { $exists: true },
      })
    ).toMatchObject({ ok: true });

    expect(validateMetadataFilter({ bad: { $regex: '.*' } })).toMatchObject({ ok: false });
    expect(validateMetadataFilter({ bad: { $in: [] } })).toMatchObject({ ok: false });
    expect(validateMetadataFilter({ bad: { $exists: 'yes' } })).toMatchObject({ ok: false });
    expect(validateMetadataFilter({ $badKey: 'x' })).toMatchObject({ ok: false });
  });

  it('validates score thresholds', () => {
    expect(validateThresholds({ minSimilarity: 0.65, minScore: 0.01, minRerankScore: 0.2 })).toEqual({
      ok: true,
      value: { minSimilarity: 0.65, minScore: 0.01, minRerankScore: 0.2 },
    });
    expect(validateThresholds({ minSimilarity: 1.5 })).toMatchObject({ ok: false });
    expect(validateThresholds({ minScore: -0.1 })).toMatchObject({ ok: false });
  });
});

describe('applyScoreThresholds and fuseSpaceMatches', () => {
  it('filters matches below minSimilarity, minScore, and minRerankScore', () => {
    const matches = [
      { chunkId: 'a', similarity: 0.9, score: 0.03, rerankScore: 0.8 },
      { chunkId: 'b', similarity: 0.4, score: 0.02, rerankScore: 0.7 },
      { chunkId: 'c', similarity: null, score: 0.015, rerankScore: 0.9 },
      { chunkId: 'd', similarity: 0.85, score: 0.025, rerankScore: 0.1 },
    ];
    expect(
      applyScoreThresholds(matches, { minSimilarity: 0.7, minScore: 0.02, minRerankScore: 0.5 }).map(
        (m) => m.chunkId
      )
    ).toEqual(['a']);
  });

  it('fuses text and multimodal matches with RRF and boosts shared hits', () => {
    const textHits: Array<{ chunkId: string; similarity: number | null; lexicalScore: number | null; score: number }> = [
      { chunkId: 'shared', similarity: 0.7, lexicalScore: 0.5, score: 0.03 },
      { chunkId: 'text-only', similarity: 0.8, lexicalScore: 0.4, score: 0.02 },
    ];
    const mmHits: Array<{ chunkId: string; similarity: number | null; lexicalScore: number | null; score: number }> = [
      { chunkId: 'mm-only', similarity: 0.9, lexicalScore: null, score: 0.016 },
      { chunkId: 'shared', similarity: 0.85, lexicalScore: null, score: 0.015 },
    ];
    const fused = fuseSpaceMatches(textHits, mmHits);
    expect(fused[0]!.chunkId).toBe('shared');
    expect(fused[0]!.similarity).toBe(0.85);
    expect(fused.map((m) => m.chunkId)).toContain('mm-only');
    expect(fused.map((m) => m.chunkId)).toContain('text-only');
  });
});
