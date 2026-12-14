-- Cached self-updating Graph & Galaxy summaries per workspace namespace.
-- Keyed by (workspace_id, namespace) with a deterministic topology fingerprint so
-- opening the Graph tab is instant when nothing changed and refreshes automatically
-- whenever vertices or edges change.

CREATE TABLE IF NOT EXISTS octo.graph_summaries (
    workspace_id UUID NOT NULL REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    namespace TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    overview TEXT NOT NULL,
    galaxies JSONB NOT NULL DEFAULT '[]'::jsonb,
    model TEXT NOT NULL DEFAULT 'heuristic',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, namespace)
);

CREATE INDEX IF NOT EXISTS graph_summaries_workspace_idx
    ON octo.graph_summaries (workspace_id);

ALTER TABLE octo.graph_summaries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS graph_summaries_select_member ON octo.graph_summaries;
CREATE POLICY graph_summaries_select_member ON octo.graph_summaries
    FOR SELECT USING (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS graph_summaries_write_member ON octo.graph_summaries;
CREATE POLICY graph_summaries_write_member ON octo.graph_summaries
    FOR ALL
    USING (octo.is_workspace_member(workspace_id) = true)
    WITH CHECK (octo.is_workspace_member(workspace_id) = true);

DROP POLICY IF EXISTS tenant_scope_fence ON octo.graph_summaries;
CREATE POLICY tenant_scope_fence ON octo.graph_summaries
    AS RESTRICTIVE
    FOR ALL
    USING (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id())
    WITH CHECK (octo.current_workspace_id() IS NULL OR workspace_id = octo.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.graph_summaries TO authenticated;
