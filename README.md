# Octo

Octo is the data layer for your projects, built for AI agents first. Every
project gets a workspace with its own Postgres database, plus document search,
memory, analytics, traces, files, and a vault, all reached with one Octo key. An
agent sets the project up over MCP and the HTTP API: it creates the tables,
ingests the documents, and sends its traces, and it never needs a database
password or a cloud credential to do it.

For the logo, colors, and typography, see the [Octo brand guide](https://octodb.design-bakery.com/brand-guide).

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
  any Postgres client. pgvector is enabled.
- **Search and memory**: ingest documents and query them by similarity, and
  record claims, beliefs, and evidence in a ledger that keeps every correction.
  An optional FalkorDB graph is rebuilt from the ledger.
- **Analytics**: immutable Parquet dataset versions and named DuckDB queries.
- **Traces and evals**: agents send OpenTelemetry traces with their Octo key, and
  each workspace gets its own Phoenix project.
- **A vault**: store vendor keys once; agents call vendor APIs through a relay
  without seeing the secret.
- **Files**: upload, publish, share, and archive, on Cloudflare R2 with Google
  Drive as the cold tier.
- **One API for people and agents**: HTTP, MCP, and SQL go through the same
  authorization, with Row-Level Security underneath. Master database and cloud
  credentials stay on the server.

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
| **Files** | Upload, list, download, delete, thumbnails, and short-lived signed URLs, backed by R2 |
| **Publishing** | Copy one file to the public bucket and get a stable HTTPS URL; unpublish reverses it |
| **Archival** | Move files to Google Drive cold storage and restore them on demand |
| **Gallery and shares** | Image and video gallery with thumbnails, plus scoped public share links |
| **Analytics** | Register immutable Parquet dataset versions, run named query specs through DuckDB, fetch result artifacts |
| **Retrieval** | Ingest documents, chunk and embed them locally, then query by similarity |
| **Epistemic ledger** | Bitemporal claims, beliefs, and evidence with as-of queries; a correction is a new row, never a rewrite |
| **Graph** | Rebuildable FalkorDB projection of the ledger, with health reporting and read-only Cypher queries |
| **Traces and evals** | Agents send OTLP/HTTP traces and eval scores with their Octo key; Octo forwards them to one self-hosted Phoenix, a project per workspace, and serves each workspace's own traces, datasets, and experiments back |
| **UX analytics** | A self-hosted Umami website per workspace for clicks, session replays, and heatmaps, with members added to its team |
| **Jobs and operations** | Background job queue plus classified operational failure events and summaries |
| **Credential vault** | Store credentials, mint leases, and relay working keys to vendor APIs over HTTP or WebSocket without handing plaintext to an agent; the auth scheme (`bearer`, `token`, `x-api-key`, `basic`, `query`, `body_json`, `path`) is fixed when the lease is minted and shown as `proxy.authScheme` |
| **API keys** | Account-wide or workspace-scoped keys over four real scopes, named key classes, MFA step-up, and a human confirmation gate on creation |
| **MCP server** | 43 tools over Streamable HTTP at `/mcp`, with OAuth 2.1 authorization for hosted clients |
| **Control dashboard** | Overview, files, gallery, analytics, operations, access, vault, and services views, with switchable design systems |

Capability discovery is live: `GET /api/capabilities` returns the actions,
methods, paths, and required scopes available to the calling credential, minus
anything its provider configuration cannot serve.

---

## Surfaces

| Surface | How to reach it |
|---|---|
| **HTTP API** | `https://<host>/api/...` with `Authorization: Bearer octo_live_...` |
| **MCP** | `POST /mcp` (Streamable HTTP); bearer key or OAuth access token |
| **SQL** | `POST /api/workspaces/<id>/query`, or a direct Postgres connection from the provisioning call |
| **Web UI** | The dashboard served at the site root |

The MCP server covers most of the API; the vault, members, shares, and gallery
have no MCP tools. The UI is a client of the API.

---

## Deploying and running

Octo runs as Docker Compose: a Caddy frontend, a Node API, PostgreSQL with
pgvector, and FalkorDB, with an optional Cloudflare Tunnel connector. The live
instance runs on the `octo-vps` server, where the overlay
`deploy/gravebuster/docker-compose.vps.yml` adds Phoenix and an Ollama embedder
that sleep when idle. A Komodo action deploys it and timers back up the
databases; both are kept in pukujan-lab-2/server-management `vps/services.toml`.

- Deployment and promotion runbook: **[docs/self-hosting.md](docs/self-hosting.md)**
  (the Compose topology and promotion flow; scripts for a macOS host live in `deploy/mac/`)
- Architecture and enforced repository shape: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**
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

npm run typecheck         # TypeScript
npm run lint:imports      # dependency-cruiser layer rule
npm test                  # Vitest unit and integration tests

python scripts/check_json.py
python -m unittest discover -s tests -v
ruff check scripts tests
ruff format --check scripts tests
mypy

npx playwright test       # browser suite; needs a running stack
```

CI runs all of the above as the single required `gates` check, along with the
live isolation, provisioning, SQL-surface, and analytics verifiers in `scripts/`.

---

## Repository shape

Octo is a modular monolith organized by feature. `src/routes/<family>.ts` owns one
HTTP route family; `src/server/` holds the composition root, shared request
plumbing, and the SQL stores; `src/<domain>/` holds slice services; `src/lib/` and
`src/types/` are leaves.

The layer rule is machine-checked, not advisory: `npm run lint:imports` fails CI
on an import that crosses a boundary the wrong way. The full tree and rationale
are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.
