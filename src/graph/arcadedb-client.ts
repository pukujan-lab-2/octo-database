/**
 * ArcadeDB graph client (Slice M2 — replaces FalkorDB).
 *
 * This module is the single grep-able boundary that talks to ArcadeDB over its
 * HTTP/JSON API using Node 22 native `fetch` (zero native driver dependencies).
 *
 * Engine-level multi-tenancy:
 *   1. Database names are strictly derived server-side from an authenticated
 *      workspace UUID and validated namespace slug:
 *        `octo_ws_<workspace_uuid_hex>__<namespace>`
 *      Callers never supply raw ArcadeDB database names.
 *   2. Every provisioned (workspace, namespace) database gets dedicated
 *      least-privilege engine credentials:
 *        - `<db>_ro` in ArcadeDB's `readonly` group scoped strictly to `<db>`
 *        - `<db>_rw` in ArcadeDB's `admin` group scoped strictly to `<db>`
 *      Passwords are stored AES-256-GCM encrypted in Postgres
 *      (`octo.workspace_graph_namespaces`, under RLS + `tenant_scope_fence`).
 *   3. Reads (`roQuery`, `getSchema`) authenticate as `_ro` and call ArcadeDB's
 *      read-only `/api/v1/query/<db>` endpoint, backed by a static read-only
 *      statement guard at the Octo layer.
 *   4. Writes (`execute`, `upsert`) authenticate as `_rw` and call
 *      `/api/v1/command/<db>`, and refuse the reserved `ledger` namespace so
 *      `POST /api/graph/project` owns `ledger` exclusively without ever
 *      interfering with app-owned namespaces.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret } from '../lib/mfa';
import type {
  GraphLanguage,
  GraphNamespaceRecord,
  GraphNamespaceStore,
  GraphSchemaIndex,
  GraphSchemaProperty,
  GraphSchemaResult,
  GraphSchemaType,
  GraphUpsertEdge,
  GraphUpsertNode,
  GraphUpsertResult,
} from '../types/graph';

export const LEDGER_NAMESPACE = 'ledger';
export const DEFAULT_APP_NAMESPACE = 'default';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAMESPACE_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PROPERTY_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const MAX_QUERY_TIMEOUT_MS = 30_000;
const GRAPH_NAME_PREFIX = 'octo_ws_';

export type GraphErrorCode =
  | 'INVALID_WORKSPACE_ID'
  | 'INVALID_NAMESPACE'
  | 'INVALID_LANGUAGE'
  | 'RESERVED_NAMESPACE'
  | 'READ_ONLY_VIOLATION'
  | 'INVALID_UPSERT_PAYLOAD'
  | 'ENGINE_ERROR';

export class GraphError extends Error {
  constructor(
    public readonly code: GraphErrorCode,
    message: string,
    public readonly statusCode?: number
  ) {
    super(`${code}: ${message}`);
    this.name = 'GraphError';
  }
}

export interface GraphConfig {
  /** Base HTTP(S) URL of ArcadeDB without embedded credentials, e.g. `http://octo-graph:2480`. */
  baseUrl: string;
  /** Server root username used only for database/user lifecycle administration. */
  rootUser: string;
  /** Server root password used only for database/user lifecycle administration. */
  rootPassword: string;
  /** Wall-clock ceiling for one mediated query or command. */
  queryTimeoutMs: number;
  /** Ceiling for admin/control-plane HTTP calls. */
  connectTimeoutMs: number;
}

export interface GraphQueryResult {
  /** One object per returned row. */
  rows: Array<Record<string, unknown>>;
  /** Engine metadata for provenance. */
  metadata: string[];
}

export type GraphParam =
  | string
  | number
  | boolean
  | null
  | Array<string | number | boolean | null>;

export type GraphWriteParam =
  | null
  | string
  | number
  | boolean
  | GraphWriteParam[]
  | { [key: string]: GraphWriteParam };

export interface GraphQueryOptions {
  namespace?: string;
  language?: GraphLanguage;
  timeoutMs?: number;
}

export interface GraphExecuteOptions extends GraphQueryOptions {
  /** Internal escape hatch used only by the epistemic ledger projector. */
  allowReservedLedger?: boolean;
}

export interface GraphClientDeps {
  store?: GraphNamespaceStore;
  fetchImpl?: typeof fetch;
}

interface ProvisionedCredentials {
  dbName: string;
  roUser: string;
  roPassword: string;
  rwUser: string;
  rwPassword: string;
}

/**
 * Loads ArcadeDB configuration from the environment.
 * Returns null when `OCTO_GRAPH_URL` is unset so callers report a clean `503 GRAPH_NOT_CONFIGURED`.
 */
export function loadGraphConfigFromEnv(): GraphConfig | null {
  const raw = process.env['OCTO_GRAPH_URL']?.trim();
  if (!raw) return null;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('INVALID_GRAPH_URL: OCTO_GRAPH_URL must be a valid http(s) URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_GRAPH_URL: OCTO_GRAPH_URL must use http:// or https:// for ArcadeDB');
  }

  const rootUser = parsed.username
    ? decodeURIComponent(parsed.username)
    : (process.env['OCTO_GRAPH_USER'] ?? 'root');
  const rootPassword = parsed.password
    ? decodeURIComponent(parsed.password)
    : (process.env['OCTO_GRAPH_PASSWORD'] ?? process.env['ARCADEDB_ROOT_PASSWORD'] ?? '');

  const pathname = parsed.pathname.replace(/\/+$/, '');
  const baseUrl = `${parsed.protocol}//${parsed.host}${pathname}`;

  return {
    baseUrl,
    rootUser,
    rootPassword,
    queryTimeoutMs: Number(process.env['OCTO_GRAPH_QUERY_TIMEOUT_MS'] ?? DEFAULT_QUERY_TIMEOUT_MS),
    connectTimeoutMs: Number(process.env['OCTO_GRAPH_CONNECT_TIMEOUT_MS'] ?? DEFAULT_CONNECT_TIMEOUT_MS),
  };
}

/** Validates a workspace UUID before any engine interaction. */
export function validateWorkspaceId(workspaceId: string): string {
  if (!UUID_PATTERN.test(workspaceId)) {
    throw new GraphError('INVALID_WORKSPACE_ID', 'a graph database name is derived from a workspace UUID');
  }
  return workspaceId.toLowerCase();
}

/** Validates a graph namespace slug (`^[a-z][a-z0-9_]{0,31}$`). */
export function validateNamespace(namespace: string): string {
  if (typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace)) {
    throw new GraphError(
      'INVALID_NAMESPACE',
      'namespace must start with a lowercase letter and contain 1-32 lowercase letters, digits, or underscores'
    );
  }
  return namespace;
}

/** Validates a query language. */
export function validateGraphLanguage(language: unknown): GraphLanguage {
  if (language === 'cypher' || language === 'sql' || language === 'gremlin') {
    return language;
  }
  throw new GraphError('INVALID_LANGUAGE', "language must be one of 'cypher', 'sql', or 'gremlin'");
}

/**
 * Derives the ArcadeDB database name strictly from an authenticated workspace UUID
 * and validated namespace slug: `octo_ws_<uuid_hex>__<namespace>`.
 */
export function arcadeDbName(workspaceId: string, namespace = LEDGER_NAMESPACE): string {
  const normalizedWs = validateWorkspaceId(workspaceId);
  const normalizedNs = validateNamespace(namespace);
  return `${GRAPH_NAME_PREFIX}${normalizedWs.replace(/-/g, '')}__${normalizedNs}`;
}

/** Maps Octo API language names to ArcadeDB HTTP API language identifiers. */
function toArcadeLanguage(language: GraphLanguage): string {
  if (language === 'cypher') return 'opencypher';
  return language;
}

/**
 * Strips quoted string literals and comments so keyword checks never match string content.
 *
 * Single left-to-right pass: a quote character always opens a literal, so comment
 * markers inside strings (`'http://x'`, `'--'`, `'/*'`) can never swallow a trailing
 * mutating keyword the way order-sensitive regexes did. An unterminated literal keeps
 * its raw tail visible so hidden keywords still trip the guard.
 *
 * Comment syntax follows each engine's grammar: `--` is a line comment only in SQL;
 * in Cypher it is the anonymous undirected relationship pattern (`MATCH (a)--(b)`) and
 * in Gremlin-Groovy the decrement operator, so stripping it there would hide live
 * keywords from the guard. Slash-slash line comments and slash-star block comments
 * are comments in all three languages.
 */
function stripLiteralsAndComments(statement: string, language: GraphLanguage): string {
  const n = statement.length;
  let out = '';
  let i = 0;
  while (i < n) {
    const ch = statement[i] as string;
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (statement[j] === '\\') {
          j += 2;
          continue;
        }
        if (statement[j] === ch) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (!closed) {
        out += statement.slice(i);
        return out;
      }
      out += ch + ch;
      i = j;
      continue;
    }
    if (ch === '/' && statement[i + 1] === '*') {
      const end = statement.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (
      (ch === '/' && statement[i + 1] === '/') ||
      (language === 'sql' && ch === '-' && statement[i + 1] === '-')
    ) {
      const end = statement.indexOf('\n', i);
      i = end === -1 ? n : end;
      out += ' ';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Static defense-in-depth guard detecting mutating statements before hitting ArcadeDB.
 * ArcadeDB also enforces read-only at `/api/v1/query/<db>` and via the `_ro` user's
 * `readonly` security group.
 */
export function isMutatingGraphQuery(language: GraphLanguage, statement: string): boolean {
  const cleaned = stripLiteralsAndComments(statement, language);
  if (language === 'cypher') {
    return /\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|DROP|ALTER|LOAD\s+CSV|CALL\s+dbms\.security)\b/i.test(cleaned);
  }
  if (language === 'sql') {
    return /\b(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|IMPORT|EXPORT|GRANT|REVOKE|MOVE|REBUILD|BEGIN|COMMIT|ROLLBACK)\b/i.test(
      cleaned
    );
  }
  // gremlin
  return /\.\s*(addV|addE|drop|property)\s*\(/i.test(cleaned);
}

/** Throws `READ_ONLY_VIOLATION` when a mutating statement is sent to the read-only path. */
export function assertReadOnlyQuery(language: GraphLanguage, statement: string): void {
  if (isMutatingGraphQuery(language, statement)) {
    throw new GraphError(
      'READ_ONLY_VIOLATION',
      'Mutating statements are forbidden on the read-only query endpoint; use POST /api/graph/execute instead.'
    );
  }
}

function basicAuthHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

function fallbackKey(rootPassword: string): Buffer {
  const seed = process.env['OCTO_SESSION_SECRET'] || rootPassword || 'octo-graph-local-dev-key';
  return createHash('sha256').update(`octo-graph:${seed}`).digest();
}

function sealGraphPassword(plaintext: string, rootPassword: string): string {
  if (process.env['OCTO_MFA_SECRET']) {
    return encryptSecret(plaintext);
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', fallbackKey(rootPassword), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join('.');
}

function unsealGraphPassword(blob: string, rootPassword: string): string {
  if (process.env['OCTO_MFA_SECRET']) {
    try {
      return decryptSecret(blob);
    } catch {
      // Fall through to fallback key in case a local dev row was sealed before OCTO_MFA_SECRET was set.
    }
  }
  const [iv, tag, ciphertext] = blob.split('.');
  if (!iv || !tag || !ciphertext) {
    throw new GraphError('ENGINE_ERROR', 'Stored graph credential envelope is malformed');
  }
  const decipher = createDecipheriv('aes-256-gcm', fallbackKey(rootPassword), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function flattenPropertyValue(value: unknown): string | number | boolean | null | Array<string | number | boolean | null> {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item === null || item === undefined) return null;
      if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') return item;
      if (item instanceof Date) return item.toISOString();
      return JSON.stringify(item);
    });
  }
  return JSON.stringify(value);
}

function validateIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw new GraphError(
      'INVALID_UPSERT_PAYLOAD',
      `${field} must match ^[A-Za-z][A-Za-z0-9_]{0,63}$`
    );
  }
  return value;
}

function validatePropertyKey(key: string): string {
  if (!PROPERTY_KEY_PATTERN.test(key)) {
    throw new GraphError(
      'INVALID_UPSERT_PAYLOAD',
      `property name '${key}' must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$`
    );
  }
  return key;
}

function validateKeyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new GraphError('INVALID_UPSERT_PAYLOAD', `${field} must be a non-empty string`);
  }
  return value;
}

function isDatabaseMissingMessage(message: string): boolean {
  return /database .* does not exist|cannot open database|not found/i.test(message);
}

function isSecurityOrReadOnlyMessage(status: number, message: string): boolean {
  if (status === 401 || status === 403) return true;
  return /not idempotent|read.?only|cannot execute.*query|permission|security|not allowed|unauthorized|forbidden/i.test(
    message
  );
}

function extractArcadeErrorMessage(status: number, rawBody: string): string {
  if (!rawBody) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(rawBody) as { error?: string; detail?: string; exception?: string };
    const parts = [parsed.error, parsed.detail, parsed.exception].filter(Boolean);
    return parts.length > 0 ? parts.join(': ') : rawBody;
  } catch {
    return rawBody;
  }
}

export class ArcadeDbClient {
  private readonly fetchImpl: typeof fetch;
  private readonly store?: GraphNamespaceStore;
  private readonly credentialsCache = new Map<string, ProvisionedCredentials>();
  private readonly provisioningInFlight = new Map<string, Promise<ProvisionedCredentials>>();

  constructor(
    private readonly config: GraphConfig,
    deps: GraphClientDeps = {}
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.store = deps.store;
  }

  private effectiveTimeout(requested?: number): number {
    if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
      return Math.min(Math.floor(requested), MAX_QUERY_TIMEOUT_MS);
    }
    return this.config.queryTimeoutMs;
  }

  private async httpRequest(
    method: string,
    path: string,
    auth: { user: string; password: string },
    body?: unknown,
    timeoutMs = this.config.connectTimeoutMs
  ): Promise<{ status: number; ok: boolean; rawBody: string; json: Record<string, unknown> | null }> {
    const response = await this.fetchImpl(`${this.config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: basicAuthHeader(auth.user, auth.password),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawBody = await response.text();
    let json: Record<string, unknown> | null = null;
    if (rawBody) {
      try {
        json = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        json = null;
      }
    }
    return { status: response.status, ok: response.ok, rawBody, json };
  }

  private rootAuth() {
    return { user: this.config.rootUser, password: this.config.rootPassword };
  }

  /** Checks whether an ArcadeDB database exists on the engine. */
  async databaseExists(dbName: string): Promise<boolean> {
    const res = await this.httpRequest(
      'GET',
      `/api/v1/exists/${encodeURIComponent(dbName)}`,
      this.rootAuth()
    );
    if (!res.ok) {
      throw new GraphError('ENGINE_ERROR', extractArcadeErrorMessage(res.status, res.rawBody), res.status);
    }
    return res.json?.['result'] === true;
  }

  /** Creates an ArcadeDB database idempotently (root admin call). */
  private async createDatabase(dbName: string): Promise<void> {
    const exists = await this.databaseExists(dbName);
    if (exists) return;

    const res = await this.httpRequest('POST', '/api/v1/server', this.rootAuth(), {
      command: `create database ${dbName}`,
    });
    if (!res.ok) {
      const msg = extractArcadeErrorMessage(res.status, res.rawBody);
      if (/already exists/i.test(msg)) return;
      throw new GraphError('ENGINE_ERROR', `Failed to create database ${dbName}: ${msg}`, res.status);
    }
  }

  /** Creates or updates a scoped ArcadeDB server user pinned strictly to one database. */
  private async upsertEngineUser(
    username: string,
    password: string,
    dbName: string,
    groups: string[]
  ): Promise<void> {
    const payload = {
      name: username,
      password,
      databases: {
        [dbName]: groups,
      },
    };

    const created = await this.httpRequest('POST', '/api/v1/server/users', this.rootAuth(), payload);
    if (created.ok) return;

    // ArcadeDB may return 409, 403, 400, or 500 when the user already exists
    // (for example, when re-creating the `ledger` database during a rebuild).
    // Try PUT update first, then delete+recreate, and finally verify whether
    // the existing user already authenticates against this database.
    const updated = await this.httpRequest(
      'PUT',
      `/api/v1/server/users/${encodeURIComponent(username)}`,
      this.rootAuth(),
      payload
    );
    if (updated.ok) return;

    await this.deleteEngineUser(username);
    const recreated = await this.httpRequest('POST', '/api/v1/server/users', this.rootAuth(), payload);
    if (recreated.ok) return;

    // If the user still exists with identical credentials and DB grant, verify
    // it can authenticate directly against the target database before failing.
    const probe = await this.httpRequest(
      'POST',
      `/api/v1/query/${encodeURIComponent(dbName)}`,
      { user: username, password },
      { language: 'sql', command: 'SELECT 1 AS ok' }
    );
    if (probe.ok) return;

    const createMsg = extractArcadeErrorMessage(created.status, created.rawBody);
    const recreateMsg = extractArcadeErrorMessage(recreated.status, recreated.rawBody);
    throw new GraphError(
      'ENGINE_ERROR',
      `Failed to provision graph user ${username} (create: ${createMsg}; recreate: ${recreateMsg})`,
      recreated.status
    );
  }

  /** Best-effort deletion of a scoped ArcadeDB user during teardown or re-provisioning. */
  private async deleteEngineUser(username: string): Promise<void> {
    const res = await this.httpRequest(
      'DELETE',
      `/api/v1/server/users/${encodeURIComponent(username)}`,
      this.rootAuth()
    );
    if (res.ok || res.status === 404) return;
    await this.httpRequest('POST', '/api/v1/server', this.rootAuth(), {
      command: `drop user ${username}`,
    });
  }

  /**
   * Ensures a `(workspaceId, namespace)` database and its `_ro` / `_rw` users exist
   * in both ArcadeDB and the Postgres catalog. Idempotent and concurrency-safe.
   */
  async ensureNamespaceProvisioned(
    workspaceId: string,
    namespace: string
  ): Promise<ProvisionedCredentials> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const normalizedNs = validateNamespace(namespace);
    const dbName = arcadeDbName(normalizedWs, normalizedNs);

    const cached = this.credentialsCache.get(dbName);
    if (cached) return cached;

    const inflight = this.provisioningInFlight.get(dbName);
    if (inflight) return inflight;

    const promise = (async (): Promise<ProvisionedCredentials> => {
      const existing: GraphNamespaceRecord | null = this.store
        ? await this.store.getNamespace(normalizedWs, normalizedNs)
        : null;

      const roUser = existing?.roUser ?? `${dbName}_ro`;
      const rwUser = existing?.rwUser ?? `${dbName}_rw`;
      const roPassword = existing
        ? unsealGraphPassword(existing.roPasswordEnc, this.config.rootPassword)
        : randomBytes(24).toString('hex');
      const rwPassword = existing
        ? unsealGraphPassword(existing.rwPasswordEnc, this.config.rootPassword)
        : randomBytes(24).toString('hex');

      const dbAlreadyExists = await this.databaseExists(dbName);
      if (!dbAlreadyExists) {
        await this.createDatabase(dbName);
      }

      // Ensure both least-privilege users exist when first provisioning or self-healing.
      if (!existing || !dbAlreadyExists) {
        await this.upsertEngineUser(roUser, roPassword, dbName, ['readonly']);
        await this.upsertEngineUser(rwUser, rwPassword, dbName, ['admin']);
      }

      if (!existing && this.store) {
        await this.store.upsertNamespace({
          workspaceId: normalizedWs,
          namespace: normalizedNs,
          dbName,
          roUser,
          roPasswordEnc: sealGraphPassword(roPassword, this.config.rootPassword),
          rwUser,
          rwPasswordEnc: sealGraphPassword(rwPassword, this.config.rootPassword),
        });
      }

      const creds: ProvisionedCredentials = { dbName, roUser, roPassword, rwUser, rwPassword };
      this.credentialsCache.set(dbName, creds);
      return creds;
    })().finally(() => {
      this.provisioningInFlight.delete(dbName);
    });

    this.provisioningInFlight.set(dbName, promise);
    return promise;
  }

  /**
   * Resolves read-only credentials for an already-provisioned namespace without
   * creating a new database. Returns null if the namespace has not been provisioned.
   */
  private async resolveReadCredentials(
    workspaceId: string,
    namespace: string
  ): Promise<ProvisionedCredentials | null> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const normalizedNs = validateNamespace(namespace);
    const dbName = arcadeDbName(normalizedWs, normalizedNs);

    const cached = this.credentialsCache.get(dbName);
    if (cached) return cached;

    if (this.store) {
      const existing = await this.store.getNamespace(normalizedWs, normalizedNs);
      if (!existing) return null;

      // Verify the DB exists in ArcadeDB (handles post-delete or container-reset reads cleanly).
      const exists = await this.databaseExists(dbName);
      if (!exists) return null;

      const creds: ProvisionedCredentials = {
        dbName,
        roUser: existing.roUser,
        roPassword: unsealGraphPassword(existing.roPasswordEnc, this.config.rootPassword),
        rwUser: existing.rwUser,
        rwPassword: unsealGraphPassword(existing.rwPasswordEnc, this.config.rootPassword),
      };
      this.credentialsCache.set(dbName, creds);
      return creds;
    }

    // Store-less mode (unit tests): check DB existence directly.
    const exists = await this.databaseExists(dbName);
    if (!exists) return null;
    return this.ensureNamespaceProvisioned(normalizedWs, normalizedNs);
  }

  /**
   * Runs a read-only query against one workspace's namespace using its `_ro` user
   * and ArcadeDB's read-only `/api/v1/query/<db>` endpoint.
   *
   * An unprovisioned namespace reads as empty (`{ rows: [], metadata: [] }`) without
   * creating a database.
   */
  async roQuery(
    workspaceId: string,
    statement: string,
    params?: Record<string, GraphParam>,
    options: GraphQueryOptions = {}
  ): Promise<GraphQueryResult> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const namespace = validateNamespace(options.namespace ?? LEDGER_NAMESPACE);
    const language = validateGraphLanguage(options.language ?? 'cypher');

    assertReadOnlyQuery(language, statement);

    const creds = await this.resolveReadCredentials(normalizedWs, namespace);
    if (!creds) {
      return { rows: [], metadata: [] };
    }

    const body: Record<string, unknown> = {
      language: toArcadeLanguage(language),
      command: statement,
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    };

    const res = await this.httpRequest(
      'POST',
      `/api/v1/query/${encodeURIComponent(creds.dbName)}`,
      { user: creds.roUser, password: creds.roPassword },
      body,
      this.effectiveTimeout(options.timeoutMs)
    );

    if (!res.ok) {
      const msg = extractArcadeErrorMessage(res.status, res.rawBody);
      if (isDatabaseMissingMessage(msg)) {
        this.credentialsCache.delete(creds.dbName);
        return { rows: [], metadata: [] };
      }
      if (isSecurityOrReadOnlyMessage(res.status, msg)) {
        throw new GraphError('READ_ONLY_VIOLATION', msg, res.status);
      }
      throw new GraphError('ENGINE_ERROR', msg, res.status);
    }

    const rawResult = res.json?.['result'];
    const rows = Array.isArray(rawResult) ? (rawResult as Array<Record<string, unknown>>) : [];
    const metadata: string[] = [];
    if (typeof res.json?.['version'] === 'string') {
      metadata.push(`engine: arcadedb ${res.json['version']}`);
    }
    metadata.push(`namespace: ${namespace}`, `language: ${language}`);
    return { rows, metadata };
  }

  /**
   * Executes a read-write Cypher, SQL, or Gremlin command or schema DDL against an
   * app-owned namespace using its `_rw` user via `/api/v1/command/<db>`.
   * Refuses the reserved `ledger` namespace unless called internally by the projector.
   */
  async execute(
    workspaceId: string,
    command: string,
    params?: Record<string, unknown>,
    options: GraphExecuteOptions = {}
  ): Promise<GraphQueryResult> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const namespace = validateNamespace(options.namespace ?? DEFAULT_APP_NAMESPACE);
    const language = validateGraphLanguage(options.language ?? 'cypher');

    if (namespace === LEDGER_NAMESPACE && !options.allowReservedLedger) {
      throw new GraphError(
        'RESERVED_NAMESPACE',
        "The 'ledger' namespace is reserved and managed by project_graph (POST /api/graph/project) and cannot be mutated directly. Use an app-owned namespace such as 'default' or 'code'."
      );
    }

    const creds = await this.ensureNamespaceProvisioned(normalizedWs, namespace);
    const body: Record<string, unknown> = {
      language: toArcadeLanguage(language),
      command,
      ...(params && Object.keys(params).length > 0 ? { params } : {}),
    };

    const runCommand = async (activeCreds: ProvisionedCredentials) =>
      this.httpRequest(
        'POST',
        `/api/v1/command/${encodeURIComponent(activeCreds.dbName)}`,
        { user: activeCreds.rwUser, password: activeCreds.rwPassword },
        body,
        this.effectiveTimeout(options.timeoutMs)
      );

    let res = await runCommand(creds);
    if (!res.ok) {
      const msg = extractArcadeErrorMessage(res.status, res.rawBody);
      // If cached credentials went stale (e.g. DB dropped or container restarted), self-heal once.
      if (isDatabaseMissingMessage(msg) || res.status === 401) {
        this.credentialsCache.delete(creds.dbName);
        const refreshed = await this.ensureNamespaceProvisioned(normalizedWs, namespace);
        res = await runCommand(refreshed);
      }
    }

    if (!res.ok) {
      const msg = extractArcadeErrorMessage(res.status, res.rawBody);
      throw new GraphError('ENGINE_ERROR', msg, res.status);
    }

    const rawResult = res.json?.['result'];
    const rows = Array.isArray(rawResult) ? (rawResult as Array<Record<string, unknown>>) : [];
    const metadata: string[] = [];
    if (typeof res.json?.['version'] === 'string') {
      metadata.push(`engine: arcadedb ${res.json['version']}`);
    }
    metadata.push(`namespace: ${namespace}`, `language: ${language}`);
    return { rows, metadata };
  }

  /**
   * Internal write helper for the epistemic ledger projector. Always targets the
   * reserved `ledger` namespace so app-owned namespaces are never touched.
   */
  async rwQuery(
    workspaceId: string,
    command: string,
    params?: Record<string, unknown>,
    options: { language?: GraphLanguage; timeoutMs?: number } = {}
  ): Promise<void> {
    await this.execute(workspaceId, command, params, {
      namespace: LEDGER_NAMESPACE,
      language: options.language ?? 'cypher',
      timeoutMs: options.timeoutMs,
      allowReservedLedger: true,
    });
  }

  /**
   * Structured idempotent batch upsert of nodes and direct typed edges.
   * Auto-creates vertex types, `key` STRING properties, unique `key` indexes, and
   * edge types before merging vertices and edges with parameterized OpenCypher.
   */
  async upsert(
    workspaceId: string,
    input: {
      namespace?: string;
      nodes?: GraphUpsertNode[];
      edges?: GraphUpsertEdge[];
    }
  ): Promise<GraphUpsertResult> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const namespace = validateNamespace(input.namespace ?? DEFAULT_APP_NAMESPACE);

    if (namespace === LEDGER_NAMESPACE) {
      throw new GraphError(
        'RESERVED_NAMESPACE',
        "The 'ledger' namespace is reserved and managed by project_graph (POST /api/graph/project) and cannot be mutated directly. Use an app-owned namespace such as 'default' or 'code'."
      );
    }

    const rawNodes = input.nodes ?? [];
    const rawEdges = input.edges ?? [];

    // Validate entire payload before mutating anything.
    const vertexTypes = new Set<string>();
    const edgeTypes = new Set<string>();

    const dedupedNodes = new Map<string, { type: string; key: string; properties: Record<string, unknown> }>();
    for (const node of rawNodes) {
      if (!node || typeof node !== 'object') {
        throw new GraphError('INVALID_UPSERT_PAYLOAD', 'each node must be an object');
      }
      const type = validateIdentifier(node.type, 'node.type');
      const key = validateKeyString(node.key, 'node.key');
      vertexTypes.add(type);

      const props: Record<string, unknown> = {};
      if (node.properties !== undefined) {
        if (!node.properties || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
          throw new GraphError('INVALID_UPSERT_PAYLOAD', 'node.properties must be a plain object');
        }
        for (const [propKey, propVal] of Object.entries(node.properties)) {
          validatePropertyKey(propKey);
          if (propKey === 'key') continue;
          props[propKey] = flattenPropertyValue(propVal);
        }
      }
      const compositeKey = `${type}\0${key}`;
      const prev = dedupedNodes.get(compositeKey);
      dedupedNodes.set(compositeKey, {
        type,
        key,
        properties: { ...(prev?.properties ?? {}), ...props },
      });
    }

    const dedupedEdges = new Map<
      string,
      {
        type: string;
        fromType: string;
        fromKey: string;
        toType: string;
        toKey: string;
        key?: string;
        properties: Record<string, unknown>;
      }
    >();
    for (const edge of rawEdges) {
      if (!edge || typeof edge !== 'object') {
        throw new GraphError('INVALID_UPSERT_PAYLOAD', 'each edge must be an object');
      }
      const type = validateIdentifier(edge.type, 'edge.type');
      const fromType = validateIdentifier(edge.fromType, 'edge.fromType');
      const fromKey = validateKeyString(edge.fromKey, 'edge.fromKey');
      const toType = validateIdentifier(edge.toType, 'edge.toType');
      const toKey = validateKeyString(edge.toKey, 'edge.toKey');
      const edgeKey = edge.key !== undefined ? validateKeyString(edge.key, 'edge.key') : undefined;
      vertexTypes.add(fromType);
      vertexTypes.add(toType);
      edgeTypes.add(type);

      const props: Record<string, unknown> = {};
      if (edge.properties !== undefined) {
        if (!edge.properties || typeof edge.properties !== 'object' || Array.isArray(edge.properties)) {
          throw new GraphError('INVALID_UPSERT_PAYLOAD', 'edge.properties must be a plain object');
        }
        for (const [propKey, propVal] of Object.entries(edge.properties)) {
          validatePropertyKey(propKey);
          if (edgeKey !== undefined && propKey === 'key') continue;
          props[propKey] = flattenPropertyValue(propVal);
        }
      }
      const compositeKey = `${fromType}\0${fromKey}\0${type}\0${toType}\0${toKey}\0${edgeKey ?? ''}`;
      const prev = dedupedEdges.get(compositeKey);
      dedupedEdges.set(compositeKey, {
        type,
        fromType,
        fromKey,
        toType,
        toKey,
        ...(edgeKey !== undefined ? { key: edgeKey } : {}),
        properties: { ...(prev?.properties ?? {}), ...props },
      });
    }

    // Ensure namespace DB + credentials exist.
    await this.ensureNamespaceProvisioned(normalizedWs, namespace);

    // 1. Auto-create vertex types + unique key indexes.
    for (const vType of Array.from(vertexTypes)) {
      await this.execute(normalizedWs, `CREATE VERTEX TYPE ${vType} IF NOT EXISTS`, undefined, {
        namespace,
        language: 'sql',
      });
      await this.execute(normalizedWs, `CREATE PROPERTY ${vType}.key IF NOT EXISTS STRING`, undefined, {
        namespace,
        language: 'sql',
      });
      await this.execute(normalizedWs, `CREATE INDEX IF NOT EXISTS ON ${vType} (key) UNIQUE`, undefined, {
        namespace,
        language: 'sql',
      });
    }

    // 2. Auto-create edge types.
    for (const eType of Array.from(edgeTypes)) {
      await this.execute(normalizedWs, `CREATE EDGE TYPE ${eType} IF NOT EXISTS`, undefined, {
        namespace,
        language: 'sql',
      });
    }

    // 3. Upsert vertices idempotently.
    for (const node of Array.from(dedupedNodes.values())) {
      const propEntries = Object.entries(node.properties);
      const params: Record<string, unknown> = { key: node.key };
      const setClauses = propEntries.map(([propKey, propVal], idx) => {
        const paramName = `p_${idx}`;
        params[paramName] = propVal;
        return `n.${propKey} = $${paramName}`;
      });
      const cypher =
        setClauses.length > 0
          ? `MERGE (n:${node.type} {key: $key}) SET ${setClauses.join(', ')}`
          : `MERGE (n:${node.type} {key: $key})`;
      await this.execute(normalizedWs, cypher, params, { namespace, language: 'cypher' });
    }

    // 4. Upsert typed edges idempotently.
    for (const edge of Array.from(dedupedEdges.values())) {
      const propEntries = Object.entries(edge.properties);
      const params: Record<string, unknown> = {
        fromKey: edge.fromKey,
        toKey: edge.toKey,
        ...(edge.key !== undefined ? { edgeKey: edge.key } : {}),
      };
      const setClauses = propEntries.map(([propKey, propVal], idx) => {
        const paramName = `p_${idx}`;
        params[paramName] = propVal;
        return `r.${propKey} = $${paramName}`;
      });
      const relPattern =
        edge.key !== undefined ? `[r:${edge.type} {key: $edgeKey}]` : `[r:${edge.type}]`;
      const cypher =
        setClauses.length > 0
          ? `MATCH (a:${edge.fromType} {key: $fromKey}), (b:${edge.toType} {key: $toKey}) MERGE (a)-${relPattern}->(b) SET ${setClauses.join(', ')}`
          : `MATCH (a:${edge.fromType} {key: $fromKey}), (b:${edge.toType} {key: $toKey}) MERGE (a)-${relPattern}->(b)`;
      await this.execute(normalizedWs, cypher, params, { namespace, language: 'cypher' });
    }

    return {
      namespace,
      nodesUpserted: dedupedNodes.size,
      edgesUpserted: dedupedEdges.size,
      vertexTypes: Array.from(vertexTypes).sort(),
      edgeTypes: Array.from(edgeTypes).sort(),
    };
  }

  /**
   * Introspects vertex types, edge types, properties, record counts, and indexes
   * for one workspace namespace using its `_ro` user.
   */
  async getSchema(workspaceId: string, namespace = DEFAULT_APP_NAMESPACE): Promise<GraphSchemaResult> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const normalizedNs = validateNamespace(namespace);

    const creds = await this.resolveReadCredentials(normalizedWs, normalizedNs);
    if (!creds) {
      return {
        namespace: normalizedNs,
        provisioned: false,
        vertexTypes: [],
        edgeTypes: [],
        indexes: [],
      };
    }

    const typesRes = await this.roQuery(normalizedWs, 'SELECT FROM schema:types', undefined, {
      namespace: normalizedNs,
      language: 'sql',
    });
    const indexesRes = await this.roQuery(normalizedWs, 'SELECT FROM schema:indexes', undefined, {
      namespace: normalizedNs,
      language: 'sql',
    });

    const vertexTypes: GraphSchemaType[] = [];
    const edgeTypes: GraphSchemaType[] = [];

    for (const row of typesRes.rows) {
      const name = String(row['name'] ?? '');
      const kind = String(row['type'] ?? '').toLowerCase();
      if (!name || (kind !== 'vertex' && kind !== 'edge')) continue;

      const rawProps = row['properties'];
      const properties: GraphSchemaProperty[] = [];
      if (Array.isArray(rawProps)) {
        for (const p of rawProps) {
          if (p && typeof p === 'object') {
            const pObj = p as Record<string, unknown>;
            if (typeof pObj['name'] === 'string') {
              properties.push({
                name: pObj['name'],
                type: String(pObj['type'] ?? 'ANY'),
              });
            }
          }
        }
      } else if (rawProps && typeof rawProps === 'object') {
        for (const [propName, pVal] of Object.entries(rawProps as Record<string, unknown>)) {
          const pType =
            pVal && typeof pVal === 'object'
              ? String((pVal as Record<string, unknown>)['type'] ?? 'ANY')
              : String(pVal ?? 'ANY');
          properties.push({ name: propName, type: pType });
        }
      }

      const entry: GraphSchemaType = {
        name,
        records: Number(row['records'] ?? 0),
        properties,
      };
      if (kind === 'vertex') vertexTypes.push(entry);
      else edgeTypes.push(entry);
    }

    const indexes: GraphSchemaIndex[] = [];
    for (const row of indexesRes.rows) {
      const name = String(row['name'] ?? '');
      const typeName = String(row['typeName'] ?? '');
      if (!name) continue;
      const rawPropNames = row['properties'];
      const propNames = Array.isArray(rawPropNames)
        ? rawPropNames.map((p) => String(p))
        : typeof rawPropNames === 'string'
          ? [rawPropNames]
          : [];
      indexes.push({
        name,
        typeName,
        properties: propNames,
        unique: Boolean(row['unique'] ?? /unique/i.test(String(row['indexType'] ?? ''))),
        indexType: String(row['indexType'] ?? row['type'] ?? 'LSM_TREE'),
      });
    }

    vertexTypes.sort((a, b) => a.name.localeCompare(b.name));
    edgeTypes.sort((a, b) => a.name.localeCompare(b.name));
    indexes.sort((a, b) => a.name.localeCompare(b.name));

    return {
      namespace: normalizedNs,
      provisioned: true,
      vertexTypes,
      edgeTypes,
      indexes,
    };
  }

  /**
   * Drops one namespace database for a workspace (defaults to `ledger` for the
   * destroy-and-rebuild projection step). Never touches other namespaces.
   */
  async deleteGraph(
    workspaceId: string,
    namespace = LEDGER_NAMESPACE,
    options: { deleteUsers?: boolean } = {}
  ): Promise<void> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const normalizedNs = validateNamespace(namespace);
    const dbName = arcadeDbName(normalizedWs, normalizedNs);

    this.credentialsCache.delete(dbName);

    const exists = await this.databaseExists(dbName);
    if (exists) {
      const res = await this.httpRequest('POST', '/api/v1/server', this.rootAuth(), {
        command: `drop database ${dbName}`,
      });
      if (!res.ok) {
        const msg = extractArcadeErrorMessage(res.status, res.rawBody);
        if (!isDatabaseMissingMessage(msg)) {
          throw new GraphError('ENGINE_ERROR', `Failed to drop database ${dbName}: ${msg}`, res.status);
        }
      }
    }

    if (options.deleteUsers) {
      await this.deleteEngineUser(`${dbName}_ro`);
      await this.deleteEngineUser(`${dbName}_rw`);
      await this.store?.deleteNamespace(normalizedWs, normalizedNs);
    }
  }

  /**
   * Drops every provisioned ArcadeDB database and scoped user belonging to a
   * deleted workspace.
   */
  async deleteWorkspaceGraphs(workspaceId: string, knownNamespaces: string[] = []): Promise<void> {
    const normalizedWs = validateWorkspaceId(workspaceId);
    const namespaces = new Set<string>([LEDGER_NAMESPACE, ...knownNamespaces]);
    if (this.store) {
      const rows = await this.store.listNamespaces(normalizedWs);
      for (const row of rows) namespaces.add(row.namespace);
    }
    for (const ns of Array.from(namespaces)) {
      await this.deleteGraph(normalizedWs, ns, { deleteUsers: true });
    }
  }

  async close(): Promise<void> {
    this.credentialsCache.clear();
    this.provisioningInFlight.clear();
  }
}

export { ArcadeDbClient as GraphClient };
