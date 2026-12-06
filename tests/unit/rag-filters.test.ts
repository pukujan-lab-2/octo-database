/**
 * Unit tests: Slice M1 RAG v2 validators, 1024d embedding defaults & multimodal
 * failover client, structured metadata reference matcher, score thresholds,
 * cursor pagination, dual-space RRF fusion, reembed CLI parsing, and MCP parity.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OctoApi } from '../../src/mcp/client';
import { createOctoMcpServer } from '../../src/mcp/server';
import {
  DEFAULT_EMBEDDING_DIMENSIONS,
  embedMultimodalInputs,
  loadEmbeddingConfigFromEnv,
  loadMultimodalEmbeddingConfigFromEnv,
} from '../../src/rag/embeddings';
import {
  applyScoreThresholds,
  decodeDocumentsCursor,
  encodeDocumentsCursor,
  fuseSpaceMatches,
  matchesMetadataFilter,
  validateCollection,
  validateExternalId,
  validateMetadataFilter,
  validateMetadataObject,
  validateModality,
  validateQuerySpace,
  validateThresholds,
} from '../../src/rag/filters';
import { parseReembedArgs } from '../../scripts/reembed-rag';

describe('RAG v2 embedding defaults & multimodal client', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it('defaults to 1024 dimensions and qwen3-embedding:0.6b', () => {
    expect(DEFAULT_EMBEDDING_DIMENSIONS).toBe(1024);
    process.env['OCTO_EMBEDDING_BASE_URL'] = 'http://localhost:11434/v1';
    delete process.env['OCTO_EMBEDDING_MODEL'];
    delete process.env['OCTO_EMBEDDING_DIMENSIONS'];
    const cfg = loadEmbeddingConfigFromEnv();
    expect(cfg).toEqual({
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen3-embedding:0.6b',
      dimensions: 1024,
    });
  });

  it('loads multimodal failover endpoints from env and defaults to 1024d Qwen3-VL-Embedding-2B', () => {
    delete process.env['OCTO_MULTIMODAL_EMBEDDING_URL'];
    expect(loadMultimodalEmbeddingConfigFromEnv()).toBeNull();

    process.env['OCTO_MULTIMODAL_EMBEDDING_URL'] = 'http://gpu-1:8000/v1/, http://gpu-2:8000/v1';
    delete process.env['OCTO_MULTIMODAL_EMBEDDING_MODEL'];
    delete process.env['OCTO_MULTIMODAL_EMBEDDING_DIMENSIONS'];
    const cfg = loadMultimodalEmbeddingConfigFromEnv();
    expect(cfg).toEqual({
      apiKey: '',
      baseUrls: ['http://gpu-1:8000/v1', 'http://gpu-2:8000/v1'],
      model: 'Qwen/Qwen3-VL-Embedding-2B',
      dimensions: 1024,
    });
  });

  it('fails over across multimodal endpoints and truncates MRL vectors to configured dimensions', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('gpu sleeping', { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: 'Qwen/Qwen3-VL-Embedding-2B',
            data: [{ embedding: [3, 4, 12, 0] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await embedMultimodalInputs(
      {
        apiKey: 'secret',
        baseUrls: ['http://gpu-1:8000/v1', 'http://gpu-2:8000/v1'],
        model: 'Qwen/Qwen3-VL-Embedding-2B',
        dimensions: 2,
      },
      [{ text: 'diagram', imageUrl: 'https://example.com/a.png' }]
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.dimensions).toBe(2);
    expect(res.vectors[0]![0]).toBeCloseTo(0.6);
    expect(res.vectors[0]![1]).toBeCloseTo(0.8);
  });
});

describe('RAG v2 validators', () => {
  it('validates collections and defaults empty values to "default"', () => {
    expect(validateCollection(undefined)).toEqual({ ok: true, value: 'default' });
    expect(validateCollection('')).toEqual({ ok: true, value: 'default' });
    expect(validateCollection('editorial.posts_v2')).toEqual({ ok: true, value: 'editorial.posts_v2' });
    expect(validateCollection('Bad Space')).toMatchObject({ ok: false });
    expect(validateCollection('-starts-with-dash')).toMatchObject({ ok: false });
    expect(validateCollection('a'.repeat(65))).toMatchObject({ ok: false });
  });

  it('validates externalId, modality, space, and metadata objects including 16KB limit', () => {
    expect(validateExternalId(undefined)).toEqual({ ok: true, value: null });
    expect(validateExternalId('post:octo/launch')).toEqual({ ok: true, value: 'post:octo/launch' });
    expect(validateExternalId('   ')).toMatchObject({ ok: false });
    expect(validateExternalId('x'.repeat(257))).toMatchObject({ ok: false });

    expect(validateModality(undefined)).toEqual({ ok: true, value: 'text' });
    expect(validateModality('pdf_page')).toEqual({ ok: true, value: 'pdf_page' });
    expect(validateModality('audio')).toEqual({ ok: true, value: 'audio' });
    expect(validateModality('video')).toEqual({ ok: true, value: 'video' });
    expect(validateModality('image')).toEqual({ ok: true, value: 'image' });
    expect(validateModality('hologram')).toMatchObject({ ok: false });

    expect(validateQuerySpace(undefined)).toEqual({ ok: true, value: 'text' });
    expect(validateQuerySpace('multimodal')).toEqual({ ok: true, value: 'multimodal' });
    expect(validateQuerySpace('both')).toEqual({ ok: true, value: 'both' });
    expect(validateQuerySpace('invalid')).toMatchObject({ ok: false });

    expect(validateMetadataObject({ site: 'octo', year: 2026 })).toEqual({
      ok: true,
      value: { site: 'octo', year: 2026 },
    });
    expect(validateMetadataObject(['not-an-object'])).toMatchObject({ ok: false });
    expect(validateMetadataObject({ big: 'x'.repeat(17_000) })).toMatchObject({ ok: false });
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
    expect(validateMetadataFilter({ bad: { $gt: true } })).toMatchObject({ ok: false });
  });

  it('validates score thresholds', () => {
    expect(validateThresholds({ minSimilarity: 0.65, minScore: 0.01, minRerankScore: 0.2 })).toEqual({
      ok: true,
      value: { minSimilarity: 0.65, minScore: 0.01, minRerankScore: 0.2 },
    });
    expect(validateThresholds({ minSimilarity: 1.5 })).toMatchObject({ ok: false });
    expect(validateThresholds({ minSimilarity: -1.1 })).toMatchObject({ ok: false });
    expect(validateThresholds({ minScore: -0.1 })).toMatchObject({ ok: false });
    expect(validateThresholds({ minRerankScore: Number.NaN })).toMatchObject({ ok: false });
  });

  it('encodes and decodes document pagination cursors safely', () => {
    const cursor = {
      createdAt: '2026-12-05T10:00:00.000Z',
      documentId: '11111111-1111-4111-8111-111111111111',
    };
    const encoded = encodeDocumentsCursor(cursor);
    expect(decodeDocumentsCursor(encoded)).toEqual(cursor);
    expect(decodeDocumentsCursor('')).toBeNull();
    expect(decodeDocumentsCursor('not-valid-json')).toBeNull();
    expect(
      decodeDocumentsCursor(Buffer.from(JSON.stringify({ c: 'not-a-date', i: cursor.documentId })).toString('base64url'))
    ).toBeNull();
    expect(
      decodeDocumentsCursor(Buffer.from(JSON.stringify({ c: cursor.createdAt, i: 'not-a-uuid' })).toString('base64url'))
    ).toBeNull();
  });
});

describe('matchesMetadataFilter, applyScoreThresholds, and fuseSpaceMatches', () => {
  it('evaluates exact equality and all structured metadata operators', () => {
    const doc = { site: 'octo', kind: 'article', published: '2026-11-15', rating: 5, archived: false };
    expect(
      matchesMetadataFilter(doc, {
        site: 'octo',
        kind: { $in: ['article', 'news'] },
        published: { $gte: '2026-01-01', $lt: '2027-01-01' },
        rating: { $gt: 4, $lte: 5 },
        archived: { $ne: true },
        siteExists: { $exists: false },
        ratingExists: { $exists: false },
      })
    ).toBe(true);
    expect(matchesMetadataFilter(doc, { site: { $exists: true } })).toBe(true);
    expect(matchesMetadataFilter(doc, { rating: { $gt: 5 } })).toBe(false);
    expect(matchesMetadataFilter(doc, { archived: { $ne: false } })).toBe(false);
    expect(matchesMetadataFilter(doc, { missing: { $ne: 'x' } })).toBe(true);
    expect(matchesMetadataFilter(doc, { rating: { $gte: '5' } })).toBe(false);
  });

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

describe('reembed-rag CLI argument parser', () => {
  it('parses defaults and explicit flags', () => {
    expect(parseReembedArgs([])).toEqual({
      workspaceId: null,
      space: 'text',
      batchSize: 32,
      rechunk: false,
    });
    expect(
      parseReembedArgs(['--workspace', '11111111-1111-4111-8111-111111111111', '--space', 'multimodal', '--batch', '64', '--rechunk'])
    ).toEqual({
      workspaceId: '11111111-1111-4111-8111-111111111111',
      space: 'multimodal',
      batchSize: 64,
      rechunk: true,
    });
    expect(() => parseReembedArgs(['--space', 'unknown'])).toThrow(/Invalid --space/);
  });
});

describe('MCP RAG v2 parity', () => {
  it('forwards collection, metadata, externalId, thresholds, space, and includeMediaUrls', async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: unknown, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const server = createOctoMcpServer(new OctoApi({ baseUrl: 'http://octo.test', token: 'octo_live_acc_test', fetchImpl }));
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'rag-v2-mcp-test', version: '0.0.0' });
    await Promise.all([server.connect(st), client.connect(ct)]);

    await client.callTool({
      name: 'ingest_document',
      arguments: {
        workspaceId: 'ws-1',
        title: 'Launch Post',
        text: 'Hello world',
        collection: 'posts',
        metadata: { site: 'octo' },
        externalId: 'post:1',
        modality: 'image',
        mediaFileId: '22222222-2222-4222-8222-222222222222',
        locator: { page: 1 },
      },
    });
    await client.callTool({
      name: 'list_documents',
      arguments: { workspaceId: 'ws-1', collection: 'posts', titlePrefix: 'Launch' },
    });
    await client.callTool({
      name: 'query_workspace',
      arguments: {
        workspaceId: 'ws-1',
        query: 'launch',
        filter: { collection: 'posts', metadata: { site: 'octo' }, modality: 'image' },
        minSimilarity: 0.7,
        minScore: 0.01,
        space: 'both',
        includeMediaUrls: true,
      },
    });

    expect(calls[0]!.body).toMatchObject({
      workspaceId: 'ws-1',
      collection: 'posts',
      metadata: { site: 'octo' },
      externalId: 'post:1',
      modality: 'image',
      mediaFileId: '22222222-2222-4222-8222-222222222222',
      locator: { page: 1 },
    });
    expect(calls[1]!.url).toBe('http://octo.test/api/rag/documents?workspaceId=ws-1&collection=posts&titlePrefix=Launch');
    expect(calls[2]!.body).toMatchObject({
      workspaceId: 'ws-1',
      query: 'launch',
      filter: { collection: 'posts', metadata: { site: 'octo' }, modality: 'image' },
      minSimilarity: 0.7,
      minScore: 0.01,
      space: 'both',
      includeMediaUrls: true,
    });
  });
});

describe('BM25 follow-up migration contract (20261205010000_rag_v2_bm25_fallback.sql)', () => {
  const migrationPath = join(
    __dirname,
    '..',
    '..',
    'db',
    'migrations',
    '20261205010000_rag_v2_bm25_fallback.sql'
  );
  const sql = readFileSync(migrationPath, 'utf-8');

  it('includes paradedb in search_chunks_bm25 search_path so @@@ resolves on ParadeDB clusters', () => {
    const bm25Start = sql.indexOf('CREATE OR REPLACE FUNCTION octo.search_chunks_bm25(');
    const hybridStart = sql.indexOf('CREATE OR REPLACE FUNCTION octo.match_chunks_hybrid(');
    expect(bm25Start).toBeGreaterThan(-1);
    expect(hybridStart).toBeGreaterThan(bm25Start);

    const bm25Def = sql.slice(bm25Start, hybridStart);
    expect(bm25Def).toMatch(/SET search_path = octo,\s*paradedb,\s*public,\s*pg_temp/i);
    expect(bm25Def).toContain('c.content @@@ $2');
  });

  it('falls back to filtered FTS when BM25 returns 0 rows or under-fills many-mode results', () => {
    const hybridStart = sql.indexOf('CREATE OR REPLACE FUNCTION octo.match_chunks_hybrid(');
    const hybridDef = sql.slice(hybridStart);

    // 'all' and 'few' modes fall back to FTS if BM25 produces 0 rows.
    expect(hybridDef).toContain('NOT EXISTS (SELECT 1 FROM lex_bm25_all)');
    expect(hybridDef).toContain('NOT EXISTS (SELECT 1 FROM lex_bm25_few)');

    // 'many' mode mirrors vec_many -> vec_exact with filtered FTS fallback + dedupe.
    expect(hybridDef).toContain('lex_bm25_many AS MATERIALIZED');
    expect(hybridDef).toContain('lex_fts_fallback AS');
    expect(hybridDef).toContain('(SELECT count(*) FROM lex_bm25_many) < match_count * 4');
    expect(hybridDef).toContain('WHERE NOT EXISTS (SELECT 1 FROM lex_bm25_many b WHERE b.chunk_id = f.chunk_id)');

    // Filtered FTS fallback applies every v2 filter pre-limit.
    const fallbackSection = hybridDef.slice(hybridDef.indexOf('lex_fts_fallback AS'));
    expect(fallbackSection).toContain('filter_collection');
    expect(fallbackSection).toContain('filter_collections');
    expect(fallbackSection).toContain('octo.metadata_matches(d.metadata, filter_metadata)');
    expect(fallbackSection).toContain('filter_modality');
    expect(fallbackSection).toContain('filter_latest_only');
  });

  it('is strictly additive and idempotent with no bare transaction control', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    expect(sql).not.toMatch(/DROP FUNCTION/i);
  });
});
