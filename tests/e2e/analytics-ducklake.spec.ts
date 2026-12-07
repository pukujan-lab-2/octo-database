/**
 * Playwright E2E: DuckLake ACID Snapshots, Time-Travel Queries & Small-File
 * Parquet+Zstd Compaction (Slice M9).
 *
 * Exercises the complete lifecycle over the live RLS-fenced HTTP server:
 *   1. Register v1 (3 rows, 1 part) -> snapshot 1 (`operation: 'register'`)
 *   2. Append v2 (2 rows, total 5) -> snapshot 2 (`operation: 'append'`)
 *   3. List snapshots (`[1, 2]`, ascending & descending)
 *   4. Query latest (5 rows) vs time-travel at snapshot 1 (exact 3 rows)
 *   5. Append 2 more parts (v3 +2 rows, v4 +2 rows -> 9 rows, 4 parts)
 *   6. Compact (`fileCount: 1`, `operation: 'compact'`, exact 9 rows)
 *   7. Query latest post-compaction (9 rows) AND time-travel to snapshot 1
 *      post-compaction (STILL exact 3 rows, proving historical parts are preserved)
 *   8. Idempotent second compact (`compacted: false`, no new snapshot)
 *   9. Optimistic concurrency: stale `expectedSnapshotId` / `expectedSnapshotSeq`
 *      on append and compact returns `409 SNAPSHOT_CONFLICT`
 *  10. Isolation & RBAC: cross-workspace refusals (`403`/`404`), read-only key
 *      refusal (`403`), and plain `member` role refusal (`403`) on compact.
 */

import { expect, test, APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';
import { FIXTURE_SCHEMA, FixtureRow, parquetBytes } from '../../scripts/analytics-fixture';

interface GuestSession {
  principal: { id: string; email: string; isGuest: boolean };
  workspace: { id: string; slug: string; role: string };
  sessionToken: string;
}

interface MintedKey {
  apiKey: { id: string; workspaceId: string | null; scopes: string[] };
  rawSecret: string;
}

interface SnapshotSummary {
  id: string;
  datasetVersionId: string;
  snapshotSeq: number;
  parentSnapshotId: string | null;
  operation: 'register' | 'append' | 'compact';
  rowCount: number;
  fileCount: number;
  totalBytes: number;
  createdAt: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function createGuest(request: APIRequestContext, label: string): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `DuckLake ${label} ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const session = (await response.json()) as GuestSession;
  await setConfirmSecret(request, session.sessionToken);
  return session;
}

async function mintKey(
  request: APIRequestContext,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<MintedKey> {
  const response = await request.post('/api/keys', {
    headers: bearer(sessionToken),
    data: { name: `ducklake key ${randomUUID()}`, workspaceId, scopes, confirmSecret: CONFIRM_SECRET },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as MintedKey;
}

async function partPayload(partition: string, rows: FixtureRow[]) {
  return {
    partition,
    dataBase64: (await parquetBytes(rows)).toString('base64'),
  };
}

async function runSpecQuery(
  request: APIRequestContext,
  token: string,
  workspaceId: string,
  body: Record<string, unknown>
): Promise<{
  snapshotId?: string;
  snapshotSeq?: number;
  rows: Array<Record<string, unknown>>;
}> {
  const submitted = await request.post(`/api/workspaces/${workspaceId}/analytics/queries`, {
    headers: bearer(token),
    data: { idempotencyKey: `dl-${randomUUID()}`, ...body },
  });
  expect(submitted.status()).toBe(201);
  const submittedJson = (await submitted.json()) as {
    job: { id: string };
    snapshotId?: string;
    snapshotSeq?: number;
  };

  const drain = await request.post(`/api/jobs/run?workspaceId=${workspaceId}`, {
    headers: bearer(token),
  });
  expect(drain.status()).toBe(200);

  const status = await request.get(
    `/api/workspaces/${workspaceId}/analytics/queries/${submittedJson.job.id}`,
    { headers: bearer(token) }
  );
  expect(status.status()).toBe(200);
  const jobStatus = (await status.json()) as {
    state: string;
    errorCode: string | null;
    errorSummary: string | null;
    resultId: string | null;
  };
  expect(jobStatus.errorCode, jobStatus.errorSummary ?? '').toBeNull();
  expect(jobStatus.state).toBe('completed');
  expect(jobStatus.resultId).toBeTruthy();

  const rowsResp = await request.get(
    `/api/workspaces/${workspaceId}/analytics/results/${jobStatus.resultId}/rows`,
    { headers: bearer(token) }
  );
  expect(rowsResp.status()).toBe(200);
  const rowsJson = (await rowsResp.json()) as { rows: Array<Record<string, unknown>> };
  return {
    snapshotId: submittedJson.snapshotId,
    snapshotSeq: submittedJson.snapshotSeq,
    rows: rowsJson.rows,
  };
}

const V1_ROWS: FixtureRow[] = [
  { job_type: 'archive_file', state: 'failed', created_at: '2026-01-02 00:00:00' },
  { job_type: 'archive_file', state: 'completed', created_at: '2026-01-03 00:00:00' },
  { job_type: 'thumbnail', state: 'failed', created_at: '2026-01-04 00:00:00' },
];

const V2_ROWS: FixtureRow[] = [
  { job_type: 'thumbnail', state: 'failed', created_at: '2026-02-05 00:00:00' },
  { job_type: 'thumbnail', state: 'completed', created_at: '2026-02-06 00:00:00' },
];

const V3_ROWS: FixtureRow[] = [
  { job_type: 'media_transcode', state: 'failed', created_at: '2026-03-07 00:00:00' },
  { job_type: 'media_transcode', state: 'completed', created_at: '2026-03-08 00:00:00' },
];

const V4_ROWS: FixtureRow[] = [
  { job_type: 'archive_file', state: 'failed', created_at: '2026-04-09 00:00:00' },
  { job_type: 'archive_file', state: 'failed', created_at: '2026-04-10 00:00:00' },
];

test.describe('DuckLake ACID snapshots, time-travel & Parquet+Zstd compaction (Slice M9)', () => {
  test('full lifecycle: register, append, time-travel, compact, idempotent compact, optimistic lock, and isolation', async ({
    request,
  }) => {
    const owner = await createGuest(request, 'owner');
    const stranger = await createGuest(request, 'stranger');
    const member = await createGuest(request, 'member');
    const workspaceId = owner.workspace.id;
    const slug = 'ducklake-jobs';

    // Add `member` as a read-only member of owner's workspace for RBAC verification.
    const addMember = await request.post(`/api/workspaces/${workspaceId}/members`, {
      headers: bearer(owner.sessionToken),
      data: { email: member.principal.email, role: 'member', confirmSecret: CONFIRM_SECRET },
    });
    expect(addMember.status()).toBe(201);

    const rwKey = await mintKey(request, owner.sessionToken, workspaceId, ['read', 'write']);
    const readKey = await mintKey(request, owner.sessionToken, workspaceId, ['read']);

    // 1. Register v1 (3 rows, 1 part) -> snapshot 1
    const regV1 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: slug,
        name: 'DuckLake Jobs',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        watermark: '2026-01-31T23:59:59Z',
        parts: [await partPayload('2026-01-31', V1_ROWS)],
      },
    });
    expect(regV1.status()).toBe(201);
    const v1Body = (await regV1.json()) as {
      datasetVersion: { id: string; version: number; rowCount: number };
      snapshot: SnapshotSummary;
    };
    expect(v1Body.datasetVersion.version).toBe(1);
    expect(v1Body.datasetVersion.rowCount).toBe(3);
    expect(v1Body.snapshot.snapshotSeq).toBe(1);
    expect(v1Body.snapshot.operation).toBe('register');
    expect(v1Body.snapshot.parentSnapshotId).toBeNull();
    expect(v1Body.snapshot.rowCount).toBe(3);
    expect(v1Body.snapshot.fileCount).toBe(1);

    // Register a workspace spec that counts all rows and failed rows so we verify
    // exact logical row totals on every snapshot.
    const specResp = await request.post(`/api/workspaces/${workspaceId}/analytics/specs`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        slug: 'row-totals',
        dataset: slug,
        sql: "SELECT count(*)::BIGINT AS total_rows, count(*) FILTER (WHERE state = 'failed')::BIGINT AS failed_rows FROM data",
        params: [],
      },
    });
    expect(specResp.status()).toBe(201);
    const specId = ((await specResp.json()) as { spec: { specId: string } }).spec.specId;

    // 2. Append v2 (2 rows -> total 5) with matching expectedSnapshotId
    const regV2 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: slug,
        name: 'DuckLake Jobs',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        watermark: '2026-02-28T23:59:59Z',
        append: true,
        expectedSnapshotId: v1Body.snapshot.id,
        parts: [await partPayload('2026-02-28', V2_ROWS)],
      },
    });
    expect(regV2.status()).toBe(201);
    const v2Body = (await regV2.json()) as {
      datasetVersion: { id: string; version: number; rowCount: number };
      snapshot: SnapshotSummary;
    };
    expect(v2Body.datasetVersion.version).toBe(2);
    expect(v2Body.datasetVersion.rowCount).toBe(5);
    expect(v2Body.snapshot.snapshotSeq).toBe(2);
    expect(v2Body.snapshot.operation).toBe('append');
    expect(v2Body.snapshot.parentSnapshotId).toBe(v1Body.snapshot.id);
    expect(v2Body.snapshot.fileCount).toBe(2);
    expect(v2Body.snapshot.rowCount).toBe(5);

    // 3. List snapshots ([1, 2] asc and [2, 1] desc)
    const listAsc = await request.get(`/api/workspaces/${workspaceId}/datasets/${slug}/snapshots`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(listAsc.status()).toBe(200);
    const ascJson = (await listAsc.json()) as { dataset: string; snapshots: SnapshotSummary[] };
    expect(ascJson.dataset).toBe(slug);
    expect(ascJson.snapshots.map((s) => s.snapshotSeq)).toEqual([1, 2]);
    expect(ascJson.snapshots.map((s) => s.operation)).toEqual(['register', 'append']);

    const listDesc = await request.get(
      `/api/workspaces/${workspaceId}/datasets/${slug}/snapshots?order=desc`,
      { headers: bearer(readKey.rawSecret) }
    );
    expect(listDesc.status()).toBe(200);
    expect(((await listDesc.json()) as { snapshots: SnapshotSummary[] }).snapshots.map((s) => s.snapshotSeq)).toEqual([
      2, 1,
    ]);

    // 4. Query latest -> 5 rows (3 failed); time-travel at snapshot 1 -> exact 3 rows (2 failed)
    const latestBeforeCompact = await runSpecQuery(request, rwKey.rawSecret, workspaceId, {
      dataset: slug,
      querySpec: specId,
    });
    expect(latestBeforeCompact.snapshotSeq).toBe(2);
    expect(latestBeforeCompact.rows).toEqual([{ total_rows: 5, failed_rows: 3 }]);

    const ttBySeq = await runSpecQuery(request, rwKey.rawSecret, workspaceId, {
      dataset: slug,
      snapshotSeq: 1,
      querySpec: specId,
    });
    expect(ttBySeq.snapshotId).toBe(v1Body.snapshot.id);
    expect(ttBySeq.snapshotSeq).toBe(1);
    expect(ttBySeq.rows).toEqual([{ total_rows: 3, failed_rows: 2 }]);

    const ttById = await runSpecQuery(request, rwKey.rawSecret, workspaceId, {
      snapshotId: v1Body.snapshot.id,
      querySpec: specId,
    });
    expect(ttById.snapshotSeq).toBe(1);
    expect(ttById.rows).toEqual([{ total_rows: 3, failed_rows: 2 }]);

    // 5. Append 2 more parts (v3 +2 rows, v4 +2 rows -> 9 rows across 4 parts)
    const regV3 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: slug,
        name: 'DuckLake Jobs',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        append: true,
        expectedSnapshotSeq: 2,
        parts: [await partPayload('2026-03-31', V3_ROWS)],
      },
    });
    expect(regV3.status()).toBe(201);

    const regV4 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: slug,
        name: 'DuckLake Jobs',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        append: true,
        expectedSnapshotSeq: 3,
        parts: [await partPayload('2026-04-30', V4_ROWS)],
      },
    });
    expect(regV4.status()).toBe(201);
    const v4Body = (await regV4.json()) as { snapshot: SnapshotSummary };
    expect(v4Body.snapshot.snapshotSeq).toBe(4);
    expect(v4Body.snapshot.fileCount).toBe(4);
    expect(v4Body.snapshot.rowCount).toBe(9);

    // 6. Stale optimistic lock checks BEFORE compaction (409 SNAPSHOT_CONFLICT)
    const staleAppend = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: slug,
        name: 'DuckLake Jobs',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        append: true,
        expectedSnapshotId: v1Body.snapshot.id,
        parts: [await partPayload('2026-05-31', V4_ROWS)],
      },
    });
    expect(staleAppend.status()).toBe(409);
    expect(((await staleAppend.json()) as { error: string }).error).toBe('SNAPSHOT_CONFLICT');

    const staleCompact = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(rwKey.rawSecret),
      data: { expectedSnapshotId: v1Body.snapshot.id },
    });
    expect(staleCompact.status()).toBe(409);
    expect(((await staleCompact.json()) as { error: string }).error).toBe('SNAPSHOT_CONFLICT');

    // 7. Compact active 4 parts into 1 Parquet+Zstd file -> snapshot 5 (`operation: 'compact'`)
    const compacted = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(rwKey.rawSecret),
      data: { expectedSnapshotId: v4Body.snapshot.id },
    });
    expect(compacted.status()).toBe(200);
    const compactBody = (await compacted.json()) as {
      compacted: boolean;
      snapshot: SnapshotSummary;
    };
    expect(compactBody.compacted).toBe(true);
    expect(compactBody.snapshot.operation).toBe('compact');
    expect(compactBody.snapshot.snapshotSeq).toBe(5);
    expect(compactBody.snapshot.parentSnapshotId).toBe(v4Body.snapshot.id);
    expect(compactBody.snapshot.fileCount).toBe(1);
    expect(compactBody.snapshot.rowCount).toBe(9);
    expect(compactBody.snapshot.totalBytes).toBeGreaterThan(0);

    // 8. Query latest post-compaction -> exact 9 rows (6 failed)
    const latestAfterCompact = await runSpecQuery(request, rwKey.rawSecret, workspaceId, {
      dataset: slug,
      querySpec: specId,
    });
    expect(latestAfterCompact.snapshotId).toBe(compactBody.snapshot.id);
    expect(latestAfterCompact.snapshotSeq).toBe(5);
    expect(latestAfterCompact.rows).toEqual([{ total_rows: 9, failed_rows: 6 }]);

    // 9. Time-travel to snapshot 1 AFTER compaction STILL returns exact 3 rows (2 failed)
    const ttAfterCompact = await runSpecQuery(request, rwKey.rawSecret, workspaceId, {
      dataset: slug,
      snapshotSeq: 1,
      querySpec: specId,
    });
    expect(ttAfterCompact.snapshotId).toBe(v1Body.snapshot.id);
    expect(ttAfterCompact.rows).toEqual([{ total_rows: 3, failed_rows: 2 }]);

    // 10. Idempotent second compact -> compacted: false, returns snapshot 5, no snapshot 6
    const secondCompact = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(rwKey.rawSecret),
      data: {},
    });
    expect(secondCompact.status()).toBe(200);
    const secondBody = (await secondCompact.json()) as {
      compacted: boolean;
      snapshot: SnapshotSummary;
    };
    expect(secondBody.compacted).toBe(false);
    expect(secondBody.snapshot.id).toBe(compactBody.snapshot.id);
    expect(secondBody.snapshot.snapshotSeq).toBe(5);

    const finalSnapshots = await request.get(`/api/workspaces/${workspaceId}/datasets/${slug}/snapshots`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(finalSnapshots.status()).toBe(200);
    expect(
      ((await finalSnapshots.json()) as { snapshots: SnapshotSummary[] }).snapshots.map((s) => s.snapshotSeq)
    ).toEqual([1, 2, 3, 4, 5]);

    // 11. Isolation & RBAC checks
    // Cross-workspace non-member refused on snapshots list & compact
    const crossList = await request.get(`/api/workspaces/${workspaceId}/datasets/${slug}/snapshots`, {
      headers: bearer(stranger.sessionToken),
    });
    expect(crossList.status()).toBe(403);

    const crossCompact = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(stranger.sessionToken),
      data: {},
    });
    expect(crossCompact.status()).toBe(403);

    // Cross-workspace snapshotId reference in stranger's own workspace query -> 404 SNAPSHOT_NOT_FOUND
    const foreignSnapQuery = await request.post(
      `/api/workspaces/${stranger.workspace.id}/analytics/queries`,
      {
        headers: bearer(stranger.sessionToken),
        data: { snapshotId: v1Body.snapshot.id, querySpec: 'job-failures-by-type-month@1' },
      }
    );
    expect(foreignSnapQuery.status()).toBe(404);
    expect(((await foreignSnapQuery.json()) as { error: string }).error).toBe('SNAPSHOT_NOT_FOUND');

    // Missing snapshotSeq -> 404 SNAPSHOT_NOT_FOUND
    const missingSeqQuery = await request.post(`/api/workspaces/${workspaceId}/analytics/queries`, {
      headers: bearer(readKey.rawSecret),
      data: { dataset: slug, snapshotSeq: 99, querySpec: specId },
    });
    expect(missingSeqQuery.status()).toBe(404);
    expect(((await missingSeqQuery.json()) as { error: string }).error).toBe('SNAPSHOT_NOT_FOUND');

    // Read-only key cannot compact (403)
    const readKeyCompact = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(readKey.rawSecret),
      data: {},
    });
    expect(readKeyCompact.status()).toBe(403);

    // Plain member role can list snapshots (200) but cannot compact (403)
    const memberList = await request.get(`/api/workspaces/${workspaceId}/datasets/${slug}/snapshots`, {
      headers: bearer(member.sessionToken),
    });
    expect(memberList.status()).toBe(200);

    const memberCompact = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(member.sessionToken),
      data: {},
    });
    expect(memberCompact.status()).toBe(403);

    // Registering a brand-new slug with a stale expectedSnapshotId returns
    // 409 SNAPSHOT_CONFLICT without leaving an empty octo.datasets row behind.
    const ghostSlug = 'never-created-dataset';
    const ghostReg = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(rwKey.rawSecret),
      data: {
        dataset: ghostSlug,
        name: 'Ghost',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9', exportedAt: '2026-12-07T00:00:00Z' },
        expectedSnapshotId: randomUUID(),
        parts: [await partPayload('2026-01-31', V1_ROWS)],
      },
    });
    expect(ghostReg.status()).toBe(409);
    expect(((await ghostReg.json()) as { error: string }).error).toBe('SNAPSHOT_CONFLICT');
    const ghostSnaps = await request.get(`/api/workspaces/${workspaceId}/datasets/${ghostSlug}/snapshots`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(ghostSnaps.status()).toBe(404);
  });

  test('a workspace member with write scope can register and append datasets under octo_app RLS, while compact stays operator-only', async ({
    request,
  }) => {
    const owner = await createGuest(request, 'member-rls-owner');
    const member = await createGuest(request, 'member-rls-member');
    const workspaceId = owner.workspace.id;
    const slug = 'member-owned-events';

    const addMember = await request.post(`/api/workspaces/${workspaceId}/members`, {
      headers: bearer(owner.sessionToken),
      data: { email: member.principal.email, role: 'member', confirmSecret: CONFIRM_SECRET },
    });
    expect(addMember.status()).toBe(201);

    const memberWriteKey = await mintKey(request, member.sessionToken, workspaceId, ['read', 'write']);

    // Member registers v1 cleanly under octo_app RLS (records analytics_snapshots seq 1).
    const reg1 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(memberWriteKey.rawSecret),
      data: {
        dataset: slug,
        name: 'Member Events',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9-member', exportedAt: '2026-12-07T00:00:00Z' },
        parts: [await partPayload('2026-01-31', V1_ROWS)],
      },
    });
    expect(reg1.status()).toBe(201);
    const body1 = (await reg1.json()) as { snapshot: SnapshotSummary };
    expect(body1.snapshot.snapshotSeq).toBe(1);
    expect(body1.snapshot.operation).toBe('register');

    // Member appends v2 cleanly under octo_app RLS (records analytics_snapshots seq 2).
    const reg2 = await request.post(`/api/workspaces/${workspaceId}/datasets`, {
      headers: bearer(memberWriteKey.rawSecret),
      data: {
        dataset: slug,
        name: 'Member Events',
        format: 'parquet',
        schema: FIXTURE_SCHEMA,
        provenance: { source: 'e2e-m9-member', exportedAt: '2026-12-07T00:00:00Z' },
        append: true,
        expectedSnapshotId: body1.snapshot.id,
        parts: [await partPayload('2026-02-28', V2_ROWS)],
      },
    });
    expect(reg2.status()).toBe(201);
    const body2 = (await reg2.json()) as { snapshot: SnapshotSummary };
    expect(body2.snapshot.snapshotSeq).toBe(2);
    expect(body2.snapshot.operation).toBe('append');

    // Member can list snapshots (200), but compaction remains operator+ only (403).
    const snaps = await request.get(`/api/workspaces/${workspaceId}/datasets/${slug}/snapshots`, {
      headers: bearer(memberWriteKey.rawSecret),
    });
    expect(snaps.status()).toBe(200);
    expect(
      ((await snaps.json()) as { snapshots: SnapshotSummary[] }).snapshots.map((s) => s.snapshotSeq)
    ).toEqual([1, 2]);

    const compactDenied = await request.post(`/api/workspaces/${workspaceId}/datasets/${slug}/compact`, {
      headers: bearer(memberWriteKey.rawSecret),
      data: {},
    });
    expect(compactDenied.status()).toBe(403);
  });
});
