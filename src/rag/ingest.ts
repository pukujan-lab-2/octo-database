/**
 * Turning a source into indexable chunks, and the `rag_ingest_file` job (issue #365).
 *
 * Text sources go through the character chunker. A PDF is read page by page: with a
 * reader configured, each page's Markdown becomes passages (table rows kept with
 * their header) and every passage whose numbers are not on that page's text layer
 * is dropped; without one, each page's text layer is chunked. Every PDF chunk
 * records its page.
 */

import { CompressionAlgorithm, decompressFromStorage } from '../storage/compression';
import type { ObjectStore } from '../storage/object-store';
import {
  embedAudioInputs,
  embedMultimodalInputs,
  embedMultiVectorInputs,
  embedTexts,
  type AudioEmbeddingConfig,
  type EmbeddingConfig,
  type MultimodalEmbeddingConfig,
  type MultimodalInput,
  type MultiVectorEmbeddingConfig,
  type MultiVectorEmbeddingItem,
} from './embeddings';
import type { ChunkModality } from './filters';
import { passages, unknownNumbers } from './passages';
import { readPdf, type PdfPage, type ReaderConfig } from './reader';
import { chunkKey, chunkText, contentHash, estimateTokens, extractText, type Chunk, type ChunkConfig } from './pipeline';

// The config identity every ingest path writes. Changing the chunker name is how a
// changed chunker is told apart from rows written by the old one (issue #357).
export const RAG_MODEL_VERSION = 'v1';
export const RAG_CHUNKER = 'paragraph-aware-v2';
export const RAG_PDF_CHUNKER = 'page-passages-v1';
export const RAG_MULTIMODAL_CHUNKER = 'multimodal-asset-v1';
export const RAG_PDF_MULTIMODAL_CHUNKER = 'pdf-page-multimodal-v1';
export const RAG_MULTIVECTOR_IMAGE_CHUNKER = 'pplx-v2-late-muvera-image-v1';
export const RAG_MULTIVECTOR_PDF_CHUNKER = 'pplx-v2-late-muvera-pdf-v1';
export const RAG_AUDIO_CHUNKER = 'embeddinggemma2-audio-v1';
export const RAG_CHUNK_SIZE = 800;
export const RAG_CHUNK_OVERLAP = 100;
const EMBED_BATCH = 32;
const MULTIMODAL_EMBED_BATCH = 8;
const MULTIVECTOR_EMBED_BATCH = 4;
const INDEXABLE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const INDEXABLE_AUDIO_MIMES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
  'audio/mp3',
  'audio/flac',
  'audio/ogg',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/webm',
]);

export function ragChunkConfig(embedding: EmbeddingConfig, chunker = RAG_CHUNKER): ChunkConfig {
  return {
    model: embedding.model,
    modelVersion: RAG_MODEL_VERSION,
    dimensions: embedding.dimensions,
    chunker,
    chunkSize: RAG_CHUNK_SIZE,
    chunkOverlap: RAG_CHUNK_OVERLAP,
  };
}

export function ragMultimodalChunkConfig(
  multimodal: MultimodalEmbeddingConfig,
  chunker = RAG_MULTIMODAL_CHUNKER
): ChunkConfig {
  return {
    model: multimodal.model,
    modelVersion: RAG_MODEL_VERSION,
    dimensions: multimodal.dimensions,
    chunker,
    chunkSize: RAG_CHUNK_SIZE,
    chunkOverlap: 0,
  };
}

export function ragMultiVectorChunkConfig(
  multiVector: MultiVectorEmbeddingConfig,
  chunker = RAG_MULTIVECTOR_IMAGE_CHUNKER
): ChunkConfig {
  return {
    model: multiVector.model,
    modelVersion: RAG_MODEL_VERSION,
    dimensions: multiVector.muveraDimensions,
    chunker,
    chunkSize: RAG_CHUNK_SIZE,
    chunkOverlap: 0,
  };
}

export function ragAudioChunkConfig(
  audio: AudioEmbeddingConfig,
  chunker = RAG_AUDIO_CHUNKER
): ChunkConfig {
  return {
    model: audio.model,
    modelVersion: RAG_MODEL_VERSION,
    dimensions: audio.dimensions,
    chunker,
    chunkSize: RAG_CHUNK_SIZE,
    chunkOverlap: 0,
  };
}

export type PagedChunk = Chunk & { page: number | null };

export type IngestChunk = PagedChunk & {
  modality?: ChunkModality;
  mediaFileId?: string | null;
  locator?: Record<string, unknown>;
};

export interface RenderedPdfPage {
  page: number;
  png: Buffer;
  text: string;
}

export interface PreparedSource {
  /** The text the chunks index; chunk offsets point into it. */
  extractedText: string;
  chunks: PagedChunk[];
  config: ChunkConfig;
  /** Passages dropped by the number check. */
  flagged: number;
  /** Rendered PDF page PNGs when available for multimodal page indexing. */
  renderedPages?: RenderedPdfPage[];
}

export function normalizeMimeType(mimeType: string): string {
  return mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
}

export function isPdf(mimeType: string): boolean {
  return normalizeMimeType(mimeType) === 'application/pdf';
}

/** Whether a file of this type is an image supported for multimodal indexing. */
export function isIndexableImage(mimeType: string): boolean {
  return INDEXABLE_IMAGE_MIMES.has(normalizeMimeType(mimeType));
}

/** Whether a file of this type is an audio file supported for opt-in audio indexing. */
export function isIndexableAudio(mimeType: string): boolean {
  return INDEXABLE_AUDIO_MIMES.has(normalizeMimeType(mimeType));
}

/** Whether a file of this type can be indexed for text document search. */
export function isIndexable(mimeType: string): boolean {
  return isPdf(mimeType) || extractText(mimeType, Buffer.alloc(0)) !== null;
}

/** Prepares a source for indexing, or returns null when its type cannot be read. */
export async function prepareSource(
  mimeType: string,
  bytes: Buffer,
  embedding: EmbeddingConfig,
  reader: ReaderConfig | null,
  options?: {
    renderPages?: boolean;
    readPdfPages?: (
      pdfBytes: Buffer,
      readerConfig: ReaderConfig | null,
      opts?: { renderPages?: boolean }
    ) => Promise<PdfPage[]>;
  }
): Promise<PreparedSource | null> {
  if (!isPdf(mimeType)) {
    const text = extractText(mimeType, bytes);
    if (text === null) return null;
    const config = ragChunkConfig(embedding);
    return {
      extractedText: text,
      chunks: chunkText(text, config).map((c) => ({ ...c, page: null })),
      config,
      flagged: 0,
    };
  }

  const config = ragChunkConfig(embedding, RAG_PDF_CHUNKER);
  const readFn = options?.readPdfPages ?? readPdf;
  const pages = await readFn(bytes, reader, { renderPages: options?.renderPages });
  const pieces: Array<{ page: number; text: string }> = [];
  const renderedPages: RenderedPdfPage[] = [];
  let flagged = 0;

  for (const page of pages) {
    if (page.png && page.png.byteLength > 0) {
      renderedPages.push({
        page: page.page,
        png: page.png,
        text: (page.markdown ?? page.textLayer).trim(),
      });
    }
    if (page.markdown === null) {
      for (const c of chunkText(page.textLayer, config)) pieces.push({ page: page.page, text: c.content.trim() });
      continue;
    }
    // A scan has no text layer to check against, so its passages are kept as read.
    const checkable = page.textLayer.trim().length > 0;
    for (const p of passages(page.markdown, page.page)) {
      if (checkable && unknownNumbers(p.text, page.textLayer).length > 0) {
        flagged += 1;
        continue;
      }
      // A passage over the chunk size (one very long paragraph) is still split.
      for (const c of chunkText(p.text, config)) pieces.push({ page: p.page, text: c.content });
    }
  }

  let extractedText = '';
  const chunks: PagedChunk[] = [];
  for (const piece of pieces) {
    if (!piece.text) continue;
    if (extractedText) extractedText += '\n\n';
    const startOffset = extractedText.length;
    extractedText += piece.text;
    chunks.push({
      chunkIndex: chunks.length,
      chunkKey: '',
      content: piece.text,
      startOffset,
      endOffset: extractedText.length,
      tokenEstimate: estimateTokens(piece.text),
      page: piece.page,
    });
  }
  return {
    extractedText,
    chunks,
    config,
    flagged,
    ...(renderedPages.length > 0 ? { renderedPages } : {}),
  };
}

/** Embeds texts in batches so a long document does not become one huge request. */
export async function embedInBatches(embedding: EmbeddingConfig, texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const { vectors: batch } = await embedTexts(embedding, texts.slice(i, i + EMBED_BATCH));
    vectors.push(...batch);
  }
  return vectors;
}

/** Embeds multimodal items in bounded batches so visual requests stay compact. */
export async function embedMultimodalInBatches(
  multimodal: MultimodalEmbeddingConfig,
  items: MultimodalInput[]
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < items.length; i += MULTIMODAL_EMBED_BATCH) {
    const { vectors: batch } = await embedMultimodalInputs(
      multimodal,
      items.slice(i, i + MULTIMODAL_EMBED_BATCH)
    );
    vectors.push(...batch);
  }
  return vectors;
}

/**
 * Embeds visual documents (images or rendered PDF pages) in bounded batches via
 * ColQwen3-4B + MUVERA so GPU memory and payload sizes stay strictly bounded.
 */
export async function embedMultiVectorInBatches(
  multiVector: MultiVectorEmbeddingConfig,
  items: MultimodalInput[]
): Promise<MultiVectorEmbeddingItem[]> {
  const results: MultiVectorEmbeddingItem[] = [];
  for (let i = 0; i < items.length; i += MULTIVECTOR_EMBED_BATCH) {
    const { items: batch } = await embedMultiVectorInputs(
      multiVector,
      items.slice(i, i + MULTIVECTOR_EMBED_BATCH),
      'document'
    );
    results.push(...batch);
  }
  return results;
}

export interface RagIngestOpsNote {
  workspaceId: string;
  eventType: string;
  errorCode: string;
  severity: 'warning' | 'error';
  detail: Record<string, unknown>;
}

export interface RagIngestDeps {
  store: ObjectStore;
  embedding: EmbeddingConfig | null;
  multimodalEmbedding?: MultimodalEmbeddingConfig | null;
  multiVectorEmbedding?: MultiVectorEmbeddingConfig | null;
  audioEmbedding?: AudioEmbeddingConfig | null;
  isAudioSearchEnabled?: (workspaceId: string) => Promise<boolean>;
  reader: ReaderConfig | null;
  loadFile: (
    workspaceId: string,
    fileId: string
  ) => Promise<{
    name: string;
    mimeType: string;
    storageKey: string;
    compressionAlgorithm?: CompressionAlgorithm | string | null;
  } | null>;
  ensureConfig: (
    workspaceId: string,
    config: ChunkConfig,
    embeddingSpace?: 'text' | 'multimodal' | 'audio'
  ) => Promise<string>;
  upsertVersion: (input: {
    workspaceId: string;
    title: string;
    contentHash: string;
    mimeType: string;
    byteSize: number;
    extractedText: string;
    fileId: string;
    collection?: string;
    metadata?: Record<string, unknown>;
    externalId?: string | null;
  }) => Promise<{ versionId: string; documentId: string; created: boolean }>;
  replaceChunks: (
    workspaceId: string,
    versionId: string,
    configId: string,
    chunks: IngestChunk[],
    vectors: number[][],
    embeddingSpace?: 'text' | 'multimodal' | 'audio',
    multiVectorsByChunkKey?: Map<string, number[][]>
  ) => Promise<number>;
  recordOpsNote?: (note: RagIngestOpsNote) => Promise<void>;
  /** Optional override for PDF page reading (defaults to `readPdf`). */
  readPdfPages?: (
    pdfBytes: Buffer,
    readerConfig: ReaderConfig | null,
    opts?: { renderPages?: boolean }
  ) => Promise<PdfPage[]>;
}

type IngestResult =
  | { ok: true; detail: string }
  | { ok: false; code: string; summary: string; retryable?: boolean };

function extractPayloadDocOptions(payload: Record<string, unknown>): {
  collection?: string;
  metadata?: Record<string, unknown>;
  externalId?: string;
} {
  return {
    ...(typeof payload['collection'] === 'string' && payload['collection']
      ? { collection: payload['collection'] }
      : {}),
    ...(payload['metadata'] && typeof payload['metadata'] === 'object' && !Array.isArray(payload['metadata'])
      ? { metadata: payload['metadata'] as Record<string, unknown> }
      : {}),
    ...(typeof payload['externalId'] === 'string' && payload['externalId']
      ? { externalId: payload['externalId'] }
      : {}),
  };
}

/**
 * Indexes one uploaded file. The payload carries the file id only; the file record
 * pinned to the job's workspace is the authority for the object key and type.
 * Re-running converges: the same bytes map to the same version and chunk keys.
 */
export async function runRagIngestJob(
  job: { workspaceId: string; payload: Record<string, unknown> },
  deps: RagIngestDeps
): Promise<IngestResult> {
  const fileId = job.payload['fileId'];
  if (typeof fileId !== 'string') {
    return { ok: false, code: 'INVALID_PAYLOAD', summary: 'Job payload is missing fileId', retryable: false };
  }

  const file = await deps.loadFile(job.workspaceId, fileId);
  if (!file) return { ok: true, detail: `no-op: file ${fileId} no longer exists` };

  const rawBytes = await deps.store.get(file.storageKey);
  if (!rawBytes) return { ok: false, code: 'OBJECT_MISSING', summary: `No stored bytes for file ${fileId}` };
  const bytes = decompressFromStorage(rawBytes, file.compressionAlgorithm ?? 'none');

  const title =
    typeof job.payload['title'] === 'string' && job.payload['title'] ? job.payload['title'] : file.name;
  const docOptions = extractPayloadDocOptions(job.payload);

  // Audio files (WAV, MP3, FLAC, OGG, M4A, WebM) index into the `audio`
  // lane (`EmbeddingGemma 2`, 768d) whenever audio search is enabled (on by default).
  if (isIndexableAudio(file.mimeType)) {
    const audioEnabled = deps.isAudioSearchEnabled ? await deps.isAudioSearchEnabled(job.workspaceId) : true;
    if (!audioEnabled) {
      return {
        ok: true,
        detail: `skipped audio indexing for ${file.name}: opt-in audio search is disabled for this workspace`,
      };
    }
    const audioCfg = deps.audioEmbedding ?? null;
    if (!audioCfg) {
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.audio_skipped',
        errorCode: 'AUDIO_EMBEDDING_NOT_CONFIGURED',
        severity: 'warning',
        detail: { fileId, fileName: file.name, mimeType: file.mimeType },
      });
      return {
        ok: true,
        detail: `skipped audio indexing for ${file.name}: OCTO_AUDIO_EMBEDDING_URL is not configured`,
      };
    }
    const payloadCaption =
      typeof job.payload['caption'] === 'string' && job.payload['caption'].trim()
        ? job.payload['caption'].trim()
        : null;
    const caption = payloadCaption ?? title;
    const locator =
      job.payload['locator'] && typeof job.payload['locator'] === 'object' && !Array.isArray(job.payload['locator'])
        ? (job.payload['locator'] as Record<string, unknown>)
        : {};
    let audioVectors: number[][];
    try {
      const res = await embedAudioInputs(
        audioCfg,
        [{ audioBase64: bytes.toString('base64'), mimeType: normalizeMimeType(file.mimeType) }],
        'document'
      );
      audioVectors = res.vectors;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.audio_degraded',
        errorCode: 'AUDIO_EMBEDDING_UNAVAILABLE',
        severity: 'warning',
        detail: { fileId, fileName: file.name, mimeType: file.mimeType, error: message },
      });
      return { ok: true, detail: `audio indexing degraded for ${file.name}: ${message}` };
    }
    const audioChunkCfg = ragAudioChunkConfig(audioCfg);
    const audioConfigId = await deps.ensureConfig(job.workspaceId, audioChunkCfg, 'audio');
    const version = await deps.upsertVersion({
      workspaceId: job.workspaceId,
      title,
      contentHash: contentHash(bytes),
      mimeType: file.mimeType,
      byteSize: bytes.byteLength,
      extractedText: caption,
      fileId,
      ...docOptions,
    });
    const key = chunkKey(version.versionId, audioConfigId, 0);
    const audioChunk: IngestChunk = {
      chunkIndex: 0,
      chunkKey: key,
      content: caption,
      startOffset: 0,
      endOffset: caption.length,
      tokenEstimate: estimateTokens(caption),
      page: null,
      modality: 'audio',
      mediaFileId: fileId,
      locator,
    };
    const written = await deps.replaceChunks(
      job.workspaceId,
      version.versionId,
      audioConfigId,
      [audioChunk],
      audioVectors,
      'audio'
    );
    return { ok: true, detail: `indexed audio ${file.name}: ${written} audio chunk(s) (${audioCfg.model})` };
  }

  // Image files (PNG, JPEG, WebP) index directly into the `multimodal` space with
  // `modality = 'image'` and `media_file_id = fileId`. Unreachable or unset
  // multimodal endpoints degrade gracefully with an ops note so uploads are never
  // blocked or stranded in failure loops.
  if (isIndexableImage(file.mimeType)) {
    const multiVector = deps.multiVectorEmbedding ?? null;
    const multimodal = deps.multimodalEmbedding ?? null;
    if (!multiVector && !multimodal) {
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.multimodal_skipped',
        errorCode: 'MULTIMODAL_EMBEDDING_NOT_CONFIGURED',
        severity: 'warning',
        detail: { fileId, fileName: file.name, mimeType: file.mimeType },
      });
      return {
        ok: true,
        detail: `skipped multimodal image indexing for ${file.name}: neither OCTO_MULTIVECTOR_URL nor OCTO_MULTIMODAL_EMBEDDING_URL is configured`,
      };
    }

    const payloadCaption =
      typeof job.payload['caption'] === 'string' && job.payload['caption'].trim()
        ? job.payload['caption'].trim()
        : null;
    const caption = payloadCaption ?? title;
    const locator =
      job.payload['locator'] && typeof job.payload['locator'] === 'object' && !Array.isArray(job.payload['locator'])
        ? (job.payload['locator'] as Record<string, unknown>)
        : {};

    if (multiVector) {
      let mvItem: MultiVectorEmbeddingItem;
      try {
        const result = await embedMultiVectorInputs(
          multiVector,
          [
            {
              ...(payloadCaption ? { text: payloadCaption } : {}),
              imageBase64: bytes.toString('base64'),
              mimeType: normalizeMimeType(file.mimeType),
            },
          ],
          'document'
        );
        mvItem = result.items[0]!;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await deps.recordOpsNote?.({
          workspaceId: job.workspaceId,
          eventType: 'rag.multivector_degraded',
          errorCode: 'MULTIVECTOR_EMBEDDING_UNAVAILABLE',
          severity: 'warning',
          detail: { fileId, fileName: file.name, mimeType: file.mimeType, error: message },
        });
        return {
          ok: true,
          detail: `multi-vector image indexing degraded for ${file.name}: ${message}`,
        };
      }

      const mvConfig = ragMultiVectorChunkConfig(multiVector, RAG_MULTIVECTOR_IMAGE_CHUNKER);
      const mvConfigId = await deps.ensureConfig(job.workspaceId, mvConfig, 'multimodal');
      const version = await deps.upsertVersion({
        workspaceId: job.workspaceId,
        title,
        contentHash: contentHash(bytes),
        mimeType: file.mimeType,
        byteSize: bytes.byteLength,
        extractedText: caption,
        fileId,
        ...docOptions,
      });

      const key = chunkKey(version.versionId, mvConfigId, 0);
      const imageChunk: IngestChunk = {
        chunkIndex: 0,
        chunkKey: key,
        content: caption,
        startOffset: 0,
        endOffset: caption.length,
        tokenEstimate: estimateTokens(caption),
        page: null,
        modality: 'image',
        mediaFileId: fileId,
        locator,
      };
      const multiVectorsByChunkKey = new Map<string, number[][]>([[key, mvItem.multiVector]]);
      const written = await deps.replaceChunks(
        job.workspaceId,
        version.versionId,
        mvConfigId,
        [imageChunk],
        [mvItem.muvera],
        'multimodal',
        multiVectorsByChunkKey
      );
      return {
        ok: true,
        detail: `indexed image ${file.name}: ${written} multi-vector visual chunk(s) (${mvItem.multiVector.length} patches + MUVERA)`,
      };
    }

    let mmVectors: number[][];
    try {
      const result = await embedMultimodalInputs(multimodal!, [
        {
          ...(payloadCaption ? { text: payloadCaption } : {}),
          imageBase64: bytes.toString('base64'),
          mimeType: normalizeMimeType(file.mimeType),
        },
      ]);
      mmVectors = result.vectors;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.multimodal_degraded',
        errorCode: 'MULTIMODAL_EMBEDDING_UNAVAILABLE',
        severity: 'warning',
        detail: { fileId, fileName: file.name, mimeType: file.mimeType, error: message },
      });
      return {
        ok: true,
        detail: `multimodal image indexing degraded for ${file.name}: ${message}`,
      };
    }

    const mmConfig = ragMultimodalChunkConfig(multimodal!, RAG_MULTIMODAL_CHUNKER);
    const mmConfigId = await deps.ensureConfig(job.workspaceId, mmConfig, 'multimodal');
    const version = await deps.upsertVersion({
      workspaceId: job.workspaceId,
      title,
      contentHash: contentHash(bytes),
      mimeType: file.mimeType,
      byteSize: bytes.byteLength,
      extractedText: caption,
      fileId,
      ...docOptions,
    });

    const imageChunk: IngestChunk = {
      chunkIndex: 0,
      chunkKey: chunkKey(version.versionId, mmConfigId, 0),
      content: caption,
      startOffset: 0,
      endOffset: caption.length,
      tokenEstimate: estimateTokens(caption),
      page: null,
      modality: 'image',
      mediaFileId: fileId,
      locator,
    };
    const written = await deps.replaceChunks(
      job.workspaceId,
      version.versionId,
      mmConfigId,
      [imageChunk],
      mmVectors,
      'multimodal'
    );
    return {
      ok: true,
      detail: `indexed image ${file.name}: ${written} multimodal chunk(s)`,
    };
  }

  if (!deps.embedding) {
    return { ok: false, code: 'EMBEDDING_PROVIDER_NOT_CONFIGURED', summary: 'embeddings are not configured', retryable: false };
  }

  const multiVector = deps.multiVectorEmbedding ?? null;
  const multimodal = deps.multimodalEmbedding ?? null;
  const prepared = await prepareSource(file.mimeType, bytes, deps.embedding, deps.reader, {
    renderPages: Boolean(multiVector || multimodal),
    readPdfPages: deps.readPdfPages,
  });
  if (!prepared) {
    return { ok: false, code: 'EXTRACTION_UNSUPPORTED', summary: `cannot index ${file.mimeType}`, retryable: false };
  }

  const configId = await deps.ensureConfig(job.workspaceId, prepared.config, 'text');
  const version = await deps.upsertVersion({
    workspaceId: job.workspaceId,
    title,
    contentHash: contentHash(bytes),
    mimeType: file.mimeType,
    byteSize: bytes.byteLength,
    extractedText: prepared.extractedText,
    fileId,
    ...docOptions,
  });

  const chunks: IngestChunk[] = prepared.chunks.map((c) => ({
    ...c,
    chunkKey: chunkKey(version.versionId, configId, c.chunkIndex),
  }));
  const vectors = await embedInBatches(deps.embedding, chunks.map((c) => c.content));
  const written = await deps.replaceChunks(job.workspaceId, version.versionId, configId, chunks, vectors, 'text');

  // For PDFs with rendered page PNGs, run Step 2 visual page indexing after
  // PaddleOCR-VL + canonical text indexing completes. Prefers ColQwen3-4B +
  // MUVERA multi-vector indexing when configured; otherwise falls back to the
  // legacy single-vector multimodal embedder. Any visual failure degrades
  // gracefully with an ops note so text-space indexing always completes cleanly.
  let mmSummary = '';
  if (isPdf(file.mimeType) && multiVector && prepared.renderedPages && prepared.renderedPages.length > 0) {
    try {
      const mvItems = await embedMultiVectorInBatches(
        multiVector,
        prepared.renderedPages.map((p) => ({
          ...(p.text ? { text: p.text.slice(0, 1000) } : {}),
          imageBase64: p.png.toString('base64'),
          mimeType: 'image/png',
        }))
      );
      const mvConfig = ragMultiVectorChunkConfig(multiVector, RAG_MULTIVECTOR_PDF_CHUNKER);
      const mvConfigId = await deps.ensureConfig(job.workspaceId, mvConfig, 'multimodal');
      const multiVectorsByChunkKey = new Map<string, number[][]>();
      const mvChunks: IngestChunk[] = prepared.renderedPages.map((p, idx) => {
        const content = p.text || `${title} (page ${p.page})`;
        const key = chunkKey(version.versionId, mvConfigId, idx);
        multiVectorsByChunkKey.set(key, mvItems[idx]!.multiVector);
        return {
          chunkIndex: idx,
          chunkKey: key,
          content,
          startOffset: 0,
          endOffset: content.length,
          tokenEstimate: estimateTokens(content),
          page: p.page,
          modality: 'pdf_page',
          mediaFileId: fileId,
          locator: { page: p.page },
        };
      });
      const mvWritten = await deps.replaceChunks(
        job.workspaceId,
        version.versionId,
        mvConfigId,
        mvChunks,
        mvItems.map((it) => it.muvera),
        'multimodal',
        multiVectorsByChunkKey
      );
      mmSummary = `, ${mvWritten} multi-vector visual page chunks`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.multivector_degraded',
        errorCode: 'MULTIVECTOR_EMBEDDING_UNAVAILABLE',
        severity: 'warning',
        detail: {
          fileId,
          fileName: file.name,
          mimeType: file.mimeType,
          pages: prepared.renderedPages.length,
          error: message,
        },
      });
      mmSummary = ` (multi-vector page indexing degraded: ${message})`;
    }
  } else if (isPdf(file.mimeType) && multimodal && prepared.renderedPages && prepared.renderedPages.length > 0) {
    try {
      const mmVectors = await embedMultimodalInBatches(
        multimodal,
        prepared.renderedPages.map((p) => ({
          ...(p.text ? { text: p.text.slice(0, 1000) } : {}),
          imageBase64: p.png.toString('base64'),
          mimeType: 'image/png',
        }))
      );
      const mmConfig = ragMultimodalChunkConfig(multimodal, RAG_PDF_MULTIMODAL_CHUNKER);
      const mmConfigId = await deps.ensureConfig(job.workspaceId, mmConfig, 'multimodal');
      const mmChunks: IngestChunk[] = prepared.renderedPages.map((p, idx) => {
        const content = p.text || `${title} (page ${p.page})`;
        return {
          chunkIndex: idx,
          chunkKey: chunkKey(version.versionId, mmConfigId, idx),
          content,
          startOffset: 0,
          endOffset: content.length,
          tokenEstimate: estimateTokens(content),
          page: p.page,
          modality: 'pdf_page',
          mediaFileId: fileId,
          locator: { page: p.page },
        };
      });
      const mmWritten = await deps.replaceChunks(
        job.workspaceId,
        version.versionId,
        mmConfigId,
        mmChunks,
        mmVectors,
        'multimodal'
      );
      mmSummary = `, ${mmWritten} multimodal page chunks`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.recordOpsNote?.({
        workspaceId: job.workspaceId,
        eventType: 'rag.multimodal_degraded',
        errorCode: 'MULTIMODAL_EMBEDDING_UNAVAILABLE',
        severity: 'warning',
        detail: {
          fileId,
          fileName: file.name,
          mimeType: file.mimeType,
          pages: prepared.renderedPages.length,
          error: message,
        },
      });
      mmSummary = ` (multimodal page indexing degraded: ${message})`;
    }
  }

  return {
    ok: true,
    detail: `indexed ${file.name}: ${written} chunks${mmSummary}${prepared.flagged ? `, ${prepared.flagged} passages dropped by the number check` : ''}`,
  };
}
