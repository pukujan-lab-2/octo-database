-- Octo Schema: scheduled Postgres -> Parquet exports (analytics_exports)
--
-- A workspace with a provisioned Postgres database can schedule periodic
-- read-only exports of any non-system table into a versioned Zstd-compressed
-- Parquet dataset + DuckLake ACID snapshot in R2.
--
-- Modes:
--   - `snapshot`: exports a full bounded snapshot of the table on each run.
--   - `append`: requires `watermark_column`; exports only rows where
--     `watermark_column > last_watermark` and appends a new Parquet part into
--     the dataset (creating a new immutable version + DuckLake `append` snapshot).

CREATE TABLE IF NOT EXISTS octo.analytics_exports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    dataset TEXT NOT NULL,
    source_schema TEXT NOT NULL DEFAULT 'public',
    source_table TEXT NOT NULL,
    watermark_column TEXT,
    last_watermark TEXT,
    mode TEXT NOT NULL DEFAULT 'snapshot' CHECK (mode IN ('snapshot', 'append')),
    every_minutes INTEGER NOT NULL CHECK (every_minutes BETWEEN 5 AND 10080),
    enabled BOOLEAN NOT NULL DEFAULT true,
    next_run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_run_at TIMESTAMPTZ,
    last_dataset_version_id UUID,
    last_row_count INTEGER,
    last_error TEXT,
    created_by UUID REFERENCES octo.principals(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS analytics_exports_due
    ON octo.analytics_exports (next_run_at) WHERE enabled;

CREATE INDEX IF NOT EXISTS analytics_exports_workspace
    ON octo.analytics_exports (workspace_id, created_at);

ALTER TABLE octo.analytics_exports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_scope_fence ON octo.analytics_exports;
CREATE POLICY tenant_scope_fence ON octo.analytics_exports
    AS RESTRICTIVE
    FOR ALL
    USING (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id())
    WITH CHECK (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id());

DROP POLICY IF EXISTS analytics_exports_select_member ON octo.analytics_exports;
CREATE POLICY analytics_exports_select_member ON octo.analytics_exports
    FOR SELECT USING (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS analytics_exports_insert_member ON octo.analytics_exports;
CREATE POLICY analytics_exports_insert_member ON octo.analytics_exports
    FOR INSERT WITH CHECK (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS analytics_exports_update_member ON octo.analytics_exports;
CREATE POLICY analytics_exports_update_member ON octo.analytics_exports
    FOR UPDATE USING (octo.is_workspace_member(workspace_id) = true)
    WITH CHECK (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS analytics_exports_delete_member ON octo.analytics_exports;
CREATE POLICY analytics_exports_delete_member ON octo.analytics_exports
    FOR DELETE USING (octo.is_workspace_member(workspace_id) = true);

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.analytics_exports TO octo_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON octo.analytics_exports TO octo_app;
