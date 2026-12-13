# Consuming Octo — Octo is your data layer

**Audience:** coding agents and humans working in a project that Octo serves
(design-bakery and any future adopter).

Octo is the data layer for projects, built for AI agents first. If a project is served
by Octo, its durable data lives in an Octo workspace: its own Postgres database, plus
document search, memory (a ledger of claims and evidence), analytics, traces, files, and a
vault. Your agent reaches all of it with one Octo key, over MCP, HTTP, or SQL.

You do not run any of that. Octo provisions the database for the project, and you reach it
either through Octo's SQL surface or, when you need a direct connection, with its own
connection string.

---

## Octo is the product, octo-vps is the machine

Two things in this stack are called "octo". **Octo** is the data layer for
projects — this repository, `octo-database`. `octo-vps` is the Tailscale
hostname of the VPS that runs Octo alongside a dozen unrelated services
(server-management `vps/PLAN.md`). Deploy docs, Komodo stacks, and server
inventories say "octo" when they mean the host. The host is not the product.

On 2026-11-21 a Study OS agent, asked where lesson media should live, answered
"Octo doesn't do object storage itself" and planned a fresh `study-os-media`
R2 bucket with its own scoped key, because it had resolved "octo" to the VPS
it deploys to. Octo's Files capability had been live the whole time (incident
#94). Before you conclude Octo lacks a capability, check `GET /api/capabilities`
with your key or the capability table in Octo's README. "I didn't think Octo
did that" is not a demonstrated incompatibility.

---

## You consume Octo; you do not change it

**Octo's repository is read-only to its adopters.** Consuming Octo (via its API, MCP, or
SQL surfaces) grants **no write access to this repository in any form** — no pull
requests, no branches, no file edits, not even "documentation fixes", and not even to
make Octo "work for you". Octo is the platform; your project is a client of it.

If Octo lacks something you need:

1. **Propose it — don't patch it.** File an issue under the OIO observational-issue
   protocol (`[OBSERVATION]` template). It is a **non-binding proposal**, not a mandate.
2. **Human consent gates everything.** A proposal becomes work only if the **owner**
   accepts it, and the change is made by an agent the owner directs — never by the
   adopter. Do not open a PR against Octo, with or without verbal approval.
3. **Work around it in your own project, or wait.** Build what you need against Octo's
   public surfaces in your own repo; adapting Octo itself is not something an adopter
   does.

See `AGENTS.md` → "Adopters do not modify this repository" for the operative rule.

---

## The rule

Do **not** provision, scaffold, or recommend a database for an Octo-served project.
That includes:

- a dedicated Postgres container of your own (a "project-db" service on its own volume);
- a managed Postgres elsewhere (Railway, a separate Supabase project, RDS, …);
- a database "for independence" — a second datastore so the project is not "tied to" Octo;
- a database co-located on Octo's own host as a peer to Octo's Postgres.

All four are the same mistake. You are not the project's database operator — Octo is.

Instead: **provision the workspace database through Octo, then reach it either with
your Octo API key (run SQL through Octo) or with an ordinary Postgres client.** That is
the whole job.

The same rule covers files and media. Do not create a project bucket in R2, S3,
or any other object store for an Octo-served project — no "media bucket", no
"uploads bucket", no bucket with its own scoped key and custom domain. Octo's
Files capability already stores bytes in R2 per workspace: inline and direct
presigned R2 uploads (`/api/files/uploads/init` + `/complete`), selective Zstd
L3 compression with real SHA-256 checksums, unified `file_variants` (thumbnails
plus opt-in media optimization, fetched via `download_file(variant)` or
`?variant=`), list, download, short-lived signed URLs, publish/unpublish to a
public HTTPS URL, scoped share links, a gallery, R2 `STANDARD_IA` cold tiering
(`POST /api/files/<id>/tier`) with transparent rehydration, and optional Google
Drive archival (disabled by default). Use it with the `files` scope on your
workspace key: MCP `upload_file`, `list_files`, `download_file`; HTTP under
`/api/files` (publish and unpublish at `/api/files/<id>/publish|unpublish`,
shares at `/api/workspaces/shares`).
A bucket of your own fragments the data layer exactly like a database of your
own, and it puts raw cloud storage credentials in the project — credentials
Octo's design keeps on the server. Study OS planned exactly this bucket before
the owner caught it (incident #94).

## Why

Octo exists so data does not fragment across per-project datastores. "Host my own
database" is a default instinct for most coding agents, and for an Octo project it is
the exact anti-pattern Octo was built to prevent. Recommending it — even as one option
among several — erodes the single-data-layer guarantee one "recommended option" at a
time. This is not hypothetical: see incident **#162**.

## The exception (narrow)

Skip Octo's managed database only when you can **demonstrate a concrete, specific
incompatibility** with Octo's provisioned Postgres — with evidence, not a preference.

These are **not** incompatibilities:

- "the project should be independent of Octo";
- "I want control over the database";
- "it is a different engine / version / extension";
- "it is simpler to run my own";
- "the project already had one before Octo".

Octo's provisioned database is a **real, independently connectable PostgreSQL
database** with its own scoped role — not a shared table, not a proxy, not a
control-plane schema. So there is no isolation or autonomy argument for a second one.

If you believe you have a genuine incompatibility, **stop and surface it to the owner**
before building anything. Do not quietly stand up a second datastore as the "safe"
option.

## Getting your key (a human does this once)

You need an Octo API key before you can do any of the below. **Creating a workspace
and minting a key pass the human confirmation gate**: a browser session plus the
one-time confirmation code (or the account's stored confirmation secret), and a TOTP
code when MFA is enrolled. That is the same gate that stops a blind agent deleting a
workspace.

A project's API key can't pass it. On `POST /api/workspaces` (MCP `create_workspace`),
a workspace-scoped key gets `403` before the gate is reached, and an account-wide key
gets `403` at the gate, because API keys never confirm. Minting a key works the same
way.

The one exception is an **owner agent key**: an account-wide key whose id the server
lists in `OCTO_OWNER_AGENT_KEYS`. It acts as the owner's own session and passes the
gate, so the owner's own agent can create a workspace over MCP. An adopter's agent does
not hold one.

So for an adopting project the bootstrap is a human step, done once:

1. The human opens the Octo dashboard, creates (or already has) the project's
   workspace, and mints a **workspace-scoped key** (`octo_live_ws_`) for it, with the
   scopes the project needs — `read`, `write`, `files`, and `delete` for a project
   that runs `octo-sync` (delete is required for `push` to replace a record).
2. The human puts that key in the project's `.env` (the project's normal secret
   mechanism).
3. You use that key for everything below.

If you do not have a key, **stop and ask the human** — that is the intended path, not
a broken system. Do not provision a database of your own to work around it.

## Read the room brief first

Each workspace has a pinned **brief**: plain text, up to 4,000 characters, that says
who the room is for and what is true now. Which projects are products, which are
personal research, what the owner has corrected. A workspace holds months of files and
rows, and the oldest of them can be wrong; the brief is the one place that is kept
current.

- **Read it before you act or advise.** MCP `room_brief` (a workspace-scoped token
  reads its own workspace; an account-wide token passes `workspaceId`), or
  `GET /api/workspaces/<id>`. When the brief disagrees with an older file or row, the
  brief wins. The MCP connect-time instructions tell every agent this.
- **A correction belongs in the brief.** When the owner corrects you, write the whole
  updated brief back with MCP `set_room_brief` or `PATCH /api/workspaces/<id>`
  `{ "brief": "..." }` (`null` clears it), so the next agent starts from it instead of
  repeating the mistake. It needs `write` scope and an owner or admin role, and a key
  bound to another workspace gets `403`.
- The response says who changed it and when (`briefUpdatedBy`: the principal and, when
  a key made the change, the key's name). The owner sees the same line under the brief
  on the workspace overview in the app, where they can edit it too.
- A change applies to the next call. There is nothing to reconnect or redeploy.

## How to consume Octo's database

There are two ways in, and you can use either or both:

- **Through Octo (no connection string).** Run SQL with just your Octo API key —
  `POST /api/workspaces/<id>/query` or the MCP tool `query_workspace_database`. Nothing
  to store, nothing to leak, works from anywhere the Octo API is reachable.
- **Directly (a Postgres client).** The workspace already has a database; store its
  connection string, then connect with `pg`, Prisma, Drizzle, `psql`, whatever the project
  already uses.

### Through Octo — the SQL surface (Slice 21)

```
POST /api/workspaces/<id>/query      Authorization: Bearer <octo_live_...>
{ "sql": "select * from items where label = $1", "params": ["alpha"], "rowLimit": 100 }
```

- **Read scope** runs in a read-only transaction: `SELECT` works, writes are refused by
  the database. **Write scope** is required to mutate.
- A **workspace-scoped key works here** for its own workspace (unlike provisioning) —
  this is exactly what a scoped key is for. The workspace binding is still enforced.
- The server authenticates as the workspace's own role. The credential never crosses the
  wire, and the SQL executes with no more authority than the workspace already has.
- A multi-statement request (a whole migration) is allowed for a write caller with no
  parameters; a parameterized or read-only request is a single statement.

### Directly — connect to the workspace's database

1. **The database already exists.** A workspace created through
   `POST /api/workspaces` (or the MCP tool `create_workspace`) is auto-provisioned with
   its own database at creation; the response reports `databaseProvisioned: true`. Only a
   workspace that predates this — or one created while `OCTO_ADMIN_URL` was unset — needs
   the explicit provision step: MCP tool `provision_database`, or
   `POST /api/workspaces/<id>/database`. That route requires an account-wide key with the
   `write` scope (a workspace-scoped key cannot provision) and returns
   `{ dbName, roleName, connectionString }`.
2. **Get the connection string, if you need it.** The explicit provision route returns it
   once. A workspace that was auto-provisioned at creation is fully usable through the SQL
   surface with no string at all; a direct string is only needed for a client that speaks
   Postgres itself, and it is shown **exactly once**, so store it immediately in the
   project's normal secret/env mechanism.
3. **Connect with any Postgres client** — `pg`, PostgREST, Prisma, Drizzle, `psql`,
   whatever the project already uses. The role owns only its own database and reaches
   no Octo control-plane data.
4. **pgvector is already enabled.** Create your own tables and schema freely.
5. **Lifecycle.** Deleting the workspace drops the database and its role.

### The credential

The connection string is the workspace database's **own** credential, scoped to that one
database. It is the single deliberate exception to "agent tokens never expose
infrastructure credentials." Do not reuse it elsewhere and do not treat it as an Octo
control-plane token. If you would rather never hold it at all, use the SQL surface
above — it needs no connection string.

## Historical analytics — Parquet and DuckDB (Slice 7)

Analytical questions ("how many jobs failed, by type and month") do not belong in the
transactional workspace database. Octo answers them over **immutable Parquet dataset
versions** with **DuckDB**, in-process in the existing job worker. There is no separate
analytics service and nothing to deploy.

Four rules define the surface:

- **The caller never supplies an object key.** You name a dataset, a query spec, and ids.
  The server derives every storage key from the authenticated workspace. A dataset can
  have any schema; the built-in spec `job-failures-by-type-month@1` needs
  `job_type`, `state` and `created_at`, and checks that when a query is submitted.
- **SQL is allowed only as a registered workspace spec.** `POST
  /api/workspaces/<id>/analytics/specs` (write scope) takes `{ slug, dataset, sql, params }`:
  one `SELECT` that reads the view `data` (the dataset version the query runs over) and
  `$name` parameters declared as `text`, `integer`, `double`, `boolean`, `date` or
  `timestamp` (dates and timestamps bind as text; write `CAST($since AS DATE)`). The spec
  is validated against the dataset's schema and stored as an immutable version
  `ws:<slug>@<n>`; submit it to `analytics.query` with `"params": { ... }`. DuckDB is
  locked before the SQL runs: it can read only the mounted dataset parts, not other files,
  URLs or extensions, and cannot change its own settings.
- **A registration is immutable.** A re-export is a new version (`v1`, `v2`, …); nothing
  is mutated or overwritten.
- **Datasets grow by appending and support DuckLake ACID snapshots.** `POST
  /api/workspaces/<id>/datasets` with `"append": true` and the same schema adds
  new `YYYY-MM-DD` partitions as the next version without re-uploading the
  earlier ones (a partition already present answers `409 PARTITION_EXISTS`).
  Every registration, append, and compaction (`POST .../compact`, Parquet+Zstd)
  commits an ACID snapshot (`GET /api/workspaces/<id>/datasets/<slug>/snapshots`);
  query the newest version with `"dataset": "<slug>"`, or time-travel by passing
  `snapshotId` or `snapshotSeq` to `query_dataset` / `POST .../analytics/queries`.
- **Schedules write results into your database.** `POST
  /api/workspaces/<id>/analytics/schedules` takes `{ spec, dataset, params, everyMinutes,
  sink: { table, mode, keys } }` (write scope). Every `everyMinutes` (5 to 10080), once a
  new dataset version has landed, the spec runs and its rows are written to
  `analytics.<table>` in the workspace database as the workspace's own role: `replace`
  rewrites the table, `upsert` merges on `keys`. The workspace must have a provisioned
  database and a stored credential (run any workspace query once). `GET` lists schedules,
  `DELETE .../schedules/<id>` removes one.
- **Query execution is a job.** Submission returns a job id; poll it, then fetch the
  derived result artifact.
- **Everything is workspace-fenced.** A dataset version, job, or result belonging to
  another workspace answers `404`, not `403`.

### Endpoints

| Call | Method and path | Scope | What it does |
| --- | --- | --- | --- |
| `datasets.register` | `POST /api/workspaces/<id>/datasets` | write | Register one immutable Parquet dataset version. |
| `datasets.list` | `GET /api/workspaces/<id>/datasets` | read | List the workspace's datasets with their newest version. |
| `analytics.query` | `POST /api/workspaces/<id>/analytics/queries` | read | Submit one named query over a version. |
| `analytics.query_status` | `GET /api/workspaces/<id>/analytics/queries/<jobId>` | read | Read the job's state and, once completed, its result. |
| `analytics.runs` | `GET /api/workspaces/<id>/analytics/runs` | read | List recent analytics jobs with their artifacts. |
| `analytics.result` | `GET /api/workspaces/<id>/analytics/results/<resultId>` | read | Result metadata plus a short-lived download URL. |
| `analytics.result_rows` | `GET /api/workspaces/<id>/analytics/results/<resultId>/rows` | read | The result artifact as JSON rows (the dashboard read path). |

All of them require **member** role in the workspace. The named key class `analytics` is
read-only, so it can query but cannot register — registration needs a key with the
`write` scope.

### 1. Register a version

```json
POST /api/workspaces/<id>/datasets
{
  "dataset": "job-history",
  "name": "Job history export",
  "format": "parquet",
  "schema": [
    { "name": "job_type", "type": "TEXT" },
    { "name": "state", "type": "TEXT" },
    { "name": "created_at", "type": "TIMESTAMP" }
  ],
  "provenance": { "source": "octo.jobs", "exportedAt": "2026-10-19T00:00:00Z" },
  "watermark": "2026-10-18T23:59:59Z",
  "parts": [
    { "partition": "2026-09-30", "dataBase64": "<parquet bytes>" }
  ]
}
```

`parts[].partition` is a real `YYYY-MM-DD` date; `dataBase64` is the Parquet file.
The server inspects every footer, rejects a schema that differs from the declaration
(`SCHEMA_MISMATCH`), sums the row counts, assigns the next version under a lock, and
writes the bytes to server-derived keys. `dataset` is a lowercase slug (`[a-z0-9-]`)
that stays stable across versions.

Response: `201 { datasetVersion, created: true }` for a new version, `200 … created:
false` when `idempotencyKey` matches an existing registration, `409
DATASET_VERSION_CONFLICT` on a concurrent collision (retry).

### 2. Submit a query

```json
POST /api/workspaces/<id>/analytics/queries
{ "datasetVersionId": "<uuid>", "querySpec": "job-failures-by-type-month@1" }
```

Available spec — `job-failures-by-type-month@1`:

- **Inputs:** `job_type TEXT`, `state TEXT`, `created_at TIMESTAMP`.
- **Output:** `job_type`, `month` (UTC month start), `failure_count` (BIGINT).
- **Meaning:** count failed jobs per job type per month, ordered by type then month.

Response: `201 { job: { id, jobType: "analytics_query", state, idempotencyKey }, created }`.
The default idempotency key is `analytics:<datasetVersionId>:<querySpec>`, so submitting
the same query twice returns the same job; pass your own `idempotencyKey` to run it again.

### 3. Poll, then fetch the result

```
GET /api/workspaces/<id>/analytics/queries/<jobId>
→ { jobId, state, jobType, errorCode, errorSummary, resultId, result }
```

`state` moves `queued → running → completed | failed`. The worker drains the queue on its
own interval; `POST /api/jobs/run?workspaceId=<id>` (write scope) runs one pass
immediately. On failure, `errorCode` is one of `DATASET_VERSION_NOT_FOUND`,
`PARQUET_MISSING`, `PARQUET_CORRUPT`, `SCHEMA_MISMATCH`, `QUERY_TIMEOUT`,
`QUERY_CANCELLED`, `RESULT_REGISTRATION_FAILED`, `ANALYTICS_NOT_CONFIGURED`, or
`INVALID_PAYLOAD`.

```
GET /api/workspaces/<id>/analytics/results/<resultId>
→ { result: { id, datasetVersionId, querySpec, objectKey, rowCount,
              contentHash, engineVersion, createdAt },
    downloadUrl, expiresInSeconds }
```

`downloadUrl` is a presigned R2 URL in production and the authenticated content route
(`/api/workspaces/<id>/analytics/results/<resultId>/content`) on a local storage
backend. The artifact is Parquet; read it with DuckDB, pandas, Polars, or pyarrow.
`contentHash` is the SHA-256 of the bytes, so a re-run can be compared for determinism.

### 4. Read the result as rows

```
GET /api/workspaces/<id>/analytics/results/<resultId>/rows?limit=500
→ { resultId, querySpec, columns: ["job_type", "month", "failure_count"],
    rows: [{ job_type: "archive_file", month: "2026-01-01 00:00:00", failure_count: 2 }],
    rowCount, truncated }
```

This is the dashboard's read path: the artifact is materialized in DuckDB and returned
as JSON, with dates and decimals as strings and integer/decimal columns as numbers. The
default and maximum `limit` is 500; `rowCount` is the artifact's total and `truncated`
says whether rows were omitted. Month buckets are timestamps at midnight UTC.

Two catalog reads make the dashboard cheap to load without touching the engine:

```
GET /api/workspaces/<id>/datasets
→ { datasets: [{ datasetId, dataset, name, latestVersionId, latestVersion,
                 versionCount, rowCount, partCount, watermark, createdAt }] }

GET /api/workspaces/<id>/analytics/runs
→ { runs: [{ jobId, state, errorCode, errorSummary, datasetVersionId,
             querySpec, resultId, rowCount, contentHash, engineVersion,
             createdAt, completedAt }] }
```

The workspace portal's **Analytics** view uses these three routes; no additional API
is needed to build an analytics dashboard against Octo.

### Through MCP

`register_dataset`, `query_dataset`, `get_analytics_query_status`, `get_analytics_result`
— same arguments as the HTTP calls, with the parts supplied as `{ partition, dataBase64 }`.

### Availability

If the DuckDB native module or the object store is unavailable, `/health` reports
`analytics: { configured: false, … }` and the routes answer `503
ANALYTICS_NOT_CONFIGURED`. The rest of Octo keeps working; analytics is an optional
surface, not a boot dependency.

## Traces and eval scores

Each workspace has one project in the hosted Phoenix trace viewer, named after the
workspace slug. Octo sits in front of it: an agent never needs a Phoenix login or the
Phoenix secret, only its normal Octo key.

| To | Call | Scope |
| --- | --- | --- |
| Send traces | `POST /api/workspaces/<id>/otel/v1/traces` (OTLP/HTTP, protobuf, optional gzip) | `write` |
| Score a span | `POST /api/workspaces/<id>/otel/v1/span_annotations` or MCP `record_eval_scores` | `write` |
| Read traces back | `GET /api/workspaces/<id>/otel/read/<resource>` or MCP `read_traces` | `read` |
| Get the viewer link | `GET /api/workspaces/<id>/otel/link` or MCP `get_trace_link` | `read` |

`<resource>` is `spans`, `traces`, `sessions`, `span_annotations`, `trace_annotations`,
`session_annotations` or `annotation_configs`. Query parameters pass through to Phoenix
(`limit`, `cursor`, `start_time`, `end_time`, `trace_id`, `span_id`, `name`,
`status_code`, `span_ids` for annotations), and a result carries `next_cursor` to page.
The project is always the workspace's own, so a read cannot reach another workspace's
traces. A workspace that has sent no spans yet reads as an empty result.

An eval score is a Phoenix span annotation: `{span_id, name, annotator_kind:
"LLM" | "CODE" | "HUMAN", result: {score, label, explanation}}`. Octo stores scores;
it does not run judges. Whatever scores a span (your own LLM judge, a script, a
person) writes the result with `record_eval_scores`, and `read_traces` with
`span_annotations` reads it back.

The viewer link opens Phoenix, which has its own users and login and does not use the
Octo session. Agents should read through `read_traces` instead of the link.

The platform owner opens the viewer from Octo (Services, Traces and evals) with no
second login: Octo sets a signed cookie for `/phoenix` from the signed-in session, and the
web server asks Octo to check it before forwarding to Phoenix. Phoenix shows every
workspace's project, so this is for the owner only; everyone else reads their own
workspace through `read_traces`.

### Datasets and experiments

Keep evaluation cases and results in the workspace's Phoenix with `arize-phoenix-client`
pointed at `https://octo.example/api/workspaces/<id>/otel`, using a workspace key. A key
with `read` can read; `write` can create.

| To | Call |
| --- | --- |
| Create or append to a dataset | `POST …/otel/v1/datasets/upload` (JSON, `action` `create` or `append`) |
| List, get, read examples and versions | `GET …/otel/v1/datasets`, `…/v1/datasets/<id>`, `…/examples`, `…/versions` |
| Start an experiment | `POST …/otel/v1/datasets/<id>/experiments`; list with `GET` |
| Get an experiment, its runs, export | `GET …/otel/v1/experiments/<id>`, `…/runs`, `…/json`, `…/csv` |
| Record a run, then score it | `POST …/otel/v1/experiments/<id>/runs`, then `POST …/otel/v1/experiment_evaluations` |
| See the workspace's project | `GET …/otel/v1/projects` |

Phoenix keeps datasets, experiments and runs for the whole installation, not per
project, so Octo fences them itself. It records what each workspace creates, and an id
that is not yours answers `404`, the same as one that does not exist. Dataset names are
private to the workspace: two workspaces can both have a dataset called `cases`. Upload
takes JSON only (no CSV file), and `list` returns every dataset in one answer with no
cursor. Delete, labels, splits, prompts, users and keys are not open, and a dataset
made directly in Phoenix's own UI is not visible here.

## UX analytics

Clicks, session replays (every form field masked) and heatmaps, in a self-hosted Umami,
one website per workspace.

| To | Call | Scope |
| --- | --- | --- |
| Is it on, website id, tracking tags | `GET /api/workspaces/<id>/ux-analytics` or MCP `get_ux_analytics` | `read` |
| Turn it on (owner or admin) | `POST /api/workspaces/<id>/ux-analytics` `{domain}` or MCP `enable_ux_analytics` | `write` |
| Read the data | `GET /api/workspaces/<id>/ux-analytics/read/<resource>` or MCP `read_ux_analytics` | `read` |
| Sign a person in to Umami | `GET /api/workspaces/<id>/ux-analytics/link` | `read` |

`<resource>` is `stats`, `pageviews`, `metrics`, `events`, `sessions`, `replays` or
`active`. The window defaults to the last 7 days; `startAt` and `endAt` are milliseconds,
and `unit`, `type` and `limit` pass through to Umami. The website is always the
workspace's own.

## Document search and multimodal retrieval (3-Engine Qdrant + Postgres)

Octo runs hybrid search on its **3-Engine Architecture**: **Qdrant (Apache 2.0)** serves fast disk-backed, 2-bit asymmetric compressed vector and two-stage visual multi-vector search (`text` 1024d, `multimodal` 1024d, `muvera` 1024d HNSW prefetch, `multi_vector` 128d disk-backed `pplx-embed-v2-late-0.6b` MaxSim, and on-demand `audio` 768d `EmbeddingGemma 2`), while **PostgreSQL 16** stays canonical for chunk text, **ParadeDB BM25 (`pg_search`)** lexical search, live RLS authorization, and seamless Postgres hybrid fallback when Qdrant is unset. Do not stand up a separate vector database or search engine for an adopter project.

- **Ingest:** MCP `ingest_document` | HTTP `POST /api/rag/documents` (single or batch 1–100) accepts `collection` (default `'default'`), `externalId` (idempotent upsert per `(workspace, collection)`), JSONB `metadata`, and either raw `text` or `fileId` (background PDF/image indexing into `text` and optional `multimodal` spaces).
- **Query:** MCP `query_workspace` | HTTP `POST /api/rag/query` supports `filter` (`collection`, `collections`, `metadata` operators `$in/$ne/$gt/$gte/$lt/$lte/$exists`, `modality`, `documentIds`, `titlePrefix`, `latestVersionOnly`), `minSimilarity`/`minRerankScore`, `space` (`'text' | 'multimodal' | 'audio' | 'both' | 'all'`, where `'all'` searches text, visual, and audio in parallel and automatically skips audio with zero overhead when a workspace has no audio files), and `includeMediaUrls: true` (returns short-lived HMAC-signed `/api/files/content` URLs bound to your API key; requires **both** `read` and `files` scopes).

## Isolated property graphs (ArcadeDB)

Each workspace gets isolated **ArcadeDB (Apache 2.0)** databases per namespace (`octo_ws_<uuid_hex>__<namespace>`), with encrypted per-DB `_ro`/`_rw` engine users. Do not stand up Neo4j, FalkorDB, or a separate graph container.

- **App-owned namespaces (`default`, `code`, `editorial`, ...):** Use MCP `upsert_graph` (`POST /api/graph/upsert`) for idempotent batch nodes + direct typed edges, `execute_graph` (`POST /api/graph/execute`) for write OpenCypher / ArcadeDB SQL / Gremlin / DDL, `graph_schema` (`GET /api/graph/schema`), `list_graph_namespaces` (`GET /api/graph/namespaces`), and `query_graph` (`POST /api/graph/query`, read-only `_ro` user).
- **Reserved `ledger` namespace:** `project_graph` (`POST /api/graph/project`) rebuilds only the reserved `ledger` namespace from canonical epistemic rows and never touches app-owned namespaces; direct writes to `namespace: 'ledger'` are refused (`400 RESERVED_NAMESPACE`).

## Which MCP tool fits a need (and thin / surface-scoped MCP modes)

The MCP `guide` tool has a `recipes` topic that maps a need to its tools (store rows,
search documents & media, app-owned or ledger graphs, beliefs over time, totals, a failed run,
traces and evals, UX analytics, files) and one topic per surface (`workspaces`, `files`, `rag`,
`graph`, `ledger`, `analytics`, `traces`, `ux`, `vault`, `keys`, `brief`) with literal 1-line
JSON examples. The connect-time instructions name the topics, so an agent reads only the ones
it needs.

For smaller, lower-reasoning, or multi-connector agents, connect to a narrower MCP endpoint
instead of loading all 52 tool schemas upfront:
- **Thin mode (`/mcp?mode=thin`):** exposes only 5 tools (`guide`, `whoami`, `room_brief`,
  `search_tools`, `call_tool`), cutting `tools/list` payload by 94.24%. `search_tools` returns
  only allowed tools plus explicit `blockedMatches` for capability-disabled Octo tools so
  agents never substitute another connector's tool.
- **Surface-scoped (`/mcp?surfaces=rag,graph,files`):** exposes only the named surfaces plus
  `core` (`guide`, `whoami`, `room_brief`); invalid surface names fail closed with `400`.

## The vault: three token families, and what each one can see

Octo's vault holds the owner's real vendor credentials. Three different tokens touch
it, and they are **not interchangeable**. Name the one you hold by its prefix.

| Prefix | Name | Who holds it | What it can do |
| --- | --- | --- | --- |
| `octo_live_acc_…` / `octo_live_ws_…` | API key | Agent | Workspaces and SQL. **Cannot open the vault** — `GET /api/vault/open` answers `401`, other `/api/vault/*` routes `403`. |
| `octo_vault_…` | Vault grant | Agent | The cabinet **inventory**: labels, descriptions, urls, `hasSecret`, routes. Never a stored value. Mints working keys. |
| `octo_tmp_…` | Working key (lease) | Agent | One stored item, relay only. **Never sees the vendor secret** and cannot open the cabinet. |

### A grant is an inventory, not a reader

`GET /api/vault/open` with a grant tells you **that** a key exists and how to reach
it. It does not decrypt anything. There is no call, with any grant, that returns a
stored `secret` or `notes` value — the only way to spend a credential is a working
key on a relay route, where Octo injects it server-side.

That is what makes one grant safe to hand an agent: it can discover all of the
owner's keys, and it still cannot read one. The owner-only item, route, and grant
endpoints answer `403` to a grant — that is a scope limit, not an expired session.

## Using a vendor credential without holding it

A stored vendor key can be used by an agent that never sees it. The owner stores the
real key once in the vault and gives the agent a **vault grant** (`octo_vault_…`). The
grant lets the agent find the item and ask for a working key scoped to it, which
expires on its own and can be revoked on its own.

### 1. Ask for a working key

```bash
curl -s -X POST https://octo.example/api/vault/open/lease \
  -H "Authorization: Bearer $OCTO_VAULT_GRANT" \
  -H 'Content-Type: application/json' \
  -d '{"label": "Fish Audio", "expiresInDays": 15}'
```

`label` must match a stored item in the grant's cabinet; `itemId` works too.
`expiresInDays` defaults to 15 and accepts 1–30. Asking again for the same item
rotates the previous working key out.

A working key is **free-form**: it is not pinned to one base URL. The lease stores
only *how* to inject the secret. That recipe comes from, in order, a `baseUrl` and
scheme you pass at lease time, an existing dashboard route on the item, or the
item's own `url` with a bearer header. An item with none of those still mints — you
just name the target on every request.

```bash
curl -s -X POST https://octo.example/api/vault/open/lease \
  -H "Authorization: Bearer $OCTO_VAULT_GRANT" \
  -H 'Content-Type: application/json' \
  -d '{"itemId": "…", "baseUrl": "https://api.vendor.example/v1", "authScheme": "x-api-key", "authHeader": "X-Api-Key"}'
```

`authScheme` defaults to `bearer`; `x-api-key` and `query` also need `authHeader`,
`basic` can take `basicUsername`, and `body_json` and `path` need `bodyField`.
`baseUrl` is optional: `{"label": "tinyfish_api", "authScheme": "x-api-key",
"authHeader": "X-API-Key"}` keeps the item's own target and changes only the scheme.

The scheme is fixed when the key is minted. Headers on a proxy request cannot change
it. If the vendor answers with a missing-key error, check `proxy.authScheme` in the
lease response and mint a new key with the scheme the vendor wants.

The response carries the working key and the proxy entry point:

```json
{
  "lease": { "id": "…", "itemLabel": "Fish Audio", "prefix": "octo_tmp_…", "expiresAt": "…" },
  "rawSecret": "octo_tmp_…",
  "proxy": {
    "url": "https://octo.example/api/vault/proxy",
    "targetHeader": "x-octo-target",
    "defaultTarget": "https://api.vendor.example/v1",
    "authScheme": "x-api-key",
    "authHeader": "X-Api-Key",
    "hint": "To Octo: send this working key as a Bearer token … To the vendor: …"
  },
  "routes": []
}
```

The raw key is shown once. `routes` lists any dashboard routes the item already
had; a lease no longer needs one.

Read the working key from `rawSecret`, by field name. `lease.prefix` is display only,
but it also starts with `octo_tmp_`, so a pattern scan of the body finds it first, and
the proxy then answers `WORKING_KEY_INVALID`.

### 2. Send it wherever the vendor is

Name the full upstream URL in `x-octo-target` (or `?target=`, or as the path after
`/api/vault/proxy`). Any `http(s)` URL works, independent of the item's url:

```bash
curl -s https://octo.example/api/vault/proxy \
  -H "Authorization: Bearer octo_tmp_…" \
  -H "x-octo-target: https://api.vendor.example/v1/tts" \
  -d '{"text": "hello"}'
```

The path form is convenient when a client only lets you set a base URL:

```bash
curl -s "https://octo.example/api/vault/proxy/https://api.vendor.example/v1/tts" \
  -H "Authorization: Bearer octo_tmp_…"
```

A relative path resolves against `defaultTarget`, so `/api/vault/proxy/v1/tts`
reaches `https://api.vendor.example/v1/tts`. With no target and no
`defaultTarget`, the proxy answers `400 TARGET_REQUIRED`.

The proxy resolves the working key, injects the stored secret using the lease's auth
scheme, forwards the request, and streams the vendor's response back. The working key
is stripped from every position the scheme does not use, so it never reaches the
vendor. The path and query are forwarded unchanged.

The stored secret never comes back to you. When the vendor redirects to its own
origin, the proxy follows it (up to 5 hops) with the secret re-injected and returns
the final answer. A redirect to another origin is not followed; you get the `3xx`
with an absolute `Location`. Any spelling of the secret the vendor echoes in a
response header or the body is replaced with `octo_secret_redacted`.

The proxy accepts the working key in any of the usual positions — `Authorization:
Bearer`, `Basic` (either half), `x-api-key`, the path, or a query parameter — and
refuses two *different* keys in two positions. The scheme decides how the stored secret
is injected upstream:

| Auth scheme | Put the working key where the vendor expects it |
| --- | --- |
| `bearer` | `Authorization: Bearer octo_tmp_…` |
| `token` | `Authorization: Token octo_tmp_…` (Deepgram) |
| `x-api-key` | the configured header, e.g. `x-api-key: octo_tmp_…` |
| `basic` | `Authorization: Basic base64(user:octo_tmp_…)` |
| `query` | the configured query parameter |
| `body_json` | the configured JSON body field, e.g. `{"api_key": "octo_tmp_…"}` |
| `path` | in the path where the vendor puts the token, e.g. Telegram `/bot<octo_tmp_…>/getMe` |

A dashboard route keeps working through its pinned relay URL,
`ANY /api/vault/relay/<routeKey>/…`, which forwards the caller's path below the
route's base URL. Use the proxy when the agent needs to choose the upstream.

### When the stored item is an Octo key

The target does not have to be a vendor. If the stored item is an Octo workspace key,
a lease on it lets an agent that holds only a vault grant use Octo itself, with the
narrow key and without the account key. Name Octo's API in `x-octo-target`:

```bash
curl -s https://octo.example/api/vault/proxy \
  -H "Authorization: Bearer octo_tmp_…" \
  -H "x-octo-target: https://octo.example/api/workspaces/<id>/otel/read/spans?limit=1"
```

`traces` and `sessions` read the same way, and `POST …/query` runs SQL. The workspace
key stays inside its own workspace, so use the id it was minted for.

### 3. Renew, inspect, revoke

```bash
# extend the working key
curl -s -X POST https://octo.example/api/vault/lease/renew \
  -H "Authorization: Bearer octo_tmp_…" -H 'Content-Type: application/json' \
  -d '{"expiresInDays": 15}'

# what is this key for?
curl -s https://octo.example/api/vault/lease/info -H "Authorization: Bearer octo_tmp_…"

# end this key now, for example after it leaked
curl -s -X POST https://octo.example/api/vault/lease/revoke -H "Authorization: Bearer octo_tmp_…"
```

A working key can revoke only itself. The owner lists and revokes any working key from
the vault dashboard (`GET /api/vault/leases`, `DELETE /api/vault/leases/<id>`); a grant
cannot revoke the keys it minted. A revoked or expired key answers `401`.

### What a working key cannot do

It is not a session, a grant, or an API key. It cannot open the cabinet, list vault
items, list grants, create workspaces, or call any path outside
`/api/vault/proxy`, `/api/vault/relay/<routeKey>`, `/api/vault/lease/renew`,
`/api/vault/lease/revoke`, and `/api/vault/lease/info`. Every other Octo path answers `401`.

That fence is the point: a working key is the only vault token an agent should hold.

## Vault endpoints (exact paths)

There is no separate "vault service" host or subdomain. The vault is part of the Octo
API, under `/api/vault/`. If a token returns `401` on `/api/files`, `/api/shares`, or
`/api/workspaces`, that is expected — those are not vault routes.

| Call | Token | Purpose |
| --- | --- | --- |
| `GET /api/vault/open` | grant | Read the cabinet **inventory**. Never returns a stored secret. |
| `POST /api/vault/open/lease` | grant | Mint a working key for one item. |
| `POST /api/vault/lease/renew` | working key | Extend a working key. |
| `POST /api/vault/lease/revoke` | working key | End this working key (only itself). |
| `GET /api/vault/lease/info` | working key | Describe a working key. |
| `ANY /api/vault/proxy[/<target>]` | working key | Call any vendor URL through Octo. |
| `ANY /api/vault/relay/<routeKey>/…` | working key | Call a dashboard route's vendor through Octo. |
| `GET /api/vault/grants`, `DELETE /api/vault/grants/<id>` | session | Owner lists and revokes grants. |
| `GET /api/vault/leases`, `DELETE /api/vault/leases/<id>` | session | Owner lists and revokes working keys. |

A `403` whose body is the plain text `error code: 1010` is Cloudflare, not Octo. It
blocks some default client signatures (Python's `urllib` is one) before the request
reaches Octo, so it says nothing about your token. Send an explicit `User-Agent`, or
use curl or httpx.

A token that is valid for one row of that table is not valid for another. In
particular, a grant does **not** authenticate `/api/workspaces`, `/api/files`, or the
SQL surface, and an API key does **not** authenticate `/api/vault/open`.

## Discover it

- `GET /api/capabilities` → `workspaces.create`, `workspaces.query`,
  `workspaces.provision_database`, `datasets.register`, `analytics.query`,
  `analytics.query_status`, `analytics.result`
- Analytics: `POST /api/workspaces/<id>/datasets`,
  `POST /api/workspaces/<id>/analytics/queries`,
  `GET /api/workspaces/<id>/analytics/queries/<jobId>`,
  `GET /api/workspaces/<id>/analytics/results/<resultId>`
- Vault: `GET /api/vault/open`, `POST /api/vault/open/lease`,
  `POST /api/vault/lease/renew`, `GET /api/vault/lease/info`,
  `ANY /api/vault/proxy[/<target>]`, `ANY /api/vault/relay/<routeKey>/…`
- Files: `POST /api/files/upload`, `GET /api/files`, `GET /api/files/download`,
  `GET /api/files/thumbnail`, `POST /api/files/<id>/publish`,
  `POST /api/files/<id>/unpublish`, `DELETE /api/files/<id>`,
  `POST /api/files/<id>/archive|restore`; shares at `POST /api/workspaces/shares`,
  gallery at `GET /api/gallery`
- MCP tools `create_workspace`, `query_workspace_database`, `provision_database`,
  `register_dataset`, `query_dataset`, `get_analytics_query_status`,
  `get_analytics_result`, `upload_file`, `list_files`, `download_file`
- Octo README, "Slice 21"; `docs/self-hosting.md`

## Adopting an existing project that already runs its own datastore

If a project already speaks to a database directly (for example PostgREST via
`@supabase/supabase-js`), the adoption path is to **re-point its data path at the Octo
workspace database** — not to keep the old datastore alongside Octo. Provision the
workspace database, point the project's client at the returned connection string, and
migrate its schema/data into it. Surface the migration plan to the owner.

## Migrating an older Octo adopter onto the 3-Engine platform

Existing Octo adopters require **zero breaking API changes** to pick up Qdrant hybrid search, per-workspace encrypted Google Drive cold archival, and scheduled Postgres → Parquet exports:

1. **Search (`ingest_document` / `query_workspace`):** Keep calling the exact same HTTP/MCP routes. Qdrant now powers vector retrieval behind the scenes while PostgreSQL enforces live RLS and canonical text/metadata.
2. **Switch MCP clients to thin or surface-scoped mode:** Point agent MCP configs at `/mcp?mode=thin` (5-tool progressive discovery, 94% smaller payload) or `/mcp?surfaces=rag,graph,files,sql` so agents stay fast and accurate.
3. **Graph namespaces:** If an older adopter wrote custom graph queries expecting FalkorDB, target an app-owned ArcadeDB namespace (`namespace: 'default'` or a named slug) via `upsert_graph` / `execute_graph` / `query_graph`; reserve `namespace: 'ledger'` strictly for `project_graph`.
4. **Files & cold archival:** Remove any stale assumptions that Google Drive archival is disabled or unencrypted—archived files are encrypted per workspace (`OCTOENC1`), recall transparently on download, and clean up automatically on `delete_file`.
5. **Analytics history:** Replace ad-hoc table dumps with `schedule_pg_export` / `run_pg_export` so operational Postgres tables export directly into Zstd Parquet DuckLake datasets with ACID snapshots.
6. **Refresh the adopter's `AGENTS.md`:** Copy the updated boot block below into the adopter repository so new agent sessions see the current capabilities.

---

## Boot block for an adopter's `AGENTS.md`

Copy this into the adopting repo's `AGENTS.md` (or `CLAUDE.md`) so a fresh agent session
sees it without having to read Octo's repo first:

```markdown
## Data layer — Octo

This project's durable data lives in Octo, not in a database you run. Do not
provision, scaffold, or recommend a self-hosted Postgres, vector DB, or graph DB
for this project — not for "independence", and not co-located on the Octo host.

**Your key is minted by a human, once.** Your API key can't create a workspace or
mint a key; both need a person's session and the confirmation gate. If you have no `OCTO_API_KEY` in the project
`.env`, stop and ask the human to create the workspace and mint a workspace-scoped
key in the Octo dashboard — do not stand up your own database to work around it.

Octo runs a **3-Engine Architecture** per workspace behind one API/MCP key:
- **PostgreSQL 16** (canonical workspace DB with its own scoped role, SQL via MCP `query_workspace_database` | HTTP `POST /api/workspaces/<id>/query`, or direct connection string via `provision_database`),
- **Qdrant** (dedicated vector & multi-vector hybrid search behind `ingest_document` / `query_workspace`, hydrated strictly through live Postgres RLS),
- **ArcadeDB** (isolated per-namespace property graphs via `upsert_graph` / `execute_graph` / `query_graph`).

Prefer connecting agents over **`/mcp?mode=thin`** (or `/mcp?surfaces=...`) and call the MCP `guide` tool before guessing endpoints.

**Files and media live in Octo too.** Octo stores active file bytes in R2 per workspace
(Zstd L3 compression, SHA-256 checksums, presigned uploads, thumbnails, derived variants,
public publish, share links, gallery) and supports per-workspace encrypted Google Drive
cold archives (`OCTOENC1`, recalled transparently on read and deleted automatically on
`delete_file`). Use the `files` scope — MCP `upload_file` / `list_files` / `download_file` /
`delete_file`, HTTP under `/api/files`. Do not create a project R2/S3 bucket or hold raw
cloud storage credentials; Octo keeps those on the server.

**Read the room brief first.** Before you act or advise, call MCP `room_brief`
(HTTP `GET /api/workspaces/<id>`). It is the owner's current word on this workspace
and outranks older files. When the owner corrects you, write the correction into the
brief with `set_room_brief`.

**Octo is the product, not the host.** `octo-vps` is the machine Octo runs on,
and deploy docs often say "octo" when they mean that machine. Before claiming
Octo lacks a capability, check `GET /api/capabilities` or the README capability
table (incident #94).

**Historical analytics lives in Octo too.** For analytical questions over large
history, register immutable Zstd Parquet datasets (or schedule automatic Postgres → Parquet
exports with `schedule_pg_export` / `run_pg_export`) and run named DuckDB query specs with
DuckLake snapshot time travel — do not add a warehouse or a second analytical database. MCP
`register_dataset` / `schedule_pg_export` → `query_dataset` → `get_analytics_query_status` →
`get_analytics_result`; HTTP under `/api/workspaces/<id>/datasets` and
`/api/workspaces/<id>/analytics/…`.

Only depart from this if you can demonstrate a concrete incompatibility, and
surface that to the owner before building anything. See Octo's
`docs/consuming-octo.md` (repo: octo-database) and incident #162.

**Vault tokens are not interchangeable.** Name the token by its prefix before using
it. `octo_live_…` is an API key: it cannot open the vault. `octo_vault_…` is a
**vault grant**: `GET /api/vault/open` lists every item's label, description, url,
and `hasSecret` — the inventory, never a stored value. `octo_tmp_…` is a **working
key**: one stored item, relay-only, never reveals the vendor secret. To use a vendor
key, list the cabinet with the grant, mint a working key for the item you need
(`POST /api/vault/open/lease`), then send requests to `/api/vault/proxy` with the
working key and the vendor URL in `x-octo-target`. The key is not pinned to a base
URL; any `http(s)` target works, including Octo's own API when the stored item is an
Octo workspace key. Call the MCP `guide` tool (topics `recipes`, `vault`, `traces`)
before guessing endpoints.
The vault lives under `/api/vault/` on the same Octo host — there is no separate
vault subdomain, and `401` on `/api/workspaces` or `/api/files` with a vault token is
expected, not a sign the vault is missing.

**Octo's repo is read-only to you.** You consume Octo; you do not change it — no
pull requests, branches, or file edits against `octo-database`, not even to make
Octo "work for you". Need something Octo lacks? File an OIO `[OBSERVATION]`
proposal (non-binding) and let the owner decide; build workarounds in *this*
project against Octo's public surfaces.
```
