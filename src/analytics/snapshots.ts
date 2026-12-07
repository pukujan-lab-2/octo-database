/**
 * DuckLake ACID snapshots, optimistic concurrency, and small-file compaction (Slice M9).
 *
 * Pure helpers enforce monotonic snapshot sequence assignment and optimistic-lock
 * validation (`expectedSnapshotId` / `expectedSnapshotSeq`). `compactDatasetSnapshot`
 * merges multi-part snapshots into a single Parquet+Zstd file without deleting any
 * historical part files still referenced by earlier snapshots.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ObjectStore } from '../storage/object-store';
import type { AnalyticsSnapshotRecord, AnalyticsSnapshotSummary } from '../types/analytics';
import {
  analyticsEngineStatus,
  compactParquetFiles,
  prepareJobDirectory,
  removeJobDirectory,
} from './engine';
import { assertWorkspaceKey, compactedPartKey } from './paths';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SnapshotExpectation {
  expectedSnapshotId?: string;
  expectedSnapshotSeq?: number;
}

/** Parses optional `expectedSnapshotId` / `expectedSnapshotSeq` from a JSON body. */
export function parseSnapshotExpectation(
  body: Record<string, unknown>
): { ok: true; expectation: SnapshotExpectation } | { ok: false; message: string } {
  const expectedSnapshotId = body['expectedSnapshotId'];
  const expectedSnapshotSeq = body['expectedSnapshotSeq'];

  if (
    expectedSnapshotId !== undefined &&
    (typeof expectedSnapshotId !== 'string' || !UUID_RE.test(expectedSnapshotId))
  ) {
    return { ok: false, message: 'expectedSnapshotId must be a valid UUID when supplied' };
  }

  if (
    expectedSnapshotSeq !== undefined &&
    (typeof expectedSnapshotSeq !== 'number' ||
      !Number.isSafeInteger(expectedSnapshotSeq) ||
      expectedSnapshotSeq < 1)
  ) {
    return { ok: false, message: 'expectedSnapshotSeq must be a positive integer when supplied' };
  }

  return {
    ok: true,
    expectation: {
      ...(expectedSnapshotId !== undefined ? { expectedSnapshotId } : {}),
      ...(expectedSnapshotSeq !== undefined ? { expectedSnapshotSeq } : {}),
    },
  };
}

/** Computes the next strictly monotonic snapshot sequence number for a dataset. */
export function nextSnapshotSeq(latest: Pick<AnalyticsSnapshotRecord, 'snapshotSeq'> | null): number {
  if (!latest) return 1;
  if (!Number.isSafeInteger(latest.snapshotSeq) || latest.snapshotSeq < 0) {
    throw new Error(`INVALID_SNAPSHOT_SEQ: ${latest.snapshotSeq}`);
  }
  return latest.snapshotSeq + 1;
}

/**
 * Verifies an optimistic-concurrency expectation against the dataset's current
 * latest snapshot. When neither expectation field is supplied, always passes.
 */
export function checkSnapshotExpectation(
  latest: Pick<AnalyticsSnapshotRecord, 'id' | 'snapshotSeq'> | null,
  expectation: SnapshotExpectation
): { ok: true } | { ok: false; reason: string } {
  if (expectation.expectedSnapshotId !== undefined) {
    if (!latest || latest.id !== expectation.expectedSnapshotId) {
      return {
        ok: false,
        reason: `expected snapshot id ${expectation.expectedSnapshotId}, current latest is ${latest?.id ?? 'none'}`,
      };
    }
  }
  if (expectation.expectedSnapshotSeq !== undefined) {
    if (!latest || latest.snapshotSeq !== expectation.expectedSnapshotSeq) {
      return {
        ok: false,
        reason: `expected snapshot seq ${expectation.expectedSnapshotSeq}, current latest is ${latest?.snapshotSeq ?? 'none'}`,
      };
    }
  }
  return { ok: true };
}

/** Projects a full snapshot record to its public HTTP summary shape. */
export function toSnapshotSummary(record: AnalyticsSnapshotRecord): AnalyticsSnapshotSummary {
  return {
    id: record.id,
    datasetVersionId: record.datasetVersionId,
    snapshotSeq: record.snapshotSeq,
    parentSnapshotId: record.parentSnapshotId,
    operation: record.operation,
    rowCount: record.rowCount,
    fileCount: record.fileCount,
    totalBytes: record.totalBytes,
    createdAt: record.createdAt,
  };
}

export interface CompactionCommitInput {
  workspaceId: string;
  datasetId: string;
  datasetVersionId: string;
  expectedParentSnapshotId: string;
  expectedParentSnapshotSeq: number;
  partKey: string;
  rowCount: number;
  totalBytes: number;
  createdBy: string;
}

export type CompactionCommitResult =
  | { status: 'created'; snapshot: AnalyticsSnapshotRecord }
  | { status: 'conflict' };

export interface CompactionDeps {
  loadLatestSnapshot: (
    workspaceId: string,
    datasetSlug: string
  ) => Promise<AnalyticsSnapshotRecord | null>;
  commitCompaction: (input: CompactionCommitInput) => Promise<CompactionCommitResult>;
}

export type CompactionOutcome =
  | { ok: true; compacted: boolean; snapshot: AnalyticsSnapshotSummary }
  | { ok: false; http: number; error: string; message: string };

/**
 * Compacts a dataset's latest snapshot into a single Parquet+Zstd object when it
 * spans more than one active part. Historical part files are never deleted so
 * prior snapshots remain queryable via time travel.
 */
export async function compactDatasetSnapshot(
  input: {
    workspaceId: string;
    datasetSlug: string;
    createdBy: string;
    expectation: SnapshotExpectation;
    store: ObjectStore;
  },
  deps: CompactionDeps
): Promise<CompactionOutcome> {
  const latest = await deps.loadLatestSnapshot(input.workspaceId, input.datasetSlug);
  if (!latest) {
    return {
      ok: false,
      http: 404,
      error: 'DATASET_NOT_FOUND',
      message: `dataset ${input.datasetSlug} was not found in this workspace`,
    };
  }

  const expected = checkSnapshotExpectation(latest, input.expectation);
  if (!expected.ok) {
    return {
      ok: false,
      http: 409,
      error: 'SNAPSHOT_CONFLICT',
      message: expected.reason,
    };
  }

  if (latest.fileCount <= 1 || latest.partKeys.length <= 1) {
    return {
      ok: true,
      compacted: false,
      snapshot: toSnapshotSummary(latest),
    };
  }

  const engine = await analyticsEngineStatus();
  if (!engine.configured) {
    return {
      ok: false,
      http: 503,
      error: 'ANALYTICS_NOT_CONFIGURED',
      message: 'the DuckDB engine failed to load',
    };
  }

  const dir = prepareJobDirectory(`compact-${randomUUID()}`);
  try {
    const files: string[] = [];
    for (let index = 0; index < latest.partKeys.length; index += 1) {
      const key = latest.partKeys[index]!;
      assertWorkspaceKey(key, input.workspaceId);
      const bytes = await input.store.get(key);
      if (!bytes) {
        return {
          ok: false,
          http: 404,
          error: 'PARQUET_MISSING',
          message: `dataset part ${key} is missing`,
        };
      }
      const file = path.join(dir, `part-${index}.parquet`);
      fs.writeFileSync(file, bytes);
      files.push(file);
    }

    const outFile = path.join(dir, 'compacted.parquet');
    const spillDir = path.join(dir, 'spill');
    const merged = await compactParquetFiles({ files, outFile, spillDir });
    if (!merged.ok) {
      return {
        ok: false,
        http: 500,
        error: merged.code,
        message: merged.summary,
      };
    }

    const targetSeq = nextSnapshotSeq(latest);
    const partKey = compactedPartKey({
      workspaceId: input.workspaceId,
      datasetSlug: input.datasetSlug,
      version: latest.version,
      snapshotSeq: targetSeq,
      partId: randomUUID(),
    });
    assertWorkspaceKey(partKey, input.workspaceId);
    await input.store.put(partKey, merged.bytes, 'application/vnd.apache.parquet');

    let committed: CompactionCommitResult;
    try {
      committed = await deps.commitCompaction({
        workspaceId: input.workspaceId,
        datasetId: latest.datasetId,
        datasetVersionId: latest.datasetVersionId,
        expectedParentSnapshotId: latest.id,
        expectedParentSnapshotSeq: latest.snapshotSeq,
        partKey,
        rowCount: merged.rowCount,
        totalBytes: merged.bytes.byteLength,
        createdBy: input.createdBy,
      });
    } catch (err) {
      // Remove only the newly uploaded unreferenced file; never touch prior parts.
      await input.store.delete(partKey).catch(() => undefined);
      throw err;
    }

    if (committed.status === 'conflict') {
      // Remove only the newly uploaded unreferenced file; never touch prior parts.
      await input.store.delete(partKey).catch(() => undefined);
      return {
        ok: false,
        http: 409,
        error: 'SNAPSHOT_CONFLICT',
        message: 'dataset snapshot changed concurrently during compaction; retry',
      };
    }

    return {
      ok: true,
      compacted: true,
      snapshot: toSnapshotSummary(committed.snapshot),
    };
  } finally {
    removeJobDirectory(dir);
  }
}
