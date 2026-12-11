# Slice M11 — Qdrant Dedicated AI Search Backend (3-Engine Architecture)

**Status:** Shipped & live on `production` (`#156`, `#157`, `#158`, `#159`, `#160`, `#161`, 2026-12-10); formal verification packet, Quint state-machine model, metamorphic suite, and hidden holdouts locked in this slice.  
**Related Slices:** M1 (RAG v2 `halfvec(1024)`), M2 (ArcadeDB Graph), M4 (Multimodal Cutover), M5 (Quint Multi-Component Verification)  
**Robustness Target:** Level 2 (live Qdrant on `octo-vps`, Quint multi-component proofs with safe + negative controls in CI `gates`, randomized metamorphic invariants, hidden holdouts, live speed & isolation verification)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications (such as Global Risk Classifier and Command Center) and AI agents that need sub-second hybrid search across 100k+ chunks today and a clean, non-disruptive path to state-of-the-art **multi-vector late-interaction models** (1,000+ mini-vectors per page/clip via ColModernVBERT, ColQwen3.5, and ColQwen-Omni across video, audio, images, and text) tomorrow—without sacrificing PostgreSQL's canonical guarantees or workspace isolation.

**Job:** Offload vector and future multi-vector retrieval to a dedicated, disk-backed, quantized AI search engine (**Qdrant**, Apache 2.0) while keeping **PostgreSQL** as the single source of truth for documents, chunk text, live access control (RLS), lexical BM25 scoring, and durable retry jobs, and keeping **ArcadeDB** as the dedicated per-workspace multi-hop graph engine.

**Why now:**
- Keeping vector search solely inside PostgreSQL extensions ties Octo's AI search ceiling to slower database-extension release cycles and makes 1,000+ patch/frame multi-vector models (ColPali / ColQwen-Omni) awkward to scale on a single 31 GiB host.
- Splitting Octo cleanly into **three specialized engines**—PostgreSQL (canonical truth), Qdrant (dedicated AI search), and ArcadeDB (multi-hop graph)—delivers enterprise stability at the core while letting Octo adopt bleeding-edge open-source multimodal models immediately.

**In scope:**
1. **Zero-Dependency Qdrant Client (`src/rag/qdrant-client.ts`):** Pure Node 22 `fetch` client managing one tenant-fenced collection (`octo_chunks_v1`) with three named vector spaces:
   - `text` (1024d Cosine, `on_disk: true`)
   - `multimodal` (1024d Cosine, `on_disk: true`)
   - `multi_vector` (128d Cosine, `on_disk: true`, `multivector_config: { comparator: 'max_sim' }`) — ready for Phase 2 ColModernVBERT / ColQwen-Omni
   - `on_disk_payload: true`, `int8` scalar quantization (`always_ram: true`), and `workspace_id` (`is_tenant: true`) payload index.
2. **Canonical Sync & Live RLS-Hydrated Hybrid Search (`src/server/qdrant-sync.ts`, `src/server/db.ts`):**
   - Mutations (single/batch ingest, worker file ingest, rename, single/bulk delete, workspace delete) perform best-effort inline sync to Qdrant and automatically enqueue durable Postgres retry jobs (`qdrant_sync_version`, `qdrant_sync_rename`, `qdrant_delete_documents`) if Qdrant is transiently unreachable.
   - Retry jobs always read canonical live state from PostgreSQL (never trusting stale title snapshots in job payloads) so out-of-order retries converge cleanly and never resurrect deleted documents or regress newer titles.
   - Search runs Qdrant vector retrieval in parallel with fast indexed Postgres BM25 (`octo.search_chunks_bm25`, ~10ms), then **always** hydrates final chunk rows through live RLS-enforced Postgres (`dbHydrateChunksForSearch`) before RRF fusion (`k = 60`). Any chunk absent from Postgres (deleted, revoked, or filter-mismatched) is dropped before returning.
   - When `OCTO_QDRANT_URL` is unset or Qdrant throws during search, Octo transparently falls back to PostgreSQL hybrid search (`dbMatchChunksHybrid`) without breaking callers.
3. **Internal-Only Container & Idempotent Backfill (`deploy/gravebuster/docker-compose.yml`, `scripts/backfill-qdrant.ts`):**
   - Pinned `qdrant/qdrant:v1.20.3` on `octo-internal` with no published host port, bounded RAM (`OCTO_QDRANT_MEMORY_LIMIT:-2g`), persistent `octo-qdrant-data` volume, no hard `depends_on` from `octo-api`, and `/health` reporting.
   - Idempotent keyset-paginated `npm run qdrant:backfill` script to populate or rebuild Qdrant from canonical PostgreSQL at any time.

**Out of scope (deferred to Phase 2 / Phase 3):**
- Running ColModernVBERT / ColQwen-Omni Python inference runners (Phase 2, once home GPU node is online).
- Dropping ParadeDB/VectorChord extensions from `octo-db` (Phase 3, optional — Postgres fallback stays intact for CI and minimal installs).

**Observable success:**
- `/health` reports `qdrant: { configured: true, healthy: true, collection: 'octo_chunks_v1', pointsCount }`.
- Full backfill loads all canonical embedded chunks (~136,820 points) into Qdrant in under 2 minutes with < 600 MiB RAM.
- End-to-end hybrid search on the largest 126k-chunk workspace completes in < 300ms (down from ~43s before fixing the RLS FTS sequential-scan bug).
- Cross-workspace isolation, ghost-delete immunity, out-of-order retry convergence, and outage fallback hold across unit, metamorphic, Quint formal, and hidden holdout suites.

---

## 2. SDD — System and Interface Design

### Authority & Consistency Contract
| Surface | Authority | Sync / Safety Rule |
| --- | --- | --- |
| Documents, versions, chunks, metadata, RLS, permissions | **PostgreSQL (`octo-db`)** | Canonical source of truth; every write commits to Postgres first. |
| Derived vector index (`text`, `multimodal`, `multi_vector`) | **Qdrant (`octo-qdrant`)** | 100% rebuildable derived index. Never trusted alone for authorization or existence. |
| Property graphs (`default`, `ledger`, app namespaces) | **ArcadeDB (`octo-graph`)** | Unchanged from Slice M2; untouched by Qdrant sync. |

### Sync & Convergence State Machine
1. **Ingest / Re-ingest (`syncVersionBestEffortOrEnqueue`):**
   - Reads live chunks + embeddings for `(workspaceId, versionId)` from Postgres, deletes prior Qdrant points for that `versionId`, demotes older versions' `is_latest` when `first.isLatest && first.versionNumber > 1`, and upserts current points.
   - If the document was deleted before a queued retry executes, Postgres returns 0 rows, Qdrant deletes any stale points for `versionId`, and returns cleanly (zero resurrection).
2. **Rename (`syncDocumentRenameBestEffortOrEnqueue` + `qdrant_sync_rename`):**
   - Inline path updates Qdrant payload with the newly committed title.
   - Durable retry job **re-reads the current canonical title from PostgreSQL** (`dbGetDocumentTitleForQdrant`) before updating Qdrant—if the document was renamed again, it applies the latest title; if the document was deleted, it deletes the document's Qdrant points instead.
3. **Delete (`syncDeleteDocumentsBestEffortOrEnqueue` + `qdrant_delete_documents`):**
   - Deletes by `(workspace_id, document_id)` filter in Qdrant; document UUIDs are never reused, making retries strictly idempotent.
4. **Workspace Delete (`DELETE /api/workspaces/:id`):**
   - Best-effort `deleteByWorkspace(workspaceId)` after canonical Postgres cascade delete. Even if Qdrant is offline during workspace deletion, live RLS hydration guarantees zero chunks from the deleted workspace can ever be returned.

### Failure Boundary
- `buildQdrantFilter` throws `QDRANT_WORKSPACE_REQUIRED` if `workspaceId` is empty/whitespace; every query, payload update, and delete unconditionally injects `{ key: 'workspace_id', match: { value: workspaceId } }` into `must`.
- `searchWorkspaceWithQdrant` catches any Qdrant network/HTTP error and returns `null`, causing `matchChunksHybridPreferred` to fall back transparently to `dbMatchChunksHybrid`.
- `dbMatchChunksLexicalOnly` executes `octo.search_chunks_bm25` (SECURITY DEFINER with up-front workspace membership + key-scope fence) and joins back by primary key under live RLS—avoiding non-leakproof RLS sequential scans on `octo.chunks`.

---

## 3. EVAL / TDD / Formal Verification Oracle

### Public Deterministic Evals (`tests/unit/qdrant-client.test.ts`)
- Config parsing, mandatory `workspace_id` enforcement, full filter operator translation, collection bootstrap (`text` / `multimodal` / `multi_vector max_sim` / `int8` quantization / `is_tenant: true`), batch upsert pagination (>128 points), single + multi-vector query payloads, ghost-delete dropping, fail-open `null` fallback, and retry job error classification.

### Metamorphic / Property Evals (`tests/unit/qdrant-metamorphic.test.ts`)
- **M11-MR-1 (Tenant Fencing Invariance):** Across 100 randomized `(workspaceId, filter)` inputs, `workspace_id` is always injected in `must` and multi-workspace search never leaks a single cross-tenant chunk.
- **M11-MR-2 (Filter Conjunction Monotonicity):** Tightening any randomized filter `F` with an additional constraint `C` always yields a subset (`matches(F ∧ C) ⊆ matches(F)`).
- **M11-MR-3 (Upsert Permutation & Idempotency):** Shuffling input chunk rows or re-upserting the same batch produces identical point maps with zero duplicate points or lost named vectors.
- **M11-MR-4 (Ghost-Delete & Canonical-Title Immunity):** Even with deleted chunks scoring `1.0` or stale titles in Qdrant, `searchWorkspaceWithQdrant` drops every chunk absent from Postgres hydration and surfaces live canonical titles/content.
- **M11-MR-5 (Out-of-Order Retry Convergence):** Replaying queued `qdrant_sync_rename` and `qdrant_sync_version` jobs in any adversarial order after newer inline writes or deletes always converges to Postgres's canonical state.

### Quint Multi-Component Formal Proof (`verification/quint/QdrantSyncIsolation.qnt`)
- **Safe invariants (exit `0`):**
  1. `NoGhostDeletedChunkReturned`
  2. `CrossWorkspaceQdrantIsolation`
  3. `LatestVersionConsistency`
  4. `CanonicalConvergenceAfterDrain`
- **Negative controls (exit `1`):**
  1. `QdrantSkipRlsHydrationBug` → violates `NoGhostDeletedChunkReturned`
  2. `QdrantMissingTenantFilterBug` → violates `CrossWorkspaceQdrantIsolation`
  3. `QdrantStaleRenamePayloadBug` → violates `CanonicalConvergenceAfterDrain`

### Hidden Holdout Suite
- Maintained outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M11: `M11-H1` through `M11-H6`).

---

## 4. End-to-End Live Verification Record (2026-12-10 – 2026-12-11)

- **CI 4-Layer Pipeline:** Passed all required checks green against live PostgreSQL 16 + ArcadeDB + Qdrant `v1.20.3` containers, including TLA+ (TLC), 30/30 Quint checks, 500-step deterministic fault-injection simulator (`tests/unit/qdrant-fault-simulation.test.ts`), `EXPLAIN` query-plan index guard (`tests/e2e/qdrant-distributed.spec.ts`), Playwright browser suite, and all hygiene gates.
- **Production Health & Backfill:** Verified `/health` healthy with **136,835 points** in `octo_chunks_v1` (~493 MiB RAM, zero published host ports) and **227×** hybrid search speedup on the largest workspace (`43.4s → 191ms`).
- **Zero-Drift Audit:** `npm run qdrant:drift -- --repair` scanned all **34 active workspaces** with **0 drifted workspaces, 0 missing chunks, 0 orphaned points, and 0 dead-workspace points**.
- **Live Multimodal Visual Search Verification:** Embedded a generated PNG test image via live `Qwen3-VL-Embedding-2B` (1024d), synced to Qdrant's `multimodal` space, queried by natural-language description under live RLS, retrieved the exact image (`modality: "image"`, similarity `0.692`, search `23ms`), and cleaned up cleanly; warm inference confirmed on both primary (`404ms`) and failover (`520ms`) GPU hosts.
- **Full Research, Tradeoffs & Risk Register:** Recorded in [`docs/research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md`](../../research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md).
