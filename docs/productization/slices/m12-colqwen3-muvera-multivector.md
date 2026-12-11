# Slice M12 — ColQwen3-4B + Official MUVERA Two-Stage Multi-Vector Visual Search

**Status:** Implemented & verified (2026-12-11)  
**Related Slices:** M1 (RAG v2 `halfvec(1024)`), M4 (Multimodal Cutover), M5 (Quint Multi-Component Verification), M11 (Qdrant Dedicated AI Search Backend)  
**Robustness Target:** Level 2 (live GPU runner benchmarked on 8 GB VRAM, Quint formal proofs with 5 safe invariants + 3 negative controls in CI `gates`, randomized metamorphic invariants, 200-step deterministic fault-injection simulation, live 3-container Qdrant `v1.20.3` two-stage `prefetch -> MaxSim` E2E, and external hidden holdouts)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications and AI agents searching over dense visual PDFs (charts, financial tables, architectural diagrams, slides) and standalone images through existing `POST /api/rag/query` / MCP `query_workspace` / `octo rag query` surfaces—with **zero new MCP tools** and zero API breaking changes.

**Job:** Upgrade Octo's visual search lane from single-vector dense multimodal embeddings (`Qwen3-VL-Embedding-2B`) to **multi-vector late-interaction visual retrieval** powered by **ColQwen3-4B (4-bit AWQ, Apache 2.0)** + **Official FastEmbed MUVERA (Fixed-Dimension Encodings)** + **Qdrant Two-Stage `prefetch(muvera) -> MaxSim(multi_vector)`** while keeping:
- **PostgreSQL** as the single canonical source of truth for documents, chunk text, live RLS authorization, and compact 1024d MUVERA fallback vectors (zero multi-vector bloat in Postgres).
- **PaddleOCR-VL** for exact PDF text/table extraction and number-guard verification on the text lane.
- **Qwen3-Embedding-0.6B** for fast 24/7 always-on text vector search on the primary server.
- **BGE-Reranker** strictly for polishing plain-text search hits—**never** run on visual multi-vector hits.

**Why now:**
- Single-vector visual embedders squash an entire chart-heavy PDF page into one dense vector, losing fine-grained layout details (small chart legends, axis labels, callout boxes, and multi-column tables).
- Multi-vector late-interaction models (`ColQwen3-4B`, ~700+ 320d visual patch vectors per page) preserve patch-level visual grounding, and Qdrant's official **MUVERA + Two-Stage `prefetch -> MaxSim` (`hnsw_config: { m: 0 }`, `on_disk: true`)** architecture gives fast millisecond candidate retrieval without holding hundreds of vectors per page in RAM or in an expensive multi-vector HNSW graph.
- Running `TomoroAI/tomoro-ai-colqwen3-embed-4b-awq` inside an exclusive on-demand swap group replaces `Qwen3-VL-Embedding-2B` cleanly, peaking at ~3.64 GB VRAM when active and **0 GB VRAM when idle**.

**In scope:**
1. **Qdrant 4-Lane Collection Schema & Two-Stage Query (`src/rag/qdrant-client.ts`):**
   - `text` (1024d Cosine, `on_disk: true`, HNSW + `int8` scalar quantization) — unchanged for all text chunks.
   - `multimodal` (1024d Cosine, `on_disk: true`) — preserved for legacy single-vector backward compatibility.
   - `muvera` (1024d Cosine, `on_disk: true`, HNSW + `int8` scalar quantization) — Stage 1 fast candidate prefetch.
   - `multi_vector` (**320d** Cosine, `on_disk: true`, **`hnsw_config: { m: 0 }`**, `multivector_config: { comparator: 'max_sim' }`) — Stage 2 exact late-interaction reranking on prefetched finalists (`params: { quantization: { rescore: true } }`), with mandatory `workspace_id` tenant fencing on **both** Stage 1 `prefetch` and Stage 2 `multi_vector`.
2. **Multi-Vector + MUVERA Embedder Client (`src/rag/embeddings.ts`):**
   - `loadMultiVectorEmbeddingConfigFromEnv()` reading `OCTO_MULTIVECTOR_URL` (comma-separated failover list), `OCTO_MULTIVECTOR_MODEL` (default `colqwen3-4b`), `OCTO_MULTIVECTOR_DIM` (default `320`), `OCTO_MUVERA_DIM` (default `1024`), and `OCTO_MULTIVECTOR_TIMEOUT_MS` (default `120000` for cold GPU wake).
   - `embedMultiVectorInputs()` with strict fail-closed validation of count, `muvera` length, non-empty `multi_vector` patch matrix, patch vector length, and finite values, plus automatic multi-host failover.
3. **Dual-Lane Ingest & Strict Reranker Separation (`src/rag/ingest.ts`, `src/server/qdrant-sync.ts`, `src/routes/rag.ts`, `src/server/queue.ts`):**
   - Images and rendered PDF pages (Step 2 after PaddleOCR-VL completes!) embed via `ColQwen3-4B + MUVERA`.
   - PostgreSQL stores the canonical visual chunk (`modality: 'image' | 'pdf_page'`, `media_file_id`, `locator`) under the **same** `(document_id, document_version_id)` as text chunks, plus only the compact **1024d MUVERA vector** in `octo.embeddings` (`embedding_space = 'multimodal'`, `halfvec(1024)` — zero schema migration, zero Postgres bloat, automatic fallback if Qdrant is temporarily unreachable).
   - Qdrant receives both `muvera` (1024d) and `multi_vector` (`N x 320d`) atomically per visual chunk UUID.
   - **Strict Reranker Boundary:** `BGE-Reranker` polishes **only** text-space hits (`space: 'text'` and the text arm of `space: 'both'`). Visual multi-vector hits are ranked natively by Qdrant Stage 2 `ColQwen3 MaxSim` and are **never** sent to `BGE-Reranker`. In `space: 'both'`, the BGE-ranked text arm and the MaxSim-ranked visual arm fuse cleanly by rank-based RRF (`k = 60`).
   - **Graceful Offline Degradation:** If the on-demand visual runner is offline during ingest, visual indexing logs a warning ops note (`rag.multivector_degraded`) and canonical text indexing completes cleanly. During `space: 'both'`, search returns text results with `multimodalDegraded: true`; during `space: 'multimodal'`, search fails closed with `503`.

**Out of scope:**
- Audio/music retrieval (deferred; specialized deterministic audio analysis belongs in adopter apps unless a general audio library search surface is explicitly requested).
- Adding new MCP tools (existing `query_workspace`, `ingest_document`, and `octo rag query` inherit the upgrade transparently).

---

## 2. SDD — System and Interface Design

### Model & Engine Roster (Zero Overlap)
| Role | Engine / Model | Placement | Responsibility |
| --- | --- | --- | --- |
| Canonical truth, RLS, BM25, jobs | PostgreSQL 16 | Primary server (24/7) | Documents, chunks, metadata, RLS, BM25 lexical search, compact 1024d MUVERA fallback |
| Text embeddings | `qwen3-embedding:0.6b` (1024d) | Primary server (24/7) | Fast text vector search in Qdrant `text` lane |
| PDF text/table extraction | `PaddleOCR-VL` | On-demand GPU swap group (0 GB idle) | Exact PDF text, Markdown tables, and number-guard validation |
| Text search reranker | `BGE-Reranker` | On-demand GPU swap group (0 GB idle) | Polishes **text hits only** (never visual multi-vector hits) |
| Visual multi-vector + MUVERA | `TomoroAI/tomoro-ai-colqwen3-embed-4b-awq` + FastEmbed `Muvera(dim=320, k_sim=4, dim_proj=16, r_reps=4, random_seed=42)` | On-demand GPU swap group (0 GB idle; replaces `qwen3-vl-embedding-2b`) | Produces 1024d MUVERA Stage 1 proxy + `N x 320d` Stage 2 MaxSim patches |
| Derived vector & multi-vector index | Qdrant `v1.20.3` (`octo_chunks_v1`) | Primary server (24/7, internal network) | `text` + `muvera` HNSW `int8` prefetch + `multi_vector` disk `MaxSim` (`hnsw_config: { m: 0 }`) |

### Failure Boundary
- Every `queryMultiVectorTwoStage` call enforces `workspace_id == workspaceId` in **both** `prefetch[0].filter.must` and top-level `filter.must`, and hydrates returned chunk IDs strictly through `dbHydrateChunksForSearch` under live RLS—dropping any ghost-deleted or unauthorized chunk before returning.
- `multi_vector` patches are strictly derived and rebuildable from canonical original media stored in object storage (R2).
- If Qdrant is transiently unreachable during visual search, `matchChunksMultiVectorPreferred` transparently falls back to PostgreSQL `halfvec(1024)` similarity search over the stored 1024d MUVERA vectors under live RLS.

---

## 3. EVAL / TDD / Formal Verification Oracle

### Public Deterministic, Metamorphic & Fault-Injection Suite (`tests/unit/multivector-muvera.test.ts`)
- Config defaults (`colqwen3-4b`, `320d`, `1024d`, `120s` cold-wake timeout), comma-separated failover URLs, fail-closed dimension/NaN/empty validation.
- **M12-MR-1 (Double Tenant Fencing):** Across 100 randomized `(workspaceId, filter)` inputs, `workspace_id` is always injected in **both** Stage 1 `prefetch` and Stage 2 `multi_vector`.
- **M12-MR-2 (Strict Reranker Boundary):** Real HTTP route integration test (`handleRagRoutes`) verifying `BGE-Reranker` (`rerankScores`) is called **0 times** on `space: 'multimodal'` and receives **only** text-space chunk content (never visual chunk content) on `space: 'both'`.
- **M12-MR-3 (Point Construction Permutation Invariance):** Shuffling canonical Postgres rows with `multiVectorsByChunkKey` produces identical Qdrant point maps routing `colqwen3-muvera-*` chunks into `muvera` + `multi_vector` and text chunks into `text`.
- **M12-MR-4 (Ghost-Delete Immunity):** Even when Qdrant returns a deleted visual chunk at high `MaxSim` score, live RLS hydration drops it before returning.
- **M12-MR-5 (200-Step Seeded Deterministic Fault Simulation):** Randomized GPU sleep/wake, Qdrant outages, visual ingests, canonical deletes, and searches proving zero cross-workspace leaks, zero ghosts, and clean Postgres fallback.

### Quint Multi-Component Formal Proof (`verification/quint/MuveraMultiVectorIsolation.qnt`)
- **Safe invariants (exit `0`):**
  1. `NoCrossWorkspacePrefetchLeak`
  2. `NoGhostDeletedVisualChunk`
  3. `VisualNeverSentToTextReranker`
  4. `OfflineGpuSafeDegradation`
  5. `MuveraMultiVectorConsistency`
- **Negative controls (exit `1`):**
  1. `VisualSentToBgeRerankerBug` → violates `VisualNeverSentToTextReranker`
  2. `MissingPrefetchTenantFilterBug` → violates `NoCrossWorkspacePrefetchLeak`
  3. `SkipVisualRlsHydrationBug` → violates `NoGhostDeletedVisualChunk`

### Live 3-Container CI E2E (`tests/e2e/qdrant-distributed.spec.ts`)
- Verifies real Qdrant `v1.20.3` collection schema (`muvera` 1024d Cosine `on_disk: true`, `multi_vector` 320d Cosine `on_disk: true`, `hnsw_config: { m: 0 }`, `multivector_config: { comparator: 'max_sim' }`) and real two-stage `prefetch(muvera) -> MaxSim(multi_vector)` query with cross-workspace isolation and ghost-delete immunity under live `octo_app` RLS.

### Hidden Holdout Suite
- Maintained outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M12: `M12-H1` through `M12-H6`).

---

## 4. Measured GPU Benchmark Summary (8 GB CUDA GPU, 2026-12-11)
- **Model:** `TomoroAI/tomoro-ai-colqwen3-embed-4b-awq` (Apache 2.0, 4-bit AWQ, `max_num_visual_tokens=768`) + `fastembed.postprocess.Muvera(dim=320, k_sim=4, dim_proj=16, r_reps=4, random_seed=42)`
- **Peak GPU Memory (1024×1280 chart page):** `3,726.6 MiB` (~3.64 GB loaded; 0 GB when idle via exclusive swap group)
- **Output Shapes:** `731 × 320` patches per page, `18 × 320` per query, `1024`-dim MUVERA vector (~17 ms on CPU, 0 GPU memory)
- **Signal Separation:** `MaxSim` match `13.111` vs unrelated miss `4.672` (~2.8×); `MUVERA` cosine match `0.178` vs unrelated miss `0.0175` (~10×)
