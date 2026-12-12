# OctoDB Architecture Decision Log

This log records every major architectural pivot in OctoDB—what we changed, what alternatives we considered, what tradeoffs we accepted, and why each decision holds long term. For the full side-by-side engine research, multimodal/quantization analysis, risk register, and end-to-end build & validation record, see [`docs/research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md`](research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md).

---

## ADR-01 — Single-Host Modular Monolith With Per-Workspace Postgres Databases
- **Status:** Accepted & Live
- **Decision:** Keep OctoDB as one deployable Node/TypeScript modular monolith organized by feature (`routes -> services -> db barrel -> lib -> types`), backed by PostgreSQL 16 with strict Row-Level Security (`octo_app` vs. `octo_service`) for the control plane and one isolated PostgreSQL database (`octo_ws_*`) per workspace.
- **Why:** Adopter projects and coding agents kept rebuilding duplicate databases, buckets, and `.env` secrets. A single workspace key over HTTP, MCP, and SQL gives every project real isolation without microservice sprawl.
- **Tradeoff:** All HTTP and MCP routes share one runtime process unless scaled horizontally with `OCTO_ROLE=api|worker`. Enforced layer boundaries (`npm run lint:imports`) prevent monolith spaghetti.

---

## ADR-02 — Upgrade Graph Layer From FalkorDB to ArcadeDB (Apache 2.0) *(Slice M2)*
- **Status:** Accepted & Live
- **Decision:** Replace FalkorDB (`SSPLv1/AGPLv3`, single global password, read-only ledger projection only) with **ArcadeDB** (Apache 2.0) running per-workspace, per-namespace isolated databases (`octo_ws_<uuid_hex>__<namespace>`) with per-database encrypted `_ro` and `_rw` engine users.
- **Why:** Adopter apps (such as supply-chain risk maps and citation graphs) need real app-owned property graphs with direct typed edges and 4+ hop OpenCypher traversals that are never wiped when the epistemic `ledger` projection rebuilds.
- **Tradeoff:** Adds a dedicated JVM container (`octo-graph`, bounded to 1 GiB RAM). Kept strictly internal-only (`octo-internal`) with zero published host ports.

---

## ADR-03 — Active Indexed Platform + Per-Workspace Encrypted Cold Archives *(2026-12-09)*
- **Status:** Accepted & Live
- **Decision:** OctoDB is explicitly an **active indexed data and AI platform**, not a client-side zero-knowledge file locker. Active files in Cloudflare R2 stay server-readable for OCR, chunking, embeddings, thumbnails, and transcoding; files archived externally to Google Drive are encrypted **server-side** (`OCTOENC1` AES-256-GCM with per-workspace derived keys and `workspaceId:fileId` authenticated data) under opaque `<fileId>.octo.enc` names.
- **Why:** Client-side zero-knowledge encryption makes search, OCR, embeddings, and media rendering impossible. Encrypting external cold archives protects privacy if anyone browses Google Drive directly while still allowing authorized Octo users and agents to recall archived files transparently on demand—and deleting a file in Octo automatically cleans up its Drive copy.
- **Tradeoff:** Octo's own server holds the master envelope key (`OCTO_ARCHIVE_ENCRYPTION_KEY` / `OCTO_MFA_SECRET`) and must be secured as a trusted compute boundary.

---

## ADR-04 — DuckLake ACID Snapshots + Scheduled Postgres → Parquet Exports *(Slices M6, M9, #153)*
- **Status:** Accepted & Live
- **Decision:** Keep analytical history in Zstd-compressed Parquet files on R2 governed by PostgreSQL ACID snapshots (`octo.analytics_snapshots`) and queried in-process by DuckDB, paired with scheduled and on-demand **Postgres → Parquet** export rules (`schedule_pg_export`, `run_pg_export`).
- **Why:** Avoids standing up a separate OLAP warehouse while letting operational workspace tables automatically archive historical snapshots into cheap, fast Parquet datasets with time-travel and small-file compaction.
- **Tradeoff:** DuckLake Parquet files stay in R2 (never archived into Google Drive) so DuckDB can scan them directly at any time.

---

## ADR-05 — 3-Engine Data Architecture: PostgreSQL + Qdrant + ArcadeDB *(Slice M11, 2026-12-10)*
- **Status:** Accepted & Live
- **Decision:** Introduce **Qdrant (Apache 2.0)** (`octo-qdrant`, internal network only) as Octo's dedicated AI search and multi-vector engine while keeping **PostgreSQL** as the canonical source of truth and **ArcadeDB** as the dedicated multi-hop graph engine.
- **Alternatives Considered:**
  - *Stay PostgreSQL-only (ParadeDB + VectorChord):* Simpler single database, but ties Octo's AI search roadmap to slower database-extension release cycles and makes 1,000+ mini-vector late-interaction models (ColModernVBERT, ColQwen3.5, ColQwen-Omni) harder to scale on one host.
  - *Consolidate everything into SurrealDB or Elasticsearch:* Requires migrating canonical relational state/RLS out of PostgreSQL or introducing a heavier JVM search cluster without replacing the property graph layer.
- **Safety & Consistency Invariants:**
  1. PostgreSQL remains authoritative for all documents, chunks, permissions, and deletions.
  2. Every Qdrant point carries a mandatory `workspace_id` (`is_tenant: true`) payload index; every search hydrates final rows strictly through live RLS-enforced PostgreSQL—so deleted or unauthorized chunks can **never** leak even during sync lag.
  3. Mutations sync inline with automatic durable Postgres retry jobs (`qdrant_sync_version`, `qdrant_sync_rename`, `qdrant_delete_documents`); rename retries always re-read canonical titles from PostgreSQL so out-of-order jobs never regress a newer title.
  4. When `OCTO_QDRANT_URL` is unset or Qdrant is restarting, search transparently falls back to PostgreSQL hybrid search.
  5. A daily drift checker (`checkAndRepairQdrantDrift` / `npm run qdrant:drift`) detects and heals any missing chunks or orphaned points.
- **Tradeoff:** Adds ~500 MiB RAM for 136k+ quantized vectors and introduces an asynchronous sync boundary—mitigated by live RLS hydration, formal Quint verification, a 500-step deterministic crash simulator, and automated drift repair.

---

## ADR-06 — Multi-Layer Distributed Verification (Quint + Fault Simulator + Live Containers + Hygiene Gates)
- **Status:** Accepted & Live
- **Decision:** Verify Octo's multi-engine boundaries using four complementary layers rather than adopting Dafny or heavy enterprise chaos platforms:
  1. **Quint & TLA+ formal models** (`verification/quint/`, `verification/tla/`) for cross-service protocol invariants (with positive proofs and negative-control bug injections).
  2. **Deterministic fault-injection simulation + trace parity** (`tests/unit/qdrant-fault-simulation.test.ts`) running 500 seeded random crash/retry/out-of-order steps directly against real TypeScript sync code.
  3. **Live multi-container E2E in CI** (real PostgreSQL + real ArcadeDB + real Qdrant + query-plan index guard) plus **randomized metamorphic suites**.
  4. **Code hygiene gates** (`typecheck`, `typecheck:scripts`, frontend `typecheck` + `lint`, `lint:imports`, `check:secrets`, `check:orphans`).
- **Why we skipped Dafny & Antithesis:** Dafny targets line-by-line proofs of standalone pure algorithms and cannot validate real network/SQL/container boundaries; Antithesis targets teams writing custom distributed storage engines from scratch. Quint + live containers + seeded fault simulation close the actual failure modes in Octo with minimal maintenance overhead.

---

## ADR-07 — Octo Dashboard Frontend State: XState v5 + TanStack Query + Planned TanStack AI
- **Status:** Accepted (XState v5 live; TanStack AI planned for upcoming Octo assistant chat)
- **Decision:** Use **TanStack Query** for server-data caching, **XState v5** (`frontend/src/machines/`) for complex multi-step client workflows (session/idle lock, destructive-action confirm challenge, two-factor enrollment), and **TanStack AI** when Octo adds its built-in dashboard AI assistant chat.
- **Why:** Eliminates impossible UI states (duplicate submissions, stale out-of-order confirmation codes, half-enrolled MFA modals) while keeping ordinary CRUD views simple and preparing a clean foundation for streaming AI chat.
- **Tradeoff:** Slightly more upfront structure for stateful workflows; kept strictly limited to genuine multi-step state machines rather than simple forms.

---

## ADR-08 — Built-In Knowledge Graph Explorer & Full-Screen Workspaces Directory *(2026-12-10)*
- **Status:** Accepted & Live
- **Decision:** Embed a dedicated **ArcadeDB Graph Explorer** (`frontend/src/views/GraphView.tsx`, `frontend/src/lib/graph-layout.ts`) and a **Full-Screen Workspaces Directory** (`frontend/src/views/WorkspacesView.tsx`) directly inside Octo's authenticated dashboard rather than exposing raw ArcadeDB Studio / Qdrant Dashboard ports or relying solely on a native workspace `<select>` dropdown.
- **Why:** Exposing raw database admin consoles weakens per-workspace RLS/key isolation and forces users across fragmented UIs; meanwhile, growing past 30+ workspaces made a flat native dropdown hard to scan and manage. Embedding both views keeps every action behind Octo's normal auth, workspace membership, and read-only `_ro` query protections, while reserving external linked UIs strictly for Phoenix (traces) and Umami (UX analytics).
- **Tradeoff:** Adds lightweight SVG force-layout rendering (`graph-layout.ts`) and `localStorage` workspace pinning inside `frontend/`; kept zero-dependency so bundle size and maintenance stay minimal.

## ADR-09: ColQwen3-4B (4-bit AWQ) + Official FastEmbed MUVERA Two-Stage Visual Search & Strict Reranker Separation (2026-12-11)
- **Decision:** Upgrade Octo's visual retrieval lane from single-vector multimodal embeddings (`Qwen3-VL-Embedding-2B`) to **ColQwen3-4B 4-bit AWQ** (`TomoroAI/tomoro-ai-colqwen3-embed-4b-awq`, Apache 2.0) paired with **Official FastEmbed MUVERA** (`dim=320, k_sim=4, dim_proj=16, r_reps=4, random_seed=42` -> 1024d FDE) and Qdrant's two-stage **`prefetch(muvera)` -> `MaxSim(multi_vector)`** search (`hnsw_config: { m: 0 }`, `on_disk: true`, `params: { quantization: { rescore: true } }`), while keeping `Qwen3-Embedding-0.6B` (24/7 text lane), `PaddleOCR-VL` (exact PDF text/table extraction + number-guard), and `BGE-Reranker` (text hits **only**).
- **Why:**
  1. Single-vector visual models compress dense charts, diagrams, and multi-column PDFs into one vector and miss fine visual details. Multi-vector late interaction (~700+ 320d patches per page) preserves exact visual grounding.
  2. Official Qdrant MUVERA + `hnsw_config: { m: 0 }` on `multi_vector` avoids building an expensive RAM-heavy multi-vector HNSW graph while delivering fast Stage 1 prefetch + exact disk-backed Stage 2 `MaxSim` reranking.
  3. Storing only the compact **1024d MUVERA vector** in PostgreSQL `octo.embeddings` (`halfvec(1024)`) keeps PostgreSQL completely free of giant multi-vector arrays, requires zero schema migration, preserves 1:1 drift auditing, and provides automatic Postgres fallback if Qdrant is transiently unreachable.
  4. Enforcing a strict reranker boundary (`BGE-Reranker` on text hits only; `ColQwen3 MaxSim` on visual hits only; rank-based RRF fusion in `space: 'both'`) prevents a text-only reranker from mis-scoring visual chart hits by sparse captions.
  5. Running `ColQwen3-4B` (4-bit AWQ, ~3.64 GB peak VRAM) inside an exclusive on-demand swap group alongside `PaddleOCR-VL` and `BGE-Reranker` replaces `Qwen3-VL-Embedding-2B` with zero overlap and 0 GB idle GPU memory.
- **Verification:** Proven via Quint formal model (`MuveraMultiVectorIsolation.qnt`, 5 safe invariants + 3 negative controls), 100-iteration randomized tenant-fencing metamorphic checks, HTTP route reranker-boundary test, 200-step deterministic fault simulation (`tests/unit/multivector-muvera.test.ts`), live 3-container Qdrant `v1.20.3` E2E (`tests/e2e/qdrant-distributed.spec.ts`), and external hidden holdouts (`M12-H1`..`M12-H6`).
- **Tradeoff:** Visual multi-vector patch arrays live only in Qdrant (`on_disk: true`) and are rebuildable from canonical media stored in object storage rather than duplicated in PostgreSQL; cold GPU wake takes ~20-25s when the on-demand visual runner is asleep (with automatic `multimodalDegraded: true` fallback on `space: 'both'` when offline).

## ADR-10: Phase 3 VectorChord Removal & Drop Redundant PostgreSQL Vector Indexes (2026-12-11)
- **Decision:** Remove **VectorChord (`vchord`)** completely from Octo's PostgreSQL images, Compose commands, workspace provisioning, and live database, and drop both redundant PostgreSQL vector search indexes (`idx_embeddings_vchordrq` and `idx_embeddings_hnsw`) from `octo.embeddings`, keeping only the raw `halfvec(1024)` column in PostgreSQL as an unindexed backup for fast (~85s) `npm run qdrant:backfill` rebuilds and emergency/CI fallback.
- **Why:** With Qdrant serving 100% of live vector and multi-vector search, PostgreSQL's `idx_embeddings_vchordrq` (402 MB) and `idx_embeddings_hnsw` (354 MB) consumed ~756 MB of redundant disk/cache and added write amplification on every ingest while receiving zero live queries. Removing `vchord` and dropping both search indexes eliminates the third-party `.deb` extension and duplicate indexes while keeping raw vectors available for rapid Qdrant rebuilds and keeping `pgvector` (`vector`) available for private workspace databases.
- **Tradeoff:** If Qdrant is ever offline or unset, PostgreSQL vector fallback scans the workspace's `octo.embeddings` rows sequentially (using `idx_embeddings_workspace_space`) rather than an HNSW/VectorChord index, which is acceptable for an emergency fallback / CI path while ParadeDB (`pg_search`) keeps keyword search indexed.
