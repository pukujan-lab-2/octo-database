# Slice M6 — File Data Plane: Native Zstd Compression, Real SHA-256 & Direct Presigned R2 Uploads

**Status:** Owner-approved for execution (Google Drive archival left untouched & disabled)  
**Robustness Target:** Level 2 (TDD + metamorphic invariants + isolated hidden holdouts + Quint multi-component model + live R2/local E2E)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications and AI agents uploading high-volume text/JSON/CSV/Markdown artifacts, large PDFs/media files, and Parquet datasets into Octo workspaces without bottlenecking `octo-api` RAM or storing uncompressed/unhashed blobs on Cloudflare R2.

**Job:**
1. Automatically compress compressible files with native **Zstandard (Zstd, level 3)** via Node 22's built-in `node:zlib` on upload (and transparently decompress on download) while skipping already-compressed/streaming formats (JPEG, PNG, WebP, MP4, MP3, ZIP, PDF, Parquet) so byte-range/media streaming is never broken.
2. Compute and persist **real SHA-256 content hashes** (`original_sha256`, `stored_sha256`), `original_size_bytes`, `stored_size_bytes`, and `compression_algorithm` (`'zstd' | 'none'`) on `octo.files`, replacing the legacy `'stored-<bytes>'` placeholder.
3. Support **direct presigned R2 uploads** (`POST /api/files/uploads/init` → client PUT directly to R2 → `POST /api/files/uploads/:id/complete` + async post-upload SHA-256 verification and selective Zstd compression job) so large files bypass `octo-api`'s 4 GB RAM container completely.
4. Enforce explicit **`COMPRESSION ZSTD`** on DuckDB Parquet writes in `src/analytics/engine.ts`.

**Out of scope:**
- Removing or modifying existing Google Drive archival routes/code (keep untouched & disabled when Drive env vars are absent).
- Lossy media transcoding (WebP/AVIF/HLS video) — remains separate from lossless storage compression.

---

## 2. SDD — System and Interface Design

### Schema Migration (`db/migrations/<ts>_file_data_plane_compression_presign.sql`)
- Strictly additive & 100% idempotent on `octo.files`:
  - `original_size_bytes BIGINT` (backfilled from `size_bytes`)
  - `stored_size_bytes BIGINT` (backfilled from `size_bytes`)
  - `compression_algorithm TEXT NOT NULL DEFAULT 'none' CHECK (compression_algorithm IN ('none', 'zstd'))`
  - `original_sha256 TEXT` (64-char hex when computed)
  - `stored_sha256 TEXT` (64-char hex when computed)
  - `upload_status TEXT NOT NULL DEFAULT 'ready' CHECK (upload_status IN ('pending', 'ready', 'failed'))`
  - Keep existing `size_bytes` (= `original_size_bytes`, so callers/UI always see true logical byte length) and `content_hash` (= `original_sha256` on new uploads, preserving compatibility for existing rows).
  - Add index `idx_files_workspace_original_sha256 ON octo.files (workspace_id, original_sha256) WHERE original_sha256 IS NOT NULL`.
  - RLS & `tenant_scope_fence` on `octo.files` stay 100% enforced (`scripts/verify-key-scope-fence.ts`).

### Pure Compression Policy (`src/storage/compression.ts`)
- `isCompressibleMime(mimeType: string, filename?: string): boolean`:
  - Returns `true` for `text/*`, `application/json`, `application/ld+json`, `application/x-ndjson`, `application/xml`, `application/javascript`, `application/typescript`, `image/svg+xml`, `application/sql`, `application/yaml`, `application/x-yaml`, `application/csv`, `text/csv`, `text/markdown`, etc.
  - Returns `false` for already-compressed / streaming formats (`image/jpeg`, `image/png`, `image/webp`, `image/avif`, `image/gif`, `video/*`, `audio/*`, `application/pdf`, `application/zip`, `application/gzip`, `application/zstd`, `application/vnd.apache.parquet`, `application/vnd.openxmlformats-*`, `application/octet-stream` unless extension is clearly text/json/csv/md/sql/yaml/xml/svg).
- `compressForStorage(bytes: Buffer, mimeType: string, filename?: string)`:
  - Computes `originalSha256 = sha256(bytes)`.
  - If `bytes.length >= 512` and `isCompressibleMime(mimeType, filename)`, compresses with `zlib.zstdCompressSync(bytes, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })`.
  - **Shrink-only invariant:** Only stores compressed bytes (`compressionAlgorithm: 'zstd'`) if `compressed.length < bytes.length`; otherwise stores raw bytes (`compressionAlgorithm: 'none'`).
  - Always returns `{ storedBytes, compressionAlgorithm, originalSizeBytes, storedSizeBytes, originalSha256, storedSha256 }`.
- `decompressFromStorage(storedBytes: Buffer, compressionAlgorithm: 'none' | 'zstd')`:
  - Returns `storedBytes` unchanged when `'none'`; runs `zlib.zstdDecompressSync(storedBytes)` when `'zstd'`.

### Direct Presigned Upload Flow (`src/routes/files.ts`, `src/storage/file-service.ts`, `src/api/capabilities.ts`, `tests/e2e/route-table.ts`, `src/mcp/`)
- `POST /api/files/uploads/init` (`write`, `operator+`):
  - Auth/scope/workspace/membership/role checked **before** body validation or R2 check!
  - Accepts `{ workspaceId, filename, mimeType, sizeBytes, expectedSha256? }`.
  - Validates `sizeBytes > 0` and within max upload limit (e.g. `5 GiB`), derives server-side `storageKey = workspaces/<workspaceId>/<fileId>/<safeFilename>`, inserts `octo.files` row with `upload_status = 'pending'`, generates a short-lived presigned PUT URL via `R2Client.getPresignedUploadUrl` (or returns `501 DIRECT_UPLOAD_UNSUPPORTED` when storage backend is local-only without presign support, after auth checks!).
  - Returns `201 { fileId, uploadUrl, expiresInSeconds, method: 'PUT', requiredHeaders: { 'Content-Type': mimeType }, storageKey }`.
- `POST /api/files/uploads/:id/complete` (`write`, `operator+`):
  - Auth/scope/workspace/membership/role checked first!
  - Verifies the pending `octo.files` row belongs to `workspaceId` (cross-workspace `fileId` returns `404` with zero leak!).
  - Verifies the object actually exists in R2 (`headObject` / `getObject`), verifies size & optional `expectedSha256` (returns `422 CHECKSUM_MISMATCH` if mismatch, never marking `'ready'`), computes real SHA-256, applies selective Zstd L3 compression (inline for small/medium files <= 16 MB, or marks `ready` with `compression_algorithm = 'none'` and queues background verification/compression for > 16 MB), sets `upload_status = 'ready'`, and queues RAG ingest if applicable.
- `GET /api/files/content` & `GET /api/files/:id/download`:
  - Pending (`upload_status !== 'ready'`) files are NOT served (`404` or `409 UPLOAD_PENDING`).
  - For `compression_algorithm === 'zstd'`, transparently decompresses bytes on `/api/files/content` (and returns exact original bytes + `Content-Length: originalSizeBytes` + `ETag: "<originalSha256>"`); for presigned download URLs on `'zstd'`-compressed files, routes through signed `/api/files/content` so callers never receive raw `.zst` bytes unexpectedly!
- **Explicit Parquet Zstd (`src/analytics/engine.ts`):**
  - Update DuckDB `COPY (...) TO ... (FORMAT PARQUET, COMPRESSION ZSTD)` on analytics query results so every generated Parquet artifact explicitly uses Zstd compression.

### Capabilities & MCP
- Add `files.upload.init` (`POST /api/files/uploads/init`, `write`, `operator+`) and `files.upload.complete` (`POST /api/files/uploads/:id/complete`, `write`, `operator+`) to `OCTO_CAPABILITIES` (`src/api/capabilities.ts`) and `tests/e2e/route-table.ts`.
- Keep existing `POST /api/files/upload` 100% backward-compatible while automatically applying `compressForStorage` (selective Zstd L3 + real SHA-256)!

---

## 3. EVAL / TDD — Completion Oracle

### Public Deterministic Evals (TDD)
1. **Unit (`tests/unit/storage-compression.test.ts`):**
   - `isCompressibleMime` matrix (JSON/CSV/Markdown/SVG = true; PNG/JPEG/PDF/MP4/ZIP/Parquet = false).
   - Round-trip lossless fidelity: `decompressFromStorage(compressForStorage(buf)) === buf` with exact SHA-256 match.
   - Shrink-only invariant: incompressible random bytes (`crypto.randomBytes(4096)`) labeled `text/plain` MUST store with `compressionAlgorithm: 'none'` and `storedSizeBytes === originalSizeBytes`.
   - Real compression ratio check: 50 KB repetitive JSON achieves > 70% size reduction under Zstd L3.
2. **Metamorphic / Property Evals (`tests/unit/storage-compression.test.ts`):**
   - **M6-MR-1 (Byte-Exact Round-Trip):** For any arbitrary buffer and MIME type, upload -> store -> download returns bit-for-bit identical bytes and identical SHA-256.
   - **M6-MR-2 (Size Monotonicity):** For every stored file, `storedSizeBytes <= originalSizeBytes` (compression never inflates storage!).
   - **M6-MR-3 (Pending Isolation):** A pending presigned upload (`upload_status = 'pending'`) is never returned as downloadable bytes before `/complete` verifies the object.
3. **E2E (`tests/e2e/file-data-plane-compression.spec.ts`):**
   - Upload compressible JSON via `POST /api/files/upload`: verify DB stores `compression_algorithm = 'zstd'`, `stored_size_bytes < original_size_bytes`, real 64-hex `original_sha256`, and download returns exact original JSON bytes.
   - Upload real PNG via `POST /api/files/upload`: verify `compression_algorithm = 'none'`, `stored_size_bytes === original_size_bytes`, real 64-hex `original_sha256`, and download returns exact PNG bytes.
   - Verify auth/scope/workspace isolation on `POST /api/files/uploads/init` and `POST /api/files/uploads/:id/complete` (matching `route-isolation.spec.ts`).
4. **Quint Model (`verification/quint/FileDataPlaneCompression.qnt` wired into `verification/quint/check.sh`):**
   - Safe invariants (`exit 0`): `StoredNeverLargerThanOriginal`, `PendingUploadNeverServed`, `RoundTripHashIntegrity`, `CrossWorkspaceUploadIsolation`.
   - Negative control (`exit 1`): `ServePendingUploadBug` violates `PendingUploadNeverServed`.

### Hidden Holdout
- Maintained strictly outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M6).

---

## 4. Hydrogen Work Order (Slice M6)

```text
Owning packet: docs/productization/slices/m6-file-data-plane-r2.md
Repository path; base branch: ~/development/octo-db; main (after docs PR merges)
One concrete user job: Upgrade Octo's R2 file data plane with native Node 22 Zstd L3 selective compression, real SHA-256 content hashes, direct presigned R2 upload init/complete endpoints, explicit DuckDB Parquet Zstd compression, and Quint verification — leaving Google Drive archival code untouched.
In-scope changes:
  - db/migrations/<ts>_file_data_plane_compression_presign.sql
  - src/storage/compression.ts (new), src/storage/r2-client.ts (headObject if needed), src/storage/file-service.ts, src/server/present.ts, src/server/db.ts, src/routes/files.ts
  - src/analytics/engine.ts (explicit COMPRESSION ZSTD on Parquet COPY)
  - src/api/capabilities.ts, tests/e2e/route-table.ts
  - tests/unit/storage-compression.test.ts, tests/e2e/file-data-plane-compression.spec.ts
  - verification/quint/FileDataPlaneCompression.qnt, verification/quint/check.sh, verification/quint/README.md
Explicit exclusions: Do not delete or break existing Google Drive archival code; do not add external native compression npm packages (use Node 22 built-in node:zlib Zstd).
Required checks: npm run typecheck, npm run lint:imports, npm run verify:quint, npm test, CI gates.
Delivery: Open PR targeting main and arm `gh pr merge <n> --auto --squash`.
```
