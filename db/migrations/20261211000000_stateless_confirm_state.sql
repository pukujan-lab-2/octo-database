-- Octo Schema: Stateless Postgres-backed confirmation challenges and windows (Slice M10A)
--
-- Moves one-time human confirmation challenges and the 15-minute account confirm
-- window out of process memory into Postgres so multiple octo-api replicas share
-- confirm state seamlessly and survive restarts.
--
-- Only SHA-256 hashes of normalized challenge codes are persisted (never plaintext).
-- Challenges are consumed atomically via conditional UPDATE on `consumed_at IS NULL`.
--
-- Both tables are server-owned credential state read and written exclusively via
-- `octo_service` (BYPASSRLS). RLS is enabled with ZERO policies so `octo_app` /
-- `authenticated` are denied by default, matching `octo.oauth_*` and
-- `octo.workspace_invites`.

CREATE TABLE IF NOT EXISTS octo.confirm_challenges (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    principal_id UUID NOT NULL REFERENCES octo.principals(id) ON DELETE CASCADE,
    workspace_id UUID REFERENCES octo.workspaces(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK (scope IN ('account', 'members')),
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
        (scope = 'account' AND workspace_id IS NULL)
        OR (scope = 'members' AND workspace_id IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS confirm_challenges_active_idx
    ON octo.confirm_challenges (principal_id, scope, expires_at)
    WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS octo.confirm_windows (
    principal_id UUID PRIMARY KEY REFERENCES octo.principals(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE octo.confirm_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE octo.confirm_windows ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON octo.confirm_challenges TO octo_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON octo.confirm_windows TO octo_service;
