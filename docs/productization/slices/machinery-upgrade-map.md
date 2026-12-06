# Octo DB Machinery Upgrade — Agile Vertical Slice Map

**Status:** Completed on `main` (`fdcb53f`, 2026-12-05) — M1, M2, M4, and Quint verification shipped & holdout-verified; M3 skipped by owner decision. See full before/after research & metrics in [2026-12-05-machinery-upgrade-decisions-and-metrics.md](../../research/2026-12-05-machinery-upgrade-decisions-and-metrics.md).  
**Architectural Principle:** *"Octo is supposed to provide machinery, not limit other apps on how they should work."*  
**Storage Topology (Locked by Owner, 2026-12-05):**
- **PostgreSQL 16 (`octo-db`):** Upgraded to **ParadeDB (`pg_search` BM25) + VectorChord (`vchord` RaBitQ) + `pgvector` (`halfvec(1024)`)**. Owns control plane, per-workspace SQL databases (`octo_ws_*`), RAG v2 (hybrid BM25 + 1024d RaBitQ vectors), and composable bitemporal ledger primitives.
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
