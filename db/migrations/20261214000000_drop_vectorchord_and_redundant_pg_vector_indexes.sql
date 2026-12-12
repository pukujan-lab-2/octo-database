-- Phase 3 Qdrant Cutover Cleanup:
--   1. Drops the unused VectorChord (`idx_embeddings_vchordrq`) and pgvector HNSW
--      (`idx_embeddings_hnsw`) search indexes from `octo.embeddings` (~756 MB freed
--      on live production), because Qdrant now serves all vector & multi-vector search.
--   2. Drops the `vchord` extension if installed.
--
-- Keeps `octo.embeddings` (`halfvec(1024)`) intact as a lightweight raw backup for
-- fast (~85s) idempotent Qdrant rebuilds (`npm run qdrant:backfill`) and CI/outage
-- fallback without maintaining heavy PostgreSQL vector indexes on every write.

DROP INDEX IF EXISTS octo.idx_embeddings_vchordrq;
DROP INDEX IF EXISTS octo.idx_embeddings_hnsw;
DROP EXTENSION IF EXISTS vchord CASCADE;
