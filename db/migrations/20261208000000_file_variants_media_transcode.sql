-- Octo Schema: Unified file_variants + Opt-In Media Transcoding & Optimization (Slice M7)
--
-- Stores derived media variants (`web_1080p`, `web_720p`, `web_opus`, `web_webp`,
-- `pdf_optimized`) keyed by `(file_id, variant_key)` while preserving originals.
-- Protected by workspace membership/role RLS policies and the restrictive
-- `tenant_scope_fence` so workspace-scoped keys cannot cross tenant boundaries.

CREATE TABLE IF NOT EXISTS octo.file_variants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_id UUID NOT NULL REFERENCES octo.files(id) ON DELETE CASCADE,
    workspace_id UUID NOT NULL REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    variant_key TEXT NOT NULL CHECK (variant_key IN ('web_1080p', 'web_720p', 'web_opus', 'web_webp', 'pdf_optimized')),
    mime_type TEXT NOT NULL,
    storage_key TEXT NOT NULL,
    size_bytes BIGINT NOT NULL DEFAULT 0,
    sha256 TEXT,
    width INT,
    height INT,
    duration_ms INT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'skipped')),
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (file_id, variant_key)
);

CREATE INDEX IF NOT EXISTS idx_file_variants_workspace_file
    ON octo.file_variants (workspace_id, file_id);

ALTER TABLE octo.file_variants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS file_variants_select_member ON octo.file_variants;
CREATE POLICY file_variants_select_member ON octo.file_variants
    FOR SELECT USING (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS file_variants_insert_operator ON octo.file_variants;
CREATE POLICY file_variants_insert_operator ON octo.file_variants
    FOR INSERT WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS file_variants_update_operator ON octo.file_variants;
CREATE POLICY file_variants_update_operator ON octo.file_variants
    FOR UPDATE
    USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'))
    WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS file_variants_delete_admin ON octo.file_variants;
CREATE POLICY file_variants_delete_admin ON octo.file_variants
    FOR DELETE USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin'));

DROP POLICY IF EXISTS tenant_scope_fence ON octo.file_variants;
CREATE POLICY tenant_scope_fence ON octo.file_variants
    AS RESTRICTIVE
    FOR ALL
    USING (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id())
    WITH CHECK (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.file_variants TO authenticated;
