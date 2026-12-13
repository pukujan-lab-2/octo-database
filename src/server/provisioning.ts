/**
 * Provisioned Postgres per workspace (productization Slice 20).
 *
 * This module is the single grep-able boundary for the privileged connection that
 * can `CREATE DATABASE` and `CREATE ROLE` cluster-wide. The runtime roles cannot:
 * `octo_app` and `octo_service` are both `NOSUPERUSER NOCREATEDB NOCREATEROLE`
 * (slice14), so provisioning needs its own credential, `OCTO_ADMIN_URL`. Importing
 * this module is the grep-able signal that code holds that authority.
 *
 * Two properties shape the code below:
 *   - `CREATE DATABASE` cannot run inside a transaction, so each statement is
 *     autocommit and there is no rollback across them. The catalog row is written
 *     by the caller only after every statement here succeeds, so a failure leaves
 *     no catalog row; a database or role orphaned by a failure part-way through
 *     (no catalog row names it) is an owner-visible anomaly resolved by hand.
 *     The delete path is the opposite case: the catalog row exists, so
 *     `dropProvisionedDatabase` can find and remove the resources it names.
 *   - `CREATE DATABASE` / `CREATE ROLE` accept no bind parameters. The only values
 *     interpolated are server-derived identifiers (validated against a strict
 *     pattern and quoted) and a generated password. Nothing from a request body
 *     reaches a statement in this file.
 */

import pg from 'pg';
import { randomBytes } from 'node:crypto';

const { Pool } = pg;

const adminUrl = process.env['OCTO_ADMIN_URL'] || '';

/**
 * The identifiers a provisioned database and its owning role are named from. The
 * slug is reduced to `[a-z0-9_]`, truncated so the longest result stays inside
 * Postgres's 63-byte identifier limit, and the suffix makes the name cluster-unique.
 */
const MAX_SLUG_PART = 40;
const IDENTIFIER_PATTERN = /^[a-z0-9_]+$/;

export function normalizeSlugBase(slug: string): string {
  return (
    slug
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, MAX_SLUG_PART) || 'ws'
  );
}

export function deriveDatabaseNames(slug: string, suffix: string): { dbName: string; roleName: string } {
  const base = normalizeSlugBase(slug);
  return { dbName: `octo_ws_${base}_${suffix}`, roleName: `octo_ws_${base}_${suffix}_rw` };
}

/**
 * True when `CREATE DATABASE` failed because the default template (`template1`)
 * is unavailable — for example due to a glibc/OS collation version mismatch on
 * `template1` after a base-image upgrade, or an active session holding `template1`
 * open (`55006` object_in_use). Retrying with `TEMPLATE template0` bypasses
 * `template1` while inheriting `template0`'s cluster encoding and locale.
 */
export function isDefaultTemplateUnavailable(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (code === '55006') return true;
  if (/collation version mismatch/i.test(message)) return true;
  if (/template1/i.test(message) && /template|collation|accessed by other users|incompatible/i.test(message)) {
    return true;
  }
  return false;
}

/** Doubles embedded quotes so an interpolated identifier cannot break out. */
function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Doubles embedded quotes so an interpolated literal cannot break out. */
function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Fails closed if a generated name is not the shape this module produces. */
function assertSafeName(name: string): void {
  if (!IDENTIFIER_PATTERN.test(name) || name.length > 63) {
    throw new Error(`Unsafe generated database identifier: ${name}`);
  }
}

let adminPool: pg.Pool | null = null;

/** True when a privileged provisioning credential is configured. */
export function provisioningConfigured(): boolean {
  return Boolean(adminUrl);
}

function getAdminPool(): pg.Pool {
  if (!adminUrl) {
    throw new Error('PROVISIONING_NOT_CONFIGURED: OCTO_ADMIN_URL is not set');
  }
  if (!adminPool) {
    adminPool = new Pool({
      connectionString: adminUrl,
      max: 2,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    // An idle pooled client can error; without a listener Node rethrows it as an
    // uncaught exception and the single-process host exits.
    adminPool.on('error', (err) => {
      console.error('[provisioning] idle admin client error:', err.message);
    });
  }
  return adminPool;
}

/**
 * The host/port a client should use. Defaults to the admin connection's own
 * endpoint; a deployment that reaches Postgres at a different address for clients
 * (for example a published port, or a host the admin connection reaches by a
 * compose-internal name) overrides it here.
 */
function clientEndpoint(): { host: string; port: string } {
  const parsed = new URL(adminUrl);
  return {
    host: process.env['OCTO_DB_PUBLIC_HOST'] || parsed.hostname,
    port: process.env['OCTO_DB_PUBLIC_PORT'] || parsed.port || '5432',
  };
}

/** Builds the once-returned client connection string. */
export function buildConnectionString(roleName: string, password: string, dbName: string): string {
  const url = new URL(adminUrl);
  const { host, port } = clientEndpoint();
  url.username = roleName;
  url.password = password;
  url.hostname = host;
  url.port = port;
  url.pathname = `/${dbName}`;
  return url.toString();
}

/**
 * The connection string the SERVER itself uses to reach a workspace database.
 *
 * Distinct from `buildConnectionString` on one point: this keeps the provisioning
 * connection's own endpoint. The server runs in the same network as Postgres, where
 * the client-facing `OCTO_DB_PUBLIC_HOST` (a Tailscale name) does not resolve, so
 * the internal endpoint -- `octo-db:5432` -- is the one that works from here.
 */
export function buildInternalConnectionString(
  roleName: string,
  password: string,
  dbName: string
): string {
  const url = new URL(adminUrl);
  url.username = roleName;
  url.password = password;
  url.pathname = `/${dbName}`;
  return url.toString();
}

export interface ProvisionedDatabase {
  dbName: string;
  roleName: string;
  password: string;
  connectionString: string;
}

export interface ClusterDatabaseInspection {
  dbExists: boolean;
  roleExists: boolean;
  ownerName: string | null;
}

/** Minimal queryable admin client seam for deterministic fault-injection tests. */
export interface AdminQueryClient {
  query<R extends pg.QueryResultRow = any>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

/** How many fresh suffixes to try before giving up on a name collision. */
const MAX_NAME_ATTEMPTS = 5;

/**
 * Enables platform search/vector extensions in a freshly created workspace database,
 * as the privileged connection.
 *
 * Extensions such as `vector` and `pg_search` are not *trusted* extensions,
 * so a `NOSUPERUSER` workspace role cannot create them itself ("permission denied to
 * create extension"). Enabling them here makes every workspace database ready for
 * optional app-owned `pgvector` columns and ParadeDB BM25 keyword search.
 *
 * Best effort per extension: a cluster without an optional extension (e.g., stock
 * pgvector in CI) still provisions cleanly without failing.
 */
async function enableWorkspaceExtensions(dbName: string): Promise<void> {
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 5000 });
  const extensions = [
    { name: 'vector', sql: 'CREATE EXTENSION IF NOT EXISTS vector' },
    { name: 'pg_search', sql: 'CREATE EXTENSION IF NOT EXISTS pg_search' },
  ];
  try {
    await client.connect();
    for (const ext of extensions) {
      try {
        await client.query(ext.sql);
      } catch (err) {
        console.warn(
          `[provisioning] ${ext.name} not enabled in ${dbName}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  } catch (err) {
    console.warn(
      `[provisioning] extensions check skipped in ${dbName}:`,
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function createDatabaseWithFallback(
  client: AdminQueryClient,
  dbName: string,
  roleName: string
): Promise<void> {
  try {
    await client.query(`CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(roleName)}`);
  } catch (err) {
    if (!isDefaultTemplateUnavailable(err)) {
      throw err;
    }
    console.warn(
      `[provisioning] default template unavailable for ${dbName} (${err instanceof Error ? err.message : String(err)}); retrying with TEMPLATE template0`
    );
    await client.query(
      `CREATE DATABASE ${quoteIdent(dbName)} OWNER ${quoteIdent(roleName)} TEMPLATE template0`
    );
  }
}

/**
 * Creates the role and database for a workspace and returns the client's
 * connection string. The caller writes the catalog row afterwards.
 *
 * The role is `NOSUPERUSER NOCREATEDB NOCREATEROLE` and owns only its own
 * database. `CONNECT` on that database is revoked from PUBLIC so only its owner
 * reaches it. If `CREATE DATABASE` or subsequent permission DDL fails after
 * `CREATE ROLE`, any partially created database and the newly created role are
 * dropped before rethrowing so failed attempts leave no orphaned roles behind.
 */
export async function provisionDatabase(
  slug: string,
  deps?: { client?: AdminQueryClient; enableExtensions?: (dbName: string) => Promise<void> }
): Promise<ProvisionedDatabase> {
  const injectedClient = deps?.client;
  const pooledClient = injectedClient ? null : await getAdminPool().connect();
  const client: AdminQueryClient = injectedClient ?? pooledClient!;
  const runExtensions = deps?.enableExtensions ?? enableWorkspaceExtensions;

  try {
    for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
      const suffix = randomBytes(4).toString('hex');
      const { dbName, roleName } = deriveDatabaseNames(slug, suffix);
      assertSafeName(dbName);
      assertSafeName(roleName);

      const taken = await client.query<{ taken: boolean }>(
        `SELECT (EXISTS(SELECT 1 FROM pg_database WHERE datname = $1)
               OR EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $2)) AS taken`,
        [dbName, roleName]
      );
      if (taken.rows[0]?.taken) continue;

      const password = randomBytes(24).toString('base64url');

      await client.query(
        `CREATE ROLE ${quoteIdent(roleName)} LOGIN PASSWORD ${quoteLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE`
      );

      let dbCreated = false;
      try {
        await createDatabaseWithFallback(client, dbName, roleName);
        dbCreated = true;
        await client.query(`REVOKE CONNECT ON DATABASE ${quoteIdent(dbName)} FROM PUBLIC`);
        await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${quoteIdent(roleName)}`);
      } catch (err) {
        if (dbCreated) {
          await client
            .query(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE)`)
            .catch((cleanupErr) => {
              console.error(
                `[provisioning] failed to clean up partial database ${dbName}:`,
                cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
              );
            });
        }
        await client.query(`DROP ROLE IF EXISTS ${quoteIdent(roleName)}`).catch((cleanupErr) => {
          console.error(
            `[provisioning] failed to clean up role ${roleName} after failed database creation:`,
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
          );
        });
        throw err;
      }

      await runExtensions(dbName);

      return { dbName, roleName, password, connectionString: buildConnectionString(roleName, password, dbName) };
    }

    throw new Error(`NAME_COLLISION: could not derive a unique database name for slug '${slug}'`);
  } finally {
    pooledClient?.release();
  }
}

/** Inspects whether a cataloged database and its role actually exist on the cluster. */
export async function inspectClusterDatabase(
  dbName: string,
  roleName: string,
  clientOverride?: AdminQueryClient
): Promise<ClusterDatabaseInspection> {
  assertSafeName(dbName);
  assertSafeName(roleName);
  const pooledClient = clientOverride ? null : await getAdminPool().connect();
  const client: AdminQueryClient = clientOverride ?? pooledClient!;
  try {
    const { rows } = await client.query<{
      dbExists: boolean;
      roleExists: boolean;
      ownerName: string | null;
    }>(
      `SELECT
         EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS "dbExists",
         EXISTS(SELECT 1 FROM pg_roles WHERE rolname = $2) AS "roleExists",
         (SELECT pg_get_userbyid(d.datdba) FROM pg_database d WHERE d.datname = $1) AS "ownerName"`,
      [dbName, roleName]
    );
    return (
      rows[0] ?? {
        dbExists: false,
        roleExists: false,
        ownerName: null,
      }
    );
  } finally {
    pooledClient?.release();
  }
}

/**
 * Finds cluster databases matching `octo_ws_<base>_<8-hex>` (owned by `<db>_rw`)
 * that are not yet recorded in `octo.workspace_databases`, so an interrupted
 * provisioning attempt can be recovered instead of blindly creating another DB.
 */
export async function findUncatalogedWorkspaceDatabases(
  slug: string,
  catalogedDbNames: Iterable<string>,
  clientOverride?: AdminQueryClient
): Promise<Array<{ dbName: string; roleName: string }>> {
  const base = normalizeSlugBase(slug);
  const pattern = `^octo_ws_${base}_[0-9a-f]{8}$`;
  const cataloged = new Set(catalogedDbNames);
  const pooledClient = clientOverride ? null : await getAdminPool().connect();
  const client: AdminQueryClient = clientOverride ?? pooledClient!;
  try {
    const { rows } = await client.query<{ dbName: string; roleName: string }>(
      `SELECT d.datname AS "dbName", r.rolname AS "roleName"
       FROM pg_database d
       JOIN pg_roles r ON r.oid = d.datdba
       WHERE d.datname ~ $1
         AND r.rolname = d.datname || '_rw'
       ORDER BY d.datname ASC`,
      [pattern]
    );
    return rows.filter((row) => !cataloged.has(row.dbName));
  } finally {
    pooledClient?.release();
  }
}

/**
 * Completes or repairs cluster-side setup for an already-created workspace
 * database without dropping any data: ensures the owning role exists with
 * `NOSUPERUSER NOCREATEDB NOCREATEROLE LOGIN`, sets a fresh password, enforces
 * database ownership and `CONNECT` ACL confinement, and enables platform extensions.
 */
export async function recoverProvisionedDatabase(
  dbName: string,
  roleName: string,
  deps?: { client?: AdminQueryClient; enableExtensions?: (dbName: string) => Promise<void> }
): Promise<ProvisionedDatabase> {
  assertSafeName(dbName);
  assertSafeName(roleName);
  const injectedClient = deps?.client;
  const pooledClient = injectedClient ? null : await getAdminPool().connect();
  const client: AdminQueryClient = injectedClient ?? pooledClient!;
  const runExtensions = deps?.enableExtensions ?? enableWorkspaceExtensions;

  try {
    const state = await inspectClusterDatabase(dbName, roleName, client);
    if (!state.dbExists) {
      throw new Error(`PROVISIONED_DATABASE_MISSING: database '${dbName}' does not exist in cluster`);
    }

    const password = randomBytes(24).toString('base64url');
    if (state.roleExists) {
      await client.query(
        `ALTER ROLE ${quoteIdent(roleName)} LOGIN PASSWORD ${quoteLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE`
      );
    } else {
      await client.query(
        `CREATE ROLE ${quoteIdent(roleName)} LOGIN PASSWORD ${quoteLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE`
      );
    }

    if (state.ownerName !== roleName) {
      await client.query(`ALTER DATABASE ${quoteIdent(dbName)} OWNER TO ${quoteIdent(roleName)}`);
    }
    await client.query(`REVOKE CONNECT ON DATABASE ${quoteIdent(dbName)} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${quoteIdent(roleName)}`);
    await runExtensions(dbName);

    return {
      dbName,
      roleName,
      password,
      connectionString: buildConnectionString(roleName, password, dbName),
    };
  } finally {
    pooledClient?.release();
  }
}

/**
 * Non-destructively verifies an existing provisioned database and repairs its
 * ownership, `CONNECT` grants, and extensions WITHOUT rotating its password, so
 * idempotent retries preserve existing client credentials.
 */
export async function ensureProvisionedDatabasePermissions(
  dbName: string,
  roleName: string,
  deps?: { client?: AdminQueryClient; enableExtensions?: (dbName: string) => Promise<void> }
): Promise<void> {
  assertSafeName(dbName);
  assertSafeName(roleName);
  const injectedClient = deps?.client;
  const pooledClient = injectedClient ? null : await getAdminPool().connect();
  const client: AdminQueryClient = injectedClient ?? pooledClient!;
  const runExtensions = deps?.enableExtensions ?? enableWorkspaceExtensions;

  try {
    const state = await inspectClusterDatabase(dbName, roleName, client);
    if (!state.dbExists) {
      throw new Error(`PROVISIONED_DATABASE_MISSING: database '${dbName}' does not exist in cluster`);
    }
    if (!state.roleExists) {
      throw new Error(`PROVISIONED_ROLE_MISSING: role '${roleName}' does not exist in cluster`);
    }
    if (state.ownerName !== roleName) {
      await client.query(`ALTER DATABASE ${quoteIdent(dbName)} OWNER TO ${quoteIdent(roleName)}`);
    }
    await client.query(`REVOKE CONNECT ON DATABASE ${quoteIdent(dbName)} FROM PUBLIC`);
    await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(dbName)} TO ${quoteIdent(roleName)}`);
    await runExtensions(dbName);
  } finally {
    pooledClient?.release();
  }
}

/**
 * Drops a provisioned database and its owning role.
 *
 * The workspace delete cascades the catalog row away, but no cascade reaches the
 * database or the role on the cluster -- without this they outlive their
 * workspace untraceable through Octo. Called by the delete route *after* the
 * workspace row is gone, outside that transaction, because `DROP DATABASE` cannot
 * run inside one.
 *
 * `WITH (FORCE)` disconnects any client still holding the database open; the
 * workspace is already deleted, so a lingering session is not a reason to keep
 * the resources. Best effort by design: the workspace is gone either way, so a
 * failure here is reported to the caller rather than failing the delete.
 */
/** On-disk size in bytes of each named database that exists. */
export async function databaseSizes(dbNames: string[]): Promise<Map<string, number>> {
  if (dbNames.length === 0) return new Map();
  const { rows } = await getAdminPool().query<{ datname: string; bytes: string }>(
    'SELECT datname, pg_database_size(datname)::text AS bytes FROM pg_database WHERE datname = ANY($1::text[])',
    [dbNames]
  );
  return new Map(rows.map((row) => [row.datname, Number(row.bytes)]));
}

export async function dropProvisionedDatabase(dbName: string, roleName: string): Promise<void> {
  assertSafeName(dbName);
  assertSafeName(roleName);
  const pool = getAdminPool();
  const client = await pool.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE)`);
    await client.query(`DROP ROLE IF EXISTS ${quoteIdent(roleName)}`);
  } finally {
    client.release();
  }
}

/**
 * Resets a provisioned role's password and returns the new value.
 *
 * The SQL surface (`src/server/query.ts`) must authenticate as the workspace's own
 * role, so it needs the password. Databases provisioned before Slice 21 have none
 * stored -- Slice 20 returned the string once and kept nothing -- so the surface
 * rotates one on first use and the caller stores it encrypted. Rotation only ever
 * produces a fresh credential for the same role; the role's authority is unchanged.
 */
export async function rotateRolePassword(roleName: string): Promise<string> {
  assertSafeName(roleName);
  const password = randomBytes(24).toString('base64url');
  const pool = getAdminPool();
  const client = await pool.connect();
  try {
    await client.query(`ALTER ROLE ${quoteIdent(roleName)} PASSWORD ${quoteLiteral(password)}`);
  } finally {
    client.release();
  }
  return password;
}
