# How Octo works

Say an agent working on another project needs to store files, search documents and run SQL. It holds one Octo key. It calls `POST /api/rag/query` or the MCP tool `query_workspace`. Octo checks who the key belongs to, which workspace it may touch and what it may do there. Then it runs the search inside that workspace's data and nowhere else. This document follows that request through the system, piece by piece, with the file that implements each step.

`PROJECT.md` says what Octo provides and why. This file says how it works and where new code goes. `AGENTS.md` carries the short version of the code-layout rules. For the full engine-comparison research, multimodal/quantization tradeoffs, risk register, and end-to-end build/validation log, see `docs/DECISION_LOG.md` and `docs/research/2026-12-10-qdrant-3engine-research-tradeoffs-and-build-record.md`. Line numbers drift, so the references name files and functions.

## The running system

| Container | What it does |
|---|---|
| `octo-web` | Caddy serving the built Vite single-page app (`frontend/`) |
| `octo-api` | Node running `src/server/index.ts`: the HTTP API, the MCP endpoint, the job queue and schedulers (`OCTO_ROLE=all` by default; `api` serves HTTP/MCP only; `worker` runs background workers/schedulers plus `/health`) |
| `octo-db` | Postgres 16 (canonical control database, documents/chunks, RLS, job queue, DuckLake snapshot catalog, per-workspace SQL databases, plus built-in hybrid search fallback when `OCTO_QDRANT_URL` is unset) |
| `octo-qdrant` | Qdrant (Apache 2.0), dedicated AI search & multi-vector engine (`OCTO_QDRANT_URL`, disk-backed `on_disk: true` with quantization and `is_tenant: true` `workspace_id` payload index, rebuildable from Postgres) |
| `octo-graph` | ArcadeDB (`arcadedata/arcadedb:26.11.1`, Apache 2.0), per-workspace + per-namespace isolated databases (`octo_ws_<uuid_hex>__<namespace>`) with per-DB `_ro`/`_rw` credentials, on the `octo-graph-data` volume |
| `octo-embed` | The embedding model (an OpenAI-compatible `/embeddings` endpoint) |
| `octo-phoenix` | Phoenix, the trace viewer |
| `octo-cloudflared` | The Cloudflare tunnel that serves `octodb.design-bakery.com` |

The compose file is `deploy/gravebuster/docker-compose.yml`; the VPS adds `docker-compose.vps.yml`. A push to the `production` branch makes Komodo redeploy (`octo-deploy-on-push`). Umami, the PDF reader, the text/multimodal rerankers, and the optional multimodal embedder run outside this compose file; Octo reaches them by URL (`OCTO_UMAMI_URL`, `OCTO_READER_URL`, `OCTO_RERANK_URL`, `OCTO_MULTIMODAL_EMBEDDING_URL`, `OCTO_MULTIMODAL_RERANK_URL`).

## Who can call Octo

**Every request carries `Authorization: Bearer <token>`.** There is no session cookie. `authenticateRequest` in `src/server/auth-context.ts` tells the token types apart by prefix:

| Token | Who holds it | Lifetime |
|---|---|---|
| `octo_sess_…` | A person in the browser, after Google or guest sign-in | 20 minutes, signed with `OCTO_SESSION_SECRET`, no server state |
| `octo_live_acc_…` / `octo_live_ws_…` | An app or agent: an API key, account-wide or pinned to one workspace | Until revoked, or `expiresInDays` |
| `eyJ…` | An MCP client or a web app after OAuth 2.1 (PKCE, dynamic registration) | 1 hour access, 30 day refresh; bound to one workspace |

Each route calls `authenticateRequest` itself; there is no global middleware. Some routes accept other credentials: signed media URLs for file bytes, share tokens for public shares, and vault grant and lease tokens (below).

**People.** Google sign-in (`src/routes/auth.ts`) creates a principal from the Google account and a "Personal" workspace on first login. Guest sign-in (`POST /api/auth/guest`, Turnstile-checked when `TURNSTILE_SECRET_KEY` is set) creates a throwaway principal and a "Personal (Guest)" sandbox workspace.

**Agents are not separate accounts.** An agent acts with a credential that belongs to a person: an API key, an OAuth token, or a vault lease. `octo.principals` has only `is_platform_owner` and `is_guest` flags.

**Keys and scopes.** Keys live in `octo.api_keys` as unsalted SHA-256 hashes (`src/lib/secret-hash.ts`). There are four scopes (`src/api/capabilities.ts`):

- `read`: metadata, listings, read-only SQL
- `write`: uploads, publishing, jobs, creating workspaces, writable SQL
- `files`: file and media bytes
- `delete`: deleting files and revoking keys

A person's own session is never limited by scopes. A workspace key works only on its workspace (`keyWorkspaceMatches`), and its effective role is the lower of the key's role and the person's live membership role. A key that mints a key can only narrow its own authority (`src/api/keys.ts`). Each use of a key is logged in `octo.agent_key_uses`. A revoked or expired key, or a known key from a new address, triggers a phone alert (`src/server/auth-context.ts`).

**Owner agent keys.** Account-wide keys listed in `OCTO_OWNER_AGENT_KEYS` act as the owner's own session. They skip scope checks and the confirm gate, and they can read vault secrets. They exist so the owner's agents can work without a person present.

**Roles** in a workspace, from most to least: `owner`, `admin`, `operator`, `member` (`src/types/auth.ts`). `member` reads. `operator` uploads, publishes, ingests and runs jobs. `admin` deletes, manages shares and enables UX analytics. Only `owner` deletes the workspace. The platform owner passes every membership check.

**Members** (`src/routes/members.ts`, #82). The workspace's owner or an admin adds, lists and removes members by the email they sign in with:

- `GET /api/workspaces/:id/members` returns `{ members: [{ principalId, email, displayName, role, createdAt }], pending: [{ email, role, invitedBy, createdAt }] }`.
- `POST /api/workspaces/:id/members` with `{ email, role? }` (`admin`, `operator` or `member`, default `member`) answers `201 { status: "added", member }`, `200 { status: "updated", member }` when the person was already a member, or `202 { status: "pending", pending }` when nobody has signed in with that email yet. A pending addition becomes a membership at that person's first Google sign-in, if Google reports the email verified (`octo.workspace_invites`, claimed in `src/routes/auth.ts`).
- `DELETE /api/workspaces/:id/members` with `{ email }` answers `200 { removed, email, membershipRemoved, inviteRemoved, keysRevoked }`, or `404 MEMBER_NOT_FOUND`.

Nobody becomes `owner` this way, the owner cannot be changed or removed, and a caller cannot grant a role above their own or touch a member ranked above them. Adding and removing are confirm-gated (`confirmSecret`, `mfaCode` in the body). A person's session gets its code from `POST /api/me/confirm-challenge` as usual. An owner's or admin's OAuth token, such as a web app signed in through Octo, asks `POST /api/workspaces/:id/members/confirm-challenge` instead, which answers `{ code, expiresAt, mfaRequired }`. The app shows the code, the person types it back, and the app sends it as `confirmSecret`, plus `mfaCode` when `mfaRequired` is true. That code is good once, only for that workspace, only on the member routes, and opens no fifteen-minute window. The token needs the `write` scope to add and `delete` to remove. Each change goes to the workspace's activity log as `member.added`, `member.updated`, `member.invited` or `member.removed`. Removal takes effect on the member's next request, because every route reads membership live; it also deletes the workspace keys they minted there and revokes their OAuth refresh tokens for it.

**The confirm gate** (`src/server/confirm.ts`) stands in front of risky changes: creating or deleting a workspace, adding or removing a member, minting or re-scoping a key, and every vault change. The person asks for a 6-character code (`POST /api/me/confirm-challenge`, valid 10 minutes, single use), plus a TOTP code if they enrolled MFA. After a full pass, further changes within **fifteen minutes** need no code. API keys can never confirm, with one exception: an owner's or admin's OAuth token on the member routes (above). Owner agent keys always pass. Challenges (stored as SHA-256 hashes in `octo.confirm_challenges` and consumed atomically) and the fifteen-minute account window (`octo.confirm_windows`) are persisted in Postgres via `octo_service` so multiple `octo-api` replicas share confirm state and survive restarts.

**Signing people in from a web app.** Octo's OAuth server (`src/server/oauth.ts`) is not only for MCP clients. A web app registers with `POST /oauth/register` (its own `redirect_uris`), sends the person to `/oauth/authorize` with PKCE S256 and `resource=<origin>/mcp` (the value in `/.well-known/oauth-protected-resource`), and exchanges the code at `/oauth/token`. The person signs in with Google on Octo and picks one workspace on the consent page. The access token works on the `/api/*` routes as well as `/mcp`. `GET /api/me` with it returns `principal` (who they are), `apiKey.workspaceId`, and `workspace: { id, role }`, their live role in the bound workspace, which is `null` once they are no longer a member.

## How workspaces are kept apart

Octo uses three layers, from the outside in.

**1. The route checks.** Every workspace route runs the same sequence: authenticate (401), scope (403), key pinned to this workspace (403 "Key restricted to different workspace"), membership (403 "Not a member"), role. Example: `src/routes/rag.ts`.

**2. Row-level security in the control database.** All `octo.*` tables live in one database, `postgres`. The API connects through two pools in `src/server/db.ts`:

- `dbPool` (`OCTO_DB_URL`, role `octo_app`, no BYPASSRLS) for request work. Each query runs in a transaction that first sets `octo.principal_id` and `request.workspace_id` from the request's identity, held in one `AsyncLocalStorage`.
- `servicePool` (`OCTO_SERVICE_URL`, role `octo_service`, BYPASSRLS) for trusted background work such as publishing, archive state and the retention sweep.

Policies use helpers such as `octo.is_workspace_member()` and `octo.current_workspace_id()`. A RESTRICTIVE `tenant_scope_fence` policy on the tenant tables makes sure a workspace-pinned key never sees another workspace's rows, even where another policy would allow it (migration `20261001080000_slice14_key_scope_isolation.sql` and later ones). Tables that only the server should touch (stored database passwords, OAuth state, key-use logs) have RLS on and no policy at all, so only `octo_service` reaches them.

So a query that forgets its `WHERE workspace_id = …` still returns only the caller's rows: every table is owned by `postgres`, and `octo_app` is neither the owner nor a superuser, so RLS applies to it without `FORCE ROW LEVEL SECURITY`. `scripts/verify-key-scope-fence.ts` proves this in CI against a real cluster. It runs an unfiltered `SELECT` on every table with a `workspace_id` column, as a scoped key and as a principal in no workspace (#10).

What `octo_service` still does on a request: login and key lookup before an identity exists, the membership check itself, public share and media lookups, the jobs and activity control writes, MFA and confirm secrets, and reading other members' emails for the Umami team. On those paths the workspace boundary is the query's own filter.

**3. A database per workspace.** `src/server/provisioning.ts` creates `octo_ws_<slug>_<random>` with its own login role `<db>_rw` (`NOSUPERUSER NOCREATEDB NOCREATEROLE`), revokes `CONNECT` from everyone else, and best-effort enables `vector` (`pgvector`) and `pg_search` (`ParadeDB`). This runs on a separate admin connection (`OCTO_ADMIN_URL`). The catalog row goes into `octo.workspace_databases`, and the role's password is stored encrypted. A workspace gets its database automatically when it is created through the API (`src/server/auto-provision.ts`, best effort); sign-in sandboxes do not.

**The SQL surface** (`POST /api/workspaces/:id/query`, `src/server/query.ts`) connects as that workspace's `_rw` role, never as an admin. Without the `write` scope the statement runs in `BEGIN READ ONLY`. Results cap at 1,000 rows by default and 10,000 at most; statements time out after 30 seconds.

**Files are separated by key prefix, not by bucket.** Every object key starts with `workspaces/<workspaceId>/`. There is one private bucket, one public bucket for published files, and one optional Drive folder.

## Data

### Files

Upload (`src/routes/files.ts`) computes a real SHA-256 `content_hash`, applies selective native Node 22 `node:zlib` Zstd L3 compression (`src/storage/compression.ts`, skipping already-compressed formats and storing `content_encoding`), writes bytes to R2 first, then writes the catalog row (cleaning up the object if the row fails). Large files can stream directly to R2 via presigned uploads (`POST /api/files/uploads/init` → client `PUT` → `POST /api/files/uploads/complete`, pinning `expectedSha256`, with `409 UPLOAD_PENDING` until completed). Unified derived variants (`octo.file_variants`, RLS + `tenant_scope_fence`) store thumbnails and opt-in media optimizations (`src/media/video-transcode.ts`: `web_1080p`, `web_720p`, `web_opus`, `web_webp` with EXIF strip, `pdf_optimized`) — transcoding is **off by default** (`OCTO_VIDEO_TRANSCODE_ENABLED=false`), CPU-capped (`-threads` clamped `1..4`, concurrency `1`, shrink-only), and supports a remote offload hook (`OCTO_VIDEO_TRANSCODE_URL`). Gallery routes serve Zstd-stored assets through `/api/files/content` for transparent decompression (`?variant=` selects a derived variant).

Publishing copies the object to the public bucket and returns `<public base>/<fileId>` (`src/storage/publish-service.ts`). **R2 Infrequent Access (`STANDARD_IA`) tiering** (`src/storage/tiering.ts`, `POST /api/files/:id/tier`) transitions eligible R2 objects (`>= 128 KiB`, idempotent on same-tier calls) between `standard` and `standard_ia` while tracking `last_accessed_at`; cold-aware multimodal RAG annotates results with `storageTier` and rehydrates IA objects transparently (`503 ARCHIVE_UNAVAILABLE` if archived to Drive while Drive is disabled). Optional **Google Drive cold archival** (`src/storage/archive-service.ts`, `src/lib/archive-crypto.ts`) encrypts archived blobs server-side (`OCTOENC1` AES-256-GCM with per-workspace derived keys + `workspaceId:fileId` AAD) under opaque `<fileId>.octo.enc` filenames (`OCTO_ARCHIVE_ENCRYPTION_KEY`, falling back to `OCTO_MFA_SECRET`), copies, verifies decrypted SHA-256, records state, and only then removes the R2 copy. Authorized downloads, thumbnails, and signed visual-search links recall and decrypt archived files back to R2 automatically on demand, and `DELETE /api/files/:id` removes the Google Drive copy automatically. Octo is an **active indexed platform** (server-readable active bytes for OCR/search/embeddings/thumbnails), not a zero-knowledge blind file locker (see `PROJECT.md`). Archive and restore run as queued jobs (`src/jobs/worker.ts`, 1-minute drain, hourly `retentionDays` sweep). File states: `active_r2`, `archiving`, `archived_drive`, `restoring`, `reconciliation_required`.

### Document search (RAG v2 & multimodal)

**Ingest** (`src/rag/ingest.ts`): text is chunked by paragraph (800 characters, 100 overlap) with optional `collection`, `externalId` upsert, and JSONB `metadata`; single or batch (1–100) ingest is supported. PDFs are read page by page by a PaddleOCR-VL reader (`OCTO_READER_URL`), falling back to the PDF's text layer, and passages whose numbers are not on the page are dropped. When `OCTO_MULTIVECTOR_URL` is configured (comma-separated failover list), image uploads (`image/png`, `image/jpeg`, `image/webp`) and rendered PDF pages are also indexed via `pplx-embed-v2-late-0.6b` (MIT, 1024px max-side cap) + MUVERA into Qdrant's `muvera` + `multi_vector` (128d) lanes (with only the compact 1024d MUVERA vector stored in Postgres `octo.embeddings`); unreachable visual endpoints degrade gracefully without blocking uploads or `text`-space indexing. When `OCTO_AUDIO_EMBEDDING_URL` is configured (enabled by default on all workspaces; toggleable off per workspace via `PATCH /api/workspaces/:id { audioSearchEnabled: false }`), audio uploads (`audio/wav`, `audio/mpeg`, `audio/flac`, `audio/ogg`, `audio/mp4`, `audio/webm`) index on demand via `EmbeddingGemma 2` (Apache 2.0, 768d) into Qdrant's `audio` lane; workspaces that never upload audio files incur zero GPU or RAM overhead.

**Embeddings** (`src/rag/embeddings.ts`) come from any OpenAI-compatible endpoint (`OCTO_EMBEDDING_*`; default CPU text model `qwen3-embedding:0.6b`, native 1024d; on-demand `pplx-embed-v2-late-0.6b` + MUVERA via `OCTO_MULTIVECTOR_URL` for visual retrieval; on-demand `embeddinggemma-2` via `OCTO_AUDIO_EMBEDDING_URL` for 768d audio retrieval, enabled by default and toggleable off per workspace). Raw normalized 1024d vectors are stored as `halfvec(1024)` in Postgres `octo.embeddings` **without** PostgreSQL vector search indexes (`VectorChord` / `vchord` and `idx_embeddings_hnsw` were removed in Phase 3, freeing ~756 MB), keeping Postgres as a lightweight raw backup for ~85s `npm run qdrant:backfill` rebuilds while Qdrant serves all live vector & multi-vector searches. `scripts/reembed-rag.ts` rebuilds derived embeddings directly in place from canonical `octo.chunks` without touching chunks or re-running OCR.

**Search & Qdrant backend (`src/rag/qdrant-client.ts`, `src/server/qdrant-sync.ts`, `src/rag/embeddings.ts`):** When `OCTO_QDRANT_URL` is configured, **Qdrant** serves as the dedicated vector & multi-vector search engine (five named vector spaces: `text` 1024d, legacy `multimodal` 1024d, `muvera` 1024d HNSW Stage 1 visual prefetch, on-demand `audio` 768d `EmbeddingGemma 2` — all four using 2-bit asymmetric compression in RAM (`two_bits` stored + `scalar8bits` queries) with full-precision originals on disk for finalist rescoring — plus `multi_vector` 128d unquantized disk-backed `hnsw_config: { m: 0 }` `pplx-embed-v2-late-0.6b` Stage 2 `MaxSim` late-interaction reranking, with `is_tenant: true` `workspace_id` payload indexing) while **Postgres remains the canonical source of truth**:
- **Multi-lane visual, text & on-demand audio architecture (Slice M12 + ADR-11):** Plain-text chunks embed via `qwen3-embedding:0.6b` (`text` lane) + Postgres BM25 and are polished by `BGE-Reranker`. Images and rendered PDF pages (Step 2 after `PaddleOCR-VL` extracts exact text/tables with number-guard) embed via on-demand `pplx-embed-v2-late-0.6b` (MIT, ~1.2 GB uncompressed, 1024px cap) + official FastEmbed `MUVERA` (`OCTO_MULTIVECTOR_URL`), storing only the compact 1024d MUVERA vector in Postgres `octo.embeddings` (`halfvec(1024)`) and both `muvera` + `multi_vector` (`N x 128d`, ~60% smaller than 320d) in Qdrant. Visual multi-vector hits are ranked natively by Qdrant Stage 2 `MaxSim` (`params.quantization.rescore = true`) and are **never** sent to `BGE-Reranker`; `space: 'both'` fuses the BGE-ranked text arm and MaxSim-ranked visual arm by rank-based RRF (`k = 60`). Audio search (`audioSearchEnabled: true` by default, toggleable off per workspace) indexes audio uploads automatically and supports both dedicated `space: 'audio'` queries and `space: 'all'` (text + visual + audio in parallel via RRF, automatically skipping the audio model with zero GPU wake-up whenever a workspace has no indexed audio chunks). Proven by `verification/quint/MuveraMultiVectorIsolation.qnt` (5 safe invariants + 3 negative controls), `tests/unit/multivector-muvera.test.ts`, and `tests/unit/audio-lane.test.ts`.
- **Sync & drift invariants:** Every document ingest, re-ingest, rename, document delete, filtered bulk delete, and workspace delete runs best-effort inline sync with automatic durable retryable Postgres jobs (`qdrant_sync_version`, `qdrant_sync_rename`, `qdrant_delete_documents`). Queued rename retries re-read the canonical live title from Postgres (`dbGetDocumentTitleForQdrant`) so out-of-order jobs never regress a newer title and deleted docs clean up stale points. `scripts/backfill-qdrant.ts` (`npm run qdrant:backfill`) rebuilds the entire Qdrant collection idempotently from canonical Postgres rows, and `checkAndRepairQdrantDrift` (`npm run qdrant:drift` + daily scheduler in `src/server/queue.ts`) detects and repairs missing chunks or orphaned points automatically.
- **Permission & freshness guard:** Qdrant queries filter strictly by authenticated `workspace_id` + requested filters, return ranked chunk IDs + scores, and **always hydrate canonical chunk text, metadata, and media links from Postgres under live RLS**, fusing fast indexed BM25 lexical matches (`octo.search_chunks_bm25` + primary-key RLS join) and dropping any stale/deleted IDs automatically—so sync lag can never leak a deleted or unauthorized document. Verified by `verification/quint/QdrantSyncIsolation.qnt`, a 500-step deterministic fault-injection simulator (`tests/unit/qdrant-fault-simulation.test.ts`), and live multi-container CI tests (`tests/e2e/qdrant-distributed.spec.ts`).
- **Fallback:** When `OCTO_QDRANT_URL` is unset (or if Qdrant is temporarily unreachable), Octo falls back cleanly to `octo.match_chunks_hybrid` in Postgres (ParadeDB BM25 + `halfvec(1024)` `pgvector` cosine scan / FTS fallback). Filters (`collection`, `collections`, `metadata` JSONB operators, `modality`, `documentIds`, `titlePrefix`, `latestVersionOnly`), `minSimilarity`, and `space` (`text` | `multimodal` | `both`) apply inside retrieval before the final limit. When `space: 'both'` encounters an unreachable multimodal endpoint, the query degrades cleanly to `text` matches (`multimodalDegraded: true`); `space: 'multimodal'` fails closed with `503`. Requesting `includeMediaUrls: true` requires both `read` and `files` scopes and returns short-lived HMAC-signed `/api/files/content` URLs bound to the issuing API key's `keyId` (re-checked live against `octo.api_keys` and workspace membership on every fetch).

**Reranking** (`src/rag/rerank.ts`) is on by default when `OCTO_RERANK_URL` is set (and uses `OCTO_MULTIMODAL_RERANK_URL` first for visual/multimodal hits when configured). Both accept comma-separated failover URLs and fall back cleanly to fused RRF order if unreachable. `rerank: false` skips reranking.

### Knowledge ledger and graph (ArcadeDB)

Claims, evidence, beliefs and their links are recorded in Postgres with valid time, and you can ask what was believed as of a date (`query_claims_as_of`, `query_belief_as_of`).

**ArcadeDB (`src/graph/arcadedb-client.ts`, `src/routes/graph.ts`)** provides isolated per-workspace, per-namespace databases (`octo_ws_<uuid_hex>__<namespace>`), derived strictly server-side from the authenticated workspace and validated namespace slug, with encrypted per-DB `_ro` (`readonly`) and `_rw` (`admin`) credentials cataloged in `octo.workspace_graph_namespaces` under RLS + `tenant_scope_fence`:

- **Reserved `ledger` namespace:** **Postgres is canonical; the `ledger` graph is a rebuildable copy.** `POST /api/graph/project` (`src/graph/projector.ts`) rebuilds only `octo_ws_<uuid_hex>__ledger` and never touches app-owned namespaces. `/api/graph/execute` and `/api/graph/upsert` refuse `namespace: 'ledger'` (`400 RESERVED_NAMESPACE`).
- **App-owned namespaces (`default`, `code`, `editorial`, ...):** Adopters define their own vertex/edge schemas and direct typed edges via `POST /api/graph/upsert` and `POST /api/graph/execute` (`_rw` user, `/api/v1/command/<db>`), inspect them via `GET /api/graph/schema` and `GET /api/graph/namespaces`, and run read-only OpenCypher, ArcadeDB SQL, or Gremlin queries via `POST /api/graph/query` (single-pass read-only guard + `_ro` user on `/api/v1/query/<db>`). `/api/graph/health` reports `engine: 'arcadedb'`, watermark staleness, and namespace count. Octo's dashboard also exposes a built-in interactive Graph Explorer (`frontend/src/views/GraphView.tsx`, `frontend/src/lib/graph-layout.ts`) and Full-Screen Workspaces directory (`frontend/src/views/WorkspacesView.tsx`) directly over these authenticated APIs.

### Analytics

A workspace registers Zstd-compressed Parquet datasets stored at `workspaces/<ws>/lake/<slug>/v<n>/…` in R2 (`src/analytics/`). Every dataset registration, append, and compaction commits an ACID **DuckLake snapshot** in `octo.analytics_snapshots` (`src/analytics/snapshots.ts`, RLS + `tenant_scope_fence`, `SELECT ... FOR UPDATE`, `UNIQUE (dataset_id, snapshot_seq)`), exposing `GET /api/workspaces/:id/datasets/:slug/snapshots`, time-travel queries (`snapshotId` or `snapshotSeq`), and small-file Parquet+Zstd compaction (`POST .../compact`, `409 SNAPSHOT_CONFLICT` on concurrent writes, preserving historical parts for time travel). Queries are saved specs: one `SELECT` with typed parameters, validated against the dataset's schema. Each run starts a fresh in-process DuckDB that mounts the snapshot's Parquet parts as a view and writes derived Parquet outputs with explicit `COMPRESSION ZSTD`. `append: true` adds a partition to the newest version. A schedule (checked every 60 s) runs a spec when a new dataset version lands and writes the result into `analytics.<table>` in the workspace's own database, as that workspace's role (`src/analytics/sink.ts`). The reverse direction (**Postgres → Parquet**, `src/analytics/export.ts`, `src/server/analytics-export.ts`, `octo.analytics_exports`) exports a table from a workspace's Postgres database into a Zstd Parquet DuckLake dataset on a schedule or on demand (`schedule_pg_export`, `list_pg_exports`, `run_pg_export`), supporting both full snapshot and incremental watermark-append modes.

### Agent traces, evals & versioned prompts

`POST /api/workspaces/:id/otel/v1/traces` takes OpenTelemetry spans with a `write` key and forwards them unchanged to Phoenix under a project named after the workspace slug (`src/routes/traces.ts`). `GET …/otel/link` opens that project. Because Phoenix datasets, experiments, and prompts are global across one Phoenix instance, Octo isolates them per workspace: `src/routes/phoenix-datasets.ts` fences datasets/experiments/runs via `octo.phoenix_resources`, and `src/routes/phoenix-prompts.ts` gives every workspace its own private prompt bucket (`ws_<workspace_uuid_hex>__<name>`) while tracking prompt and `prompt_version` ownership in `octo.phoenix_resources` (under RLS + `tenant_scope_fence`). Both surfaces work natively with `arize-phoenix-client`, MCP tools (`list_prompts`, `create_prompt_version`, `get_prompt`, `list_prompt_versions`, `tag_prompt_version`, `delete_prompt`), and the zero-dependency `octo` CLI (`src/cli/index.ts`, `bin/octo.mjs`).

### UX analytics

`POST /api/workspaces/:id/ux-analytics` (owner or admin) creates an Umami team and website for the workspace, with replay masking on, and makes each member a Umami user. Owner and admin become team managers, operator a team member, member view-only (`src/lib/umami.ts`). People open Umami through its SSO link.

### Vault

The vault (`src/routes/vault.ts`) stores logins, tokens, URLs and notes, encrypted with AES-256-GCM (key derived from `OCTO_MFA_SECRET`). Only a person's session or an owner agent key can read a secret in plain text; ordinary API keys are refused. Other agents get:

- a **grant** (`octo_vault_…`, 1–72 h), which shows the inventory but no secrets;
- a **lease** (`octo_tmp_…`, up to 30 days, one item), which they use through the **relay**.

The relay (`/api/vault/relay/<route>`, `src/routes/vault-relay.ts`) swaps the lease for the real secret and forwards the request upstream. It follows only same-origin redirects. It scrubs the secret (raw, URL-encoded and Basic-auth forms) from every response header and body, so an echoing upstream cannot leak it back (#404).

## MCP

`src/mcp/server.ts` builds one MCP server with 52 tools across 11 allowlisted surfaces (`workspaces`, `keys`, `sql`, `files`, `rag`, `graph`, `ledger`, `analytics`, `ops`, `traces`, `ux`) plus `core` (`guide`, `whoami`, `room_brief`). It runs two ways: Streamable HTTP at `/mcp` (stateless, a fresh server per request) and stdio (`npm run mcp`).

**The MCP adapter adds no policy of its own.** Each tool calls the HTTP API over loopback with the caller's own token (`src/mcp/client.ts`), so a tool is refused exactly when the matching route would be.

**Keeping the tool list small and dumb-agent-safe:**
- **Capability gating (`restrictToCapabilities`):** At connect time the server asks `GET /api/capabilities` what the token may do and hides every tool it cannot use. A read-only key never sees `delete_file`; a workspace-scoped key never sees `create_workspace` and receives an explicit `limitations` hint in `whoami` so multi-connector agents do not substitute another app's `*_create_workspace` tool.
- **Thin progressive discovery (`/mcp?mode=thin`):** Exposes only 5 tools (`guide`, `whoami`, `room_brief`, `search_tools`, `call_tool`), cutting `tools/list` JSON payload by **94.24%** (`42,027 B → 2,419 B`). `search_tools` returns matching allowed tools with `exampleArgs` + JSON input schemas, plus `blockedMatches` (name, surface, and explicit refusal reason without schemas) for capability-disabled Octo tools so weak models stop immediately instead of looping or jumping connectors; `call_tool` validates arguments with Zod and fails closed on disallowed tools.
- **Surface scoping (`/mcp?surfaces=rag,graph,files`):** Exposes only the requested allowlisted surfaces plus `core`; unknown surfaces or invalid `mode` values fail closed with HTTP `400` (`INVALID_MCP_SURFACE` / `INVALID_MCP_MODE`) before server creation.
- **On-demand guides & cold-start evals:** `guide(topic)` returns concise usage notes and literal 1-line JSON examples (`brief`, `workspaces`, `files`, `rag`, `graph`, `ledger`, `analytics`, `traces`, `ux`, `recipes`, `vault`, `keys`). On-demand Promptfoo + OTLP/Phoenix cold-start evals live in `evals/mcp-cold-start/` (`npm run eval:mcp`).

## Code layout

Octo is a **modular monolith organized by feature**. One deployable API, one obvious place for each kind of thing.

```
src/
  routes/       one file per HTTP route family, listed in the ROUTES array in src/server/index.ts
  server/       composition root, request plumbing, the database module
    index.ts      builds the runtime and owns the dispatch loop (first handler to claim a request wins)
    db.ts         both pools, the request-identity AsyncLocalStorage, and every SQL store, in one file today
    auth-context.ts, confirm.ts, http.ts, oauth.ts, mcp-http.ts, provisioning.ts, query.ts, queue.ts, ...
  api/ auth/ media/ storage/ jobs/ rag/ graph/ analytics/ mcp/ sync/ backup/ triage/ qa/
                domain services, one folder per slice
  lib/          pure helpers with no I/O to Octo state (leaf)
  types/        shared types (leaf)
frontend/       its own Vite + React tree (TanStack Query + XState v5 machines in `src/machines/` + planned TanStack AI assistant chat) with its own eslint config
db/migrations/  SQL migrations, applied in filename order
```

`src/server/db.ts` is still a single file of about 4,000 lines. The planned split into `db-core.ts` (pools and request identity) and `db/<domain>.ts` stores has not landed. `.dependency-cruiser.cjs` already names those paths so the rules hold once it does.

### The layer rule

```
routes ──▶ services ──▶ src/server/db (barrel) ──▶ lib ──▶ types
```

One direction only; a lower layer never imports a higher one.

- **routes**: match a request, authenticate, call a service or the db module, shape the response. No SQL.
- **services** (`src/<domain>/`): business logic for a slice. Never import `src/routes/`.
- **db module** (`src/server/db.ts`): SQL, the pools and the request identity. The only module that may import `pg` or create an `AsyncLocalStorage`.
- **lib**, **types**: leaves.

`npm run lint:imports` (dependency-cruiser) runs inside the required `gates` check and fails CI on a wrong-way import. **Fix a violation by moving the code, not by widening a rule.** A carve-out needs owner approval and a `comment` naming its removal condition.

| You are adding | Put it in |
|---|---|
| An HTTP endpoint | `src/routes/<family>.ts`, plus one line in `ROUTES` if the family is new, plus a row in `tests/e2e/route-table.ts` (a unit test fails without it; the row gets the endpoint its isolation tests) |
| Business logic | `src/<domain>/<name>-service.ts` |
| SQL | `src/server/db.ts` (a `db/<domain>.ts` store once the split lands), imported through `src/server/db` |
| A request/response helper | `src/server/http.ts` |
| Auth or scope plumbing | `src/server/auth-context.ts` |
| A pure helper | `src/lib/` |
| A React component or page | `frontend/src/components/…`, `frontend/src/pages/` or `frontend/src/views/` |
| An MCP tool | `src/mcp/server.ts`, calling an existing HTTP route, plus its entry in `TOOL_ACTIONS` |

### Two load-bearing invariants

These break silently; the tests can stay green.

**1. Import order in `src/server/index.ts`.** The `.env` load and the `./runtime` import come after the `./db` imports, because `db.ts` and `provisioning.ts` read the environment at module load. Do not reorder them.

**2. Routes import database functions from `src/server/db`.** `tests/unit/ops-events-500-capture.test.ts` mocks that module by id. A route that reached around it would bypass the mock and the test would pass while testing nothing. The `barrel-is-the-db-surface` rule enforces this.

### Deliberate omissions

No web framework, no DI container, no ORM, no event bus. The raw-`http` ordered dispatch loop is the intended shape. Do not add machinery to "improve" it unless the owner asks.

## Product vs. Fleet Ownership Boundary

`octo-database` is strictly the open-source product repository; private fleet operations live separately:

- **`octo-database` owns the open-source product:** application code, database migrations, generic Dockerfiles/compose templates, stateless multi-instance plumbing (Postgres-backed confirm state and `OCTO_ROLE=api|worker|all`), HTTP/MCP/SQL surfaces, and Quint/TLA+ verification models.
- **`server-management` owns private fleet & ops:** Ansible host provisioning, VPS relays, NATS JetStream hub/leaf topology, Tailscale, Komodo Periphery/actions, Cloudflare Tunnels, domains, OpenBao secrets, and backup schedules.
- **Hard boundary:** Agents working in `octo-database` MUST NEVER commit Ansible inventories, NATS server topologies, personal hostnames/IPs, or fleet-specific deployment wiring here.

## Known gaps

These are true of `main` today. Each is a fact to plan around, not a decision. The race and failure ones are pinned as expected failures in `verification/tla/` (single-component TLC models) and `verification/quint/` (multi-component Quint models, see `verification/quint/README.md` and `docs/research/2026-12-05-machinery-upgrade-decisions-and-metrics.md`).

- **The nightly backup misses workspace databases.** `deploy/mac/backup.sh` runs `pg_dump -d postgres`, so only the control database is saved (#202).
- **Row-level security depends on configuration.** If `OCTO_DB_URL` and `OCTO_SERVICE_URL` are unset, both pools fall back to `DATABASE_URL`, a superuser, and RLS filters nothing (#111). Production sets both.
- **Two concurrent database provisions for one workspace** can both pass the "already provisioned" check; the loser would leave an orphaned database and role.
- **An archive job can prune bytes an on-demand recall just restored**, leaving the file `active_r2` with no R2 bytes until a restore job runs. Drive keeps its copy.
- **A request already past authentication finishes after its key is revoked.** Revocation stops new requests only.
- **A Phoenix request already past the cookie check is still forwarded** if the owner is demoted or the cookie expires just after the check. The next request is refused.
- **Deleting a whole workspace leaves its files** in R2 and Drive and reports them as `orphanedObjects`. (Deleting an individual archived file via `DELETE /api/files/:id` removes both the R2 object and its Google Drive archive copy.)
- **Revoking a key needs the `delete` scope but no confirmation.**
- **Google sign-in sends no OAuth `state` parameter**, and reads the `id_token` without checking its signature (it comes straight from Google's token endpoint).
- **Pre-M6 legacy rows in `octo.files` may retain `stored-<bytes>` in `content_hash`**; all new uploads since Slice M6 compute and store real SHA-256 checksums in `content_hash`.
