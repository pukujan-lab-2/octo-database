/**
 * Unit tests: scheduled Postgres -> Parquet export validation, SQL construction,
 * type mapping, cell normalization, and in-process DuckDB Parquet Zstd writing.
 */

import { describe, expect, it } from 'vitest';
import {
  buildPgExportSelect,
  mapPgTypeToDuckType,
  normalizePgCellValue,
  serializeWatermarkValue,
  validateExportConfig,
} from '../../src/analytics/export';
import {
  inspectParquetCompression,
  readParquetRows,
  writeRowsToParquetZstd,
} from '../../src/analytics/engine';

describe('Postgres -> Parquet export config validation', () => {
  it('accepts valid snapshot and incremental append configs', () => {
    const snap = validateExportConfig({
      dataset: 'orders-archive',
      sourceTable: 'orders',
      everyMinutes: 60,
    });
    expect(snap).toEqual({
      ok: true,
      config: {
        dataset: 'orders-archive',
        sourceSchema: 'public',
        sourceTable: 'orders',
        watermarkColumn: null,
        mode: 'snapshot',
        everyMinutes: 60,
      },
    });

    const inc = validateExportConfig({
      dataset: 'events-archive',
      sourceSchema: 'app',
      sourceTable: 'events',
      watermarkColumn: 'id',
      mode: 'append',
      everyMinutes: 15,
    });
    expect(inc).toEqual({
      ok: true,
      config: {
        dataset: 'events-archive',
        sourceSchema: 'app',
        sourceTable: 'events',
        watermarkColumn: 'id',
        mode: 'append',
        everyMinutes: 15,
      },
    });
  });

  it('rejects append mode without watermarkColumn', () => {
    const res = validateExportConfig({
      dataset: 'events-archive',
      sourceTable: 'events',
      mode: 'append',
      everyMinutes: 15,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/watermarkColumn/i);
  });

  it('rejects reserved system schemas and unsafe SQL identifiers', () => {
    for (const schema of ['pg_catalog', 'information_schema', 'pg_toast', 'octo']) {
      const res = validateExportConfig({
        dataset: 'bad-export',
        sourceSchema: schema,
        sourceTable: 'files',
        everyMinutes: 60,
      });
      expect(res.ok).toBe(false);
    }

    expect(
      validateExportConfig({
        dataset: 'bad-export',
        sourceTable: 'events; DROP TABLE users',
        everyMinutes: 60,
      }).ok
    ).toBe(false);

    expect(
      validateExportConfig({
        dataset: 'bad-export',
        sourceTable: 'events',
        watermarkColumn: 'id DESC; --',
        everyMinutes: 60,
      }).ok
    ).toBe(false);
  });

  it('rejects out-of-range everyMinutes and invalid slugs', () => {
    expect(validateExportConfig({ dataset: 'Bad_Slug', sourceTable: 'events', everyMinutes: 60 }).ok).toBe(false);
    expect(validateExportConfig({ dataset: 'ok-slug', sourceTable: 'events', everyMinutes: 4 }).ok).toBe(false);
    expect(validateExportConfig({ dataset: 'ok-slug', sourceTable: 'events', everyMinutes: 20000 }).ok).toBe(false);
  });
});

describe('Postgres -> DuckDB type mapping and read-only SQL construction', () => {
  it('maps Postgres types to canonical DuckDB/Parquet types', () => {
    expect(mapPgTypeToDuckType('integer', 'int4')).toBe('BIGINT');
    expect(mapPgTypeToDuckType('bigint', 'int8')).toBe('BIGINT');
    expect(mapPgTypeToDuckType('numeric', 'numeric')).toBe('DOUBLE');
    expect(mapPgTypeToDuckType('double precision', 'float8')).toBe('DOUBLE');
    expect(mapPgTypeToDuckType('boolean', 'bool')).toBe('BOOLEAN');
    expect(mapPgTypeToDuckType('date', 'date')).toBe('DATE');
    expect(mapPgTypeToDuckType('timestamp with time zone', 'timestamptz')).toBe('TIMESTAMP');
    expect(mapPgTypeToDuckType('jsonb', 'jsonb')).toBe('VARCHAR');
    expect(mapPgTypeToDuckType('uuid', 'uuid')).toBe('VARCHAR');
  });

  it('builds strictly quoted parameterized SELECT with optional watermark', () => {
    const columns = [
      { name: 'id', type: 'BIGINT' },
      { name: 'title', type: 'VARCHAR' },
      { name: 'created_at', type: 'TIMESTAMP' },
    ];
    const full = buildPgExportSelect({
      sourceSchema: 'public',
      sourceTable: 'events',
      columns,
      watermarkColumn: null,
      lastWatermark: null,
      limit: 500,
    });
    expect(full.text).toBe('SELECT "id", "title", "created_at" FROM "public"."events" LIMIT $1');
    expect(full.values).toEqual([500]);

    const inc = buildPgExportSelect({
      sourceSchema: 'public',
      sourceTable: 'events',
      columns,
      watermarkColumn: 'id',
      lastWatermark: '42',
      limit: 1000,
    });
    expect(inc.text).toBe(
      'SELECT "id", "title", "created_at" FROM "public"."events" WHERE "id" > $1 ORDER BY "id" ASC LIMIT $2'
    );
    expect(inc.values).toEqual(['42', 1000]);
  });

  it('normalizes Postgres cell values and watermarks cleanly', () => {
    const d = new Date('2026-12-09T01:02:03.000Z');
    expect(normalizePgCellValue(d, 'TIMESTAMP')).toBe('2026-12-09T01:02:03.000Z');
    expect(normalizePgCellValue(d, 'DATE')).toBe('2026-12-09');
    expect(normalizePgCellValue('12345', 'BIGINT')).toBe(12345);
    expect(normalizePgCellValue('99.5', 'DOUBLE')).toBe(99.5);
    expect(normalizePgCellValue({ k: 'v' }, 'VARCHAR')).toBe('{"k":"v"}');
    expect(serializeWatermarkValue(d)).toBe('2026-12-09T01:02:03.000Z');
    expect(serializeWatermarkValue(BigInt(99))).toBe('99');
  });
});

describe('writeRowsToParquetZstd', () => {
  it('writes multi-type rows to explicit ZSTD-compressed Parquet and reads them back accurately', async () => {
    const columns = [
      { name: 'id', type: 'BIGINT' },
      { name: 'label', type: 'VARCHAR' },
      { name: 'amount', type: 'DOUBLE' },
      { name: 'active', type: 'BOOLEAN' },
      { name: 'created_at', type: 'TIMESTAMP' },
    ];
    const rows = [
      { id: 1, label: 'alpha', amount: 12.5, active: true, created_at: '2026-12-09T01:00:00.000Z' },
      { id: 2, label: null, amount: 0, active: false, created_at: '2026-12-09T02:30:00.000Z' },
    ];

    const parquet = await writeRowsToParquetZstd({ columns, rows });
    expect(parquet.byteLength).toBeGreaterThan(0);

    const codecs = await inspectParquetCompression(parquet);
    expect(codecs).toEqual(['ZSTD']);

    const read = await readParquetRows(parquet);
    expect(read.columns).toEqual(['id', 'label', 'amount', 'active', 'created_at']);
    expect(read.rowCount).toBe(2);
    expect(read.rows[0]).toMatchObject({ id: 1, label: 'alpha', amount: 12.5, active: true });
    expect(read.rows[1]).toMatchObject({ id: 2, label: null, amount: 0, active: false });
  });

  it('writes a valid schema-only ZSTD Parquet file when row count is 0', async () => {
    const columns = [
      { name: 'id', type: 'BIGINT' },
      { name: 'note', type: 'VARCHAR' },
    ];
    const parquet = await writeRowsToParquetZstd({ columns, rows: [] });
    const read = await readParquetRows(parquet);
    expect(read.columns).toEqual(['id', 'note']);
    expect(read.rowCount).toBe(0);
    expect(read.rows).toEqual([]);
  });
});
