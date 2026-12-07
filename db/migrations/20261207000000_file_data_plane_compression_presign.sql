-- Octo Schema: File data plane compression, real SHA-256, and direct presigned uploads (Slice M6)
--
-- Strictly additive & idempotent on `octo.files`:
--   - `original_size_bytes`: logical uncompressed byte length (backfilled from `size_bytes`)
--   - `stored_size_bytes`: physical byte length stored in object storage (backfilled from `size_bytes`)
--   - `compression_algorithm`: 'none' | 'zstd' (defaults to 'none' for legacy rows)
--   - `original_sha256`: 64-char hex SHA-256 of original uncompressed bytes
--   - `stored_sha256`: 64-char hex SHA-256 of stored bytes in object storage
--   - `upload_status`: 'pending' | 'ready' | 'failed' (defaults to 'ready' for legacy rows)
--   - `idx_files_workspace_original_sha256`: partial index for workspace-scoped lookups
--
-- Existing RLS policies and `tenant_scope_fence` on `octo.files` remain intact.

ALTER TABLE octo.files
    ADD COLUMN IF NOT EXISTS original_size_bytes BIGINT,
    ADD COLUMN IF NOT EXISTS stored_size_bytes BIGINT,
    ADD COLUMN IF NOT EXISTS compression_algorithm TEXT NOT NULL DEFAULT 'none'
        CHECK (compression_algorithm IN ('none', 'zstd')),
    ADD COLUMN IF NOT EXISTS original_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS stored_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'ready'
        CHECK (upload_status IN ('pending', 'ready', 'failed'));

UPDATE octo.files
SET
    original_size_bytes = COALESCE(original_size_bytes, size_bytes),
    stored_size_bytes = COALESCE(stored_size_bytes, size_bytes)
WHERE original_size_bytes IS NULL OR stored_size_bytes IS NULL;

CREATE INDEX IF NOT EXISTS idx_files_workspace_original_sha256
    ON octo.files (workspace_id, original_sha256)
    WHERE original_sha256 IS NOT NULL;
