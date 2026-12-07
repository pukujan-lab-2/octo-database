/**
 * Logical File Catalog Service (Slice 2)
 *
 * Coordinates database file metadata (octo.files) with Cloudflare R2 active storage.
 */

import { randomUUID } from 'crypto';
import { SupabaseClient } from '@supabase/supabase-js';
import { Principal, WorkspaceRole } from '../types/auth';
import { evaluateWorkspaceAccess } from '../auth/authorization';
import { CompressionAlgorithm, compressForStorage } from './compression';
import { R2StorageProvider } from './r2-client';
import { StorageTier } from './tiering';

export type UploadStatus = 'pending' | 'ready' | 'failed';

export interface FileRecord {
  id: string;
  workspaceId: string;
  createdBy: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  originalSizeBytes?: number;
  storedSizeBytes?: number;
  compressionAlgorithm?: CompressionAlgorithm;
  originalSha256?: string | null;
  storedSha256?: string | null;
  uploadStatus?: UploadStatus;
  provider: string;
  storageKey: string;
  status: 'pending' | 'active' | 'deleted';
  contentHash: string | null;
  archiveState?: 'active_r2' | 'archiving' | 'archived_drive' | 'restoring' | 'reconciliation_required' | string;
  storageTier?: StorageTier;
  tieredAt?: string | null;
  lastAccessedAt?: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface UploadFileInput {
  name: string;
  mimeType: string;
  data: Uint8Array | Buffer | string;
  metadata?: Record<string, unknown>;
}

export interface FileWithUrl {
  file: FileRecord;
  downloadUrl: string;
}

/**
 * Uploads a file to a workspace:
 * 1. Checks caller's workspace permissions (owner, admin, or operator).
 * 2. Uploads payload to R2 bucket.
 * 3. Commits metadata to octo.files table.
 * 4. Fails closed with automatic cleanup if database write fails.
 */
export async function uploadWorkspaceFile(
  supabase: SupabaseClient,
  r2: R2StorageProvider,
  principal: Principal,
  workspaceId: string,
  input: UploadFileInput
): Promise<FileRecord> {
  const access = await evaluateWorkspaceAccess(supabase, workspaceId);

  if (!access.allowed || !access.role) {
    throw new Error(`FORBIDDEN: Access denied to workspace ${workspaceId}`);
  }

  const role = access.role;
  const canUpload = role === 'owner' || role === 'admin' || role === 'operator';
  if (!canUpload) {
    throw new Error('FORBIDDEN: Insufficient role to upload files (operator+ required)');
  }

  const fileId = randomUUID();
  const sanitizedName = input.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storageKey = `workspaces/${workspaceId}/${fileId}/${sanitizedName}`;

  const rawBytes =
    typeof input.data === 'string'
      ? Buffer.from(input.data, 'utf-8')
      : Buffer.isBuffer(input.data)
        ? input.data
        : Buffer.from(input.data);
  const prepared = compressForStorage(rawBytes, input.mimeType, input.name);

  // 1. Upload bytes to R2 (compressed when selective Zstd shrank the payload)
  const storedContentType =
    prepared.compressionAlgorithm === 'zstd' ? 'application/zstd' : input.mimeType;
  await r2.putObject(storageKey, prepared.storedBytes, storedContentType);

  // 2. Commit record to octo.files
  const now = new Date().toISOString();
  const fileRow = {
    id: fileId,
    workspace_id: workspaceId,
    created_by: principal.id,
    name: input.name,
    mime_type: input.mimeType,
    size_bytes: prepared.originalSizeBytes,
    original_size_bytes: prepared.originalSizeBytes,
    stored_size_bytes: prepared.storedSizeBytes,
    compression_algorithm: prepared.compressionAlgorithm,
    original_sha256: prepared.originalSha256,
    stored_sha256: prepared.storedSha256,
    upload_status: 'ready',
    provider: 'r2',
    storage_key: storageKey,
    status: 'active',
    content_hash: prepared.originalSha256,
    metadata: input.metadata ?? {},
    created_at: now,
    updated_at: now,
  };

  const { data: inserted, error: dbError } = await supabase
    .schema('octo')
    .from('files')
    .insert(fileRow)
    .select('*')
    .single();

  if (dbError || !inserted) {
    // Cleanup R2 object if DB insertion failed
    try {
      await r2.deleteObject(storageKey);
    } catch {
      // Best effort cleanup
    }
    throw new Error(`FILE_METADATA_INSERT_FAILED: ${dbError?.message ?? 'Unknown error'}`);
  }

  return mapFileRowToRecord(inserted);
}

/**
 * Retrieves a file record and generates a short-lived presigned download URL.
 * Fails closed if the caller lacks workspace membership.
 */
export async function getWorkspaceFile(
  supabase: SupabaseClient,
  r2: R2StorageProvider,
  principal: Principal,
  workspaceId: string,
  fileId: string
): Promise<FileWithUrl> {
  const access = await evaluateWorkspaceAccess(supabase, workspaceId);

  if (!access.allowed) {
    throw new Error(`FORBIDDEN: Access denied to workspace ${workspaceId}`);
  }

  const { data, error } = await supabase
    .schema('octo')
    .from('files')
    .select('*')
    .eq('id', fileId)
    .eq('workspace_id', workspaceId)
    .single();

  if (error || !data) {
    throw new Error(`FILE_NOT_FOUND: File ${fileId} not found in workspace`);
  }

  const file = mapFileRowToRecord(data);
  if ((file.uploadStatus ?? 'ready') !== 'ready') {
    throw new Error(
      `UPLOAD_PENDING: File ${fileId} upload has not completed. Call POST /api/files/uploads/${fileId}/complete before reading or downloading.`
    );
  }
  // An archived file has no R2 object to presign, and a zstd-compressed file
  // must be transparently decompressed so callers always receive original bytes.
  const downloadUrl =
    (data as { archive_state?: string }).archive_state === 'archived_drive' ||
    file.compressionAlgorithm === 'zstd'
      ? `/api/files/content?fileId=${fileId}&workspaceId=${workspaceId}`
      : await r2.generatePresignedDownloadUrl(file.storageKey, 3600);

  return { file, downloadUrl };
}

/**
 * Lists all active files in a workspace.
 * RLS enforces that callers only see files in authorized workspaces.
 */
export async function listWorkspaceFiles(
  supabase: SupabaseClient,
  workspaceId: string
): Promise<FileRecord[]> {
  const { data, error } = await supabase
    .schema('octo')
    .from('files')
    .select('*')
    .eq('workspace_id', workspaceId)
    .eq('status', 'active')
    .order('created_at', { ascending: false });

  if (error) {
    throw new Error(`LIST_FILES_FAILED: ${error.message}`);
  }

  if (!data) return [];
  return data.map(mapFileRowToRecord);
}

/**
 * Deletes a file from both R2 storage and the database catalog.
 * Requires owner or admin role in the workspace.
 */
export async function deleteWorkspaceFile(
  supabase: SupabaseClient,
  r2: R2StorageProvider,
  principal: Principal,
  workspaceId: string,
  fileId: string
): Promise<void> {
  const access = await evaluateWorkspaceAccess(supabase, workspaceId);

  if (!access.allowed || !access.role) {
    throw new Error(`FORBIDDEN: Access denied to workspace ${workspaceId}`);
  }

  const role = access.role;
  const canDelete = role === 'owner' || role === 'admin';
  if (!canDelete) {
    throw new Error('FORBIDDEN: Only owners and admins can delete files');
  }

  const { data, error: selectError } = await supabase
    .schema('octo')
    .from('files')
    .select('storage_key')
    .eq('id', fileId)
    .eq('workspace_id', workspaceId)
    .single();

  if (selectError || !data) {
    throw new Error(`FILE_NOT_FOUND: File ${fileId} not found`);
  }

  // Delete from R2
  await r2.deleteObject(data.storage_key);

  // Delete from DB catalog
  const { error: deleteError } = await supabase
    .schema('octo')
    .from('files')
    .delete()
    .eq('id', fileId)
    .eq('workspace_id', workspaceId);

  if (deleteError) {
    throw new Error(`FILE_DELETE_FAILED: ${deleteError.message}`);
  }
}

interface RawFileRow {
  id: string;
  workspace_id: string;
  created_by: string;
  name: string;
  mime_type: string;
  size_bytes: number | string;
  original_size_bytes?: number | string | null;
  stored_size_bytes?: number | string | null;
  compression_algorithm?: CompressionAlgorithm | null;
  original_sha256?: string | null;
  stored_sha256?: string | null;
  upload_status?: UploadStatus | null;
  provider: string;
  storage_key: string;
  status: 'pending' | 'active' | 'deleted';
  content_hash: string | null;
  storage_tier?: StorageTier | null;
  tiered_at?: string | null;
  last_accessed_at?: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

function parseOptionalInt(value: number | string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  return typeof value === 'string' ? parseInt(value, 10) : value;
}

function mapFileRowToRecord(row: unknown): FileRecord {
  const r = row as RawFileRow;
  const sizeBytes = typeof r.size_bytes === 'string' ? parseInt(r.size_bytes, 10) : r.size_bytes;
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    createdBy: r.created_by,
    name: r.name,
    mimeType: r.mime_type,
    sizeBytes,
    originalSizeBytes: parseOptionalInt(r.original_size_bytes) ?? sizeBytes,
    storedSizeBytes: parseOptionalInt(r.stored_size_bytes) ?? sizeBytes,
    compressionAlgorithm: r.compression_algorithm ?? 'none',
    originalSha256: r.original_sha256 ?? null,
    storedSha256: r.stored_sha256 ?? null,
    uploadStatus: r.upload_status ?? 'ready',
    provider: r.provider,
    storageKey: r.storage_key,
    status: r.status,
    contentHash: r.content_hash,
    storageTier: r.storage_tier ?? 'standard',
    tieredAt: r.tiered_at ?? null,
    lastAccessedAt: r.last_accessed_at ?? null,
    metadata: r.metadata ?? {},
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
