-- Octo Schema: DuckLake ACID Snapshots, Time-Travel & Small-File Compaction (Slice M9)
--
-- Adds an immutable, monotonically sequenced snapshot log (`octo.analytics_snapshots`)
-- per dataset. Each register, append, or compact operation commits a new snapshot row
-- under `SELECT ... FOR UPDATE` on the owning `octo.datasets` row, recording the exact
-- ordered list of active Parquet object keys (`part_keys`) so historical time-travel
-- queries remain reproducible even after later appends or compactions.
--
-- Protected by workspace membership/role RLS policies and the restrictive
-- `tenant_scope_fence` so workspace-scoped keys cannot cross tenant boundaries.

CREATE TABLE IF NOT EXISTS octo.analytics_snapshots (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    dataset_id UUID NOT NULL REFERENCES octo.datasets(id) ON DELETE CASCADE,
    dataset_version_id UUID NOT NULL REFERENCES octo.dataset_versions(id) ON DELETE CASCADE,
    snapshot_seq INT NOT NULL,
    parent_snapshot_id UUID REFERENCES octo.analytics_snapshots(id) ON DELETE SET NULL,
    operation TEXT NOT NULL CHECK (operation IN ('register', 'append', 'compact')),
    part_keys JSONB NOT NULL,
    row_count BIGINT NOT NULL DEFAULT 0,
    file_count INT NOT NULL DEFAULT 0,
    total_bytes BIGINT NOT NULL DEFAULT 0,
    created_by UUID REFERENCES octo.principals(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (dataset_id, snapshot_seq)
);

CREATE INDEX IF NOT EXISTS idx_analytics_snapshots_workspace_dataset_seq
    ON octo.analytics_snapshots (workspace_id, dataset_id, snapshot_seq DESC);

CREATE INDEX IF NOT EXISTS idx_analytics_snapshots_dataset_version
    ON octo.analytics_snapshots (dataset_version_id);

ALTER TABLE octo.analytics_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS analytics_snapshots_select_member ON octo.analytics_snapshots;
CREATE POLICY analytics_snapshots_select_member ON octo.analytics_snapshots
    FOR SELECT USING (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS analytics_snapshots_insert_operator ON octo.analytics_snapshots;
CREATE POLICY analytics_snapshots_insert_operator ON octo.analytics_snapshots
    FOR INSERT WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS analytics_snapshots_update_operator ON octo.analytics_snapshots;
CREATE POLICY analytics_snapshots_update_operator ON octo.analytics_snapshots
    FOR UPDATE
    USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'))
    WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS analytics_snapshots_delete_admin ON octo.analytics_snapshots;
CREATE POLICY analytics_snapshots_delete_admin ON octo.analytics_snapshots
    FOR DELETE USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin'));

DROP POLICY IF EXISTS tenant_scope_fence ON octo.analytics_snapshots;
CREATE POLICY tenant_scope_fence ON octo.analytics_snapshots
    AS RESTRICTIVE
    FOR ALL
    USING (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id())
    WITH CHECK (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.analytics_snapshots TO authenticated;
