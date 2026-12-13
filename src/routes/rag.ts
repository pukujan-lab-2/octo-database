/**
 * Retrieval: document ingestion and query (Slice 8 + Slice M1 RAG v2 machinery).
 *
 * Supports app-defined collections/namespaces, structured metadata + pre-limit
 * filters, similarity/score thresholds, batch ingest, bulk delete, keyset cursor
 * pagination, dual text/multimodal embedding spaces, and signed media handles
 * for multimodal reasoning.
 *
 * One route family, dispatched by src/server/index.ts. Returns true when this
 * family handled the request.
 */

import { signMediaUrl } from '../media/media-token';
import {
  embedAudioInputs,
  embedMultimodalInputs,
  embedMultiVectorInputs,
  embedTexts,
  loadAudioEmbeddingConfigFromEnv,
  loadEmbeddingConfigFromEnv,
  loadMultimodalEmbeddingConfigFromEnv,
  loadMultiVectorEmbeddingConfigFromEnv,
  type MultiVectorEmbeddingItem,
} from '../rag/embeddings';
import {
  applyScoreThresholds,
  COLLECTION_RE,
  decodeDocumentsCursor,
  encodeDocumentsCursor,
  fuseSpaceMatches,
  validateCollection,
  validateExternalId,
  validateMetadataFilter,
  validateMetadataObject,
  validateModality,
  validateQuerySpace,
  validateThresholds,
  type ChunkModality,
} from '../rag/filters';
import { fuseGraphMatches, GraphHit, parseGraphOption, RELATION_RE, seedDocuments } from '../rag/graph';
import {
  RAG_CHUNKER,
  RAG_CHUNK_OVERLAP,
  RAG_CHUNK_SIZE,
  RAG_MODEL_VERSION,
  embedInBatches,
  isIndexableAudio,
  isIndexableImage,
  ragChunkConfig,
} from '../rag/ingest';
import { chunkKey, chunkText, contentHash, extractText } from '../rag/pipeline';
import {
  applyRerankScores,
  loadMultimodalRerankConfigFromEnv,
  loadRerankConfigFromEnv,
  multimodalRerankScores,
  rerankCandidateCount,
  rerankScores,
} from '../rag/rerank';
import { authenticateRequest, keyWorkspaceMatches, requireScope, roleAllows, scopeDenied } from '../server/auth-context';
import {
  dbAddDocumentLinks,
  dbDeleteDocument,
  dbDeleteDocumentsFiltered,
  dbEnqueueJob,
  dbEnsureEmbeddingConfig,
  dbGetArchiveRecord,
  dbGetDocument,
  dbGetFileStorageStates,
  dbGetWorkspaceById,
  dbGetWorkspaceMembership,
  dbListDocumentLinks,
  dbListDocuments,
  dbMatchChunksHybrid,
  dbMatchLinkedChunks,
  dbRemoveDocumentLink,
  dbRenameDocument,
  dbReplaceChunksAndEmbeddings,
  dbUpsertDocumentVersion,
  dbWorkspaceHasAudioChunks,
  DocumentLink,
  type RagDbFilter,
} from '../server/db';
import { effectiveStorageTier, type EffectiveStorageTier } from '../storage/tiering';
import { readJsonObject, requireUuid, sendJson } from '../server/http';
import { attributeAgentAction } from '../server/ops';
import {
  getConfiguredQdrantClient,
  searchWorkspaceMultiVectorWithQdrant,
  searchWorkspaceWithQdrant,
  syncDeleteDocumentsBestEffortOrEnqueue,
  syncDocumentRenameBestEffortOrEnqueue,
  syncVersionBestEffortOrEnqueue,
} from '../server/qdrant-sync';
import { randomUUID } from 'crypto';
import { IncomingMessage, ServerResponse } from 'http';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BATCH_DOCUMENTS = 100;
const MAX_LIST_LIMIT = 500;

async function matchChunksHybridPreferred(
  workspaceId: string,
  queryText: string,
  queryVector: number[],
  matchCount: number,
  filter: RagDbFilter
): Promise<Awaited<ReturnType<typeof dbMatchChunksHybrid>>> {
  const client = getConfiguredQdrantClient();
  if (client) {
    const qdrantHits = await searchWorkspaceWithQdrant(
      client,
      workspaceId,
      queryText,
      queryVector,
      matchCount,
      filter
    );
    if (qdrantHits !== null) return qdrantHits;
  }
  return dbMatchChunksHybrid(workspaceId, queryText, queryVector, matchCount, filter);
}

async function matchChunksMultiVectorPreferred(
  workspaceId: string,
  queryText: string,
  muveraVector: number[],
  multiVector: number[][],
  matchCount: number,
  filter: RagDbFilter
): Promise<Awaited<ReturnType<typeof dbMatchChunksHybrid>>> {
  const client = getConfiguredQdrantClient();
  if (client) {
    const qdrantHits = await searchWorkspaceMultiVectorWithQdrant(
      client,
      workspaceId,
      muveraVector,
      multiVector,
      matchCount,
      filter
    );
    if (qdrantHits !== null) return qdrantHits;
  }
  // Transparent fallback to Postgres halfvec(1024) search using the 1024d MUVERA vector.
  return dbMatchChunksHybrid(workspaceId, queryText, muveraVector, matchCount, {
    ...filter,
    embeddingSpace: 'multimodal',
  });
}

interface NormalizedIngestDoc {
  title: string;
  text: string;
  mimeType: string;
  collection: string;
  metadata?: Record<string, unknown>;
  externalId: string | null;
  modality: ChunkModality;
  mediaFileId: string | null;
  locator: Record<string, unknown>;
}

function normalizeIngestItem(
  raw: Record<string, unknown>,
  defaultCollection: string
): { ok: true; doc: NormalizedIngestDoc } | { ok: false; error: string } {
  const { title, text, mimeType } = raw;
  if (typeof title !== 'string' || !title.trim() || typeof text !== 'string') {
    return { ok: false, error: 'each document requires non-empty title and string text' };
  }
  const col = validateCollection(raw['collection'] ?? defaultCollection);
  if (!col.ok) return col;
  const hasMetadata = raw['metadata'] !== undefined;
  const meta = validateMetadataObject(raw['metadata'], 'metadata');
  if (!meta.ok) return meta;
  const ext = validateExternalId(raw['externalId']);
  if (!ext.ok) return ext;
  const mod = validateModality(raw['modality']);
  if (!mod.ok) return mod;
  const loc = validateMetadataObject(raw['locator'], 'locator');
  if (!loc.ok) return loc;

  const mediaFileId = raw['mediaFileId'];
  if (mediaFileId !== undefined && mediaFileId !== null && mediaFileId !== '') {
    if (typeof mediaFileId !== 'string' || !UUID_RE.test(mediaFileId)) {
      return { ok: false, error: 'mediaFileId must be a valid UUID' };
    }
  }

  return {
    ok: true,
    doc: {
      title,
      text,
      mimeType: typeof mimeType === 'string' && mimeType ? mimeType : 'text/plain',
      collection: col.value,
      ...(hasMetadata ? { metadata: meta.value } : {}),
      externalId: ext.value,
      modality: mod.value,
      mediaFileId: typeof mediaFileId === 'string' && mediaFileId ? mediaFileId : null,
      locator: loc.value,
    },
  };
}

export async function handleRagRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const pathname = url.pathname;

  // 11. Retrieval: ingest and query (Slice 8 + RAG v2)
  // Ingest (single or batch): POST /api/rag/documents
  if (pathname === '/api/rag/documents' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, any>;
    const { workspaceId, title, text, fileId, documents } = parsed;

    if (!workspaceId) {
      sendJson(res, 400, {
        error: 'workspaceId and either documents[], fileId, or title and text, are required',
      });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    // Authorize workspace scope and membership BEFORE body validation or provider probing.
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to ingest documents' });
      return true;
    }

    const isBatch = Array.isArray(documents);
    if (!isBatch && !fileId && (!title || typeof text !== 'string')) {
      sendJson(res, 400, {
        error: 'workspaceId and either documents[], fileId, or title and text, are required',
      });
      return true;
    }
    if (fileId && !requireUuid(res, fileId, 'fileId')) return true;

    const defaultCol = validateCollection(parsed['collection']);
    if (!defaultCol.ok) {
      sendJson(res, 400, { error: defaultCol.error });
      return true;
    }

    let normalizedBatch: NormalizedIngestDoc[] = [];
    if (isBatch) {
      if (documents.length === 0 || documents.length > MAX_BATCH_DOCUMENTS) {
        sendJson(res, 400, { error: `documents must contain between 1 and ${MAX_BATCH_DOCUMENTS} items` });
        return true;
      }
      for (let i = 0; i < documents.length; i += 1) {
        const item = documents[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          sendJson(res, 400, { error: `documents[${i}] must be an object` });
          return true;
        }
        const norm = normalizeIngestItem(item as Record<string, unknown>, defaultCol.value);
        if (!norm.ok) {
          sendJson(res, 400, { error: `documents[${i}]: ${norm.error}` });
          return true;
        }
        normalizedBatch.push(norm.doc);
      }
    } else if (!fileId) {
      const norm = normalizeIngestItem(parsed, defaultCol.value);
      if (!norm.ok) {
        sendJson(res, 400, { error: norm.error });
        return true;
      }
      normalizedBatch = [norm.doc];
    } else {
      const metaCheck = validateMetadataObject(parsed['metadata'], 'metadata');
      if (!metaCheck.ok) {
        sendJson(res, 400, { error: metaCheck.error });
        return true;
      }
      const extCheck = validateExternalId(parsed['externalId']);
      if (!extCheck.ok) {
        sendJson(res, 400, { error: extCheck.error });
        return true;
      }
    }

    const embeddingConfig = loadEmbeddingConfigFromEnv();
    const multimodalConfig = loadMultimodalEmbeddingConfigFromEnv();
    const multiVectorConfig = loadMultiVectorEmbeddingConfigFromEnv();
    const audioEmbeddingConfig = loadAudioEmbeddingConfigFromEnv();
    const hasVisualEmbedding = Boolean(multiVectorConfig || multimodalConfig);

    // An uploaded file (PDF, text, image, or opt-in audio) is indexed by the queue worker.
    if (fileId && !isBatch) {
      if (!embeddingConfig && !hasVisualEmbedding && !audioEmbeddingConfig) {
        sendJson(res, 503, {
          error: 'EMBEDDING_PROVIDER_NOT_CONFIGURED: set OCTO_EMBEDDING_BASE_URL and OCTO_EMBEDDING_MODEL to ingest documents',
        });
        return true;
      }
      const file = await dbGetArchiveRecord(workspaceId, fileId);
      if (!file) {
        sendJson(res, 404, { error: 'NOT_FOUND: file not found in this workspace' });
        return true;
      }
      const imageFile = isIndexableImage(file.mimeType);
      const audioFile = isIndexableAudio(file.mimeType);
      if (audioFile) {
        const ws = await dbGetWorkspaceById(workspaceId);
        if (!ws?.audioSearchEnabled) {
          sendJson(res, 403, {
            error: 'AUDIO_SEARCH_NOT_ENABLED: enable audioSearchEnabled on this workspace (PATCH /api/workspaces/:id) to index audio files',
          });
          return true;
        }
        if (!audioEmbeddingConfig) {
          sendJson(res, 503, {
            error: 'AUDIO_EMBEDDING_NOT_CONFIGURED: set OCTO_AUDIO_EMBEDDING_URL to index audio files',
          });
          return true;
        }
      }
      if (imageFile && !hasVisualEmbedding) {
        sendJson(res, 503, {
          error: 'MULTIMODAL_EMBEDDING_NOT_CONFIGURED: set OCTO_MULTIVECTOR_URL or OCTO_MULTIMODAL_EMBEDDING_URL to index image files',
        });
        return true;
      }
      if (!imageFile && !audioFile && !embeddingConfig) {
        sendJson(res, 503, {
          error: 'EMBEDDING_PROVIDER_NOT_CONFIGURED: set OCTO_EMBEDDING_BASE_URL and OCTO_EMBEDDING_MODEL to ingest documents',
        });
        return true;
      }
      const { job } = await dbEnqueueJob(
        randomUUID(),
        workspaceId,
        'rag_ingest_file',
        `rag:${fileId}:${randomUUID()}`,
        {
          fileId,
          ...(typeof title === 'string' && title ? { title } : {}),
          ...(typeof parsed['caption'] === 'string' && parsed['caption'].trim()
            ? { caption: parsed['caption'].trim() }
            : {}),
          ...(parsed['locator'] && typeof parsed['locator'] === 'object' && !Array.isArray(parsed['locator'])
            ? { locator: parsed['locator'] }
            : {}),
          collection: defaultCol.value,
          ...(parsed['metadata'] ? { metadata: parsed['metadata'] } : {}),
          ...(typeof parsed['externalId'] === 'string' && parsed['externalId'].trim()
            ? { externalId: parsed['externalId'].trim() }
            : {}),
        },
        auth.principal.id
      );
      sendJson(res, 202, { jobId: job.id, state: job.state, fileId, collection: defaultCol.value });
      return true;
    }

    if (!embeddingConfig) {
      sendJson(res, 503, {
        error: 'EMBEDDING_PROVIDER_NOT_CONFIGURED: set OCTO_EMBEDDING_BASE_URL and OCTO_EMBEDDING_MODEL to ingest documents',
      });
      return true;
    }

    // Validate extraction across every item before writing any database rows.
    const extractedItems: Array<{ doc: NormalizedIngestDoc; bytes: Buffer; extracted: string; hash: string }> = [];
    for (const doc of normalizedBatch) {
      const bytes = Buffer.from(doc.text, 'utf-8');
      const extracted = extractText(doc.mimeType, bytes);
      if (extracted === null) {
        sendJson(res, 415, {
          error: `EXTRACTION_UNSUPPORTED: cannot faithfully extract text from ${doc.mimeType}${isBatch ? ` (title: ${doc.title})` : ''}`,
        });
        return true;
      }
      extractedItems.push({ doc, bytes, extracted, hash: contentHash(bytes) });
    }

    const configId = await dbEnsureEmbeddingConfig(
      workspaceId,
      embeddingConfig.model,
      RAG_MODEL_VERSION,
      embeddingConfig.dimensions,
      RAG_CHUNKER,
      RAG_CHUNK_SIZE,
      RAG_CHUNK_OVERLAP,
      undefined,
      'text'
    );

    if (!isBatch) {
      const { doc, bytes, extracted, hash } = extractedItems[0]!;
      let version: Awaited<ReturnType<typeof dbUpsertDocumentVersion>>;
      try {
        version = await dbUpsertDocumentVersion(
          workspaceId,
          doc.title,
          hash,
          doc.mimeType,
          bytes.byteLength,
          extracted,
          auth.principal.id,
          null,
          undefined,
          { collection: doc.collection, metadata: doc.metadata, externalId: doc.externalId }
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          sendJson(res, 409, { error: 'DOCUMENT_TITLE_EXISTS' });
          return true;
        }
        throw err;
      }

      if (!version.created) {
        sendJson(res, 200, {
          documentId: version.documentId,
          versionId: version.versionId,
          collection: version.collection,
          created: false,
          message: 'Identical content already ingested; no new version created.',
        });
        return true;
      }

      const chunks = chunkText(extracted, ragChunkConfig(embeddingConfig)).map((c) => ({
        ...c,
        chunkKey: chunkKey(version.versionId, configId, c.chunkIndex),
        modality: doc.modality,
        mediaFileId: doc.mediaFileId,
        locator: doc.locator,
      }));

      const vectors = await embedInBatches(embeddingConfig, chunks.map((c) => c.content));
      let written: number;
      try {
        written = await dbReplaceChunksAndEmbeddings(
          workspaceId,
          version.versionId,
          configId,
          chunks,
          vectors,
          undefined,
          'text'
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23503') {
          sendJson(res, 404, { error: 'FILE_NOT_FOUND: mediaFileId must reference a file in this workspace' });
          return true;
        }
        throw err;
      }

      await syncVersionBestEffortOrEnqueue(
        getConfiguredQdrantClient(),
        workspaceId,
        version.versionId,
        auth.principal.id
      );

      sendJson(res, 201, {
        documentId: version.documentId,
        versionId: version.versionId,
        collection: version.collection,
        metadata: doc.metadata ?? {},
        contentHash: hash,
        chunks: written,
        embedding: { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions },
        created: true,
      });
      return true;
    }

    // Batch ingest: upsert versions, embed all new chunks in batched calls, write chunks.
    const preparedDocs: Array<{
      doc: NormalizedIngestDoc;
      hash: string;
      version: { versionId: string; documentId: string; collection: string; created: boolean };
      chunks: Array<
        ReturnType<typeof chunkText>[number] & {
          modality: ChunkModality;
          mediaFileId: string | null;
          locator: Record<string, unknown>;
        }
      >;
    }> = [];

    for (const { doc, bytes, extracted, hash } of extractedItems) {
      let version: Awaited<ReturnType<typeof dbUpsertDocumentVersion>>;
      try {
        version = await dbUpsertDocumentVersion(
          workspaceId,
          doc.title,
          hash,
          doc.mimeType,
          bytes.byteLength,
          extracted,
          auth.principal.id,
          null,
          undefined,
          { collection: doc.collection, metadata: doc.metadata, externalId: doc.externalId }
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          sendJson(res, 409, { error: `DOCUMENT_TITLE_EXISTS: ${doc.title}` });
          return true;
        }
        throw err;
      }
      const chunks = version.created
        ? chunkText(extracted, ragChunkConfig(embeddingConfig)).map((c) => ({
            ...c,
            chunkKey: chunkKey(version.versionId, configId, c.chunkIndex),
            modality: doc.modality,
            mediaFileId: doc.mediaFileId,
            locator: doc.locator,
          }))
        : [];
      preparedDocs.push({ doc, hash, version, chunks });
    }

    const allTexts = preparedDocs.flatMap((p) => p.chunks.map((c) => c.content));
    const allVectors = allTexts.length > 0 ? await embedInBatches(embeddingConfig, allTexts) : [];
    let cursor = 0;
    const results: Array<{
      documentId: string;
      versionId: string;
      title: string;
      collection: string;
      chunks: number;
      created: boolean;
    }> = [];

    for (const entry of preparedDocs) {
      let written = 0;
      if (entry.version.created && entry.chunks.length > 0) {
        const slice = allVectors.slice(cursor, cursor + entry.chunks.length);
        cursor += entry.chunks.length;
        try {
          written = await dbReplaceChunksAndEmbeddings(
            workspaceId,
            entry.version.versionId,
            configId,
            entry.chunks,
            slice,
            undefined,
            'text'
          );
        } catch (err) {
          if ((err as { code?: string }).code === '23503') {
            sendJson(res, 404, { error: 'FILE_NOT_FOUND: mediaFileId must reference a file in this workspace' });
            return true;
          }
          throw err;
        }
        await syncVersionBestEffortOrEnqueue(
          getConfiguredQdrantClient(),
          workspaceId,
          entry.version.versionId,
          auth.principal.id
        );
      }
      results.push({
        documentId: entry.version.documentId,
        versionId: entry.version.versionId,
        title: entry.doc.title,
        collection: entry.version.collection,
        chunks: written,
        created: entry.version.created,
      });
    }

    sendJson(res, 201, {
      ingested: results.filter((r) => r.created).length,
      unchanged: results.filter((r) => !r.created).length,
      totalChunks: results.reduce((sum, r) => sum + r.chunks, 0),
      embedding: { model: embeddingConfig.model, dimensions: embeddingConfig.dimensions },
      documents: results,
    });
    return true;
  }

  // Query: POST /api/rag/query
  if (pathname === '/api/rag/query' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, any>;
    const { workspaceId, query: queryText, limit, filter, rerank, imageUrl, imageBase64, includeMediaUrls } = parsed;

    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId and query are required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    // Authorize workspace scope and membership BEFORE body validation or provider probing.
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    // Signing a /api/files/content URL grants byte-read access to octo.files.
    // Enforce the `files` scope BEFORE body validation or provider probing.
    if (includeMediaUrls !== undefined && typeof includeMediaUrls !== 'boolean') {
      sendJson(res, 400, { error: 'includeMediaUrls must be a boolean' });
      return true;
    }
    if (includeMediaUrls === true && !requireScope(auth, 'files')) {
      sendJson(res, 403, {
        error:
          "FORBIDDEN: Token is missing the required 'files' scope for includeMediaUrls: true. Omit includeMediaUrls to search without signed file URLs, or request a key with ['read', 'files'] scopes.",
      });
      return true;
    }

    const graph = parseGraphOption(parsed['graph']);
    const spaceCheck = validateQuerySpace(parsed['space']);
    if (!spaceCheck.ok) {
      sendJson(res, 400, { error: spaceCheck.error });
      return true;
    }
    const querySpace = spaceCheck.value;

    const hasImageQuery =
      (typeof imageUrl === 'string' && imageUrl.trim().length > 0) ||
      (typeof imageBase64 === 'string' && imageBase64.trim().length > 0);
    if (!queryText && !(querySpace === 'multimodal' && hasImageQuery)) {
      sendJson(res, 400, { error: 'workspaceId and query are required' });
      return true;
    }
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200)) {
      sendJson(res, 400, { error: 'limit must be an integer between 1 and 200' });
      return true;
    }
    if (rerank !== undefined && typeof rerank !== 'boolean') {
      sendJson(res, 400, { error: 'rerank must be a boolean' });
      return true;
    }
    if (typeof graph === 'string') {
      sendJson(res, 400, { error: graph });
      return true;
    }

    const thresholdCheck = validateThresholds({
      minSimilarity: parsed['minSimilarity'],
      minScore: parsed['minScore'],
      minRerankScore: parsed['minRerankScore'],
    });
    if (!thresholdCheck.ok) {
      sendJson(res, 400, { error: thresholdCheck.error });
      return true;
    }
    const thresholds = thresholdCheck.value;

    // Validate optional filter object (documentIds, titlePrefix, latestVersionOnly,
    // collection, collections, metadata, modality).
    const documentIds = filter?.documentIds;
    const titlePrefix = filter?.titlePrefix;
    const latestVersionOnly = filter?.latestVersionOnly;
    const filterCollection = filter?.collection;
    const filterCollections = filter?.collections;
    const filterModality = filter?.modality;

    if (
      (filter !== undefined && (typeof filter !== 'object' || filter === null || Array.isArray(filter))) ||
      (documentIds !== undefined &&
        (!Array.isArray(documentIds) || !documentIds.every((id: unknown) => typeof id === 'string' && UUID_RE.test(id)))) ||
      (titlePrefix !== undefined && typeof titlePrefix !== 'string') ||
      (latestVersionOnly !== undefined && typeof latestVersionOnly !== 'boolean') ||
      (filterCollection !== undefined && (typeof filterCollection !== 'string' || !COLLECTION_RE.test(filterCollection))) ||
      (filterCollections !== undefined &&
        (!Array.isArray(filterCollections) ||
          filterCollections.length === 0 ||
          !filterCollections.every((c: unknown) => typeof c === 'string' && COLLECTION_RE.test(c))))
    ) {
      sendJson(res, 400, {
        error:
          'filter must be { documentIds?: uuid[], titlePrefix?: string, latestVersionOnly?: boolean, collection?: string, collections?: string[], metadata?: object, modality?: string }',
      });
      return true;
    }

    const metaFilterCheck = validateMetadataFilter(filter?.metadata);
    if (!metaFilterCheck.ok) {
      sendJson(res, 400, { error: metaFilterCheck.error });
      return true;
    }

    let resolvedModality: ChunkModality | undefined;
    if (filterModality !== undefined) {
      const modCheck = validateModality(filterModality);
      if (!modCheck.ok) {
        sendJson(res, 400, { error: modCheck.error });
        return true;
      }
      resolvedModality = modCheck.value;
    }

    const needsText = querySpace === 'text' || querySpace === 'both' || querySpace === 'all';
    const needsMultimodal = querySpace === 'multimodal' || querySpace === 'both' || querySpace === 'all';
    const needsAudio = querySpace === 'audio';

    const embeddingConfig = needsText ? loadEmbeddingConfigFromEnv() : null;
    if (needsText && !embeddingConfig) {
      sendJson(res, 503, {
        error: 'EMBEDDING_PROVIDER_NOT_CONFIGURED: set OCTO_EMBEDDING_BASE_URL and OCTO_EMBEDDING_MODEL to query documents',
      });
      return true;
    }

    const audioEmbeddingConfig =
      needsAudio || querySpace === 'all' ? loadAudioEmbeddingConfigFromEnv() : null;
    if (needsAudio) {
      const ws = await dbGetWorkspaceById(workspaceId);
      if (!ws?.audioSearchEnabled) {
        sendJson(res, 403, {
          error: 'AUDIO_SEARCH_NOT_ENABLED: enable audioSearchEnabled on this workspace (PATCH /api/workspaces/:id) to query the audio space',
        });
        return true;
      }
      if (!audioEmbeddingConfig) {
        sendJson(res, 503, {
          error: 'AUDIO_EMBEDDING_NOT_CONFIGURED: set OCTO_AUDIO_EMBEDDING_URL to query the audio space',
        });
        return true;
      }
    }

    // For `space: 'all'`, only wake the on-demand audio model when this
    // workspace has audio enabled AND actually contains at least one audio chunk.
    let runAudioInAll = false;
    if (querySpace === 'all' && audioEmbeddingConfig) {
      const ws = await dbGetWorkspaceById(workspaceId);
      if (ws?.audioSearchEnabled && (await dbWorkspaceHasAudioChunks(workspaceId))) {
        runAudioInAll = true;
      }
    }

    const multiVectorConfig = needsMultimodal ? loadMultiVectorEmbeddingConfigFromEnv() : null;
    const multimodalConfig = needsMultimodal ? loadMultimodalEmbeddingConfigFromEnv() : null;
    const hasVisualProvider = Boolean(multiVectorConfig || multimodalConfig);
    if (querySpace === 'multimodal' && !hasVisualProvider) {
      sendJson(res, 503, {
        error: 'MULTIMODAL_EMBEDDING_NOT_CONFIGURED: set OCTO_MULTIVECTOR_URL or OCTO_MULTIMODAL_EMBEDDING_URL to query the multimodal space',
      });
      return true;
    }

    const rerankConfig = rerank === false ? null : loadRerankConfigFromEnv();
    const multimodalRerankConfig = rerank === false ? null : loadMultimodalRerankConfigFromEnv();
    const hasActiveReranker = Boolean(
      rerankConfig || (querySpace !== 'text' && (multimodalRerankConfig || multiVectorConfig))
    );
    if (rerank === true && !hasActiveReranker) {
      sendJson(res, 503, { error: 'RERANK_NOT_CONFIGURED: set OCTO_RERANK_URL to rerank results' });
      return true;
    }

    const matchLimit = limit ?? 10;
    const candidateCount = hasActiveReranker ? rerankCandidateCount(matchLimit) : matchLimit;
    const baseFilter: RagDbFilter = {
      documentIds,
      titlePrefix,
      latestVersionOnly,
      collection: filterCollection,
      collections: filterCollections,
      metadata: metaFilterCheck.value,
      modality: resolvedModality,
      minSimilarity: thresholds.minSimilarity,
      minScore: thresholds.minScore,
    };

    type QueryMatch = Awaited<ReturnType<typeof dbMatchChunksHybrid>>[number] & {
      graph?: GraphHit;
      rerankScore?: number;
      mediaUrl?: string;
      storageTier?: EffectiveStorageTier;
    };

    let results: QueryMatch[] = [];
    let primaryVector: number[] = [];
    let multimodalDegraded = false;
    let audioDegraded = false;
    let usedMultiVectorVisual = false;
    let textBranchReranked = false;

    if (querySpace === 'text') {
      const { vectors } = await embedTexts(embeddingConfig!, [queryText]);
      primaryVector = vectors[0]!;
      results = await matchChunksHybridPreferred(workspaceId, queryText, primaryVector, candidateCount, {
        ...baseFilter,
        embeddingSpace: 'text',
      });
    } else if (querySpace === 'audio') {
      let audioVectors: number[][];
      try {
        ({ vectors: audioVectors } = await embedAudioInputs(
          audioEmbeddingConfig!,
          [{ text: queryText }],
          'query'
        ));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        sendJson(res, 503, { error: `AUDIO_EMBEDDING_UNAVAILABLE: ${detail}` });
        return true;
      }
      primaryVector = audioVectors[0]!;
      results = await matchChunksHybridPreferred(workspaceId, '', primaryVector, candidateCount, {
        ...baseFilter,
        embeddingSpace: 'audio',
      });
    } else if (querySpace === 'multimodal') {
      if (multiVectorConfig) {
        let mvItem: MultiVectorEmbeddingItem;
        try {
          const mvRes = await embedMultiVectorInputs(
            multiVectorConfig,
            [{ text: queryText ?? undefined, imageUrl, imageBase64 }],
            'query'
          );
          mvItem = mvRes.items[0]!;
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          sendJson(res, 503, { error: `MULTIMODAL_EMBEDDING_UNAVAILABLE: ${detail}` });
          return true;
        }
        primaryVector = mvItem.muvera;
        usedMultiVectorVisual = true;
        results = await matchChunksMultiVectorPreferred(
          workspaceId,
          queryText ?? '',
          mvItem.muvera,
          mvItem.multiVector,
          candidateCount,
          { ...baseFilter, embeddingSpace: 'multimodal' }
        );
      } else {
        let mmVectors: number[][];
        try {
          ({ vectors: mmVectors } = await embedMultimodalInputs(multimodalConfig!, [
            { text: queryText ?? undefined, imageUrl, imageBase64 },
          ]));
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          sendJson(res, 503, { error: `MULTIMODAL_EMBEDDING_UNAVAILABLE: ${detail}` });
          return true;
        }
        primaryVector = mmVectors[0]!;
        results = await matchChunksHybridPreferred(workspaceId, queryText ?? '', primaryVector, candidateCount, {
          ...baseFilter,
          embeddingSpace: 'multimodal',
        });
      }
    } else {
      // space === 'both' or 'all': embed text (required), visual (fail-open with
      // multimodalDegraded: true when offline), and—for 'all' when the workspace
      // actually holds audio chunks—audio in parallel (fail-open with audioDegraded: true).
      const audioEmbedPromise: Promise<number[] | null> =
        runAudioInAll && audioEmbeddingConfig
          ? embedAudioInputs(audioEmbeddingConfig, [{ text: queryText }], 'query')
              .then((r) => r.vectors[0] ?? null)
              .catch(() => {
                audioDegraded = true;
                return null;
              })
          : Promise.resolve(null);

      if (multiVectorConfig) {
        const textPromise = embedTexts(embeddingConfig!, [queryText]);
        const mvPromise: Promise<MultiVectorEmbeddingItem | null> = embedMultiVectorInputs(
          multiVectorConfig,
          [{ text: queryText, imageUrl, imageBase64 }],
          'query'
        )
          .then((r) => r.items[0] ?? null)
          .catch(() => {
            multimodalDegraded = true;
            return null;
          });

        const [textEmb, mvItem, audioVector] = await Promise.all([textPromise, mvPromise, audioEmbedPromise]);
        primaryVector = textEmb.vectors[0]!;
        usedMultiVectorVisual = true;

        const [rawTextHits, visualHits, audioHits] = await Promise.all([
          matchChunksHybridPreferred(workspaceId, queryText, primaryVector, candidateCount, {
            ...baseFilter,
            embeddingSpace: 'text',
          }),
          mvItem
            ? matchChunksMultiVectorPreferred(
                workspaceId,
                queryText,
                mvItem.muvera,
                mvItem.multiVector,
                candidateCount,
                { ...baseFilter, embeddingSpace: 'multimodal' }
              )
            : Promise.resolve([]),
          audioVector
            ? matchChunksHybridPreferred(workspaceId, '', audioVector, candidateCount, {
                ...baseFilter,
                embeddingSpace: 'audio',
              })
            : Promise.resolve([]),
        ]);

        // Critical Phase 2 routing invariant: BGE-Reranker polishes ONLY the
        // text branch; visual multi-vector hits and audio hits are NEVER passed
        // to the text-only BGE-Reranker.
        let rankedTextHits: QueryMatch[] = rawTextHits;
        if (rerankConfig && queryText && rankedTextHits.length > 0) {
          const scores = await rerankScores(
            rerankConfig,
            queryText,
            rankedTextHits.map((r) => r.content)
          );
          if (scores) {
            rankedTextHits = applyRerankScores(rankedTextHits, scores);
            textBranchReranked = true;
          }
        }

        results =
          visualHits.length > 0 || audioHits.length > 0
            ? fuseSpaceMatches(rankedTextHits, visualHits, audioHits).slice(0, candidateCount)
            : rankedTextHits.slice(0, candidateCount);
      } else {
        const textPromise = embedTexts(embeddingConfig!, [queryText]);
        const mmPromise: Promise<number[] | null> = multimodalConfig
          ? embedMultimodalInputs(multimodalConfig, [{ text: queryText, imageUrl, imageBase64 }])
              .then((r) => r.vectors[0] ?? null)
              .catch(() => {
                multimodalDegraded = true;
                return null;
              })
          : (() => {
              multimodalDegraded = true;
              return Promise.resolve(null);
            })();

        const [textEmb, mmVector, audioVector] = await Promise.all([textPromise, mmPromise, audioEmbedPromise]);
        primaryVector = textEmb.vectors[0]!;

        const [textHits, mmHits, audioHits] = await Promise.all([
          matchChunksHybridPreferred(workspaceId, queryText, primaryVector, candidateCount, {
            ...baseFilter,
            embeddingSpace: 'text',
          }),
          mmVector
            ? matchChunksHybridPreferred(workspaceId, queryText, mmVector, candidateCount, {
                ...baseFilter,
                embeddingSpace: 'multimodal',
              })
            : Promise.resolve([]),
          audioVector
            ? matchChunksHybridPreferred(workspaceId, '', audioVector, candidateCount, {
                ...baseFilter,
                embeddingSpace: 'audio',
              })
            : Promise.resolve([]),
        ]);
        results =
          mmHits.length > 0 || audioHits.length > 0
            ? fuseSpaceMatches(textHits, mmHits, audioHits).slice(0, candidateCount)
            : textHits.slice(0, candidateCount);
      }
    }

    if (graph && primaryVector.length > 0) {
      const linked = await dbMatchLinkedChunks(workspaceId, primaryVector, seedDocuments(results, graph.seeds), {
        relations: graph.relations,
        hops: graph.hops,
        matchCount: candidateCount,
        filter: {
          ...baseFilter,
          embeddingSpace: querySpace === 'multimodal' ? 'multimodal' : 'text',
        },
      });
      results = fuseGraphMatches(results, linked).slice(0, candidateCount);
    }

    let reranked = textBranchReranked;
    if (usedMultiVectorVisual) {
      // Visual hits were already scored with ColQwen3 MaxSim in Qdrant Stage 2
      // (and text hits in `space: 'both'` were already polished by BGE-Reranker
      // before fusion). Never run the text reranker across visual multi-vector hits.
      if (querySpace === 'multimodal' && rerank !== false && results.length > 0) {
        reranked = true;
      }
    } else {
      const hasVisualCandidates = results.some((r) => r.modality && r.modality !== 'text');
      const useMultimodalReranker = Boolean(
        multimodalRerankConfig &&
          (querySpace === 'multimodal' ||
            ((querySpace === 'both' || querySpace === 'all') && (hasVisualCandidates || !rerankConfig)))
      );

      if (useMultimodalReranker && results.length > 0) {
        const scores = await multimodalRerankScores(
          multimodalRerankConfig!,
          { text: queryText ?? undefined, imageUrl, imageBase64 },
          results.map((r) => ({ text: r.content, modality: r.modality }))
        );
        if (scores) {
          results = applyRerankScores(results, scores);
          reranked = true;
        } else if (rerankConfig && queryText) {
          const fallbackScores = await rerankScores(rerankConfig, queryText, results.map((r) => r.content));
          if (fallbackScores) {
            results = applyRerankScores(results, fallbackScores);
            reranked = true;
          }
        }
      } else if (rerankConfig && queryText && results.length > 0) {
        const scores = await rerankScores(rerankConfig, queryText, results.map((r) => r.content));
        if (scores) {
          results = applyRerankScores(results, scores);
          reranked = true;
        }
      }
    }

    results = applyScoreThresholds(results, thresholds).slice(0, matchLimit);

    if (includeMediaUrls) {
      const signingKeyId =
        auth.apiKey?.keyId && UUID_RE.test(auth.apiKey.keyId) ? auth.apiKey.keyId : undefined;
      const mediaFileIds = Array.from(
        new Set(
          results
            .map((match) => match.mediaFileId)
            .filter((id): id is string => typeof id === 'string' && UUID_RE.test(id))
        )
      );
      const storageStates =
        mediaFileIds.length > 0 && typeof dbGetFileStorageStates === 'function'
          ? await dbGetFileStorageStates(workspaceId, mediaFileIds)
          : new Map<string, { storageTier: string; archiveState: string }>();

      results = results.map((match) => {
        if (!match.mediaFileId) return match;
        const state = storageStates.get(match.mediaFileId);
        return {
          ...match,
          mediaUrl: signMediaUrl('/api/files/content', {
            kind: 'principal',
            fileId: match.mediaFileId,
            workspaceId,
            principalId: auth.principal.id,
            ...(signingKeyId ? { keyId: signingKeyId } : {}),
          }),
          storageTier: effectiveStorageTier(state?.storageTier, state?.archiveState),
        };
      });
    }

    sendJson(res, 200, {
      query: queryText ?? null,
      space: querySpace,
      mode: graph ? 'hybrid+graph' : 'hybrid',
      ...(hasActiveReranker ? { reranked } : {}),
      ...(multimodalDegraded ? { multimodalDegraded: true } : {}),
      ...(audioDegraded ? { audioDegraded: true } : {}),
      matches: results,
    });
    return true;
  }

  // Document links (issue #42)
  if (pathname === '/api/rag/links') {
    const method = req.method;
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') return false;
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    const scope = method === 'GET' ? 'read' : 'write';
    if (!requireScope(auth, scope)) {
      scopeDenied(res, scope);
      return true;
    }

    const body = method === 'POST' ? ((await readJsonObject(req)) as Record<string, any>) : null;
    const workspaceId = body ? body.workspaceId : url.searchParams.get('workspaceId');
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }
    if (method !== 'GET' && !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to change document links' });
      return true;
    }

    let links: DocumentLink[] = [];
    const isLink = (l: any): l is DocumentLink =>
      l !== null &&
      typeof l === 'object' &&
      typeof l.fromDocumentId === 'string' &&
      UUID_RE.test(l.fromDocumentId) &&
      typeof l.toDocumentId === 'string' &&
      UUID_RE.test(l.toDocumentId) &&
      typeof l.relation === 'string' &&
      RELATION_RE.test(l.relation) &&
      l.fromDocumentId.toLowerCase() !== l.toDocumentId.toLowerCase();
    if (method === 'POST') {
      if (!Array.isArray(body!.links) || body!.links.length === 0 || body!.links.length > 1000 || !body!.links.every(isLink)) {
        sendJson(res, 400, {
          error:
            'links must be 1-1000 of { fromDocumentId: uuid, toDocumentId: uuid (another document), relation: lowercase word like "cites" }',
        });
        return true;
      }
      links = body!.links.map((l: DocumentLink) => ({ fromDocumentId: l.fromDocumentId, toDocumentId: l.toDocumentId, relation: l.relation }));
    } else if (method === 'DELETE') {
      const link = {
        fromDocumentId: url.searchParams.get('fromDocumentId'),
        toDocumentId: url.searchParams.get('toDocumentId'),
        relation: url.searchParams.get('relation'),
      };
      if (!isLink(link)) {
        sendJson(res, 400, { error: 'fromDocumentId, toDocumentId and relation are required' });
        return true;
      }
      links = [link];
    }
    const documentId = method === 'GET' ? url.searchParams.get('documentId') : null;
    if (documentId !== null && !requireUuid(res, documentId, 'documentId')) return true;

    if (method === 'GET') {
      sendJson(res, 200, { links: await dbListDocumentLinks(workspaceId, documentId ?? undefined) });
      return true;
    }

    if (method === 'DELETE') {
      const removed = await dbRemoveDocumentLink(workspaceId, links[0]!);
      if (!removed) {
        sendJson(res, 404, { error: 'LINK_NOT_FOUND' });
        return true;
      }
      await attributeAgentAction(auth, workspaceId, 'document.unlinked', `Link ${links[0]!.relation} removed`);
      sendJson(res, 200, { ...links[0], removed: true });
      return true;
    }

    try {
      const { added } = await dbAddDocumentLinks(workspaceId, links, auth.principal.id);
      await attributeAgentAction(auth, workspaceId, 'document.linked', `${added} document links added`);
      sendJson(res, 200, { added, unchanged: links.length - added });
    } catch (err) {
      if ((err as { code?: string }).code === '23503') {
        sendJson(res, 404, { error: 'DOCUMENT_NOT_FOUND: every linked document must be in this workspace' });
        return true;
      }
      throw err;
    }
    return true;
  }

  // List: GET /api/rag/documents?workspaceId=<id>[&collection=<name>][&titlePrefix=<prefix>][&limit=<n>][&cursor=<tok>]
  if (pathname === '/api/rag/documents' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId');
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const collectionParam = url.searchParams.get('collection');
    if (collectionParam !== null && !COLLECTION_RE.test(collectionParam)) {
      sendJson(res, 400, { error: 'collection must match ^[a-z0-9][a-z0-9._-]{0,63}$' });
      return true;
    }
    const titlePrefixParam = url.searchParams.get('titlePrefix');

    const limitParam = url.searchParams.get('limit');
    let parsedLimit: number | undefined;
    if (limitParam !== null) {
      const n = Number(limitParam);
      if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) {
        sendJson(res, 400, { error: `limit must be an integer between 1 and ${MAX_LIST_LIMIT}` });
        return true;
      }
      parsedLimit = n;
    }

    const cursorParam = url.searchParams.get('cursor');
    let parsedCursor: { createdAt: string; documentId: string } | undefined;
    if (cursorParam !== null && cursorParam !== '') {
      const decoded = decodeDocumentsCursor(cursorParam);
      if (!decoded) {
        sendJson(res, 400, { error: 'cursor is invalid' });
        return true;
      }
      parsedCursor = decoded;
    }

    const rows = await dbListDocuments(workspaceId, {
      ...(collectionParam ? { collection: collectionParam } : {}),
      ...(titlePrefixParam ? { titlePrefix: titlePrefixParam } : {}),
      ...(parsedLimit !== undefined ? { limit: parsedLimit + 1 } : {}),
      ...(parsedCursor ? { cursor: parsedCursor } : {}),
    });

    if (parsedLimit !== undefined && rows.length > parsedLimit) {
      const page = rows.slice(0, parsedLimit);
      const last = page[page.length - 1]!;
      res.setHeader('X-Next-Cursor', encodeDocumentsCursor({ createdAt: last.createdAt, documentId: last.documentId }));
      sendJson(res, 200, page);
      return true;
    }

    sendJson(res, 200, rows);
    return true;
  }

  // Bulk delete by collection and/or titlePrefix:
  // DELETE /api/rag/documents?workspaceId=<id>&collection=<name>[&titlePrefix=<prefix>]
  if (pathname === '/api/rag/documents' && req.method === 'DELETE') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'delete')) {
      scopeDenied(res, 'delete');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId');
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'admin')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Owner or admin role required to delete documents' });
      return true;
    }

    const collectionParam = url.searchParams.get('collection');
    const titlePrefixParam = url.searchParams.get('titlePrefix');
    if (!collectionParam && !titlePrefixParam) {
      sendJson(res, 400, { error: 'at least one of collection or titlePrefix is required for bulk delete' });
      return true;
    }
    if (collectionParam && !COLLECTION_RE.test(collectionParam)) {
      sendJson(res, 400, { error: 'collection must match ^[a-z0-9][a-z0-9._-]{0,63}$' });
      return true;
    }

    const outcome = await dbDeleteDocumentsFiltered(workspaceId, {
      ...(collectionParam ? { collection: collectionParam } : {}),
      ...(titlePrefixParam ? { titlePrefix: titlePrefixParam } : {}),
    });
    if (outcome.documentIds.length > 0) {
      await syncDeleteDocumentsBestEffortOrEnqueue(
        getConfiguredQdrantClient(),
        workspaceId,
        outcome.documentIds,
        auth.principal.id
      );
    }
    await attributeAgentAction(
      auth,
      workspaceId,
      'document.deleted',
      `Bulk-deleted ${outcome.deletedCount} documents (collection=${collectionParam ?? '*'}, titlePrefix=${titlePrefixParam ?? '*'})`
    );
    sendJson(res, 200, {
      deletedCount: outcome.deletedCount,
      documentIds: outcome.documentIds,
      collection: collectionParam ?? null,
    });
    return true;
  }

  if (pathname.startsWith('/api/rag/documents/')) {
    const rest = pathname.slice('/api/rag/documents/'.length);
    const isRename = rest.endsWith('/rename');
    const documentId = isRename ? rest.slice(0, -'/rename'.length) : rest;

    // Get one with its versions: GET /api/rag/documents/<id>?workspaceId=<id>
    if (!isRename && req.method === 'GET') {
      const auth = await authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { error: 'UNAUTHENTICATED' });
        return true;
      }
      if (!requireScope(auth, 'read')) {
        scopeDenied(res, 'read');
        return true;
      }

      const workspaceId = url.searchParams.get('workspaceId');
      if (!workspaceId) {
        sendJson(res, 400, { error: 'workspaceId is required' });
        return true;
      }
      if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
      if (!keyWorkspaceMatches(auth, workspaceId)) {
        sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
        return true;
      }
      const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
      if (!mem) {
        sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
        return true;
      }
      if (!requireUuid(res, documentId, 'documentId')) return true;

      const doc = await dbGetDocument(workspaceId, documentId);
      if (!doc) {
        sendJson(res, 404, { error: 'DOCUMENT_NOT_FOUND' });
        return true;
      }
      sendJson(res, 200, doc);
      return true;
    }

    // Rename: POST /api/rag/documents/<id>/rename  body {workspaceId, title}
    if (isRename && req.method === 'POST') {
      const auth = await authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { error: 'UNAUTHENTICATED' });
        return true;
      }
      if (!requireScope(auth, 'write')) {
        scopeDenied(res, 'write');
        return true;
      }

      const parsed = (await readJsonObject(req)) as Record<string, any>;
      const { workspaceId, title } = parsed;
      if (!workspaceId) {
        sendJson(res, 400, { error: 'workspaceId and a non-empty title are required' });
        return true;
      }
      if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
      if (!keyWorkspaceMatches(auth, workspaceId)) {
        sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
        return true;
      }
      const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
      if (!mem || !roleAllows(auth, mem.role, 'operator')) {
        sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to rename documents' });
        return true;
      }
      if (typeof title !== 'string' || title.trim() === '') {
        sendJson(res, 400, { error: 'workspaceId and a non-empty title are required' });
        return true;
      }
      if (!requireUuid(res, documentId, 'documentId')) return true;

      try {
        const renamed = await dbRenameDocument(workspaceId, documentId, title);
        if (!renamed) {
          sendJson(res, 404, { error: 'DOCUMENT_NOT_FOUND' });
          return true;
        }
        await syncDocumentRenameBestEffortOrEnqueue(
          getConfiguredQdrantClient(),
          workspaceId,
          documentId,
          renamed.title,
          auth.principal.id
        );
        await attributeAgentAction(auth, workspaceId, 'document.renamed', `Document ${documentId} renamed`);
        sendJson(res, 200, renamed);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') {
          sendJson(res, 409, { error: 'DOCUMENT_TITLE_EXISTS' });
          return true;
        }
        throw err;
      }
      return true;
    }

    // Delete a document and its derived rows: DELETE /api/rag/documents/<id>?workspaceId=<id>
    if (!isRename && req.method === 'DELETE') {
      const auth = await authenticateRequest(req);
      if (!auth) {
        sendJson(res, 401, { error: 'UNAUTHENTICATED' });
        return true;
      }
      if (!requireScope(auth, 'delete')) {
        scopeDenied(res, 'delete');
        return true;
      }

      const workspaceId = url.searchParams.get('workspaceId');
      if (!workspaceId) {
        sendJson(res, 400, { error: 'workspaceId is required' });
        return true;
      }
      if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
      if (!keyWorkspaceMatches(auth, workspaceId)) {
        sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
        return true;
      }
      const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
      if (!mem || !roleAllows(auth, mem.role, 'admin')) {
        sendJson(res, 403, { error: 'FORBIDDEN: Owner or admin role required to delete documents' });
        return true;
      }
      if (!requireUuid(res, documentId, 'documentId')) return true;

      const deleted = await dbDeleteDocument(workspaceId, documentId);
      if (!deleted) {
        sendJson(res, 404, { error: 'DOCUMENT_NOT_FOUND' });
        return true;
      }
      await syncDeleteDocumentsBestEffortOrEnqueue(
        getConfiguredQdrantClient(),
        workspaceId,
        [deleted.documentId],
        auth.principal.id
      );
      await attributeAgentAction(auth, workspaceId, 'document.deleted', `Document ${documentId} deleted`);
      sendJson(res, 200, { documentId: deleted.documentId, deleted: true });
      return true;
    }
  }

  return false;
}
