/**
 * Octo Database Client (Server Runtime)
 *
 * Connects directly to PostgreSQL canonical tables in the octo schema.
 * Executes all queries against real PostgreSQL tables and SECURITY DEFINER RPCs.
 */

import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  GraphNamespaceRecord,
  GraphNamespaceSummary,
  GraphProjectionRecord,
  GraphProjectionRow,
} from '../types/graph';
export type {
  GraphNamespaceRecord,
  GraphNamespaceSummary,
  GraphProjectionRecord,
  GraphProjectionRow,
} from '../types/graph';
import type { RegisterVersionInput, RegisterVersionResult } from '../analytics/registration';
import {
  checkSnapshotExpectation,
  nextSnapshotSeq,
  type CompactionCommitInput,
  type CompactionCommitResult,
} from '../analytics/snapshots';
import type {
  AnalyticsExportMode,
  AnalyticsExportRecord,
  AnalyticsResultRecord,
  AnalyticsScheduleRecord,
  AnalyticsSink,
  AnalyticsSnapshotRecord,
  AnalyticsRunSummary,
  DatasetSummary,
  DatasetVersionRecord,
  SnapshotOperation,
  SpecParam,
  WorkspaceSpecRecord,
} from '../types/analytics';
const { Pool } = pg;

/**
 * Two database roles, two pools (Slice 14 — key-scope isolation fence):
 *
 * - `appPool`  connects as `octo_app` (a non-superuser, non-owner role). Because it
 *   is neither, Row-Level Security applies to it: the fence policies narrow every
 *   request to the workspace its credential is scoped to. This is the pool the
 *   authenticated data path runs on.
 * - `servicePool` connects as `octo_service` (BYPASSRLS). It is the small trusted
 *   surface that runs with no caller identity: login / bootstrap, the job worker,
 *   the archive lifecycle, and the server-owned control writes (jobs/activity)
 *   that intentionally have no client-side policy. Importing it is the grep-able
 *   boundary for "this code holds bypass authority."
 *
 * If neither OCTO_DB_URL nor OCTO_SERVICE_URL is set, both fall back to
 * DATABASE_URL, preserving the single-superuser connection used by local dev and
 * CI until the scoped roles are provisioned.
 */
export interface DbConfig {
  connectionString: string;
}

const legacyUrl =
  process.env['DATABASE_URL'] ??
  process.env['POSTGRES_URL'] ??
  process.env['SUPABASE_DB_URL'] ??
  'postgresql://postgres:postgres@localhost:54329/postgres';

// `||` (not `??`) so an empty value in a copied .env falls back rather than
// producing an empty connection string.
const appUrl = process.env['OCTO_DB_URL'] || legacyUrl;
const serviceUrl = process.env['OCTO_SERVICE_URL'] || legacyUrl;

export const dbPool = new Pool({
  connectionString: appUrl,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

export const servicePool = new Pool({
  connectionString: serviceUrl,
  max: 6,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// An idle pooled client can error (server restart, network reset, admin
// termination). Without a listener Node rethrows that 'error' event as an
// uncaught exception and the single-process host exits, so log and continue:
// the pool discards the broken client and the next query dials a fresh one.
dbPool.on('error', (err) => {
  console.error('[db] idle client error:', err.message);
});
servicePool.on('error', (err) => {
  console.error('[db] idle service client error:', err.message);
});

/**
 * The caller identity for the current request, populated by `authenticateRequest`
 * and read by `query()` to set the RLS claims. `runWithRequestIdentity()` seeds it
 * at the top of every request so each concurrent request carries its own object.
 *
 * `principalId` is bound directly (not derived from an auth-user lookup) so the
 * fence helpers resolve the exact caller even for a request whose first fenced read
 * would otherwise have to query `principals` — the chicken/egg the auth-bootstrap
 * readers used to hit before their identity existed.
 */
export interface RequestIdentity {
  principalId: string;
  workspaceId: string | null;
}
export const requestIdentity = new AsyncLocalStorage<RequestIdentity>();

/**
 * Binds the caller's principal id and, for a workspace-scoped key, its workspace
 * scope inside the current transaction via `set_config(..., is_local => true)`.
 * `is_local` guarantees both GUCs are discarded at COMMIT/ROLLBACK, so identity can
 * never survive on a client returned to the pool and be seen by the next caller —
 * the exact cross-tenant leak this guards. `octo.principal_id` is what the fence
 * helpers read; `request.workspace_id` is the key's scope (empty = unscoped).
 */
async function bindIdentity(client: pg.Client, id: RequestIdentity | undefined): Promise<void> {
  // Bind only once authentication has resolved a principal. An app-pool query that
  // runs before that leaves the claims unset, so RLS evaluates current_principal_id()
  // as NULL and fails closed — pre-identity reads must use queryService, never the
  // app pool.
  if (!id || !id.principalId) return;
  await client.query('SELECT set_config(\'octo.principal_id\', $1, true)', [id.principalId]);
  await client.query('SELECT set_config(\'request.workspace_id\', $1, true)', [id.workspaceId ?? '']);
}

/**
 * Fills in the current request's identity holder after authentication resolves.
 * The dispatcher seeds an empty holder at the top of every request; the store
 * object is mutated here so that every later `query()` on the app pool binds these
 * claims inside its own transaction. `workspaceId` is the *key's* scope (NULL for
 * an account-wide key or human session), which is what the fence restricts to.
 */
export function bindRequestIdentity(principalId: string, workspaceId: string | null): void {
  const id = requestIdentity.getStore();
  if (id) {
    id.principalId = principalId;
    id.workspaceId = workspaceId;
  }
}

/**
 * Runs `fn` with a fresh, empty identity holder bound to the async context, so
 * concurrent requests never share claims. Callers fill it via `bindRequestIdentity`
 * once authenticated. Without a wrapper, `query()` sees no store and binds nothing.
 */
export function runWithRequestIdentity<T>(fn: () => Promise<T>): Promise<T> {
  return requestIdentity.run({ principalId: '', workspaceId: null }, fn);
}

/**
 * Runs a single statement on the app pool, fenced. When a request identity is in
 * scope it is bound inside a transaction (BEGIN + COMMIT/ROLLBACK) so RLS sees it
 * and it cannot leak past this call. Pre-identity code that must run fenced passes
 * through here only after `authenticateRequest` has populated the store.
 */
export async function query<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
  const id = requestIdentity.getStore();
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    if (id) await bindIdentity(client, id);
    const res = await client.query(text, params);
    await client.query('COMMIT');
    return res.rows as T[];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs a single statement on the service pool (BYPASSRLS, no identity binding).
 * Reserved for login / bootstrap, the job worker, the archive lifecycle, and the
 * server-owned jobs/activity control writes — the surface that runs with no caller
 * principal and must therefore not be fenced.
 */
export async function queryService<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
  const client = await servicePool.connect();
  try {
    const res = await client.query(text, params);
    return res.rows as T[];
  } finally {
    client.release();
  }
}

/**
 * Runs `fn` inside a single transaction on one pooled client. Commits on success,
 * rolls back on any throw, and always releases the client. Multi-write invariants
 * (workspace + owner membership + key) must use this rather than separate `query`
 * calls, which each check out their own connection and cannot roll back together.
 *
 * `pool` defaults to the app pool (identity bound at BEGIN). Control-plane and
 * bootstrap transactions pass `servicePool` and are not fenced.
 */
export async function withTransaction<T>(
  fn: (client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<T>,
  pool: pg.Pool = dbPool
): Promise<T> {
  const id = pool === dbPool ? requestIdentity.getStore() : undefined;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (id) await bindIdentity(client, id);
    const result = await fn({
      query: async (text: string, params: unknown[] = []) => {
        const res = await client.query(text, params);
        return { rows: res.rows as unknown[] };
      },
    });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function testDbConnection(): Promise<{ connected: boolean; version?: string; error?: string }> {
  try {
    const rows = await query<{ version: string }>('SELECT version()');
    return { connected: true, version: rows[0]?.version };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { connected: false, error: message };
  }
}

// 1. Principals & Workspaces Operations
export async function dbInsertGuestPrincipal(
  id: string,
  authUserId: string,
  email: string,
  displayName: string
): Promise<{ id: string; email: string; displayName: string; isGuest: boolean }> {
  const sql = `
    INSERT INTO octo.principals (id, auth_user_id, email, display_name, is_guest, is_platform_owner)
    VALUES ($1, $2, $3, $4, true, false)
    ON CONFLICT (auth_user_id) DO UPDATE SET updated_at = now()
    RETURNING id, email, display_name AS "displayName", is_guest AS "isGuest";
  `;
  const rows = await queryService<{ id: string; email: string; displayName: string; isGuest: boolean }>(sql, [
    id,
    authUserId,
    email,
    displayName,
  ]);
  return rows[0]!;
}

export async function dbUpsertGooglePrincipal(
  authUserId: string,
  email: string,
  displayName: string | null,
  avatarUrl: string | null
): Promise<{
  id: string;
  authUserId: string;
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
  isGuest: boolean;
  isPlatformOwner: boolean;
}> {
  const ownerEmail = process.env['PLATFORM_OWNER_EMAIL'];
  const isOwner = Boolean(ownerEmail) && email.toLowerCase() === ownerEmail!.toLowerCase();
  const sql = `
    INSERT INTO octo.principals (id, auth_user_id, email, display_name, avatar_url, is_guest, is_platform_owner)
    VALUES (gen_random_uuid(), $1, $2, $3, $4, false, $5)
    ON CONFLICT (auth_user_id) DO UPDATE SET
      email = EXCLUDED.email,
      display_name = COALESCE(EXCLUDED.display_name, octo.principals.display_name),
      avatar_url = COALESCE(EXCLUDED.avatar_url, octo.principals.avatar_url),
      is_platform_owner = octo.principals.is_platform_owner OR EXCLUDED.is_platform_owner,
      is_guest = false,
      updated_at = now()
    RETURNING id, auth_user_id AS "authUserId", email, display_name AS "displayName", avatar_url AS "avatarUrl", is_guest AS "isGuest", is_platform_owner AS "isPlatformOwner";
  `;
  const rows = await queryService<{
    id: string;
    authUserId: string;
    email: string;
    displayName: string | null;
    avatarUrl: string | null;
    isGuest: boolean;
    isPlatformOwner: boolean;
  }>(sql, [authUserId, email, displayName, avatarUrl, isOwner]);
  return rows[0]!;
}

export async function dbInsertWorkspace(
  id: string,
  slug: string,
  name: string,
  description: string,
  createdBy: string
): Promise<{ id: string; slug: string; name: string; description: string }> {
  // This path only ever provisions the sandbox a principal is handed at sign-in,
  // so it is marked auto_provisioned: it must not count against the Slice 16
  // daily creation limit, which bounds deliberate POST /api/workspaces creates.
  const sql = `
    INSERT INTO octo.workspaces (id, slug, name, description, created_by, auto_provisioned)
    VALUES ($1, $2, $3, $4, $5, true)
    ON CONFLICT (slug) DO UPDATE SET updated_at = now()
    RETURNING id, slug, name, description;
  `;
  const rows = await queryService<{ id: string; slug: string; name: string; description: string }>(sql, [
    id,
    slug,
    name,
    description,
    createdBy,
  ]);
  return rows[0]!;
}

export async function dbInsertMembership(
  workspaceId: string,
  principalId: string,
  role: string
): Promise<void> {
  const sql = `
    INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
    VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now();
  `;
  await queryService(sql, [workspaceId, principalId, role]);
}

export async function dbGetAuthorizedWorkspaces(principalId: string): Promise<
  {
    id: string;
    slug: string;
    name: string;
    description: string | null;
    role: string;
    isOwner: boolean;
    retentionDays: number | null;
  }[]
> {
  // Authorization bootstrap: this runs the owner's cross-workspace bypass and a
  // principal's own membership join. Both read `principals`/`workspace_memberships`
  // by an explicit principal id that is not necessarily the bound RLS identity (the
  // OAuth callback and signed-media paths call it before any identity is bound), so
  // it runs on the trusted service pool. Route-level `requireScope`/`keyWorkspaceMatches`
  // remain the authority; the fence still guards every user-data read downstream.
  const pRows = await queryService<{ is_platform_owner: boolean }>(
    'SELECT is_platform_owner FROM octo.principals WHERE id = $1',
    [principalId]
  );
  if (pRows[0]?.is_platform_owner) {
    const sql = `
      SELECT
        w.id,
        w.slug,
        w.name,
        w.description,
        'owner' AS role,
        true AS "isOwner",
        w.retention_days AS "retentionDays"
      FROM octo.workspaces w
      ORDER BY w.name ASC;
    `;
    return queryService(sql, []);
  }
  const sql = `
    SELECT
      w.id,
      w.slug,
      w.name,
      w.description,
      m.role,
      (m.role = 'owner') AS "isOwner",
      w.retention_days AS "retentionDays"
    FROM octo.workspaces w
    JOIN octo.workspace_memberships m ON m.workspace_id = w.id
    WHERE m.principal_id = $1
    ORDER BY w.name ASC;
  `;
  return queryService(sql, [principalId]);
}

export async function dbGetWorkspaceMembership(
  workspaceId: string,
  principalId: string
): Promise<{ role: string } | null> {
  // Same bootstrap reason as dbGetAuthorizedWorkspaces: the worker and signed-media
  // paths resolve membership for a principal id with no bound RLS identity, so this
  // must not depend on the fence. It is a read only; it grants no bypass.
  const pRows = await queryService<{ is_platform_owner: boolean }>(
    'SELECT is_platform_owner FROM octo.principals WHERE id = $1',
    [principalId]
  );
  if (pRows[0]?.is_platform_owner) {
    return { role: 'owner' };
  }
  const sql = `
    SELECT role
    FROM octo.workspace_memberships
    WHERE workspace_id = $1 AND principal_id = $2
    LIMIT 1;
  `;
  const rows = await queryService<{ role: string }>(sql, [workspaceId, principalId]);
  return rows[0] ?? null;
}

export interface WorkspaceMemberRow {
  principalId: string;
  email: string;
  displayName: string | null;
  role: string;
  createdAt: string;
}

export interface WorkspaceInviteRow {
  email: string;
  role: string;
  invitedBy: string | null;
  createdAt: string;
}

/** A workspace's members and its additions still waiting for a first sign-in (#82). */
export async function dbListWorkspaceMembers(
  workspaceId: string
): Promise<{ members: WorkspaceMemberRow[]; pending: WorkspaceInviteRow[] }> {
  const members = await queryService<WorkspaceMemberRow>(
    `SELECT m.principal_id AS "principalId", p.email, p.display_name AS "displayName", m.role,
            m.created_at AS "createdAt"
     FROM octo.workspace_memberships m JOIN octo.principals p ON p.id = m.principal_id
     WHERE m.workspace_id = $1
     ORDER BY m.created_at`,
    [workspaceId]
  );
  const pending = await queryService<WorkspaceInviteRow>(
    `SELECT email, role, invited_by AS "invitedBy", created_at AS "createdAt"
     FROM octo.workspace_invites WHERE workspace_id = $1 ORDER BY created_at`,
    [workspaceId]
  );
  return { members, pending };
}

/** The principal signed in with this email, if any. Emails compare case-insensitively. */
export async function dbFindPrincipalByEmail(
  email: string
): Promise<{ id: string; email: string; displayName: string | null } | null> {
  const rows = await queryService<{ id: string; email: string; displayName: string | null }>(
    `SELECT id, email, display_name AS "displayName" FROM octo.principals
     WHERE lower(email) = lower($1)
     ORDER BY is_guest, created_at LIMIT 1`,
    [email]
  );
  return rows[0] ?? null;
}

/** Records an addition for an email nobody has signed in with yet; a repeat updates the role. */
export async function dbUpsertWorkspaceInvite(
  workspaceId: string,
  email: string,
  role: string,
  invitedBy: string
): Promise<WorkspaceInviteRow> {
  const rows = await queryService<WorkspaceInviteRow>(
    `INSERT INTO octo.workspace_invites (workspace_id, email, role, invited_by)
     VALUES ($1, lower($2), $3, $4)
     ON CONFLICT (workspace_id, email) DO UPDATE SET role = EXCLUDED.role, invited_by = EXCLUDED.invited_by
     RETURNING email, role, invited_by AS "invitedBy", created_at AS "createdAt"`,
    [workspaceId, email, role, invitedBy]
  );
  return rows[0]!;
}

/**
 * Turns every waiting addition for this email into a membership, at first sign-in.
 * An existing membership keeps its role. Returns the workspaces joined.
 */
export async function dbClaimWorkspaceInvites(
  principalId: string,
  email: string
): Promise<{ workspaceId: string; role: string }[]> {
  return withTransaction(async (client) => {
    const claimed = await client.query(
      `DELETE FROM octo.workspace_invites WHERE email = lower($1)
       RETURNING workspace_id AS "workspaceId", role`,
      [email]
    );
    const rows = claimed.rows as { workspaceId: string; role: string }[];
    for (const row of rows) {
      await client.query(
        `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
         VALUES ($1, $2, $3) ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
        [row.workspaceId, principalId, row.role]
      );
    }
    return rows;
  }, servicePool);
}

/**
 * Removes a member and every standing credential they hold for this workspace: the
 * workspace-pinned API keys they minted and the OAuth refresh tokens issued for it.
 * Route checks read membership live, so access tokens already out stop working on
 * their next request; revoking the rest keeps them dead if the person is re-added.
 * Never removes the owner. Also drops a waiting addition for the same email.
 */
export async function dbRemoveWorkspaceMember(
  workspaceId: string,
  email: string
): Promise<{ membershipRemoved: boolean; inviteRemoved: boolean; keysRevoked: number }> {
  return withTransaction(async (client) => {
    const removed = await client.query(
      `DELETE FROM octo.workspace_memberships m
       USING octo.principals p
       WHERE m.workspace_id = $1 AND m.principal_id = p.id AND lower(p.email) = lower($2)
         AND m.role <> 'owner'
       RETURNING m.principal_id AS "principalId"`,
      [workspaceId, email]
    );
    const principalIds = (removed.rows as { principalId: string }[]).map((r) => r.principalId);
    let keysRevoked = 0;
    if (principalIds.length > 0) {
      const keys = await client.query(
        // Revoking a key deletes its row; a trigger keeps its hash in revoked_api_keys.
        `DELETE FROM octo.api_keys
         WHERE workspace_id = $1 AND principal_id = ANY($2::uuid[])
         RETURNING id`,
        [workspaceId, principalIds]
      );
      keysRevoked = keys.rows.length;
      await client.query(
        `UPDATE octo.oauth_refresh_tokens SET revoked_at = now()
         WHERE workspace_id = $1 AND principal_id = ANY($2::uuid[]) AND revoked_at IS NULL`,
        [workspaceId, principalIds]
      );
    }
    const invite = await client.query(
      'DELETE FROM octo.workspace_invites WHERE workspace_id = $1 AND email = lower($2) RETURNING email',
      [workspaceId, email]
    );
    return { membershipRemoved: principalIds.length > 0, inviteRemoved: invite.rows.length > 0, keysRevoked };
  }, servicePool);
}

// 2. File Catalog Operations
export interface InsertFileOptions {
  originalSizeBytes?: number;
  storedSizeBytes?: number;
  compressionAlgorithm?: 'none' | 'zstd';
  originalSha256?: string | null;
  storedSha256?: string | null;
  uploadStatus?: 'pending' | 'ready' | 'failed';
  status?: 'pending' | 'active';
  metadata?: Record<string, unknown>;
}

export interface InsertedFileRecord {
  id: string;
  name: string;
  sizeBytes: number;
  originalSizeBytes: number;
  storedSizeBytes: number;
  compressionAlgorithm: 'none' | 'zstd';
  originalSha256: string | null;
  storedSha256: string | null;
  uploadStatus: 'pending' | 'ready' | 'failed';
  storageTier: 'standard' | 'infrequent_access';
  tieredAt: string | null;
  lastAccessedAt: string | null;
  mimeType: string;
  storageKey: string;
}

export async function dbInsertFile(
  id: string,
  workspaceId: string,
  createdBy: string,
  name: string,
  mimeType: string,
  sizeBytes: number,
  storageKey: string,
  contentHash: string | null = null,
  options: InsertFileOptions = {}
): Promise<InsertedFileRecord> {
  const originalSizeBytes = options.originalSizeBytes ?? sizeBytes;
  const storedSizeBytes = options.storedSizeBytes ?? sizeBytes;
  const compressionAlgorithm = options.compressionAlgorithm ?? 'none';
  const originalSha256 = options.originalSha256 ?? null;
  const storedSha256 = options.storedSha256 ?? null;
  const uploadStatus = options.uploadStatus ?? 'ready';
  const status = options.status ?? (uploadStatus === 'pending' ? 'pending' : 'active');
  const metadata = options.metadata ?? {};

  const sql = `
    INSERT INTO octo.files (
      id, workspace_id, created_by, name, mime_type, size_bytes,
      original_size_bytes, stored_size_bytes, compression_algorithm,
      original_sha256, stored_sha256, upload_status,
      provider, storage_key, status, content_hash, metadata
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'r2', $13, $14, $15, $16::jsonb)
    RETURNING
      id,
      name,
      size_bytes::double precision AS "sizeBytes",
      COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
      COALESCE(stored_size_bytes, size_bytes)::double precision AS "storedSizeBytes",
      compression_algorithm AS "compressionAlgorithm",
      original_sha256 AS "originalSha256",
      stored_sha256 AS "storedSha256",
      upload_status AS "uploadStatus",
      storage_tier AS "storageTier",
      tiered_at AS "tieredAt",
      last_accessed_at AS "lastAccessedAt",
      mime_type AS "mimeType",
      storage_key AS "storageKey";
  `;
  const rows = await query<InsertedFileRecord>(sql, [
    id,
    workspaceId,
    createdBy,
    name,
    mimeType,
    sizeBytes,
    originalSizeBytes,
    storedSizeBytes,
    compressionAlgorithm,
    originalSha256,
    storedSha256,
    uploadStatus,
    storageKey,
    status,
    contentHash,
    JSON.stringify(metadata),
  ]);
  return rows[0]!;
}

export async function dbCompleteFileUpload(
  workspaceId: string,
  fileId: string,
  patch: {
    sizeBytes: number;
    originalSizeBytes: number;
    storedSizeBytes: number;
    compressionAlgorithm: 'none' | 'zstd';
    originalSha256: string;
    storedSha256: string;
  }
): Promise<InsertedFileRecord | null> {
  const sql = `
    UPDATE octo.files
    SET
      size_bytes = $3,
      original_size_bytes = $4,
      stored_size_bytes = $5,
      compression_algorithm = $6,
      original_sha256 = $7,
      stored_sha256 = $8,
      content_hash = $7,
      upload_status = 'ready',
      status = 'active',
      updated_at = now()
    WHERE id = $1 AND workspace_id = $2 AND upload_status = 'pending'
    RETURNING
      id,
      name,
      size_bytes::double precision AS "sizeBytes",
      COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
      COALESCE(stored_size_bytes, size_bytes)::double precision AS "storedSizeBytes",
      compression_algorithm AS "compressionAlgorithm",
      original_sha256 AS "originalSha256",
      stored_sha256 AS "storedSha256",
      upload_status AS "uploadStatus",
      storage_tier AS "storageTier",
      tiered_at AS "tieredAt",
      last_accessed_at AS "lastAccessedAt",
      mime_type AS "mimeType",
      storage_key AS "storageKey";
  `;
  const rows = await query<InsertedFileRecord>(sql, [
    fileId,
    workspaceId,
    patch.sizeBytes,
    patch.originalSizeBytes,
    patch.storedSizeBytes,
    patch.compressionAlgorithm,
    patch.originalSha256,
    patch.storedSha256,
  ]);
  return rows[0] ?? null;
}

export async function dbListWorkspaceFiles(workspaceId: string): Promise<
  {
    id: string;
    name: string;
    sizeBytes: number;
    originalSizeBytes: number;
    storedSizeBytes: number;
    compressionAlgorithm: 'none' | 'zstd';
    originalSha256: string | null;
    storedSha256: string | null;
    uploadStatus: 'pending' | 'ready' | 'failed';
    storageTier: 'standard' | 'infrequent_access';
    tieredAt: string | null;
    lastAccessedAt: string | null;
    mimeType: string;
    storageKey: string;
    createdAt: string;
    archiveState: string;
    publishedAt: string | null;
  }[]
> {
  const sql = `
    SELECT id, name, size_bytes::double precision AS "sizeBytes",
           COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
           COALESCE(stored_size_bytes, size_bytes)::double precision AS "storedSizeBytes",
           compression_algorithm AS "compressionAlgorithm",
           original_sha256 AS "originalSha256",
           stored_sha256 AS "storedSha256",
           upload_status AS "uploadStatus",
           storage_tier AS "storageTier",
           tiered_at AS "tieredAt",
           last_accessed_at AS "lastAccessedAt",
           mime_type AS "mimeType",
           storage_key AS "storageKey", created_at AS "createdAt",
           archive_state AS "archiveState", published_at AS "publishedAt"
    FROM octo.files
    WHERE workspace_id = $1 AND status = 'active' AND upload_status = 'ready'
    ORDER BY created_at DESC;
  `;
  return query(sql, [workspaceId]);
}

export async function dbGetFile(
  workspaceId: string,
  fileId: string
): Promise<{
  id: string;
  name: string;
  storageKey: string;
  sizeBytes: number;
  originalSizeBytes: number;
  storedSizeBytes: number;
  compressionAlgorithm: 'none' | 'zstd';
  originalSha256: string | null;
  storedSha256: string | null;
  uploadStatus: 'pending' | 'ready' | 'failed';
  storageTier: 'standard' | 'infrequent_access';
  tieredAt: string | null;
  lastAccessedAt: string | null;
  mimeType: string;
  archiveState: string;
  archiveLocator: string | null;
  archiveHash: string | null;
  publishedAt: string | null;
  publicKey: string | null;
  metadata: Record<string, unknown>;
} | null> {
  const sql = `
    SELECT id, name, storage_key AS "storageKey", size_bytes::double precision AS "sizeBytes",
           COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
           COALESCE(stored_size_bytes, size_bytes)::double precision AS "storedSizeBytes",
           compression_algorithm AS "compressionAlgorithm",
           original_sha256 AS "originalSha256",
           stored_sha256 AS "storedSha256",
           upload_status AS "uploadStatus",
           storage_tier AS "storageTier",
           tiered_at AS "tieredAt",
           last_accessed_at AS "lastAccessedAt",
           mime_type AS "mimeType", archive_state AS "archiveState",
           archive_locator AS "archiveLocator", archive_hash AS "archiveHash",
           published_at AS "publishedAt", public_key AS "publicKey",
           metadata
    FROM octo.files
    WHERE id = $1 AND workspace_id = $2 AND status != 'deleted'
    LIMIT 1;
  `;
  const rows = await query<{
    id: string;
    name: string;
    storageKey: string;
    sizeBytes: number;
    originalSizeBytes: number;
    storedSizeBytes: number;
    compressionAlgorithm: 'none' | 'zstd';
    originalSha256: string | null;
    storedSha256: string | null;
    uploadStatus: 'pending' | 'ready' | 'failed';
    storageTier: 'standard' | 'infrequent_access';
    tieredAt: string | null;
    lastAccessedAt: string | null;
    mimeType: string;
    archiveState: string;
    archiveLocator: string | null;
    archiveHash: string | null;
    publishedAt: string | null;
    publicKey: string | null;
    metadata: Record<string, unknown>;
  }>(sql, [fileId, workspaceId]);
  return rows[0] ?? null;
}

/**
 * Updates an active, ready R2 file's storage tier ('standard' | 'infrequent_access')
 * and stamps `tiered_at = now()`, preserving `original_sha256`, `compression_algorithm`,
 * and all other file metadata.
 *
 * Runs on the trusted service pool pinned strictly to `(id, workspace_id)` because
 * `octo.files` RLS `FOR UPDATE` is limited to `owner | admin`, while `POST /api/files/:id/tier`
 * authorizes `operator+` callers before calling this function (matching `dbMarkFilePublished`
 * and `dbClearFilePublished`).
 */
export async function dbUpdateFileStorageTier(
  workspaceId: string,
  fileId: string,
  targetTier: 'standard' | 'infrequent_access'
): Promise<{
  id: string;
  name: string;
  storageKey: string;
  sizeBytes: number;
  originalSizeBytes: number;
  storedSizeBytes: number;
  compressionAlgorithm: 'none' | 'zstd';
  originalSha256: string | null;
  storedSha256: string | null;
  uploadStatus: 'pending' | 'ready' | 'failed';
  storageTier: 'standard' | 'infrequent_access';
  tieredAt: string | null;
  lastAccessedAt: string | null;
  mimeType: string;
  archiveState: string;
  publishedAt: string | null;
  publicKey: string | null;
} | null> {
  const sql = `
    UPDATE octo.files
    SET
      storage_tier = $3,
      tiered_at = now(),
      updated_at = now()
    WHERE id = $1
      AND workspace_id = $2
      AND status = 'active'
      AND upload_status = 'ready'
      AND archive_state = 'active_r2'
    RETURNING
      id,
      name,
      storage_key AS "storageKey",
      size_bytes::double precision AS "sizeBytes",
      COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
      COALESCE(stored_size_bytes, size_bytes)::double precision AS "storedSizeBytes",
      compression_algorithm AS "compressionAlgorithm",
      original_sha256 AS "originalSha256",
      stored_sha256 AS "storedSha256",
      upload_status AS "uploadStatus",
      storage_tier AS "storageTier",
      tiered_at AS "tieredAt",
      last_accessed_at AS "lastAccessedAt",
      mime_type AS "mimeType",
      archive_state AS "archiveState",
      published_at AS "publishedAt",
      public_key AS "publicKey";
  `;
  const rows = await queryService<{
    id: string;
    name: string;
    storageKey: string;
    sizeBytes: number;
    originalSizeBytes: number;
    storedSizeBytes: number;
    compressionAlgorithm: 'none' | 'zstd';
    originalSha256: string | null;
    storedSha256: string | null;
    uploadStatus: 'pending' | 'ready' | 'failed';
    storageTier: 'standard' | 'infrequent_access';
    tieredAt: string | null;
    lastAccessedAt: string | null;
    mimeType: string;
    archiveState: string;
    publishedAt: string | null;
    publicKey: string | null;
  }>(sql, [fileId, workspaceId, targetTier]);
  return rows[0] ?? null;
}

/**
 * Stamps `last_accessed_at = now()` on an authorized file read via `/api/files/content`.
 * Runs on the trusted service pool pinned explicitly to `(id, workspace_id)` because
 * read-only workspace members and share tokens are authorized to read content but
 * do not hold RLS UPDATE privileges on `octo.files`.
 */
export async function dbTouchFileAccessedAt(workspaceId: string, fileId: string): Promise<void> {
  await queryService(
    `UPDATE octo.files
        SET last_accessed_at = now()
      WHERE id = $1 AND workspace_id = $2 AND status = 'active'`,
    [fileId, workspaceId]
  );
}

/**
 * Batch-reads live `storage_tier` and `archive_state` for a set of file IDs in one
 * workspace (RLS-fenced). Used to annotate multimodal RAG hits when `includeMediaUrls: true`.
 */
export async function dbGetFileStorageStates(
  workspaceId: string,
  fileIds: string[]
): Promise<Map<string, { storageTier: string; archiveState: string }>> {
  const result = new Map<string, { storageTier: string; archiveState: string }>();
  if (fileIds.length === 0) return result;
  const rows = await query<{ id: string; storageTier: string; archiveState: string }>(
    `SELECT id, storage_tier AS "storageTier", archive_state AS "archiveState"
       FROM octo.files
      WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND status != 'deleted'`,
    [workspaceId, fileIds]
  );
  for (const row of rows) {
    result.set(row.id, { storageTier: row.storageTier, archiveState: row.archiveState });
  }
  return result;
}

/**
 * Loads the record the archive/restore lifecycle needs. Distinct from dbGetFile
 * because it also serves files whose active bytes were pruned after archiving.
 */
export async function dbGetArchiveRecord(
  workspaceId: string,
  fileId: string
): Promise<{
  fileId: string;
  workspaceId: string;
  name: string;
  mimeType: string;
  storageKey: string;
  compressionAlgorithm: 'none' | 'zstd';
  archiveState: string;
  archiveLocator: string | null;
  archiveHash: string | null;
} | null> {
  const sql = `
    SELECT id AS "fileId", workspace_id AS "workspaceId", name,
           mime_type AS "mimeType", storage_key AS "storageKey",
           compression_algorithm AS "compressionAlgorithm",
           archive_state AS "archiveState", archive_locator AS "archiveLocator",
           archive_hash AS "archiveHash"
    FROM octo.files
    WHERE id = $1 AND workspace_id = $2 AND status = 'active' AND upload_status = 'ready'
    LIMIT 1;
  `;
  const rows = await queryService<{
    fileId: string;
    workspaceId: string;
    name: string;
    mimeType: string;
    storageKey: string;
    compressionAlgorithm: 'none' | 'zstd';
    archiveState: string;
    archiveLocator: string | null;
    archiveHash: string | null;
  }>(sql, [fileId, workspaceId]);
  return rows[0] ?? null;
}

export interface FileVariantRecord {
  id: string;
  fileId: string;
  workspaceId: string;
  variantKey: string;
  mimeType: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  status: 'pending' | 'ready' | 'failed' | 'skipped';
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function dbUpsertPendingFileVariant(
  workspaceId: string,
  fileId: string,
  variantKey: string,
  mimeType: string,
  storageKey: string
): Promise<FileVariantRecord> {
  const sql = `
    INSERT INTO octo.file_variants (
      file_id, workspace_id, variant_key, mime_type, storage_key,
      size_bytes, sha256, width, height, duration_ms, status, error, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, 0, NULL, NULL, NULL, NULL, 'pending', NULL, now())
    ON CONFLICT (file_id, variant_key)
    DO UPDATE SET
      mime_type = EXCLUDED.mime_type,
      storage_key = EXCLUDED.storage_key,
      status = 'pending',
      error = NULL,
      updated_at = now()
    RETURNING
      id,
      file_id AS "fileId",
      workspace_id AS "workspaceId",
      variant_key AS "variantKey",
      mime_type AS "mimeType",
      storage_key AS "storageKey",
      size_bytes::double precision AS "sizeBytes",
      sha256,
      width,
      height,
      duration_ms AS "durationMs",
      status,
      error,
      created_at AS "createdAt",
      updated_at AS "updatedAt";
  `;
  const rows = await query<FileVariantRecord>(sql, [
    fileId,
    workspaceId,
    variantKey,
    mimeType,
    storageKey,
  ]);
  return rows[0]!;
}

export async function dbListFileVariants(
  workspaceId: string,
  fileId: string
): Promise<FileVariantRecord[]> {
  const sql = `
    SELECT
      id,
      file_id AS "fileId",
      workspace_id AS "workspaceId",
      variant_key AS "variantKey",
      mime_type AS "mimeType",
      storage_key AS "storageKey",
      size_bytes::double precision AS "sizeBytes",
      sha256,
      width,
      height,
      duration_ms AS "durationMs",
      status,
      error,
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    FROM octo.file_variants
    WHERE workspace_id = $1 AND file_id = $2
    ORDER BY variant_key ASC;
  `;
  return query<FileVariantRecord>(sql, [workspaceId, fileId]);
}

export async function dbGetReadyFileVariant(
  workspaceId: string,
  fileId: string,
  variantKey: string
): Promise<FileVariantRecord | null> {
  const sql = `
    SELECT
      id,
      file_id AS "fileId",
      workspace_id AS "workspaceId",
      variant_key AS "variantKey",
      mime_type AS "mimeType",
      storage_key AS "storageKey",
      size_bytes::double precision AS "sizeBytes",
      sha256,
      width,
      height,
      duration_ms AS "durationMs",
      status,
      error,
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    FROM octo.file_variants
    WHERE workspace_id = $1 AND file_id = $2 AND variant_key = $3 AND status = 'ready'
    LIMIT 1;
  `;
  const rows = await query<FileVariantRecord>(sql, [workspaceId, fileId, variantKey]);
  return rows[0] ?? null;
}

export async function dbGetFileForTranscodeService(
  workspaceId: string,
  fileId: string
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  storageKey: string;
  originalSizeBytes: number;
  compressionAlgorithm: 'none' | 'zstd';
  archiveState: string;
  uploadStatus: string;
} | null> {
  const sql = `
    SELECT
      id,
      name,
      mime_type AS "mimeType",
      storage_key AS "storageKey",
      COALESCE(original_size_bytes, size_bytes)::double precision AS "originalSizeBytes",
      compression_algorithm AS "compressionAlgorithm",
      archive_state AS "archiveState",
      upload_status AS "uploadStatus"
    FROM octo.files
    WHERE id = $1 AND workspace_id = $2 AND status = 'active' AND upload_status = 'ready'
    LIMIT 1;
  `;
  const rows = await queryService<{
    id: string;
    name: string;
    mimeType: string;
    storageKey: string;
    originalSizeBytes: number;
    compressionAlgorithm: 'none' | 'zstd';
    archiveState: string;
    uploadStatus: string;
  }>(sql, [fileId, workspaceId]);
  return rows[0] ?? null;
}

export async function dbUpdateFileVariantService(input: {
  fileId: string;
  workspaceId: string;
  variantKey: string;
  mimeType: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string | null;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  status: 'ready' | 'failed' | 'skipped';
  error?: string | null;
}): Promise<void> {
  const sql = `
    INSERT INTO octo.file_variants (
      file_id, workspace_id, variant_key, mime_type, storage_key,
      size_bytes, sha256, width, height, duration_ms, status, error, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
    ON CONFLICT (file_id, variant_key)
    DO UPDATE SET
      mime_type = EXCLUDED.mime_type,
      storage_key = EXCLUDED.storage_key,
      size_bytes = EXCLUDED.size_bytes,
      sha256 = EXCLUDED.sha256,
      width = EXCLUDED.width,
      height = EXCLUDED.height,
      duration_ms = EXCLUDED.duration_ms,
      status = EXCLUDED.status,
      error = EXCLUDED.error,
      updated_at = now();
  `;
  await queryService(sql, [
    input.fileId,
    input.workspaceId,
    input.variantKey,
    input.mimeType,
    input.storageKey,
    input.sizeBytes,
    input.sha256,
    input.width ?? null,
    input.height ?? null,
    input.durationMs ?? null,
    input.status,
    input.error ?? null,
  ]);
}

/** Persists a lifecycle transition. Only the supplied columns are written. */
export async function dbUpdateArchiveState(
  fileId: string,
  patch: {
    archiveState?: string;
    archiveProvider?: string | null;
    archiveLocator?: string | null;
    archiveHash?: string | null;
    archivedAt?: string | null;
    lastVerifiedAt?: string | null;
  }
): Promise<void> {
  const columns: Record<string, string> = {
    archiveState: 'archive_state',
    archiveProvider: 'archive_provider',
    archiveLocator: 'archive_locator',
    archiveHash: 'archive_hash',
    archivedAt: 'archived_at',
    lastVerifiedAt: 'last_verified_at',
  };

  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, column] of Object.entries(columns)) {
    if (key in patch) {
      params.push((patch as Record<string, unknown>)[key]);
      sets.push(`${column} = $${params.length}`);
    }
  }

  if (sets.length === 0) return;
  params.push(fileId);
  const updated = await queryService<{ id: string }>(
    `UPDATE octo.files SET ${sets.join(', ')}, updated_at = now() WHERE id = $${params.length} RETURNING id`,
    params
  );
  if (updated.length === 0) {
    throw new Error(`File ${fileId} no longer exists`);
  }
}

type FileDeleteClient = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
};

type LockedFileRow = {
  id: string;
  storageKey: string;
  archiveState: string;
  publicKey: string | null;
};

async function lockIdleFile(
  client: FileDeleteClient,
  workspaceId: string,
  fileId: string
): Promise<{ status: 'missing' } | { status: 'busy' } | { status: 'ready'; row: LockedFileRow }> {
  const files = await client.query(
    `SELECT id, storage_key AS "storageKey", archive_state AS "archiveState",
            public_key AS "publicKey"
     FROM octo.files WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
    [fileId, workspaceId]
  );
  const file = files.rows[0] as LockedFileRow | undefined;
  if (!file) return { status: 'missing' };

  // No FOR UPDATE here: octo.jobs carries only a SELECT policy, so a locking read
  // returns zero rows for the non-owner app role and the busy check silently passes.
  // Serialization against enqueue does not need it — the file row lock above is the
  // gate, and dbEnqueueFileTransition (service pool) also locks the file row.
  const transitions = await client.query(
    `SELECT id FROM octo.jobs
     WHERE workspace_id = $1 AND job_type IN ('archive_file', 'restore_file')
       AND payload->>'fileId' = $2 AND state IN ('queued', 'running')`,
    [workspaceId, fileId]
  );
  if (
    transitions.rows.length > 0 ||
    file.archiveState === 'archiving' ||
    file.archiveState === 'restoring'
  ) {
    return { status: 'busy' };
  }
  return { status: 'ready', row: file };
}

/**
 * Deletes a file only when no archive/restore transition is queued or running.
 * A published file is not removed here: the caller deletes the public object
 * first, then calls `dbFinishFileDelete`, so a failed public delete leaves the row.
 */
export async function dbDeleteFileIfIdle(
  workspaceId: string,
  fileId: string
): Promise<
  | { status: 'deleted'; storageKey: string; publicKey: null; archiveLocator?: string | null }
  | { status: 'awaiting_public_delete'; storageKey: string; publicKey: string }
  | { status: 'missing' }
  | { status: 'busy' }
> {
  return withTransaction(async (client) => {
    const locked = await lockIdleFile(client, workspaceId, fileId);
    if (locked.status !== 'ready') return locked;
    if (locked.row.publicKey) {
      return {
        status: 'awaiting_public_delete' as const,
        storageKey: locked.row.storageKey,
        publicKey: locked.row.publicKey,
      };
    }

    const deleted = await client.query(
      `DELETE FROM octo.files WHERE id = $1 AND workspace_id = $2
       RETURNING storage_key AS "storageKey", archive_locator AS "archiveLocator"`,
      [fileId, workspaceId]
    );
    const row = deleted.rows[0] as { storageKey: string; archiveLocator: string | null } | undefined;
    return row
      ? {
          status: 'deleted' as const,
          storageKey: row.storageKey,
          publicKey: null,
          archiveLocator: row.archiveLocator,
        }
      : { status: 'missing' as const };
  });
}

/** Removes a file row after its public object has already been deleted. */
export async function dbFinishFileDelete(
  workspaceId: string,
  fileId: string
): Promise<
  | { status: 'deleted'; storageKey: string; archiveLocator?: string | null }
  | { status: 'missing' }
  | { status: 'busy' }
> {
  return withTransaction(async (client) => {
    const locked = await lockIdleFile(client, workspaceId, fileId);
    if (locked.status !== 'ready') return locked;
    const deleted = await client.query(
      `DELETE FROM octo.files WHERE id = $1 AND workspace_id = $2
       RETURNING storage_key AS "storageKey", archive_locator AS "archiveLocator"`,
      [fileId, workspaceId]
    );
    const row = deleted.rows[0] as { storageKey: string; archiveLocator: string | null } | undefined;
    return row
      ? {
          status: 'deleted' as const,
          storageKey: row.storageKey,
          archiveLocator: row.archiveLocator,
        }
      : { status: 'missing' as const };
  });
}

/**
 * Records a publish. The service connection is required because operators are
 * not owner/admin, and the files update policy would change zero rows for them.
 * The WHERE clause still demands the file be active in this workspace.
 */
export async function dbMarkFilePublished(
  fileId: string,
  workspaceId: string,
  publicKey: string
): Promise<string | null> {
  const rows = await queryService<{ publishedAt: Date | string }>(
    `UPDATE octo.files
     SET published_at = now(), public_key = $3, updated_at = now()
     WHERE id = $1 AND workspace_id = $2 AND status = 'active' AND archive_state = 'active_r2'
     RETURNING published_at AS "publishedAt"`,
    [fileId, workspaceId, publicKey]
  );
  const value = rows[0]?.publishedAt;
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export async function dbClearFilePublished(fileId: string, workspaceId: string): Promise<void> {
  await queryService(
    `UPDATE octo.files
     SET published_at = NULL, public_key = NULL, updated_at = now()
     WHERE id = $1 AND workspace_id = $2`,
    [fileId, workspaceId]
  );
}

/** Public-route lookup. Returns no workspace id, storage key, or file name. */
export async function dbGetPublishedObject(
  fileId: string
): Promise<{ mimeType: string; publicKey: string } | null> {
  const rows = await queryService<{ mimeType: string; publicKey: string }>(
    `SELECT mime_type AS "mimeType", public_key AS "publicKey"
     FROM octo.files
     WHERE id = $1 AND status = 'active'
       AND published_at IS NOT NULL AND public_key IS NOT NULL
     LIMIT 1`,
    [fileId]
  );
  return rows[0] ?? null;
}

// 3. API Key Operations
export async function dbInsertApiKey(
  id: string,
  keyHash: string,
  prefix: string,
  name: string,
  principalId: string,
  workspaceId: string | null,
  role: string | null,
  scopes: string[],
  expiresAt: string | null = null
): Promise<void> {
  const sql = `
    INSERT INTO octo.api_keys (id, key_hash, prefix, name, principal_id, workspace_id, role, scopes, expires_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);
  `;
  await query(sql, [id, keyHash, prefix, name, principalId, workspaceId, role, scopes, expiresAt]);
}

/** Replaces the allowances on a key the principal owns. The secret stays. */
export async function dbUpdateApiKeyScopes(
  id: string,
  principalId: string,
  scopes: string[]
): Promise<{
  id: string;
  prefix: string;
  name: string;
  workspaceId: string | null;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
} | null> {
  const rows = await query<{
    id: string;
    prefix: string;
    name: string;
    workspaceId: string | null;
    scopes: string[];
    expiresAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
  }>(
    `UPDATE octo.api_keys
     SET scopes = $3
     WHERE id = $1 AND principal_id = $2
     RETURNING id, prefix, name, workspace_id AS "workspaceId", scopes,
               expires_at AS "expiresAt", last_used_at AS "lastUsedAt", created_at AS "createdAt"`,
    [id, principalId, scopes]
  );
  return rows[0] ?? null;
}

export async function dbVerifyApiKey(keyHash: string): Promise<{
  keyId: string;
  prefix: string;
  keyName: string;
  principalId: string;
  workspaceId: string | null;
  role: string | null;
  scopes: string[];
} | null> {
  // Uses SECURITY DEFINER function from migration!
  const sql = `
    SELECT 
      key_id AS "keyId",
      prefix,
      key_name AS "keyName",
      principal_id AS "principalId",
      workspace_id AS "workspaceId",
      role,
      scopes
    FROM octo.verify_api_key($1);
  `;
  const rows = await queryService<{
    keyId: string;
    prefix: string;
    keyName: string;
    principalId: string;
    workspaceId: string | null;
    role: string | null;
    scopes: string[];
  }>(sql, [keyHash]);
  return rows[0] ?? null;
}

/**
 * Re-checks that the DB-backed API key which minted a signed media URL is still
 * active (not revoked), unexpired, permitted for the target workspace, and still
 * holds the `files` scope. Runs through `queryService` because signed-media
 * fetches carry no bound RLS identity before verification completes.
 */
export async function dbCheckActiveMediaApiKey(
  keyId: string,
  principalId: string,
  workspaceId: string
): Promise<boolean> {
  const rows = await queryService<{ ok: number }>(
    `SELECT 1 AS ok
       FROM octo.api_keys
      WHERE id = $1
        AND principal_id = $2
        AND (workspace_id IS NULL OR workspace_id = $3)
        AND (expires_at IS NULL OR expires_at > now())
        AND 'files' = ANY(scopes)
      LIMIT 1`,
    [keyId, principalId, workspaceId]
  );
  return rows.length > 0;
}

/** Appends one key-use row; returns true when an established key shows up from an IP it has never used (#362). */
export async function dbRecordKeyUse(
  keyId: string,
  principalId: string | null,
  sourceIp: string | null,
  method: string | null,
  route: string | null,
  outcome: 'ok' | 'revoked' | 'expired'
): Promise<{ newIp: boolean; firstAlertThisHour: boolean }> {
  // A key's IP baseline is what it used in the 7 days after its first logged use.
  const rows = await queryService<{ newIp: boolean; firstAlertThisHour: boolean }>(
    `WITH prior AS (
       SELECT
         (SELECT min(used_at) FROM octo.agent_key_uses WHERE key_id = $1 AND outcome = 'ok') AS first_use,
         EXISTS (SELECT 1 FROM octo.agent_key_uses WHERE key_id = $1 AND source_ip = $3 AND outcome = 'ok') AS ip_seen,
         EXISTS (SELECT 1 FROM octo.agent_key_uses WHERE key_id = $1 AND outcome = $6
                   AND used_at > now() - interval '1 hour') AS alerted_recently
     ), ins AS (
       INSERT INTO octo.agent_key_uses (key_id, principal_id, source_ip, method, route, outcome)
       VALUES ($1, $2, $3, $4, $5, $6)
     )
     SELECT ($6 = 'ok' AND $3::text IS NOT NULL AND first_use < now() - interval '7 days' AND NOT ip_seen) AS "newIp",
            NOT alerted_recently AS "firstAlertThisHour"
     FROM prior`,
    [keyId, principalId, sourceIp, method, route, outcome]
  );
  return rows[0] ?? { newIp: false, firstAlertThisHour: false };
}

/**
 * Deletes key-use rows older than `days` (#432). Each key's first successful use
 * per IP stays: dbRecordKeyUse reads it for the key's first use and to tell a
 * new IP from a known one.
 */
export async function dbPruneKeyUses(days = 30): Promise<number> {
  const rows = await queryService<{ deleted: number }>(
    `WITH gone AS (
       DELETE FROM octo.agent_key_uses u
       WHERE u.used_at < now() - make_interval(days => $1)
         AND NOT (u.outcome = 'ok' AND u.used_at = (
           SELECT min(f.used_at) FROM octo.agent_key_uses f
           WHERE f.key_id = u.key_id AND f.outcome = 'ok' AND f.source_ip IS NOT DISTINCT FROM u.source_ip))
       RETURNING 1
     )
     SELECT count(*)::int AS deleted FROM gone`,
    [days]
  );
  return rows[0]?.deleted ?? 0;
}

/** True when the principal is the platform owner. */
export async function dbIsPlatformOwner(principalId: string): Promise<boolean> {
  const rows = await queryService<{ owner: boolean }>(
    'SELECT is_platform_owner AS owner FROM octo.principals WHERE id = $1',
    [principalId]
  );
  return rows[0]?.owner === true;
}

/**
 * Deletes guest accounts older than `days` and their auto-provisioned workspaces (#439).
 * A guest workspace with files, a provisioned database or a key used inside the
 * window is left, and so is the guest that owns it. Workspaces go first because
 * octo.workspaces.created_by is ON DELETE RESTRICT.
 */
export async function dbPruneGuests(days = 7): Promise<{ workspaces: number; principals: number }> {
  const workspaces = await queryService<{ deleted: number }>(
    `WITH gone AS (
       DELETE FROM octo.workspaces w USING octo.principals p
       WHERE p.id = w.created_by AND p.is_guest AND w.auto_provisioned
         AND p.created_at < now() - make_interval(days => $1)
         AND NOT EXISTS (SELECT 1 FROM octo.files f WHERE f.workspace_id = w.id)
         AND NOT EXISTS (SELECT 1 FROM octo.workspace_databases d WHERE d.workspace_id = w.id)
         AND NOT EXISTS (SELECT 1 FROM octo.api_keys k WHERE k.workspace_id = w.id
                           AND coalesce(k.last_used_at, k.created_at) > now() - make_interval(days => $1))
       RETURNING 1
     )
     SELECT count(*)::int AS deleted FROM gone`,
    [days]
  );
  const principals = await queryService<{ deleted: number }>(
    `WITH gone AS (
       DELETE FROM octo.principals p
       WHERE p.is_guest AND p.created_at < now() - make_interval(days => $1)
         AND NOT EXISTS (SELECT 1 FROM octo.workspaces w WHERE w.created_by = p.id)
       RETURNING 1
     )
     SELECT count(*)::int AS deleted FROM gone`,
    [days]
  );
  return { workspaces: workspaces[0]?.deleted ?? 0, principals: principals[0]?.deleted ?? 0 };
}

export interface KeyUseSummaryRow {
  keyId: string;
  keyName: string | null;
  keyPrefix: string | null;
  sourceIp: string | null;
  method: string | null;
  route: string | null;
  outcome: 'ok' | 'revoked' | 'expired';
  uses: number;
  firstUsedAt: string;
  lastUsedAt: string;
}

/** A principal's key uses, one row per key, IP, method, route and outcome; newest first. */
// Ids in a path become :id, so /api/vault/items/<uuid> calls group as one route.
export async function dbListKeyUseSummary(principalId: string, limit = 2000): Promise<KeyUseSummaryRow[]> {
  return queryService<KeyUseSummaryRow>(
    `SELECT u.key_id AS "keyId", k.name AS "keyName", coalesce(k.prefix, r.prefix) AS "keyPrefix",
            u.source_ip AS "sourceIp", u.method,
            regexp_replace(u.route, '/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '/:id', 'g') AS route,
            u.outcome,
            count(*)::int AS uses, min(u.used_at) AS "firstUsedAt", max(u.used_at) AS "lastUsedAt"
       FROM octo.agent_key_uses u
       LEFT JOIN octo.api_keys k ON k.id = u.key_id
       LEFT JOIN octo.revoked_api_keys r ON r.key_id = u.key_id
      WHERE u.principal_id = $1
      GROUP BY 1, 2, 3, 4, 5, 6, 7
      ORDER BY max(u.used_at) DESC
      LIMIT $2`,
    [principalId, limit]
  );
}

/** Looks up a key hash that no longer verifies: a revoked (deleted) or an expired key. */
export async function dbFindDeadApiKey(keyHash: string): Promise<{
  keyId: string;
  prefix: string | null;
  principalId: string | null;
  outcome: 'revoked' | 'expired';
} | null> {
  const rows = await queryService<{
    keyId: string;
    prefix: string | null;
    principalId: string | null;
    outcome: 'revoked' | 'expired';
  }>(
    `SELECT id AS "keyId", prefix, principal_id AS "principalId", 'expired' AS outcome
       FROM octo.api_keys WHERE key_hash = $1 AND expires_at <= now()
     UNION ALL
     SELECT key_id, prefix, principal_id, 'revoked'
       FROM octo.revoked_api_keys WHERE key_hash = $1
     LIMIT 1`,
    [keyHash]
  );
  return rows[0] ?? null;
}

export async function dbListApiKeys(
  principalId: string,
  workspaceId?: string
): Promise<
  {
    id: string;
    prefix: string;
    name: string;
    workspaceId: string | null;
    workspaceName: string | null;
    scopes: string[];
    expiresAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
  }[]
> {
  const sql = `
    SELECT k.id, k.prefix, k.name, k.workspace_id AS "workspaceId", w.name AS "workspaceName",
           k.scopes, k.expires_at AS "expiresAt", k.last_used_at AS "lastUsedAt", k.created_at AS "createdAt"
    FROM octo.api_keys k
    LEFT JOIN octo.workspaces w ON w.id = k.workspace_id
    WHERE k.principal_id = $1 AND (k.workspace_id IS NULL${workspaceId ? ' OR k.workspace_id = $2' : ''})
    ORDER BY k.created_at DESC;
  `;
  return query(sql, workspaceId ? [principalId, workspaceId] : [principalId]);
}

// 4. Scoped Share Operations (Slice 4)
export interface DbShareRow {
  id: string;
  workspaceId: string;
  resourceType: string;
  resourceId: string | null;
  tokenPrefix: string;
  permission: string;
  validFrom: string;
  validUntil: string | null;
  revokedAt: string | null;
  createdAt: string;
  lastAccessedAt: string | null;
  accessCount: number;
}

export async function dbInsertShare(
  id: string,
  workspaceId: string,
  resourceType: string,
  resourceId: string | null,
  tokenHash: string,
  tokenPrefix: string,
  permission: string,
  validUntil: string | null,
  createdBy: string
): Promise<DbShareRow> {
  const sql = `
    INSERT INTO octo.shares
      (id, workspace_id, resource_type, resource_id, token_hash, token_prefix, permission, valid_until, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING
      id, workspace_id AS "workspaceId", resource_type AS "resourceType", resource_id AS "resourceId",
      token_prefix AS "tokenPrefix", permission, valid_from AS "validFrom", valid_until AS "validUntil",
      revoked_at AS "revokedAt", created_at AS "createdAt",
      last_accessed_at AS "lastAccessedAt", access_count AS "accessCount";
  `;
  const rows = await query<DbShareRow>(sql, [
    id,
    workspaceId,
    resourceType,
    resourceId,
    tokenHash,
    tokenPrefix,
    permission,
    validUntil,
    createdBy,
  ]);
  return rows[0]!;
}

/**
 * Resolves an active share by token hash through the SECURITY DEFINER function.
 * Anonymous callers have no session, so this must not rely on RLS.
 */
export async function dbResolveShareByTokenHash(tokenHash: string): Promise<{
  shareId: string;
  workspaceId: string;
  resourceType: string;
  resourceId: string | null;
  permission: string;
  validUntil: string | null;
  createdBy: string;
} | null> {
  const sql = `
    SELECT s.id AS "shareId", s.workspace_id AS "workspaceId", s.resource_type AS "resourceType",
           s.resource_id AS "resourceId", s.permission, s.valid_until AS "validUntil",
           s.created_by AS "createdBy"
    FROM octo.resolve_share($1) r
    JOIN octo.shares s ON s.id = r.share_id;
  `;
  const rows = await queryService<{
    shareId: string;
    workspaceId: string;
    resourceType: string;
    resourceId: string | null;
    permission: string;
    validUntil: string | null;
    createdBy: string;
  }>(sql, [tokenHash]);
  return rows[0] ?? null;
}

/**
 * Re-checks that a share referenced by a signed media URL is still active. Like the
 * token resolver, this runs before any principal identity exists (a media token
 * carries a share id, not a caller), so it reads through the service pool.
 */
export async function dbResolveShareById(shareId: string): Promise<{
  workspaceId: string;
  createdBy: string;
  validUntil: string | null;
} | null> {
  const sql = `
    SELECT workspace_id AS "workspaceId", created_by AS "createdBy", valid_until AS "validUntil"
    FROM octo.shares
    WHERE id = $1
      AND revoked_at IS NULL
      AND valid_from <= now()
      AND (valid_until IS NULL OR valid_until > now())
    LIMIT 1;
  `;
  const rows = await queryService<{ workspaceId: string; createdBy: string; validUntil: string | null }>(sql, [shareId]);
  return rows[0] ?? null;
}

export async function dbListShares(workspaceId: string): Promise<DbShareRow[]> {
  const sql = `
    SELECT
      id, workspace_id AS "workspaceId", resource_type AS "resourceType", resource_id AS "resourceId",
      token_prefix AS "tokenPrefix", permission, valid_from AS "validFrom", valid_until AS "validUntil",
      revoked_at AS "revokedAt", created_at AS "createdAt",
      last_accessed_at AS "lastAccessedAt", access_count AS "accessCount"
    FROM octo.shares
    WHERE workspace_id = $1
    ORDER BY created_at DESC;
  `;
  return query<DbShareRow>(sql, [workspaceId]);
}

/** Revokes a share. Returns the workspace id, or null when no such share exists. */
export async function dbRevokeShare(shareId: string): Promise<{ workspaceId: string } | null> {
  const sql = `
    UPDATE octo.shares
    SET revoked_at = now()
    WHERE id = $1 AND revoked_at IS NULL
    RETURNING workspace_id AS "workspaceId";
  `;
  const rows = await query<{ workspaceId: string }>(sql, [shareId]);
  return rows[0] ?? null;
}

// 5. Job Operations (Slice 6)
export interface DbJobRow {
  id: string;
  workspaceId: string;
  jobType: string;
  state: string;
  idempotencyKey: string;
  attempt: number;
  maxAttempts: number;
  availableAt: string;
  leaseExpiresAt: string | null;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  errorCode: string | null;
  errorSummary: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const JOB_COLUMNS = `
  id, workspace_id AS "workspaceId", job_type AS "jobType", state,
  idempotency_key AS "idempotencyKey", attempt, max_attempts AS "maxAttempts",
  available_at AS "availableAt", lease_expires_at AS "leaseExpiresAt",
  payload, result, error_code AS "errorCode", error_summary AS "errorSummary",
  completed_at AS "completedAt", created_at AS "createdAt", updated_at AS "updatedAt"
`;

/**
 * Enqueues a job. A repeat with the same workspace, type, and idempotency key
 * returns the existing job rather than creating a second logical unit.
 */
export async function dbEnqueueJob(
  id: string,
  workspaceId: string,
  jobType: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
  createdBy: string | null,
  maxAttempts = 3
): Promise<{ job: DbJobRow; created: boolean }> {
  const insertSql = `
    INSERT INTO octo.jobs
      (id, workspace_id, job_type, idempotency_key, payload, created_by, max_attempts)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT (workspace_id, job_type, idempotency_key) DO NOTHING
    RETURNING ${JOB_COLUMNS};
  `;
  const inserted = await queryService<DbJobRow>(insertSql, [
    id,
    workspaceId,
    jobType,
    idempotencyKey,
    JSON.stringify(payload),
    createdBy,
    maxAttempts,
  ]);

  if (inserted[0]) {
    return { job: inserted[0], created: true };
  }

  const existing = await queryService<DbJobRow>(
    `SELECT ${JOB_COLUMNS} FROM octo.jobs
     WHERE workspace_id = $1 AND job_type = $2 AND idempotency_key = $3`,
    [workspaceId, jobType, idempotencyKey]
  );
  return { job: existing[0]!, created: false };
}

/** Queues one archive/restore transition while serialized with file deletion. */
export async function dbEnqueueFileTransition(
  id: string,
  workspaceId: string,
  direction: 'archive' | 'restore',
  idempotencyPrefix: string,
  payload: Record<string, unknown>,
  createdBy: string | null
): Promise<
  | { status: 'missing' }
  | { status: 'busy' }
  | { status: 'queued'; job: DbJobRow; created: boolean }
> {
  const fileId = String(payload['fileId'] ?? '');
  const jobType = direction === 'archive' ? 'archive_file' : 'restore_file';

  // Server-owned job transition, trusted/internal callers only. It INSERTs into
  // octo.jobs (which intentionally has no client-side write policy) and reads
  // octo.files without the RLS fence, so it runs on the service pool like every
  // other jobs/activity write. Every caller must have already performed a fenced,
  // scope-bound read of the same file on the app pool — the archive/restore route
  // does this via dbGetFile immediately before enqueueing — so a workspace-scoped
  // key naming another workspace is refused before reaching here. Do not expose
  // this as a client-facing operation. The `FOR UPDATE` row lock is load-bearing:
  // it serializes this transition against dbDeleteFileIfIdle.
  return withTransaction(async (client) => {
    const files = await client.query(
      `SELECT id, archive_state AS "archiveState" FROM octo.files
       WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [fileId, workspaceId]
    );
    const file = files.rows[0] as { id: string; archiveState: string } | undefined;
    if (!file) return { status: 'missing' };

    const open = await client.query(
      `SELECT ${JOB_COLUMNS} FROM octo.jobs
       WHERE workspace_id = $1 AND job_type IN ('archive_file', 'restore_file')
         AND payload->>'fileId' = $2 AND state IN ('queued', 'running')
       ORDER BY created_at DESC FOR UPDATE`,
      [workspaceId, fileId]
    );
    const activeJob = open.rows[0] as DbJobRow | undefined;
    if (activeJob) {
      return activeJob.jobType === jobType
        ? { status: 'queued', job: activeJob, created: false }
        : { status: 'busy' };
    }
    if (file.archiveState === 'archiving' || file.archiveState === 'restoring') {
      return { status: 'busy' };
    }

    const count = await client.query(
      `SELECT count(*)::int AS count FROM octo.jobs
       WHERE workspace_id = $1 AND job_type = $2 AND payload->>'fileId' = $3`,
      [workspaceId, jobType, fileId]
    );
    const cycle = Number((count.rows[0] as { count: number } | undefined)?.count ?? 0);
    const inserted = await client.query(
      `INSERT INTO octo.jobs
         (id, workspace_id, job_type, idempotency_key, payload, created_by, max_attempts)
       VALUES ($1, $2, $3, $4, $5, $6, 3)
       ON CONFLICT (workspace_id, job_type, idempotency_key) DO NOTHING
       RETURNING ${JOB_COLUMNS}`,
      [id, workspaceId, jobType, `${idempotencyPrefix}:${cycle}`, JSON.stringify(payload), createdBy]
    );
    if (inserted.rows[0]) {
      return { status: 'queued', job: inserted.rows[0] as DbJobRow, created: true };
    }

    const existing = await client.query(
      `SELECT ${JOB_COLUMNS} FROM octo.jobs
       WHERE workspace_id = $1 AND job_type = $2 AND idempotency_key = $3`,
      [workspaceId, jobType, `${idempotencyPrefix}:${cycle}`]
    );
    return { status: 'queued', job: existing.rows[0] as DbJobRow, created: false };
  }, servicePool);
}
/** Requeues a failed transition while its file is idle (or already gone). */
export async function dbRetryJob(
  jobId: string,
  workspaceId: string
): Promise<'requeued' | 'busy' | 'not_retryable'> {
  return withTransaction(async (client) => {
    const jobs = await client.query(
      `SELECT id, job_type AS "jobType", state, payload FROM octo.jobs
       WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [jobId, workspaceId]
    );
    const job = jobs.rows[0] as {
      id: string;
      jobType: string;
      state: string;
      payload: Record<string, unknown>;
    } | undefined;
    if (!job || job.state !== 'failed') return 'not_retryable';

    if (job.jobType === 'archive_file' || job.jobType === 'restore_file') {
      const fileId = typeof job.payload?.['fileId'] === 'string' ? job.payload['fileId'] : '';
      const files = await client.query(
        `SELECT id, archive_state AS "archiveState" FROM octo.files
         WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
        [fileId, workspaceId]
      );
      const file = files.rows[0] as { id: string; archiveState: string } | undefined;

      // A deleted file makes the transition moot. Requeue it so the worker can
      // resolve it as a no-op rather than stranding a failure the owner cannot clear.
      if (file) {
        const open = await client.query(
          `SELECT id FROM octo.jobs
           WHERE workspace_id = $1 AND job_type IN ('archive_file', 'restore_file')
             AND payload->>'fileId' = $2 AND state IN ('queued', 'running')
           FOR UPDATE`,
          [workspaceId, fileId]
        );
        if (
          open.rows.length > 0 ||
          file.archiveState === 'archiving' ||
          file.archiveState === 'restoring'
        ) {
          return 'busy';
        }
      }
    }

    const requeued = await client.query(
      `UPDATE octo.jobs
       SET state = 'queued', attempt = 0, available_at = now(),
           error_code = NULL, error_summary = NULL, completed_at = NULL, updated_at = now()
       WHERE id = $1 AND workspace_id = $2 AND state = 'failed' RETURNING id`,
      [jobId, workspaceId]
    );
    return requeued.rows.length > 0 ? 'requeued' : 'not_retryable';
  }, servicePool);
}

export async function dbListJobs(workspaceId: string, limit = 500): Promise<DbJobRow[]> {
  return query<DbJobRow>(
    `SELECT ${JOB_COLUMNS} FROM octo.jobs
     WHERE workspace_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [workspaceId, limit]
  );
}

export async function dbClaimJob(
  worker: string,
  leaseSeconds = 60,
  targetWorkspaceId: string | null = null
): Promise<{
  jobId: string;
  workspaceId: string;
  jobType: string;
  attempt: number;
  payload: Record<string, unknown>;
} | null> {
  const rows = await queryService<{
    job_id: string;
    workspace_id: string;
    job_type: string;
    attempt: number;
    payload: Record<string, unknown>;
  }>('SELECT * FROM octo.claim_job($1, $2, $3)', [worker, leaseSeconds, targetWorkspaceId]);

  const row = rows[0];
  if (!row) return null;
  return {
    jobId: row.job_id,
    workspaceId: row.workspace_id,
    jobType: row.job_type,
    attempt: Number(row.attempt),
    payload: row.payload ?? {},
  };
}

export async function dbCompleteJob(
  jobId: string,
  result: Record<string, unknown>
): Promise<boolean> {
  const rows = await queryService<{ id: string }>(
    `UPDATE octo.jobs
     SET state = 'completed', result = $2, completed_at = now(),
         lease_expires_at = NULL, lease_owner = NULL, updated_at = now()
     WHERE id = $1 AND state = 'running'
     RETURNING id`,
    [jobId, JSON.stringify(result)]
  );
  return rows.length > 0;
}

export async function dbFailJob(
  jobId: string,
  attempt: number,
  maxAttempts: number,
  errorCode: string,
  errorSummary: string,
  retryable: boolean
): Promise<{ state: string }> {
  const exhausted = attempt >= maxAttempts;

  if (!retryable || exhausted) {
    await queryService(
      `UPDATE octo.jobs
       SET state = 'failed', error_code = $2, error_summary = $3, completed_at = now(),
           lease_expires_at = NULL, lease_owner = NULL, updated_at = now()
       WHERE id = $1`,
      [jobId, errorCode, errorSummary]
    );
    return { state: 'failed' };
  }

  const backoffSeconds = Math.min(2 ** attempt, 300);
  await queryService(
    `UPDATE octo.jobs
     SET state = 'queued', error_code = $2, error_summary = $3,
         available_at = now() + make_interval(secs => $4),
         lease_expires_at = NULL, lease_owner = NULL, updated_at = now()
     WHERE id = $1`,
    [jobId, errorCode, errorSummary, backoffSeconds]
  );
  return { state: 'queued' };
}

export async function dbRecordActivity(
  workspaceId: string,
  eventType: string,
  summary: string,
  jobId: string | null = null,
  actorPrincipalId: string | null = null,
  detail: Record<string, unknown> = {}
): Promise<void> {
  await queryService(
    `INSERT INTO octo.activity (workspace_id, job_id, actor_principal_id, event_type, summary, detail)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [workspaceId, jobId, actorPrincipalId, eventType, summary, JSON.stringify(detail)]
  );
}

export async function dbListActivity(
  workspaceId: string,
  limit = 1000
): Promise<
  {
    id: string;
    eventType: string;
    summary: string;
    jobId: string | null;
    createdAt: string;
  }[]
> {
  return query(
    `SELECT id, event_type AS "eventType", summary, job_id AS "jobId", created_at AS "createdAt"
     FROM octo.activity
     WHERE workspace_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [workspaceId, limit]
  );
}

export interface OpsEventInput {
  workspaceId: string | null;
  source: 'api' | 'worker';
  eventType: string;
  errorCode: string | null;
  severity: 'warning' | 'error' | 'critical';
  detail: Record<string, unknown>;
  jobId?: string | null;
  route?: string | null;
  jobType?: string | null;
}

/**
 * Records a structured operational failure. Writes through the service pool: a
 * failure can happen before a caller identity exists (auth errors, pre-workspace
 * 500s), and the writer must not itself be subject to the fence it is reporting on.
 * Callers treat this as best-effort — capture must never break the request path.
 */
export async function dbRecordOpsEvent(input: OpsEventInput): Promise<void> {
  await queryService(
    `INSERT INTO octo.ops_events
       (workspace_id, source, event_type, error_code, severity, detail, job_id, route, job_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.workspaceId,
      input.source,
      input.eventType,
      input.errorCode,
      input.severity,
      JSON.stringify(input.detail),
      input.jobId ?? null,
      input.route ?? null,
      input.jobType ?? null,
    ]
  );
}

/** Recent operational events for a workspace, newest first, optionally by error code. */
export async function dbListOpsEvents(
  workspaceId: string,
  errorCode: string | null,
  limit = 100
): Promise<
  {
    id: string;
    source: string;
    eventType: string;
    errorCode: string | null;
    severity: string;
    detail: Record<string, unknown>;
    jobId: string | null;
    route: string | null;
    jobType: string | null;
    createdAt: string;
  }[]
> {
  const params: unknown[] = [workspaceId];
  let filter = 'workspace_id = $1';
  if (errorCode) {
    params.push(errorCode);
    filter += ` AND error_code = $${params.length}`;
  }
  params.push(limit);
  return query(
    `SELECT id, source, event_type AS "eventType", error_code AS "errorCode", severity,
            detail, job_id AS "jobId", route, job_type AS "jobType", created_at AS "createdAt"
     FROM octo.ops_events
     WHERE ${filter}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params
  );
}

export interface OpsSummary {
  failureCounts: {
    errorCode: string | null;
    source: string;
    severity: string;
    eventCount: number;
    firstSeen: string;
    lastSeen: string;
  }[];
  failuresByJobTypeDay: {
    jobType: string;
    day: string;
    errorCode: string | null;
    eventCount: number;
  }[];
  unhealthyJobs: {
    jobId: string;
    jobType: string;
    state: string;
    attempt: number;
    maxAttempts: number;
    leaseExpiresAt: string | null;
    errorCode: string | null;
    errorSummary: string | null;
    updatedAt: string;
  }[];
}

/**
 * The O2 classification views, read over HTTP (issue #140, slice O3).
 *
 * The views are `security_invoker`, so reading them through the fenced `query()`
 * on the app pool applies the caller's own RLS context: the member policy and the
 * slice-14 tenant fence still narrow the rows. This function adds no aggregation
 * of its own -- it selects from the views, so the SQL stays in one place.
 */
export async function dbGetOpsSummary(workspaceId: string): Promise<OpsSummary> {
  const [failureCounts, failuresByJobTypeDay, unhealthyJobs] = await Promise.all([
    query<OpsSummary['failureCounts'][number]>(
      `SELECT error_code AS "errorCode", source, severity, event_count::int AS "eventCount",
              first_seen AS "firstSeen", last_seen AS "lastSeen"
       FROM octo.ops_failure_counts
       WHERE workspace_id = $1
       ORDER BY event_count DESC, error_code`,
      [workspaceId]
    ),
    query<OpsSummary['failuresByJobTypeDay'][number]>(
      `SELECT job_type AS "jobType", day, error_code AS "errorCode", event_count::int AS "eventCount"
       FROM octo.ops_failures_by_job_type_day
       WHERE workspace_id = $1
       ORDER BY day DESC, job_type`,
      [workspaceId]
    ),
    query<OpsSummary['unhealthyJobs'][number]>(
      `SELECT job_id AS "jobId", job_type AS "jobType", state, attempt, max_attempts AS "maxAttempts",
              lease_expires_at AS "leaseExpiresAt", error_code AS "errorCode",
              error_summary AS "errorSummary", updated_at AS "updatedAt"
       FROM octo.ops_unhealthy_jobs
       WHERE workspace_id = $1
       ORDER BY updated_at DESC`,
      [workspaceId]
    ),
  ]);
  return { failureCounts, failuresByJobTypeDay, unhealthyJobs };
}

// 6. Retrieval Operations (Slice 8 + RAG v2)
export async function dbEnsureEmbeddingConfig(
  workspaceId: string,
  model: string,
  modelVersion: string,
  dimensions: number,
  chunker: string,
  chunkSize: number,
  chunkOverlap: number,
  run: typeof query = query,
  embeddingSpace: 'text' | 'multimodal' | 'audio' = 'text'
): Promise<string> {
  const sql = `
    INSERT INTO octo.embedding_configs
      (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT (workspace_id, embedding_space, model, model_version, chunker, chunk_size, chunk_overlap)
    DO NOTHING
    RETURNING id;
  `;
  const inserted = await run<{ id: string }>(sql, [
    workspaceId, embeddingSpace, model, modelVersion, dimensions, chunker, chunkSize, chunkOverlap,
  ]);
  if (inserted[0]) return inserted[0].id;

  const existing = await run<{ id: string }>(
    `SELECT id FROM octo.embedding_configs
     WHERE workspace_id = $1 AND embedding_space = $2 AND model = $3 AND model_version = $4
       AND chunker = $5 AND chunk_size = $6 AND chunk_overlap = $7`,
    [workspaceId, embeddingSpace, model, modelVersion, chunker, chunkSize, chunkOverlap]
  );
  return existing[0]!.id;
}

export interface UpsertDocumentOptions {
  collection?: string;
  metadata?: Record<string, unknown>;
  externalId?: string | null;
}

/**
 * Registers an immutable document version. A repeat of the same content hash
 * returns the existing version instead of creating a duplicate.
 *
 * `fileId` links a version indexed from an uploaded file; `run` lets the queue
 * worker, which has no caller identity, write through the service pool.
 */
export async function dbUpsertDocumentVersion(
  workspaceId: string,
  title: string,
  contentHash: string,
  mimeType: string,
  byteSize: number,
  extractedText: string,
  createdBy: string | null,
  fileId: string | null = null,
  run: typeof query = query,
  options: UpsertDocumentOptions = {}
): Promise<{ versionId: string; documentId: string; collection: string; created: boolean }> {
  const collection = options.collection ?? 'default';
  const hasMetadata = options.metadata !== undefined;
  const metadataJson = JSON.stringify(options.metadata ?? {});
  const externalId = options.externalId ?? null;
  let documentId: string | undefined;

  if (externalId) {
    const existingByExt = await run<{ id: string }>(
      `UPDATE octo.documents
       SET title = $4,
           metadata = CASE WHEN $6::boolean THEN $5::jsonb ELSE metadata END
       WHERE workspace_id = $1 AND collection = $2 AND external_id = $3
       RETURNING id`,
      [workspaceId, collection, externalId, title, metadataJson, hasMetadata]
    );
    documentId = existingByExt[0]?.id;
  }

  if (!documentId) {
    const docSql = `
      INSERT INTO octo.documents (workspace_id, collection, title, metadata, external_id, created_by)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6)
      ON CONFLICT (workspace_id, collection, title) DO UPDATE
        SET metadata = CASE WHEN $7::boolean THEN EXCLUDED.metadata ELSE octo.documents.metadata END,
            external_id = COALESCE(EXCLUDED.external_id, octo.documents.external_id)
      RETURNING id;
    `;
    const docInserted = await run<{ id: string }>(docSql, [
      workspaceId,
      collection,
      title,
      metadataJson,
      externalId,
      createdBy,
      hasMetadata,
    ]);
    documentId = docInserted[0]?.id;
  }

  if (!documentId) {
    const found = await run<{ id: string }>(
      'SELECT id FROM octo.documents WHERE workspace_id = $1 AND collection = $2 AND title = $3',
      [workspaceId, collection, title]
    );
    documentId = found[0]!.id;
  }

  const versionSql = `
    INSERT INTO octo.document_versions
      (document_id, workspace_id, version_number, content_hash, mime_type, byte_size,
       extracted_text, extraction_status, file_id)
    VALUES (
      $1, $2,
      COALESCE((SELECT MAX(version_number) + 1 FROM octo.document_versions WHERE document_id = $1), 1),
      $3, $4, $5, $6, 'extracted', $7
    )
    ON CONFLICT (document_id, content_hash) DO NOTHING
    RETURNING id;
  `;
  const versionInserted = await run<{ id: string }>(versionSql, [
    documentId, workspaceId, contentHash, mimeType, byteSize, extractedText, fileId,
  ]);

  if (versionInserted[0]) {
    return { versionId: versionInserted[0].id, documentId, collection, created: true };
  }

  const existing = await run<{ id: string }>(
    'SELECT id FROM octo.document_versions WHERE document_id = $1 AND content_hash = $2',
    [documentId, contentHash]
  );
  return { versionId: existing[0]!.id, documentId, collection, created: false };
}

/** Writes chunks and embeddings for a version, replacing any prior derived rows. */
export async function dbReplaceChunksAndEmbeddings(
  workspaceId: string,
  versionId: string,
  configId: string,
  chunks: Array<{
    chunkIndex: number;
    chunkKey: string;
    content: string;
    startOffset: number;
    endOffset: number;
    tokenEstimate: number;
    page?: number | null;
    modality?: string;
    mediaFileId?: string | null;
    locator?: Record<string, unknown>;
  }>,
  vectors: number[][],
  run: typeof query = query,
  embeddingSpace: 'text' | 'multimodal' | 'audio' = 'text'
): Promise<number> {
  // Derived artifacts are rebuilt as a unit so a partial run cannot leave a
  // half-indexed version.
  await run(
    'DELETE FROM octo.embeddings WHERE workspace_id = $1 AND embedding_space = $2 AND chunk_id IN (SELECT id FROM octo.chunks WHERE document_version_id = $3)',
    [workspaceId, embeddingSpace, versionId]
  );
  if (embeddingSpace === 'text') {
    await run('DELETE FROM octo.chunks WHERE document_version_id = $1', [versionId]);
  }

  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    const inserted = await run<{ id: string }>(
      `INSERT INTO octo.chunks
         (workspace_id, document_version_id, config_id, chunk_index, chunk_key, content,
          start_offset, end_offset, token_estimate, page, modality, media_file_id, locator)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
       ON CONFLICT (document_version_id, config_id, chunk_key) DO UPDATE
         SET content = EXCLUDED.content,
             modality = EXCLUDED.modality,
             media_file_id = EXCLUDED.media_file_id,
             locator = EXCLUDED.locator
       RETURNING id`,
      [
        workspaceId,
        versionId,
        configId,
        chunk.chunkIndex,
        chunk.chunkKey,
        chunk.content,
        chunk.startOffset,
        chunk.endOffset,
        chunk.tokenEstimate,
        chunk.page ?? null,
        chunk.modality ?? 'text',
        chunk.mediaFileId ?? null,
        JSON.stringify(chunk.locator ?? {}),
      ]
    );
    const chunkId = inserted[0]!.id;
    const vectorLiteral = `[${(vectors[i] ?? []).join(',')}]`;
    await run(
      `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
       VALUES ($1, $2, $3, $4, $5::halfvec)
       ON CONFLICT (chunk_id, config_id) DO UPDATE
         SET embedding = EXCLUDED.embedding, embedding_space = EXCLUDED.embedding_space`,
      [workspaceId, chunkId, configId, embeddingSpace, vectorLiteral]
    );
  }

  return chunks.length;
}

export interface RagDbFilter {
  documentIds?: string[];
  titlePrefix?: string;
  latestVersionOnly?: boolean;
  collection?: string;
  collections?: string[];
  metadata?: Record<string, unknown>;
  modality?: string;
  minSimilarity?: number;
  minScore?: number;
  embeddingSpace?: 'text' | 'multimodal' | 'audio';
}

export interface RagSearchMatch {
  chunkId: string;
  documentVersionId: string;
  documentId: string;
  title: string;
  collection: string;
  metadata: Record<string, unknown>;
  versionNumber: number;
  page: number | null;
  modality: string;
  mediaFileId: string | null;
  locator: Record<string, unknown>;
  content: string;
  chunkIndex: number;
  similarity: number | null;
  lexicalScore: number | null;
  score: number;
  model: string;
  modelVersion: string;
  chunker: string;
}

export interface QdrantSyncChunkRow {
  chunkId: string;
  chunkKey?: string;
  chunker?: string;
  workspaceId: string;
  documentId: string;
  documentVersionId: string;
  title: string;
  collection: string;
  metadata: Record<string, unknown>;
  versionNumber: number;
  isLatest: boolean;
  modality: string;
  embeddingSpace: 'text' | 'multimodal' | 'audio';
  embeddingText: string;
}

/**
 * Reads all canonical chunks and embeddings for one document version (across
 * both text and multimodal spaces) for Postgres -> Qdrant syncing. Uses the
 * trusted service pool strictly pinned to `workspaceId` so worker jobs work.
 */
export async function dbReadVersionChunksForQdrant(
  workspaceId: string,
  documentVersionId: string
): Promise<QdrantSyncChunkRow[]> {
  return queryService<QdrantSyncChunkRow>(
    `SELECT c.id AS "chunkId",
            c.chunk_key AS "chunkKey",
            ec.chunker AS "chunker",
            c.workspace_id AS "workspaceId",
            d.id AS "documentId",
            v.id AS "documentVersionId",
            d.title,
            d.collection,
            d.metadata,
            v.version_number AS "versionNumber",
            (v.version_number = (
               SELECT max(v2.version_number)
               FROM octo.document_versions v2
               WHERE v2.document_id = d.id
             )) AS "isLatest",
            c.modality,
            e.embedding_space AS "embeddingSpace",
            e.embedding::text AS "embeddingText"
     FROM octo.chunks c
     JOIN octo.document_versions v ON v.id = c.document_version_id
     JOIN octo.documents d ON d.id = v.document_id
     JOIN octo.embeddings e ON e.chunk_id = c.id AND e.workspace_id = c.workspace_id
     JOIN octo.embedding_configs ec ON ec.id = e.config_id
     WHERE c.workspace_id = $1 AND c.document_version_id = $2
     ORDER BY c.id ASC`,
    [workspaceId, documentVersionId]
  );
}

/**
 * Reads the current canonical title for one document from Postgres (service pool)
 * so queued `qdrant_sync_rename` retry jobs always converge to the latest title
 * instead of replaying a stale title snapshot (or clean up if deleted).
 */
export async function dbGetDocumentTitleForQdrant(
  workspaceId: string,
  documentId: string
): Promise<string | null> {
  const rows = await queryService<{ title: string }>(
    `SELECT title FROM octo.documents WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
    [workspaceId, documentId]
  );
  return rows[0]?.title ?? null;
}

/**
 * Lists every live workspace and its count of canonical chunks that have at least
 * one embedding in Postgres (used by the Postgres <-> Qdrant drift checker).
 */
export async function dbListWorkspaceEmbeddedChunkCounts(): Promise<
  Array<{ workspaceId: string; chunkCount: number }>
> {
  const rows = await queryService<{ workspaceId: string; chunkCount: string }>(
    `SELECT w.id AS "workspaceId",
            count(DISTINCT e.chunk_id)::text AS "chunkCount"
     FROM octo.workspaces w
     LEFT JOIN octo.embeddings e ON e.workspace_id = w.id
     GROUP BY w.id
     ORDER BY w.id ASC`
  );
  return rows.map((r) => ({ workspaceId: r.workspaceId, chunkCount: Number(r.chunkCount) }));
}

/**
 * Lists all canonical embedded chunk UUIDs for one workspace (used only when
 * drift repair detects a count mismatch for that workspace).
 */
export async function dbListEmbeddedChunkIdsForWorkspace(workspaceId: string): Promise<string[]> {
  const rows = await queryService<{ chunkId: string }>(
    `SELECT DISTINCT chunk_id AS "chunkId"
     FROM octo.embeddings
     WHERE workspace_id = $1
     ORDER BY chunk_id ASC`,
    [workspaceId]
  );
  return rows.map((r) => r.chunkId);
}

/**
 * Reads canonical chunk + embedding rows for an explicit subset of chunk UUIDs
 * within a workspace (used by drift auto-repair to upsert only missing chunks).
 */
export async function dbReadSpecificChunksForQdrant(
  workspaceId: string,
  chunkIds: string[]
): Promise<QdrantSyncChunkRow[]> {
  if (chunkIds.length === 0) return [];
  return queryService<QdrantSyncChunkRow>(
    `SELECT c.id AS "chunkId",
            c.chunk_key AS "chunkKey",
            ec.chunker AS "chunker",
            c.workspace_id AS "workspaceId",
            d.id AS "documentId",
            v.id AS "documentVersionId",
            d.title,
            d.collection,
            d.metadata,
            v.version_number AS "versionNumber",
            (v.version_number = (
               SELECT max(v2.version_number)
               FROM octo.document_versions v2
               WHERE v2.document_id = d.id
             )) AS "isLatest",
            c.modality,
            e.embedding_space AS "embeddingSpace",
            e.embedding::text AS "embeddingText"
     FROM octo.chunks c
     JOIN octo.document_versions v ON v.id = c.document_version_id
     JOIN octo.documents d ON d.id = v.document_id
     JOIN octo.embeddings e ON e.chunk_id = c.id AND e.workspace_id = c.workspace_id
     JOIN octo.embedding_configs ec ON ec.id = e.config_id
     WHERE c.workspace_id = $1 AND c.id = ANY($2::uuid[])
     ORDER BY c.id ASC`,
    [workspaceId, chunkIds]
  );
}

/**
 * Cursor-paginated batch reader over canonical chunks + embeddings across one
 * or all workspaces, used by `scripts/backfill-qdrant.ts` to rebuild Qdrant
 * idempotently from Postgres.
 */
export async function dbReadChunksForQdrantBatch(options: {
  workspaceId?: string;
  afterChunkId?: string;
  limit?: number;
} = {}): Promise<QdrantSyncChunkRow[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 256, 1000));
  return queryService<QdrantSyncChunkRow>(
    `WITH page_chunks AS (
       SELECT c.id
       FROM octo.chunks c
       WHERE ($1::uuid IS NULL OR c.workspace_id = $1::uuid)
         AND ($2::uuid IS NULL OR c.id > $2::uuid)
         AND EXISTS (
           SELECT 1 FROM octo.embeddings e
           WHERE e.chunk_id = c.id AND e.workspace_id = c.workspace_id
         )
       ORDER BY c.id ASC
       LIMIT $3
     )
     SELECT c.id AS "chunkId",
            c.chunk_key AS "chunkKey",
            ec.chunker AS "chunker",
            c.workspace_id AS "workspaceId",
            d.id AS "documentId",
            v.id AS "documentVersionId",
            d.title,
            d.collection,
            d.metadata,
            v.version_number AS "versionNumber",
            (v.version_number = (
               SELECT max(v2.version_number)
               FROM octo.document_versions v2
               WHERE v2.document_id = d.id
             )) AS "isLatest",
            c.modality,
            e.embedding_space AS "embeddingSpace",
            e.embedding::text AS "embeddingText"
     FROM page_chunks pc
     JOIN octo.chunks c ON c.id = pc.id
     JOIN octo.document_versions v ON v.id = c.document_version_id
     JOIN octo.documents d ON d.id = v.document_id
     JOIN octo.embeddings e ON e.chunk_id = c.id AND e.workspace_id = c.workspace_id
     JOIN octo.embedding_configs ec ON ec.id = e.config_id
     ORDER BY c.id ASC`,
    [options.workspaceId ?? null, options.afterChunkId ?? null, limit]
  );
}

/**
 * Hydrates canonical chunk rows for a list of chunk IDs returned by Qdrant,
 * strictly under live RLS (`query`) and re-applying all filters so a deleted
 * document, stale rename, or revoked workspace member can NEVER leak.
 */
export async function dbHydrateChunksForSearch(
  workspaceId: string,
  chunkIds: string[],
  filter: RagDbFilter = {}
): Promise<Map<string, Omit<RagSearchMatch, 'similarity' | 'lexicalScore' | 'score'>>> {
  if (chunkIds.length === 0) return new Map();
  const rows = await query<Omit<RagSearchMatch, 'similarity' | 'lexicalScore' | 'score'>>(
    `SELECT c.id AS "chunkId",
            c.document_version_id AS "documentVersionId",
            d.id AS "documentId",
            d.title,
            d.collection,
            d.metadata,
            v.version_number AS "versionNumber",
            c.page,
            c.modality,
            c.media_file_id AS "mediaFileId",
            c.locator,
            c.content,
            c.chunk_index AS "chunkIndex",
            ec.model,
            ec.model_version AS "modelVersion",
            ec.chunker
     FROM octo.chunks c
     JOIN octo.document_versions v ON v.id = c.document_version_id
     JOIN octo.documents d ON d.id = v.document_id
     JOIN octo.embedding_configs ec ON ec.id = c.config_id
     WHERE c.workspace_id = $1
       AND c.id = ANY($2::uuid[])
       AND ($3::uuid[] IS NULL OR d.id = ANY($3::uuid[]))
       AND ($4::text IS NULL OR left(d.title, length($4)) = $4)
       AND (NOT $5::boolean OR v.version_number = (
              SELECT max(v2.version_number)
              FROM octo.document_versions v2
              WHERE v2.document_id = v.document_id
            ))
       AND ($6::text IS NULL OR d.collection = $6)
       AND ($7::text[] IS NULL OR d.collection = ANY($7::text[]))
       AND ($8::jsonb IS NULL OR octo.metadata_matches(d.metadata, $8::jsonb))
       AND ($9::text IS NULL OR c.modality = $9)`,
    [
      workspaceId,
      chunkIds,
      filter.documentIds && filter.documentIds.length > 0 ? filter.documentIds : null,
      filter.titlePrefix ? filter.titlePrefix : null,
      filter.latestVersionOnly === true,
      filter.collection ?? null,
      filter.collections && filter.collections.length > 0 ? filter.collections : null,
      filter.metadata && Object.keys(filter.metadata).length > 0 ? JSON.stringify(filter.metadata) : null,
      filter.modality ?? null,
    ]
  );
  const byId = new Map<string, Omit<RagSearchMatch, 'similarity' | 'lexicalScore' | 'score'>>();
  for (const row of rows) byId.set(row.chunkId, row);
  return byId;
}

/**
 * Workspace-scoped lexical-only search in Postgres (ParadeDB BM25 when present,
 * falling back cleanly to filtered Postgres FTS `content_tsv`). Paired with
 * Qdrant's vector search arm via RRF so keyword + exact-ID matching stays sharp
 * even on stock PostgreSQL.
 */
export async function dbMatchChunksLexicalOnly(
  workspaceId: string,
  queryText: string,
  matchCount = 40,
  filter: RagDbFilter = {}
): Promise<Array<Omit<RagSearchMatch, 'similarity' | 'score'> & { lexicalScore: number }>> {
  if (!queryText.trim()) return [];
  const cap = Math.max(1, Math.min(matchCount, 200));
  // Use octo.search_chunks_bm25 (SECURITY DEFINER with up-front workspace membership
  // + key-scope fence) to hit the ParadeDB BM25 index directly in ~10ms, then join
  // back through RLS-enforced tables by primary key. Avoids running an extra RLS
  // security-barrier sequential scan over octo.chunks.content_tsv on large workspaces.
  const bm25Oversample = Math.min(cap * 4, 400);
  return query<Omit<RagSearchMatch, 'similarity' | 'score'> & { lexicalScore: number }>(
    `WITH bm25_hits AS (
       SELECT b.chunk_id, b.lexical_score
       FROM octo.search_chunks_bm25($1, $2, $11, NULL) b
     )
     SELECT c.id AS "chunkId",
            c.document_version_id AS "documentVersionId",
            d.id AS "documentId",
            d.title,
            d.collection,
            d.metadata,
            v.version_number AS "versionNumber",
            c.page,
            c.modality,
            c.media_file_id AS "mediaFileId",
            c.locator,
            c.content,
            c.chunk_index AS "chunkIndex",
            b.lexical_score AS "lexicalScore",
            ec.model,
            ec.model_version AS "modelVersion",
            ec.chunker
     FROM bm25_hits b
     JOIN octo.chunks c ON c.id = b.chunk_id
     JOIN octo.document_versions v ON v.id = c.document_version_id
     JOIN octo.documents d ON d.id = v.document_id
     JOIN octo.embedding_configs ec ON ec.id = c.config_id
     WHERE c.workspace_id = $1
       AND ($4::uuid[] IS NULL OR d.id = ANY($4::uuid[]))
       AND ($5::text IS NULL OR left(d.title, length($5)) = $5)
       AND (NOT $6::boolean OR v.version_number = (
              SELECT max(v2.version_number)
              FROM octo.document_versions v2
              WHERE v2.document_id = v.document_id
            ))
       AND ($7::text IS NULL OR d.collection = $7)
       AND ($8::text[] IS NULL OR d.collection = ANY($8::text[]))
       AND ($9::jsonb IS NULL OR octo.metadata_matches(d.metadata, $9::jsonb))
       AND ($10::text IS NULL OR c.modality = $10)
     ORDER BY b.lexical_score DESC, c.id
     LIMIT $3`,
    [
      workspaceId,
      queryText,
      cap,
      filter.documentIds && filter.documentIds.length > 0 ? filter.documentIds : null,
      filter.titlePrefix ? filter.titlePrefix : null,
      filter.latestVersionOnly === true,
      filter.collection ?? null,
      filter.collections && filter.collections.length > 0 ? filter.collections : null,
      filter.metadata && Object.keys(filter.metadata).length > 0 ? JSON.stringify(filter.metadata) : null,
      filter.modality ?? null,
      bm25Oversample,
    ]
  );
}

/**
 * Workspace-scoped hybrid retrieval: lexical (ParadeDB BM25 or FTS) and vector arms
 * fused with RRF. Optional collection, structured metadata, modality, and score
 * thresholds apply inside the search before truncation.
 */
export async function dbMatchChunksHybrid(
  workspaceId: string,
  queryText: string,
  queryVector: number[],
  matchCount = 10,
  filter: RagDbFilter = {}
): Promise<RagSearchMatch[]> {
  const literal = `[${queryVector.join(',')}]`;
  return query(
    `SELECT chunk_id AS "chunkId", document_version_id AS "documentVersionId",
            document_id AS "documentId", title, collection, metadata,
            version_number AS "versionNumber", page, modality,
            media_file_id AS "mediaFileId", locator,
            content, chunk_index AS "chunkIndex", similarity, lexical_score AS "lexicalScore",
            score, model, model_version AS "modelVersion", chunker
     FROM octo.match_chunks_hybrid(
       $1, $2::halfvec, $3, $4, $5::uuid[], $6, $7,
       $8, $9::text[], $10::jsonb, $11, $12, $13, $14
     )`,
    [
      workspaceId,
      literal,
      queryText,
      matchCount,
      filter.documentIds && filter.documentIds.length > 0 ? filter.documentIds : null,
      filter.titlePrefix ? filter.titlePrefix : null,
      filter.latestVersionOnly === true,
      filter.collection ?? null,
      filter.collections && filter.collections.length > 0 ? filter.collections : null,
      filter.metadata && Object.keys(filter.metadata).length > 0 ? JSON.stringify(filter.metadata) : null,
      filter.modality ?? null,
      filter.minSimilarity ?? null,
      filter.minScore ?? null,
      filter.embeddingSpace ?? 'text',
    ]
  );
}

/**
 * The graph step of search (issue #42): the best passage of each document linked
 * to the seed documents, most-linked first. Same filter and access check as
 * dbMatchChunksHybrid.
 */
export async function dbMatchLinkedChunks(
  workspaceId: string,
  queryVector: number[],
  seedDocumentIds: string[],
  options: {
    relations?: string[];
    hops?: number;
    matchCount?: number;
    filter?: RagDbFilter;
  } = {}
): Promise<
  Array<{
    chunkId: string;
    documentVersionId: string;
    documentId: string;
    title: string;
    collection: string;
    metadata: Record<string, unknown>;
    versionNumber: number;
    page: number | null;
    modality: string;
    mediaFileId: string | null;
    locator: Record<string, unknown>;
    content: string;
    chunkIndex: number;
    similarity: number | null;
    links: number;
    linkedFrom: string[];
    model: string;
    modelVersion: string;
    chunker: string;
  }>
> {
  if (seedDocumentIds.length === 0) return [];
  const filter = options.filter ?? {};
  return query(
    `SELECT chunk_id AS "chunkId", document_version_id AS "documentVersionId",
            document_id AS "documentId", title, collection, metadata,
            version_number AS "versionNumber", page, modality,
            media_file_id AS "mediaFileId", locator,
            content, chunk_index AS "chunkIndex", similarity, links, linked_from AS "linkedFrom",
            model, model_version AS "modelVersion", chunker
     FROM octo.match_linked_chunks(
       $1, $2::halfvec, $3::uuid[], $4::text[], $5, $6, $7::uuid[], $8, $9,
       $10, $11::text[], $12::jsonb, $13, $14, $15
     )`,
    [
      workspaceId,
      `[${queryVector.join(',')}]`,
      seedDocumentIds,
      options.relations && options.relations.length > 0 ? options.relations : null,
      options.hops ?? 1,
      options.matchCount ?? 10,
      filter.documentIds && filter.documentIds.length > 0 ? filter.documentIds : null,
      filter.titlePrefix ? filter.titlePrefix : null,
      filter.latestVersionOnly === true,
      filter.collection ?? null,
      filter.collections && filter.collections.length > 0 ? filter.collections : null,
      filter.metadata && Object.keys(filter.metadata).length > 0 ? JSON.stringify(filter.metadata) : null,
      filter.modality ?? null,
      filter.minSimilarity ?? null,
      filter.embeddingSpace ?? 'text',
    ]
  );
}

export interface DocumentLink {
  fromDocumentId: string;
  toDocumentId: string;
  relation: string;
}

/**
 * Adds links between documents of one workspace. A link that already exists is
 * left as it is. Throws the Postgres error when a document is not in the workspace
 * (23503) or the caller may not write (RLS).
 */
export async function dbAddDocumentLinks(
  workspaceId: string,
  links: DocumentLink[],
  createdBy: string
): Promise<{ added: number }> {
  const rows = await query<{ n: string }>(
    `WITH ins AS (
       INSERT INTO octo.document_links (workspace_id, from_document_id, to_document_id, relation, created_by)
       SELECT $1, f, t, r, $5
       FROM unnest($2::uuid[], $3::uuid[], $4::text[]) AS l(f, t, r)
       ON CONFLICT DO NOTHING
       RETURNING 1
     )
     SELECT count(*)::text AS n FROM ins`,
    [
      workspaceId,
      links.map((l) => l.fromDocumentId),
      links.map((l) => l.toDocumentId),
      links.map((l) => l.relation),
      createdBy,
    ]
  );
  return { added: Number(rows[0]?.n ?? 0) };
}

/** Links into or out of one document, or every link in the workspace. */
export async function dbListDocumentLinks(
  workspaceId: string,
  documentId?: string
): Promise<Array<DocumentLink & { createdAt: string }>> {
  return query(
    `SELECT from_document_id AS "fromDocumentId", to_document_id AS "toDocumentId",
            relation, created_at AS "createdAt"
     FROM octo.document_links
     WHERE workspace_id = $1
       AND ($2::uuid IS NULL OR from_document_id = $2 OR to_document_id = $2)
     ORDER BY created_at, from_document_id, to_document_id, relation
     LIMIT 5000`,
    [workspaceId, documentId ?? null]
  );
}

/** Removes one link; false when it did not exist. */
export async function dbRemoveDocumentLink(workspaceId: string, link: DocumentLink): Promise<boolean> {
  const rows = await query(
    `DELETE FROM octo.document_links
     WHERE workspace_id = $1 AND from_document_id = $2 AND to_document_id = $3 AND relation = $4
     RETURNING 1`,
    [workspaceId, link.fromDocumentId, link.toDocumentId, link.relation]
  );
  return rows.length > 0;
}

/** The workspace's document catalog, newest first, with version and chunk counts. */
export async function dbListDocuments(
  workspaceId: string,
  filter: {
    collection?: string;
    titlePrefix?: string;
    limit?: number;
    cursor?: { createdAt: string; documentId: string };
  } = {}
): Promise<
  Array<{
    documentId: string;
    title: string;
    collection: string;
    metadata: Record<string, unknown>;
    externalId: string | null;
    createdAt: string;
    versionCount: number;
    chunkCount: number;
  }>
> {
  const limitSql = filter.limit !== undefined ? `LIMIT ${Math.max(1, Math.min(1001, Math.trunc(filter.limit)))}` : '';
  return query(
    `SELECT d.id AS "documentId", d.title, d.collection, d.metadata,
            d.external_id AS "externalId", d.created_at AS "createdAt",
            COUNT(DISTINCT v.id)::int AS "versionCount",
            COUNT(c.id)::int AS "chunkCount"
     FROM octo.documents d
     LEFT JOIN octo.document_versions v ON v.document_id = d.id
     LEFT JOIN octo.chunks c ON c.document_version_id = v.id
     WHERE d.workspace_id = $1
       AND ($2::text IS NULL OR d.collection = $2)
       AND ($3::text IS NULL OR left(d.title, length($3)) = $3)
       AND ($4::timestamptz IS NULL OR (d.created_at, d.id) < ($4::timestamptz, $5::uuid))
     GROUP BY d.id, d.title, d.collection, d.metadata, d.external_id, d.created_at
     ORDER BY d.created_at DESC, d.id DESC
     ${limitSql}`,
    [
      workspaceId,
      filter.collection ?? null,
      filter.titlePrefix ?? null,
      filter.cursor?.createdAt ?? null,
      filter.cursor?.documentId ?? null,
    ]
  );
}

/** One document with its immutable versions. Null when the workspace has no such document. */
export async function dbGetDocument(
  workspaceId: string,
  documentId: string
): Promise<{
  documentId: string;
  title: string;
  collection: string;
  metadata: Record<string, unknown>;
  externalId: string | null;
  createdAt: string;
  versions: Array<{
    versionId: string;
    versionNumber: number;
    contentHash: string;
    mimeType: string;
    byteSize: number | null;
    extractionStatus: string;
    createdAt: string;
    chunkCount: number;
  }>;
} | null> {
  const doc = await query<{
    documentId: string;
    title: string;
    collection: string;
    metadata: Record<string, unknown>;
    externalId: string | null;
    createdAt: string;
  }>(
    `SELECT id AS "documentId", title, collection, metadata,
            external_id AS "externalId", created_at AS "createdAt"
     FROM octo.documents WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, documentId]
  );
  if (!doc[0]) return null;

  const versions = await query<{
    versionId: string;
    versionNumber: number;
    contentHash: string;
    mimeType: string;
    byteSize: number | null;
    extractionStatus: string;
    createdAt: string;
    chunkCount: number;
  }>(
    `SELECT v.id AS "versionId", v.version_number AS "versionNumber", v.content_hash AS "contentHash",
            v.mime_type AS "mimeType", v.byte_size AS "byteSize", v.extraction_status AS "extractionStatus",
            v.created_at AS "createdAt", COUNT(c.id)::int AS "chunkCount"
     FROM octo.document_versions v
     LEFT JOIN octo.chunks c ON c.document_version_id = v.id
     WHERE v.workspace_id = $1 AND v.document_id = $2
     GROUP BY v.id
     ORDER BY v.version_number`,
    [workspaceId, documentId]
  );

  return { ...doc[0], versions };
}

/** Renames a document's title. Null when the document is not in the workspace. */
export async function dbRenameDocument(
  workspaceId: string,
  documentId: string,
  title: string
): Promise<{ documentId: string; title: string } | null> {
  const rows = await query<{ documentId: string; title: string }>(
    `UPDATE octo.documents SET title = $3
     WHERE workspace_id = $1 AND id = $2
     RETURNING id AS "documentId", title`,
    [workspaceId, documentId, title]
  );
  return rows[0] ?? null;
}

/** Deletes a document; the cascade removes its versions, chunks, and embeddings. */
export async function dbDeleteDocument(
  workspaceId: string,
  documentId: string
): Promise<{ documentId: string } | null> {
  const rows = await query<{ documentId: string }>(
    `DELETE FROM octo.documents WHERE workspace_id = $1 AND id = $2 RETURNING id AS "documentId"`,
    [workspaceId, documentId]
  );
  return rows[0] ?? null;
}

/** Bulk-deletes documents matching a collection and/or titlePrefix inside one workspace. */
export async function dbDeleteDocumentsFiltered(
  workspaceId: string,
  filter: { collection?: string; titlePrefix?: string }
): Promise<{ deletedCount: number; documentIds: string[] }> {
  const rows = await query<{ id: string }>(
    `DELETE FROM octo.documents
     WHERE workspace_id = $1
       AND ($2::text IS NULL OR collection = $2)
       AND ($3::text IS NULL OR left(title, length($3)) = $3)
     RETURNING id`,
    [workspaceId, filter.collection ?? null, filter.titlePrefix ?? null]
  );
  return { deletedCount: rows.length, documentIds: rows.map((r) => r.id) };
}

// 7. Epistemic ledger (Slice 9): append-only bitemporal claims, beliefs, evidence.
//
// Every helper here runs on the fenced app pool (`query`/`withTransaction`), so the
// RLS operator-insert policy and the tenant fence are the authorization gate. This
// module adds no policy of its own: it writes the row the schema permits, and a
// caller below operator (or outside the workspace) is refused by Postgres.

export type BeliefStance = 'believes' | 'disbelieves' | 'uncertain';
export type ClaimEvidenceStance = 'supports' | 'contradicts' | 'qualifies';
export type ClaimRelation =
  | 'SUPPORTS'
  | 'CONTRADICTS'
  | 'SUPERSEDES'
  | 'QUALIFIES'
  | 'DERIVED_FROM'
  | 'DUPLICATES'
  | 'REFINES';

/** Idempotent: a repeat of (workspace, name, entity_type) returns the existing row. */
export async function dbEnsureEpistemicEntity(
  workspaceId: string,
  name: string,
  entityType: string
): Promise<{ id: string; name: string; entityType: string }> {
  const inserted = await query<{ id: string; name: string; entityType: string }>(
    `INSERT INTO octo.epistemic_entities (workspace_id, name, entity_type)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, name, entity_type) DO NOTHING
     RETURNING id, name, entity_type AS "entityType"`,
    [workspaceId, name, entityType]
  );
  if (inserted[0]) return inserted[0];

  const existing = await query<{ id: string; name: string; entityType: string }>(
    `SELECT id, name, entity_type AS "entityType"
     FROM octo.epistemic_entities
     WHERE workspace_id = $1 AND name = $2 AND entity_type = $3`,
    [workspaceId, name, entityType]
  );
  return existing[0]!;
}

/** Idempotent: a repeat of (workspace, name) returns the existing perspective. */
export async function dbEnsurePerspective(
  workspaceId: string,
  name: string,
  description: string | null
): Promise<{ id: string; name: string; description: string | null }> {
  const inserted = await query<{ id: string; name: string; description: string | null }>(
    `INSERT INTO octo.perspectives (workspace_id, name, description)
     VALUES ($1, $2, $3)
     ON CONFLICT (workspace_id, name) DO NOTHING
     RETURNING id, name, description`,
    [workspaceId, name, description]
  );
  if (inserted[0]) return inserted[0];

  const existing = await query<{ id: string; name: string; description: string | null }>(
    `SELECT id, name, description FROM octo.perspectives WHERE workspace_id = $1 AND name = $2`,
    [workspaceId, name]
  );
  return existing[0]!;
}

/** An immutable evidence reference. Never stores bytes; only points at a source. */
export async function dbInsertEvidence(params: {
  workspaceId: string;
  sourceFileId: string | null;
  locator: string | null;
  quote: string | null;
  contentHash: string | null;
  createdBy: string | null;
}): Promise<{ id: string; createdAt: string }> {
  const rows = await query<{ id: string; createdAt: string }>(
    `INSERT INTO octo.evidence (workspace_id, source_file_id, locator, quote, content_hash, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, created_at AS "createdAt"`,
    [params.workspaceId, params.sourceFileId, params.locator, params.quote, params.contentHash, params.createdBy]
  );
  return rows[0]!;
}

/**
 * Records a claim. When `supersedesClaimId` is given, the superseding relation and
 * the closing of the older claim's recorded-time interval happen in the same
 * transaction, so history is appended to, never rewritten: the old row survives
 * with `superseded_at` set and stops counting as current after that instant.
 */
export async function dbInsertClaim(params: {
  workspaceId: string;
  subjectEntityId: string | null;
  statement: string;
  validFrom: string | null;
  validTo: string | null;
  recordedAt: string | null;
  provenance: Record<string, unknown>;
  supersedesClaimId: string | null;
  createdBy: string | null;
}): Promise<{ id: string; recordedAt: string; supersededClaimId: string | null }> {
  return withTransaction(async (tx) => {
    const inserted = (await tx.query(
      `INSERT INTO octo.claims

         (workspace_id, subject_entity_id, statement, valid_from, valid_to, recorded_at, provenance, created_by)
       VALUES (
         $1, $2, $3,
         COALESCE($4::timestamptz, now()),
         $5::timestamptz,
         COALESCE($6::timestamptz, now()),
         $7::jsonb, $8
       )
       RETURNING id, recorded_at AS "recordedAt"`,
      [
        params.workspaceId,
        params.subjectEntityId,
        params.statement,
        params.validFrom,
        params.validTo,
        params.recordedAt,
        JSON.stringify(params.provenance),
        params.createdBy,
      ]
    )).rows as Array<{ id: string; recordedAt: string }>;
    const claim = inserted[0]!;

    if (params.supersedesClaimId) {
      await tx.query(
        `INSERT INTO octo.claim_relations
           (workspace_id, from_claim_id, to_claim_id, relation, recorded_at, created_by)
         VALUES ($1, $2, $3, 'SUPERSEDES', $4::timestamptz, $5)`,
        [params.workspaceId, claim.id, params.supersedesClaimId, claim.recordedAt, params.createdBy]
      );
      await tx.query(
        `UPDATE octo.claims
         SET superseded_at = $3::timestamptz
         WHERE workspace_id = $1 AND id = $2 AND superseded_at IS NULL`,
        [params.workspaceId, params.supersedesClaimId, claim.recordedAt]
      );
    }

    return { id: claim.id, recordedAt: claim.recordedAt, supersededClaimId: params.supersedesClaimId };
  });
}

/** One perspective's stance on one claim, bitemporal and append-only. */
export async function dbInsertBelief(params: {
  workspaceId: string;
  perspectiveId: string;
  claimId: string;
  stance: BeliefStance;
  confidence: number | null;
  validFrom: string | null;
  validTo: string | null;
  recordedAt: string | null;
}): Promise<{ id: string; recordedAt: string }> {
  const rows = await query<{ id: string; recordedAt: string }>(
    `INSERT INTO octo.beliefs
       (workspace_id, perspective_id, claim_id, stance, confidence, valid_from, valid_to, recorded_at)
     VALUES (
       $1, $2, $3, $4, $5,
       COALESCE($6::timestamptz, now()),
       $7::timestamptz,
       COALESCE($8::timestamptz, now())
     )
     RETURNING id, recorded_at AS "recordedAt"`,
    [
      params.workspaceId,
      params.perspectiveId,
      params.claimId,
      params.stance,
      params.confidence,
      params.validFrom,
      params.validTo,
      params.recordedAt,
    ]
  );
  return rows[0]!;
}

export async function dbInsertClaimRelation(params: {
  workspaceId: string;
  fromClaimId: string;
  toClaimId: string;
  relation: ClaimRelation;
  recordedAt: string | null;
  createdBy: string | null;
}): Promise<{ id: string }> {
  const rows = await query<{ id: string }>(
    `INSERT INTO octo.claim_relations
       (workspace_id, from_claim_id, to_claim_id, relation, recorded_at, created_by)
     VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), $6)
     RETURNING id`,
    [params.workspaceId, params.fromClaimId, params.toClaimId, params.relation, params.recordedAt, params.createdBy]
  );
  return rows[0]!;
}

export async function dbInsertClaimEvidence(params: {
  workspaceId: string;
  claimId: string;
  evidenceId: string;
  stance: ClaimEvidenceStance;
}): Promise<{ id: string }> {
  const rows = await query<{ id: string }>(
    `INSERT INTO octo.claim_evidence (workspace_id, claim_id, evidence_id, stance)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (claim_id, evidence_id, stance) DO NOTHING
     RETURNING id`,
    [params.workspaceId, params.claimId, params.evidenceId, params.stance]
  );
  if (rows[0]) return rows[0];
  const existing = await query<{ id: string }>(
    `SELECT id FROM octo.claim_evidence
     WHERE workspace_id = $1 AND claim_id = $2 AND evidence_id = $3 AND stance = $4`,
    [params.workspaceId, params.claimId, params.evidenceId, params.stance]
  );
  return existing[0]!;
}

/**
 * Query mode 2: with current knowledge, which claims do we now consider valid at a
 * world instant? The canonical function applies both time axes; the join adds the
 * provenance the caller needs to cite the run/source that produced each claim.
 */
export async function dbClaimsAsOf(
  workspaceId: string,
  asOfRecorded: string,
  asOfValid: string | null
): Promise<
  Array<{
    claimId: string;
    statement: string;
    validFrom: string;
    validTo: string | null;
    recordedAt: string;
    provenance: Record<string, unknown>;
  }>
> {
  return query(
    `SELECT f.claim_id AS "claimId", f.statement, f.valid_from AS "validFrom", f.valid_to AS "validTo",
            c.recorded_at AS "recordedAt", c.provenance
     FROM octo.claims_as_of($1::uuid, $2::timestamptz, $3::timestamptz) f
     LEFT JOIN octo.claims c ON c.id = f.claim_id
     ORDER BY c.recorded_at DESC`,
    [workspaceId, asOfRecorded, asOfValid]
  );
}

/**
 * Query mode 1: what did perspective P believe about a claim as of a recorded
 * instant (and a world instant)? Returns the belief plus the evidence linked to the
 * claim, so the answer cites its sources.
 */
export async function dbBeliefAsOf(
  workspaceId: string,
  perspectiveId: string,
  claimId: string,
  asOfRecorded: string,
  asOfValid: string
): Promise<{
  belief: { stance: string; confidence: number | null; beliefId: string } | null;
  evidence: Array<{
    evidenceId: string;
    stance: string;
    locator: string | null;
    quote: string | null;
    contentHash: string | null;
    sourceFileId: string | null;
  }>;
}> {
  const beliefRows = await query<{ stance: string; confidence: number | null; beliefId: string }>(
    `SELECT stance, confidence, belief_id AS "beliefId"
     FROM octo.belief_as_of($1::uuid, $2::uuid, $3::uuid, $4::timestamptz, $5::timestamptz)`,
    [workspaceId, perspectiveId, claimId, asOfRecorded, asOfValid]
  );

  const evidence = await query<{
    evidenceId: string;
    stance: string;
    locator: string | null;
    quote: string | null;
    contentHash: string | null;
    sourceFileId: string | null;
  }>(
    `SELECT e.id AS "evidenceId", ce.stance, e.locator, e.quote,
            e.content_hash AS "contentHash", e.source_file_id AS "sourceFileId"
     FROM octo.claim_evidence ce
     JOIN octo.evidence e ON e.id = ce.evidence_id
     WHERE ce.workspace_id = $1 AND ce.claim_id = $2
     ORDER BY ce.created_at`,
    [workspaceId, claimId]
  );

  return { belief: beliefRows[0] ?? null, evidence };
}

// 8. Graph projection (Slice 10): the canonical reads the projector consumes and
// the projection bookkeeping. The graph is a rebuildable read model; PostgreSQL
// stays canonical, so everything here reads octo.* rows and writes only the
// projection's own watermark/health row.
//
// Each helper has two forms. The route-facing one reads through the fenced app pool,
// where RLS is a second layer behind the route's own membership/role check. The
// `...Service` form reads through the trusted pool, because a job claimed by the
// scheduler drains with no caller identity and the fenced pool would fail closed --
// silently projecting an empty graph from a ledger RLS hid. The job's workspace is
// the authority there, exactly as it is for the archive and thumbnail jobs.

/** A pool query bound to the caller: the fenced app pool, or the trusted service pool. */
type SqlExecutor = <T = unknown>(text: string, params?: unknown[]) => Promise<T[]>;

/** The epistemic ledger for one workspace, in the shape the projector consumes. */
async function readEpistemicGraph(
  exec: SqlExecutor,
  workspaceId: string
): Promise<{
  entities: Array<{ id: string; name: string; entityType: string }>;
  claims: Array<{
    id: string;
    statement: string;
    subjectEntityId: string | null;
    validFrom: string;
    validTo: string | null;
    recordedAt: string;
    supersededAt: string | null;
    provenance: Record<string, unknown>;
  }>;
  evidence: Array<{
    id: string;
    locator: string | null;
    quote: string | null;
    contentHash: string | null;
    sourceFileId: string | null;
  }>;
  perspectives: Array<{ id: string; name: string }>;
  beliefs: Array<{
    id: string;
    perspectiveId: string;
    claimId: string;
    stance: string;
    confidence: number | null;
    validFrom: string;
    validTo: string | null;
    recordedAt: string;
    supersededAt: string | null;
  }>;
  claimRelations: Array<{
    id: string;
    fromClaimId: string;
    toClaimId: string;
    relation: string;
    recordedAt: string;
    supersededAt: string | null;
  }>;
  claimEvidence: Array<{ id: string; claimId: string; evidenceId: string; stance: string }>;
}> {
  const [entities, claims, evidence, perspectives, beliefs, claimRelations, claimEvidence] =
    await Promise.all([
      exec<{ id: string; name: string; entityType: string }>(
        `SELECT id, name, entity_type AS "entityType" FROM octo.epistemic_entities WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{
        id: string;
        statement: string;
        subjectEntityId: string | null;
        validFrom: string;
        validTo: string | null;
        recordedAt: string;
        supersededAt: string | null;
        provenance: Record<string, unknown>;
      }>(
        `SELECT id, statement, subject_entity_id AS "subjectEntityId",
                valid_from AS "validFrom", valid_to AS "validTo", recorded_at AS "recordedAt",
                superseded_at AS "supersededAt", provenance
         FROM octo.claims WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{
        id: string;
        locator: string | null;
        quote: string | null;
        contentHash: string | null;
        sourceFileId: string | null;
      }>(
        `SELECT id, locator, quote, content_hash AS "contentHash", source_file_id AS "sourceFileId"
         FROM octo.evidence WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{ id: string; name: string }>(
        `SELECT id, name FROM octo.perspectives WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{
        id: string;
        perspectiveId: string;
        claimId: string;
        stance: string;
        confidence: number | null;
        validFrom: string;
        validTo: string | null;
        recordedAt: string;
        supersededAt: string | null;
      }>(
        `SELECT id, perspective_id AS "perspectiveId", claim_id AS "claimId", stance,
                confidence::float8 AS confidence, valid_from AS "validFrom", valid_to AS "validTo",
                recorded_at AS "recordedAt", superseded_at AS "supersededAt"
         FROM octo.beliefs WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{
        id: string;
        fromClaimId: string;
        toClaimId: string;
        relation: string;
        recordedAt: string;
        supersededAt: string | null;
      }>(
        `SELECT id, from_claim_id AS "fromClaimId", to_claim_id AS "toClaimId", relation,
                recorded_at AS "recordedAt", superseded_at AS "supersededAt"
         FROM octo.claim_relations WHERE workspace_id = $1`,
        [workspaceId]
      ),
      exec<{ id: string; claimId: string; evidenceId: string; stance: string }>(
        `SELECT id, claim_id AS "claimId", evidence_id AS "evidenceId", stance
         FROM octo.claim_evidence WHERE workspace_id = $1`,
        [workspaceId]
      ),
    ]);

  return { entities, claims, evidence, perspectives, beliefs, claimRelations, claimEvidence };
}

export function dbReadEpistemicGraph(workspaceId: string) {
  return readEpistemicGraph(query, workspaceId);
}

/** Trusted-pool ledger read for the job worker, which runs with no caller identity. */
export function dbReadEpistemicGraphService(workspaceId: string) {
  return readEpistemicGraph(queryService, workspaceId);
}

/**
 * The newest canonical timestamp in a workspace's epistemic ledger, or null when
 * it is empty. The projector records this as the projection's source watermark, and
 * a query compares it to the live value to detect staleness.
 */
async function epistemicWatermark(exec: SqlExecutor, workspaceId: string): Promise<string | null> {
  const rows = await exec<{ watermark: string | null }>(
    `SELECT MAX(ts) AS watermark FROM (
       SELECT MAX(created_at) AS ts FROM octo.epistemic_entities WHERE workspace_id = $1
       UNION ALL SELECT MAX(recorded_at) FROM octo.claims WHERE workspace_id = $1
       UNION ALL SELECT MAX(created_at) FROM octo.evidence WHERE workspace_id = $1
       UNION ALL SELECT MAX(created_at) FROM octo.perspectives WHERE workspace_id = $1
       UNION ALL SELECT MAX(recorded_at) FROM octo.beliefs WHERE workspace_id = $1
       UNION ALL SELECT MAX(recorded_at) FROM octo.claim_relations WHERE workspace_id = $1
       UNION ALL SELECT MAX(created_at) FROM octo.claim_evidence WHERE workspace_id = $1
     ) t`,
    [workspaceId]
  );
  return rows[0]?.watermark ?? null;
}

export function dbEpistemicWatermark(workspaceId: string) {
  return epistemicWatermark(query, workspaceId);
}

/** Trusted-pool watermark read for the job worker, which runs with no caller identity. */
export function dbEpistemicWatermarkService(workspaceId: string) {
  return epistemicWatermark(queryService, workspaceId);
}

export async function dbGetGraphProjection(workspaceId: string): Promise<GraphProjectionRow | null> {
  const rows = await query<GraphProjectionRow>(
    `SELECT workspace_id AS "workspaceId", schema_version AS "schemaVersion",
            source_watermark AS "sourceWatermark", entity_count AS "entityCount",
            claim_count AS "claimCount", evidence_count AS "evidenceCount",
            relation_count AS "relationCount", status, last_error AS "lastError",
            updated_at AS "updatedAt"
     FROM octo.graph_projections WHERE workspace_id = $1`,
    [workspaceId]
  );
  return rows[0] ?? null;
}

/** Records the outcome of a projection run (a successful watermark or a failure). */
async function upsertGraphProjection(
  exec: SqlExecutor,
  params: GraphProjectionRecord
): Promise<void> {
  await exec(
    `INSERT INTO octo.graph_projections
       (workspace_id, schema_version, source_watermark, entity_count, claim_count,
        evidence_count, relation_count, status, last_error, updated_at)
     VALUES ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (workspace_id) DO UPDATE SET
       schema_version = EXCLUDED.schema_version,
       source_watermark = EXCLUDED.source_watermark,
       entity_count = EXCLUDED.entity_count,
       claim_count = EXCLUDED.claim_count,
       evidence_count = EXCLUDED.evidence_count,
       relation_count = EXCLUDED.relation_count,
       status = EXCLUDED.status,
       last_error = EXCLUDED.last_error,
       updated_at = now()`,
    [
      params.workspaceId,
      params.schemaVersion,
      params.sourceWatermark,
      params.entityCount,
      params.claimCount,
      params.evidenceCount,
      params.relationCount,
      params.status,
      params.lastError,
    ]
  );
}

export function dbUpsertGraphProjection(params: GraphProjectionRecord) {
  return upsertGraphProjection(query, params);
}

/** Trusted-pool projection write for the job worker, which runs with no caller identity. */
export function dbUpsertGraphProjectionService(params: GraphProjectionRecord) {
  return upsertGraphProjection(queryService, params);
}

/**
 * Lists provisioned ArcadeDB graph namespaces for one workspace on the RLS-fenced
 * request path. Returns only public-safe metadata (no engine credentials or raw DB names).
 */
export async function dbListGraphNamespaces(workspaceId: string): Promise<GraphNamespaceSummary[]> {
  return query<GraphNamespaceSummary>(
    `SELECT namespace, created_at AS "createdAt"
     FROM octo.workspace_graph_namespaces
     WHERE workspace_id = $1
     ORDER BY namespace ASC`,
    [workspaceId]
  );
}

/** Trusted-pool lookup of one namespace's encrypted ArcadeDB credentials. */
export async function dbGetGraphNamespaceService(
  workspaceId: string,
  namespace: string
): Promise<GraphNamespaceRecord | null> {
  const rows = await queryService<GraphNamespaceRecord>(
    `SELECT workspace_id AS "workspaceId", namespace, db_name AS "dbName",
            ro_user AS "roUser", ro_password_enc AS "roPasswordEnc",
            rw_user AS "rwUser", rw_password_enc AS "rwPasswordEnc",
            created_at AS "createdAt"
     FROM octo.workspace_graph_namespaces
     WHERE workspace_id = $1 AND namespace = $2`,
    [workspaceId, namespace]
  );
  return rows[0] ?? null;
}

/** Trusted-pool listing of all provisioned namespaces for one workspace (teardown). */
export async function dbListGraphNamespacesService(workspaceId: string): Promise<GraphNamespaceRecord[]> {
  return queryService<GraphNamespaceRecord>(
    `SELECT workspace_id AS "workspaceId", namespace, db_name AS "dbName",
            ro_user AS "roUser", ro_password_enc AS "roPasswordEnc",
            rw_user AS "rwUser", rw_password_enc AS "rwPasswordEnc",
            created_at AS "createdAt"
     FROM octo.workspace_graph_namespaces
     WHERE workspace_id = $1
     ORDER BY namespace ASC`,
    [workspaceId]
  );
}

export interface GraphSummaryGalaxyRecord {
  id: string;
  name: string;
  summary: string;
  highlights: string[];
}

export interface GraphSummaryRecord {
  workspaceId: string;
  namespace: string;
  fingerprint: string;
  overview: string;
  galaxies: GraphSummaryGalaxyRecord[];
  model: string;
  updatedAt: string;
}

/** Reads the cached self-updating Graph & Galaxy brief for one workspace namespace. */
export async function dbGetGraphSummary(
  workspaceId: string,
  namespace: string
): Promise<GraphSummaryRecord | null> {
  const rows = await query<GraphSummaryRecord>(
    `SELECT workspace_id AS "workspaceId",
            namespace,
            fingerprint,
            overview,
            galaxies,
            model,
            updated_at AS "updatedAt"
     FROM octo.graph_summaries
     WHERE workspace_id = $1 AND namespace = $2`,
    [workspaceId, namespace]
  );
  return rows[0] ?? null;
}

/** Saves or updates the cached Graph & Galaxy brief for one workspace namespace. */
export async function dbUpsertGraphSummary(
  workspaceId: string,
  namespace: string,
  input: {
    fingerprint: string;
    overview: string;
    galaxies: GraphSummaryGalaxyRecord[];
    model: string;
  }
): Promise<GraphSummaryRecord> {
  const rows = await queryService<GraphSummaryRecord>(
    `INSERT INTO octo.graph_summaries (workspace_id, namespace, fingerprint, overview, galaxies, model, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, now())
     ON CONFLICT (workspace_id, namespace)
     DO UPDATE SET
       fingerprint = EXCLUDED.fingerprint,
       overview = EXCLUDED.overview,
       galaxies = EXCLUDED.galaxies,
       model = EXCLUDED.model,
       updated_at = now()
     RETURNING workspace_id AS "workspaceId",
               namespace,
               fingerprint,
               overview,
               galaxies,
               model,
               updated_at AS "updatedAt"`,
    [
      workspaceId,
      namespace,
      input.fingerprint,
      input.overview,
      JSON.stringify(input.galaxies),
      input.model,
    ]
  );
  return rows[0]!;
}

export interface RelatedWorkspaceNote {
  documentId: string;
  title: string;
  collection: string;
  snippet: string;
}

/**
 * Fast, workspace-scoped lookup of saved notes/documents mentioning a graph
 * entity (person, company, project, or opportunity) so Planet Cards & Dossiers
 * can surface and cite the user's real workspace notes.
 */
export async function dbFindRelatedNotesForEntity(
  workspaceId: string,
  entityLabel: string,
  limit = 5
): Promise<RelatedWorkspaceNote[]> {
  const clean = entityLabel.trim();
  if (clean.length < 3) return [];
  const pattern = `%${clean.replace(/[%_\\]/g, '\\$&')}%`;
  const rows = await query<RelatedWorkspaceNote>(
    `SELECT DISTINCT ON (d.id)
            d.id AS "documentId",
            d.title,
            d.collection,
            left(c.content, 320) AS snippet
     FROM octo.documents d
     JOIN octo.chunks c
       ON c.document_version_id = d.current_version_id
      AND c.workspace_id = d.workspace_id
     WHERE d.workspace_id = $1
       AND (d.title ILIKE $2 OR c.content ILIKE $2)
     ORDER BY d.id, (CASE WHEN d.title ILIKE $2 THEN 0 ELSE 1 END), c.chunk_index ASC
     LIMIT $3`,
    [workspaceId, pattern, Math.max(1, Math.min(limit, 8))]
  );
  return rows;
}

/** Trusted-pool upsert of one provisioned namespace's encrypted ArcadeDB credentials. */
export async function dbUpsertGraphNamespaceService(
  row: Omit<GraphNamespaceRecord, 'createdAt'>
): Promise<GraphNamespaceRecord> {
  const rows = await queryService<GraphNamespaceRecord>(
    `INSERT INTO octo.workspace_graph_namespaces
       (workspace_id, namespace, db_name, ro_user, ro_password_enc, rw_user, rw_password_enc)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (workspace_id, namespace) DO UPDATE SET
       db_name = EXCLUDED.db_name,
       ro_user = EXCLUDED.ro_user,
       ro_password_enc = EXCLUDED.ro_password_enc,
       rw_user = EXCLUDED.rw_user,
       rw_password_enc = EXCLUDED.rw_password_enc
     RETURNING workspace_id AS "workspaceId", namespace, db_name AS "dbName",
               ro_user AS "roUser", ro_password_enc AS "roPasswordEnc",
               rw_user AS "rwUser", rw_password_enc AS "rwPasswordEnc",
               created_at AS "createdAt"`,
    [
      row.workspaceId,
      row.namespace,
      row.dbName,
      row.roUser,
      row.roPasswordEnc,
      row.rwUser,
      row.rwPasswordEnc,
    ]
  );
  return rows[0]!;
}

/** Trusted-pool deletion of one provisioned namespace row during teardown. */
export async function dbDeleteGraphNamespaceService(
  workspaceId: string,
  namespace: string
): Promise<void> {
  await queryService(
    `DELETE FROM octo.workspace_graph_namespaces WHERE workspace_id = $1 AND namespace = $2`,
    [workspaceId, namespace]
  );
}

// 6. Workspace data plane (Slice 13): atomic workspace create, delete, and the
// confirmation/retention helpers. Kept together so the multi-write invariant in
// dbCreateWorkspaceAtomic is easy to audit.

export async function dbGetWorkspaceById(workspaceId: string): Promise<{
  id: string;
  slug: string;
  name: string;
  description: string | null;
  retentionDays: number | null;
  audioSearchEnabled: boolean;
} | null> {
  const rows = await query<{
    id: string;
    slug: string;
    name: string;
    description: string | null;
    retentionDays: number | null;
    audioSearchEnabled: boolean;
  }>(
    `SELECT id, slug, name, description, retention_days AS "retentionDays",
            COALESCE(audio_search_enabled, true) AS "audioSearchEnabled"
     FROM octo.workspaces WHERE id = $1`,
    [workspaceId]
  );
  return rows[0] ?? null;
}

/** Toggles per-workspace audio search (`EmbeddingGemma 2` lane). */
export async function dbSetWorkspaceAudioSearchEnabled(
  workspaceId: string,
  enabled: boolean
): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE octo.workspaces SET audio_search_enabled = $2 WHERE id = $1 RETURNING id`,
    [workspaceId, enabled]
  );
  return rows.length > 0;
}

/**
 * Fast indexed check (`idx_chunks_workspace_modality`) for whether a workspace
 * has at least one indexed audio chunk. Used by `space: 'all'` so workspaces
 * with zero audio files never wake the on-demand audio embedding model.
 */
export async function dbWorkspaceHasAudioChunks(workspaceId: string): Promise<boolean> {
  const rows = await query<{ exists: number }>(
    `SELECT 1 AS exists FROM octo.chunks WHERE workspace_id = $1 AND modality = 'audio' LIMIT 1`,
    [workspaceId]
  );
  return rows.length > 0;
}

/** The workspace's Umami team and website (#400), or nulls when UX analytics is off. */
export async function dbGetWorkspaceUmami(
  workspaceId: string
): Promise<{ teamId: string | null; websiteId: string | null } | null> {
  const rows = await query<{ teamId: string | null; websiteId: string | null }>(
    `SELECT umami_team_id AS "teamId", umami_website_id AS "websiteId" FROM octo.workspaces WHERE id = $1`,
    [workspaceId]
  );
  return rows[0] ?? null;
}

/** Stores the Umami ids once; returns false when the workspace already has a website. */
export async function dbSetWorkspaceUmami(workspaceId: string, teamId: string, websiteId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE octo.workspaces SET umami_team_id = $2, umami_website_id = $3
     WHERE id = $1 AND umami_website_id IS NULL RETURNING id`,
    [workspaceId, teamId, websiteId]
  );
  return rows.length > 0;
}

/** The workspace's pinned brief (#107) and who changed it last. */
export interface WorkspaceBrief {
  brief: string | null;
  briefUpdatedAt: string | null;
  briefUpdatedBy: { principalId: string; email: string | null; keyName: string | null } | null;
}

const BRIEF_COLUMNS = `w.brief, w.brief_updated_at AS "briefUpdatedAt", w.brief_updated_by AS "principalId",
       w.brief_updated_by_key AS "keyName", p.email`;

type BriefRow = {
  brief: string | null;
  briefUpdatedAt: Date | string | null;
  principalId: string | null;
  keyName: string | null;
  email: string | null;
};

function toBrief(row: BriefRow): WorkspaceBrief {
  return {
    brief: row.brief,
    briefUpdatedAt: row.briefUpdatedAt ? new Date(row.briefUpdatedAt).toISOString() : null,
    briefUpdatedBy: row.principalId
      ? { principalId: row.principalId, email: row.email, keyName: row.keyName }
      : null,
  };
}

export async function dbGetWorkspaceBrief(workspaceId: string): Promise<WorkspaceBrief | null> {
  const rows = await query<BriefRow>(
    `SELECT ${BRIEF_COLUMNS}
     FROM octo.workspaces w LEFT JOIN octo.principals p ON p.id = w.brief_updated_by
     WHERE w.id = $1`,
    [workspaceId]
  );
  return rows[0] ? toBrief(rows[0]) : null;
}

/** Sets the brief, or clears it with null. Null when the update matched no row. */
export async function dbSetWorkspaceBrief(
  workspaceId: string,
  brief: string | null,
  principalId: string,
  keyName: string | null
): Promise<WorkspaceBrief | null> {
  const rows = await query<BriefRow>(
    `WITH w AS (
       UPDATE octo.workspaces
       SET brief = $2, brief_updated_at = now(), brief_updated_by = $3, brief_updated_by_key = $4
       WHERE id = $1
       RETURNING brief, brief_updated_at, brief_updated_by, brief_updated_by_key
     )
     SELECT ${BRIEF_COLUMNS} FROM w LEFT JOIN octo.principals p ON p.id = w.brief_updated_by`,
    [workspaceId, brief, principalId, keyName]
  );
  return rows[0] ? toBrief(rows[0]) : null;
}

/** Members with their emails, for adding them to the workspace's Umami team. */
export async function dbListWorkspaceMemberEmails(
  workspaceId: string
): Promise<{ principalId: string; email: string; role: string }[]> {
  return queryService(
    `SELECT m.principal_id AS "principalId", p.email, m.role
     FROM octo.workspace_memberships m JOIN octo.principals p ON p.id = m.principal_id
     WHERE m.workspace_id = $1 AND p.email <> ''
     ORDER BY m.created_at`,
    [workspaceId]
  );
}

/** Thrown by dbCreateWorkspaceAtomic when the Slice 16 rolling-day quota is spent. */
export const WORKSPACE_DAILY_LIMIT = 'WORKSPACE_DAILY_LIMIT';

/**
 * Creates a workspace, the creator's owner membership, and the workspace-scoped
 * API key in one transaction. A failure in any of the three rolls back all of
 * them, so a workspace can never exist without its key.
 *
 * When `enforceDailyLimit` is set, the Slice 16 quota is enforced *inside* the
 * same transaction, under a per-principal advisory lock. The count and the
 * insert must be atomic: checking the quota on one connection and inserting on
 * another lets two concurrent creates both observe an empty window and both
 * succeed. The lock serializes creates by one principal so the second sees the
 * first's row. The platform owner passes `enforceDailyLimit: false`.
 */
export async function dbCreateWorkspaceAtomic(params: {
  workspaceId: string;
  slug: string;
  name: string;
  description: string | null;
  retentionDays: number | null;
  createdBy: string;
  keyId: string;
  keyHash: string;
  keyPrefix: string;
  keyName: string;
  keyScopes: string[];
  enforceDailyLimit: boolean;
}): Promise<{ id: string; slug: string; name: string; description: string | null; retentionDays: number | null }> {
  return withTransaction(async (client) => {
    if (params.enforceDailyLimit) {
      // Serialize concurrent creates by this principal for the life of the
      // transaction. The lock releases on COMMIT/ROLLBACK.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [params.createdBy]);
      const existing = await client.query(
        `SELECT count(*)::text AS count FROM octo.workspaces
         WHERE created_by = $1 AND auto_provisioned = false
           AND created_at >= now() - interval '24 hours'`,
        [params.createdBy]
      );
      const createdLastDay = parseInt((existing.rows[0] as { count: string }).count, 10);
      if (createdLastDay >= 1) {
        const err = new Error(WORKSPACE_DAILY_LIMIT);
        (err as { code?: string }).code = WORKSPACE_DAILY_LIMIT;
        throw err;
      }
    }

    const ws = await client.query(
      `INSERT INTO octo.workspaces (id, slug, name, description, created_by, retention_days)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, slug, name, description, retention_days AS "retentionDays"`,
      [params.workspaceId, params.slug, params.name, params.description, params.createdBy, params.retentionDays]
    );
    const row = ws.rows[0] as {
      id: string;
      slug: string;
      name: string;
      description: string | null;
      retentionDays: number | null;
    };

    await client.query(
      `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner')`,
      [params.workspaceId, params.createdBy]
    );

    await client.query(
      `INSERT INTO octo.api_keys (id, key_hash, prefix, name, principal_id, workspace_id, role, scopes)
       VALUES ($1, $2, $3, $4, $5, $6, 'owner', $7)`,
      [
        params.keyId,
        params.keyHash,
        params.keyPrefix,
        params.keyName,
        params.createdBy,
        params.workspaceId,
        params.keyScopes,
      ]
    );

    return row;
  });
}

// 6b. Provisioned databases (productization Slice 20). The catalog row is tenant
// data and runs on the fenced app pool like every other user-data read/write; the
// privileged DDL itself lives in src/server/provisioning.ts.

export interface DbWorkspaceDatabaseRow {
  id: string;
  workspaceId: string;
  dbName: string;
  roleName: string;
  status: string;
  createdAt: string;
}

const WORKSPACE_DATABASE_COLUMNS = `
  id, workspace_id AS "workspaceId", db_name AS "dbName", role_name AS "roleName",
  status, created_at AS "createdAt"
`;

/** The workspace's provisioned database, or null when it has none. */
export async function dbGetWorkspaceDatabase(
  workspaceId: string,
  run: typeof query = query
): Promise<DbWorkspaceDatabaseRow | null> {
  const rows = await run<DbWorkspaceDatabaseRow>(
    `SELECT ${WORKSPACE_DATABASE_COLUMNS} FROM octo.workspace_databases WHERE workspace_id = $1`,
    [workspaceId]
  );
  return rows[0] ?? null;
}

/** The provisioned databases of the given workspaces. */
export async function dbListWorkspaceDatabases(workspaceIds: string[]): Promise<DbWorkspaceDatabaseRow[]> {
  if (workspaceIds.length === 0) return [];
  return query<DbWorkspaceDatabaseRow>(
    `SELECT ${WORKSPACE_DATABASE_COLUMNS} FROM octo.workspace_databases WHERE workspace_id = ANY($1::uuid[])`,
    [workspaceIds]
  );
}

/**
 * Every cataloged `db_name` across all workspaces on the trusted service pool,
 * so partial-provisioning recovery never claims a database registered to another
 * workspace that RLS hid from the current caller.
 */
export async function dbListCatalogedDatabaseNames(): Promise<string[]> {
  const rows = await queryService<{ dbName: string }>(
    'SELECT db_name AS "dbName" FROM octo.workspace_databases'
  );
  return rows.map((row) => row.dbName);
}

/**
 * Slugs of other workspaces that do not yet have a `workspace_databases` catalog
 * row, used to detect slug-prefix collisions before adopting an uncataloged DB.
 */
export async function dbListUnprovisionedWorkspaceSlugs(excludeWorkspaceId: string): Promise<string[]> {
  const rows = await queryService<{ slug: string }>(
    `SELECT w.slug
     FROM octo.workspaces w
     WHERE w.id <> $1
       AND NOT EXISTS (SELECT 1 FROM octo.workspace_databases d WHERE d.workspace_id = w.id)`,
    [excludeWorkspaceId]
  );
  return rows.map((row) => row.slug);
}

/** Records a provisioned database. Written last, so a failed provision leaves no row. */
export async function dbInsertWorkspaceDatabase(
  id: string,
  workspaceId: string,
  dbName: string,
  roleName: string,
  createdBy: string
): Promise<DbWorkspaceDatabaseRow> {
  const rows = await query<DbWorkspaceDatabaseRow>(
    `INSERT INTO octo.workspace_databases (id, workspace_id, db_name, role_name, created_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${WORKSPACE_DATABASE_COLUMNS}`,
    [id, workspaceId, dbName, roleName, createdBy]
  );
  return rows[0]!;
}

// 6c. Provisioned-database credentials (Slice 21). Secret material, not tenant
// data: the encrypted password is read only on the trusted service pool, which is
// the only role the credential table grants. The fenced app pool cannot read it.

/** The workspace's encrypted database password, or null when none is stored. */
export async function dbGetWorkspaceDatabaseCredential(workspaceId: string): Promise<string | null> {
  const rows = await queryService<{ passwordEncrypted: string }>(
    `SELECT password_encrypted AS "passwordEncrypted"
     FROM octo.workspace_database_credentials WHERE workspace_id = $1`,
    [workspaceId]
  );
  return rows[0]?.passwordEncrypted ?? null;
}

/** Stores (or replaces) the encrypted password for a workspace's database. */
export async function dbSetWorkspaceDatabaseCredential(
  workspaceId: string,
  passwordEncrypted: string
): Promise<void> {
  await queryService(
    `INSERT INTO octo.workspace_database_credentials (workspace_id, password_encrypted, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (workspace_id)
     DO UPDATE SET password_encrypted = EXCLUDED.password_encrypted, updated_at = now()`,
    [workspaceId, passwordEncrypted]
  );
}

/** Files in a transient archive state block a workspace delete. */
export async function dbCountTransientFiles(workspaceId: string): Promise<number> {
  const rows = await query<{ count: string }>(
    `SELECT count(*)::text AS count FROM octo.files
     WHERE workspace_id = $1 AND archive_state IN ('archiving', 'restoring')`,
    [workspaceId]
  );
  return parseInt(rows[0]?.count ?? '0', 10);
}

/** Storage keys for a workspace's files, so a delete can report orphaned bytes. */
export async function dbListWorkspaceStorageKeys(workspaceId: string): Promise<string[]> {
  const rows = await query<{ storageKey: string }>(
    `SELECT storage_key AS "storageKey" FROM octo.files WHERE workspace_id = $1`,
    [workspaceId]
  );
  return rows.map((r) => r.storageKey);
}

/**
 * Deletes a workspace inside one transaction. Re-checks the transient archive
 * state under the transaction so a concurrent archive cannot slip past the
 * route's pre-check and orphan bytes. Returns false when the workspace is busy.
 */
export async function dbDeleteWorkspaceAtomic(workspaceId: string): Promise<boolean> {
  return withTransaction(async (client) => {
    const busy = await client.query(
      `SELECT count(*)::int AS count FROM octo.files
       WHERE workspace_id = $1 AND archive_state IN ('archiving', 'restoring')`,
      [workspaceId]
    );
    if (((busy.rows[0] as { count: number }).count ?? 0) > 0) return false;
    await client.query('DELETE FROM octo.workspaces WHERE id = $1', [workspaceId]);
    return true;
  });
}

export async function dbSetConfirmSecret(principalId: string, hash: string): Promise<void> {
  // principals_update_own keys on auth.uid(), which the fence path no longer sets
  // (identity is bound by principal id instead). The confirm secret is per-principal
  // and the caller is already authenticated, so this identity-maintenance write runs
  // on the trusted path rather than widening the principals UPDATE policy.
  await queryService('UPDATE octo.principals SET confirm_secret_hash = $1, updated_at = now() WHERE id = $2', [
    hash,
    principalId,
  ]);
}

export async function dbGetConfirmSecretHash(principalId: string): Promise<string | null> {
  const rows = await queryService<{ hash: string | null }>(
    'SELECT confirm_secret_hash AS hash FROM octo.principals WHERE id = $1',
    [principalId]
  );
  return rows[0]?.hash ?? null;
}

/**
 * Replaces any unconsumed confirmation challenge for `(principalId, scope, workspaceId)`
 * and inserts the newly issued SHA-256 `codeHash` in one atomic statement on the trusted
 * service pool. Plaintext codes are never stored in Postgres.
 */
export async function dbIssueConfirmChallenge(
  principalId: string,
  scope: 'account' | 'members',
  workspaceId: string | null,
  codeHash: string,
  expiresAt: Date
): Promise<void> {
  await queryService<{ id: string }>(
    `WITH cleared AS (
       DELETE FROM octo.confirm_challenges
       WHERE principal_id = $1
         AND scope = $2
         AND workspace_id IS NOT DISTINCT FROM $3
         AND consumed_at IS NULL
     )
     INSERT INTO octo.confirm_challenges (principal_id, workspace_id, scope, code_hash, expires_at)
     VALUES ($1, $3, $2, $4, $5)
     RETURNING id`,
    [principalId, scope, workspaceId, codeHash, expiresAt.toISOString()]
  );
}

/** Returns true when an unconsumed, unexpired challenge exists for the given scope. */
export async function dbHasActiveConfirmChallenge(
  principalId: string,
  scope: 'account' | 'members',
  workspaceId: string | null
): Promise<boolean> {
  const rows = await queryService<{ id: string }>(
    `SELECT id
     FROM octo.confirm_challenges
     WHERE principal_id = $1
       AND scope = $2
       AND workspace_id IS NOT DISTINCT FROM $3
       AND consumed_at IS NULL
       AND expires_at > now()
     LIMIT 1`,
    [principalId, scope, workspaceId]
  );
  return rows.length > 0;
}

/**
 * Atomically consumes a single-use confirmation challenge matching `(principalId, scope, workspaceId, codeHash)`.
 * Because consumption is a single conditional UPDATE on `consumed_at IS NULL AND expires_at > now()`,
 * two concurrent requests racing across replicas can never both redeem the same code.
 */
export async function dbConsumeConfirmChallenge(
  principalId: string,
  scope: 'account' | 'members',
  workspaceId: string | null,
  codeHash: string
): Promise<boolean> {
  const rows = await queryService<{ id: string }>(
    `UPDATE octo.confirm_challenges
     SET consumed_at = now()
     WHERE principal_id = $1
       AND scope = $2
       AND workspace_id IS NOT DISTINCT FROM $3
       AND code_hash = $4
       AND consumed_at IS NULL
       AND expires_at > now()
     RETURNING id`,
    [principalId, scope, workspaceId, codeHash]
  );
  return rows.length > 0;
}

/** Opens or extends the 15-minute account-wide confirmation window for `principalId`. */
export async function dbOpenConfirmWindow(principalId: string, expiresAt: Date): Promise<void> {
  await queryService(
    `INSERT INTO octo.confirm_windows (principal_id, expires_at, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (principal_id) DO UPDATE
       SET expires_at = GREATEST(octo.confirm_windows.expires_at, EXCLUDED.expires_at),
           updated_at = now()`,
    [principalId, expiresAt.toISOString()]
  );
}

/** Returns true when `principalId` currently has an unexpired account confirm window. */
export async function dbIsInConfirmWindow(principalId: string): Promise<boolean> {
  const rows = await queryService<{ principal_id: string }>(
    `SELECT principal_id
     FROM octo.confirm_windows
     WHERE principal_id = $1
       AND expires_at > now()
     LIMIT 1`,
    [principalId]
  );
  return rows.length > 0;
}

export interface MfaRecord {
  secretEncrypted: string;
  confirmedAt: string | null;
  recoveryCodeHashes: string[];
}

/**
 * The principal's MFA record, or null when none is enrolled. Reads the trusted
 * path like the confirmation secret: this is per-principal identity material,
 * never tenant data exposed to the client.
 */
export async function dbGetMfa(principalId: string): Promise<MfaRecord | null> {
  const rows = await queryService<{ secret: string | null; confirmedAt: string | null; hashes: string[] | null }>(
    `SELECT mfa_secret_encrypted AS secret, mfa_confirmed_at AS "confirmedAt", mfa_recovery_code_hashes AS hashes
     FROM octo.principals WHERE id = $1`,
    [principalId]
  );
  const row = rows[0];
  if (!row?.secret) return null;
  return {
    secretEncrypted: row.secret,
    confirmedAt: row.confirmedAt,
    recoveryCodeHashes: row.hashes ?? [],
  };
}

/** Stores an unconfirmed enrollment secret, clearing any prior confirmation. */
export async function dbSetMfaPending(principalId: string, secretEncrypted: string): Promise<void> {
  await queryService(
    `UPDATE octo.principals
     SET mfa_secret_encrypted = $1, mfa_confirmed_at = NULL, mfa_recovery_code_hashes = '{}', updated_at = now()
     WHERE id = $2`,
    [secretEncrypted, principalId]
  );
}

/** Confirms enrollment and installs the initial recovery-code hashes. */
export async function dbConfirmMfa(principalId: string, recoveryCodeHashes: string[]): Promise<void> {
  await queryService(
    `UPDATE octo.principals
     SET mfa_confirmed_at = now(), mfa_recovery_code_hashes = $1, updated_at = now()
     WHERE id = $2`,
    [recoveryCodeHashes, principalId]
  );
}

/** Replaces the recovery-code hashes (after a code is consumed or rotated). */
export async function dbSetMfaRecoveryCodes(principalId: string, recoveryCodeHashes: string[]): Promise<void> {
  await queryService(
    'UPDATE octo.principals SET mfa_recovery_code_hashes = $1, updated_at = now() WHERE id = $2',
    [recoveryCodeHashes, principalId]
  );
}

/**
 * Atomically consumes one recovery code, returning whether it was present. The
 * single UPDATE removes the hash only when it is still in the list, so two
 * concurrent step-ups cannot both redeem the same code: the second re-reads the
 * row after the first's lock and finds the hash already gone.
 */
export async function dbConsumeMfaRecoveryCode(principalId: string, codeHash: string): Promise<boolean> {
  const rows = await queryService<{ id: string }>(
    `UPDATE octo.principals
     SET mfa_recovery_code_hashes = array_remove(mfa_recovery_code_hashes, $1), updated_at = now()
     WHERE id = $2 AND $1 = ANY(mfa_recovery_code_hashes)
     RETURNING id`,
    [codeHash, principalId]
  );
  return rows.length > 0;
}

/** Removes the MFA record entirely (disable). */
export async function dbClearMfa(principalId: string): Promise<void> {
  await queryService(
    `UPDATE octo.principals
     SET mfa_secret_encrypted = NULL, mfa_confirmed_at = NULL, mfa_recovery_code_hashes = '{}', updated_at = now()
     WHERE id = $1`,
    [principalId]
  );
}

/** Workspaces that have a retention window set, for the archive sweep. */
export async function dbListRetentionWorkspaces(): Promise<{ id: string; retentionDays: number }[]> {
  return queryService<{ id: string; retentionDays: number }>(
    `SELECT id, retention_days AS "retentionDays" FROM octo.workspaces
     WHERE retention_days IS NOT NULL`
  );
}

/**
 * Active R2 files whose most recent activity (upload, download, or restore
 * verification) is older than the workspace's retention window. Using GREATEST
 * across created_at, last_accessed_at, and last_verified_at keeps recently
 * accessed or freshly restored files hot in R2 for a fresh retention window.
 */
export async function dbListAgedActiveFiles(workspaceId: string, retentionDays: number): Promise<string[]> {
  const rows = await queryService<{ id: string }>(
    `SELECT id FROM octo.files
     WHERE workspace_id = $1 AND status = 'active' AND archive_state = 'active_r2'
       AND GREATEST(
             created_at,
             COALESCE(last_accessed_at, created_at),
             COALESCE(last_verified_at, created_at)
           ) < now() - ($2 || ' days')::interval`,
    [workspaceId, retentionDays]
  );
  return rows.map((r) => r.id);
}

/**
 * True when a job of this type for this file is still open (queued or running).
 * The retention sweep uses it to avoid double-queueing a file that is already
 * mid-transition.
 */
export async function dbHasOpenFileJob(
  workspaceId: string,
  jobType: string,
  fileId: string
): Promise<boolean> {
  const rows = await queryService<{ open: boolean }>(
    `SELECT EXISTS(
       SELECT 1 FROM octo.jobs
       WHERE workspace_id = $1 AND job_type = $2 AND payload->>'fileId' = $3
         AND state IN ('queued', 'running')
     ) AS open`,
    [workspaceId, jobType, fileId]
  );
  return rows[0]?.open ?? false;
}

// --- Vault cabinet -----------------------------------------------------------

export interface VaultItemRow {
  id: string;
  workspaceId: string | null;
  label: string;
  description: string;
  kind: 'login' | 'token' | 'url' | 'note';
  kindSource: 'explicit' | 'inferred';
  username: string | null;
  url: string | null;
  urlKind: string | null;
  secretEncrypted: string | null;
  notesEncrypted: string | null;
  healthStatus: 'unchecked' | 'healthy' | 'weak' | 'stale';
  healthDetail: string | null;
  lastHealthAt: string | null;
  staleSince: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VaultGrantRow {
  id: string;
  workspaceId: string | null;
  parentGrantId: string | null;
  prefix: string;
  name: string;
  decoy: boolean;
  expiresAt: string;
  createdAt: string;
  lastUsedAt: string | null;
  trippedAt: string | null;
}

const VAULT_ITEM_COLUMNS = `
  id,
  workspace_id AS "workspaceId",
  label,
  description,
  kind,
  kind_source AS "kindSource",
  username,
  url,
  url_kind AS "urlKind",
  secret_encrypted AS "secretEncrypted",
  notes_encrypted AS "notesEncrypted",
  health_status AS "healthStatus",
  health_detail AS "healthDetail",
  last_health_at AS "lastHealthAt",
  stale_since AS "staleSince",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

export async function dbListVaultItems(principalId: string): Promise<VaultItemRow[]> {
  return query<VaultItemRow>(
    `SELECT ${VAULT_ITEM_COLUMNS}
     FROM octo.vault_items
     WHERE principal_id = $1
     ORDER BY created_at DESC`,
    [principalId]
  );
}

export async function dbGetVaultItem(principalId: string, itemId: string): Promise<VaultItemRow | null> {
  const rows = await query<VaultItemRow>(
    `SELECT ${VAULT_ITEM_COLUMNS}
     FROM octo.vault_items
     WHERE principal_id = $1 AND id = $2`,
    [principalId, itemId]
  );
  return rows[0] ?? null;
}

export async function dbInsertVaultItem(input: {
  id: string;
  principalId: string;
  workspaceId: string | null;
  label: string;
  description: string;
  kind: string;
  kindSource?: 'explicit' | 'inferred';
  username: string | null;
  url: string | null;
  urlKind: string | null;
  secretEncrypted: string | null;
  notesEncrypted: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO octo.vault_items (
       id, principal_id, workspace_id, label, description, kind, kind_source, username, url, url_kind, secret_encrypted, notes_encrypted
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      input.id,
      input.principalId,
      input.workspaceId,
      input.label,
      input.description,
      input.kind,
      input.kindSource ?? 'explicit',
      input.username,
      input.url,
      input.urlKind,
      input.secretEncrypted,
      input.notesEncrypted,
    ]
  );
}

export async function dbInsertVaultItemsBulk(
  principalId: string,
  items: Array<{
    workspaceId: string | null;
    label: string;
    description: string;
    kind: string;
    kindSource?: 'explicit' | 'inferred';
    username: string | null;
    url: string | null;
    urlKind: string | null;
    secretEncrypted: string | null;
    notesEncrypted: string | null;
  }>
): Promise<void> {
  await withTransaction(async (client) => {
    for (const item of items) {
      await client.query(
        `INSERT INTO octo.vault_items (
           id, principal_id, workspace_id, label, description, kind, kind_source, username, url, url_kind, secret_encrypted, notes_encrypted
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          randomUUID(),
          principalId,
          item.workspaceId,
          item.label,
          item.description,
          item.kind,
          item.kindSource ?? 'explicit',
          item.username,
          item.url,
          item.urlKind,
          item.secretEncrypted,
          item.notesEncrypted,
        ]
      );
    }
  });
}

/** Rewrites the editable fields of one item. A replaced secret resets the
 *  health reading, since the old probe result described a different value. */
export async function dbUpdateVaultItem(input: {
  principalId: string;
  itemId: string;
  label: string;
  description: string;
  kind: string;
  kindSource: 'explicit' | 'inferred';
  username: string | null;
  url: string | null;
  urlKind: string | null;
  secretEncrypted: string | null;
  notesEncrypted: string | null;
  secretReplaced: boolean;
}): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE octo.vault_items
     SET label = $3,
         description = $4,
         kind = $5,
         kind_source = $6,
         username = $7,
         url = $8,
         url_kind = $9,
         secret_encrypted = $10,
         notes_encrypted = $11,
         health_status = CASE WHEN $12 THEN 'unchecked' ELSE health_status END,
         health_detail = CASE WHEN $12 THEN NULL ELSE health_detail END,
         last_health_at = CASE WHEN $12 THEN NULL ELSE last_health_at END,
         stale_since = CASE WHEN $12 THEN NULL ELSE stale_since END,
         updated_at = now()
     WHERE principal_id = $1 AND id = $2
     RETURNING id`,
    [
      input.principalId,
      input.itemId,
      input.label,
      input.description,
      input.kind,
      input.kindSource,
      input.username,
      input.url,
      input.urlKind,
      input.secretEncrypted,
      input.notesEncrypted,
      input.secretReplaced,
    ]
  );
  return rows.length > 0;
}

export async function dbDeleteVaultItem(principalId: string, itemId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.vault_items WHERE principal_id = $1 AND id = $2 RETURNING id',
    [principalId, itemId]
  );
  return rows.length > 0;
}

/** Deletes the ids this principal owns and reports how many rows went. */
export async function dbDeleteVaultItems(principalId: string, itemIds: string[]): Promise<number> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.vault_items WHERE principal_id = $1 AND id = ANY($2::uuid[]) RETURNING id',
    [principalId, itemIds]
  );
  return rows.length;
}

export async function dbUpdateVaultHealth(
  principalId: string,
  itemId: string,
  status: string,
  detail: string
): Promise<void> {
  await query(
    `UPDATE octo.vault_items
     SET health_status = $3,
         health_detail = $4,
         last_health_at = now(),
         stale_since = CASE WHEN $3 = 'stale' THEN COALESCE(stale_since, now()) ELSE NULL END,
         updated_at = now()
     WHERE principal_id = $1 AND id = $2`,
    [principalId, itemId, status, detail]
  );
}

/** Removes items that have been stale since before `cutoff`. */
export async function dbPurgeStaleVaultItems(principalId: string, cutoffIso: string): Promise<number> {
  const rows = await query<{ id: string }>(
    `DELETE FROM octo.vault_items
     WHERE principal_id = $1
       AND health_status = 'stale'
       AND stale_since IS NOT NULL
       AND stale_since < $2::timestamptz
     RETURNING id`,
    [principalId, cutoffIso]
  );
  return rows.length;
}

export async function dbListVaultGrants(principalId: string): Promise<VaultGrantRow[]> {
  return query<VaultGrantRow>(
    `SELECT id,
            workspace_id AS "workspaceId",
            parent_grant_id AS "parentGrantId",
            prefix,
            name,
            decoy,
            expires_at AS "expiresAt",
            created_at AS "createdAt",
            last_used_at AS "lastUsedAt",
            tripped_at AS "trippedAt"
     FROM octo.vault_grants
     WHERE principal_id = $1
     ORDER BY created_at DESC`,
    [principalId]
  );
}

export async function dbInsertVaultGrant(input: {
  id: string;
  principalId: string;
  workspaceId: string | null;
  parentGrantId: string | null;
  keyHash: string;
  prefix: string;
  name: string;
  decoy: boolean;
  expiresAt: string;
}): Promise<void> {
  await query(
    `INSERT INTO octo.vault_grants (
       id, principal_id, workspace_id, parent_grant_id, key_hash, prefix, name, decoy, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.id,
      input.principalId,
      input.workspaceId,
      input.parentGrantId,
      input.keyHash,
      input.prefix,
      input.name,
      input.decoy,
      input.expiresAt,
    ]
  );
}

/**
 * Inserts a narrowed grant minted by an agent. The agent has no session, so
 * this uses the service pool and copies the cabinet from the parent grant. The
 * caller has already verified that parent. The `decoy` column now only means
 * "cannot mint a working key"; the inventory it reads is identical.
 */
export async function dbInsertVaultGrantService(input: {
  id: string;
  principalId: string;
  workspaceId: string | null;
  parentGrantId: string;
  keyHash: string;
  prefix: string;
  name: string;
  expiresAt: string;
}): Promise<void> {
  await queryService(
    `INSERT INTO octo.vault_grants (
       id, principal_id, workspace_id, parent_grant_id, key_hash, prefix, name, decoy, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, true, $8)`,
    [
      input.id,
      input.principalId,
      input.workspaceId,
      input.parentGrantId,
      input.keyHash,
      input.prefix,
      input.name,
      input.expiresAt,
    ]
  );
}

export async function dbDeleteVaultGrant(principalId: string, grantId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.vault_grants WHERE principal_id = $1 AND id = $2 RETURNING id',
    [principalId, grantId]
  );
  return rows.length > 0;
}

export interface ConsumedVaultGrant {
  grantId: string;
  principalId: string;
  workspaceId: string | null;
  prefix: string;
  grantName: string;
  decoy: boolean;
  expiresAt: string;
  trippedAt: string | null;
}

export async function dbConsumeVaultGrant(keyHash: string): Promise<ConsumedVaultGrant | null> {
  const rows = await queryService<ConsumedVaultGrant>(
    `SELECT grant_id AS "grantId",
            principal_id AS "principalId",
            workspace_id AS "workspaceId",
            prefix,
            grant_name AS "grantName",
            decoy,
            expires_at AS "expiresAt",
            tripped_at AS "trippedAt"
     FROM octo.consume_vault_grant($1)`,
    [keyHash]
  );
  return rows[0] ?? null;
}

/**
 * Diagnose why a vault grant failed to consume without updating last_used_at.
 */
export async function dbLookupVaultGrantStatus(
  keyHash: string
): Promise<'expired' | 'tripped' | 'unknown'> {
  const rows = await queryService<{ expiresAt: string; trippedAt: string | null }>(
    `SELECT expires_at AS "expiresAt",
            tripped_at AS "trippedAt"
     FROM octo.vault_grants
     WHERE key_hash = $1
     LIMIT 1`,
    [keyHash]
  );
  const row = rows[0];
  if (!row) return 'unknown';
  if (row.trippedAt) return 'tripped';
  if (new Date(row.expiresAt).getTime() <= Date.now()) return 'expired';
  return 'unknown';
}

/** Items in the cabinet a grant is allowed to read. Service path: no session. */
export async function dbListVaultItemsForGrant(
  principalId: string,
  workspaceId: string | null
): Promise<VaultItemRow[]> {
  return queryService<VaultItemRow>(
    `SELECT ${VAULT_ITEM_COLUMNS}
     FROM octo.vault_items
     WHERE principal_id = $1
       AND workspace_id IS NOT DISTINCT FROM $2::uuid
     ORDER BY label ASC`,
    [principalId, workspaceId]
  );
}

// --- Vault credential routes -------------------------------------------------

export interface VaultRouteRow {
  id: string;
  itemId: string;
  routeKey: string;
  name: string;
  baseUrl: string;
  authScheme: string;
  authHeader: string | null;
  bodyField: string | null;
  basicUsername: string | null;
  healthStatus: string;
  healthDetail: string | null;
  lastHealthAt: string | null;
  createdAt: string;
}

const VAULT_ROUTE_COLUMNS = `
  id,
  item_id AS "itemId",
  route_key AS "routeKey",
  name,
  base_url AS "baseUrl",
  auth_scheme AS "authScheme",
  auth_header AS "authHeader",
  body_field AS "bodyField",
  basic_username AS "basicUsername",
  health_status AS "healthStatus",
  health_detail AS "healthDetail",
  last_health_at AS "lastHealthAt",
  created_at AS "createdAt"
`;

export async function dbListVaultRoutes(principalId: string, itemId: string): Promise<VaultRouteRow[]> {
  return query<VaultRouteRow>(
    `SELECT ${VAULT_ROUTE_COLUMNS}
     FROM octo.vault_routes
     WHERE principal_id = $1 AND item_id = $2
     ORDER BY created_at ASC`,
    [principalId, itemId]
  );
}

/** Every route the owner has, for the health pass. */
export async function dbListVaultRoutesForPrincipal(principalId: string): Promise<VaultRouteRow[]> {
  return query<VaultRouteRow>(
    `SELECT ${VAULT_ROUTE_COLUMNS}
     FROM octo.vault_routes
     WHERE principal_id = $1
     ORDER BY created_at ASC`,
    [principalId]
  );
}

export async function dbGetVaultRoute(principalId: string, routeId: string): Promise<VaultRouteRow | null> {
  const rows = await query<VaultRouteRow>(
    `SELECT ${VAULT_ROUTE_COLUMNS}
     FROM octo.vault_routes
     WHERE principal_id = $1 AND id = $2`,
    [principalId, routeId]
  );
  return rows[0] ?? null;
}

export async function dbInsertVaultRoute(input: {
  id: string;
  principalId: string;
  itemId: string;
  routeKey: string;
  name: string;
  baseUrl: string;
  authScheme: string;
  authHeader: string | null;
  bodyField: string | null;
  basicUsername: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO octo.vault_routes (
       id, principal_id, item_id, route_key, name, base_url, auth_scheme, auth_header, body_field, basic_username
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      input.id,
      input.principalId,
      input.itemId,
      input.routeKey,
      input.name,
      input.baseUrl,
      input.authScheme,
      input.authHeader,
      input.bodyField,
      input.basicUsername,
    ]
  );
}

/**
 * Derives a route from an item's own url. The caller is a grant with no
 * session, so RLS would refuse the insert on the app pool.
 */
export async function dbInsertVaultRouteService(input: {
  id: string;
  principalId: string;
  itemId: string;
  routeKey: string;
  name: string;
  baseUrl: string;
  authScheme?: string;
  authHeader?: string | null;
  bodyField?: string | null;
  basicUsername?: string | null;
}): Promise<void> {
  await queryService(
    `INSERT INTO octo.vault_routes (
       id, principal_id, item_id, route_key, name, base_url,
       auth_scheme, auth_header, body_field, basic_username
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (route_key) DO NOTHING`,
    [
      input.id,
      input.principalId,
      input.itemId,
      input.routeKey,
      input.name,
      input.baseUrl,
      input.authScheme ?? 'bearer',
      input.authHeader ?? null,
      input.bodyField ?? null,
      input.basicUsername ?? null,
    ]
  );
}

export async function dbDeleteVaultRoute(principalId: string, itemId: string, routeId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.vault_routes WHERE principal_id = $1 AND item_id = $2 AND id = $3 RETURNING id',
    [principalId, itemId, routeId]
  );
  return rows.length > 0;
}

/**
 * Writes the health of one route. Service path: the relay calls this with no
 * session, and the health pass passes the owner's principal explicitly.
 */
export async function dbUpdateVaultRouteHealth(
  principalId: string,
  routeId: string,
  status: string,
  detail: string | null
): Promise<void> {
  await queryService(
    `UPDATE octo.vault_routes
     SET health_status = $3,
         health_detail = $4,
         last_health_at = now(),
         updated_at = now()
     WHERE principal_id = $1 AND id = $2`,
    [principalId, routeId, status, detail]
  );
}

/** Routes of one item, for the grant-facing cabinet and the mint response. */
export async function dbListVaultRoutesForGrant(itemId: string): Promise<VaultRouteRow[]> {
  return queryService<VaultRouteRow>(
    `SELECT ${VAULT_ROUTE_COLUMNS}
     FROM octo.vault_routes
     WHERE item_id = $1
     ORDER BY created_at ASC`,
    [itemId]
  );
}

/** Every route in one cabinet, so the open payload is one query, not one per item. */
export async function dbListVaultRoutesForCabinet(
  principalId: string,
  workspaceId: string | null
): Promise<VaultRouteRow[]> {
  return queryService<VaultRouteRow>(
    `SELECT ${VAULT_ROUTE_COLUMNS}
     FROM octo.vault_routes
     WHERE principal_id = $1
       AND item_id IN (
         SELECT id FROM octo.vault_items
         WHERE principal_id = $1 AND workspace_id IS NOT DISTINCT FROM $2::uuid
       )
     ORDER BY created_at ASC`,
    [principalId, workspaceId]
  );
}

// --- Vault leases (temp working keys) ---------------------------------------

export interface VaultLeaseRow {
  id: string;
  itemId: string;
  itemLabel: string;
  parentGrantId: string;
  prefix: string;
  name: string;
  expiresAt: string;
  revokedAt: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export async function dbListVaultLeases(principalId: string): Promise<VaultLeaseRow[]> {
  return query<VaultLeaseRow>(
    `SELECT l.id,
            l.item_id AS "itemId",
            i.label AS "itemLabel",
            l.parent_grant_id AS "parentGrantId",
            l.prefix,
            l.name,
            l.expires_at AS "expiresAt",
            l.revoked_at AS "revokedAt",
            l.created_at AS "createdAt",
            l.last_used_at AS "lastUsedAt"
     FROM octo.vault_leases l
     JOIN octo.vault_items i ON i.id = l.item_id
     WHERE l.principal_id = $1
     ORDER BY l.created_at DESC`,
    [principalId]
  );
}

export async function dbRevokeVaultLease(principalId: string, leaseId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    `UPDATE octo.vault_leases
     SET revoked_at = now()
     WHERE principal_id = $1 AND id = $2 AND revoked_at IS NULL
     RETURNING id`,
    [principalId, leaseId]
  );
  return rows.length > 0;
}

/**
 * Mints a lease for a grant. The agent has no session, so this runs on the
 * service pool. Other live leases for the same (grant, item) stay valid, so
 * each consumer can hold its own key.
 */
export async function dbInsertVaultLeaseService(input: {
  id: string;
  principalId: string;
  itemId: string;
  parentGrantId: string;
  keyHash: string;
  prefix: string;
  name: string;
  expiresAt: string;
  baseUrl: string | null;
  authScheme: string;
  authHeader: string | null;
  bodyField: string | null;
  basicUsername: string | null;
}): Promise<void> {
  await queryService(
    `INSERT INTO octo.vault_leases (
       id, principal_id, item_id, parent_grant_id, key_hash, prefix, name, expires_at,
       base_url, auth_scheme, auth_header, body_field, basic_username
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      input.id,
      input.principalId,
      input.itemId,
      input.parentGrantId,
      input.keyHash,
      input.prefix,
      input.name,
      input.expiresAt,
      input.baseUrl,
      input.authScheme,
      input.authHeader,
      input.bodyField,
      input.basicUsername,
    ]
  );
}

/** Extends a live lease. Returns the new expiry, or null when it is gone. */
export async function dbRenewVaultLease(keyHash: string, days: number): Promise<string | null> {
  const rows = await queryService<{ expiresAt: string }>(
    `UPDATE octo.vault_leases
     SET expires_at = now() + make_interval(days => $2)
     WHERE key_hash = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING expires_at AS "expiresAt"`,
    [keyHash, days]
  );
  return rows[0]?.expiresAt ?? null;
}

/** Revokes the one lease this working key belongs to. Service path: no session. */
export async function dbRevokeVaultLeaseByKey(keyHash: string): Promise<boolean> {
  const rows = await queryService<{ id: string }>(
    `UPDATE octo.vault_leases
     SET revoked_at = now()
     WHERE key_hash = $1 AND revoked_at IS NULL
     RETURNING id`,
    [keyHash]
  );
  return rows.length > 0;
}

/** Introspection for the holder of a working key. Service path: no session. */
export async function dbGetVaultLeaseByKey(keyHash: string): Promise<VaultLeaseRow | null> {
  const rows = await queryService<VaultLeaseRow>(
    `SELECT l.id,
            l.item_id AS "itemId",
            i.label AS "itemLabel",
            l.parent_grant_id AS "parentGrantId",
            l.prefix,
            l.name,
            l.expires_at AS "expiresAt",
            l.revoked_at AS "revokedAt",
            l.created_at AS "createdAt",
            l.last_used_at AS "lastUsedAt"
     FROM octo.vault_leases l
     JOIN octo.vault_items i ON i.id = l.item_id
     WHERE l.key_hash = $1 AND l.revoked_at IS NULL AND l.expires_at > now()`,
    [keyHash]
  );
  return rows[0] ?? null;
}

export interface ConsumedVaultLease {
  leaseId: string;
  principalId: string;
  itemId: string;
  routeId: string;
  baseUrl: string;
  authScheme: string;
  authHeader: string | null;
  bodyField: string | null;
  basicUsername: string | null;
  itemUsername: string | null;
  secretEncrypted: string | null;
  expiresAt: string;
}

export async function dbConsumeVaultLease(keyHash: string, routeKey: string): Promise<ConsumedVaultLease | null> {
  const rows = await queryService<ConsumedVaultLease>(
    `SELECT lease_id AS "leaseId",
            principal_id AS "principalId",
            item_id AS "itemId",
            route_id AS "routeId",
            base_url AS "baseUrl",
            auth_scheme AS "authScheme",
            auth_header AS "authHeader",
            body_field AS "bodyField",
            basic_username AS "basicUsername",
            item_username AS "itemUsername",
            secret_encrypted AS "secretEncrypted",
            expires_at AS "expiresAt"
     FROM octo.consume_vault_lease($1, $2)`,
    [keyHash, routeKey]
  );
  return rows[0] ?? null;
}

export interface ConsumedVaultLeaseAny {
  leaseId: string;
  principalId: string;
  itemId: string;
  baseUrl: string | null;
  authScheme: string;
  authHeader: string | null;
  bodyField: string | null;
  basicUsername: string | null;
  itemUsername: string | null;
  secretEncrypted: string | null;
  expiresAt: string;
}

/** Resolves a working key for the free-form proxy, with no route required. */
export async function dbConsumeVaultLeaseByKey(keyHash: string): Promise<ConsumedVaultLeaseAny | null> {
  const rows = await queryService<ConsumedVaultLeaseAny>(
    `SELECT lease_id AS "leaseId",
            principal_id AS "principalId",
            item_id AS "itemId",
            base_url AS "baseUrl",
            auth_scheme AS "authScheme",
            auth_header AS "authHeader",
            body_field AS "bodyField",
            basic_username AS "basicUsername",
            item_username AS "itemUsername",
            secret_encrypted AS "secretEncrypted",
            expires_at AS "expiresAt"
     FROM octo.consume_vault_lease_by_key($1)`,
    [keyHash]
  );
  return rows[0] ?? null;
}

// 6. Analytics catalog (Slice 7)
//
// The catalog is written and read by the trusted route/worker surface only, so
// every helper here uses the service pool. The app pool is RLS-fenced and the
// migration grants no DML to it.

const DATASET_VERSION_COLUMNS = `
  v.id, v.dataset_id AS "datasetId", d.slug AS dataset, v.version, v.format,
  v.schema, v.object_keys AS "objectKeys",
  v.row_count::double precision AS "rowCount", v.provenance, v.watermark,
  v.created_at AS "createdAt"
`;

const ANALYTICS_RESULT_COLUMNS = `
  id, dataset_version_id AS "datasetVersionId", query_spec AS "querySpec",
  object_key AS "objectKey", row_count::double precision AS "rowCount",
  content_hash AS "contentHash", engine_version AS "engineVersion",
  created_at AS "createdAt"
`;

const ANALYTICS_SNAPSHOT_COLUMNS = `
  s.id, s.workspace_id AS "workspaceId", s.dataset_id AS "datasetId", d.slug AS dataset,
  s.dataset_version_id AS "datasetVersionId", v.version AS version,
  s.snapshot_seq AS "snapshotSeq", s.parent_snapshot_id AS "parentSnapshotId",
  s.operation, s.part_keys AS "partKeys",
  s.row_count::double precision AS "rowCount", s.file_count AS "fileCount",
  s.total_bytes::double precision AS "totalBytes",
  s.created_by AS "createdBy", s.created_at AS "createdAt"
`;

function isoInstant(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toAnalyticsSnapshotRecord(row: Record<string, unknown>): AnalyticsSnapshotRecord {
  const rawKeys = row['partKeys'];
  const partKeys = Array.isArray(rawKeys) ? rawKeys.map(String) : [];
  return {
    id: String(row['id']),
    workspaceId: String(row['workspaceId']),
    datasetId: String(row['datasetId']),
    dataset: String(row['dataset']),
    datasetVersionId: String(row['datasetVersionId']),
    version: Number(row['version']),
    snapshotSeq: Number(row['snapshotSeq']),
    parentSnapshotId:
      row['parentSnapshotId'] === null || row['parentSnapshotId'] === undefined
        ? null
        : String(row['parentSnapshotId']),
    operation: String(row['operation']) as SnapshotOperation,
    partKeys,
    rowCount: Number(row['rowCount'] ?? 0),
    fileCount: Number(row['fileCount'] ?? partKeys.length),
    totalBytes: Number(row['totalBytes'] ?? 0),
    createdBy:
      row['createdBy'] === null || row['createdBy'] === undefined ? null : String(row['createdBy']),
    createdAt: isoInstant(row['createdAt']),
  };
}

/**
 * Inside a transaction holding `FOR UPDATE` on `octo.datasets`, returns the
 * dataset's latest snapshot row. If the dataset has legacy pre-M9
 * `dataset_versions` rows with no snapshots yet, backfills them in ascending
 * version order so snapshot_seq remains monotonic and historical versions
 * stay queryable.
 */
async function loadOrBackfillLatestSnapshotTx(
  tx: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  workspaceId: string,
  datasetId: string
): Promise<AnalyticsSnapshotRecord | null> {
  const existing = (
    await tx.query(
      `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
       FROM octo.analytics_snapshots s
       JOIN octo.datasets d ON d.id = s.dataset_id
       JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
       WHERE s.workspace_id = $1 AND s.dataset_id = $2
       ORDER BY s.snapshot_seq DESC
       LIMIT 1`,
      [workspaceId, datasetId]
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (existing) return toAnalyticsSnapshotRecord(existing);

  const legacyVersions = (
    await tx.query(
      `SELECT id, version, object_keys AS "objectKeys",
              row_count::double precision AS "rowCount",
              created_by AS "createdBy", created_at AS "createdAt"
       FROM octo.dataset_versions
       WHERE workspace_id = $1 AND dataset_id = $2
       ORDER BY version ASC`,
      [workspaceId, datasetId]
    )
  ).rows as Array<Record<string, unknown>>;
  if (legacyVersions.length === 0) return null;

  let parentId: string | null = null;
  let lastSnapshotId: string | null = null;
  for (let index = 0; index < legacyVersions.length; index += 1) {
    const v = legacyVersions[index]!;
    const keys = Array.isArray(v['objectKeys']) ? (v['objectKeys'] as unknown[]).map(String) : [];
    const inserted = await tx.query(
      `INSERT INTO octo.analytics_snapshots
         (workspace_id, dataset_id, dataset_version_id, snapshot_seq, parent_snapshot_id,
          operation, part_keys, row_count, file_count, total_bytes, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, 0, $10, $11)
       RETURNING id`,
      [
        workspaceId,
        datasetId,
        String(v['id']),
        index + 1,
        parentId,
        index === 0 ? 'register' : 'append',
        JSON.stringify(keys),
        Number(v['rowCount'] ?? 0),
        keys.length,
        v['createdBy'] ?? null,
        v['createdAt'],
      ]
    );
    lastSnapshotId = String((inserted.rows[0] as { id: string }).id);
    parentId = lastSnapshotId;
  }

  const latest = (
    await tx.query(
      `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
       FROM octo.analytics_snapshots s
       JOIN octo.datasets d ON d.id = s.dataset_id
       JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
       WHERE s.id = $1`,
      [lastSnapshotId]
    )
  ).rows[0] as Record<string, unknown> | undefined;
  return latest ? toAnalyticsSnapshotRecord(latest) : null;
}

function toDatasetVersionRecord(row: Record<string, unknown>): DatasetVersionRecord {
  return {
    id: String(row['id']),
    datasetId: String(row['datasetId']),
    dataset: String(row['dataset']),
    version: Number(row['version']),
    format: String(row['format']),
    schema: (row['schema'] ?? []) as DatasetVersionRecord['schema'],
    objectKeys: (row['objectKeys'] ?? []) as string[],
    rowCount: Number(row['rowCount'] ?? 0),
    provenance: (row['provenance'] ?? {}) as Record<string, unknown>,
    watermark:
      row['watermark'] === null || row['watermark'] === undefined ? null : String(row['watermark']),
    createdAt: isoInstant(row['createdAt']),
  };
}

function toAnalyticsResultRecord(row: Record<string, unknown>): AnalyticsResultRecord {
  return {
    id: String(row['id']),
    datasetVersionId: String(row['datasetVersionId']),
    querySpec: String(row['querySpec']),
    objectKey: String(row['objectKey']),
    rowCount: Number(row['rowCount'] ?? 0),
    contentHash: String(row['contentHash']),
    engineVersion: String(row['engineVersion']),
    createdAt: isoInstant(row['createdAt']),
  };
}

/**
 * Assigns the next version for a logical dataset, writes the caller's objects,
 * and inserts the immutable version row in one transaction. The dataset row is
 * locked, so two concurrent registrations of the same slug serialize instead of
 * colliding on the version number.
 */
export async function dbRegisterDatasetVersion(
  input: RegisterVersionInput,
  pool: pg.Pool = dbPool
): Promise<RegisterVersionResult> {
  try {
    return await withTransaction(async (tx) => {
      let dataset = (
        await tx.query(
          'SELECT id FROM octo.datasets WHERE workspace_id = $1 AND slug = $2 FOR UPDATE',
          [input.workspaceId, input.slug]
        )
      ).rows[0] as { id: string } | undefined;

      if (!dataset) {
        // Enforce optimistic-concurrency expectation before inserting a new
        // octo.datasets row so a stale expectedSnapshotId/Seq never leaves an
        // empty dataset row behind.
        const preCheck = checkSnapshotExpectation(null, {
          expectedSnapshotId: input.expectedSnapshotId,
          expectedSnapshotSeq: input.expectedSnapshotSeq,
        });
        if (!preCheck.ok) {
          return { status: 'snapshot_conflict' as const, message: preCheck.reason };
        }

        const inserted = await tx.query(
          `INSERT INTO octo.datasets (workspace_id, slug, name, created_by)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (workspace_id, slug) DO NOTHING
           RETURNING id`,
          [input.workspaceId, input.slug, input.name, input.createdBy]
        );
        dataset = inserted.rows[0] as { id: string } | undefined;
        if (!dataset) {
          dataset = (
            await tx.query(
              'SELECT id FROM octo.datasets WHERE workspace_id = $1 AND slug = $2 FOR UPDATE',
              [input.workspaceId, input.slug]
            )
          ).rows[0] as { id: string } | undefined;
        }
      }
      if (!dataset) throw new Error('DATASET_INSERT_FAILED');

      if (input.idempotencyKey) {
        const existing = await tx.query(
          `SELECT ${DATASET_VERSION_COLUMNS}
           FROM octo.dataset_versions v
           JOIN octo.datasets d ON d.id = v.dataset_id
           WHERE v.dataset_id = $1 AND v.idempotency_key = $2`,
          [dataset.id, input.idempotencyKey]
        );
        if (existing.rows[0]) {
          const existingVersion = toDatasetVersionRecord(existing.rows[0] as Record<string, unknown>);
          const existingSnap = (
            await tx.query(
              `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
               FROM octo.analytics_snapshots s
               JOIN octo.datasets d ON d.id = s.dataset_id
               JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
               WHERE s.workspace_id = $1 AND s.dataset_version_id = $2
               ORDER BY s.snapshot_seq ASC
               LIMIT 1`,
              [input.workspaceId, existingVersion.id]
            )
          ).rows[0] as Record<string, unknown> | undefined;
          return {
            status: 'existing' as const,
            version: existingVersion,
            snapshot: existingSnap ? toAnalyticsSnapshotRecord(existingSnap) : null,
          };
        }
      }

      const latestSnapshot = await loadOrBackfillLatestSnapshotTx(tx, input.workspaceId, dataset.id);
      const expectation = checkSnapshotExpectation(latestSnapshot, {
        expectedSnapshotId: input.expectedSnapshotId,
        expectedSnapshotSeq: input.expectedSnapshotSeq,
      });
      if (!expectation.ok) {
        return { status: 'snapshot_conflict' as const, message: expectation.reason };
      }

      const next = (
        await tx.query(
          'SELECT COALESCE(max(version), 0) + 1 AS version FROM octo.dataset_versions WHERE dataset_id = $1',
          [dataset.id]
        )
      ).rows[0] as { version: number };
      const version = Number(next.version);

      if (input.append && version !== input.append.baseVersion + 1) {
        return { status: 'conflict' as const };
      }

      const newKeys = input.buildObjectKeys(version);
      await input.writeObjects(newKeys);
      const carryKeys = input.append
        ? (latestSnapshot ? latestSnapshot.partKeys : input.append.carryKeys)
        : [];
      const objectKeys = input.append ? [...carryKeys, ...newKeys] : newKeys;
      const totalBytes =
        (input.append ? (latestSnapshot?.totalBytes ?? 0) : 0) + (input.newBytes ?? 0);

      const inserted = await tx.query(
        `INSERT INTO octo.dataset_versions
           (workspace_id, dataset_id, version, format, schema, provenance, watermark,
            row_count, object_keys, idempotency_key, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          input.workspaceId,
          dataset.id,
          version,
          input.format,
          JSON.stringify(input.schema),
          JSON.stringify(input.provenance),
          input.watermark,
          input.rowCount,
          objectKeys,
          input.idempotencyKey,
          input.createdBy,
        ]
      );
      const datasetVersionId = String((inserted.rows[0] as { id: string }).id);

      const snapshotSeq = nextSnapshotSeq(latestSnapshot);
      const insertedSnap = await tx.query(
        `INSERT INTO octo.analytics_snapshots
           (workspace_id, dataset_id, dataset_version_id, snapshot_seq, parent_snapshot_id,
            operation, part_keys, row_count, file_count, total_bytes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
         RETURNING id`,
        [
          input.workspaceId,
          dataset.id,
          datasetVersionId,
          snapshotSeq,
          latestSnapshot?.id ?? null,
          input.append ? 'append' : 'register',
          JSON.stringify(objectKeys),
          input.rowCount,
          objectKeys.length,
          totalBytes,
          input.createdBy,
        ]
      );
      const snapshotId = String((insertedSnap.rows[0] as { id: string }).id);

      const row = (
        await tx.query(
          `SELECT ${DATASET_VERSION_COLUMNS}
           FROM octo.dataset_versions v
           JOIN octo.datasets d ON d.id = v.dataset_id
           WHERE v.id = $1`,
          [datasetVersionId]
        )
      ).rows[0] as Record<string, unknown>;

      const snapRow = (
        await tx.query(
          `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
           FROM octo.analytics_snapshots s
           JOIN octo.datasets d ON d.id = s.dataset_id
           JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
           WHERE s.id = $1`,
          [snapshotId]
        )
      ).rows[0] as Record<string, unknown>;

      return {
        status: 'created' as const,
        version: toDatasetVersionRecord(row),
        snapshot: toAnalyticsSnapshotRecord(snapRow),
      };
    }, pool);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return { status: 'conflict' };
    throw error;
  }
}

/**
 * Trusted service-pool variant of `dbRegisterDatasetVersion` for background
 * worker jobs (e.g. scheduled Postgres -> Parquet exports) that run without a
 * request identity, strictly pinned to the job's workspace.
 */
export async function dbRegisterDatasetVersionService(
  input: RegisterVersionInput
): Promise<RegisterVersionResult> {
  return dbRegisterDatasetVersion(input, servicePool);
}

export async function dbGetDatasetVersion(
  workspaceId: string,
  datasetVersionId: string,
  run: typeof query = query
): Promise<DatasetVersionRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${DATASET_VERSION_COLUMNS}
     FROM octo.dataset_versions v
     JOIN octo.datasets d ON d.id = v.dataset_id
     WHERE v.workspace_id = $1 AND v.id = $2`,
    [workspaceId, datasetVersionId]
  );
  return rows[0] ? toDatasetVersionRecord(rows[0]) : null;
}

/** The newest version of a workspace's dataset, by slug. */
export async function dbGetLatestDatasetVersion(
  workspaceId: string,
  datasetSlug: string,
  run: typeof query = query
): Promise<DatasetVersionRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${DATASET_VERSION_COLUMNS}
     FROM octo.dataset_versions v
     JOIN octo.datasets d ON d.id = v.dataset_id
     WHERE v.workspace_id = $1 AND d.slug = $2
     ORDER BY v.version DESC
     LIMIT 1`,
    [workspaceId, datasetSlug]
  );
  return rows[0] ? toDatasetVersionRecord(rows[0]) : null;
}

/**
 * Lists snapshots for a workspace's dataset in ascending or descending
 * `snapshot_seq` order. Returns `null` if the dataset slug does not exist in
 * the workspace; gracefully synthesizes entries for legacy pre-M9 datasets.
 */
export async function dbListDatasetSnapshots(
  workspaceId: string,
  datasetSlug: string,
  order: 'asc' | 'desc' = 'asc',
  run: typeof query = query
): Promise<AnalyticsSnapshotRecord[] | null> {
  const dsRows = await run<{ id: string }>(
    `SELECT id FROM octo.datasets WHERE workspace_id = $1 AND slug = $2`,
    [workspaceId, datasetSlug]
  );
  const dataset = dsRows[0];
  if (!dataset) return null;

  const direction = order === 'desc' ? 'DESC' : 'ASC';
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
     FROM octo.analytics_snapshots s
     JOIN octo.datasets d ON d.id = s.dataset_id
     JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
     WHERE s.workspace_id = $1 AND s.dataset_id = $2
     ORDER BY s.snapshot_seq ${direction}`,
    [workspaceId, dataset.id]
  );
  if (rows.length > 0) return rows.map(toAnalyticsSnapshotRecord);

  // Legacy pre-M9 fallback: synthesize snapshot views from immutable versions.
  const versions = await run<Record<string, unknown>>(
    `SELECT v.id, v.workspace_id AS "workspaceId", v.dataset_id AS "datasetId",
            d.slug AS dataset, v.version, v.object_keys AS "objectKeys",
            v.row_count::double precision AS "rowCount",
            v.created_by AS "createdBy", v.created_at AS "createdAt"
     FROM octo.dataset_versions v
     JOIN octo.datasets d ON d.id = v.dataset_id
     WHERE v.workspace_id = $1 AND v.dataset_id = $2
     ORDER BY v.version ASC`,
    [workspaceId, dataset.id]
  );
  const synthesized: AnalyticsSnapshotRecord[] = versions.map((v, index) => {
    const keys = Array.isArray(v['objectKeys']) ? (v['objectKeys'] as unknown[]).map(String) : [];
    return {
      id: String(v['id']),
      workspaceId: String(v['workspaceId']),
      datasetId: String(v['datasetId']),
      dataset: String(v['dataset']),
      datasetVersionId: String(v['id']),
      version: Number(v['version']),
      snapshotSeq: index + 1,
      parentSnapshotId: index === 0 ? null : String(versions[index - 1]!['id']),
      operation: index === 0 ? 'register' : 'append',
      partKeys: keys,
      rowCount: Number(v['rowCount'] ?? 0),
      fileCount: keys.length,
      totalBytes: 0,
      createdBy: v['createdBy'] ? String(v['createdBy']) : null,
      createdAt: isoInstant(v['createdAt']),
    };
  });
  return order === 'desc' ? synthesized.reverse() : synthesized;
}

export async function dbGetDatasetSnapshotById(
  workspaceId: string,
  snapshotId: string,
  run: typeof query = query
): Promise<AnalyticsSnapshotRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
     FROM octo.analytics_snapshots s
     JOIN octo.datasets d ON d.id = s.dataset_id
     JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
     WHERE s.workspace_id = $1 AND s.id = $2`,
    [workspaceId, snapshotId]
  );
  return rows[0] ? toAnalyticsSnapshotRecord(rows[0]) : null;
}

export async function dbGetDatasetSnapshotBySeq(
  workspaceId: string,
  datasetSlug: string,
  snapshotSeq: number,
  run: typeof query = query
): Promise<AnalyticsSnapshotRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
     FROM octo.analytics_snapshots s
     JOIN octo.datasets d ON d.id = s.dataset_id
     JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
     WHERE s.workspace_id = $1 AND d.slug = $2 AND s.snapshot_seq = $3`,
    [workspaceId, datasetSlug, snapshotSeq]
  );
  return rows[0] ? toAnalyticsSnapshotRecord(rows[0]) : null;
}

export async function dbGetLatestDatasetSnapshot(
  workspaceId: string,
  datasetSlug: string,
  run: typeof query = query
): Promise<AnalyticsSnapshotRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
     FROM octo.analytics_snapshots s
     JOIN octo.datasets d ON d.id = s.dataset_id
     JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
     WHERE s.workspace_id = $1 AND d.slug = $2
     ORDER BY s.snapshot_seq DESC
     LIMIT 1`,
    [workspaceId, datasetSlug]
  );
  return rows[0] ? toAnalyticsSnapshotRecord(rows[0]) : null;
}

export async function dbGetLatestSnapshotForVersion(
  workspaceId: string,
  datasetVersionId: string,
  run: typeof query = query
): Promise<AnalyticsSnapshotRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
     FROM octo.analytics_snapshots s
     JOIN octo.datasets d ON d.id = s.dataset_id
     JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
     WHERE s.workspace_id = $1 AND s.dataset_version_id = $2
     ORDER BY s.snapshot_seq DESC
     LIMIT 1`,
    [workspaceId, datasetVersionId]
  );
  return rows[0] ? toAnalyticsSnapshotRecord(rows[0]) : null;
}

/**
 * Loads the latest snapshot for a dataset, backfilling legacy pre-M9 versions
 * inside a locked transaction if no snapshot rows exist yet.
 */
export async function dbGetOrBackfillLatestSnapshot(
  workspaceId: string,
  datasetSlug: string
): Promise<AnalyticsSnapshotRecord | null> {
  const existing = await dbGetLatestDatasetSnapshot(workspaceId, datasetSlug);
  if (existing) return existing;

  return withTransaction(async (tx) => {
    const dataset = (
      await tx.query(
        'SELECT id FROM octo.datasets WHERE workspace_id = $1 AND slug = $2 FOR UPDATE',
        [workspaceId, datasetSlug]
      )
    ).rows[0] as { id: string } | undefined;
    if (!dataset) return null;
    return loadOrBackfillLatestSnapshotTx(tx, workspaceId, dataset.id);
  });
}

/**
 * Atomically commits a compaction snapshot under `SELECT ... FOR UPDATE` on the
 * owning dataset row. Rejects with `{ status: 'conflict' }` if another writer
 * committed a snapshot while compaction was running.
 */
export async function dbCommitCompactionSnapshot(
  input: CompactionCommitInput
): Promise<CompactionCommitResult> {
  try {
    return await withTransaction(async (tx) => {
      const dataset = (
        await tx.query(
          'SELECT id FROM octo.datasets WHERE id = $1 AND workspace_id = $2 FOR UPDATE',
          [input.datasetId, input.workspaceId]
        )
      ).rows[0] as { id: string } | undefined;
      if (!dataset) return { status: 'conflict' as const };

      const current = (
        await tx.query(
          `SELECT id, snapshot_seq AS "snapshotSeq"
           FROM octo.analytics_snapshots
           WHERE workspace_id = $1 AND dataset_id = $2
           ORDER BY snapshot_seq DESC
           LIMIT 1`,
          [input.workspaceId, input.datasetId]
        )
      ).rows[0] as { id: string; snapshotSeq: number } | undefined;

      if (
        !current ||
        current.id !== input.expectedParentSnapshotId ||
        Number(current.snapshotSeq) !== input.expectedParentSnapshotSeq
      ) {
        return { status: 'conflict' as const };
      }

      const nextSeq = Number(current.snapshotSeq) + 1;
      const inserted = await tx.query(
        `INSERT INTO octo.analytics_snapshots
           (workspace_id, dataset_id, dataset_version_id, snapshot_seq, parent_snapshot_id,
            operation, part_keys, row_count, file_count, total_bytes, created_by)
         VALUES ($1, $2, $3, $4, $5, 'compact', $6::jsonb, $7, 1, $8, $9)
         RETURNING id`,
        [
          input.workspaceId,
          input.datasetId,
          input.datasetVersionId,
          nextSeq,
          current.id,
          JSON.stringify([input.partKey]),
          input.rowCount,
          input.totalBytes,
          input.createdBy,
        ]
      );
      const snapshotId = String((inserted.rows[0] as { id: string }).id);

      const snapRow = (
        await tx.query(
          `SELECT ${ANALYTICS_SNAPSHOT_COLUMNS}
           FROM octo.analytics_snapshots s
           JOIN octo.datasets d ON d.id = s.dataset_id
           JOIN octo.dataset_versions v ON v.id = s.dataset_version_id
           WHERE s.id = $1`,
          [snapshotId]
        )
      ).rows[0] as Record<string, unknown>;

      return { status: 'created' as const, snapshot: toAnalyticsSnapshotRecord(snapRow) };
    });
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return { status: 'conflict' };
    throw error;
  }
}

const WORKSPACE_SPEC_COLUMNS = 'id, slug, version, sql, params, created_at AS "createdAt"';

function toWorkspaceSpecRecord(row: Record<string, unknown>): WorkspaceSpecRecord {
  const slug = String(row['slug']);
  const version = Number(row['version']);
  return {
    id: String(row['id']),
    slug,
    version,
    specId: `ws:${slug}@${version}`,
    sql: String(row['sql']),
    params: (row['params'] ?? []) as SpecParam[],
    createdAt: isoInstant(row['createdAt']),
  };
}

/** Stores the next immutable version of a workspace spec. */
export async function dbCreateWorkspaceSpec(input: {
  workspaceId: string;
  createdBy: string;
  slug: string;
  sql: string;
  params: SpecParam[];
}): Promise<WorkspaceSpecRecord | null> {
  try {
    const rows = await query<Record<string, unknown>>(
      `INSERT INTO octo.analytics_specs (workspace_id, slug, version, sql, params, created_by)
       SELECT $1, $2, COALESCE(max(version), 0) + 1, $3, $4, $5
       FROM octo.analytics_specs WHERE workspace_id = $1 AND slug = $2
       RETURNING ${WORKSPACE_SPEC_COLUMNS}`,
      [input.workspaceId, input.slug, input.sql, JSON.stringify(input.params), input.createdBy]
    );
    return rows[0] ? toWorkspaceSpecRecord(rows[0]) : null;
  } catch (error) {
    // A concurrent writer took the same version number.
    if ((error as { code?: string }).code === '23505') return null;
    throw error;
  }
}

export async function dbGetWorkspaceSpec(
  workspaceId: string,
  slug: string,
  version: number,
  run: typeof query = query
): Promise<WorkspaceSpecRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${WORKSPACE_SPEC_COLUMNS} FROM octo.analytics_specs
     WHERE workspace_id = $1 AND slug = $2 AND version = $3`,
    [workspaceId, slug, version]
  );
  return rows[0] ? toWorkspaceSpecRecord(rows[0]) : null;
}

export async function dbListWorkspaceSpecs(workspaceId: string): Promise<WorkspaceSpecRecord[]> {
  const rows = await query<Record<string, unknown>>(
    `SELECT ${WORKSPACE_SPEC_COLUMNS} FROM octo.analytics_specs
     WHERE workspace_id = $1 ORDER BY slug, version DESC`,
    [workspaceId]
  );
  return rows.map(toWorkspaceSpecRecord);
}

const SCHEDULE_COLUMNS = `id, workspace_id AS "workspaceId", spec, dataset, params,
  every_minutes AS "everyMinutes", sink, enabled,
  last_dataset_version_id AS "lastDatasetVersionId", next_run_at AS "nextRunAt",
  created_by AS "createdBy", created_at AS "createdAt"`;

function toScheduleRecord(row: Record<string, unknown>): AnalyticsScheduleRecord {
  return {
    id: String(row['id']),
    workspaceId: String(row['workspaceId']),
    spec: String(row['spec']),
    dataset: String(row['dataset']),
    params: (row['params'] ?? {}) as AnalyticsScheduleRecord['params'],
    everyMinutes: Number(row['everyMinutes']),
    sink: row['sink'] as AnalyticsSink,
    enabled: Boolean(row['enabled']),
    lastDatasetVersionId: row['lastDatasetVersionId'] ? String(row['lastDatasetVersionId']) : null,
    nextRunAt: isoInstant(row['nextRunAt']),
    createdBy: row['createdBy'] ? String(row['createdBy']) : null,
    createdAt: isoInstant(row['createdAt']),
  };
}

export async function dbCreateAnalyticsSchedule(input: {
  workspaceId: string;
  createdBy: string;
  spec: string;
  dataset: string;
  params: Record<string, string | number | boolean>;
  everyMinutes: number;
  sink: AnalyticsSink;
}): Promise<AnalyticsScheduleRecord> {
  const rows = await query<Record<string, unknown>>(
    `INSERT INTO octo.analytics_schedules
       (workspace_id, spec, dataset, params, every_minutes, sink, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${SCHEDULE_COLUMNS}`,
    [
      input.workspaceId,
      input.spec,
      input.dataset,
      JSON.stringify(input.params),
      input.everyMinutes,
      JSON.stringify(input.sink),
      input.createdBy,
    ]
  );
  return toScheduleRecord(rows[0]!);
}

export async function dbListAnalyticsSchedules(workspaceId: string): Promise<AnalyticsScheduleRecord[]> {
  const rows = await query<Record<string, unknown>>(
    `SELECT ${SCHEDULE_COLUMNS} FROM octo.analytics_schedules WHERE workspace_id = $1 ORDER BY created_at`,
    [workspaceId]
  );
  return rows.map(toScheduleRecord);
}

export async function dbDeleteAnalyticsSchedule(workspaceId: string, id: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.analytics_schedules WHERE workspace_id = $1 AND id = $2 RETURNING id',
    [workspaceId, id]
  );
  return rows.length > 0;
}

/** Enabled schedules whose next run time has passed, across all workspaces. */
export async function dbListDueAnalyticsSchedules(limit = 50): Promise<AnalyticsScheduleRecord[]> {
  const rows = await queryService<Record<string, unknown>>(
    `SELECT ${SCHEDULE_COLUMNS} FROM octo.analytics_schedules
     WHERE enabled AND next_run_at <= now()
     ORDER BY next_run_at LIMIT $1`,
    [limit]
  );
  return rows.map(toScheduleRecord);
}

/** Moves a schedule's clock forward and records the dataset version it last ran on. */
export async function dbMarkAnalyticsScheduleRan(
  id: string,
  everyMinutes: number,
  datasetVersionId: string | null
): Promise<void> {
  await queryService(
    `UPDATE octo.analytics_schedules
     SET next_run_at = now() + make_interval(mins => $2),
         last_dataset_version_id = COALESCE($3::uuid, last_dataset_version_id)
     WHERE id = $1`,
    [id, everyMinutes, datasetVersionId]
  );
}

// 10b. Scheduled Postgres -> Parquet exports (`octo.analytics_exports`)

const EXPORT_COLUMNS = `
  id,
  workspace_id AS "workspaceId",
  dataset,
  source_schema AS "sourceSchema",
  source_table AS "sourceTable",
  watermark_column AS "watermarkColumn",
  last_watermark AS "lastWatermark",
  mode,
  every_minutes AS "everyMinutes",
  enabled,
  next_run_at AS "nextRunAt",
  last_run_at AS "lastRunAt",
  last_dataset_version_id AS "lastDatasetVersionId",
  last_row_count AS "lastRowCount",
  last_error AS "lastError",
  created_by AS "createdBy",
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function toAnalyticsExportRecord(row: Record<string, unknown>): AnalyticsExportRecord {
  return {
    id: String(row['id']),
    workspaceId: String(row['workspaceId']),
    dataset: String(row['dataset']),
    sourceSchema: String(row['sourceSchema']),
    sourceTable: String(row['sourceTable']),
    watermarkColumn: row['watermarkColumn'] ? String(row['watermarkColumn']) : null,
    lastWatermark: row['lastWatermark'] !== null && row['lastWatermark'] !== undefined ? String(row['lastWatermark']) : null,
    mode: String(row['mode']) as AnalyticsExportMode,
    everyMinutes: Number(row['everyMinutes']),
    enabled: Boolean(row['enabled']),
    nextRunAt: isoInstant(row['nextRunAt']),
    lastRunAt: row['lastRunAt'] ? isoInstant(row['lastRunAt']) : null,
    lastDatasetVersionId: row['lastDatasetVersionId'] ? String(row['lastDatasetVersionId']) : null,
    lastRowCount:
      row['lastRowCount'] !== null && row['lastRowCount'] !== undefined
        ? Number(row['lastRowCount'])
        : null,
    lastError: row['lastError'] ? String(row['lastError']) : null,
    createdBy: row['createdBy'] ? String(row['createdBy']) : null,
    createdAt: isoInstant(row['createdAt']),
    updatedAt: isoInstant(row['updatedAt']),
  };
}

export async function dbCreateAnalyticsExport(input: {
  workspaceId: string;
  createdBy: string;
  dataset: string;
  sourceSchema: string;
  sourceTable: string;
  watermarkColumn: string | null;
  mode: AnalyticsExportMode;
  everyMinutes: number;
}): Promise<AnalyticsExportRecord> {
  const rows = await query<Record<string, unknown>>(
    `INSERT INTO octo.analytics_exports
       (workspace_id, dataset, source_schema, source_table, watermark_column, mode, every_minutes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING ${EXPORT_COLUMNS}`,
    [
      input.workspaceId,
      input.dataset,
      input.sourceSchema,
      input.sourceTable,
      input.watermarkColumn,
      input.mode,
      input.everyMinutes,
      input.createdBy,
    ]
  );
  return toAnalyticsExportRecord(rows[0]!);
}

export async function dbListAnalyticsExports(workspaceId: string): Promise<AnalyticsExportRecord[]> {
  const rows = await query<Record<string, unknown>>(
    `SELECT ${EXPORT_COLUMNS}
     FROM octo.analytics_exports
     WHERE workspace_id = $1
     ORDER BY created_at`,
    [workspaceId]
  );
  return rows.map(toAnalyticsExportRecord);
}

export async function dbGetAnalyticsExport(
  workspaceId: string,
  exportId: string,
  run: typeof query = query
): Promise<AnalyticsExportRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${EXPORT_COLUMNS}
     FROM octo.analytics_exports
     WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, exportId]
  );
  return rows[0] ? toAnalyticsExportRecord(rows[0]) : null;
}

export async function dbDeleteAnalyticsExport(workspaceId: string, exportId: string): Promise<boolean> {
  const rows = await query<{ id: string }>(
    'DELETE FROM octo.analytics_exports WHERE workspace_id = $1 AND id = $2 RETURNING id',
    [workspaceId, exportId]
  );
  return rows.length > 0;
}

/** Enabled Postgres -> Parquet exports whose next run time has passed, across all workspaces. */
export async function dbListDueAnalyticsExports(limit = 50): Promise<AnalyticsExportRecord[]> {
  const rows = await queryService<Record<string, unknown>>(
    `SELECT ${EXPORT_COLUMNS}
     FROM octo.analytics_exports
     WHERE enabled AND next_run_at <= now()
     ORDER BY next_run_at
     LIMIT $1`,
    [limit]
  );
  return rows.map(toAnalyticsExportRecord);
}

/** Moves an export schedule's next_run_at forward when enqueued by the scheduler tick. */
export async function dbAdvanceAnalyticsExportSchedule(id: string, everyMinutes: number): Promise<void> {
  await queryService(
    `UPDATE octo.analytics_exports
     SET next_run_at = now() + make_interval(mins => $2),
         updated_at = now()
     WHERE id = $1`,
    [id, everyMinutes]
  );
}

/** Records the outcome of a completed or failed Postgres -> Parquet export run. */
export async function dbRecordAnalyticsExportOutcome(input: {
  id: string;
  workspaceId: string;
  lastWatermark?: string | null;
  lastDatasetVersionId?: string | null;
  lastRowCount?: number | null;
  lastError: string | null;
}): Promise<void> {
  await queryService(
    `UPDATE octo.analytics_exports
     SET last_run_at = now(),
         last_watermark = COALESCE($3, last_watermark),
         last_dataset_version_id = COALESCE($4::uuid, last_dataset_version_id),
         last_row_count = COALESCE($5, last_row_count),
         last_error = $6,
         updated_at = now()
     WHERE id = $1 AND workspace_id = $2`,
    [
      input.id,
      input.workspaceId,
      input.lastWatermark ?? null,
      input.lastDatasetVersionId ?? null,
      input.lastRowCount ?? null,
      input.lastError,
    ]
  );
}

export async function dbGetAnalyticsJob(workspaceId: string, jobId: string): Promise<DbJobRow | null> {
  const rows = await query<DbJobRow>(
    `SELECT ${JOB_COLUMNS} FROM octo.jobs
     WHERE id = $1 AND workspace_id = $2 AND job_type = 'analytics_query'`,
    [jobId, workspaceId]
  );
  return rows[0] ?? null;
}

export async function dbGetAnalyticsResult(
  workspaceId: string,
  resultId: string
): Promise<AnalyticsResultRecord | null> {
  const rows = await query<Record<string, unknown>>(
    `SELECT ${ANALYTICS_RESULT_COLUMNS} FROM octo.analytics_results
     WHERE id = $1 AND workspace_id = $2`,
    [resultId, workspaceId]
  );
  return rows[0] ? toAnalyticsResultRecord(rows[0]) : null;
}

export async function dbGetAnalyticsResultByJob(
  workspaceId: string,
  jobId: string,
  run: typeof query = query
): Promise<AnalyticsResultRecord | null> {
  const rows = await run<Record<string, unknown>>(
    `SELECT ${ANALYTICS_RESULT_COLUMNS} FROM octo.analytics_results
     WHERE job_id = $1 AND workspace_id = $2`,
    [jobId, workspaceId]
  );
  return rows[0] ? toAnalyticsResultRecord(rows[0]) : null;
}

/** Lists the workspace's logical datasets with their newest version. */
export async function dbListDatasets(workspaceId: string): Promise<DatasetSummary[]> {
  const rows = await query<{
    datasetId: string;
    dataset: string;
    name: string;
    latestVersionId: string;
    latestVersion: number;
    versionCount: number;
    rowCount: number;
    partCount: number;
    watermark: string | null;
    createdAt: string;
  }>(
    `SELECT d.id AS "datasetId", d.slug AS dataset, d.name,
            v.id AS "latestVersionId", v.version AS "latestVersion",
            (SELECT count(*) FROM octo.dataset_versions x WHERE x.dataset_id = d.id)::int AS "versionCount",
            COALESCE(s.row_count, v.row_count)::double precision AS "rowCount",
            COALESCE(s.file_count, cardinality(v.object_keys)) AS "partCount",
            v.watermark,
            v.created_at AS "createdAt"
     FROM octo.datasets d
     JOIN LATERAL (
       SELECT * FROM octo.dataset_versions v
       WHERE v.dataset_id = d.id
       ORDER BY v.version DESC
       LIMIT 1
     ) v ON true
     LEFT JOIN LATERAL (
       SELECT row_count, file_count FROM octo.analytics_snapshots s
       WHERE s.dataset_id = d.id
       ORDER BY s.snapshot_seq DESC
       LIMIT 1
     ) s ON true
     WHERE d.workspace_id = $1
     ORDER BY d.slug`,
    [workspaceId]
  );
  return rows.map((row) => ({
    datasetId: row.datasetId,
    dataset: row.dataset,
    name: row.name,
    latestVersionId: row.latestVersionId,
    latestVersion: Number(row.latestVersion),
    versionCount: Number(row.versionCount),
    rowCount: Number(row.rowCount ?? 0),
    partCount: Number(row.partCount ?? 0),
    watermark: row.watermark === null || row.watermark === undefined ? null : String(row.watermark),
    createdAt: isoInstant(row.createdAt),
  }));
}

/** Lists the workspace's analytics_query jobs, newest first, with their artifact. */
export async function dbListAnalyticsRuns(
  workspaceId: string,
  limit = 20
): Promise<AnalyticsRunSummary[]> {
  const rows = await query<{
    jobId: string;
    state: string;
    errorCode: string | null;
    errorSummary: string | null;
    datasetVersionId: string | null;
    querySpec: string | null;
    resultId: string | null;
    rowCount: number | null;
    contentHash: string | null;
    engineVersion: string | null;
    createdAt: string;
    completedAt: string | null;
  }>(
    `SELECT j.id AS "jobId", j.state,
            j.error_code AS "errorCode", j.error_summary AS "errorSummary",
            j.payload->>'datasetVersionId' AS "datasetVersionId",
            j.payload->>'querySpec' AS "querySpec",
            r.id AS "resultId",
            r.row_count::double precision AS "rowCount",
            r.content_hash AS "contentHash",
            r.engine_version AS "engineVersion",
            j.created_at AS "createdAt", j.completed_at AS "completedAt"
     FROM octo.jobs j
     LEFT JOIN octo.analytics_results r ON r.job_id = j.id
     WHERE j.workspace_id = $1 AND j.job_type = 'analytics_query'
     ORDER BY j.created_at DESC
     LIMIT $2`,
    [workspaceId, limit]
  );
  return rows.map((row) => ({
    jobId: row.jobId,
    state: row.state,
    errorCode: row.errorCode ?? null,
    errorSummary: row.errorSummary ?? null,
    datasetVersionId: row.datasetVersionId ?? null,
    querySpec: row.querySpec ?? null,
    resultId: row.resultId ?? null,
    rowCount: row.rowCount === null || row.rowCount === undefined ? null : Number(row.rowCount),
    contentHash: row.contentHash ?? null,
    engineVersion: row.engineVersion ?? null,
    createdAt: isoInstant(row.createdAt),
    completedAt:
      row.completedAt === null || row.completedAt === undefined ? null : isoInstant(row.completedAt),
  }));
}

/**
 * Records one result artifact per job. The unique constraint on `job_id` makes a
 * retry converge on the same row instead of registering a second artifact.
 */
export async function dbRegisterAnalyticsResult(input: {
  workspaceId: string;
  datasetVersionId: string;
  jobId: string;
  resultId: string;
  querySpec: string;
  objectKey: string;
  rowCount: number;
  contentHash: string;
  engineVersion: string;
}): Promise<AnalyticsResultRecord> {
  await queryService(
    `INSERT INTO octo.analytics_results
       (id, workspace_id, dataset_version_id, job_id, query_spec, object_key,
        row_count, content_hash, engine_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (job_id) DO NOTHING`,
    [
      input.resultId,
      input.workspaceId,
      input.datasetVersionId,
      input.jobId,
      input.querySpec,
      input.objectKey,
      input.rowCount,
      input.contentHash,
      input.engineVersion,
    ]
  );

  const existing = await dbGetAnalyticsResultByJob(input.workspaceId, input.jobId, queryService);
  if (!existing) throw new Error('RESULT_REGISTRATION_FAILED');
  return existing;
}


export type PhoenixResourceKind =
  | 'dataset'
  | 'version'
  | 'example'
  | 'experiment'
  | 'run'
  | 'prompt'
  | 'prompt_version';

/** Records which workspace made each Phoenix dataset, version, experiment, run, prompt or prompt version. */
export async function dbRecordPhoenixResources(
  workspaceId: string,
  resources: Array<{ kind: PhoenixResourceKind; id: string }>
): Promise<void> {
  // A dataset read can list thousands of examples; keep each statement well under
  // Postgres's 65535-parameter limit.
  for (let start = 0; start < resources.length; start += 5000) {
    const values: string[] = [];
    const params: unknown[] = [workspaceId];
    for (const resource of resources.slice(start, start + 5000)) {
      params.push(resource.kind, resource.id);
      values.push(`($${params.length - 1}, $${params.length}, $1)`);
    }
    await query(
      `INSERT INTO octo.phoenix_resources (kind, phoenix_id, workspace_id)
       VALUES ${values.join(', ')}
       ON CONFLICT (kind, phoenix_id) DO NOTHING`,
      params
    );
  }
}

/** Removes a Phoenix ownership record when a workspace deletes a resource (e.g. a prompt). */
export async function dbDeletePhoenixResource(
  workspaceId: string,
  kind: PhoenixResourceKind,
  phoenixId: string
): Promise<void> {
  await query(
    `DELETE FROM octo.phoenix_resources
     WHERE workspace_id = $1 AND kind = $2 AND phoenix_id = $3`,
    [workspaceId, kind, phoenixId]
  );
}

/** True when this workspace made the Phoenix resource. Anyone else's id is not theirs to read. */
export async function dbPhoenixResourceOwned(
  workspaceId: string,
  kind: PhoenixResourceKind,
  phoenixId: string
): Promise<boolean> {
  const rows = await query<{ one: number }>(
    `SELECT 1 AS one FROM octo.phoenix_resources
     WHERE workspace_id = $1 AND kind = $2 AND phoenix_id = $3`,
    [workspaceId, kind, phoenixId]
  );
  return rows.length > 0;
}

/** Phoenix ids this workspace made, of one kind. */
export async function dbListPhoenixResourceIds(workspaceId: string, kind: PhoenixResourceKind): Promise<string[]> {
  const rows = await query<{ phoenixId: string }>(
    `SELECT phoenix_id AS "phoenixId" FROM octo.phoenix_resources
     WHERE workspace_id = $1 AND kind = $2
     ORDER BY created_at`,
    [workspaceId, kind]
  );
  return rows.map((row) => row.phoenixId);
}
