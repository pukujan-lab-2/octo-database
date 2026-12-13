/**
 * Unit tests: the workspace SQL module's error classification and shape.
 *
 * The route maps a statement the database rejected (a syntax or constraint error)
 * to a 400 with Postgres's own message, and anything else (including connect-time
 * auth or missing-database failures) to server/provisioning error handling rather
 * than blaming the caller's SQL.
 */

import pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  isSqlError,
  isWorkspaceConnectError,
  sqlState,
  DEFAULT_ROW_LIMIT,
  MAX_ROW_LIMIT,
  DEFAULT_STATEMENT_TIMEOUT_MS,
} from '../../src/server/query';

describe('workspace SQL error classification', () => {
  it('treats a database error during statement execution as a SQL error the caller caused', () => {
    const error = new pg.DatabaseError('syntax error at or near "SELEC"', 5, 'error');
    error.code = '42601';
    expect(isSqlError(error)).toBe(true);
    expect(isWorkspaceConnectError(error)).toBe(false);
    expect(sqlState(error)).toBe('42601');
  });

  it('does not treat a connect-stage DatabaseError (3D000 / 28P01) as a caller SQL error', () => {
    const missingDb = new pg.DatabaseError('database "octo_ws_missing" does not exist', 0, 'error') as pg.DatabaseError & {
      connectFailure?: boolean;
    };
    missingDb.code = '3D000';
    missingDb.connectFailure = true;
    expect(isWorkspaceConnectError(missingDb)).toBe(true);
    expect(isSqlError(missingDb)).toBe(false);
    expect(sqlState(missingDb)).toBe('3D000');
  });

  it('does not treat a connection or programming failure as a SQL error', () => {
    expect(isSqlError(new Error('connection terminated unexpectedly'))).toBe(false);
    expect(isSqlError(new TypeError('x is not a function'))).toBe(false);
    expect(isSqlError(undefined)).toBe(false);
    expect(sqlState(new Error('nope'))).toBeUndefined();
  });

  it('bounds row limits so one response cannot be unbounded', () => {
    expect(DEFAULT_ROW_LIMIT).toBeGreaterThan(0);
    expect(MAX_ROW_LIMIT).toBeGreaterThanOrEqual(DEFAULT_ROW_LIMIT);
  });

  it('bounds how long one request may run', () => {
    expect(DEFAULT_STATEMENT_TIMEOUT_MS).toBeGreaterThan(0);
  });
});
