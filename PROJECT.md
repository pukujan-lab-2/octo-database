# Octo — Project Contract

<!-- continuity:project {"id":"octo-database","protocol_version":"0.1.0-draft","schema":"project-continuity.project.v1","title":"Octo"} -->

## Main goal

Build a reusable self-hosted workspace data platform where people, applications, and scoped agents can keep important state durable, remotely accessible, and reconstructible without depending on one local machine.

Octo provides one workspace-oriented capability API over mature databases, storage systems, analytics engines, and external authorities. It should glue existing systems together rather than rebuild weaker copies of them.

## What Octo provides today

A project keeps its data in an Octo **workspace**. A person signs in with Google (or as a guest), creates a workspace, and gets a key. Their app talks to the workspace over HTTP, their agents talk to it over MCP, and their own code can run SQL against the workspace's own Postgres database. Everyone goes through the same authorization path. [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) explains how each piece works; [`docs/consuming-octo.md`](docs/consuming-octo.md) is the guide for another repository adopting Octo.

What a workspace can use, all optional:

| Capability | What it is | Built on |
|---|---|---|
| Workspace database | One Postgres database per workspace with its own login role; SQL over HTTP or MCP | Postgres 16 + ParadeDB (`pg_search` BM25) + VectorChord (`vchord` RaBitQ) + `pgvector` |
| Files | Inline & presigned uploads, Zstd L3 compression, SHA-256 checksums, derived variants, publishing, encrypted cold archive & automatic on-demand recall | Cloudflare R2, encrypted Google Drive cold archive (`OCTOENC1` AES-256-GCM), optional R2 `STANDARD_IA` |
| Document & visual search (RAG v2) | Ingest text, PDFs (OCR + number guard), and images; collection/metadata-filtered hybrid search, dual text/multimodal & multi-vector spaces (ready for ColModernVBERT / ColQwen-Omni), reranking, signed media handles | Qdrant (dedicated vector/multi-vector/hybrid search, rebuildable from Postgres) + Postgres canonical chunks & live permission checks (with automatic Postgres hybrid fallback when Qdrant is unset) |
| Knowledge ledger and graph | Append-only bitemporal claims, evidence and beliefs; isolated per-workspace, per-namespace app graphs + rebuildable `ledger` projection | Postgres (canonical), ArcadeDB 26.11.1 (Apache 2.0) |
| Analytics (DuckLake) | Register Zstd Parquet datasets, scheduled & on-demand Postgres → Parquet exports (snapshot or incremental watermark append), DuckLake ACID snapshots & time travel, small-file compaction, saved & scheduled DuckDB SQL specs writing rollups back to Postgres | DuckDB over Parquet in R2 + Postgres snapshot catalog |
| Agent traces & evals | Send OTLP spans, read spans/traces/annotations, run workspace-fenced Phoenix datasets & experiments | Phoenix |
| UX analytics | One website per workspace with replays and heatmaps; members become team users | Umami |
| Vault | Store secrets; agents use them through a secret-scrubbing relay without ever seeing them | AES-256-GCM in Postgres |
| MCP | 52 tools over Streamable HTTP (`/mcp`, `/mcp?mode=thin` 5-tool progressive discovery, `/mcp?surfaces=...`) and stdio, capability-filtered per token | MCP Streamable HTTP and stdio |

**Who uses it:**

- **People** sign in with Google, or as a guest with a sandbox workspace. A browser session is a short-lived signed token.
- **Agents and apps** use API keys (`read`, `write`, `files`, `delete` scopes; account-wide or pinned to one workspace) or MCP OAuth tokens bound to one workspace. An agent is not a separate account: it acts with a credential that belongs to a person.
- **Other repositories** adopt Octo over its public surfaces and never change this repository (see AGENTS.md, "Adopters do not modify this repository").

**Where it runs:** production is the `production` branch, deployed by Komodo on the always-on VPS when that branch moves (see [`docs/self-hosting.md`](docs/self-hosting.md) and `pukujan-lab-2/server-management` `vps/PLAN.md`). Heavy AI models (PDF reader, reranker) run on demand on other machines and are reached over Tailscale.

Deep administration stays in mature tools: Postgres clients for databases, Phoenix for traces, Umami for UX analytics, Komodo for deploys.

## Active indexed platform — NOT zero-knowledge blind file storage

**Architectural decision (locked by owner, 2026-12-09):** Octo is an **active indexed data and AI platform**, not a zero-knowledge blind file locker.

- **Why Octo does NOT use client-side zero-knowledge encryption:** Octo's core value is actively reading, indexing, and serving workspace data — running PDF OCR with table preservation and number verification, chunking text, building hybrid Tantivy BM25 + 1024d RaBitQ vector indexes, generating visual/multimodal embeddings, and rendering thumbnails/media variants. Client-side zero-knowledge encryption would make every one of those features impossible.
- **How external cold archives (Google Drive) stay blind anyway:** Because cold archives land in an external consumer/cloud Drive folder, Octo encrypts every archived object **server-side** before uploading to Google Drive (`OCTOENC1` AES-256-GCM with a per-workspace derived key and `workspaceId:fileId` authenticated data) under an opaque `<fileId>.octo.enc` filename (`application/octet-stream`). Browsing Google Drive directly never reveals real filenames, photos, or PDFs; authorized Octo users and agents still retrieve archived files transparently on demand (Octo fetches, decrypts, verifies SHA-256, and restores back to R2), and deleting a file in Octo automatically deletes its encrypted Google Drive copy.
- **Parquet analytics vs. file archival:** DuckLake Parquet datasets remain directly queryable in R2 for DuckDB scans and are **not** archived into Google Drive; Google Drive archival applies to uploaded workspace files (triggered manually or by a workspace's `retentionDays` policy).

## 3-Engine Data Architecture — Postgres + Qdrant + ArcadeDB

**Architectural decision (locked by owner, 2026-12-10):** Octo separates its core data plane into **three purpose-built engines** with strict ownership boundaries so we can experiment rapidly with state-of-the-art AI retrieval models (including multi-vector visual PDFs and omnimodal audio/video models) without ever putting core durability or Postgres upgrades at risk:

1. **PostgreSQL — Single Source of Truth (Canonical State):**
   - Owns all durable state: workspaces, principals, permissions/RLS, Vault secrets, file metadata, canonical documents and chunk text (`octo.documents`, `octo.chunks`), durable background job queue (`octo.jobs`), DuckLake analytics snapshots, per-workspace SQL databases, and the canonical bitemporal epistemic ledger.
   - Moving primary vector/multi-vector search to Qdrant allows `octo-db` to stay simple and eventually graduate back to stock official PostgreSQL without waiting on custom search extensions.
2. **Qdrant — Dedicated AI Search & Multi-Vector Engine (Rebuildable Derived Index):**
   - Owns high-speed dense, hybrid, and multi-vector search (`text`, `multimodal`, and `multi_vector` / omnimodal named spaces with RaBitQ/TurboQuant compression, MUVERA, and tenant-aware payload indexes) so Octo can adopt new embedding architectures (e.g. ColModernVBERT, ColQwen3.5, ColQwen-Omni) without Postgres schema churn.
   - **Strict security & sync invariants:** Qdrant is **never** the source of truth and is **never** trusted alone for authorization. Every point carries a tenant-indexed `workspace_id` filter, every search hydrates canonical text/metadata/media links from Postgres under live RLS and ignores deleted rows (eliminating ghost-delete or permission-leak bugs), and all document/workspace mutations sync via Octo's durable Postgres job queue (`qdrant_sync_*`) plus a one-command full Postgres → Qdrant rebuilder.
   - **Zero-downtime fallback:** When `OCTO_QDRANT_URL` is unset (CI, local dev, or minimal installs), Octo transparently serves hybrid search directly from Postgres.
3. **ArcadeDB (Apache 2.0) — Dedicated Multi-Hop Graph Engine:**
   - Stays as Octo's dedicated, disk-backed, standard OpenCypher property graph engine with isolated per-workspace, per-namespace databases (`octo_ws_<uuid_hex>__<namespace>`) and zero enterprise license paywalls. Qdrant does not perform graph traversal; ArcadeDB serves multi-hop project graphs and the rebuildable `ledger` projection.
4. **Distributed Verification & Drift Standard (locked 2026-12-10):**
   - Multi-engine boundaries are verified continuously across four layers: **Quint & TLA+ formal models** (`verification/quint/`, `verification/tla/`), a **500-step deterministic fault-injection simulator + Quint trace parity check** (`tests/unit/qdrant-fault-simulation.test.ts`), **live PostgreSQL + ArcadeDB + Qdrant containers in CI** (`tests/e2e/qdrant-distributed.spec.ts` including a query-plan index guard), and **daily automated Postgres ↔ Qdrant drift detection & self-healing repair** (`npm run qdrant:drift`), plus backend/frontend/scripts typecheck, lint, secret-leak, and orphan-module gates. See [`docs/DECISION_LOG.md`](docs/DECISION_LOG.md).

## Durable-state principle

A local machine is a working environment and cache, not the only home of valuable state.

Every important local artifact should be one of:

- canonical elsewhere and re-fetchable;
- synchronized to durable storage;
- derived/rebuildable; or
- intentionally ephemeral.

If a machine disappears, a fresh machine should be able to authenticate, restore or reconstruct the important working environment, fetch durable state, clone authoritative repositories, and rebuild caches/indexes.

Across the studio ecosystem, Octo stays a clean general-purpose workspace data platform: no custom per-app room machinery is required inside Octo itself. Each adopting application's own pipeline organizes its tables, collections, namespaces, and workspaces using existing Octo capabilities, while **ACS Stack Train** manages the shared engineering ledger inside Octo (see [Studio Governance Boundaries & Full Data Pipeline](https://github.com/Pukujan/agent-stack-train/blob/main/docs/STUDIO_GOVERNANCE_AND_PIPELINE.md)).

## Delivery principle

**Optimize for usable end-to-end delivery.**

Existing implementation code is disposable. Accepted user behavior, durable state, data ownership, and useful contracts are not.

Before building something custom, check whether a mature system already provides it. Prefer configuration, integration, and glue code.

Do not add speculative architecture, generalized policy systems, extra security/privacy machinery, compliance layers, abstractions, or future-proofing unless the owner explicitly asks for them or they are strictly required for the accepted user job to function.

Build vertical slices:

system requirement → user job → capability/API → frontend flow → automated user-flow verification → ship

A feature is not complete because the code compiles or an isolated backend test passes. It is complete when its intended user job works end to end without the owner rescuing the experience.

## Frontend principle

Octo's frontend is a coherent workspace portal, not a replacement for every connected system.

Custom product UI focuses on:

- workspace overview and cross-system summaries;
- files/gallery and personal-data workflows;
- agent proposals, simulations, review, and approval;
- workspace-specific actions and recovery/sync flows.

Mature systems retain specialized interfaces for database administration, analytics/BI, graph exploration, GitHub, and provider administration.

Do not prescribe a frontend framework, component library, design tool, or fixed visual system. The owner may use interchangeable design systems and prefers dark mode by default. Keep the frontend focused on Octo's workspace jobs and existing API; leave implementation and visual exploration choices open to the owner and the selected design tool. Mature external consoles/tools remain available for deep database, analytics, graph, and provider workflows.

**Locked dashboard client-state standard (2026-12-10):** Octo's web dashboard uses **TanStack Query** for server caching, **XState v5** (`frontend/src/machines/`) for complex multi-step client workflows (session/idle lock, destructive-action confirm challenges, two-factor enrollment), and plans **TanStack AI** for Octo's upcoming built-in AI assistant chat (see [`docs/UI_DIRECTION.md`](docs/UI_DIRECTION.md) and [`docs/DECISION_LOG.md`](docs/DECISION_LOG.md)).

## Client contract

The stable product boundary is the workspace capability API, not any individual SDK.

Expected client family:

HTTP/JSON API → typed TypeScript SDK → CLI → MCP/agent adapter

The SDK and MCP adapter are thin clients. They must not duplicate server policy or receive master provider/database credentials.

## Product success

Octo succeeds when a fresh user, application, or agent can authenticate to a workspace, discover its allowed capabilities, and reliably use them.

A successful workspace can:

1. keep live application and operational data durable;
2. store and retrieve files regardless of physical storage tier;
3. retain useful operational/observational history for long-term analysis;
4. add vector, graph, or analytical projections when the workspace needs them;
5. let applications consume capabilities through a stable API/SDK;
6. let agents read, analyze, simulate, and create bounded proposals through the same workspace contract;
7. require separate human authority only for actions explicitly designated as human-approved;
8. restore or reconstruct valuable agent/user state while rebuilding disposable local state;
9. expose important user jobs through a frontend usable without the owner explaining how it works; and
10. reuse mature systems rather than rebuilding incomplete substitutes.

## Productization contract

Every major capability must survive the full path:

system requirement → user job → durable backend capability → API contract → usable frontend → automated user-flow verification

If that chain breaks, the capability is not productized.

### Global invariants

These apply across slices:

- every durable Octo-owned object belongs to a workspace;
- browsers and agents never receive master infrastructure credentials;
- canonical/derived/cache ownership is explicit;
- durable state is recoverable or reconstructible from its declared authority;
- required repository CI must pass on the exact candidate being merged;
- production promotion uses the repository's established production branch/runtime path;
- reuse-before-build applies before custom infrastructure/admin/frontend work.

### Slice success conditions

Do **not** attempt to encode one complete product oracle before implementation.

Each accepted slice defines:

- the user job;
- in-scope capabilities;
- authoritative data/storage ownership;
- API contract;
- visible frontend flow when applicable;
- public deterministic acceptance tests;
- targeted metamorphic/property tests for important invariants;
- a small hidden/holdout user-flow evaluation where overfitting or false completion is plausible;
- production verification appropriate to that slice.

Hidden holdouts and metamorphic tests are not universal ceremony. They are required only where the owning slice explicitly names them as part of its success condition.

## Verification philosophy

Tests exist to prevent false completion, not to maximize test count.

Use the cheapest test that proves the accepted claim:

- unit/contract tests for deterministic logic;
- integration tests for provider/database glue;
- Playwright or equivalent for real user jobs;
- metamorphic/property tests for invariants that should hold across changed inputs;
- hidden holdouts for end-to-end success conditions agents could otherwise overfit;
- production smoke checks for the deployed runtime.

Subjective visual/UX quality is not machine-provable. Use competing frontend prototypes, fixed design-system constraints, heuristic/accessibility checks, real task completion, and owner taste veto rather than pretending CI can score beauty.

## Existing infrastructure to preserve and reuse

The current working R2 integration, Google OAuth/login, Google Drive OAuth/storage integration, production deployment path, database migrations, and proven storage lifecycle behavior are assets to reuse unless a new slice demonstrates that replacement is simpler.

Do not rewrite working provider integration merely to conform to a new frontend or SDK shape. Adapt it behind the workspace API.

## Stack responsibilities

Octo owns product requirements and slice success.

- PCM owns execution continuity, task/checkpoint projection, and repository delivery progression.
- CGM owns human-facing content/visual routing and design/content guidance.
- ACS owns hot-loading and runtime agent behavior/gates.
- OIO owns standardized issue intake, filer stamping, and issue classification.
- agent-stack-train owns compatible version pins.

None of those helper repositories owns Octo's product oracle.

## Current program direction

The immediate program is a productization reset:

1. preserve/reuse proven backend/provider integrations;
2. define and stabilize the workspace capability/API contract;
3. add thin SDK/CLI/MCP clients over that contract;
4. select/build the product frontend through a bounded UX/design bakeoff;
5. migrate only useful existing product behavior into the new shell;
6. deliver subsequent capabilities as end-to-end vertical slices.

Issue #72 and its working notes hold the original architecture discussion. Much of that program has since shipped as numbered slices (their packets are in `docs/productization/slices/`, their schema in the `sliceN` migrations); `docs/ARCHITECTURE.md` describes what runs today.
