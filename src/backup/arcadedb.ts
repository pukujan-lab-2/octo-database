/**
 * ArcadeDB online backup hook (Slice M4, issue #15).
 *
 * Lists provisioned ArcadeDB databases and executes ArcadeDB's native online
 * `BACKUP DATABASE` SQL command against each database via the HTTP/JSON API
 * using root admin credentials from `OCTO_GRAPH_URL`.
 *
 * ArcadeDB writes consistent point-in-time ZIP archives inside the engine's
 * backup directory (`/home/arcadedb/backups/<db>/`) without stopping the graph
 * server or blocking concurrent reads/writes.
 */

import type { GraphConfig } from '../graph/arcadedb-client';

const DEFAULT_BACKUP_TIMEOUT_MS = 120_000;

export interface ArcadeDbDatabaseBackup {
  database: string;
  ok: boolean;
  backupFile?: string | null;
  error?: string;
}

export interface ArcadeDbBackupSummary {
  baseUrl: string;
  dryRun: boolean;
  databases: ArcadeDbDatabaseBackup[];
  succeeded: number;
  failed: number;
}

export interface ArcadeDbBackupOptions {
  fetchImpl?: typeof fetch;
  /** Optional database name prefix filter (e.g. `octo_ws_`). Omit to back up every database. */
  filterPrefix?: string;
  /** When true, lists databases without executing `BACKUP DATABASE`. */
  dryRun?: boolean;
  /** Per-database command timeout in milliseconds (default 120000). */
  timeoutMs?: number;
}

function basicAuthHeader(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

/** Lists all databases currently present on the configured ArcadeDB server. */
export async function listArcadeDbDatabases(
  config: GraphConfig,
  options: Pick<ArcadeDbBackupOptions, 'fetchImpl' | 'filterPrefix' | 'timeoutMs'> = {}
): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? config.connectTimeoutMs;
  const response = await fetchImpl(`${config.baseUrl}/api/v1/databases`, {
    method: 'GET',
    headers: {
      Authorization: basicAuthHeader(config.rootUser, config.rootPassword),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`ARCADEDB_LIST_FAILED: ${response.status} ${detail.slice(0, 200)}`);
  }

  const body = (await response.json()) as { result?: unknown };
  const all = Array.isArray(body.result)
    ? body.result.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : [];

  return options.filterPrefix ? all.filter((name) => name.startsWith(options.filterPrefix!)) : all;
}

/**
 * Triggers online `BACKUP DATABASE` across every matching ArcadeDB database.
 * Continues past an individual database failure so one bad DB cannot prevent
 * the remaining workspace graphs from being backed up.
 */
export async function backupArcadeDbDatabases(
  config: GraphConfig,
  options: ArcadeDbBackupOptions = {}
): Promise<ArcadeDbBackupSummary> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const dryRun = options.dryRun === true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BACKUP_TIMEOUT_MS;
  const auth = basicAuthHeader(config.rootUser, config.rootPassword);

  const names = await listArcadeDbDatabases(config, {
    fetchImpl,
    filterPrefix: options.filterPrefix,
    timeoutMs: config.connectTimeoutMs,
  });

  if (dryRun) {
    return {
      baseUrl: config.baseUrl,
      dryRun: true,
      databases: names.map((database) => ({ database, ok: true, backupFile: null })),
      succeeded: names.length,
      failed: 0,
    };
  }

  const databases: ArcadeDbDatabaseBackup[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const database of names) {
    try {
      const response = await fetchImpl(
        `${config.baseUrl}/api/v1/command/${encodeURIComponent(database)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: auth,
          },
          body: JSON.stringify({
            language: 'sql',
            command: 'BACKUP DATABASE',
          }),
          signal: AbortSignal.timeout(timeoutMs),
        }
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        databases.push({
          database,
          ok: false,
          error: `HTTP ${response.status}: ${detail.slice(0, 200)}`,
        });
        failed += 1;
        continue;
      }

      const payload = (await response.json().catch(() => ({}))) as {
        result?: Array<{ backupFile?: string; result?: string }>;
      };
      const first = Array.isArray(payload.result) ? payload.result[0] : undefined;
      databases.push({
        database,
        ok: true,
        backupFile: typeof first?.backupFile === 'string' ? first.backupFile : null,
      });
      succeeded += 1;
    } catch (err) {
      databases.push({
        database,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
      failed += 1;
    }
  }

  return {
    baseUrl: config.baseUrl,
    dryRun: false,
    databases,
    succeeded,
    failed,
  };
}
