-- Octo Schema: Slice M2 - ArcadeDB per-workspace graph namespaces
--
-- Replaces FalkorDB with ArcadeDB (Apache 2.0). Each (workspace_id, namespace) pair
-- maps to a dedicated ArcadeDB database `octo_ws_<workspace_uuid_hex>__<namespace>`
-- with dedicated least-privilege `_ro` (read-only) and `_rw` (read-write) engine
-- users whose passwords are stored encrypted at rest (AES-256-GCM).
--
-- The reserved namespace `ledger` holds the rebuildable epistemic ledger projection
-- so `POST /api/graph/project` never touches app-owned namespaces (`default`, `code`,
-- `editorial`, etc.).

CREATE TABLE IF NOT EXISTS octo.workspace_graph_namespaces (
    workspace_id UUID NOT NULL REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL CHECK (namespace ~ '^[a-z][a-z0-9_]{0,31}$'),
    db_name TEXT NOT NULL UNIQUE,
    ro_user TEXT NOT NULL,
    ro_password_enc TEXT NOT NULL,
    rw_user TEXT NOT NULL,
    rw_password_enc TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, namespace)
);

CREATE INDEX IF NOT EXISTS workspace_graph_namespaces_workspace_idx
    ON octo.workspace_graph_namespaces (workspace_id);

ALTER TABLE octo.workspace_graph_namespaces ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_graph_namespaces_select_member ON octo.workspace_graph_namespaces;
CREATE POLICY workspace_graph_namespaces_select_member ON octo.workspace_graph_namespaces
    FOR SELECT USING (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS workspace_graph_namespaces_insert_operator ON octo.workspace_graph_namespaces;
CREATE POLICY workspace_graph_namespaces_insert_operator ON octo.workspace_graph_namespaces
    FOR INSERT WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS workspace_graph_namespaces_update_operator ON octo.workspace_graph_namespaces;
CREATE POLICY workspace_graph_namespaces_update_operator ON octo.workspace_graph_namespaces
    FOR UPDATE
    USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'))
    WITH CHECK (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS workspace_graph_namespaces_delete_operator ON octo.workspace_graph_namespaces;
CREATE POLICY workspace_graph_namespaces_delete_operator ON octo.workspace_graph_namespaces
    FOR DELETE USING (octo.get_workspace_role(workspace_id) IN ('owner', 'admin', 'operator'));

DROP POLICY IF EXISTS tenant_scope_fence ON octo.workspace_graph_namespaces;
CREATE POLICY tenant_scope_fence ON octo.workspace_graph_namespaces
    AS RESTRICTIVE
    FOR ALL
    USING (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id())
    WITH CHECK (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.workspace_graph_namespaces TO authenticated;
