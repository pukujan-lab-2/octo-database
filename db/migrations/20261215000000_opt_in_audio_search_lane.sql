-- Opt-in per-workspace audio search lane (`EmbeddingGemma 2`, Apache 2.0, 768d).
-- Disabled by default (`audio_search_enabled = false`) so workspaces that only use
-- text and visual document search incur zero audio indexing overhead.

ALTER TABLE octo.workspaces
    ADD COLUMN IF NOT EXISTS audio_search_enabled BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE octo.embedding_configs
    DROP CONSTRAINT IF EXISTS embedding_configs_space_check;
ALTER TABLE octo.embedding_configs
    ADD CONSTRAINT embedding_configs_space_check
    CHECK (embedding_space IN ('text', 'multimodal', 'audio'));

ALTER TABLE octo.embeddings
    DROP CONSTRAINT IF EXISTS embeddings_space_check;
ALTER TABLE octo.embeddings
    ADD CONSTRAINT embeddings_space_check
    CHECK (embedding_space IN ('text', 'multimodal', 'audio'));
