# Octo

Octo is the data layer for your projects, built for AI agents first. Every
project gets a workspace with its own Postgres database, plus document search,
memory, analytics, traces, files, and a vault, all reached with one Octo key. An
agent sets the project up over MCP and the HTTP API: it creates the tables,
ingests the documents, and sends its traces, and it never needs a database
password or a cloud credential to do it.

For the logo, colors, and typography, see the [Octo brand guide](docs/brand.md).

![Octo Control Plane](docs/assets/octo-hero-banner.png)

---

## Why this exists

Start a project with a coding agent and it reaches for the same pile every
time: a Postgres container, a bucket for uploads, a vector store, somewhere to
send traces, and a `.env` full of vendor keys. **Every project rebuilds that
plumbing**, and every copy is one more thing to back up and secure. In November
2026 a Study OS agent planned a new R2 bucket for lesson media because it
didn't know Octo already stored files
([docs/consuming-octo.md](docs/consuming-octo.md) tells the story).

Octo keeps that plumbing in one place. A project gets a workspace, and the
workspace holds what the project and its agents need:

- **Its own Postgres database**: provisioned with the workspace and owned by its
  own role. Run SQL with an Octo key and no connection string, or connect with
  any Postgres client. `pgvector` and ParadeDB (`pg_search` BM25) are enabled.
- **Search, multimodal retrieval, and graph (3-Engine Architecture)**: ingest
  text, PDFs, and images into collection- and metadata-filtered hybrid search
  powered by **Qdrant (Apache 2.0)** for fast disk-backed, quantized vector and
  two-stage MUVERA + multi-vector visual search (`text` 1024d, `multimodal` 1024d, `muvera`
  1024d HNSW prefetch, `multi_vector` 128d disk-backed `pplx-embed-v2-late-0.6b` MaxSim, and optional per-workspace opt-in `audio` 768d `EmbeddingGemma 2`) paired with **PostgreSQL** canonical
  chunks, BM25 lexical search, live RLS hydration, and seamless Postgres hybrid
  fallback. Run isolated per-workspace, per-namespace **ArcadeDB (Apache 2.0)**
  property graphs (OpenCypher, SQL, and Gremlin) alongside the bitemporal
  epistemic ledger (`ledger` namespace).
- **Analytics**: DuckLake ACID snapshots (`octo.analytics_snapshots`), time-travel
  queries, Parquet+Zstd small-file compaction, scheduled & on-demand **Postgres
  → Parquet** exports (`schedule_pg_export`, `run_pg_export`), immutable dataset
  versions, and named DuckDB queries.
- **Traces and evals**: agents send OpenTelemetry traces with their Octo key, and
  each workspace gets its own Phoenix project.
- **A vault**: store vendor keys once; agents call vendor APIs through a relay
  without seeing the secret.
- **Files**: upload (including direct presigned R2 uploads), selective Zstd L3
  compression with real SHA-256 checksums, unified `file_variants` (opt-in media
  optimization, off by default), publish, share, R2 `STANDARD_IA` cold tiering,
  and per-workspace server-side encrypted **Google Drive cold archival**
  (`OCTOENC1` AES-256-GCM) with transparent on-demand recall and automatic Drive
  cleanup on delete.
- **One API for people and agents**: HTTP, MCP (`/mcp`, `/mcp?mode=thin`, and
  `/mcp?surfaces=...`), and SQL go through the same authorization, with
  Row-Level Security underneath. Master database and cloud credentials stay on
  the server.

Each piece runs on ordinary open-source or provider infrastructure, so it stays
replaceable.

> **Building a project that Octo serves?** Octo is that project's data layer. Do
> not stand up a database of your own: use the workspace's database through
> Octo, by running SQL with your Octo API key or connecting with an ordinary
> Postgres client. A person creates the workspace and mints the project's
> workspace-scoped key once, in the dashboard. A project's API key can't do
> either: a workspace-scoped key is refused outright, and an account-wide key
> fails the human confirmation gate. The one exception is an account-wide key
> the server lists in `OCTO_OWNER_AGENT_KEYS`, which acts as the owner's own
> session. See **[docs/consuming-octo.md](docs/consuming-octo.md)**.

---

## What ships today

| Capability | What it does |
|---|---|
| **Workspaces and identity** | Google OAuth or guest sign-in, principals, roles (`member`/`operator`/`admin`), per-workspace membership, RLS-backed isolation |
| **Members** | The owner or an admin adds, changes, or removes a workspace member by Google email; an addition for someone who has not signed in yet waits for their first Google sign-in |
| **Provisioned databases** | Each workspace gets its own PostgreSQL database and scoped role at creation; reach it by connection string (returned once) or the SQL surface |
| **SQL surface** | `POST /api/workspaces/<id>/query` runs SQL with just an API key — no host, port, or connection string |
| **Files** | Upload (inline or direct presigned R2 `/api/files/uploads/init` + `/complete`), selective Node 22 Zstd L3 compression, real SHA-256 `content_hash`, unified `octo.file_variants` (opt-in OFF-by-default FFmpeg/Sharp/QPDF optimization + remote offload hook), list, download (`?variant=`), delete, thumbnails, and short-lived signed URLs, backed by R2 |
| **Publishing** | Copy one file to the public bucket and get a stable HTTPS URL; unpublish reverses it |
| **Cold tiering & archival** | Move infrequently accessed R2 objects to `STANDARD_IA` (`POST /api/files/:id/tier`, `128 KiB` min size) or archive older files to **Google Drive encrypted per workspace** (`OCTOENC1` AES-256-GCM under opaque `<fileId>.octo.enc` names) with transparent on-demand recall back to R2 and automatic Drive cleanup on delete |
| **Gallery and shares** | Image and video gallery with thumbnails (Zstd-aware routing via `/api/files/content`), plus scoped public share links |
| **Analytics (DuckLake)** | Register immutable Zstd-compressed Parquet dataset versions, scheduled & on-demand **Postgres → Parquet** exports (`schedule_pg_export`, `run_pg_export`), ACID snapshots (`octo.analytics_snapshots`) with time-travel queries (`snapshotId`/`snapshotSeq`), small-file compaction (`POST .../compact`), named query specs through DuckDB, and scheduled workspace DB sinks |
| **Retrieval (3-Engine Qdrant + Postgres)** | Collection-scoped, metadata-filtered hybrid search backed by **Qdrant** (named `text`, `multimodal`, `muvera` 1024d HNSW prefetch, `multi_vector` 128d disk-backed `pplx-embed-v2-late-0.6b` MaxSim with `hnsw_config: { m: 0 }`, optional per-workspace opt-in `audio` 768d `EmbeddingGemma 2`, `is_tenant: true` fencing, daily drift auto-repair) + **PostgreSQL** canonical chunks, BM25 lexical search, live RLS hydration, seamless Postgres fallback, batch ingest, `externalId` upsert, strict text-only `BGE-Reranker` separation, and `files`-scoped signed `mediaUrl` handles |
| **Epistemic ledger** | Bitemporal claims, beliefs, and evidence with as-of queries; a correction is a new row, never a rewrite |
| **Graph (ArcadeDB)** | Isolated per-workspace, per-namespace Apache 2.0 ArcadeDB databases with per-DB `_ro`/`_rw` users, read/write OpenCypher/SQL/Gremlin, structured batch upsert, schema introspection, and a reserved rebuildable `ledger` projection namespace |
| **Traces, evals & prompts** | Agents send OTLP/HTTP traces and eval scores with their Octo key; Octo forwards them to one self-hosted Phoenix (one project per workspace) and serves workspace-fenced traces, datasets, experiments, AND versioned prompts (private per-workspace `ws_<hex>__` buckets with release tags like `production`/`staging`) |
| **UX analytics** | A self-hosted Umami website per workspace for clicks, session replays, and heatmaps, with members added to its team |
| **Jobs and operations** | Background job queue plus classified operational failure events, summaries, and daily Qdrant drift repair |
| **Credential vault** | Store credentials, mint leases, and relay working keys to vendor APIs over HTTP or WebSocket without handing plaintext to an agent; the auth scheme (`bearer`, `token`, `x-api-key`, `basic`, `query`, `body_json`, `path`) is fixed when the lease is minted and shown as `proxy.authScheme` |
| **API keys** | Account-wide or workspace-scoped keys over four real scopes, named key classes, MFA step-up, and a human confirmation gate on creation |
| **MCP server** | 52 tools over Streamable HTTP at `/mcp` (plus `/mcp?mode=thin` 5-tool progressive discovery cutting `tools/list` by 94.24% with capability-filtered `search_tools` + `blockedMatches`, `/mcp?surfaces=...` surface scoping, `whoami` workspace-scoped `limitations`, OAuth 2.1, and on-demand Promptfoo cold-start evals in `evals/mcp-cold-start/`) |
| **Multi-instance runtime** | Stateless Postgres-backed confirm challenges & 15-minute confirm windows (`octo.confirm_challenges`, `octo.confirm_windows`) and `OCTO_ROLE=api\|worker\|all` process role split |
| **Control dashboard** | Overview, full-screen workspaces directory (`⌘K`, pinning, grid/table), files, gallery, interactive ArcadeDB knowledge graph explorer, analytics, operations, access, vault, and services views powered by TanStack Query and **XState v5** state machines (session/idle lock, confirm challenge, MFA enrollment), with switchable design systems |

Capability discovery is live: `GET /api/capabilities` returns the actions,
methods, paths, and required scopes available to the calling credential, minus
anything its provider configuration cannot serve.

---

## Surfaces

| Surface | How to reach it |
|---|---|
| **HTTP API** | `https://<host>/api/...` with `Authorization: Bearer octo_live_...` |
| **MCP** | `POST /mcp` (Streamable HTTP; supports `?mode=thin` for 5-tool progressive discovery and `?surfaces=rag,graph,files` scoping); bearer key or OAuth access token |
| **CLI** | `octo <command>` (`npm run octo -- ...` or `bin/octo.mjs`): zero-dependency CLI for workspaces, files, RAG search, SQL, ArcadeDB graph, versioned Phoenix prompts, traces, ops, and `--json` scripting |
| **SQL** | `POST /api/workspaces/<id>/query`, or a direct Postgres connection from the provisioning call |
| **Web UI** | The dashboard served at the site root |

The MCP server covers most of the API; the vault, members, shares, and gallery
have no MCP tools. The UI is a client of the API.

---

## Deploying and running

Octo runs as Docker Compose: a Caddy frontend, a Node API, **PostgreSQL 16**
with ParadeDB (`pg_search`) and `pgvector`, **Qdrant**
(Apache 2.0, dedicated AI search & multi-vector engine), and **ArcadeDB**
(Apache 2.0, per-workspace property graphs), with an optional Cloudflare Tunnel
connector. The live instance runs on the `octo-vps` server, where the overlay
`deploy/gravebuster/docker-compose.vps.yml` adds Phoenix and an Ollama embedder
that sleep when idle. A Komodo action deploys it and timers back up the
databases; both are kept in pukujan-lab-2/server-management `vps/services.toml`.

- Deployment and promotion runbook: **[docs/self-hosting.md](docs/self-hosting.md)**
  (the Compose topology, live cutover runbook, and promotion flow; scripts for a macOS host live in `deploy/mac/`)
- Architecture and enforced repository shape: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**
- Architecture decision log: **[docs/DECISION_LOG.md](docs/DECISION_LOG.md)**
- 3-engine research, tradeoffs, risk register, and end-to-end build record: **[docs/research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md](docs/research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md)**
- Machinery upgrade research, decisions, and metrics: **[docs/research/2026-12-05-machinery-upgrade-decisions-and-metrics.md](docs/research/2026-12-05-machinery-upgrade-decisions-and-metrics.md)**
- Consuming Octo from a project: **[docs/consuming-octo.md](docs/consuming-octo.md)**

---

## Managed folder backup

Back up your **Desktop** and **Downloads** folders into one workspace, foldered by
source and incremental on re-run. It never touches your local files and stores no
credentials. See **[docs/backup.md](docs/backup.md)** for the three-step start
(get a key, set two variables, run), configuration, and a daily schedule.

```bash
npm run backup -- --dry-run   # preview what would upload
npm run backup -- --commit    # upload changed files
```

---

## Repository operational capture

Point a workspace at this repository to collect operational snapshots — git
state, repository shape, test inventory, and live server health — as JSON files
you can browse and analyze alongside other workspace data. Read-only against the
repository and the server; the only write is the snapshot upload.

```bash
OCTO_OPS_TOKEN=octo_live_ws_... OCTO_OPS_WORKSPACE=<uuid> npm run capture-ops
OCTO_OPS_TOKEN=... OCTO_OPS_WORKSPACE=... npm run capture-ops -- --dry-run
```

---

## Local development and gates

The root and the frontend app have separate dependency trees.

```bash
npm install
npm ci --prefix frontend

npm run server            # API on :3001
npm run dev               # frontend on :3000, proxying the API

npm run typecheck         # Backend TypeScript
npm run typecheck:scripts # Operator & verification scripts TypeScript
npm --prefix frontend run typecheck && npm --prefix frontend run lint
npm run lint:imports      # dependency-cruiser layer rule
npm run check:orphans     # dead/unreferenced implementation module check
npm run check:secrets     # secret-leak guard
npm run verify:quint      # Quint multi-component formal specs (safe + negative controls)
npm test                  # Vitest unit, metamorphic, fault-simulator, and XState tests
npm run qdrant:backfill   # Idempotent Postgres -> Qdrant vector rebuild
npm run qdrant:drift      # Postgres <-> Qdrant drift check (-- --repair to self-heal)
npm run eval:mcp          # On-demand Promptfoo cold-start MCP evals (see evals/mcp-cold-start/README.md)

python scripts/check_json.py
python -m unittest discover -s tests -v
ruff check scripts tests
ruff format --check scripts tests
mypy

npx playwright test       # browser + live Postgres/ArcadeDB/Qdrant E2E suite
```

CI runs all of the above against live PostgreSQL, ArcadeDB, and Qdrant containers
as the single required `gates` check, along with TLA+ (TLC) models in
`verification/tla/`, Quint multi-component models in `verification/quint/`, and
the live isolation, provisioning, SQL-surface, and analytics verifiers in `scripts/`.

---

## Repository shape

Octo is a modular monolith organized by feature. `src/routes/<family>.ts` owns one
HTTP route family; `src/server/` holds the composition root, shared request
plumbing, and the SQL stores; `src/<domain>/` holds slice services; `src/lib/` and
`src/types/` are leaves.

The layer rule is machine-checked, not advisory: `npm run lint:imports` fails CI
on an import that crosses a boundary the wrong way. The full tree and rationale
are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.
