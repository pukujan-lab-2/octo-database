# Octo DB Machinery Upgrade — Before/After Research, Architecture Decisions & Metrics

**Date:** 2026-12-05  
**Scope:** PRs `#117`–`#125` (`5715da7..fdcb53f` on `main`)  
**Guiding Principle:** *"Octo is supposed to provide machinery, not limit other apps on how they should work."* — open-source forever, serving both open-source and closed-source adopter apps cleanly over HTTP, MCP, and SQL.

---

## 1. Executive Before / After Comparison

| Layer | Before (`5715da7`) | After (`fdcb53f`) | PRs |
| --- | --- | --- | --- |
| **PostgreSQL engine (`octo-db`)** | PG16 + `pgvector` only (`hnsw`) | **PG16 + ParadeDB (`pg_search` BM25) + VectorChord (`vchord` RaBitQ) + `pgvector`** (`shared_preload_libraries=pg_search,vchord`), zero `pg_upgrade`, graceful `tsvector`/`hnsw` fallback on stock PG16 | `#118`, `#119` |
| **Vector width & storage** | Truncated `halfvec(512)` (MRL loss) | Native **`halfvec(1024)`** (pruned derived 512d embeddings; direct in-place rebuild from canonical `octo.chunks`) | `#118` |
| **Lexical search** | Postgres `ts_rank` (`tsvector`) only | **ParadeDB BM25 (`pg_search`)** with `paradedb` `search_path` resolution + pre-limit filtered FTS fallback across `all`/`few`/`many` modes | `#118`, `#119` |
| **RAG API (`POST /api/rag/*`)** | Flat workspace docs, no collections, no metadata filters, no batch ingest, no bulk delete | Collections (`UNIQUE (workspace_id, collection, title)`), `externalId` upsert, JSONB `metadata` operators (`eq`, `$in`, `$ne`, `$gt`/`$gte`/`$lt`/`$lte`, `$exists`), batch ingest (1–100), keyset pagination, guarded bulk delete (`admin+` & `delete` scope), dual-space (`text` / `multimodal` / `both`), `minSimilarity` / `minRerankScore` thresholds | `#118` |
| **Graph engine (`octo-graph`)** | **FalkorDB 6.0.1** (`SSPLv1`/`AGPLv3`), single `requirepass`, read-only `GRAPH.RO_QUERY`, ledger-only destroy-and-rebuild projection | **ArcadeDB 26.11.1 (Apache 2.0)**, server-derived `octo_ws_<uuid_hex>__<namespace>` isolated DBs, encrypted per-DB `_ro`/`_rw` users under RLS + `tenant_scope_fence`, read/write OpenCypher + SQL + Gremlin, structured batch upsert, schema introspection, reserved `ledger` namespace | `#120`, `#121`, `#122` |
| **Multimodal retrieval & media** | Text/OCR-only RAG; signed media URLs did not bind issuing API `keyId` | Dual-space `multimodal` indexing (`image/*` + PDF rendered pages via `OCTO_MULTIMODAL_EMBEDDING_URL` comma failover), `OCTO_MULTIMODAL_RERANK_URL` failover, `files`-scope enforcement on `includeMediaUrls: true`, HMAC-bound `keyId` + live `octo.api_keys` revocation/scope check on `GET /api/files/content`, graceful `multimodalDegraded: true` fallback | `#123`, `#124` |
| **Backups** | Postgres control DB only | Postgres + ArcadeDB online `BACKUP DATABASE` (`src/backup/arcadedb.ts`, `scripts/octo-backup.ts --arcadedb`, `deploy/mac/backup.sh`) | `#123` |
| **Formal verification** | 5 single-component TLA+ models (`verification/tla/`, 16 TLC checks) | 5 TLA+ models **preserved untouched** + **3 multi-component Quint specs** (`verification/quint/`, 18 seeded checks: 13 safe invariants + 5 negative controls) in CI `gates.yml` | `#125` |
| **MCP tool surface** | 43 tools | **49 tools** (added `execute_graph`, `upsert_graph`, `graph_schema`, `graph_namespaces`, plus RAG v2 filter/collection/multimodal parameters) | `#118`, `#120`, `#123` |

---

## 2. Architecture Decisions & Research Rationale

### Decision 1 — PG16 ParadeDB (`pg_search`) + VectorChord (`vchord`) + `halfvec(1024)` (Slice M1)
- **Target host budget (`octo-vps`, OVH SYS-1):** 32 GB ECC RAM, Xeon E-2136 (6c/12t AVX2), 2×512 GB NVMe RAID 1, single PG16 container (`mem_limit: 12g`, `shared_buffers: 3GB`).
- **Why PG16 (not PG17/PG18):** Existing production `octo-db-data` volume mounts directly with zero `pg_upgrade` downtime. Both `paradedb/paradedb:latest-pg16` and `postgresql-16-vchord` ship native PG16 `amd64`/`arm64` packages.
- **Why `halfvec(1024)` + VectorChord RaBitQ over `halfvec(512)` or 1-bit binary-only:**
  - Storage footprint: `halfvec(1024)` uses `2,048 bytes` per vector (vs `4,096 bytes` fp32), and VectorChord RaBitQ (`vchordrq`) compresses index residency ~4×–8× vs plain HNSW while preserving full native 1024d recall without 512d MRL truncation loss.
  - Because `octo.embeddings` is 100% derived from canonical `octo.chunks.content`, **pruning derived 512d embeddings** (`TRUNCATE octo.embeddings` → `halfvec(1024)` + direct in-place `npm run reembed`) eliminated permanent dual-width schema complexity and zero-downtime migration hacks.
- **Why keep `qwen3-embedding:0.6b` as default CPU text embedder (not `pplx-embed`):**
  - Octo remains model-agnostic via `OCTO_EMBEDDING_*`, but keeping `qwen3-embedding:0.6b` (native 1024d) as the default avoids `pplx-embed`'s ~7× bidirectional indexing slowdown on CPU-only `octo-embed`.
- **Why ParadeDB BM25 with filtered FTS fallback:**
  - `pg_search` delivers true BM25 lexical scoring (IDF + document-length normalization) inside Postgres with zero extra search daemon. Keeping a pre-limit filtered `content_tsv` fallback guarantees CI runs cleanly on stock `pgvector/pgvector:pg16` and guarantees `'many'`-mode queries (`>= 2,000` filtered chunks) never suffer post-limit truncation starvation.

### Decision 2 — Replace FalkorDB with ArcadeDB (Apache 2.0) (Slice M2)
| Criterion | FalkorDB (Before) | Neo4j Community | Apache AGE | **ArcadeDB (Chosen)** |
| --- | --- | --- | --- | --- |
| **License** | SSPLv1 / AGPLv3 | GPLv3 (no multi-DB) | Apache 2.0 | **Apache 2.0** |
| **Multi-workspace DB isolation** | None (single `requirepass`) | Enterprise-only | Schema-level in PG | **Native multi-DB + per-DB `_ro`/`_rw` users** |
| **Query languages** | Cypher subset (`GRAPH.RO_QUERY` only) | Cypher | Cypher subset over PG tables | **OpenCypher + SQL + Gremlin** |
| **4–10+ hop traversal** | Matrix/sparse | Native O(1) | PG joins (slow at 4+ hops) | **Native O(1) index-free adjacency** |
| **Container footprint on 32 GB VPS** | ~1 GB | Heavy JVM | Shared PG RAM | **Bounded JVM (`mem_limit: 1g`, `-Xmx768m`), internal-only** |

- **Licensing clarity:** `octo-database` stays open-source forever under Apache 2.0, and closed-source adopter apps calling Octo over HTTP/MCP/SQL remain cleanly decoupled with zero copyleft/SSPL friction.
- **Zero projection clobbering:** Epistemic ledger projections are isolated into the reserved `ledger` namespace (`octo_ws_<uuid_hex>__ledger`); `/api/graph/execute` and `/api/graph/upsert` refuse `namespace: 'ledger'` (`400 RESERVED_NAMESPACE`), and `POST /api/graph/project` never touches app-owned namespaces (`default`, `code`, `editorial`, ...).

### Decision 3 — Skip Generic `/api/ledger/*` (Slice M3)
- **Evaluated:** Adding 4 generic bitemporal ledger tables (`octo.ledger_*`) and 7 HTTP routes alongside `/api/epistemic/*`.
- **Decision (Owner-directed):** **Skipped.** Every workspace already owns an isolated Postgres 16 database (`POST /api/workspaces/:id/query`) plus isolated ArcadeDB namespaces and RAG v2 collections. Adopter apps that want custom bitemporal schemas can define their own tables directly inside their workspace database instead of adding permanent generic CRUD surface area to Octo's control plane. Existing `/api/epistemic/*` remains intact.

### Decision 4 — Multimodal Retrieval-to-Reasoning Without In-API LLMs (Slice M4)
- **Pattern:** Octo handles indexing (`embedding_space = 'multimodal'`, 1024d MRL via `Qwen3-VL-Embedding-2B`), optional visual reranking (`OCTO_MULTIMODAL_RERANK_URL`), and scoped signed byte delivery (`mediaUrl` + `locator`), while the calling agent/app performs multimodal reasoning over real pixels/clips.
- **Measured resilience (live loopback verification):**
  - Multi-endpoint failover (`127.0.0.1:1/v1` refused → healthy secondary): **25 ms** for PNG & PDF multimodal ingest.
  - Hanging blackhole primary timeout failover (`timeoutMs = 300`): **313 ms** to healthy secondary.
  - Total multimodal outage: `space: 'both'` degrades cleanly (`200`, `multimodalDegraded: true`, valid `text` matches); `space: 'multimodal'` fails closed (`503`); file uploads and `text`-space indexing remain unaffected.
- **Security boundary:** `includeMediaUrls: true` requires **both** `read` and `files` scopes checked before provider/DB access; signed URLs bind DB-backed API `keyId` into the HMAC-SHA256 payload and re-verify `octo.api_keys` live on every `GET /api/files/content` fetch.

### Decision 5 — Quint Multi-Component Formal Verification Alongside TLA+ (PR #125)
| Tool | Engine | Decision for Octo |
| --- | --- | --- |
| **Quint (`@informalsystems/quint`)** | Seeded simulator (Node 22) + Apalache SMT (Java 21) + ITF trace export | **Adopted (`verification/quint/`):** typed TS-like syntax, composable multi-component modules, zero new CI runtimes (Node 22 + Java 21 already in `gates.yml`), deterministic **18.8 s** CI run |
| **TLA+ / TLC** | Exhaustive explicit-state BFS | **Kept untouched (`verification/tla/`):** 5 existing specs (16 checks) continue running in `gates.yml` |
| **FizzBee** | Exhaustive BFS (Python/Starlark) | Runner-up; smaller ecosystem, no TLA+/Apalache/ITF interop |
| **Alloy 6** | SAT relational/LTL | Great for RBAC lattices, awkward for async failover/RPC protocols |
| **P / Stateright** | `.NET` / Rust | Rejected: foreign toolchains for a Node/TS + Python repo |

---

## 3. Delivery, Quality & Hidden-Holdout Metrics

### Codebase & PR Delivery (`5715da7..fdcb53f`)
- **Total merged PRs:** `9` (`#117`–`#125`), all merged via squash auto-merge after full CI `gates` green (`#116` closed/superseded after locking `halfvec(1024)` pruning).
- **Net diff across `main`:** `73 files changed, +13,410 insertions, -1,044 deletions`.
- **Architecture hygiene (`npm run lint:imports`):** `148 modules, 417 dependencies cruised, 0 violations`.
- **Static & automated gate inventory on `main` (`fdcb53f`):**
  - TypeScript (`npm run typecheck`): `0` errors
  - Vitest unit/metamorphic/integration suite: `897+` tests (non-socket local) + full suite in CI
  - Python contract & integrity suite: `19` JSON contracts, `138` unit tests, Ruff + Mypy clean
  - Playwright E2E + live PG16 + live ArcadeDB `26.11.1`: `689+` tests (including `route-isolation.spec.ts`, `verify-key-scope-fence.ts`, and `migrate.sh` idempotency)
  - TLA+ (TLC): `16/16` expected exit codes (safe + negative controls)
  - Quint (`npm run verify:quint`): `18/18` expected exit codes (`3` typechecks, `3` trace suites, `13` safe invariants `exit 0`, `5` negative controls `exit 1`) in **`18.8 s`**

### Builder vs. Isolated Hidden-Holdout Effectiveness (Key Process Metric)
Each slice was implemented by an isolated Builder agent seeing **only** the public packet (`docs/productization/slices/*.md`) and CI `gates`, then audited independently by a separate Verifier running hidden adversarial holdouts (`M1-H1..H6`, `M2-H1..H4`, `M4-H1..H2`) stored strictly outside the repository:

| Slice | Initial PR Passed Public CI `gates`? | Hidden Holdouts Run | Real Production Bugs Caught *After* Green CI | Follow-up Fix PRs | Final Holdout Verdict |
| --- | --- | --- | --- | --- | --- |
| **M1** (`#118`) | Yes (1st run) | `6` (`M1-H1`..`H6`) | **2** (`paradedb` omitted from `search_path` on ParadeDB clusters; unfiltered `LIMIT 80` BM25 starvation in `'many'` mode) | `#119` | **6/6 PASS** |
| **M2** (`#120`) | Yes (2nd run, live ArcadeDB) | `4` (`M2-H1`..`H4`) | **2** (+1 residual) (comment-before-string regex bypass in read-only guard; `?namespace=` coercion to `'default'`; Cypher `--` undirected pattern edge case) | `#121`, `#122` | **4/4 PASS** |
| **M4** (`#123`) | Yes (1st run) | `2` (`M4-H1`..`H2`) | **1** (signed `mediaUrl` not invalidated on API-key revocation, `'files'` scope removal, or expiry) | `#124` | **2/2 PASS** |
| **Total** | **3/3 green in CI** | **12 holdouts** | **5 real defects caught post-CI (100% of slices)** | **4 surgical fix PRs** | **12/12 PASS** |

**Takeaway:** Public CI `gates` caught integration, migration, RLS, and ArcadeDB protocol issues immediately, while the isolated Hidden Holdout loop caught **5 subtle security/engine/dialect defects across 100% of implemented slices** (3 of which were engine-specific or security-revocation gaps invisible to standard happy-path tests). Encoding those exact failure modes as Quint negative controls (`#125`) permanently pins them against regression.
