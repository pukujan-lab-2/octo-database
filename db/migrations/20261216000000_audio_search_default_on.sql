-- Enable audio search lane by default for all workspaces.
-- Workspaces that never upload audio files or query `space: "audio"` incur zero
-- GPU/RAM overhead because EmbeddingGemma 2 only wakes on demand.

ALTER TABLE octo.workspaces
    ALTER COLUMN audio_search_enabled SET DEFAULT true;

UPDATE octo.workspaces
   SET audio_search_enabled = true
 WHERE audio_search_enabled = false;
