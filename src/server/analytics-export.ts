/**
 * Executes a scheduled or on-demand Postgres -> Parquet export job.
 *
 * Security & isolation invariants:
 *   - Connects to the workspace's provisioned Postgres database strictly as its
 *     own `NOSUPERUSER` role (never `OCTO_ADMIN_URL` or superuser).
 *   - Runs inside `BEGIN READ ONLY` with `statement_timeout = 30s` and a hard
 *     row cap (`PG_EXPORT_MAX_ROWS`).
 *   - Converts rows into Zstd-compressed Parquet via in-process DuckDB (zero
 *     external DuckDB extensions) and registers the new version + DuckLake ACID
 *     snapshot under workspace-prefixed R2 keys (`assertWorkspaceKey`).
 */

import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { writeRowsToParquetZstd } from '../analytics/engine';
import {
  buildPgExportSelect,
  mapPgTypeToDuckType,
  normalizePgCellValue,
  PG_EXPORT_MAX_ROWS,
  serializeWatermarkValue,
} from '../analytics/export';
import { assertWorkspaceKey, datasetPartKey } from '../analytics/paths';
import { schemaMatchesDeclared } from '../analytics/specs';
import { decryptSecret } from '../lib/mfa';
import type { ObjectStore } from '../storage/object-store';
import type { AnalyticsExportRecord, ColumnSpec } from '../types/analytics';
import {
  dbGetAnalyticsExport,
  dbGetLatestDatasetVersion,
  dbGetWorkspaceDatabase,
  dbGetWorkspaceDatabaseCredential,
  dbRecordAnalyticsExportOutcome,
  dbRegisterDatasetVersionService,
  queryService,
} from './db';
import { buildInternalConnectionString } from './provisioning';

const { Client } = pg;

export type PgExportJobOutcome =
  | { ok: true; detail: string }
  | { ok: false; code: string; summary: string; retryable?: boolean };

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface IntrospectedColumn {
  columnName: string;
  dataType: string;
  udtName: string;
}

/**
 * Reads table columns and rows from the workspace's own provisioned Postgres
 * database in a strictly read-only transaction using the workspace's own role.
 */
async function readWorkspaceTableRows(input: {
  connectionString: string;
  exportRule: AnalyticsExportRecord;
}): Promise<
  | { ok: true; schema: ColumnSpec[]; rows: Array<Record<string, unknown>>; nextWatermark: string | null }
  | { ok: false; code: string; summary: string; retryable: boolean }
> {
  const { exportRule } = input;
  const client = new Client({
    connectionString: input.connectionString,
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '30000'");

    const colRes = await client.query<IntrospectedColumn>(
      `SELECT column_name AS "columnName", data_type AS "dataType", udt_name AS "udtName"
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position ASC`,
      [exportRule.sourceSchema, exportRule.sourceTable]
    );
    if (colRes.rows.length === 0) {
      return {
        ok: false,
        code: 'EXPORT_TABLE_NOT_FOUND',
        summary: `Table "${exportRule.sourceSchema}.${exportRule.sourceTable}" does not exist or has no readable columns`,
        retryable: false,
      };
    }

    const schema: ColumnSpec[] = colRes.rows.map((col) => ({
      name: col.columnName,
      type: mapPgTypeToDuckType(col.dataType, col.udtName),
    }));

    if (
      exportRule.watermarkColumn &&
      !schema.some((c) => c.name === exportRule.watermarkColumn)
    ) {
      return {
        ok: false,
        code: 'EXPORT_COLUMN_NOT_FOUND',
        summary: `Watermark column "${exportRule.watermarkColumn}" does not exist on "${exportRule.sourceSchema}.${exportRule.sourceTable}"`,
        retryable: false,
      };
    }

    const select = buildPgExportSelect({
      sourceSchema: exportRule.sourceSchema,
      sourceTable: exportRule.sourceTable,
      columns: schema,
      watermarkColumn: exportRule.watermarkColumn,
      lastWatermark: exportRule.mode === 'append' ? exportRule.lastWatermark : null,
      limit: PG_EXPORT_MAX_ROWS,
    });

    const dataRes = await client.query<Record<string, unknown>>(select.text, select.values);
    await client.query('COMMIT');

    let nextWatermark: string | null = null;
    if (exportRule.watermarkColumn && dataRes.rows.length > 0) {
      const lastRaw = dataRes.rows[dataRes.rows.length - 1]![exportRule.watermarkColumn];
      nextWatermark = serializeWatermarkValue(lastRaw);
    }

    const normalizedRows = dataRes.rows.map((rawRow) => {
      const out: Record<string, unknown> = {};
      for (const col of schema) {
        out[col.name] = normalizePgCellValue(rawRow[col.name], col.type);
      }
      return out;
    });

    return { ok: true, schema, rows: normalizedRows, nextWatermark };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    return {
      ok: false,
      code: 'EXPORT_QUERY_FAILED',
      summary: `Failed to read "${exportRule.sourceSchema}.${exportRule.sourceTable}": ${errText(err)}`,
      retryable: true,
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Runs one `analytics_export` job: extracts rows from the workspace Postgres DB,
 * compresses them to Zstd Parquet via in-process DuckDB, and commits a new
 * immutable dataset version + DuckLake snapshot into R2.
 */
export async function runPgToParquetExportJob(input: {
  jobId: string;
  workspaceId: string;
  payload: Record<string, unknown>;
  store: ObjectStore;
}): Promise<PgExportJobOutcome> {
  const exportId = input.payload['exportId'];
  if (typeof exportId !== 'string' || !exportId.trim()) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      summary: 'analytics_export job payload is missing exportId',
      retryable: false,
    };
  }

  const exportRule = await dbGetAnalyticsExport(input.workspaceId, exportId, queryService);
  if (!exportRule) {
    return { ok: true, detail: `no-op: export schedule ${exportId} no longer exists` };
  }

  const recordFailure = async (code: string, summary: string, retryable: boolean): Promise<PgExportJobOutcome> => {
    await dbRecordAnalyticsExportOutcome({
      id: exportRule.id,
      workspaceId: input.workspaceId,
      lastError: `${code}: ${summary}`,
    }).catch(() => undefined);
    return { ok: false, code, summary, retryable };
  };

  const database = await dbGetWorkspaceDatabase(input.workspaceId, queryService);
  if (!database) {
    return recordFailure(
      'DATABASE_NOT_PROVISIONED',
      'provision a database for this workspace before running a Postgres export',
      false
    );
  }

  const storedCred = await dbGetWorkspaceDatabaseCredential(input.workspaceId);
  if (!storedCred) {
    return recordFailure(
      'DATABASE_CREDENTIAL_MISSING',
      'workspace database credential is not stored; provision or query the workspace database first',
      false
    );
  }

  const connectionString = buildInternalConnectionString(
    database.roleName,
    decryptSecret(storedCred),
    database.dbName
  );

  const read = await readWorkspaceTableRows({ connectionString, exportRule });
  if (!read.ok) {
    return recordFailure(read.code, read.summary, read.retryable);
  }

  const latest = await dbGetLatestDatasetVersion(input.workspaceId, exportRule.dataset, queryService);

  // Incremental append with zero new rows since the previous watermark is a
  // clean no-op: do not churn empty Parquet parts in R2.
  if (exportRule.mode === 'append' && latest && read.rows.length === 0) {
    await dbRecordAnalyticsExportOutcome({
      id: exportRule.id,
      workspaceId: input.workspaceId,
      lastRowCount: 0,
      lastError: null,
    });
    return {
      ok: true,
      detail: `no new rows in ${exportRule.sourceSchema}.${exportRule.sourceTable} since watermark ${exportRule.lastWatermark ?? 'none'}`,
    };
  }

  const shouldAppend = exportRule.mode === 'append' && latest !== null;
  if (shouldAppend && !schemaMatchesDeclared(latest.schema, read.schema)) {
    return recordFailure(
      'EXPORT_SCHEMA_MISMATCH',
      `Source table "${exportRule.sourceSchema}.${exportRule.sourceTable}" schema no longer matches existing dataset "${exportRule.dataset}"`,
      false
    );
  }

  let parquetBytes: Buffer;
  try {
    parquetBytes = await writeRowsToParquetZstd({
      columns: read.schema,
      rows: read.rows,
    });
  } catch (err) {
    return recordFailure('PARQUET_WRITE_FAILED', `Failed to write Parquet Zstd buffer: ${errText(err)}`, true);
  }

  const partition = new Date().toISOString().slice(0, 10);
  const partId = randomUUID();
  const exportedAt = new Date().toISOString();

  const regResult = await dbRegisterDatasetVersionService({
    workspaceId: input.workspaceId,
    createdBy: exportRule.createdBy,
    slug: exportRule.dataset,
    name: exportRule.dataset,
    format: 'parquet',
    schema: read.schema,
    provenance: {
      source: `postgres:${exportRule.sourceSchema}.${exportRule.sourceTable}`,
      exportId: exportRule.id,
      mode: exportRule.mode,
      exportedAt,
    },
    watermark: read.nextWatermark ?? exportRule.lastWatermark,
    rowCount: shouldAppend ? latest.rowCount + read.rows.length : read.rows.length,
    newBytes: parquetBytes.byteLength,
    idempotencyKey: `pg-export-job:${input.jobId}`,
    buildObjectKeys: (version) => {
      const key = datasetPartKey({
        workspaceId: input.workspaceId,
        datasetSlug: exportRule.dataset,
        version,
        partition,
        partId,
      });
      assertWorkspaceKey(key, input.workspaceId);
      return [key];
    },
    writeObjects: async (keys) => {
      const key = keys[0]!;
      assertWorkspaceKey(key, input.workspaceId);
      await input.store.put(key, parquetBytes, 'application/vnd.apache.parquet');
    },
    append: shouldAppend
      ? { baseVersion: latest.version, carryKeys: latest.objectKeys, baseRowCount: latest.rowCount }
      : null,
  });

  if (regResult.status === 'conflict' || regResult.status === 'snapshot_conflict') {
    return recordFailure(
      'DATASET_VERSION_CONFLICT',
      `Concurrent update to dataset "${exportRule.dataset}" collided; will retry`,
      true
    );
  }

  await dbRecordAnalyticsExportOutcome({
    id: exportRule.id,
    workspaceId: input.workspaceId,
    lastWatermark: read.nextWatermark,
    lastDatasetVersionId: regResult.version.id,
    lastRowCount: read.rows.length,
    lastError: null,
  });

  const snapLabel = regResult.snapshot ? ` (snapshot #${regResult.snapshot.snapshotSeq})` : '';
  return {
    ok: true,
    detail: `exported ${read.rows.length} row(s) from ${exportRule.sourceSchema}.${exportRule.sourceTable} to ${exportRule.dataset} v${regResult.version.version}${snapLabel}`,
  };
}
