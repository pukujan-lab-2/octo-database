# Slice M2 — ArcadeDB Graph Machinery (Replaces FalkorDB)

**Status:** Draft for owner lock  
**Related Issues:** `#19` (FalkorDB citation graph isolation), `#77` (graph_projections scope fence), `#42` (RAG graph step)  
**Robustness Target:** Level 2 (live ArcadeDB in CI `gates`, engine-level per-workspace DB & user isolation, metamorphic invariants, hidden holdout, production smoke)

---

## 1. PDD — Product Definition

**User / actor:** An adopter application or AI agent (e.g., `command-center`, coding AST/SCIP indexers, legal citation engines) that needs a real, app-owned property graph with direct typed entity-to-entity edges, arbitrary node/edge schemas, 4+ hop traversals, and native graph algorithms inside its Octo workspace.

**Job:** Create and evolve an app-owned graph schema (vertex types, edge types, properties, indexes), write/upsert nodes and direct typed edges, and run read-only or multi-hop/algorithmic queries (OpenCypher, ArcadeDB SQL, or Gremlin) inside a workspace-isolated ArcadeDB database — without exposing engine credentials and without Epistemic Ledger rebuilds ever wiping app graphs.

**Why now:**
- Octo's current FalkorDB surface (`src/routes/graph.ts`, `src/graph/projector.ts`) is strictly read-only (`GRAPH.RO_QUERY`), has zero engine-level tenancy (single `requirepass`), is SSPLv1/AGPLv3, and only exists as a destroy-and-rebuild projection of the Epistemic Ledger (`Entity`/`Claim`/`Evidence` with 0 direct entity-to-entity edges).
- Replacing FalkorDB with **ArcadeDB (Apache 2.0)** gives Octo native multi-database isolation, per-database `_ro`/`_rw` users, O(1) index-free adjacency, 4–10+ hop traversal, OpenCypher + SQL + Gremlin, and 70+ graph algorithms in one self-hosted container.

**In scope:**
1. **Container Swap (`octo-graph`):** Replace `falkordb/falkordb-server:6.0.1` with pinned `arcadedata/arcadedb` (Apache 2.0) in `deploy/gravebuster/docker-compose.yml`, `deploy/local/docker-compose.yml`, and `.github/workflows/gates.yml` (with bounded JVM heap via `JAVA_OPTS` and persistent `octo-graph-data` volume). Remove the `falkordb` npm dependency once cut over.
2. **Server-Derived Multi-Database & Namespace Isolation (`src/graph/arcadedb-client.ts`):**
   - Server derives database names strictly from authenticated `(workspaceId, namespace)` -> `octo_ws_<uuid_hex>__<namespace>` (where `namespace` matches `^[a-z][a-z0-9_]{0,31}$`). Callers **never** supply raw ArcadeDB database names.
   - Reserved namespace `ledger` (`octo_ws_<uuid_hex>__ledger`) holds the optional Epistemic Ledger projection so `POST /api/graph/project` **never** deletes or touches app-owned namespaces (e.g., `default`, `code`, `editorial`, `citations`).
   - Lazy database + per-database user provisioning: on first access to `(workspaceId, namespace)`, Octo creates the ArcadeDB database and provisions scoped `_ro` (read-only) and `_rw` (read-write) users stored encrypted (reusing `src/lib/mfa.ts` `encryptSecret`/`decryptSecret` pattern).
3. **Adopter-Controlled Graph HTTP + MCP API (`src/routes/graph.ts`, `src/mcp/`):**
   - `POST /api/graph/query` (`read` scope, `member+`): executes read-only query (`language: 'cypher' | 'sql' | 'gremlin'`, default `'cypher'`, optional `namespace` defaulting to `'ledger'` when omitted for backward compatibility with existing ledger queries, or explicit `'default'`/`<app-ns>`, `params`, `timeoutMs`). Authenticates to ArcadeDB as the namespace's **`_ro` user** AND uses ArcadeDB's read-only `/api/v1/query/<db>` endpoint.
   - `POST /api/graph/execute` (`write` scope, `operator+`): executes transactional read-write Cypher / SQL / Gremlin or schema DDL (`CREATE VERTEX TYPE`, `CREATE EDGE TYPE`, `CREATE INDEX`) against an app namespace (refuses `namespace === 'ledger'` so ledger projections stay projection-owned!). Authenticates as the namespace's `_rw` user via `/api/v1/command/<db>`.
   - `POST /api/graph/upsert` (`write` scope, `operator+`): structured batch node + typed edge upsert (`namespace`, `nodes: [{ type, key, properties }]`, `edges: [{ type, fromType, fromKey, toType, toKey, properties? }]`, auto-creating vertex/edge types & key indexes if needed) so agents can populate graphs cleanly without hand-escaping Cypher.
   - `GET /api/graph/schema` (`read` scope, `member+`): `?workspaceId=<uuid>&namespace=<ns>` returns vertex types, edge types, properties, indexes, and counts for that namespace.
   - `GET /api/graph/namespaces` (`read` scope, `member+`): lists provisioned graph namespaces for the workspace.
   - `POST /api/graph/project` (`write` scope, `operator+`): updated projector (`src/graph/projector.ts`) targets **only** `namespace = 'ledger'`, preserving all existing `Entity`/`Claim`/`Evidence`/`Perspective`/`Belief` + `SUBJECT`/`ABOUT`/`HELD_BY`/`CITES`/`RELATES` semantics.
   - `GET /api/graph/health` (`read` scope, `member+`): preserves existing projection staleness/watermark fields plus reports `engine: 'arcadedb'` and workspace namespace count.
4. **Capabilities & Route Table:** Add `graph.execute`, `graph.upsert`, `graph.schema`, `graph.namespaces` to `OCTO_CAPABILITIES` (`src/api/capabilities.ts`), `tests/e2e/route-table.ts`, and `src/mcp/` (`TOOL_ACTIONS`).
5. **Catalog Migration:** Add `octo.workspace_graph_namespaces` table (with RLS + `tenant_scope_fence`!) tracking `(workspace_id, namespace, db_name, ro_user, ro_password_enc, rw_user, rw_password_enc, created_at)` and add it to `scripts/verify-key-scope-fence.ts`.

**Out of scope:**
- Storing RAG vectors or replacing Postgres RAG inside ArcadeDB (RAG stays in Postgres ParadeDB + VectorChord per Split A).
- Exposing ArcadeDB Studio UI or raw Bolt/HTTP ports to external clients (ArcadeDB stays on `octo-internal` only).
- Automatic real-time ledger-to-graph streaming sync on every `/api/epistemic/record` write (deferred).

**Reuse:**
- Existing `src/lib/mfa.ts` AES-256-GCM encryption for stored per-DB credentials, existing `src/routes/graph.ts` auth/fence ordering (check auth/scope/workspace BEFORE probing `graphClient`), existing `octo.graph_projections` table for ledger watermark tracking, and Node 22 native `fetch` against ArcadeDB's HTTP JSON API (zero native driver dependencies).

**Observable success:**
- An adopter creates custom vertex types (`Person`, `Organization`, `Event`) and direct typed edges (`HOSTED {scope}`, `SPOKE_AT {role}`) in `namespace: 'editorial'` via `/api/graph/upsert` or `/api/graph/execute` and traverses 4+ hops via `/api/graph/query` (`cypher` or `sql`).
- Running `POST /api/graph/project` rebuilds `namespace: 'ledger'` and leaves `namespace: 'editorial'` **100% untouched**.
- A `read`-scoped key calling `POST /api/graph/query` with a mutating Cypher/SQL statement (`CREATE`, `DELETE`, `DROP`) is rejected at **both** Octo's route layer and ArcadeDB's `_ro` engine layer.
- A key scoped to Workspace A cannot read, mutate, or discover databases belonging to Workspace B.

---

## 2. SDD — System and Interface Design

### Authority / Canonical State
- **App-owned namespaces (`default`, `code`, `editorial`, ...):** ArcadeDB (`octo_ws_<uuid_hex>__<ns>`) is canonical for app-written graph topology. Vertices reference Postgres rows/chunks/files by stable UUIDs (`docId`, `chunkId`, `fileId`, `recordId`).
- **`ledger` namespace (`octo_ws_<uuid_hex>__ledger`):** Rebuildable projection of canonical Postgres `octo.epistemic_*` tables.
- **Catalog (`octo.workspace_graph_namespaces` in Postgres):** Owns workspace-to-database mapping and encrypted `_ro`/`_rw` credentials under RLS + `tenant_scope_fence`.

### Database Naming & Engine-Level Tenancy
```ts
// Server-derived only; never accepted raw from caller.
// Workspace UUID stripped of hyphens (32 hex chars) + validated namespace slug.
export function arcadeDbName(workspaceId: string, namespace = 'ledger'): string {
  // Validates UUID_PATTERN and NAMESPACE_RE (/^[a-z][a-z0-9_]{0,31}$/)
  return `octo_ws_${workspaceId.toLowerCase().replace(/-/g, '')}__${namespace}`;
}
```
- ArcadeDB runs inside `octo-internal` with no published host port (`ARCADEDB_ROOT_PASSWORD` / `OCTO_GRAPH_PASSWORD` held only by `octo-api`).
- Every read request authenticates to `/api/v1/query/<db>` using the namespace's `_ro` user; every write request authenticates to `/api/v1/command/<db>` using the namespace's `_rw` user.
- Query timeouts enforced via ArcadeDB `limit` / `timeout` + `AbortSignal.timeout(queryTimeoutMs)`.

### Capabilities
| action | method | path | requiredScope | min role |
| --- | --- | --- | --- | --- |
| `graph.query` | POST | `/api/graph/query` | `read` | member |
| `graph.execute` | POST | `/api/graph/execute` | `write` | operator |
| `graph.upsert` | POST | `/api/graph/upsert` | `write` | operator |
| `graph.schema` | GET | `/api/graph/schema` | `read` | member |
| `graph.namespaces` | GET | `/api/graph/namespaces` | `read` | member |
| `graph.project` | POST | `/api/graph/project` | `write` | operator |
| `graph.health` | GET | `/api/graph/health` | `read` | member |

### Failure Boundary
- Auth, scope, workspace binding, and membership run **before** checking `graphClient` (`503 GRAPH_NOT_CONFIGURED`).
- `POST /api/graph/execute` and `POST /api/graph/upsert` reject `namespace: 'ledger'` with `400 RESERVED_NAMESPACE` (protects canonical ledger projection integrity).
- Invalid `namespace` (path traversal, uppercase, SQL/URL chars) returns `400 INVALID_NAMESPACE` before any engine call.
- Mutating commands submitted to `POST /api/graph/query` fail closed (`400` or `403` from ArcadeDB `/api/v1/query` + `_ro` user).
- Missing/unprovisioned namespace on `POST /api/graph/query` returns `{ rows: [], metadata: [] }` (matching existing unprojected-workspace behavior).

---

## 3. EVAL / TDD — Completion Oracle

### Public Deterministic Evals (TDD)
1. **Unit (`tests/unit/arcadedb-client.test.ts`):** DB name derivation, strict UUID + namespace regex rejection (path traversal, injection), read vs. write endpoint & `_ro`/`_rw` auth routing, unprovisioned DB empty-read handling, timeout handling, retry after transient failure.
2. **Unit (`tests/unit/graph-projector.test.ts`):** Updated for ArcadeDB projector targeting `namespace = 'ledger'` exclusively, flattening dates/provenance JSON, indexing merge keys before upserts.
3. **Fence & Contract:** `npm run typecheck`, `npm run lint:imports`, `tests/unit/route-table-drift.test.ts`, `tests/unit/mcp-server.test.ts`, `scripts/verify-key-scope-fence.ts` (covering `octo.workspace_graph_namespaces`).

### End-to-End User Evals (`tests/e2e/graph-arcadedb-machinery.spec.ts` + updated `graph-read.spec.ts` & `graph-projection.spec.ts`)
1. Auth/scope/membership fence checked before `503` on all 7 graph routes.
2. `POST /api/graph/upsert` creates custom vertex types (`Organization`, `Person`, `Event`, `Talk`), direct typed edges (`HOSTED`, `SPOKE_AT`, `INSPIRED_BY`) with properties, and `POST /api/graph/query` traverses 4 hops in OpenCypher and returns expected paths.
3. `POST /api/graph/execute` runs custom schema DDL + parameterized write Cypher/SQL in `namespace: 'code'` and `GET /api/graph/schema` reflects the created types/indexes.
4. `POST /api/graph/project` rebuilds `namespace: 'ledger'` and existing `Entity`/`Claim`/`Evidence` queries succeed **while `namespace: 'editorial'` and `namespace: 'code'` remain intact**.
5. Read-only enforcement: a `read` key submitting `CREATE (n:Evil {id: 1})` or `DROP TYPE ...` to `/api/graph/query` is rejected and creates 0 nodes.
6. Cross-workspace isolation: Workspace A's key cannot query, execute, upsert, or list Workspace B's namespaces.

### Metamorphic / Property Evals
- **M2-MR-1 (Upsert Idempotency):** Submitting the exact same `/api/graph/upsert` batch twice yields identical vertex count, edge count, and property values (zero duplicate vertices or edges).
- **M2-MR-2 (Ledger Rebuild Non-Interference):** For any app namespace `N != 'ledger'`, the full vertex/edge multiset of `N` before and after `POST /api/graph/project` is strictly identical.
- **M2-MR-3 (Read-Write Scope Separation):** Any write statement accepted by `POST /api/graph/execute` with a `write` key must be refused when sent to `POST /api/graph/query` with a `read` key (and must leave graph state byte-for-byte unchanged).
- **M2-MR-4 (Language Equivalence):** A 2-hop neighborhood query expressed in OpenCypher and in ArcadeDB SQL over the same namespace returns the exact same set of neighbor IDs.
- **M2-MR-5 (MCP/HTTP Parity):** Calling `query_graph`, `execute_graph`, `upsert_graph`, and `graph_schema` over MCP returns equivalent results and identical authorization refusals as direct HTTP.

### Hidden Holdout
- Maintained outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M2).

### Production Smoke
- Deploy `octo-graph` (ArcadeDB) on `octo-vps`, run `POST /api/graph/project` for existing workspaces with epistemic rows, verify `GET /api/graph/health` returns `engine: 'arcadedb', stale: false`, upsert a 3-node fixture in a test workspace's `smoke` namespace, verify 2-hop traversal + non-interference after ledger project, then clean up test workspace.

---

## 4. Hydrogen Work Order (Slice M2)

```text
Owning packet: docs/productization/slices/m2-arcadedb-graph-machinery.md
Repository path; base branch: ~/development/octo-db; main (after M1 merges)
One concrete user job: Replace FalkorDB with ArcadeDB (Apache 2.0) and ship isolated per-workspace, per-namespace read/write graph machinery (Cypher/SQL/Gremlin, batch upsert, schema introspection) while isolating Epistemic Ledger projection into the reserved `ledger` namespace.
In-scope changes:
  - deploy/gravebuster/docker-compose.yml, deploy/local/docker-compose.yml, .github/workflows/gates.yml (replace falkordb service with arcadedata/arcadedb)
  - package.json (remove falkordb dependency after cutover)
  - db/migrations/<ts>_arcadedb_graph_namespaces.sql (octo.workspace_graph_namespaces with RLS + tenant_scope_fence)
  - src/graph/arcadedb-client.ts (replace falkordb-client.ts), src/graph/projector.ts, src/server/runtime.ts, src/server/db.ts, src/routes/graph.ts
  - src/api/capabilities.ts, src/mcp/client.ts, src/mcp/server.ts, scripts/verify-key-scope-fence.ts
  - tests/e2e/route-table.ts, tests/unit/arcadedb-client.test.ts, tests/unit/graph-projector.test.ts, tests/e2e/graph-arcadedb-machinery.spec.ts, update graph-read.spec.ts & graph-projection.spec.ts
Explicit exclusions: Do not move RAG vectors into ArcadeDB; do not expose ArcadeDB ports externally; do not modify Epistemic Ledger ontology (M3).
Required checks: npm run typecheck, npm run lint:imports, npm test, CI gates (with live ArcadeDB service container).
Delivery: Open PR targeting main and arm `gh pr merge <n> --auto --squash`.
```
