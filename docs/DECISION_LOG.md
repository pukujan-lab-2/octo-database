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

---

## ADR-11: Upgrade Visual Multi-Vector Lane to `pplx-embed-v2-late-0.6b` (1024px Cap, 128d) + On-Demand `EmbeddingGemma 2` Audio Lane & Smart `space: "all"` (2026-12-13)
- **Status:** Accepted & Live
- **Decision:**
  1. Upgrade Octo's default multi-vector visual retriever from `ColQwen3-4B` (320d patches, ~3.6 GB 4-bit VRAM) to **Perplexity `pplx-embed-v2-late-0.6b`** (MIT license, 0.6B bidirectional late-interaction, ~1.2 GB uncompressed, 128d patches) paired with a **1024px max-side page cap** (`OCTO_PPLX_MAX_SIDE=1024`) and **Official FastEmbed MUVERA** (`dim=128 -> 1024d` Stage 1 prefetch).
  2. Add an **on-demand audio search lane** (`octo.workspaces.audio_search_enabled`, default `true`, opt-out toggleable per workspace via `PATCH /api/workspaces/:id`) backed by **Google `EmbeddingGemma 2`** (Apache 2.0, 740M, 768d, `OCTO_AUDIO_EMBEDDING_URL`) and Qdrant's named `audio` vector (`on_disk: true`, 2-bit asymmetric RAM), plus a smart **`space: "all"`** mode (text + visual + audio in parallel via RRF, automatically skipping the audio branch with zero GPU wake-up whenever a workspace has no indexed audio chunks via `idx_chunks_workspace_modality`).
- **Empirical 2026 Multi-Workload Bake-Off Evidence** (same frozen packs: ViDoRe v3.1 60 Finance/CS/Pharma pages & 39 queries, MMEB-V3 40 video clips, MMEB-V3 40 audio clips):
  - `pplx-embed-v2-late-0.6b` (MIT, 0.6B, **1024px cap**): **97.4% Top-1 / 100% Top-5 / 97.3 nDCG@5** on ViDoRe v3.1 visual pages (~751 patches × 128d = **60% less disk** than ColQwen3-4B, **3.6× faster indexing**, **6.5× faster queries**), **94.9% Top-1 / 100% Top-5** on ViDoRe v3.1 text, and **95.0% Top-1 / 100% Top-5** on MMEB-V3 video (4 key frames).
  - `ColQwen3-4B` (Apache 2.0, 4.0B): **94.9% Top-1 / 100% Top-5 / 95.9 nDCG@5** on ViDoRe v3.1 visual pages; **95.0% Top-1 / 100% Top-5** on MMEB-V3 video.
  - `jina-embeddings-v5-omni-small` (CC-BY-NC-4.0, 1.74B): **89.7% Top-1 / 97.4% Top-5** on ViDoRe v3.1 visual pages; **90.0% Top-1** on MMEB-V3 video; **100% Top-1** on MMEB-V3 audio (rejected for commercial self-hosting due to non-commercial license).
  - `google/embeddinggemma-2` (Apache 2.0, 740M): **87.2% Top-1 / 97.4% Top-5** on ViDoRe v3.1 visual pages; **100% Top-1 / 100% Top-5** on MMEB-V3 audio — tying Jina v5 Omni Small on audio at less than half the size under Apache 2.0.
  - `VultronRetrieverFlash-Qwen3.5-0.8B` (Apache 2.0, 0.8B): dropped `custom_text_proj` weights under its official Sentence Transformers loader (20.5% Top-1) and fell back to slow reference loops without Linux CUDA-only GatedDeltaNet kernels.
- **Additional Measured Numbers (Resolution Sweep, Live Server ViDoRe v1, & 2-Bit RAM Drop):**
  - *`pplx-embed-v2-late-0.6b` page-cap sweep on ViDoRe v3.1 (60 pages, 39 queries):* Full-size uncapped = **97.4% Top-1 / 100% Top-5 / 97.7 nDCG@5** (~1,702 patches/page, 500.5s); **1024px cap (chosen sweet spot)** = **97.4% Top-1 / 100% Top-5 / 97.3 nDCG@5** (~751 patches/page, **60% less disk**, 180.5s); 768px compact = 92.3% Top-1 / 97.4% Top-5 / 94.5 nDCG@5 (~425 patches/page, 98.2s).
  - *Live production server ViDoRe v1 60-page scorecard (end-to-end through Qdrant + RLS):* Overall **91.7% Top-1 / 98.3% Top-5 / 95.2 nDCG@5** (Infographics 93.3% / 100%, Financial Tables 86.7% / 93.3%, Scanned Docs 93.3% / 100%). On the 30-infographic head-to-head: Visual **93.3% Top-1 / 100% Top-5** vs. Text-only **76.7% Top-1 / 86.7% Top-5** (+16.6 pts Top-1).
  - *Live production cutover & 2-bit asymmetric compression (`octo_chunks_v2`, 137,066 points, 0 drift across 35 workspaces):* Qdrant RAM dropped immediately from **773.5 MiB → 528.7 MiB** (~32% RAM reduction) with zero downtime and identical live top-1 results; combined `space: 'both'` search latency dropped from **~25.5s → ~4.4s** (~6× faster) once `pplx-embed-v2-late-0.6b` (~1.2 GB) and `BGE-Reranker` (~0.6 GB) stopped evicting each other.
- **Why:**
  1. `pplx-embed-v2-late-0.6b` improves enterprise document Top-1 accuracy (+2.5 pts over 4B ColQwen3), shrinks visual vector storage by 60% at the 1024px sweet spot, accelerates queries by ~6.5×, runs natively on both CUDA and Apple Silicon without custom kernels, and fits in ~1.2 GB alongside `BGE-Reranker` (~0.6 GB) — eliminating GPU swap thrashing during `space: 'both'` combined searches.
  2. Keeping `EmbeddingGemma 2` enabled by default yet strictly on-demand (0 GB idle, and skipped automatically during `space: "all"` queries whenever a workspace has zero audio chunks) gives marketing and music workspaces 100%-scored open-source audio retrieval without taxing text/document workspaces.
- **Tradeoff:** Changing `multi_vector` from 320d to 128d and adding the 768d `audio` vector requires a blue/green Qdrant collection cutover (`octo_chunks_v2` via `npm run qdrant:backfill`) and re-indexing existing visual PDFs (~1 minute at current library size). Stage 1 single-vector lanes (`text`, `multimodal`, `muvera`, `audio`) use Qdrant's native 2-bit asymmetric quantization (`encoding: "two_bits"`, `query_encoding: "scalar8bits"`, `always_ram: true`) with full-precision originals kept on disk for finalist rescoring, while Stage 2 `multi_vector` patches remain unquantized on disk (0 RAM) for full visual precision.

## ADR-12: Defer App Deployment, App Workers, and App-Specific ETL/ELT Pipelines Out of Octo (2026-12-15)
- **Decision:** Explicitly defer/reject hosting app deployments, custom app background workers, or app-specific ETL/ELT pipelines inside Octo. Octo stays strictly a generic data, search, storage, analytics, and vault platform (provisioning isolated Postgres workspace databases, DuckLake, Qdrant, ArcadeDB, object storage, Vault, and built-in generic file indexing). App hosting, container orchestration, and multi-region host infrastructure belong to `server-management` (Komodo/ops); custom app workers and domain-specific ETL/ELT pipelines live alongside each adopter app and interact with Octo over its public HTTP, MCP, and SQL surfaces.
- **Why:** Hosting arbitrary app runtimes and domain pipelines inside Octo would introduce severe scope bloat, conflicting runtime dependencies, and shared crash blast-radius across workspaces while duplicating deployment infrastructure already owned by `server-management`.
- **Tradeoff:** Each adopter app owns and runs its own ingestion workers, transformation rules, and deployment containers independently, treating Octo purely as its provisioned data and search backend.
