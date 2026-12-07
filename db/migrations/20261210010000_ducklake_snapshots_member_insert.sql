-- Octo Schema: Align analytics_snapshots INSERT policy with workspace members (Slice M9 follow-up)
--
-- POST /api/workspaces/:id/datasets and 20261105000000_analytics_member_policies.sql
-- permit any workspace member with write scope to register/append datasets into
-- octo.datasets and octo.dataset_versions. Align octo.analytics_snapshots INSERT
-- with the same workspace-member rule so a member registering a dataset does not
-- hit a 42501 RLS error mid-transaction, while keeping compaction gated to
-- operator+ at the HTTP route and preserving AS RESTRICTIVE tenant_scope_fence.

DROP POLICY IF EXISTS analytics_snapshots_insert_operator ON octo.analytics_snapshots;
DROP POLICY IF EXISTS analytics_snapshots_insert_member ON octo.analytics_snapshots;
CREATE POLICY analytics_snapshots_insert_member ON octo.analytics_snapshots
    FOR INSERT TO authenticated
    WITH CHECK (octo.is_workspace_member(workspace_id) = true);
