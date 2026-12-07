-- Octo Schema: R2 Infrequent Access (STANDARD_IA) storage tiering & access tracking (Slice M8)
--
-- Strictly additive & 100% idempotent on `octo.files`:
--   - `storage_tier`: 'standard' | 'infrequent_access' (defaults to 'standard')
--   - `tiered_at`: timestamp of last storage-class transition
--   - `last_accessed_at`: timestamp of last transparent byte read via /api/files/content
--   - `idx_files_tiering_candidates`: partial index for workspace-scoped auto-tiering sweeps
--
-- Existing RLS policies and `tenant_scope_fence` on `octo.files` remain intact.

ALTER TABLE octo.files
    ADD COLUMN IF NOT EXISTS storage_tier TEXT NOT NULL DEFAULT 'standard'
        CHECK (storage_tier IN ('standard', 'infrequent_access')),
    ADD COLUMN IF NOT EXISTS tiered_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_files_tiering_candidates
    ON octo.files (workspace_id, storage_tier, last_accessed_at, created_at)
    WHERE status = 'active' AND upload_status = 'ready';
