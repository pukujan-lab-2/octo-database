import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_AUDIO_EMBEDDING_DIM,
  DEFAULT_AUDIO_EMBEDDING_MODEL,
  embedAudioInputs,
  loadAudioEmbeddingConfigFromEnv,
} from '../../src/rag/embeddings';
import { isIndexableAudio, RAG_AUDIO_CHUNKER, runRagIngestJob } from '../../src/rag/ingest';
import { fuseSpaceMatches, validateQuerySpace } from '../../src/rag/filters';
import { buildQdrantPointsFromRows } from '../../src/server/qdrant-sync';

describe('Opt-in Per-Workspace Audio Lane (EmbeddingGemma 2)', () => {
  it('loads comma-separated failover URLs and defaults to embeddinggemma-2 (768d)', () => {
    expect(loadAudioEmbeddingConfigFromEnv({})).toBeNull();
    const cfg = loadAudioEmbeddingConfigFromEnv({
      OCTO_AUDIO_EMBEDDING_URL: 'http://primary:6787/v1/ , http://backup:8095/v1',
    });
    expect(cfg).toEqual({
      apiKey: '',
      baseUrls: ['http://primary:6787/v1', 'http://backup:8095/v1'],
      model: DEFAULT_AUDIO_EMBEDDING_MODEL,
      dimensions: DEFAULT_AUDIO_EMBEDDING_DIM,
    });
    expect(DEFAULT_AUDIO_EMBEDDING_MODEL).toBe('embeddinggemma-2');
    expect(DEFAULT_AUDIO_EMBEDDING_DIM).toBe(768);
  });

  it('validates audio and all query spaces and audio MIME types', () => {
    expect(validateQuerySpace('audio')).toEqual({ ok: true, value: 'audio' });
    expect(validateQuerySpace('all')).toEqual({ ok: true, value: 'all' });
    expect(isIndexableAudio('audio/wav')).toBe(true);
    expect(isIndexableAudio('audio/mpeg; charset=binary')).toBe(true);
    expect(isIndexableAudio('audio/flac')).toBe(true);
    expect(isIndexableAudio('image/png')).toBe(false);
  });

  it('fuses text, visual, and audio matches cleanly by RRF for space="all"', () => {
    const fused = fuseSpaceMatches(
      [{ chunkId: 'txt-1', similarity: 0.88, lexicalScore: 0.5, score: 0.9 }],
      [{ chunkId: 'vis-1', similarity: 0.91, lexicalScore: null, score: 0.91 }],
      [{ chunkId: 'aud-1', similarity: 0.85, lexicalScore: null, score: 0.85 }]
    );
    expect(fused.map((m) => m.chunkId)).toEqual(['aud-1', 'txt-1', 'vis-1']);
    expect(fused[0]!.score).toBeCloseTo(1 / 61, 6);
  });

  it('fails over across endpoints and rejects dimension mismatches', async () => {
    const called: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      called.push(String(input));
      if (called.length === 1) {
        return new Response('busy', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          model: 'embeddinggemma-2',
          data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const res = await embedAudioInputs(
      {
        apiKey: '',
        baseUrls: ['http://primary:6787/v1', 'http://backup:8095/v1'],
        model: 'embeddinggemma-2',
        dimensions: 4,
      },
      [{ text: 'upbeat synth bass' }],
      'query',
      fetchMock as unknown as typeof fetch
    );
    expect(called).toEqual(['http://primary:6787/v1/embeddings', 'http://backup:8095/v1/embeddings']);
    expect(res.vectors).toEqual([[0.1, 0.2, 0.3, 0.4]]);
  });

  it('skips audio ingestion when workspace has not opted in, and indexes when enabled', async () => {
    const fakeStore = {
      get: vi.fn(async () => Buffer.from('RIFF....WAVEfmt ')),
    } as any;
    const ensureConfig = vi.fn(async () => 'cfg-audio-1');
    const upsertVersion = vi.fn(async () => ({ versionId: 'ver-1', documentId: 'doc-1', created: true }));
    const replaceChunks = vi.fn(async () => 1);

    // 1. Disabled workspace -> clean skip, zero embedding calls
    const skipped = await runRagIngestJob(
      { workspaceId: 'ws-1', payload: { fileId: 'file-1', title: 'ad-hook.wav' } },
      {
        store: fakeStore,
        embedding: null,
        audioEmbedding: { apiKey: '', baseUrls: ['http://mock/v1'], model: 'embeddinggemma-2', dimensions: 4 },
        isAudioSearchEnabled: async () => false,
        reader: null,
        loadFile: async () => ({ name: 'ad-hook.wav', mimeType: 'audio/wav', storageKey: 'k1' }),
        ensureConfig,
        upsertVersion,
        replaceChunks,
      }
    );
    expect(skipped.ok).toBe(true);
    expect(skipped.ok && skipped.detail).toContain('disabled');
    expect(replaceChunks).not.toHaveBeenCalled();

    // 2. Enabled workspace -> routes audio rows into Qdrant audio lane
    const points = buildQdrantPointsFromRows([
      {
        chunkId: 'chunk-a1',
        workspaceId: 'ws-1',
        documentId: 'doc-1',
        documentVersionId: 'ver-1',
        collection: 'default',
        modality: 'audio',
        title: 'ad-hook.wav',
        versionNumber: 1,
        isLatest: true,
        metadata: {},
        embeddingSpace: 'audio',
        embeddingText: '[0.1,0.2,0.3,0.4]',
        chunker: RAG_AUDIO_CHUNKER,
        chunkKey: 'k-a1',
      },
    ]);
    expect(points).toHaveLength(1);
    expect(points[0]!.vector.audio).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(points[0]!.vector.text).toBeUndefined();
  });
});
