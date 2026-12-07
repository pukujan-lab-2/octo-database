# Slice M7 — Unified `file_variants` + Opt-In Media Transcoding & Optimization

**Status:** Owner-approved for execution (OFF by default everywhere; originals always preserved; Google Drive archival untouched)  
**Robustness Target:** Level 2 (TDD + metamorphic invariants + RLS key-scope fence + live E2E)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications and AI agents that need browser-streamable or web-optimized derivatives of uploaded videos, audio recordings, raster images, and PDFs without mutating original files or overloading the host CPU.

**Job:**
1. Store derived media variants in a unified, RLS-fenced `octo.file_variants` catalog keyed by `(file_id, variant_key)` with strict profile allowlisting (`web_1080p`, `web_720p`, `web_opus`, `web_webp`, `pdf_optimized`).
2. Keep media transcoding **OFF by default** (`OCTO_VIDEO_TRANSCODE_ENABLED=false`) — never auto-transcode on upload, and always preserve originals (`replaceOriginal: false`).
3. Execute opt-in transcode/optimization jobs asynchronously via `POST /api/files/:id/transcode` with hard CPU caps (threads clamped to `1..4`, default `2`; in-process concurrency `1`; bounded timeout; zero shell interpolation; optional remote offload via `OCTO_VIDEO_TRANSCODE_URL`) and a strict **shrink-only invariant** (`status = 'skipped'` when encoded output is not smaller than the original).
4. List variants via `GET /api/files/:id/variants` and serve ready variants via `GET /api/files/content?fileId=...&workspaceId=...&variant=<key>` under the same auth, live API key revocation, and workspace membership checks as original bytes.

**Out of scope:**
- Auto-transcoding on upload.
- Replacing or deleting original files (`replaceOriginal` is always `false`).
- Deleting or modifying existing Google Drive archival code.

---

## 2. SDD — System and Interface Design

### Schema Migration (`db/migrations/20261208000000_file_variants_media_transcode.sql`)
- Strictly additive & 100% idempotent (`CREATE TABLE IF NOT EXISTS octo.file_variants`).
- Columns: `id`, `file_id` (`REFERENCES octo.files(id) ON DELETE CASCADE`), `workspace_id` (`REFERENCES octo.workspaces(id) ON DELETE CASCADE`), `variant_key` (`CHECK (variant_key IN ('web_1080p', 'web_720p', 'web_opus', 'web_webp', 'pdf_optimized'))`), `mime_type`, `storage_key`, `size_bytes`, `sha256`, `width`, `height`, `duration_ms`, `status` (`CHECK (status IN ('pending', 'ready', 'failed', 'skipped'))`), `error`, `created_at`, `updated_at`, `UNIQUE (file_id, variant_key)`.
- Row-Level Security enabled with:
  - `SELECT` for workspace members (`octo.is_workspace_member(workspace_id)`),
  - `INSERT` and `UPDATE` for `owner | admin | operator`,
  - `DELETE` for `owner | admin`,
  - `AS RESTRICTIVE` `tenant_scope_fence` enforcing `octo.current_workspace_id()`.
- `GRANT SELECT, INSERT, UPDATE, DELETE ON octo.file_variants TO authenticated`.
- Verified in `scripts/verify-key-scope-fence.ts`.

### Pure Media Transcode Policy & Runner (`src/media/video-transcode.ts`)
- Strict profile allowlist:
  - `web_1080p`, `web_720p` (`video/*` → `video/mp4`, H.264 `libx264` CRF 23, `medium`, `yuv420p`, non-upscaling scale filter, AAC 128k, `-movflags +faststart`).
  - `web_opus` (`audio/*` → `audio/ogg`, `-vn -c:a libopus -b:a 48k`).
  - `web_webp` (raster `image/*` excluding SVG → `image/webp` via `sharp`, stripping EXIF/GPS metadata).
  - `pdf_optimized` (`application/pdf` → `application/pdf` via lossless `qpdf --linearize --object-streams=generate --recompress-flate`).
- **Zero shell interpolation:** Always invokes `execFile('ffmpeg', args, { signal })` / `execFile('qpdf', args, { signal })`.
- **Hard CPU & resource caps:**
  - `clampTranscodeThreads(raw)` clamps `OCTO_VIDEO_TRANSCODE_THREADS` to `1..4` (default `2`).
  - Bounded timeout (`OCTO_VIDEO_TRANSCODE_TIMEOUT_MS`, default `600_000` ms) with guaranteed `finally` temp-dir cleanup.
  - Optional remote hardware offload hook (`OCTO_VIDEO_TRANSCODE_URL`) tried first when configured, with local capped fallback when `OCTO_VIDEO_TRANSCODE_ENABLED=true`.
  - In-process concurrency cap (`maxConcurrency = 1`) serializing local transcodes.
  - **Shrink-only invariant:** If output `sizeBytes >= originalSizeBytes`, variant is marked `status = 'skipped'` and no inflated blob is stored.

### HTTP Surface (`src/routes/files.ts`, `src/api/capabilities.ts`, `tests/e2e/route-table.ts`)
- `POST /api/files/:id/transcode` (`write`, `operator+`):
  - Enforces auth, `write` scope, workspace key binding, membership, and `operator+` role before body validation or feature flag checks.
  - Rejects unknown/injected `profile` with `400 INVALID_VARIANT`.
  - Verifies file belongs to `workspaceId` (`404 FILE_NOT_FOUND`), is `uploadStatus === 'ready'` (`409 UPLOAD_PENDING`), and matches `isMimeCompatibleWithProfile` (`400 UNSUPPORTED_MEDIA_TYPE`).
  - When `OCTO_VIDEO_TRANSCODE_ENABLED !== 'true'` and `!OCTO_VIDEO_TRANSCODE_URL`, returns `503 VIDEO_TRANSCODE_DISABLED`.
  - Upserts pending `octo.file_variants` row, enqueues `media_transcode` job, and returns `202 { fileId, variantKey, status: 'pending', jobId }`.
- `GET /api/files/:id/variants` (`read`, `member+`):
  - Enforces auth, `read` scope, workspace binding, membership, and file ownership (`404 FILE_NOT_FOUND` on cross-workspace).
  - Returns `200 { fileId, workspaceId, variants }`.
- `GET /api/files/content?fileId=...&workspaceId=...&variant=<key>`:
  - Preserves all existing `authorizeMediaRequest` auth, live `keyId` revocation, and membership checks.
  - Validates `variant` against strict allowlist (`400 INVALID_VARIANT`) before DB/storage lookup.
  - Loads ready variant (`404 VARIANT_NOT_FOUND` if missing or not `ready`) and streams bytes with `Content-Type`, `Content-Length`, `ETag: "<sha256>"`, and `Cache-Control: private, no-store`.

---

## 3. EVAL / TDD — Completion Oracle

1. **Unit (`tests/unit/video-transcode.test.ts`):**
   - Profile allowlist & shell-injection rejection.
   - MIME compatibility matrix across all 5 profiles.
   - `clampTranscodeThreads` (`64 -> 4`, `0 -> 1`, `-1 -> 1`, `NaN -> 2`, unset `-> 2`).
   - FFmpeg video/audio and QPDF arg builders (`-movflags +faststart`, `-threads`, `libopus`, `--linearize`).
   - Shrink-only guard (`output >= original` -> skip).
   - `sharp` WebP conversion + EXIF/GPS metadata stripping round-trip.
   - In-process `concurrency = 1` serialization test.
2. **E2E (`tests/e2e/file-video-transcode.spec.ts` + `tests/e2e/route-isolation.spec.ts`):**
   - OFF-by-default check: `POST /api/files/upload` of `video/mp4` enqueues 0 transcode jobs; `POST /api/files/:id/transcode` returns `503 VIDEO_TRANSCODE_DISABLED`.
   - Invalid `profile` on `/transcode` and invalid `variant` on `/content` return `400 INVALID_VARIANT`.
   - Incompatible MIME type returns `400 UNSUPPORTED_MEDIA_TYPE`.
   - Cross-workspace isolation on `GET /api/files/:id/variants` and `POST /api/files/:id/transcode`.
   - `route-isolation.spec.ts` and `tests/unit/route-table-drift.test.ts` stay 100% green.
3. **Database fence (`scripts/verify-key-scope-fence.ts`):**
   - `octo.file_variants` passes RLS positive/negative and unfiltered tenant fence checks.
