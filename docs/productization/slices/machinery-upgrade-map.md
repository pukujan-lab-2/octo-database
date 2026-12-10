# Octo DB Machinery Upgrade — Agile Vertical Slice Map

**Status:** Completed & live on `production` (`da2f631`, 2026-12-10) — Slices **M1, M2, M4, M5, M6, M7, M8, M9, M10A, M10B, M11**, encrypted Google Drive cold archive (`#152`), and scheduled Postgres → Parquet exports (`#153`) shipped, holdout-verified, and deployed to `octo-vps`; **M3** skipped by owner decision. See initial M1–M5 research & metrics in [2026-12-05-machinery-upgrade-decisions-and-metrics.md](../../research/2026-12-05-machinery-upgrade-decisions-and-metrics.md).  
**Architectural Principle:** *"Octo is supposed to provide machinery, not limit other apps on how they should work."*  
**Storage Topology (3-Engine Architecture — Locked by Owner, 2026-12-10):**
- **PostgreSQL 16 (`octo-db`):** Canonical single source of truth (control plane, per-workspace SQL databases `octo_ws_*`, documents/chunks/metadata, live RLS, Vault, durable job queue, DuckLake analytics snapshots, and automatic hybrid search fallback when `OCTO_QDRANT_URL` is unset).
- **Qdrant (`octo-qdrant`, Apache 2.0):** Dedicated AI search & multi-vector engine (`qdrant/qdrant:v1.20.3`, internal network only) holding rebuildable derived vector spaces (`text`, `multimodal`, and Phase-2 `multi_vector` MaxSim) with disk-backed storage, `int8` scalar quantization, and `is_tenant: true` `workspace_id` payload fencing.
- **ArcadeDB (`octo-graph`, Apache 2.0):** Replaces FalkorDB (`SSPLv1/AGPLv3`). Owns native O(1) multi-hop property graphs, OpenCypher/SQL/Gremlin, and graph algorithms inside per-workspace + per-namespace isolated ArcadeDB databases with per-DB `_ro`/`_rw` users.
- **Embedding & Multimodal Policy:** Model-agnostic via env; keep fast `qwen3-embedding:0.6b` (native 1024d) as default CPU text embedder (avoiding `pplx-embed`'s ~7× bidirectional indexing slowdown on CPU), with optional dual-space `multimodal` embedding (`Qwen3-VL-Embedding-2B`, MRL 1024d) + signed visual media handles so calling agents do multimodal reasoning over real pixels/clips.
- **Derived-Index Pruning Policy (Owner Direction):** Derived RAG embeddings (`octo.embeddings`) and FalkorDB projections are 100% rebuildable from canonical `octo.chunks` / `octo.epistemic_*` rows. Prune old 512d vectors cleanly instead of carrying dual-width legacy compatibility.

---

## Ordered Agile Slices (Execute Sequentially, Not Waterfall)

| Order | Slice | Status | Core User Job | Main Dependency | Target Robustness | Packet |
| --- | --- | --- | --- | --- | --- | --- |
| **M1** | **ParadeDB + VectorChord PG16 & RAG v2 (`halfvec(1024)`)** | **Shipped** (`#118`, `#119`) | Ingest & query documents scoped by app-defined collections, structured metadata filters, similarity/score thresholds, batch ingest, and dual text/multimodal spaces on 1024d VectorChord RaBitQ + ParadeDB BM25. | Existing PG16 `octo-db` (`#36`, `#48`) | Level 2 (6/6 holdouts PASS) | [M1 Packet](m1-rag-v2-paradedb-vectorchord.md) |
| **M2** | **ArcadeDB Graph Machinery (Replaces FalkorDB)** | **Shipped** (`#120`, `#121`, `#122`) | Provision isolated per-workspace/per-namespace ArcadeDB databases with `_ro`/`_rw` credentials, write & traverse app-owned schemas (direct typed entity-to-entity edges, 4+ hops, graph algos), and isolate `/api/graph/project` in `__ledger`. | Existing auth/key plane (`#19`, `#77`) | Level 2 (4/4 holdouts PASS) | [M2 Packet](m2-arcadedb-graph-machinery.md) |
| **M3** | **Composable, Schema-Extensible Bitemporal Ledger** | **Skipped** *(owner decision)* | Deferred — adopter apps already own isolated Postgres 16 DBs + ArcadeDB namespaces and can model custom bitemporal tables directly without duplicating `/api/epistemic/*`. | Existing Slice 9 RLS & `octo.epistemic_*` (`#114`) | N/A | [M3 Packet](m3-composable-bitemporal-ledger.md) |
| **M4** | **Multimodal Retrieval-to-Reasoning Loop & Live Cutover** | **Shipped** (`#123`, `#124`) | Index & retrieve visual/audio/video/PDF-page assets across `text` + `multimodal` spaces (`Qwen3-VL-Embedding-2B` + optional visual reranker), return `files`-scoped `keyId`-bound signed media handles for agent reasoning, run live 1024d backfill, and back up ArcadeDB online. | M1 + M2 merged (`#41`) | Level 2 (2/2 holdouts PASS) | [M4 Packet](m4-multimodal-reasoning-cutover.md) |
| **M5** | **Quint Multi-Component Formal Verification** | **Shipped** (`#125`) | Verify cross-component invariants (ArcadeDB tenancy/projection, signed media API-key revocation & GPU failover, RAG dual-space rebuild & pre-limit filter recall) with safe + negative controls in CI `gates.yml`. | M1, M2, M4 merged | 18/18 checks PASS | [Quint README](../../../verification/quint/README.md) |
| **M6** | **File Data Plane (Zstd L3, SHA-256, Presigned R2, Parquet Zstd)** | **Shipped** (`#133`, `#134`, `#135`) | Native Node 22 Zstd L3 selective compression, real SHA-256 `content_hash`, direct presigned R2 uploads (`/uploads/init` + `/complete`), gallery Zstd routing, explicit DuckDB Parquet Zstd, and `FileDataPlaneCompression.qnt`. | M1–M5 live | Level 2 (4/4 holdouts PASS) | [M6 Packet](m6-file-data-plane-r2.md) |
| **M7** | **Unified `file_variants` & Opt-In Media Transcoding** | **Shipped** (`#136`) | Unified `octo.file_variants` (RLS + `tenant_scope_fence`) + opt-in, OFF-by-default (`OCTO_VIDEO_TRANSCODE_ENABLED=false`) CPU-capped FFmpeg/Sharp/QPDF optimization (`web_1080p`, `web_720p`, `web_opus`, `web_webp` + EXIF strip, `pdf_optimized`) + remote offload hook. | M6 live | Level 2 (3/3 holdouts PASS) | [M7 Packet](m7-file-variants-media-transcode.md) |
| **M8** | **R2 `STANDARD_IA` Cold Tiering & Cold-Aware Multimodal RAG** | **Shipped** (`#137`, `#138`) | `POST /api/files/:id/tier` (`STANDARD` ↔ `STANDARD_IA`, `128 KiB` min size, idempotent same-tier short-circuit) + cold-aware multimodal RAG (`storageTier` annotation, transparent IA rehydration, `last_accessed_at` touch); Google Drive archival stays untouched & disabled. | M6, M7 merged | Level 2 (3/3 holdouts PASS) | [M8 Packet](m8-r2-ia-cold-tiering.md) |
| **M9** | **DuckLake ACID Snapshots, Time-Travel & Compaction** | **Shipped** (`#139`, `#140`) | `octo.analytics_snapshots` (RLS + `tenant_scope_fence` + `SELECT ... FOR UPDATE`), `GET .../snapshots`, time-travel queries (`snapshotId`/`snapshotSeq`), and Parquet+Zstd small-file compaction (`POST .../compact`, `409 SNAPSHOT_CONFLICT`, orphan cleanup). | M6 merged | Level 2 (3/3 holdouts PASS) | [M9 Packet](m9-ducklake-snapshots-compaction.md) |
| **M10A** | **Stateless Multi-Instance & Product/Fleet Ownership Boundary** | **Shipped** (`#141`, `server-management#222`) | Postgres-backed confirm challenges/windows (`octo.confirm_challenges`, `octo.confirm_windows`), strict OAuth `members` scope, `OCTO_ROLE=api\|worker\|all`, and durable open-source vs. private fleet ownership boundary in both repos. | M9 merged | Level 2 (3/3 holdouts PASS) | [ARCHITECTURE.md](../../ARCHITECTURE.md) |
| **M10B** | **Thin MCP, Surface Scoping & Cold-Start Agent Eval Suite** | **Shipped** (`#142`, `#144`, `#145`) | `/mcp?mode=thin` (94.24% schema reduction, `search_tools` with `blockedMatches`, `call_tool`), `/mcp?surfaces=...`, `whoami` workspace-scoped `limitations`, `upsert_graph` edge examples, self-correcting error copy, and Promptfoo + OTLP/Phoenix cold-start eval suite (`15` cases; live verified on `flash_lite`, Mistral, and Luna). | M10A merged | Level 2 (3/3 holdouts + live blind test PASS) | [Eval README](../../../evals/mcp-cold-start/README.md) |
| **M11** | **Qdrant Dedicated AI Search Backend (3-Engine Architecture)** | **Shipped** (`#156`–`#161`) | Internal-only Qdrant (`qdrant/qdrant:v1.20.3`) with named `text` / `multimodal` / `multi_vector` (`max_sim`) spaces, disk-backed `int8` quantization, `is_tenant: true` fencing, durable Postgres retry jobs with canonical re-read convergence, live RLS hydration, seamless Postgres fallback, `npm run qdrant:backfill` (136k chunks in 85.7s), and `QdrantSyncIsolation.qnt`. | M1, M4, M5 live | Level 2 (Quint + Metamorphic + 6/6 holdouts PASS) | [M11 Packet](m11-qdrant-dedicated-ai-search.md) |

---

## Agile Feedback Gate Between Slices

Do **not** waterfall M1–M4 in one mega-PR. After each slice merges via `gates`:
1. Run the slice's **public TDD + metamorphic evals** in CI.
2. Run the slice's **hidden holdout suite** (stored outside `octo-database`, invisible to the implementing agent).
3. Exercise one real adopter workflow (starting with `pukujan-lab-2/command-center`) and capture any friction or schema corrections before unlocking the next slice.

---

## Notes on Existing Candidate PRs

- **PR #116** (`feat/paradedb-vectorchord-rag-v2`) was drafted before the owner locked the decision to **prune legacy 512d vectors and move cleanly to `halfvec(1024)`**. When Hydrogen executes **M1**, update/supersede PR #116 so `octo.embeddings.embedding` moves cleanly to `halfvec(1024)` (`DEFAULT_EMBEDDING_DIMENSIONS = 1024`) and all M1 TDD + metamorphic invariants pass.

---

## Hydrogen Work-Order Execution Rule

Each slice packet below ends with a self-contained **Hydrogen Work Order** following `SLICE_CONTRACT.md`:
- Hydrogen implements strictly within the locked slice's `In scope`, `SDD`, and allowed file boundaries.
- Hydrogen must pass `npm run typecheck`, `npm run lint:imports`, `npm test`, and the slice's Playwright E2E + metamorphic specs, then arm `gh pr merge <n> --auto --squash`.
- Hidden holdouts are run **after** Hydrogen opens the PR by the owner/verifier—Hydrogen never edits or peeks at the holdout suite.
