# Slice M9 — DuckLake ACID Snapshots, Time-Travel Queries & Small-File Parquet+Zstd Compaction

**Status:** Owner-approved for execution (additive on top of Slice 7 Postgres + R2 Parquet Zstd + DuckDB analytics lake; all prior analytics endpoints & immutable versions preserved)  
**Robustness Target:** Level 2 (TDD + metamorphic invariants + RLS key-scope fence + live E2E)

---

## 1. PDD — Product Definition

**User / actor:** Adopter applications, data pipelines, and AI agents using Octo's analytics lake that repeatedly append Parquet partitions, need reproducible historical time-travel queries, require optimistic concurrency protection against lost writes, and want on-demand small-file compaction into single Parquet+Zstd files without breaking historical snapshots.

**Job:**
1. Record an atomic, monotonically sequenced snapshot (`octo.analytics_snapshots`) on every dataset `register`, `append`, and `compact` operation inside a Postgres transaction locking the owning dataset row (`SELECT ... FOR UPDATE`).
2. Enforce optimistic concurrency via optional `expectedSnapshotId` / `expectedSnapshotSeq` on appends and compactions, aborting cleanly with `409 SNAPSHOT_CONFLICT` when the dataset moved concurrently.
3. Expose snapshot history per dataset via `GET /api/workspaces/:id/datasets/:slug/snapshots` (`read`, `member+`) with `{ id, datasetVersionId, snapshotSeq, parentSnapshotId, operation, rowCount, fileCount, totalBytes, createdAt }`.
4. Extend `POST /api/workspaces/:id/analytics/queries` with optional `snapshotId` (UUID) or `snapshotSeq` (integer) so DuckDB executes strictly over that historical snapshot's exact `part_keys` — even after subsequent appends or compactions.
5. Expose small-file Parquet+Zstd compaction via `POST /api/workspaces/:id/datasets/:slug/compact` (`write`, `operator+`): idempotent no-op when `file_count <= 1`; otherwise merges active parts in DuckDB with `COMPRESSION ZSTD`, writes a new compacted Parquet object without deleting historical parts, and commits an ACID `compact` snapshot (`file_count: 1`).

**Out of scope:**
- Deleting or garbage-collecting historical Parquet files still referenced by prior snapshots.
- Altering existing Slice 7 dataset registration, spec, schedule, or result contracts.

---

## 2. SDD — System and Interface Design

### Schema Migration (`db/migrations/20261210000000_ducklake_analytics_snapshots.sql`)
- Creates `octo.analytics_snapshots` referencing `octo.workspaces`, `octo.datasets`, `octo.dataset_versions`, `octo.analytics_snapshots` (`parent_snapshot_id`), and `octo.principals`.
- Enforces `operation IN ('register', 'append', 'compact')` and `UNIQUE (dataset_id, snapshot_seq)`.
- Enables Row-Level Security with:
  - `analytics_snapshots_select_member` (`is_workspace_member`)
  - `analytics_snapshots_insert_operator` (`owner | admin | operator`)
  - `analytics_snapshots_update_operator` (`owner | admin | operator`)
  - `analytics_snapshots_delete_admin` (`owner | admin`)
  - `AS RESTRICTIVE tenant_scope_fence` (`octo.current_workspace_id()`)
- Grants `SELECT, INSERT, UPDATE, DELETE` to `authenticated` (inherited by `octo_app` and `octo_service`).
- Registered in `scripts/verify-key-scope-fence.ts` (`ANALYTICS_TABLES`).

### ACID Snapshots & Compaction Service (`src/analytics/snapshots.ts`, `src/analytics/engine.ts`, `src/analytics/paths.ts`, `src/server/db.ts`)
- `dbRegisterDatasetVersion` locks `octo.datasets` with `FOR UPDATE`, backfills any legacy pre-M9 `dataset_versions` rows missing snapshots, validates `expectedSnapshotId`/`expectedSnapshotSeq` (`409 SNAPSHOT_CONFLICT` on mismatch), carries active `part_keys` from the latest snapshot on `append`, writes objects, inserts `dataset_versions`, and inserts `analytics_snapshots` with `snapshot_seq = prev + 1` in one transaction.
- `compactParquetFiles` in `src/analytics/engine.ts` merges active Parquet parts via `COPY (SELECT * FROM read_parquet([...])) TO 'compacted.parquet' (FORMAT PARQUET, COMPRESSION ZSTD)` in an isolated temp directory.
- `compactedPartKey` in `src/analytics/paths.ts` derives `workspaces/<ws>/lake/<slug>/v<n>/compacted-<snapshotSeq>-<uuid>.parquet` and asserts `assertWorkspaceKey`.
- `compactDatasetSnapshot` in `src/analytics/snapshots.ts`:
  - Checks optimistic concurrency expectation first (`409 SNAPSHOT_CONFLICT`).
  - Short-circuits idempotently (`200 { compacted: false, snapshot }`) when `fileCount <= 1`.
  - Downloads active parts, compacts via DuckDB Zstd, uploads the new object (never deleting prior parts), and commits via `dbCommitCompactionSnapshot` under `SELECT ... FOR UPDATE` (cleaning up only the newly uploaded unreferenced object and returning `409 SNAPSHOT_CONFLICT` if the dataset moved concurrently).

### HTTP Surface (`src/routes/analytics.ts`, `src/analytics/job.ts`, `src/api/capabilities.ts`, `tests/e2e/route-table.ts`)
- `GET /api/workspaces/:id/datasets/:slug/snapshots` (`analytics.snapshots.list`, `read`, `member+`): optional `?order=asc|desc` (default `asc`).
- `POST /api/workspaces/:id/datasets/:slug/compact` (`analytics.datasets.compact`, `write`, `operator+`): optional `{ expectedSnapshotId?, expectedSnapshotSeq? }`.
- `POST /api/workspaces/:id/analytics/queries`: accepts optional `snapshotId` or `snapshotSeq`, verifies ownership in `workspaceId` & dataset (`404 SNAPSHOT_NOT_FOUND` on miss or cross-workspace reference), pins `snapshotId` into the `analytics_query` job payload and default idempotency key, and runs DuckDB over that snapshot's exact `part_keys`.

---

## 3. EVAL / TDD — Completion Oracle

1. **Unit & Metamorphic (`tests/unit/analytics-snapshots.test.ts`):**
   - Monotonic `nextSnapshotSeq` progression and `parseSnapshotExpectation` validation.
   - Optimistic concurrency `checkSnapshotExpectation` conflict detection (stale ID, stale seq, null latest).
   - DuckDB Parquet+Zstd compaction row parity across 4 small Parquet files + Zstd codec verification in Parquet metadata.
   - `compactDatasetSnapshot` idempotent no-op when `fileCount <= 1`, concurrent move conflict detection (`409 SNAPSHOT_CONFLICT`), and preservation of prior part objects.
2. **E2E (`tests/e2e/analytics-ducklake.spec.ts` + `tests/e2e/route-isolation.spec.ts`):**
   - Register v1 (3 rows) -> append v2 (2 rows, total 5) -> list snapshots (`[1, 2]`) -> query latest (5 rows) -> time-travel query at snapshot 1 (exact 3 rows) -> append 2 more parts -> compact (`fileCount: 1`, `operation: 'compact'`, exact total rows) -> time-travel to snapshot 1 STILL returns exact 3 rows -> idempotent second compact (`compacted: false`) -> stale `expectedSnapshotId` returns `409 SNAPSHOT_CONFLICT` -> cross-workspace & role refusals (`403`/`404`).
   - `scripts/verify-key-scope-fence.ts`, `scripts/verify-analytics.ts`, `tests/unit/route-table-drift.test.ts`, and `tests/e2e/route-isolation.spec.ts` all pass.
