/**
 * File catalog and bytes: list, upload, download, content, thumbnail, publish, delete, archive.
 *
 * One route family, dispatched by src/server/index.ts. Returns true when this
 * family handled the request.
 */

import { OctoScope } from '../api/capabilities';
import { signMediaUrl } from '../media/media-token';
import {
  derivedVariantStorageKey,
  isMediaTranscodeEnabled,
  isMimeCompatibleWithProfile,
  isValidVariantProfile,
  outputMimeTypeForProfile,
  VARIANT_PROFILES,
} from '../media/video-transcode';
import { loadEmbeddingConfigFromEnv, loadMultimodalEmbeddingConfigFromEnv } from '../rag/embeddings';
import { isIndexable, isIndexableImage } from '../rag/ingest';
import { ensureThumbnail } from '../media/thumbnail-service';
import { authenticateRequest, authorizeMediaRequest, keyWorkspaceMatches, requireScope, roleAllows, scopeDenied } from '../server/auth-context';
import { dbClearFilePublished, dbCompleteFileUpload, dbDeleteFileIfIdle, dbEnqueueJob, dbFinishFileDelete, dbGetFile, dbGetReadyFileVariant, dbGetWorkspaceMembership, dbInsertFile, dbListFileVariants, dbListWorkspaceFiles, dbMarkFilePublished, dbRecordActivity, dbTouchFileAccessedAt, dbUpdateFileStorageTier, dbUpsertPendingFileVariant } from '../server/db';
import { readJsonObject, requireUuid, sendJson } from '../server/http';
import { attributeAgentAction } from '../server/ops';
import { deletePublicObject, ensureActiveBytes, presentFile } from '../server/present';
import { enqueueFileTransition } from '../server/queue';
import { archiveDeps, objectStore, publicLocalStore, publicTarget, r2Provider } from '../server/runtime';
import { compressForStorage, sha256Hex } from '../storage/compression';
import { clearPublishedObject, publishSnapshot, PublishStepError } from '../storage/publish-service';
import { isValidStorageTier, r2StorageClassForTier, STORAGE_TIERS } from '../storage/tiering';
import { randomUUID } from 'crypto';
import { IncomingMessage, ServerResponse } from 'http';

const MAX_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
const INLINE_COMPLETE_MAX_BYTES = 16 * 1024 * 1024; // 16 MiB
const DIRECT_UPLOAD_EXPIRES_SECONDS = 900;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

export async function handleFilesRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const pathname = url.pathname;

  // 4. File Catalog: GET /api/files?workspaceId=...
  if (pathname === '/api/files' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'files')) {
      scopeDenied(res, 'files');
      return true;
    }

    const workspaceId = url.searchParams.get('workspaceId');
    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    // Enforce workspace-scoped key restrictions
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const files = await dbListWorkspaceFiles(workspaceId);
    sendJson(res, 200, files.map((file) => presentFile(file)));
    return true;
  }

  // 5. File Upload: POST /api/files/upload
  if (pathname === '/api/files/upload' && req.method === 'POST') {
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
    const { workspaceId, name, mimeType, data, dataEncoding } = parsed;

    if (!workspaceId || !name || data === undefined) {
      sendJson(res, 400, { error: 'workspaceId, name, and data are required' });
      return true;
    }
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    // Enforce workspace-scoped key restriction
    if (auth.apiKey && auth.apiKey.workspaceId && auth.apiKey.workspaceId !== workspaceId) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to upload' });
      return true;
    }

    const fileId = randomUUID();
    const storageKey = `workspaces/${workspaceId}/${fileId}/${name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

    // Upload bytes to Cloudflare R2 (or the explicit local CI/dev backend)
    if (!objectStore) {
      sendJson(res, 503, {
        error:
          'STORAGE_UNAVAILABLE: R2 credentials missing. Set OCTO_STORAGE_BACKEND=local for CI/dev only.',
      });
      return true;
    }

    // Binary payloads must declare base64; otherwise the body is treated as
    // UTF-8 text. Storing base64 text as an object body would corrupt every
    // uploaded image and silently break thumbnail generation.
    if (dataEncoding !== undefined && dataEncoding !== 'base64' && dataEncoding !== 'utf8') {
      sendJson(res, 400, { error: "BAD_REQUEST: dataEncoding must be 'base64' or 'utf8'" });
      return true;
    }

    const payload =
      dataEncoding === 'base64'
        ? Buffer.from(String(data), 'base64')
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(String(data), 'utf-8');

    if (payload.byteLength === 0) {
      sendJson(res, 400, { error: 'BAD_REQUEST: decoded payload is empty' });
      return true;
    }

    const contentType = mimeType ?? 'application/octet-stream';
    const prepared = compressForStorage(payload, contentType, name);
    const storedContentType =
      prepared.compressionAlgorithm === 'zstd' ? 'application/zstd' : contentType;
    await objectStore.put(storageKey, prepared.storedBytes, storedContentType);

    // Commit record into PostgreSQL octo.files
    let fileRecord;
    try {
      fileRecord = await dbInsertFile(
        fileId,
        workspaceId,
        auth.principal.id,
        name,
        contentType,
        prepared.originalSizeBytes,
        storageKey,
        prepared.originalSha256,
        {
          originalSizeBytes: prepared.originalSizeBytes,
          storedSizeBytes: prepared.storedSizeBytes,
          compressionAlgorithm: prepared.compressionAlgorithm,
          originalSha256: prepared.originalSha256,
          storedSha256: prepared.storedSha256,
          uploadStatus: 'ready',
          status: 'active',
        }
      );
    } catch (err) {
      try {
        await objectStore.delete(storageKey);
      } catch (cleanupError) {
        console.error(`File upload cleanup failed for ${fileId}:`, cleanupError);
      }
      throw err;
    }

    await attributeAgentAction(
      auth,
      workspaceId,
      'file.uploaded',
      `File ${name} uploaded by agent principal`
    );

    // PDF, text, and multimodal-indexed image uploads are queued for search
    // indexing when the matching embedding provider is configured (issue #227,
    // Slice M4). Best-effort: indexing never fails the upload.
    const canIndexText = isIndexable(contentType) && Boolean(loadEmbeddingConfigFromEnv());
    const canIndexImage = isIndexableImage(contentType) && Boolean(loadMultimodalEmbeddingConfigFromEnv());
    if (canIndexText || canIndexImage) {
      try {
        await dbEnqueueJob(randomUUID(), workspaceId, 'rag_ingest_file', `rag:${fileId}`, { fileId }, auth.principal.id);
      } catch (err) {
        console.error(`Queueing search indexing failed for ${fileId}:`, err);
      }
    }
    sendJson(res, 201, fileRecord);
    return true;
  }

  // 5b. Direct Presigned Upload Init: POST /api/files/uploads/init
  if (pathname === '/api/files/uploads/init' && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId = typeof parsed['workspaceId'] === 'string' ? parsed['workspaceId'] : '';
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
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to upload' });
      return true;
    }

    const filenameRaw = parsed['filename'] ?? parsed['name'];
    const filename = typeof filenameRaw === 'string' ? filenameRaw.trim() : '';
    const mimeType =
      typeof parsed['mimeType'] === 'string' && parsed['mimeType'].trim()
        ? parsed['mimeType'].trim()
        : 'application/octet-stream';
    const sizeBytes = parsed['sizeBytes'];
    const expectedSha256Raw = parsed['expectedSha256'];

    if (!filename) {
      sendJson(res, 400, { error: 'BAD_REQUEST: filename is required' });
      return true;
    }
    if (
      typeof sizeBytes !== 'number' ||
      !Number.isFinite(sizeBytes) ||
      !Number.isInteger(sizeBytes) ||
      sizeBytes <= 0 ||
      sizeBytes > MAX_DIRECT_UPLOAD_BYTES
    ) {
      sendJson(res, 400, {
        error: `BAD_REQUEST: sizeBytes must be a positive integer <= ${MAX_DIRECT_UPLOAD_BYTES}`,
      });
      return true;
    }

    let expectedSha256: string | undefined;
    if (expectedSha256Raw !== undefined && expectedSha256Raw !== null) {
      if (typeof expectedSha256Raw !== 'string' || !SHA256_HEX_PATTERN.test(expectedSha256Raw)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: expectedSha256 must be a 64-character hex string' });
        return true;
      }
      expectedSha256 = expectedSha256Raw.toLowerCase();
    }

    if (!r2Provider) {
      sendJson(res, 501, {
        error:
          'DIRECT_UPLOAD_UNSUPPORTED: Direct presigned uploads require Cloudflare R2 storage backend.',
      });
      return true;
    }

    const fileId = randomUUID();
    const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storageKey = `workspaces/${workspaceId}/${fileId}/${safeFilename}`;

    await dbInsertFile(
      fileId,
      workspaceId,
      auth.principal.id,
      filename,
      mimeType,
      sizeBytes,
      storageKey,
      null,
      {
        originalSizeBytes: sizeBytes,
        storedSizeBytes: sizeBytes,
        compressionAlgorithm: 'none',
        originalSha256: null,
        storedSha256: null,
        uploadStatus: 'pending',
        status: 'pending',
        metadata: expectedSha256 ? { expectedSha256 } : {},
      }
    );

    const uploadUrl = await r2Provider.getPresignedUploadUrl(
      storageKey,
      mimeType,
      DIRECT_UPLOAD_EXPIRES_SECONDS
    );

    sendJson(res, 201, {
      fileId,
      uploadUrl,
      expiresInSeconds: DIRECT_UPLOAD_EXPIRES_SECONDS,
      method: 'PUT',
      requiredHeaders: { 'Content-Type': mimeType },
      storageKey,
    });
    return true;
  }

  // 5c. Direct Presigned Upload Complete: POST /api/files/uploads/:id/complete
  const uploadCompleteMatch = pathname.match(/^\/api\/files\/uploads\/([^/]+)\/complete$/);
  if (uploadCompleteMatch && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const fileId = uploadCompleteMatch[1]!;
    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId =
      typeof parsed['workspaceId'] === 'string'
        ? parsed['workspaceId']
        : (url.searchParams.get('workspaceId') ?? '');

    if (!workspaceId) {
      sendJson(res, 400, { error: 'workspaceId is required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to complete upload' });
      return true;
    }

    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    const expectedSha256Body = parsed['expectedSha256'];
    let expectedSha256: string | null = null;
    if (expectedSha256Body !== undefined && expectedSha256Body !== null) {
      if (typeof expectedSha256Body !== 'string' || !SHA256_HEX_PATTERN.test(expectedSha256Body)) {
        sendJson(res, 400, { error: 'BAD_REQUEST: expectedSha256 must be a 64-character hex string' });
        return true;
      }
      expectedSha256 = expectedSha256Body.toLowerCase();
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus === 'ready') {
      sendJson(res, 200, presentFile(file));
      return true;
    }
    if (file.uploadStatus !== 'pending') {
      sendJson(res, 409, { error: 'UPLOAD_FAILED: Upload cannot be completed in its current state.' });
      return true;
    }

    const initExpectedSha256 =
      typeof file.metadata?.['expectedSha256'] === 'string' &&
      file.metadata['expectedSha256'].trim()
        ? file.metadata['expectedSha256'].trim().toLowerCase()
        : null;
    if (initExpectedSha256 && expectedSha256 && expectedSha256 !== initExpectedSha256) {
      sendJson(res, 422, {
        error:
          'CHECKSUM_MISMATCH: Complete expectedSha256 does not match the expectedSha256 pinned at upload init.',
        expectedSha256: initExpectedSha256,
        providedSha256: expectedSha256,
      });
      return true;
    }
    expectedSha256 = expectedSha256 ?? initExpectedSha256;

    const headSize = await objectStore.head(file.storageKey);
    if (headSize === null) {
      sendJson(res, 404, { error: 'OBJECT_MISSING: Uploaded object not found in storage.' });
      return true;
    }
    if (headSize <= 0) {
      sendJson(res, 400, { error: 'BAD_REQUEST: Uploaded object is empty.' });
      return true;
    }

    let originalSizeBytes = headSize;
    let storedSizeBytes = headSize;
    let compressionAlgorithm: 'none' | 'zstd' = 'none';
    let originalSha256: string;
    let storedSha256: string;

    if (headSize <= INLINE_COMPLETE_MAX_BYTES) {
      const rawBytes = await objectStore.get(file.storageKey);
      if (!rawBytes) {
        sendJson(res, 404, { error: 'OBJECT_MISSING: Uploaded object not found in storage.' });
        return true;
      }
      const actualSha256 = sha256Hex(rawBytes);
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        sendJson(res, 422, {
          error: 'CHECKSUM_MISMATCH: Uploaded object SHA-256 does not match expectedSha256.',
          expectedSha256,
          actualSha256,
        });
        return true;
      }

      const prepared = compressForStorage(rawBytes, file.mimeType, file.name);
      if (prepared.compressionAlgorithm === 'zstd') {
        await objectStore.put(file.storageKey, prepared.storedBytes, 'application/zstd');
      }
      originalSizeBytes = prepared.originalSizeBytes;
      storedSizeBytes = prepared.storedSizeBytes;
      compressionAlgorithm = prepared.compressionAlgorithm;
      originalSha256 = prepared.originalSha256;
      storedSha256 = prepared.storedSha256;
    } else {
      // Large objects (> 16 MiB) stay uncompressed inline to avoid buffering in
      // octo-api RAM; persist verified size and caller-supplied SHA-256 if any.
      originalSha256 = expectedSha256 ?? '';
      storedSha256 = originalSha256;
    }

    const completed = await dbCompleteFileUpload(workspaceId, fileId, {
      sizeBytes: originalSizeBytes,
      originalSizeBytes,
      storedSizeBytes,
      compressionAlgorithm,
      originalSha256,
      storedSha256,
    });
    if (!completed) {
      sendJson(res, 409, { error: 'UPLOAD_STATE_CHANGED: Upload is no longer pending.' });
      return true;
    }

    await attributeAgentAction(
      auth,
      workspaceId,
      'file.uploaded',
      `File ${file.name} uploaded via direct presigned upload`
    );

    const canIndexText = isIndexable(file.mimeType) && Boolean(loadEmbeddingConfigFromEnv());
    const canIndexImage = isIndexableImage(file.mimeType) && Boolean(loadMultimodalEmbeddingConfigFromEnv());
    if (canIndexText || canIndexImage) {
      try {
        await dbEnqueueJob(randomUUID(), workspaceId, 'rag_ingest_file', `rag:${fileId}`, { fileId }, auth.principal.id);
      } catch (err) {
        console.error(`Queueing search indexing failed for ${fileId}:`, err);
      }
    }

    sendJson(res, 200, completed);
    return true;
  }

  // 6. Presigned Download URL: GET /api/files/download
  if (pathname === '/api/files/download' && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'files')) {
      scopeDenied(res, 'files');
      return true;
    }

    const fileId = url.searchParams.get('fileId');
    const workspaceId = url.searchParams.get('workspaceId');
    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'member')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }

    // An archived file has no R2 object to presign, and a zstd-compressed file
    // must be transparently decompressed on /api/files/content so callers never
    // receive raw .zst bytes unexpectedly.
    const downloadUrl =
      r2Provider &&
      file.archiveState !== 'archived_drive' &&
      file.compressionAlgorithm !== 'zstd'
        ? await r2Provider.generatePresignedDownloadUrl(file.storageKey, 3600)
        : `/api/files/content?fileId=${fileId}&workspaceId=${workspaceId}`;
    sendJson(res, 200, { file: presentFile(file), downloadUrl });
    return true;
  }

  // 6b. File Content: GET /api/files/content?workspaceId=...&fileId=...
  // Streams authorized bytes for browser downloads, restoring cold files on demand.
  if (pathname === '/api/files/content' && req.method === 'GET') {
    const auth = await authorizeMediaRequest(req, url);
    if (auth === false) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not authorized for this workspace' });
      return true;
    }
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }

    const { fileId, workspaceId } = auth;

    const variantParam = url.searchParams.get('variant');
    if (variantParam !== null && variantParam !== '' && !isValidVariantProfile(variantParam)) {
      sendJson(res, 400, {
        error: `INVALID_VARIANT: variant must be one of ${VARIANT_PROFILES.join(', ')}`,
      });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }

    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    if (variantParam) {
      const variant = await dbGetReadyFileVariant(workspaceId, fileId, variantParam);
      if (!variant) {
        sendJson(res, 404, { error: 'VARIANT_NOT_FOUND' });
        return true;
      }
      const variantBytes = await objectStore.get(variant.storageKey);
      if (!variantBytes) {
        sendJson(res, 404, { error: 'VARIANT_NOT_FOUND' });
        return true;
      }
      const variantHeaders: Record<string, string> = {
        'Content-Type': variant.mimeType || 'application/octet-stream',
        'Content-Length': String(variantBytes.byteLength),
        'Cache-Control': 'private, no-store',
        'Access-Control-Allow-Origin': '*',
      };
      if (variant.sha256) {
        variantHeaders['ETag'] = `"${variant.sha256}"`;
      }
      res.writeHead(200, variantHeaders);
      res.end(variantBytes);
      return true;
    }

    const bytes = await ensureActiveBytes(workspaceId, file);
    if (!bytes) {
      if (file.archiveState === 'archived_drive' && !archiveDeps) {
        sendJson(res, 503, {
          error:
            'ARCHIVE_UNAVAILABLE: File is archived in Google Drive and archival restore is disabled on this server.',
        });
        return true;
      }
      sendJson(res, 404, { error: 'OBJECT_MISSING: Stored bytes not found for this record.' });
      return true;
    }

    if (typeof dbTouchFileAccessedAt === 'function') {
      try {
        await dbTouchFileAccessedAt(workspaceId, fileId);
      } catch {
        // Best-effort access tracking must never block serving bytes.
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': file.mimeType || 'application/octet-stream',
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-store',
      'Access-Control-Allow-Origin': '*',
    };
    if (file.originalSha256) {
      headers['ETag'] = `"${file.originalSha256}"`;
    }
    res.writeHead(200, headers);
    res.end(bytes);
    return true;
  }

  // 6c. Thumbnail: GET /api/files/thumbnail?workspaceId=...&fileId=...
  // Serves a cached small WebP derivative so grids never fetch full originals.
  if (pathname === '/api/files/thumbnail' && req.method === 'GET') {
    const auth = await authorizeMediaRequest(req, url);
    if (auth === false) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not authorized for this workspace' });
      return true;
    }
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }

    const { fileId, workspaceId, principalId } = auth;

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }

    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    // A thumbnail needs the original bytes; pull them back from the cold tier
    // first when the file has been archived.
    if (file.archiveState === 'archived_drive' && !(await ensureActiveBytes(workspaceId, file))) {
      sendJson(res, 404, { error: 'OBJECT_MISSING: Archived bytes could not be restored.' });
      return true;
    }

    const thumb = await ensureThumbnail(objectStore, fileId, file.storageKey, file.mimeType);

    if (!thumb) {
      // Not an image (or original missing/corrupt): send the caller to the full
      // object instead of inventing a derivative. The fallback keeps the same
      // scope that authorized this request, and a share-scoped fallback is
      // capped at the share's own expiry.
      const fallback = auth.share
        ? { kind: 'share' as const, fileId, workspaceId, shareId: auth.share.shareId }
        : {
            kind: 'principal' as const,
            fileId,
            workspaceId,
            principalId,
            ...(auth.keyId ? { keyId: auth.keyId } : {}),
          };
      res.writeHead(302, {
        Location: signMediaUrl('/api/files/content', fallback, 3600, auth.share?.validUntil ?? null),
      });
      res.end();
      return true;
    }

    res.writeHead(200, {
      'Content-Type': thumb.contentType,
      'Content-Length': String(thumb.bytes.byteLength),
      'Cache-Control': 'private, max-age=3600',
      'X-Octo-Thumbnail-Cache': thumb.cached ? 'hit' : 'miss',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(thumb.bytes);
    return true;
  }

  // 6d. File Variants List: GET /api/files/:id/variants?workspaceId=...
  const variantsMatch = pathname.match(/^\/api\/files\/([^/]+)\/variants$/);
  if (variantsMatch && req.method === 'GET') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'read')) {
      scopeDenied(res, 'read');
      return true;
    }

    const fileId = variantsMatch[1]!;
    const workspaceId = url.searchParams.get('workspaceId');
    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'member')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Not a member of this workspace' });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }

    const variants = await dbListFileVariants(workspaceId, fileId);
    sendJson(res, 200, { fileId, workspaceId, variants });
    return true;
  }

  // 6e. Opt-In Media Transcode: POST /api/files/:id/transcode
  const transcodeMatch = pathname.match(/^\/api\/files\/([^/]+)\/transcode$/);
  if (transcodeMatch && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const fileId = transcodeMatch[1]!;
    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId =
      typeof parsed['workspaceId'] === 'string'
        ? parsed['workspaceId']
        : (url.searchParams.get('workspaceId') ?? '');

    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to transcode files' });
      return true;
    }

    const profileRaw = parsed['profile'] ?? parsed['variant'] ?? parsed['variantKey'];
    if (!isValidVariantProfile(profileRaw)) {
      sendJson(res, 400, {
        error: `INVALID_VARIANT: profile must be one of ${VARIANT_PROFILES.join(', ')}`,
      });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }
    if (!isMimeCompatibleWithProfile(file.mimeType, profileRaw)) {
      sendJson(res, 400, {
        error: `UNSUPPORTED_MEDIA_TYPE: File MIME type '${file.mimeType}' is not compatible with profile '${profileRaw}'`,
      });
      return true;
    }

    if (!isMediaTranscodeEnabled()) {
      sendJson(res, 503, {
        error:
          'VIDEO_TRANSCODE_DISABLED: Server-side media transcoding is disabled by default (OCTO_VIDEO_TRANSCODE_ENABLED=false). Set OCTO_VIDEO_TRANSCODE_ENABLED=true or OCTO_VIDEO_TRANSCODE_URL to enable.',
      });
      return true;
    }

    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    const variantStorageKey = derivedVariantStorageKey(workspaceId, fileId, profileRaw);
    const variantMimeType = outputMimeTypeForProfile(profileRaw);
    await dbUpsertPendingFileVariant(
      workspaceId,
      fileId,
      profileRaw,
      variantMimeType,
      variantStorageKey
    );

    const { job } = await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'media_transcode',
      `transcode:${fileId}:${profileRaw}:${Date.now()}`,
      { fileId, variantKey: profileRaw, replaceOriginal: false },
      auth.principal.id
    );

    sendJson(res, 202, {
      fileId,
      variantKey: profileRaw,
      status: 'pending',
      jobId: job.id,
    });
    return true;
  }

  // 6f. R2 Storage Tier Transition: POST /api/files/:id/tier
  const tierMatch = pathname.match(/^\/api\/files\/([^/]+)\/tier$/);
  if (tierMatch && req.method === 'POST') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const fileId = tierMatch[1]!;
    const parsed = (await readJsonObject(req)) as Record<string, unknown>;
    const workspaceId =
      typeof parsed['workspaceId'] === 'string'
        ? parsed['workspaceId']
        : (url.searchParams.get('workspaceId') ?? '');

    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required to change file storage tier' });
      return true;
    }

    const targetTier = parsed['targetTier'];
    if (!isValidStorageTier(targetTier)) {
      sendJson(res, 400, {
        error: `INVALID_STORAGE_TIER: targetTier must be one of ${STORAGE_TIERS.join(', ')}`,
      });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }
    if (file.archiveState !== 'active_r2') {
      sendJson(res, 409, { error: 'FILE_ARCHIVED: Only active R2 files can transition storage tier.' });
      return true;
    }
    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    // Short-circuit idempotent same-tier requests so S3/R2 CopyObject is never
    // invoked with an unchanged StorageClass (which S3/R2 rejects with InvalidRequest).
    if (file.storageTier === targetTier) {
      sendJson(res, 200, presentFile(file));
      return true;
    }

    if (r2Provider) {
      await r2Provider.setObjectStorageClass(file.storageKey, r2StorageClassForTier(targetTier));
    }

    const updated = await dbUpdateFileStorageTier(workspaceId, fileId, targetTier);
    if (!updated) {
      sendJson(res, 409, { error: 'FILE_ARCHIVED: File state changed and could not transition storage tier.' });
      return true;
    }

    await attributeAgentAction(
      auth,
      workspaceId,
      'file.tiered',
      `File ${fileId} transitioned to storage tier ${targetTier}`
    );

    sendJson(res, 200, presentFile(updated));
    return true;
  }

  // 7. Publish / unpublish: POST /api/files/:id/publish | /unpublish
  // Registered before delete and archive so the suffix is not parsed as an id.
  if (
    pathname.startsWith('/api/files/') &&
    (pathname.endsWith('/publish') || pathname.endsWith('/unpublish')) &&
    req.method === 'POST'
  ) {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'write')) {
      scopeDenied(res, 'write');
      return true;
    }

    const publishing = pathname.endsWith('/publish');
    const suffix = publishing ? '/publish' : '/unpublish';
    const fileId = pathname.slice('/api/files/'.length, -suffix.length);
    const workspaceId = url.searchParams.get('workspaceId');
    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, {
        error: publishing
          ? 'FORBIDDEN: Operator role or higher required to publish'
          : 'FORBIDDEN: Operator role or higher required to unpublish',
      });
      return true;
    }
    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }

    if (!publishing) {
      if (file.publishedAt == null && file.publicKey == null) {
        sendJson(res, 200, { fileId, published: false });
        return true;
      }
      if (!publicTarget) {
        sendJson(res, 503, { error: 'PUBLIC_STORAGE_UNAVAILABLE: public file bucket is not configured' });
        return true;
      }
      try {
        await clearPublishedObject({
          publishedAt: file.publishedAt,
          publicKey: file.publicKey ?? fileId,
          deletePublic: deletePublicObject,
        });
      } catch (err) {
        const message =
          err instanceof PublishStepError
            ? err.message
            : 'PUBLIC_DELETE_FAILED: the public object could not be removed';
        sendJson(res, 502, { error: message });
        return true;
      }
      await dbClearFilePublished(fileId, workspaceId);
      await attributeAgentAction(
        auth,
        workspaceId,
        'file.unpublished',
        `File ${fileId} removed from the public bucket`
      );
      sendJson(res, 200, { fileId, published: false });
      return true;
    }

    if (!publicTarget) {
      sendJson(res, 503, { error: 'PUBLIC_STORAGE_UNAVAILABLE: public file bucket is not configured' });
      return true;
    }
    if (file.archiveState === 'active_r2') {
      const size = await objectStore.head(file.storageKey);
      if (size === null) {
        sendJson(res, 404, { error: 'OBJECT_MISSING: Stored bytes not found for this record.' });
        return true;
      }
    }

    const wasPublished = file.publishedAt != null;
    const publishTarget = publicTarget;
    const publishProvider = r2Provider;
    let copied: { url: string; publicKey: string };
    try {
      const needsDecompressedCopy =
        publicTarget.mode === 'local' || file.compressionAlgorithm === 'zstd';
      const activeBytes = needsDecompressedCopy ? await ensureActiveBytes(workspaceId, file) : null;
      const result = await publishSnapshot({
        fileId,
        mimeType: file.mimeType,
        archiveState: file.archiveState,
        baseUrl: publicTarget.baseUrl,
        activeBytes,
        writePublic: async (key, bytes, contentType) => {
          if (publishTarget.mode === 'r2' && publishProvider && publishTarget.publicBucket) {
            await publishProvider.putObjectInBucket(
              publishTarget.publicBucket,
              key,
              bytes,
              contentType
            );
            return;
          }
          if (!publicLocalStore) {
            throw new PublishStepError(
              'PUBLIC_COPY_FAILED',
              'PUBLIC_COPY_FAILED: the public object could not be written'
            );
          }
          await publicLocalStore.put(key, bytes, contentType);
        },
        copyDirect:
          publishTarget.mode === 'r2' &&
          publishProvider &&
          publishTarget.publicBucket &&
          file.compressionAlgorithm !== 'zstd'
            ? async () => {
                await publishProvider.copyToBucket(
                  publishTarget.publicBucket!,
                  file.storageKey,
                  fileId,
                  file.mimeType
                );
              }
            : undefined,
      });
      if (!result.ok) {
        const error =
          result.code === 'FILE_NOT_ACTIVE'
            ? 'FILE_NOT_ACTIVE: restore the file before publishing; publish does not restore'
            : 'OBJECT_MISSING: Stored bytes not found for this record.';
        sendJson(res, result.code === 'FILE_NOT_ACTIVE' ? 409 : 404, { error });
        return true;
      }
      copied = result;
    } catch (err) {
      const message =
        err instanceof PublishStepError
          ? err.message
          : 'PUBLIC_COPY_FAILED: the public object could not be written';
      sendJson(res, 502, { error: message });
      return true;
    }

    const publishedAt = await dbMarkFilePublished(fileId, workspaceId, copied.publicKey);
    if (!publishedAt) {
      if (!wasPublished) {
        try {
          await deletePublicObject(copied.publicKey);
        } catch (cleanupError) {
          console.error(`Public publish cleanup failed for ${fileId}:`, cleanupError);
        }
      }
      sendJson(res, 409, {
        error: 'FILE_NOT_ACTIVE: restore the file before publishing; publish does not restore',
      });
      return true;
    }

    await attributeAgentAction(auth, workspaceId, 'file.published', `File ${fileId} published`);
    sendJson(res, 200, {
      fileId,
      url: copied.url,
      publishedAt,
      republished: wasPublished,
    });
    return true;
  }

  // 7. File Delete: DELETE /api/files/:id
  if (pathname.startsWith('/api/files/') && req.method === 'DELETE') {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    if (!requireScope(auth, 'delete')) {
      scopeDenied(res, 'delete');
      return true;
    }

    const fileId = pathname.slice('/api/files/'.length);
    const workspaceId = url.searchParams.get('workspaceId');
    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }
    if (!objectStore) {
      sendJson(res, 503, { error: 'STORAGE_UNAVAILABLE: no storage backend configured.' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'admin')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Owner or admin role required to delete files' });
      return true;
    }

    const result = await dbDeleteFileIfIdle(workspaceId, fileId);
    if (result.status === 'missing') {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (result.status === 'busy') {
      sendJson(res, 409, { error: 'FILE_BUSY: archive or restore is in progress' });
      return true;
    }

    let storageKey = result.storageKey;
    let archiveLocator: string | null = result.status === 'deleted' ? (result.archiveLocator ?? null) : null;
    if (result.status === 'awaiting_public_delete') {
      if (!publicTarget) {
        sendJson(res, 503, { error: 'PUBLIC_STORAGE_UNAVAILABLE: public file bucket is not configured' });
        return true;
      }
      try {
        await clearPublishedObject({
          publishedAt: new Date().toISOString(),
          publicKey: result.publicKey,
          deletePublic: deletePublicObject,
        });
      } catch (err) {
        const message =
          err instanceof PublishStepError
            ? err.message
            : 'PUBLIC_DELETE_FAILED: the public object could not be removed';
        sendJson(res, 502, { error: message });
        return true;
      }
      const finished = await dbFinishFileDelete(workspaceId, fileId);
      if (finished.status === 'busy') {
        await dbClearFilePublished(fileId, workspaceId);
        sendJson(res, 409, { error: 'FILE_BUSY: archive or restore is in progress' });
        return true;
      }
      if (finished.status === 'missing') {
        sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
        return true;
      }
      storageKey = finished.storageKey;
      archiveLocator = finished.archiveLocator ?? null;
    }

    await objectStore.delete(storageKey);

    if (archiveLocator && archiveDeps) {
      try {
        await archiveDeps.archive.delete(archiveLocator);
      } catch (archiveErr) {
        console.error(`Archive delete cleanup failed for ${fileId} (${archiveLocator}):`, archiveErr);
      }
    }

    await attributeAgentAction(auth, workspaceId, 'file.deleted', `File ${fileId} deleted by agent principal`);
    sendJson(res, 200, { success: true, fileId });
    return true;
  }

  // 7b. Archive / Restore: POST /api/files/:id/archive | /restore
  // Both are queued as jobs rather than executed inline, so the copy-verify-
  // delete ordering runs under the worker's lease and retry accounting.
  if (
    pathname.startsWith('/api/files/') &&
    (pathname.endsWith('/archive') || pathname.endsWith('/restore')) &&
    req.method === 'POST'
  ) {
    const auth = await authenticateRequest(req);
    if (!auth) {
      sendJson(res, 401, { error: 'UNAUTHENTICATED' });
      return true;
    }
    const direction = pathname.endsWith('/archive') ? 'archive' : 'restore';
    // Archiving removes the bytes from the active tier, so it needs the delete
    // scope; restoring only writes them back and needs write.
    const requiredScope: OctoScope = direction === 'archive' ? 'delete' : 'write';
    if (!requireScope(auth, requiredScope)) {
      scopeDenied(res, requiredScope);
      return true;
    }

    const suffix = `/${direction}`;
    const fileId = pathname.slice('/api/files/'.length, -suffix.length);
    const workspaceId = url.searchParams.get('workspaceId');
    if (!fileId || !workspaceId) {
      sendJson(res, 400, { error: 'fileId and workspaceId required' });
      return true;
    }
    if (!requireUuid(res, fileId, 'fileId')) return true;
    if (!requireUuid(res, workspaceId, 'workspaceId')) return true;

    // A workspace-scoped key may only touch its own workspace.
    if (!keyWorkspaceMatches(auth, workspaceId)) {
      sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
      return true;
    }

    const mem = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
    if (!mem || !roleAllows(auth, mem.role, 'operator')) {
      sendJson(res, 403, { error: 'FORBIDDEN: Operator role or higher required' });
      return true;
    }

    if (!archiveDeps) {
      sendJson(res, 503, {
        error: 'ARCHIVE_UNAVAILABLE: Google Drive archival is not configured on this server.',
      });
      return true;
    }

    const file = await dbGetFile(workspaceId, fileId);
    if (!file) {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (file.uploadStatus !== 'ready') {
      sendJson(res, 409, {
        error:
          'UPLOAD_PENDING: File upload has not been completed. Call POST /api/files/uploads/:id/complete before reading, downloading, or acting on this file.',
      });
      return true;
    }

    const transition = await enqueueFileTransition(
      direction,
      workspaceId,
      { id: file.id, storageKey: file.storageKey, mimeType: file.mimeType },
      auth.principal.id
    );
    if (transition.status === 'missing') {
      sendJson(res, 404, { error: 'FILE_NOT_FOUND' });
      return true;
    }
    if (transition.status === 'busy') {
      sendJson(res, 409, { error: 'FILE_BUSY: another archive or restore is in progress' });
      return true;
    }
    const { job, created } = transition;

    if (created) {
      await dbRecordActivity(
        workspaceId,
        'file.archive_requested',
        `File ${fileId} ${direction} queued`,
        job.id,
        auth.principal.id
      );
    }

    sendJson(res, 202, { job, created });
    return true;
  }

  return false;
}
