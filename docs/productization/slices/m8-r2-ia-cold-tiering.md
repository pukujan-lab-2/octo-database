# Slice M8 — R2 Infrequent Access (`STANDARD_IA`) Cold Tiering & Cold-Aware Multimodal Rehydration

**Status:** Owner-approved for execution (Google Drive archival untouched & disabled; originals & Zstd payloads preserved)  
**Robustness Target:** Level 2 (TDD + metamorphic invariants + RLS key-scope fence + live E2E)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications and AI agents that store large or aging workspace files in Cloudflare R2 and want lower-cost `STANDARD_IA` cold storage without breaking transparent retrieval, Zstd decompression, or multimodal RAG reasoning.

**Job:**
1. Track per-file R2 storage tier (`standard` | `infrequent_access`), tiering timestamp (`tiered_at`), and recent read timestamp (`last_accessed_at`) in `octo.files`.
2. Transition active, ready R2 objects between `STANDARD` and `STANDARD_IA` in-place using S3 `CopyObjectCommand` (`MetadataDirective: 'COPY'`) via `POST /api/files/:id/tier`, preserving exact stored bytes, `ContentType`, `original_sha256`, and `compression_algorithm` (including Zstd-compressed files) without re-downloading.
3. Provide a pure auto-tiering eligibility policy (`isEligibleForAutoTier`) that respects Cloudflare R2 IA's 128 KiB minimum billable object size (`131072` bytes), never auto-tiers pending/archived/already-IA files, and respects `last_accessed_at ?? created_at` age thresholds.
4. Annotate multimodal RAG query results (`POST /api/rag/query` with `includeMediaUrls: true`) with each matched file's live `storageTier` (`standard` | `infrequent_access` | `archived_drive`).
5. Transparently serve `'infrequent_access'` files via `GET /api/files/content` (decompressing Zstd if needed) while updating `last_accessed_at = now()`, and fail cleanly with `503 ARCHIVE_UNAVAILABLE` for `'archived_drive'` files when Google Drive archival is disabled.

**Out of scope:**
- Removing or modifying existing Google Drive archival code (left untouched and disabled).
- Destructive deletion or re-encoding of original files during tier transitions.

---

## 2. SDD — System and Interface Design

### Schema Migration (`db/migrations/20261209000000_r2_ia_storage_tier_and_access_tracking.sql`)
- Strictly additive & 100% idempotent on `octo.files`:
  - `storage_tier TEXT NOT NULL DEFAULT 'standard' CHECK (storage_tier IN ('standard', 'infrequent_access'))`
  - `tiered_at TIMESTAMPTZ`
  - `last_accessed_at TIMESTAMPTZ`
- Partial index `idx_files_tiering_candidates ON octo.files (workspace_id, storage_tier, last_accessed_at, created_at) WHERE status = 'active' AND upload_status = 'ready'`.
- Existing RLS policies and `tenant_scope_fence` on `octo.files` remain intact.

### R2 Storage-Class Transition & Pure Policy (`src/storage/r2-client.ts`, `src/storage/tiering.ts`)
- `R2StorageProvider.setObjectStorageClass(key, storageClass)` issues S3 `CopyObjectCommand` with:
  - `Bucket: this.bucket`
  - `Key: key`
  - `CopySource: encodeCopySource(this.bucket, key)`
  - `StorageClass: 'STANDARD' | 'STANDARD_IA'`
  - `MetadataDirective: 'COPY'`
- Pure policy module `src/storage/tiering.ts`:
  - `DEFAULT_MIN_IA_SIZE_BYTES = 131072` (128 KiB)
  - `isValidStorageTier(tier)`: narrows `'standard' | 'infrequent_access'`
  - `r2StorageClassForTier(tier)`: maps `'standard' -> 'STANDARD'`, `'infrequent_access' -> 'STANDARD_IA'`
  - `effectiveStorageTier(storageTier, archiveState)`: returns `'archived_drive'` if `archiveState === 'archived_drive'`, else `storageTier`
  - `isEligibleForAutoTier(file, policy, now)`: returns `true` only when `status === 'active'`, `uploadStatus === 'ready'`, `storageTier === 'standard'`, `archiveState === 'active_r2'`, `(storedSizeBytes ?? sizeBytes) >= (policy.minSizeBytes ?? 131072)`, and `now - (lastAccessedAt ?? createdAt) >= policy.minAgeDays`.

### HTTP Surface (`src/routes/files.ts`, `src/routes/rag.ts`, `src/api/capabilities.ts`, `tests/e2e/route-table.ts`)
- `POST /api/files/:id/tier` (`write`, `operator+`):
  - Enforces auth, `write` scope, workspace key binding, membership, and `operator+` role **before** body validation.
  - Validates `targetTier` (`400 INVALID_STORAGE_TIER`).
  - Verifies file exists in `workspaceId` (`404 FILE_NOT_FOUND`), `uploadStatus === 'ready'` (`409 UPLOAD_PENDING`), and `archiveState === 'active_r2'` (`409 FILE_ARCHIVED`).
  - Calls `r2Provider.setObjectStorageClass(...)` when R2 is configured (updates DB metadata cleanly in local-store test mode), sets `storage_tier` and `tiered_at`, and preserves `original_sha256` and `compression_algorithm`.
- `POST /api/rag/query` (`includeMediaUrls: true`, scopes `['read', 'files']`):
  - Batch-reads live `storage_tier` and `archive_state` from `octo.files` for matched `mediaFileId`s and annotates each match with `storageTier: 'standard' | 'infrequent_access' | 'archived_drive'`.
- `GET /api/files/content`:
  - Serves `'infrequent_access'` bytes transparently with `200`, exact original SHA-256 (decompressing Zstd when needed), and best-effort updates `last_accessed_at = now()`.
  - Returns `503 ARCHIVE_UNAVAILABLE` for `'archived_drive'` files when `archiveDeps` is not configured.

---

## 3. EVAL / TDD — Completion Oracle

1. **Unit (`tests/unit/storage-tiering.test.ts`):**
   - `isValidStorageTier`, `r2StorageClassForTier`, `effectiveStorageTier`.
   - `isEligibleForAutoTier`: rejects `< 128 KiB`, recently accessed, `pending`, already `infrequent_access`, `archived_drive`; accepts aged `>= 128 KiB` active ready files.
   - `buildStorageClassCopyInput` and `R2StorageProvider.setObjectStorageClass` (`STANDARD_IA` / `STANDARD`, `MetadataDirective: 'COPY'`, encoded `CopySource`).
2. **E2E (`tests/e2e/file-r2-ia-tiering.spec.ts` + `tests/e2e/route-isolation.spec.ts`):**
   - Tier transitions `standard -> infrequent_access -> standard` preserving `originalSha256` and `compressionAlgorithm` (including Zstd-compressed JSON).
   - `400 INVALID_STORAGE_TIER`, `403` read-only / non-member / cross-workspace key refusals, `404` cross-workspace file refusal.
   - `POST /api/rag/query` with `includeMediaUrls: true` annotates `storageTier: 'infrequent_access'`; following `match.mediaUrl` returns `200` with exact original SHA-256 bytes and updates `last_accessed_at`.
   - `archived_drive` file returns `503 ARCHIVE_UNAVAILABLE` (never `500`) when Google Drive archival is disabled.
   - `route-isolation.spec.ts` and `tests/unit/route-table-drift.test.ts` remain 100% green.
