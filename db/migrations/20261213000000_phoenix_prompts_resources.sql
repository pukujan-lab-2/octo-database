-- Octo Schema: extend octo.phoenix_resources for workspace-isolated Phoenix Prompts
--
-- Phoenix stores prompts and prompt versions in one global bucket across the instance.
-- Octo fences prompts per workspace using a deterministic workspace prefix
-- (`ws_<workspace_uuid_hex>__<prompt_name>`) AND records ownership of every prompt and
-- prompt_version global ID in octo.phoenix_resources (under RLS + tenant_scope_fence).

ALTER TABLE octo.phoenix_resources
    DROP CONSTRAINT IF EXISTS phoenix_resources_kind_check;

ALTER TABLE octo.phoenix_resources
    ADD CONSTRAINT phoenix_resources_kind_check
    CHECK (kind IN ('dataset', 'version', 'example', 'experiment', 'run', 'prompt', 'prompt_version'));

DROP POLICY IF EXISTS phoenix_resources_delete_member ON octo.phoenix_resources;
CREATE POLICY phoenix_resources_delete_member ON octo.phoenix_resources
    FOR DELETE USING (octo.is_workspace_member(workspace_id) = true);
