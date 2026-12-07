/**
 * Unit & metamorphic tests: DuckLake ACID snapshots, optimistic concurrency,
 * time-travel job execution, and Parquet+Zstd small-file compaction (Slice M9).
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  compactParquetFiles,
  inspectParquetCompression,
  readParquetRows,
} from '../../src/analytics/engine';
import { AnalyticsJobDeps, runAnalyticsJob } from '../../src/analytics/job';
import { resultObjectKey } from '../../src/analytics/paths';
import { registerDatasetVersion, RegisterVersionInput } from '../../src/analytics/registration';
import {
  checkSnapshotExpectation,
  compactDatasetSnapshot,
  CompactionCommitInput,
  nextSnapshotSeq,
  parseSnapshotExpectation,
} from '../../src/analytics/snapshots';
import { LocalObjectStore } from '../../src/storage/object-store';
import type { AnalyticsSnapshotRecord, DatasetVersionRecord } from '../../src/types/analytics';
import { JobRow, parquetBytes, readResultRows } from './analytics-test-helpers';

const ROOT = path.join(os.tmpdir(), `octo-analytics-snapshots-${randomUUID()}`);
const STORE = new LocalObjectStore(ROOT);
const WORKSPACE = randomUUID();

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const DECLARED = [
  { name: 'job_type', type: 'TEXT' },
  { name: 'state', type: 'TEXT' },
  { name: 'created_at', type: 'TIMESTAMP' },
];

function makeSnapshot(overrides: Partial<AnalyticsSnapshotRecord> = {}): AnalyticsSnapshotRecord {
  return {
    id: randomUUID(),
    workspaceId: WORKSPACE,
    datasetId: randomUUID(),
    dataset: 'events',
    datasetVersionId: randomUUID(),
    version: 1,
    snapshotSeq: 1,
    parentSnapshotId: null,
    operation: 'register',
    partKeys: [],
    rowCount: 0,
    fileCount: 0,
    totalBytes: 0,
    createdBy: randomUUID(),
    createdAt: '2026-12-07T00:00:00.000Z',
    ...overrides,
  };
}

describe('DuckLake snapshot sequence & optimistic concurrency', () => {
  it('assigns strictly monotonic snapshot sequences starting at 1', () => {
    expect(nextSnapshotSeq(null)).toBe(1);
    let seq = 1;
    for (let step = 0; step < 10; step += 1) {
      const next = nextSnapshotSeq({ snapshotSeq: seq });
      expect(next).toBe(seq + 1);
      seq = next;
    }
    expect(() => nextSnapshotSeq({ snapshotSeq: -1 })).toThrow(/INVALID_SNAPSHOT_SEQ/);
    expect(() => nextSnapshotSeq({ snapshotSeq: 1.5 })).toThrow(/INVALID_SNAPSHOT_SEQ/);
  });

  it('validates optional expectedSnapshotId and expectedSnapshotSeq', () => {
    const validId = randomUUID();
    expect(parseSnapshotExpectation({})).toEqual({ ok: true, expectation: {} });
    expect(parseSnapshotExpectation({ expectedSnapshotId: validId, expectedSnapshotSeq: 3 })).toEqual({
      ok: true,
      expectation: { expectedSnapshotId: validId, expectedSnapshotSeq: 3 },
    });

    expect(parseSnapshotExpectation({ expectedSnapshotId: 'not-a-uuid' }).ok).toBe(false);
    expect(parseSnapshotExpectation({ expectedSnapshotSeq: 0 }).ok).toBe(false);
    expect(parseSnapshotExpectation({ expectedSnapshotSeq: -2 }).ok).toBe(false);
    expect(parseSnapshotExpectation({ expectedSnapshotSeq: 2.5 }).ok).toBe(false);
    expect(parseSnapshotExpectation({ expectedSnapshotSeq: '2' }).ok).toBe(false);
  });

  it('detects stale optimistic concurrency expectations (409 SNAPSHOT_CONFLICT)', () => {
    const latest = { id: randomUUID(), snapshotSeq: 4 };

    expect(checkSnapshotExpectation(latest, {})).toEqual({ ok: true });
    expect(checkSnapshotExpectation(latest, { expectedSnapshotId: latest.id })).toEqual({ ok: true });
    expect(checkSnapshotExpectation(latest, { expectedSnapshotSeq: 4 })).toEqual({ ok: true });
    expect(
      checkSnapshotExpectation(latest, { expectedSnapshotId: latest.id, expectedSnapshotSeq: 4 })
    ).toEqual({ ok: true });

    const staleId = checkSnapshotExpectation(latest, { expectedSnapshotId: randomUUID() });
    expect(staleId.ok).toBe(false);

    const staleSeq = checkSnapshotExpectation(latest, { expectedSnapshotSeq: 3 });
    expect(staleSeq.ok).toBe(false);

    const missingLatest = checkSnapshotExpectation(null, { expectedSnapshotSeq: 1 });
    expect(missingLatest.ok).toBe(false);
  });

  it('surfaces 409 SNAPSHOT_CONFLICT from registerDatasetVersion when the catalog rejects a stale snapshot', async () => {
    const bytes = await parquetBytes([
      { job_type: 'archive_file', state: 'failed', created_at: '2026-01-05 00:00:00' },
    ]);
    const base: DatasetVersionRecord = {
      id: randomUUID(),
      datasetId: randomUUID(),
      dataset: 'job-history',
      version: 1,
      format: 'parquet',
      schema: DECLARED,
      objectKeys: [`workspaces/${WORKSPACE}/lake/job-history/v1/dt=2026-01-01/part-a.parquet`],
      rowCount: 1,
      provenance: { source: 'test', exportedAt: '2026-12-07T00:00:00Z' },
      watermark: null,
      createdAt: '2026-12-07T00:00:00.000Z',
    };

    const captured: RegisterVersionInput[] = [];
    const staleId = randomUUID();
    const outcome = await registerDatasetVersion(
      {
        workspaceId: WORKSPACE,
        createdBy: randomUUID(),
        body: {
          dataset: 'job-history',
          name: 'Job history',
          format: 'parquet',
          schema: DECLARED,
          provenance: { source: 'test', exportedAt: '2026-12-07T00:00:00Z' },
          append: true,
          expectedSnapshotId: staleId,
          parts: [{ partition: '2026-01-05', dataBase64: bytes.toString('base64') }],
        },
        store: STORE,
      },
      {
        latestVersion: async () => base,
        createVersion: async (input) => {
          captured.push(input);
          return { status: 'snapshot_conflict', message: 'stale parent snapshot' };
        },
      }
    );

    expect(captured[0]?.expectedSnapshotId).toBe(staleId);
    expect(outcome).toEqual({
      ok: false,
      http: 409,
      error: 'SNAPSHOT_CONFLICT',
      message: 'stale parent snapshot',
    });
  });
});

describe('DuckDB Parquet+Zstd small-file compaction', () => {
  const PART_ROWS: JobRow[][] = [
    [
      { job_type: 'archive_file', state: 'failed', created_at: '2026-01-02 00:00:00' },
      { job_type: 'archive_file', state: 'completed', created_at: '2026-01-03 00:00:00' },
    ],
    [
      { job_type: 'thumbnail', state: 'failed', created_at: '2026-02-04 00:00:00' },
      { job_type: 'thumbnail', state: 'failed', created_at: '2026-02-05 00:00:00' },
    ],
    [
      { job_type: 'archive_file', state: 'failed', created_at: '2026-03-06 00:00:00' },
      { job_type: 'media_transcode', state: 'completed', created_at: '2026-03-07 00:00:00' },
    ],
    [
      { job_type: 'media_transcode', state: 'failed', created_at: '2026-04-08 00:00:00' },
    ],
  ];

  it('merges 4 small Parquet files into one Zstd-compressed Parquet file with exact row parity', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octo-compact-unit-'));
    try {
      const files: string[] = [];
      for (let i = 0; i < PART_ROWS.length; i += 1) {
        const file = path.join(dir, `part-${i}.parquet`);
        fs.writeFileSync(file, await parquetBytes(PART_ROWS[i]!));
        files.push(file);
      }

      const outFile = path.join(dir, 'compacted.parquet');
      const spillDir = path.join(dir, 'spill');
      const merged = await compactParquetFiles({ files, outFile, spillDir });

      expect(merged.ok).toBe(true);
      if (!merged.ok) throw new Error(merged.summary);

      const expectedRows = PART_ROWS.flat();
      expect(merged.rowCount).toBe(expectedRows.length);

      // Verify ZSTD compression codec in Parquet metadata.
      const codecs = await inspectParquetCompression(merged.bytes);
      expect(codecs).toEqual(['ZSTD']);

      // Metamorphic row parity: logical rows of compacted Parquet == union of all 4 source files.
      const readBack = await readParquetRows(merged.bytes);
      expect(readBack.rowCount).toBe(expectedRows.length);
      expect(readBack.truncated).toBe(false);
      expect(readBack.rows).toEqual(expectedRows);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is an idempotent no-op when active fileCount <= 1', async () => {
    const singleKey = `workspaces/${WORKSPACE}/lake/events/v1/dt=2026-01-01/part-only.parquet`;
    const latest = makeSnapshot({
      snapshotSeq: 1,
      partKeys: [singleKey],
      fileCount: 1,
      rowCount: 2,
      totalBytes: 512,
    });

    let commitCalled = false;
    const outcome = await compactDatasetSnapshot(
      {
        workspaceId: WORKSPACE,
        datasetSlug: 'events',
        createdBy: randomUUID(),
        expectation: { expectedSnapshotId: latest.id },
        store: STORE,
      },
      {
        loadLatestSnapshot: async () => latest,
        commitCompaction: async () => {
          commitCalled = true;
          return { status: 'conflict' };
        },
      }
    );

    expect(commitCalled).toBe(false);
    expect(outcome).toMatchObject({
      ok: true,
      compacted: false,
      snapshot: {
        id: latest.id,
        snapshotSeq: 1,
        fileCount: 1,
      },
    });
  });

  it('compacts 4 parts into 1 Zstd object while preserving all 4 historical part files', async () => {
    const partKeys: string[] = [];
    let totalInputBytes = 0;
    for (let i = 0; i < PART_ROWS.length; i += 1) {
      const key = `workspaces/${WORKSPACE}/lake/events/v4/dt=2026-0${i + 1}-01/part-${randomUUID()}.parquet`;
      const bytes = await parquetBytes(PART_ROWS[i]!);
      totalInputBytes += bytes.byteLength;
      await STORE.put(key, bytes, 'application/vnd.apache.parquet');
      partKeys.push(key);
    }

    const latest = makeSnapshot({
      version: 4,
      snapshotSeq: 4,
      operation: 'append',
      partKeys,
      fileCount: 4,
      rowCount: PART_ROWS.flat().length,
      totalBytes: totalInputBytes,
    });

    let capturedCommit: CompactionCommitInput | null = null;
    const outcome = await compactDatasetSnapshot(
      {
        workspaceId: WORKSPACE,
        datasetSlug: 'events',
        createdBy: randomUUID(),
        expectation: { expectedSnapshotSeq: 4 },
        store: STORE,
      },
      {
        loadLatestSnapshot: async () => latest,
        commitCompaction: async (input) => {
          capturedCommit = input;
          return {
            status: 'created',
            snapshot: makeSnapshot({
              datasetId: input.datasetId,
              datasetVersionId: input.datasetVersionId,
              version: 4,
              snapshotSeq: 5,
              parentSnapshotId: input.expectedParentSnapshotId,
              operation: 'compact',
              partKeys: [input.partKey],
              rowCount: input.rowCount,
              fileCount: 1,
              totalBytes: input.totalBytes,
            }),
          };
        },
      }
    );

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error(outcome.message);
    expect(outcome.compacted).toBe(true);
    expect(outcome.snapshot.operation).toBe('compact');
    expect(outcome.snapshot.snapshotSeq).toBe(5);
    expect(outcome.snapshot.parentSnapshotId).toBe(latest.id);
    expect(outcome.snapshot.fileCount).toBe(1);
    expect(outcome.snapshot.rowCount).toBe(PART_ROWS.flat().length);

    expect(capturedCommit).not.toBeNull();
    const compactedBytes = await STORE.get(capturedCommit!.partKey);
    expect(compactedBytes).not.toBeNull();
    expect(await inspectParquetCompression(compactedBytes!)).toEqual(['ZSTD']);
    expect((await readParquetRows(compactedBytes!)).rows).toEqual(PART_ROWS.flat());

    // Historical part files MUST remain untouched so earlier snapshots stay queryable.
    for (const key of partKeys) {
      expect(await STORE.head(key)).toBeGreaterThan(0);
    }
  });

  it('aborts with 409 SNAPSHOT_CONFLICT on concurrent move and deletes only the unreferenced compacted object', async () => {
    const partKeys: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const key = `workspaces/${WORKSPACE}/lake/race/v2/dt=2026-0${i + 1}-01/part-${randomUUID()}.parquet`;
      await STORE.put(key, await parquetBytes(PART_ROWS[i]!), 'application/vnd.apache.parquet');
      partKeys.push(key);
    }

    const latest = makeSnapshot({
      dataset: 'race',
      version: 2,
      snapshotSeq: 2,
      operation: 'append',
      partKeys,
      fileCount: 2,
      rowCount: 4,
    });

    let uploadedKey: string | null = null;
    const outcome = await compactDatasetSnapshot(
      {
        workspaceId: WORKSPACE,
        datasetSlug: 'race',
        createdBy: randomUUID(),
        expectation: {},
        store: STORE,
      },
      {
        loadLatestSnapshot: async () => latest,
        commitCompaction: async (input) => {
          uploadedKey = input.partKey;
          return { status: 'conflict' };
        },
      }
    );

    expect(outcome).toMatchObject({ ok: false, http: 409, error: 'SNAPSHOT_CONFLICT' });
    expect(uploadedKey).toBeTruthy();
    expect(await STORE.get(uploadedKey!)).toBeNull();
    for (const key of partKeys) {
      expect(await STORE.head(key)).toBeGreaterThan(0);
    }
  });

  it('cleans up only the newly uploaded compacted object when commitCompaction throws and preserves all prior parts', async () => {
    const partKeys: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const key = `workspaces/${WORKSPACE}/lake/throw-cleanup/v2/dt=2026-0${i + 1}-01/part-${randomUUID()}.parquet`;
      await STORE.put(key, await parquetBytes(PART_ROWS[i]!), 'application/vnd.apache.parquet');
      partKeys.push(key);
    }

    const latest = makeSnapshot({
      dataset: 'throw-cleanup',
      version: 2,
      snapshotSeq: 2,
      operation: 'append',
      partKeys,
      fileCount: 2,
      rowCount: 4,
    });

    let uploadedKey: string | null = null;
    await expect(
      compactDatasetSnapshot(
        {
          workspaceId: WORKSPACE,
          datasetSlug: 'throw-cleanup',
          createdBy: randomUUID(),
          expectation: {},
          store: STORE,
        },
        {
          loadLatestSnapshot: async () => latest,
          commitCompaction: async (input) => {
            uploadedKey = input.partKey;
            expect(await STORE.head(input.partKey)).toBeGreaterThan(0);
            throw new Error('simulated DB failure during compaction commit');
          },
        }
      )
    ).rejects.toThrow(/simulated DB failure/);

    expect(uploadedKey).toBeTruthy();
    expect(await STORE.get(uploadedKey!)).toBeNull();
    for (const key of partKeys) {
      expect(await STORE.head(key)).toBeGreaterThan(0);
    }
  });
});

describe('analytics_query job time-travel snapshot pinning', () => {
  it('executes strictly over the requested snapshot part_keys and rejects foreign snapshots', async () => {
    const datasetId = randomUUID();
    const versionId = randomUUID();
    const part1Key = `workspaces/${WORKSPACE}/lake/tt/v1/dt=2026-01-31/part-${randomUUID()}.parquet`;
    const part2Key = `workspaces/${WORKSPACE}/lake/tt/v2/dt=2026-02-28/part-${randomUUID()}.parquet`;

    await STORE.put(
      part1Key,
      await parquetBytes([
        { job_type: 'archive_file', state: 'failed', created_at: '2026-01-10 00:00:00' },
      ]),
      'application/vnd.apache.parquet'
    );
    await STORE.put(
      part2Key,
      await parquetBytes([
        { job_type: 'thumbnail', state: 'failed', created_at: '2026-02-10 00:00:00' },
      ]),
      'application/vnd.apache.parquet'
    );

    const version: DatasetVersionRecord = {
      id: versionId,
      datasetId,
      dataset: 'tt',
      version: 2,
      format: 'parquet',
      schema: DECLARED,
      objectKeys: [part1Key, part2Key],
      rowCount: 2,
      provenance: { source: 'test' },
      watermark: null,
      createdAt: '2026-12-07T00:00:00.000Z',
    };

    const snap1 = makeSnapshot({
      datasetId,
      dataset: 'tt',
      datasetVersionId: versionId,
      snapshotSeq: 1,
      partKeys: [part1Key],
      fileCount: 1,
      rowCount: 1,
    });

    const otherDatasetSnap = makeSnapshot({
      datasetId: randomUUID(),
      dataset: 'other',
      snapshotSeq: 1,
      partKeys: [part1Key],
      fileCount: 1,
      rowCount: 1,
    });

    const resultId = randomUUID();
    const jobDeps: AnalyticsJobDeps = {
      store: STORE,
      loadVersion: async () => version,
      loadSnapshot: async (_ws, id) => {
        if (id === snap1.id) return snap1;
        if (id === otherDatasetSnap.id) return otherDatasetSnap;
        return null;
      },
      loadWorkspaceSpec: async () => null,
      registerResult: async () => undefined,
    };

    const outcome = await runAnalyticsJob(
      {
        jobId: randomUUID(),
        workspaceId: WORKSPACE,
        payload: {
          datasetVersionId: versionId,
          snapshotId: snap1.id,
          querySpec: 'job-failures-by-type-month@1',
          resultId,
        },
      },
      jobDeps
    );
    expect(outcome.ok).toBe(true);
    const bytes = await STORE.get(resultObjectKey(WORKSPACE, resultId));
    expect(bytes).not.toBeNull();
    // Only part1's failed row should be counted, NOT part2's.
    expect(await readResultRows(bytes!)).toEqual([
      { job_type: 'archive_file', month: '2026-01-01', failure_count: 1 },
    ]);

    // A snapshot belonging to another dataset must fail closed with SNAPSHOT_NOT_FOUND.
    const foreignOutcome = await runAnalyticsJob(
      {
        jobId: randomUUID(),
        workspaceId: WORKSPACE,
        payload: {
          datasetVersionId: versionId,
          snapshotId: otherDatasetSnap.id,
          querySpec: 'job-failures-by-type-month@1',
          resultId: randomUUID(),
        },
      },
      jobDeps
    );
    expect(foreignOutcome).toMatchObject({ ok: false, code: 'SNAPSHOT_NOT_FOUND', retryable: false });
  });
});
