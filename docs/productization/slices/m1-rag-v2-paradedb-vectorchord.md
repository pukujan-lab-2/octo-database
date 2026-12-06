# Slice M1 — ParadeDB + VectorChord PG16 & RAG v2 Machinery (`halfvec(1024)`)

**Status:** Draft for owner lock  
**Related Issues:** `#36` (VectorChord), `#48` (RAG metadata filters & batch ingest), `#38` (filtered search scaling), `#42` (graph step)  
**Robustness Target:** Level 2 (real Postgres integration, migration idempotency, metamorphic invariants, hidden holdout, production smoke)

---

## 1. PDD — Product Definition

**User / actor:** An adopter application or AI agent (e.g., `command-center`, `voice-agent-research`, coding agents) storing and retrieving multiple corpora inside one Octo workspace.

**Job:** Ingest text or multimodal-annotated documents (individually or in batches of up to 100) into app-defined `collection` namespaces with app-owned `metadata` JSON and idempotent `externalId` keys, and retrieve only genuinely relevant matches using hybrid ParadeDB BM25 + VectorChord 1024d RaBitQ vector search filtered pre-limit by collection, structured metadata operators, modality, and `minSimilarity`/`minScore` thresholds.

**Why now:**
- Today `octo.documents` forces one flat workspace pool (`UNIQUE (workspace_id, title)`), forcing `command-center` to encode namespaces in titles (`[post:...]`, `[source:...]`, `[note:...]`), stuff metadata into plain text, download the full document list to deduplicate, and accept low-relevance noise padding `limit`.
- Today's `halfvec(512)` HNSW index keeps the entire graph in RAM and truncates native 1024d embeddings; `ts_rank` lacks true BM25, code tokenization, phrase, and faceted metadata speed.
- Derived embeddings are 100% rebuildable from `octo.chunks.content`; pruning legacy 512d vectors cleanly lets us upgrade directly to `halfvec(1024)` + VectorChord RaBitQ without carrying dual-width compatibility baggage.

**In scope:**
1. **Upgraded PG16 Image:** `deploy/gravebuster/Dockerfile.db` and `deploy/local/Dockerfile.db` built on `paradedb/paradedb:latest-pg16` + official `postgresql-16-vchord` `.deb` (`amd64`/`arm64`), preloading `shared_preload_libraries=pg_search,vchord`. Mounts existing PG16 `octo-db-data` volume with zero `pg_upgrade`.
2. **Workspace Extension Provisioning:** `src/server/provisioning.ts` best-effort enables `vector`, `vchord CASCADE`, and `pg_search` in every newly provisioned `octo_ws_*` database.
3. **Prune & Upgrade to `halfvec(1024)` + VectorChord + ParadeDB BM25:**
   - Migration prunes old derived 512d rows from `octo.embeddings` (`TRUNCATE octo.embeddings`), alters `octo.embeddings.embedding` to `halfvec(1024)`, updates `DEFAULT_EMBEDDING_DIMENSIONS` to `1024`, and creates `vchordrq (embedding halfvec_cosine_ops)` + ParadeDB `bm25 (id, workspace_id, content)` indexes when preloaded (falling back cleanly to `hnsw (embedding halfvec_cosine_ops)` + normalized `content_tsv` on stock `pgvector:pg16` clusters).
   - Preserves `octo.documents`, `octo.document_versions`, and `octo.chunks` intact so no source documents or PDF page chunks are lost.
4. **RAG v2 Schema & API Machinery:**
   - `collection` (default `'default'`, regex `^[a-z0-9][a-z0-9._-]{0,63}$`), `metadata JSONB` (GIN-indexed), `external_id` (unique per `(workspace_id, collection, external_id)` when non-null); title uniqueness scoped to `(workspace_id, collection, title)`.
   - Chunk provenance: `modality` (`text | image | pdf_page | audio | video`, default `'text'`), `media_file_id` (nullable FK to `octo.files`), `locator JSONB`, and dual `embedding_space` (`text | multimodal`, default `'text'`) on `embedding_configs` and `embeddings`.
   - `POST /api/rag/documents`: single doc OR batch `documents: [...]` (1–100 docs, batched embedding).
   - `GET /api/rag/documents`: optional `?collection=...&titlePrefix=...`, returns `collection`, `metadata`, `externalId`.
   - `DELETE /api/rag/documents`: bulk delete by `?workspaceId=...&collection=...` and/or `&titlePrefix=...` (requires `delete` scope + `admin+` role; refuses unfiltered wipe).
   - `POST /api/rag/query`: `filter.{documentIds, titlePrefix, latestVersionOnly, collection, collections, metadata, modality}`, structured metadata operators (`$in`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$exists`), `minSimilarity`, `minScore`, `minRerankScore`, `space` (`text | multimodal | both`), and `includeMediaUrls: true` (short-lived signed `/api/files/content` URLs via `signMediaUrl`).
5. **Direct In-Place Backfill Script (`scripts/reembed-rag.ts`):** Re-embeds directly from `octo.chunks.content` in batches (preserving PDF per-page chunks & multimodal fields), supporting `--workspace`, `--space`, `--batch`, and `--rechunk`.
6. **MCP Parity:** Extend `query_workspace`, `ingest_document`, and `list_documents` in `src/mcp/` (no new MCP tool sprawl).

**Out of scope:**
- Switching default `octo-embed` away from fast `qwen3-embedding:0.6b` (remains configurable via `OCTO_EMBEDDING_MODEL`).
- Deploying `Qwen3-VL-Embedding-2B` or visual reranker services on `octo-vps` / Mac Pro (handled in Slice M4).
- ArcadeDB graph replacement (Slice M2) or extensible bitemporal ledger (Slice M3).
- Frontend dashboard retrieval UI changes (`#40`).

**Reuse:**
- Existing auth/scope/membership checks, `octo_app` RLS `tenant_scope_fence`, `signMediaUrl` (`src/media/media-token.ts`), `rerankScores` (`src/rag/rerank.ts`), `fuseGraphMatches` (`src/rag/graph.ts`), `octo.document_links` (`#42`), and `octo.chunks.content` for backfill.

**Observable success:**
- Two documents with the exact same `title` ingest cleanly into two different `collection`s in the same workspace and stay completely isolated under `filter.collection`.
- Structured metadata filter combining scalar equality + `$in` + `$gte` + `$ne` + `$exists` returns exact matching chunks pre-limit.
- `minSimilarity` / `minScore` excludes orthogonal/low-relevance chunks and returns `[]` rather than noise when nothing qualifies.
- Re-ingesting with the same `externalId` updates title/metadata without duplicating the document row.
- Batch ingest of 50 documents completes in batched embedding calls and returns per-document counts.
- `npm run reembed` rebuilds 1024d embeddings directly from `octo.chunks.content` (including PDF page chunks) and restores hybrid search.

---

## 2. SDD — System and Interface Design

### Authority / Canonical State
- **Canonical:** `octo.documents`, `octo.document_versions` (`extracted_text`), `octo.chunks` (`content`, `page`, `modality`, `media_file_id`, `locator`), and `octo.files` (bytes in R2).
- **Derived (prunable & rebuildable):** `octo.embeddings` (`halfvec(1024)` + `vchordrq`/HNSW index) and lexical index (`idx_chunks_bm25` / `content_tsv`).

### Capabilities & Route Table
- Reuse existing `read`, `write`, `delete` scopes; no new scopes.
- Add `DELETE /api/rag/documents` (`tenancy: 'workspace'`, `scope: 'delete'`, `ws: 'query'`, `query: { collection: 'probe' }`) to `tests/e2e/route-table.ts` (required by `route-table-drift.test.ts` and `route-isolation.spec.ts`).

### API Contract Summary
- **`POST /api/rag/documents`** (`write`, `operator+`):
  - Single: `{ workspaceId, title, text, mimeType?, fileId?, collection?, metadata?, externalId?, modality?, mediaFileId?, locator? }`
  - Batch: `{ workspaceId, collection?, documents: Array<{ title, text, mimeType?, collection?, metadata?, externalId?, modality?, mediaFileId?, locator? }> }` (1..100)
- **`GET /api/rag/documents`** (`read`, `member+`): `?workspaceId=<uuid>[&collection=<slug>][&titlePrefix=<str>]` → returns array with `{ documentId, title, collection, metadata, externalId, createdAt, versionCount, chunkCount }`.
- **`DELETE /api/rag/documents`** (`delete`, `admin+`): `?workspaceId=<uuid>&collection=<slug>[&titlePrefix=<str>]` (at least one filter required) → `{ deletedCount, documentIds, collection }`.
- **`POST /api/rag/query`** (`read`, `member+`):
  - Body: `{ workspaceId, query?, limit?, filter?: { documentIds?, titlePrefix?, latestVersionOnly?, collection?, collections?, metadata?, modality? }, minSimilarity?, minScore?, minRerankScore?, space?: 'text'|'multimodal'|'both', imageUrl?, imageBase64?, includeMediaUrls?, rerank?, graph? }`
  - Match fields: `{ chunkId, documentVersionId, documentId, title, collection, metadata, versionNumber, page, modality, mediaFileId, locator, content, chunkIndex, similarity, lexicalScore, score, rerankScore?, mediaUrl?, graph?, model, modelVersion, chunker }`.

### Database Migration Contract
- Migration `db/migrations/20261205000000_rag_v2_collections_metadata_multimodal.sql`:
  - `TRUNCATE TABLE octo.embeddings;`
  - `DROP INDEX IF EXISTS octo.idx_embeddings_hnsw;`
  - `ALTER TABLE octo.embeddings ALTER COLUMN embedding TYPE halfvec(1024);`
  - `UPDATE octo.embedding_configs SET dimensions = 1024 WHERE dimensions <> 1024;`
  - `CREATE INDEX idx_embeddings_hnsw ON octo.embeddings USING hnsw (embedding halfvec_cosine_ops);` (fallback) + conditional `vchordrq (embedding halfvec_cosine_ops)` when `vchord` is preloaded, and conditional ParadeDB `bm25 (id, workspace_id, content)` when `pg_search` is preloaded.
  - `octo.match_chunks_hybrid` and `octo.match_linked_chunks` take `query_embedding halfvec(1024)` + trailing `DEFAULT NULL` v2 filter/threshold/space parameters.
  - Update existing 512d test fixtures (`tests/e2e/rag-hybrid-retrieval.spec.ts`, `tests/e2e/rag-graph-step.spec.ts`, `tests/e2e/rag-graph-metamorphic.spec.ts`, `tests/unit/rag-pipeline.test.ts`, etc.) to 1024d!

### Failure Boundary
- Unauthorized callers fail with `401`/`403` **before** probing embedding/multimodal/rerank provider availability.
- Invalid `collection`, `metadata` (>16 KB or unsupported `$` operator), `modality`, `minSimilarity` outside `[-1, 1]`, or unfiltered `DELETE /api/rag/documents` return `400`.
- Missing `OCTO_MULTIMODAL_EMBEDDING_URL` when `space` is `'multimodal'` or `'both'` returns `503 MULTIMODAL_EMBEDDING_NOT_CONFIGURED`.
- On a stock `pgvector:pg16` cluster without `pg_search`/`vchord`, migrations succeed cleanly and search uses `hnsw` + normalized `content_tsv`.

---

## 3. EVAL / TDD — Completion Oracle

### Public Deterministic Evals (TDD)
1. **Unit (`tests/unit/rag-filters.test.ts`):** Validation of collections, `externalId`, `modality`, `space`, metadata size & operator allowlist, score thresholds, `applyScoreThresholds`, `fuseSpaceMatches`.
2. **Route & Layer Integrity:** `npm run typecheck`, `npm run lint:imports`, `tests/unit/route-table-drift.test.ts`, `tests/unit/mcp-server.test.ts`, `tests/unit/provisioning.test.ts`.
3. **Migration Idempotency & Fence:** `MIGRATE_BASELINE=1 bash deploy/gravebuster/migrate.sh && bash deploy/gravebuster/migrate.sh`, plus `scripts/verify-key-scope-fence.ts`.

### End-to-End User Evals (`tests/e2e/rag-v2-machinery.spec.ts` + existing `rag-*.spec.ts`)
1. Same title across two collections ingests without `23505` conflict and isolates completely on `filter.collection` and `GET /api/rag/documents?collection=...`.
2. Structured metadata filter (`eq` + `$in` + `$gte` + `$ne` + `$exists`) returns exact expected subset pre-limit.
3. `minSimilarity` and `minScore` exclude weak/orthogonal hits and return `[]` when nothing qualifies.
4. `externalId` upsert updates title/metadata without duplicating document rows; identical content hash stays idempotent (`created: false`).
5. Batch ingest (`documents: [...]`) ingests multiple docs across collections in one HTTP call.
6. `DELETE /api/rag/documents?workspaceId=...&collection=...` removes only the targeted collection (requires `delete` scope + `admin+` role; refuses member/operator or missing filter).
7. Multimodal space separation (`space: 'multimodal'`) preserves `modality`, `mediaFileId`, `locator`, and attaches signed `mediaUrl` when `includeMediaUrls: true`.

### Metamorphic / Property Evals
- **M1-MR-1 (Collection Isolation Invariance):** Inserting N arbitrary documents with identical text/vectors into collection `B` must not alter the ordered match IDs or scores of any query scoped to `filter.collection = 'A'`.
- **M1-MR-2 (Threshold Monotonicity):** For any query and workspace, increasing `minSimilarity` (or `minScore`) must produce a subset of the matches returned at a lower threshold (`matches(t2) ⊆ matches(t1)` for `t2 > t1`).
- **M1-MR-3 (Metadata Filter Soundness):** Every match returned under `filter.metadata = F` must independently satisfy `F` in client-side evaluation, and tightening `F` (adding a conjunction key) must produce a subset of the unfiltered result set (ignoring top-K refill of previously truncated valid docs).
- **M1-MR-4 (Batch vs. Single Equivalence):** Ingesting documents `[d1, d2, d3]` via batch `POST /api/rag/documents` produces the exact same `documents`, `chunks`, and query results as ingesting `d1`, `d2`, `d3` individually.
- **M1-MR-5 (Re-Embed Preservation):** Running `scripts/reembed-rag.ts` in-place preserves every `document_id`, `collection`, `metadata`, `modality`, `page`, `media_file_id`, and `locator` while replacing vectors in `octo.embeddings`.
- **M1-MR-6 (Existing Hybrid Invariants Preserved):** All 5 existing invariants in `tests/e2e/rag-hybrid-retrieval.spec.ts` (exact identifier recovery, empty-lexical degradation, cross-workspace fence, limit bound, URL-path identifier recovery) remain green at 1024d.

### Hidden Holdout
- Maintained outside `octo-database` in the owner's isolated holdout suite (`octo-machinery-hidden-holdouts.md`, Section M1). Run by owner/verifier after PR opens.

### Production Smoke
- Build `deploy/gravebuster/Dockerfile.db` cleanly, verify `SELECT extname FROM pg_extension WHERE extname IN ('vector', 'vchord', 'pg_search')` returns all 3, run `npm run reembed`, and verify one live filtered `POST /api/rag/query` with `collection`, `metadata`, and `minSimilarity` returns 200 with expected provenance.

---

## 4. Hydrogen Work Order (Slice M1)

```text
Owning packet: docs/productization/slices/m1-rag-v2-paradedb-vectorchord.md (update/supersede PR #116)
Repository path; base branch: ~/development/octo-db; main (or feat/paradedb-vectorchord-rag-v2)
One concrete user job: Upgrade PG16 to ParadeDB + VectorChord and ship RAG v2 at halfvec(1024) (pruning legacy 512d vectors) with collections, structured metadata filters, similarity/score thresholds, batch ingest, bulk delete, dual text/multimodal spaces, and direct in-place reembed.
In-scope changes:
  - deploy/gravebuster/Dockerfile.db, deploy/local/Dockerfile.db, deploy/gravebuster/docker-compose.yml
  - db/migrations/20261205000000_rag_v2_collections_metadata_multimodal.sql (truncate old 512d embeddings, halfvec(1024), conditional vchordrq + bm25)
  - src/rag/embeddings.ts (DEFAULT_EMBEDDING_DIMENSIONS = 1024 + multimodal client), src/rag/filters.ts, src/rag/ingest.ts
  - src/server/db.ts, src/server/provisioning.ts, src/server/queue.ts, src/routes/rag.ts
  - src/mcp/client.ts, src/mcp/server.ts, scripts/reembed-rag.ts
  - tests/e2e/route-table.ts, tests/unit/rag-filters.test.ts, tests/e2e/rag-v2-machinery.spec.ts, update 512d fixtures to 1024d
Explicit exclusions: Do not touch FalkorDB/ArcadeDB (M2), Epistemic Ledger (M3), or frontend UI. Do not keep 512d dual-width fallback code.
Required checks: npm run typecheck, npm run lint:imports, npm test, CI gates (including migrate.sh idempotency, verify-key-scope-fence, and all Playwright rag-*.spec.ts).
Delivery: Open/update PR targeting main and arm `gh pr merge <n> --auto --squash`.
```
