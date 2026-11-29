-- Octo Schema: a pinned brief per workspace (issue #107)
--
-- An agent that joins a workspace over MCP is told to read this brief before it
-- acts or advises: who the room is for, what is true now, what was corrected.
-- It is plain text, capped at 4,000 characters so it fits in one tool call.
--
-- `description` stays the one-line summary set at create time; the brief is the
-- longer orientation that changes as the owner corrects agents.
--
-- The row records who changed the brief last: the principal, and the name of the
-- key it used (null when the change came from the app). Every key belongs to a
-- principal, so the key name is what tells the owner's own edit from an agent's.

ALTER TABLE octo.workspaces
    ADD COLUMN IF NOT EXISTS brief TEXT CHECK (char_length(brief) <= 4000),
    ADD COLUMN IF NOT EXISTS brief_updated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS brief_updated_by UUID REFERENCES octo.principals(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS brief_updated_by_key TEXT;
