# OctoDB 3-Engine Evolution: Architecture Research, Tradeoffs, Risk Register & End-to-End Build Record (2026-12-09 – 2026-12-11)

This document captures the full architectural research, unbiased alternative comparisons, multimodal/quantization analysis, workflow and verification tradeoffs, risk register, and complete end-to-end build & validation record behind OctoDB's transition to a **3-Engine Data Architecture (PostgreSQL + Qdrant + ArcadeDB)**, its 4-layer distributed verification stack, its **XState v5** frontend state machines, and its built-in **Knowledge Graph** and **Full-Screen Workspaces** dashboard views.

> **Companion documents:** [Architecture Decision Log](../DECISION_LOG.md) · [How Octo Works](../ARCHITECTURE.md) · [Slice M11 PDD/SDD](../productization/slices/m11-qdrant-dedicated-ai-search.md) · [UI Direction](../UI_DIRECTION.md)

---

## 1. Executive Thesis

OctoDB is an **active indexed data and AI platform**—not a blind client-side file locker and not a single-purpose vector wrapper. Adopter projects and AI agents rely on one workspace-scoped API key to store and search text, visual PDFs, images, structured relational tables, Parquet analytics datasets, and multi-hop knowledge graphs with strict tenant isolation.

In December 2026 we evaluated whether OctoDB should remain PostgreSQL-only (`ParadeDB` + `VectorChord` + `ArcadeDB`), consolidate into a single multi-model database (`SurrealDB`), move to a dedicated search cluster (`Elasticsearch` / `OpenSearch` / `Meilisearch`), or adopt a **3-Engine Architecture** adding **Qdrant (Apache 2.0)** alongside PostgreSQL and ArcadeDB.

**Decision:** Adopt the **3-Engine Architecture** with strict single-authority boundaries:

| Engine | Role in OctoDB | Authority & Rebuildability |
| --- | --- | --- |
| **PostgreSQL 16** (`octo-db`) | Canonical control plane, documents, chunks, Row-Level Security (RLS), durable job queue, DuckLake snapshot catalog, per-workspace SQL databases, indexed BM25 lexical search, and zero-downtime hybrid fallback | **Canonical source of truth.** Every write commits here first. |
| **Qdrant** (`octo-qdrant`, Apache 2.0) | Dedicated disk-backed, quantized vector & multi-vector AI search (`text`, `multimodal`, `multi_vector` MaxSim spaces) with `is_tenant: true` `workspace_id` fencing | **100% rebuildable derived index.** Never trusted alone for existence or authorization. |
| **ArcadeDB** (`octo-graph`, Apache 2.0) | Per-workspace, per-namespace isolated property graphs (`default`, `ledger`, app namespaces) with per-DB `_ro`/`_rw` users and native OpenCypher/SQL/Gremlin | **App-owned namespaces** are durable per workspace; **`ledger` namespace** is a rebuildable projection from Postgres. |

---

## 2. Unbiased Engine & Ecosystem Comparison

To avoid status-quo bias toward existing code, we compared OctoDB's stack against every major alternative on freshness, multi-hop graph support, multimodal/multi-vector readiness, memory efficiency, operational footprint, and community maturity.

### 2.1 Search & Vector Layer Alternatives

| Candidate | Role / Strengths | What It Would Replace | Why Chosen or Deferred |
| --- | --- | --- | --- |
| **PostgreSQL + ParadeDB + VectorChord** *(previous default)* | Live SQL joins with approvals/RLS in one query; VectorChord RaBitQ (including 4-bit/8-bit multi-vector support); zero extra sync boundary | Baseline | **Kept as canonical store + lexical BM25 + transparent fallback.** Relying exclusively on Postgres extensions ties Octo's AI search ceiling to slower extension release cycles and makes 1,000+ mini-vector late-interaction models harder to scale on a single host. |
| **Qdrant** *(~36k★, Apache 2.0, Rust)* | **Chosen.** Purpose-built vector + multi-vector (`max_sim`) engine, disk-backed storage (`on_disk: true`), binary/scalar (`int8`/`int4`) quantization, MUVERA-ready multi-vector indexing, rich payload filtering with `is_tenant: true`, large active community & rapid SOTA releases | Offloads vector & multi-vector retrieval from Postgres while keeping Postgres authoritative | Best balance of **stability + SOTA AI search velocity** without giving up Postgres RLS or adding a heavy JVM cluster. Fits under ~500 MiB RAM for 136k+ quantized vectors on one host. |
| **Elasticsearch / OpenSearch** | Proven distributed Lucene search, built-in RRF retriever, BBQ binary quantization, independent horizontal shard scaling | Replaces Postgres search layer (still requires separate graph engine) | Heavy JVM memory overhead for a single-host self-hosted platform; introduces sync lag for both lexical and vector search without solving graph traversal. Revisit only if search read traffic outgrows single-host capacity. |
| **Meilisearch** *(~60k★)* | Typo-tolerant keyword + hybrid search in one Rust binary; great developer UX for storefront/app search | Replaces ParadeDB + VectorChord | Optimized for instant typo-tolerant consumer search rather than 1,000+ mini-vector multimodal late-interaction retrieval (`ColPali` / `ColQwen-Omni`) or tenant-isolated multi-vector spaces. |
| **SurrealDB** *(~33k★)* | Multi-model (records + graph + BM25 + HNSW/DiskANN vectors) in one Rust engine; eliminates cross-DB sync | Replaces Postgres + ParadeDB + VectorChord + ArcadeDB | High migration cost (rewriting SQL, RLS policies, migrations, per-workspace databases, and DuckLake catalog into SurrealQL); multi-node HA clustering requires Enterprise tier; less mature ecosystem than PostgreSQL for relational transactional guarantees. |
| **LanceDB** *(~12k★)* | Embedded Apache Arrow/Lance columnar multimodal storage, Tantivy FTS, RaBitQ 1-bit quantization, zero server overhead | Embedded alternative for single-app serverless RAG | Great for embedded per-app pipelines, but OctoDB is a multi-tenant control plane serving concurrent workspaces over HTTP/MCP where a dedicated server with tenant payload indexing (`Qdrant`) + canonical Postgres RLS is cleaner to operate and isolate. |
| **Milvus** | High-scale vector-first database with BM25 and GPU acceleration | Dedicated vector engine | Heavier multi-component operational footprint (`etcd`, `MinIO`, standalone/distributed nodes) than Qdrant on a 31 GiB single host; does not replace the graph engine. |
| **HelixDB** *(~6.3k★)* | Rust native graph + vector engine built to fuse graph traversal with vector search | Replaces ArcadeDB + VectorChord | Promising architecture, but much younger ecosystem and smaller production track record compared to pairing Qdrant + ArcadeDB + PostgreSQL. |

### 2.2 Property Graph Layer Alternatives

| Candidate | Strengths | Weaknesses / Tradeoffs | Decision |
| --- | --- | --- | --- |
| **ArcadeDB** *(Apache 2.0)* | True per-workspace, per-namespace isolated databases (`octo_ws_<id>__<ns>`), per-DB `_ro`/`_rw` credentials, native OpenCypher + SQL + Gremlin, disk-backed, zero enterprise paywall, bounded 1 GiB RAM | Smaller community than Neo4j/Postgres; requires dedicated JVM container | **Kept.** Adopter projects (supply-chain dependency graphs, citation networks, epistemic ledgers) require real 4+ hop traversals and app-owned typed edges without license paywalls. |
| **PostgreSQL + Apache AGE** | Removes second graph database and sync boundary; keeps everything in Postgres | Extension maturity and Cypher ergonomics lag dedicated graph engines; couples deep multi-hop graph CPU/memory to canonical relational DB | Deferred. Revisit only if multi-hop graph workloads stay shallow (1–2 hops) and ArcadeDB maintenance becomes a burden. |
| **Neo4j** | Largest graph community and tooling ecosystem | Community Edition lacks multi-database isolation and enterprise security features without a commercial license | Rejected due to licensing/multi-tenancy walls. |
| **Plain PostgreSQL adjacency tables** | Zero extra engine, maximum simplicity for 1–3 hop joins | Verbose recursive CTEs for deep 4–6+ hop pathfinding and schema-flexible property graphs | Already available to every workspace via its provisioned Postgres DB, while ArcadeDB handles native multi-hop graph workloads. |

---

## 3. Multimodal, Multi-Vector & Quantization Research

### 3.1 Single-Vector vs. Late-Interaction Multi-Vector Retrieval

| Paradigm | Example Models | Vectors per Page / Item | Strengths | Tradeoffs |
| --- | --- | --- | --- | --- |
| **Text-only single vector** | `qwen3-embedding:0.6b` (1024d) | 1 vector per chunk | Ultra-fast on CPU/GPU, tiny RAM footprint, strong on clean text | Blind to diagrams, charts, tables, and visual layout unless OCR extracts them accurately |
| **OCR + Multimodal single vector** *(Octo Phase 1 — Live)* | `PaddleOCR-VL` + `Qwen3-VL-Embedding-2B` (1024d MRL) + `bge-reranker` (or `Nomic Embed Multimodal`) | 1 text vector + 1 visual vector per image/page | Understands photos, charts, and slides in ~0.4–0.5s warm on consumer GPU; tiny Qdrant storage; `PaddleOCR-VL` + number-guard still provides exact text quotes and prevents hallucinated figures | Compresses an entire dense blueprint or multi-table PDF page into one 1024d vector, losing fine spatial patch detail |
| **Late-interaction multi-vector** *(Octo Phase 2 — Ready in Qdrant `multi_vector` lane)* | `ColPali`, `ColBERT`, `ColModernVBERT` (compact bidirectional), `ColQwen2.5 / 3 / 3.5`, `ColQwen-Omni` (text + image + audio + video), via `Sentence Transformers v6` (`MultiVectorEncoder`) | ~256–1,024+ mini-vectors (128d) per page/clip | State-of-the-art accuracy on dense tables, blueprints, slides, and cross-modal video/audio clips (ViDoRe V3 benchmark) because query tokens match specific visual patches (`MaxSim`) | 500×–1,000× more vectors per page; raw float32 storage and brute-force MaxSim scoring are prohibitive without compression and candidate reduction |

### 3.2 Why Compression & MUVERA Matter (and How Vector Quantization Differs from LLM Weight Quantization)

- **Retrieval vector quantization (`int8` scalar, `int4`, 1-bit binary / RaBitQ / BBQ):** Compresses stored *search vectors* so the HNSW/ANN index fits in RAM (`always_ram: true`) while raw vectors/payloads stay on NVMe disk (`on_disk: true`). Octo's live Qdrant collection uses `int8` scalar quantization + `on_disk: true`, fitting **136,835 points in ~493 MiB RAM** (vs. multi-GB uncompressed).
- **MUVERA (Fixed-Dimensional Encodings):** Collapses a document's 1,000+ multi-vector patches into a single fixed-size proxy vector for fast first-stage candidate retrieval, followed by exact/quantized `MaxSim` late-interaction reranking only on the top candidates—making ColPali/ColQwen-Omni affordable on single-host hardware.
- **Why LLM weight quantization (Unsloth dynamic quants, 1-bit/ternary models like Bonsai, GSQ/RCO) is distinct:** Those techniques compress *neural network weights* inside the GPU/CPU so the embedding or chat model fits in VRAM during inference. They help us *run* `Qwen3-VL-Embedding-2B` or `ColQwen` on an 8 GB consumer GPU or 16 GB Apple Silicon laptop, whereas Qdrant/RaBitQ quantization compresses the *output embedding vectors* stored in the database. Both are complementary, not interchangeable.
- **Clarification noted during research:** Tools like Langfuse "Topics" perform *clustering/labeling of conversation traces*, not MUVERA multi-vector retrieval compression.

### 3.3 Hardware Budget Reality

- Because Octo's visual models (`Qwen3-VL-Embedding-2B`, `PaddleOCR-VL`, `bge-reranker`) run on demand via `llama-swap` on consumer hardware (8 GB desktop GPU primary + 16 GB laptop failover), **Phase 1** keeps `Qwen3-VL-Embedding-2B` (1024d single-vector multimodal) + `PaddleOCR-VL` live today while Qdrant's `multi_vector` (`128d Cosine`, `max_sim`) lane is already provisioned and verified for **Phase 2** (`ColModernVBERT` or quantized `ColQwen-Omni` via `Sentence Transformers v6`).
- Indexing a visual page happens **once at ingest time**; query encoding takes <0.6s once the model is warm in memory, and unreachable GPU nodes degrade gracefully to text search (`multimodalDegraded: true`) without blocking uploads.

---

## 4. Sync, Workflow, Verification & UI Tradeoffs

### 4.1 Why Sync Scares Engineers—and How Octo Neutralizes It

Dual-writing across two databases fails catastrophically when teams treat the secondary index as trusted truth or drop failed writes. Octo enforces five hard invariants:
1. **PostgreSQL commits first** and remains sole authority for existence, content, titles, and permissions.
2. **Mandatory tenant fencing:** `buildQdrantFilter` refuses empty `workspaceId` and injects `workspace_id` into `must` on every read, update, and delete.
3. **Live RLS hydration on every query:** Qdrant only returns candidate chunk IDs and scores. Postgres hydrates canonical rows under live `octo_app` RLS and silently drops any chunk deleted or revoked since the last sync—making ghost-delete and permission leaks impossible even during active sync lag.
4. **Idempotent durable retries with canonical re-read:** Failed inline syncs enqueue durable Postgres jobs (`qdrant_sync_version`, `qdrant_sync_rename`, `qdrant_delete_documents`). Crucially, formal modeling caught an out-of-order rename race: queued rename retries now re-read the live title from Postgres (`dbGetDocumentTitleForQdrant`)—or delete Qdrant points if the doc was deleted—so stale jobs can never regress a newer title or resurrect deleted docs.
5. **Self-healing drift repair + one-command full rebuild:** Daily `checkAndRepairQdrantDrift` (`npm run qdrant:drift -- --repair`) reconciles Postgres ↔ Qdrant counts per workspace automatically, and `npm run qdrant:backfill` can rebuild the entire Qdrant collection from scratch at any time.

### 4.2 Background Jobs: Durable Postgres Queue vs. Temporal / Step Functions

- **Evaluated:** Temporal (deterministic workflow engine) and step-function style orchestrators.
- **Decision:** Keep Octo's durable PostgreSQL job queue (`octo.jobs`, automatic retries, failure classification, operational events) for current workloads.
- **Tradeoff:** Temporal enforces strict determinism and shines for long-lived, multi-day, multi-branch human-in-the-loop workflows, but adds a separate cluster + strict Workflow/Activity ceremony for single-step idempotent jobs (archive file, sync version, ingest PDF). Revisit Temporal only if Octo introduces multi-stage, multi-day branching pipelines.

### 4.3 Multi-Layer Verification: Why Quint + Fault Simulator + Live Containers (Instead of Dafny / Antithesis)

| Layer | What It Proves / Catches | Implementation in OctoDB |
| --- | --- | --- |
| **1. Design-Time Formal Models** | Deadlocks, split-brain states, missing tenant filters, ghost-delete leaks, out-of-order retry regressions | `verification/tla/` (TLC) + `verification/quint/` (`QdrantSyncIsolation.qnt`, 30 Quint checks including positive invariants and negative bug-injection controls) |
| **2. Deterministic Fault-Injection Simulator + Trace Parity** | Spec-to-code drift between Quint and real TypeScript sync/search code under 500 randomized crash, timeout, out-of-order retry, and concurrent search steps | `tests/unit/qdrant-fault-simulation.test.ts` + randomized metamorphic tests (`tests/unit/qdrant-metamorphic.test.ts`) |
| **3. Live 3-Container E2E + Query-Plan Guard** | Real wire protocol compatibility, Qdrant version drift, outage fallback, and SQL query-plan regressions (catching non-leakproof RLS `Seq Scan` bugs automatically) | `.github/workflows/gates.yml` (live Postgres 16 + ArcadeDB + Qdrant v1.20.3) + `tests/e2e/qdrant-distributed.spec.ts` + Playwright suite |
| **4. Runtime Drift Healing & Hygiene Gates** | Long-term production drift, broken scripts, secret leaks, dead modules, and layer violations | Daily `checkAndRepairQdrantDrift` + `typecheck`, `typecheck:scripts`, frontend `typecheck`/`lint`, `lint:imports`, `check:secrets`, `check:orphans` |

- **Why not Dafny:** Dafny excels at proving pure standalone algorithms line by line, not cross-network SQL/HTTP/container boundaries.
- **Why not Antithesis:** Built for teams writing custom distributed consensus/storage engines from scratch; PostgreSQL, Qdrant, and ArcadeDB already handle internal disk durability. Our seeded 500-step TypeScript fault simulator delivers deterministic chaos testing of Octo's exact sync glue in <1 second with zero external cost.

### 4.4 Web UI Consolidation & Frontend State

- **Dashboard UI consolidation:** Rather than exposing raw ArcadeDB Studio or Qdrant Dashboard ports (and fracturing auth/RLS), we keep database containers internal-only (`octo-internal`) and embed purpose-built views inside Octo's authenticated dashboard:
  - **Built-in Knowledge Graph Explorer (`GraphView.tsx`):** Namespace switcher, KPI summary tiles, interactive SVG visual node-and-edge canvas (pan, zoom, drag, type filters, search, property inspector), schema browser, ledger rebuild trigger, and read-only OpenCypher/SQL/Gremlin console (`_ro`).
  - **Full-Screen Workspaces Directory (`WorkspacesView.tsx`):** Replaces hunting through a 30+ item native `<select>` with a full-screen searchable directory (`⌘K`/`Ctrl+K`, `All` / `Projects` / `Pinned` / `Personal/Guest` tabs, star pinning, card grid vs. compact table, and one-click deep jumps to Overview/Files/Graph/Access).
  - External UIs stay limited to **Phoenix** (traces) and **Umami** (UX analytics), which already have dedicated SSO/project forwarding.
- **Frontend state:** **TanStack Query** (server cache) + **XState v5** (`frontend/src/machines/`: `sessionMachine`, `confirmChallengeMachine`, `mfaEnrollmentMachine`) + planned **TanStack AI** strictly when Octo's built-in assistant chat slice begins.

---

## 5. Risk Register & Mitigations

| Risk | Severity | Mitigation Implemented | Residual Risk / Trigger to Revisit |
| --- | --- | --- | --- |
| **Single-host RAM pressure** (`octo-db` + `octo-qdrant` + `octo-graph` + apps) | High | `octo-qdrant` bounded to `2g` (`on_disk: true`, `int8` quantization; uses ~493 MiB for 136k pts); `octo-graph` bounded to `1g`; Ollama/Phoenix sleep via Sablier | Monitor RAM if vector count passes 1M+ or Phase 2 multi-vector corpus grows large; enable 1-bit binary quantization or move Qdrant to dedicated node if needed |
| **Postgres ↔ Qdrant sync drift or ghost deletes** | High | Postgres canonical truth + live RLS hydration on every query + durable retry jobs + canonical title re-read + daily `checkAndRepairQdrantDrift` + `npm run qdrant:backfill` | Brief temporary staleness for newly ingested docs while Qdrant is restarting (transparently falls back to Postgres hybrid search) |
| **RLS sequential-scan regression on lexical search** | High *(hit & fixed live: 42.5s → 191ms)* | Switched `dbMatchChunksLexicalOnly` to `octo.search_chunks_bm25` + primary-key RLS join; locked with an `EXPLAIN` index-usage regression test in CI (`qdrant-distributed.spec.ts`) | Low; CI fails immediately if any future SQL change reintroduces a full `Seq Scan` |
| **External cold archive privacy vs. indexability** | High | Active files stay server-readable for OCR/embeddings; external Google Drive archives use `OCTOENC1` AES-256-GCM per-workspace derived keys + opaque `<fileId>.octo.enc` names + automatic Drive cleanup on delete | Octo API server remains a trusted compute boundary holding the master envelope key (`OCTO_ARCHIVE_ENCRYPTION_KEY`) |
| **ArcadeDB smaller community vs. Neo4j/Postgres** | Medium | Isolated behind `src/graph/arcadedb-client.ts` + standard OpenCypher API; `ledger` namespace is 100% rebuildable from Postgres | Pin tested ArcadeDB versions (`26.11.1`) and test upgrades in live CI container before promoting |
| **Home GPU inference nodes offline during visual search/ingest** | Medium | Comma-separated failover list (primary GPU host → secondary laptop host); graceful degradation (`multimodalDegraded: true`) to text search on `space: 'both'`; never blocks file upload or text indexing | Visual indexing for newly uploaded images pauses if *both* inference hosts are asleep; retry failed ingest jobs when back online |
| **Phase 2 multi-vector (ColQwen-Omni) compute & VRAM overhead** | Medium | Deferred inference runner to Phase 2 while pre-provisioning Qdrant `multi_vector` (`128d max_sim`) lane; evaluate compact `ColModernVBERT` / 4-bit quantized checkpoints before deploying | Requires dedicated inference budget once multi-vector indexing is turned on for large video/PDF corpora |

---

## 6. Complete End-to-End Build, Verification & Production Rollout Record

### 6.1 Chronological Build & Deployment Log (2026-12-09 – 2026-12-11)

| Milestone | Scope Shipped | Key Engineering Catch / Result |
| --- | --- | --- |
| **1. Encrypted Drive Cold Archives & Retention Fix** (`#150`–`#155`) | `OCTOENC1` AES-256-GCM per-workspace Drive encryption, opaque filenames, transparent on-demand recall, automatic Drive cleanup on delete, retention-timer fix, durable platform positioning in `PROJECT.md` | Confirmed zero-knowledge client lockers break search/OCR; server-side envelope encryption protects external Drive browsing while keeping Octo search & agent recall seamless |
| **2. Scheduled Postgres → Parquet Exports** (`#153`) | `schedule_pg_export`, `list_pg_exports`, `run_pg_export` supporting full-snapshot and incremental watermark-append modes into Zstd Parquet DuckLake datasets | Keeps operational Postgres lean while preserving time-travel analytics in R2 |
| **3. Slice M11: Qdrant 3-Engine Rollout** (`#156`–`#161`) | Zero-dependency `QdrantClient` (`text`, `multimodal`, `multi_vector`), inline + durable retry sync, live RLS hydration, `octo-qdrant` (`v1.20.3`, internal-only), `npm run qdrant:backfill` | **Live performance catch:** Discovered a 42.5s `Seq Scan` under `octo_app` RLS in lexical fallback; fixed via `octo.search_chunks_bm25` + PK join, cutting largest-workspace hybrid search from **43.4s → 191ms (227× speedup)** |
| **4. Formal Verification Craft Stack** (`#162`–`#163`) | Slice M11 PDD/SDD, `QdrantSyncIsolation.qnt` (4 safe invariants + 3 negative controls), metamorphic suite (`M11-MR-1`..`M11-MR-5`), hidden holdouts (`M11-H1`..`M11-H6`) | **Formal proof catch:** Caught out-of-order stale rename retry bug while modeling Quint; fixed `runQdrantSyncJob` to re-read canonical live titles from Postgres |
| **5. 4-Track Upgrade Plan** (`#164`–`#167`) | **Track 1:** Live Qdrant CI container + distributed E2E + `EXPLAIN` index guard + 500-step deterministic fault simulator + daily `qdrant:drift` auto-repair + hygiene gates. **Track 2:** `XState v5` frontend machines (`sessionMachine`, `confirmChallengeMachine`, `mfaEnrollmentMachine`) + unit tests. **Tracks 3–4:** Updated MCP `guide` topics, `DECISION_LOG.md`, `ARCHITECTURE.md`, `PROJECT.md`, `README.md`, `UI_DIRECTION.md`, `consuming-octo.md` | Live server drift audit across **all 34 active workspaces**: **0 drifted workspaces, 0 missing chunks, 0 orphaned points, 0 dead-workspace points** |
| **6. Built-In Graph View & Full-Screen Workspaces Directory** (`#168`–`#169`) | `frontend/src/lib/graph-layout.ts`, `frontend/src/views/GraphView.tsx`, `frontend/src/views/WorkspacesView.tsx`, `AppShell.tsx` (`⌘K` / `All (N)` button), `Index.tsx`, unit tests (`tests/unit/graph-layout.test.ts`) | Verified live in production web bundle; full CI pipeline passed all gates green in ~8 minutes |

### 6.2 End-to-End Verification Checklist (All Passed)

- **Formal Verification:** TLA+ (TLC) models + 30/30 Quint multi-component checks (positive invariants + negative controls).
- **Static & Hygiene Gates:** Python Ruff lint/format + type check, JSON contract integrity, Node TypeScript typecheck, operator scripts TypeScript check (`typecheck:scripts`), frontend TypeScript + ESLint, secret-leak scan (`check:secrets`), orphan-module scan (`check:orphans`), and `dependency-cruiser` import boundary check (`lint:imports`).
- **Automated Test Suites:** Vitest unit tests, metamorphic search suite, 500-step deterministic fault-injection simulator + Quint trace parity, XState v5 workflow machine tests, graph-layout tests, migration idempotency, key-scope isolation fence, provisioned-database isolation, workspace SQL surface, DuckLake analytics verification, live 3-container (Postgres + ArcadeDB + Qdrant) E2E + `EXPLAIN` query-plan guard, Playwright browser & multimodal vision QA, and pinned downstream adopter/adapter checks.
- **Live Production Verification:**
  - **Health:** PostgreSQL, Cloudflare R2, DuckDB analytics, ArcadeDB graph, and Qdrant (`octo_chunks_v1`, **136,835 points**, ~493 MiB RAM, zero published host ports) all healthy.
  - **Drift Audit:** `qdrant:drift --repair` across all **34 live workspaces** → **0 drift**.
  - **Live Multimodal Visual Search:** Generated test PNG image → embedded via live `Qwen3-VL-Embedding-2B` (1024d) → synced to Qdrant `multimodal` space → queried by natural-language description under live RLS → exact image chunk returned (`modality: "image"`, similarity `0.692`, search `23ms`) → cleanly deleted afterward. Warm inference verified on both primary GPU node (`404ms`) and failover node (`520ms`).
  - **Live Dashboard:** Verified production frontend bundle serves both the new **Graph** view (`OpenCypher` / visual canvas) and **Full-Screen Workspaces** directory (`Pinned` / `⌘K` / table & grid views).
