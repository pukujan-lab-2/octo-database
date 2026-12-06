# Slice M3 — Composable, Schema-Extensible Bitemporal Ledger Primitives

**Status:** Draft for owner lock  
**Related Issues:** `#114` (shared-workspace ledger gaps), `#28` (workspace-defined specs precedent)  
**Robustness Target:** Level 2 (bitemporal ACID integrity, RLS fence, metamorphic invariants, hidden holdout, production smoke)

---

## 1. PDD — Product Definition

**User / actor:** An adopter application or agent (e.g., `command-center`, research/decision engines, coding agents tracking architectural invariants and superseded decisions) that wants append-only history, independent valid-time & recorded-time axes, atomic supersession, and evidence provenance — shaped to its **own** domain ontology.

**Job:** Define or write domain records of any app-chosen `kind` (e.g., `decision`, `invariant`, `passage`, `candidate_merge`, `speaker_attribution`, `entity`) with structured JSONB `attributes` and `provenance`, connect arbitrary records with app-defined typed `links` (with scope & evidence refs), supersede records atomically without overwriting history, and query current or historical `as-of` state filtered by `kind`, `externalKey`, linked records, or JSONB metadata.

**Why now:**
- Octo's Slice 9 Epistemic Ledger (`src/routes/epistemic.ts`, `db/migrations/20261001040000_slice9_epistemic_schema.sql`) welds valuable bitemporal/provenance mechanics to a closed 7-kind dispatcher and hardcoded SQL `CHECK` enums (`believes|disbelieves|uncertain`, `SUPPORTS|CONTRADICTS|...`).
- Adopters whose domain doesn't fit those 7 nouns (e.g., `command-center`'s `passages`, `candidate_merges`, `entity_relations`) must abandon the ledger and re-implement bitemporal validity and supersession in raw Postgres.
- Long-running agent projects rely on separating **active truth** (`superseded_at IS NULL`) from **superseded history** (`as-of` reads) across *any* domain record type.

**In scope:**
1. **Strictly Additive Schema (`octo.ledger_*` tables in Postgres with RLS + `tenant_scope_fence`):**
   - `octo.ledger_schemas`: optional workspace-registered JSON schemas per `(workspace_id, kind, version)` (analogous to `octo.analytics_specs`). When a schema is registered for `kind` with `strict = true`, writes validate against it; unregistered kinds remain open so apps can iterate without friction.
   - `octo.ledger_records`: append-only bitemporal records carrying `(id, workspace_id, kind, external_key, title, payload JSONB, provenance JSONB, valid_from, valid_to, recorded_at, superseded_at, supersedes_id, content_hash, created_by)`. Uses Postgres `tstzrange(valid_from, valid_to)` generated/indexed range + server-computed SHA-256 `content_hash` when omitted.
   - `octo.ledger_links`: bitemporal typed directed links connecting any two ledger records `(id, workspace_id, from_record_id, to_record_id, relation TEXT, scope TEXT, attributes JSONB, provenance JSONB, valid_from, valid_to, recorded_at, superseded_at, supersedes_id, created_by)` — open `relation` slug (`^[a-zA-Z][a-zA-Z0-9_:-]{0,63}$`), no closed enum!
   - `octo.ledger_stances`: bitemporal perspective/actor stances on any record `(id, workspace_id, record_id, actor_key TEXT, stance TEXT, confidence NUMERIC(4,3), rationale TEXT, attributes JSONB, valid_from, valid_to, recorded_at, superseded_at, created_by)` — open `stance` token (e.g., `approved`, `rejected`, `believes`, `needs_review`, `deprecated`)!
2. **Composable HTTP + MCP Surface (`src/routes/ledger.ts`, `src/mcp/`):**
   - `POST /api/ledger/schemas` (`write`, `operator+`) & `GET /api/ledger/schemas` (`read`, `member+`): register/list optional per-workspace record schemas.
   - `POST /api/ledger/records` (`write`, `operator+`): append a record; if `supersedesId` is provided, atomically closes the prior record's `superseded_at = new.recorded_at` inside one Postgres transaction and verifies both records belong to the same workspace (rejects double-superseding an already-superseded record with `409 ALREADY_SUPERSEDED` unless `allowBranch: true`).
   - `POST /api/ledger/links` (`write`, `operator+`): append a typed link (with optional `supersedesId`).
   - `POST /api/ledger/stances` (`write`, `operator+`): append a perspective/actor stance on a record (closing prior active stance for the same `(recordId, actorKey)` when `supersedePrior: true`).
   - `POST /api/ledger/query` (`read`, `member+`): composable `as-of` query accepting `{ workspaceId, asOfRecorded?, asOfValid?, includeSuperseded?, kind?, kinds?, externalKey?, filter?: Record<string, unknown>, includeLinks?, includeStances?, limit?, cursor? }` — reusing `octo.metadata_matches` from M1 on `payload` and `provenance`!
   - `GET /api/ledger/records/:id/history` (`read`, `member+`): returns the full supersession lineage chain + links + stances for one record so agents can inspect *"why did this change?"*.
3. **Zero Breakage to Slice 9:** Existing `/api/epistemic/record`, `/api/epistemic/claims-as-of`, and `/api/epistemic/belief-as-of` remain untouched and green.
4. **Catalog & Fence Compliance:** Add all new routes to `tests/e2e/route-table.ts`, `OCTO_CAPABILITIES`, and `scripts/verify-key-scope-fence.ts`.

**Out of scope:**
- Removing or migrating legacy `/api/epistemic/*` rows (adopters migrate at their own pace).
- Automatic projection of `octo.ledger_*` into ArcadeDB (can be added cleanly in a small follow-up if needed).
- Building a custom JSON Schema compiler beyond lightweight Ajv / strict structural validation already available or minimal dependency.

**Reuse:**
- Existing `octo.metadata_matches` JSONB operator evaluator from Slice M1, `withTransaction` in `src/server/db.ts`, Slice 14 RLS `tenant_scope_fence`, `src/rag/pipeline.ts` `contentHash`, and `tests/e2e/route-isolation.spec.ts`.

**Observable success:**
- An app records custom `kind: 'decision'` and `kind: 'passage'` records with arbitrary JSON `payload`, links them with `relation: 'EVIDENCED_BY'` and `scope: 'fabrik-workshop'`, records a `stance: 'owner_approved'`, then supersedes the decision at `T2`.
- Querying `POST /api/ledger/query` with default `asOfRecorded = now` returns **only the new active decision**; querying with `asOfRecorded = T1` returns the **original decision** intact.
- `GET /api/ledger/records/:id/history` reconstructs the full `T1 -> T2` lineage with `content_hash` and `provenance`.

---

## 2. SDD — System and Interface Design

### Authority / Canonical State
- **Canonical:** PostgreSQL `octo.ledger_schemas`, `octo.ledger_records`, `octo.ledger_links`, `octo.ledger_stances` — append-only, RLS-fenced by `workspace_id` (`octo_app`).
- **Immutability rule:** No `DELETE` or payload `UPDATE` route exists on ledger records/links/stances; the only mutation allowed by RLS `UPDATE` policy is closing `superseded_at` inside a supersession transaction.

### Capabilities
| action | method | path | requiredScope | min role |
| --- | --- | --- | --- | --- |
| `ledger.schema.register` | POST | `/api/ledger/schemas` | `write` | operator |
| `ledger.schema.list` | GET | `/api/ledger/schemas` | `read` | member |
| `ledger.record` | POST | `/api/ledger/records` | `write` | operator |
| `ledger.link` | POST | `/api/ledger/links` | `write` | operator |
| `ledger.stance` | POST | `/api/ledger/stances` | `write` | operator |
| `ledger.query` | POST | `/api/ledger/query` | `read` | member |
| `ledger.history` | GET | `/api/ledger/records/:id/history` | `read` | member |

### Failure Boundary
- Cross-workspace `supersedesId`, `fromRecordId`, `toRecordId`, or `recordId` is rejected atomically (composite FK `(workspace_id, id)` + clean `400` / `404` response, never leaking existence of another workspace's UUID).
- `validTo <= validFrom` rejected with `400` and enforced by Postgres `CHECK (valid_to IS NULL OR valid_to > valid_from)`.
- Double-superseding an already-superseded record without `allowBranch: true` returns `409 ALREADY_SUPERSEDED` (preventing silent concurrent overwrite races!).
- When a workspace registers a `strict` schema for `kind`, non-conforming `payload` returns `422 SCHEMA_VALIDATION_FAILED` listing the failing field(s).

---

## 3. EVAL / TDD — Completion Oracle

### Public Deterministic Evals (TDD)
1. **Unit (`tests/unit/ledger-validation.test.ts`):** `kind`, `relation`, `stance`, `externalKey`, timestamp ordering, JSON schema validation (`required`, `type`, `enum`), and content-hash determinism.
2. **Fence & Contract:** `npm run typecheck`, `npm run lint:imports`, `tests/unit/route-table-drift.test.ts`, `scripts/verify-key-scope-fence.ts` (proving all 4 `octo.ledger_*` tables are fenced under `octo_app`).

### End-to-End User Evals (`tests/e2e/ledger-composable.spec.ts`)
1. Record custom `kind` (`decision`, `passage`, `entity`), link with custom `relation` + `scope`, attach custom `stance`, and query with `includeLinks: true, includeStances: true`.
2. Supersede at `T2`: default query returns only v2; `asOfRecorded: T1` returns v1; `history` returns `[v1, v2]` in lineage order.
3. Optional `strict` schema registration rejects invalid payload with `422` and accepts valid payload with `201`; unregistered kinds still write freely.
4. Double-supersede of v1 returns `409 ALREADY_SUPERSEDED` by default.
5. Cross-workspace link / supersede / query is refused (`403` / `404` with zero leak).
6. Existing `tests/e2e/epistemic-bitemporal.spec.ts` remains 100% green.

### Metamorphic / Property Evals
- **M3-MR-1 (Past Immutability Under Future Writes):** Recording or superseding any record at `T2 > T1` must never change the result set of `POST /api/ledger/query` evaluated at `asOfRecorded = T1`.
- **M3-MR-2 (Supersession Transitivity):** Chaining `r1 <- r2 <- r3` (with `T1 < T2 < T3`) means: at `T1` only `r1` is active; at `T2` only `r2` is active; at `T3` only `r3` is active; and `includeSuperseded: true` returns all 3 with exact `supersededAt` intervals.
- **M3-MR-3 (Content-Hash Determinism):** Two records with identical canonical `(kind, payload)` produce identical server-computed `contentHash` regardless of JSON key ordering.
- **M3-MR-4 (Cross-Axis Independence):** A retroactive correction recorded at `T3` with `validFrom = T1, validTo = T2` is invisible at `asOfRecorded = T2, asOfValid = T1.5` and visible at `asOfRecorded = T3, asOfValid = T1.5`.

### Hidden Holdout
- Maintained outside `octo-database` in `octo-machinery-hidden-holdouts.md` (Section M3).

### Production Smoke
- Register one custom `decision` record and one `supersedesId` revision in a disposable workspace on `octo-vps`, verify `asOfRecorded` time-travel and `history`, then delete the disposable workspace.

---

## 4. Hydrogen Work Order (Slice M3)

```text
Owning packet: docs/productization/slices/m3-composable-bitemporal-ledger.md
Repository path; base branch: ~/development/octo-db; main (after M2 merges)
One concrete user job: Ship composable, schema-extensible bitemporal ledger primitives (/api/ledger/*) supporting app-defined kinds, multi-entity typed links, open stances, optional workspace schemas, atomic supersession, and filtered as-of reads while leaving /api/epistemic/* intact.
In-scope changes:
  - db/migrations/<ts>_composable_bitemporal_ledger.sql (octo.ledger_schemas, ledger_records, ledger_links, ledger_stances + RLS + tenant_scope_fence)
  - src/ledger/validation.ts (pure validator + canonical JSON content hash)
  - src/server/db.ts, src/routes/ledger.ts, src/server/index.ts (register handleLedgerRoutes)
  - src/api/capabilities.ts, src/mcp/client.ts, src/mcp/server.ts, scripts/verify-key-scope-fence.ts
  - tests/e2e/route-table.ts, tests/unit/ledger-validation.test.ts, tests/e2e/ledger-composable.spec.ts
Explicit exclusions: Do not break or drop /api/epistemic/*; do not build automatic ArcadeDB projection hooks in this slice.
Required checks: npm run typecheck, npm run lint:imports, npm test, CI gates (including verify-key-scope-fence and epistemic-bitemporal.spec.ts).
Delivery: Open PR targeting main and arm `gh pr merge <n> --auto --squash`.
```
