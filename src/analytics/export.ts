/**
 * Pure validation, type mapping, and parameterized read-only SQL construction
 * for scheduled Postgres -> Parquet exports.
 *
 * No database I/O lives here. The server executor (`src/server/analytics-export.ts`)
 * connects as the workspace's own NOSUPERUSER role in `BEGIN READ ONLY` and runs
 * the query built here.
 */

import { DATASET_SLUG_PATTERN } from './paths';
import type { AnalyticsExportMode, ColumnSpec } from '../types/analytics';

/** Valid lowercase Postgres identifier (table, schema, or column name). */
export const PG_EXPORT_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** System or platform schemas that a workspace export may never read. */
const BLOCKED_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast', 'octo']);

/** Most rows one Postgres -> Parquet export pass will read. */
export const PG_EXPORT_MAX_ROWS = 100_000;

export interface ValidatedExportConfig {
  dataset: string;
  sourceSchema: string;
  sourceTable: string;
  watermarkColumn: string | null;
  mode: AnalyticsExportMode;
  everyMinutes: number;
}

export function validateExportConfig(
  raw: unknown
): { ok: true; config: ValidatedExportConfig } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'export body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;

  const dataset = body['dataset'];
  if (typeof dataset !== 'string' || !DATASET_SLUG_PATTERN.test(dataset)) {
    return { ok: false, message: 'dataset must be a lowercase slug matching [a-z0-9-]' };
  }

  const rawSchema = body['sourceSchema'] === undefined ? 'public' : body['sourceSchema'];
  if (typeof rawSchema !== 'string' || !PG_EXPORT_IDENT.test(rawSchema)) {
    return { ok: false, message: 'sourceSchema must match [a-z_][a-z0-9_]*' };
  }
  if (BLOCKED_SCHEMAS.has(rawSchema)) {
    return { ok: false, message: `sourceSchema "${rawSchema}" is reserved and cannot be exported` };
  }

  const sourceTable = body['sourceTable'];
  if (typeof sourceTable !== 'string' || !PG_EXPORT_IDENT.test(sourceTable)) {
    return { ok: false, message: 'sourceTable must match [a-z_][a-z0-9_]*' };
  }

  const rawWatermark = body['watermarkColumn'];
  let watermarkColumn: string | null = null;
  if (rawWatermark !== undefined && rawWatermark !== null && rawWatermark !== '') {
    if (typeof rawWatermark !== 'string' || !PG_EXPORT_IDENT.test(rawWatermark)) {
      return { ok: false, message: 'watermarkColumn must match [a-z_][a-z0-9_]* when supplied' };
    }
    watermarkColumn = rawWatermark;
  }

  const rawMode = body['mode'] === undefined ? 'snapshot' : body['mode'];
  if (rawMode !== 'snapshot' && rawMode !== 'append') {
    return { ok: false, message: 'mode must be "snapshot" or "append"' };
  }
  if (rawMode === 'append' && !watermarkColumn) {
    return { ok: false, message: 'watermarkColumn is required when mode is "append"' };
  }

  const everyMinutes = body['everyMinutes'];
  if (
    typeof everyMinutes !== 'number' ||
    !Number.isInteger(everyMinutes) ||
    everyMinutes < 5 ||
    everyMinutes > 10080
  ) {
    return { ok: false, message: 'everyMinutes must be an integer from 5 to 10080' };
  }

  return {
    ok: true,
    config: {
      dataset,
      sourceSchema: rawSchema,
      sourceTable,
      watermarkColumn,
      mode: rawMode,
      everyMinutes,
    },
  };
}

/**
 * Maps a Postgres `information_schema.columns` data_type / udt_name to the
 * canonical DuckDB / Parquet type used in Octo dataset schemas.
 */
export function mapPgTypeToDuckType(dataType: string, udtName = ''): string {
  const dt = dataType.trim().toLowerCase();
  const udt = udtName.trim().toLowerCase();

  if (
    dt === 'smallint' ||
    dt === 'integer' ||
    dt === 'bigint' ||
    udt === 'int2' ||
    udt === 'int4' ||
    udt === 'int8'
  ) {
    return 'BIGINT';
  }
  if (
    dt === 'real' ||
    dt === 'double precision' ||
    dt === 'numeric' ||
    dt === 'decimal' ||
    udt === 'float4' ||
    udt === 'float8' ||
    udt === 'numeric'
  ) {
    return 'DOUBLE';
  }
  if (dt === 'boolean' || udt === 'bool') {
    return 'BOOLEAN';
  }
  if (dt === 'date' || udt === 'date') {
    return 'DATE';
  }
  if (
    dt.startsWith('timestamp') ||
    udt === 'timestamp' ||
    udt === 'timestamptz'
  ) {
    return 'TIMESTAMP';
  }
  return 'VARCHAR';
}

export function quotePgIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export interface PgExportSelect {
  text: string;
  values: unknown[];
}

/**
 * Builds a bounded, strictly quoted, parameterized SELECT over a workspace table.
 * Throws if any identifier fails validation so untrusted strings never reach SQL.
 */
export function buildPgExportSelect(input: {
  sourceSchema: string;
  sourceTable: string;
  columns: ColumnSpec[];
  watermarkColumn: string | null;
  lastWatermark: string | null;
  limit?: number;
}): PgExportSelect {
  if (!PG_EXPORT_IDENT.test(input.sourceSchema) || BLOCKED_SCHEMAS.has(input.sourceSchema)) {
    throw new Error(`invalid sourceSchema: ${input.sourceSchema}`);
  }
  if (!PG_EXPORT_IDENT.test(input.sourceTable)) {
    throw new Error(`invalid sourceTable: ${input.sourceTable}`);
  }
  if (input.columns.length === 0) {
    throw new Error('table has no exportable columns');
  }
  for (const col of input.columns) {
    if (!PG_EXPORT_IDENT.test(col.name)) {
      throw new Error(`column ${col.name} is not a supported export identifier`);
    }
  }
  if (input.watermarkColumn) {
    if (!PG_EXPORT_IDENT.test(input.watermarkColumn)) {
      throw new Error(`invalid watermarkColumn: ${input.watermarkColumn}`);
    }
    if (!input.columns.some((c) => c.name === input.watermarkColumn)) {
      throw new Error(`watermarkColumn "${input.watermarkColumn}" does not exist on ${input.sourceSchema}.${input.sourceTable}`);
    }
  }

  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? PG_EXPORT_MAX_ROWS), PG_EXPORT_MAX_ROWS));
  const colList = input.columns.map((c) => quotePgIdent(c.name)).join(', ');
  const from = `${quotePgIdent(input.sourceSchema)}.${quotePgIdent(input.sourceTable)}`;

  const values: unknown[] = [];
  let where = '';
  let orderBy = '';

  if (input.watermarkColumn) {
    const wm = quotePgIdent(input.watermarkColumn);
    if (input.lastWatermark !== null) {
      values.push(input.lastWatermark);
      where = ` WHERE ${wm} > $${values.length}`;
    }
    orderBy = ` ORDER BY ${wm} ASC`;
  }

  values.push(limit);
  const text = `SELECT ${colList} FROM ${from}${where}${orderBy} LIMIT $${values.length}`;
  return { text, values };
}

/** Normalizes a Postgres cell value into a JSON-safe scalar for DuckDB NDJSON ingest. */
export function normalizePgCellValue(value: unknown, duckType: string): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const iso = value.toISOString();
    return duckType === 'DATE' ? iso.slice(0, 10) : iso;
  }
  if (typeof value === 'bigint') {
    return duckType === 'BIGINT' ? Number(value) : value.toString();
  }
  if (duckType === 'BIGINT') {
    if (typeof value === 'number') return Math.trunc(value);
    if (typeof value === 'string' && value.trim() !== '') return Number.parseInt(value, 10);
    return null;
  }
  if (duckType === 'DOUBLE') {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
  if (duckType === 'BOOLEAN') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') return value === 'true' || value === 't' || value === '1';
    return Boolean(value);
  }
  if (duckType === 'DATE') {
    return typeof value === 'string' ? value.slice(0, 10) : String(value);
  }
  if (duckType === 'TIMESTAMP') {
    return typeof value === 'string' ? value : String(value);
  }
  if (Buffer.isBuffer(value)) {
    return value.toString('base64');
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

/** Formats a watermark value from the last exported row so Postgres `>` compares cleanly next run. */
export function serializeWatermarkValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}
