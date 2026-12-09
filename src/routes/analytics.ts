/**
 * Analytics HTTP surface (Slice 7).
 *
 * Four routes: register an immutable Parquet dataset version, submit one named
 * query over it, read the job's status, and fetch the derived result artifact.
 * The caller never supplies SQL or an object key; the server builds both.
 *
 * One route family, dispatched by src/server/index.ts. Returns true when this
 * family handled the request.
 */

import { randomUUID } from 'crypto';
import { registerDatasetVersion } from '../analytics/registration';
import {
  compactDatasetSnapshot,
  parseSnapshotExpectation,
  toSnapshotSummary,
} from '../analytics/snapshots';
import { analyticsEngineStatus, normalizeSpecSql, readParquetRows, validateWorkspaceSql } from '../analytics/engine';
import { createHash } from 'crypto';
import {
  coerceParams,
  getQuerySpec,
  parseWorkspaceSpecId,
  validateParamDecls
} from '../analytics/specs';
import { assertWorkspaceKey, DATASET_SLUG_PATTERN } from '../analytics/paths';
import { validateExportConfig } from '../analytics/export';
import { validateSink } from '../analytics/sink';
import { authenticateRequest, keyWorkspaceMatches, requireScope, roleAllows, scopeDenied } from '../server/auth-context';
import {
  dbCommitCompactionSnapshot,
  dbCreateAnalyticsExport,
  dbCreateAnalyticsSchedule,
  dbCreateWorkspaceSpec,
  dbDeleteAnalyticsExport,
  dbDeleteAnalyticsSchedule,
  dbEnqueueJob,
  dbGetAnalyticsExport,
  dbGetAnalyticsJob,
  dbGetAnalyticsResult,
  dbGetAnalyticsResultByJob,
  dbGetDatasetSnapshotById,
  dbGetDatasetSnapshotBySeq,
  dbGetDatasetVersion,
  dbGetLatestDatasetSnapshot,
  dbGetLatestDatasetVersion,
  dbGetLatestSnapshotForVersion,
  dbGetOrBackfillLatestSnapshot,
  dbGetWorkspaceDatabase,
  dbGetWorkspaceSpec,
  dbGetWorkspaceMembership,
  dbListAnalyticsExports,
  dbListAnalyticsRuns,
  dbListAnalyticsSchedules,
  dbListDatasetSnapshots,
  dbListDatasets,
  dbListWorkspaceSpecs,
  dbRegisterDatasetVersion,
} from '../server/db';
import type { AnalyticsSnapshotRecord } from '../types/analytics';
import { readJsonObject, requireUuid, sendJson } from '../server/http';
import { objectStore, r2Provider, UUID_PATTERN } from '../server/runtime';
import { IncomingMessage, ServerResponse } from 'http';

const REGISTER_PATH = /^\/api\/workspaces\/([^/]+)\/datasets$/;
const DATASET_SNAPSHOTS_PATH = /^\/api\/workspaces\/([^/]+)\/datasets\/([^/]+)\/snapshots$/;
const DATASET_COMPACT_PATH = /^\/api\/workspaces\/([^/]+)\/datasets\/([^/]+)\/compact$/;
const SPECS_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/specs$/;
const SCHEDULES_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/schedules$/;
const SCHEDULE_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/schedules\/([^/]+)$/;
const EXPORTS_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/exports$/;
const EXPORT_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/exports\/([^/]+)$/;
const EXPORT_RUN_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/exports\/([^/]+)\/run$/;
const RUNS_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/runs$/;
const QUERIES_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/queries$/;
const QUERY_STATUS_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/queries\/([^/]+)$/;
const RESULT_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/results\/([^/]+)$/;
const RESULT_CONTENT_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/results\/([^/]+)\/content$/;
const RESULT_ROWS_PATH = /^\/api\/workspaces\/([^/]+)\/analytics\/results\/([^/]+)\/rows$/;

const PRESIGNED_EXPIRY_SECONDS = 3600;

type Auth = NonNullable<Awaited<ReturnType<typeof authenticateRequest>>>;

/**
 * The common gate every analytics route runs before any engine work: authenticate,
 * require the scope, validate the workspace id, enforce the key's workspace
 * binding, then membership. The engine probe comes after this, so an
 * unauthorized caller never learns whether analytics is configured.
 */
async function authorize(
  req: IncomingMessage,
  res: ServerResponse,
  workspaceId: string,
  scope: 'read' | 'write',
  minimumRole: 'member' | 'operator' | 'admin' = 'member'
): Promise<Auth | null> {
  const auth = await authenticateRequest(req);
  if (!auth) {
    sendJson(res, 401, { error: 'UNAUTHENTICATED' });
    return null;
  }
  if (!requireScope(auth, scope)) {
    scopeDenied(res, scope);
    return null;
  }
  if (!requireUuid(res, workspaceId, 'workspaceId')) return null;
  if (!keyWorkspaceMatches(auth, workspaceId)) {
    sendJson(res, 403, { error: 'FORBIDDEN: Key restricted to different workspace' });
    return null;
  }
  const membership = await dbGetWorkspaceMembership(workspaceId, auth.principal.id);
  if (!membership || !roleAllows(auth, membership.role, minimumRole)) {
    sendJson(res, 403, {
      error:
        minimumRole === 'member'
          ? 'FORBIDDEN: Not a member of this workspace'
          : `FORBIDDEN: Operator role or higher required`,
    });
    return null;
  }
  return auth;
}

/** True when the engine and an object-store backend are both usable. */
async function analyticsReady(res: ServerResponse): Promise<boolean> {
  if (!objectStore) {
    sendJson(res, 503, { error: 'ANALYTICS_NOT_CONFIGURED: no storage backend configured' });
    return false;
  }
  const engine = await analyticsEngineStatus();
  if (!engine.configured) {
    sendJson(res, 503, { error: 'ANALYTICS_NOT_CONFIGURED: the DuckDB engine failed to load' });
    return false;
  }
  return true;
}

export async function handleAnalyticsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const pathname = url.pathname;

  // Register an immutable dataset version: POST /api/workspaces/:id/datasets
  const registerMatch = pathname.match(REGISTER_PATH);
  if (registerMatch && req.method === 'POST') {
    const workspaceId = registerMatch[1]!;
    const auth = await authorize(req, res, workspaceId, 'write');
    if (!auth) return true;
    if (!(await analyticsReady(res))) return true;

    const body = await readJsonObject(req);
    const outcome = await registerDatasetVersion(
      { workspaceId, createdBy: auth.principal.id, body, store: objectStore! },
      { createVersion: dbRegisterDatasetVersion, latestVersion: dbGetLatestDatasetVersion }
    );
    if (!outcome.ok) {
      sendJson(res, outcome.http, { error: outcome.error, message: outcome.message });
      return true;
    }
    sendJson(res, outcome.created ? 201 : 200, {
      datasetVersion: outcome.version,
      ...(outcome.snapshot ? { snapshot: outcome.snapshot } : {}),
      created: outcome.created,
    });
    return true;
  }

  // List the workspace's datasets: GET /api/workspaces/:id/datasets
  if (registerMatch && req.method === 'GET') {
    const workspaceId = registerMatch[1]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    sendJson(res, 200, { datasets: await dbListDatasets(workspaceId) });
    return true;
  }

  // List DuckLake snapshots for one dataset: GET /api/workspaces/:id/datasets/:slug/snapshots
  const snapshotsMatch = pathname.match(DATASET_SNAPSHOTS_PATH);
  if (snapshotsMatch && req.method === 'GET') {
    const workspaceId = snapshotsMatch[1]!;
    const slug = snapshotsMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    if (!DATASET_SLUG_PATTERN.test(slug)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: dataset slug must match [a-z0-9-]' });
      return true;
    }
    const orderParam = url.searchParams.get('order');
    if (orderParam !== null && orderParam !== 'asc' && orderParam !== 'desc') {
      sendJson(res, 400, { error: 'BAD_REQUEST: order must be asc or desc' });
      return true;
    }
    const snapshots = await dbListDatasetSnapshots(workspaceId, slug, orderParam ?? 'asc');
    if (snapshots === null) {
      sendJson(res, 404, { error: 'DATASET_NOT_FOUND' });
      return true;
    }
    sendJson(res, 200, {
      dataset: slug,
      snapshots: snapshots.map(toSnapshotSummary),
    });
    return true;
  }

  // Compact active Parquet parts into a single Zstd Parquet file: POST /api/workspaces/:id/datasets/:slug/compact
  const compactMatch = pathname.match(DATASET_COMPACT_PATH);
  if (compactMatch && req.method === 'POST') {
    const workspaceId = compactMatch[1]!;
    const slug = compactMatch[2]!;
    const auth = await authorize(req, res, workspaceId, 'write', 'operator');
    if (!auth) return true;
    if (!DATASET_SLUG_PATTERN.test(slug)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: dataset slug must match [a-z0-9-]' });
      return true;
    }
    if (!(await analyticsReady(res))) return true;

    const body = await readJsonObject(req);
    const parsedExpectation = parseSnapshotExpectation(body);
    if (!parsedExpectation.ok) {
      sendJson(res, 400, { error: `BAD_REQUEST: ${parsedExpectation.message}` });
      return true;
    }

    const outcome = await compactDatasetSnapshot(
      {
        workspaceId,
        datasetSlug: slug,
        createdBy: auth.principal.id,
        expectation: parsedExpectation.expectation,
        store: objectStore!,
      },
      {
        loadLatestSnapshot: dbGetOrBackfillLatestSnapshot,
        commitCompaction: dbCommitCompactionSnapshot,
      }
    );
    if (!outcome.ok) {
      sendJson(res, outcome.http, { error: outcome.error, message: outcome.message });
      return true;
    }
    sendJson(res, 200, {
      compacted: outcome.compacted,
      snapshot: outcome.snapshot,
    });
    return true;
  }

  // Register a workspace query spec: POST /api/workspaces/:id/analytics/specs
  const specsMatch = pathname.match(SPECS_PATH);
  if (specsMatch && req.method === 'POST') {
    const workspaceId = specsMatch[1]!;
    const auth = await authorize(req, res, workspaceId, 'write');
    if (!auth) return true;
    if (!(await analyticsReady(res))) return true;

    const body = await readJsonObject(req);
    const slug = body['slug'];
    const dataset = body['dataset'];
    const sql = body['sql'];
    const params = body['params'] ?? [];
    if (typeof slug !== 'string' || !DATASET_SLUG_PATTERN.test(slug)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: slug must be a lowercase slug matching [a-z0-9-]' });
      return true;
    }
    if (typeof dataset !== 'string' || !DATASET_SLUG_PATTERN.test(dataset)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: dataset must name a registered dataset slug' });
      return true;
    }
    if (typeof sql !== 'string' || !sql.trim() || sql.length > 20000) {
      sendJson(res, 400, { error: 'BAD_REQUEST: sql must be a non-empty string of at most 20000 characters' });
      return true;
    }
    const paramError = validateParamDecls(params);
    if (paramError) {
      sendJson(res, 400, { error: `BAD_REQUEST: ${paramError}` });
      return true;
    }
    const latest = await dbGetLatestDatasetVersion(workspaceId, dataset);
    if (!latest) {
      sendJson(res, 404, { error: 'DATASET_NOT_FOUND' });
      return true;
    }

    const normalized = normalizeSpecSql(sql);
    const problem = await validateWorkspaceSql({
      sql: normalized,
      params: params as Parameters<typeof validateWorkspaceSql>[0]['params'],
      schema: latest.schema,
    });
    if (problem) {
      sendJson(res, 400, { error: 'INVALID_SPEC', message: problem });
      return true;
    }

    const spec = await dbCreateWorkspaceSpec({
      workspaceId,
      createdBy: auth.principal.id,
      slug,
      sql: normalized,
      params: params as Parameters<typeof validateWorkspaceSql>[0]['params'],
    });
    if (!spec) {
      sendJson(res, 409, { error: 'SPEC_VERSION_CONFLICT', message: 'a concurrent registration took this version; retry' });
      return true;
    }
    sendJson(res, 201, { spec });
    return true;
  }

  // List the workspace's query specs: GET /api/workspaces/:id/analytics/specs
  if (specsMatch && req.method === 'GET') {
    const workspaceId = specsMatch[1]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    sendJson(res, 200, { specs: await dbListWorkspaceSpecs(workspaceId) });
    return true;
  }

  // Schedules: POST/GET /api/workspaces/:id/analytics/schedules
  const schedulesMatch = pathname.match(SCHEDULES_PATH);
  if (schedulesMatch && req.method === 'POST') {
    const workspaceId = schedulesMatch[1]!;
    const auth = await authorize(req, res, workspaceId, 'write');
    if (!auth) return true;

    const body = await readJsonObject(req);
    const spec = body['spec'];
    const dataset = body['dataset'];
    const everyMinutes = body['everyMinutes'];
    if (typeof spec !== 'string') {
      sendJson(res, 400, { error: 'BAD_REQUEST: spec must be a spec id' });
      return true;
    }
    if (typeof dataset !== 'string' || !DATASET_SLUG_PATTERN.test(dataset)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: dataset must name a dataset slug' });
      return true;
    }
    if (typeof everyMinutes !== 'number' || !Number.isInteger(everyMinutes) || everyMinutes < 5 || everyMinutes > 10080) {
      sendJson(res, 400, { error: 'BAD_REQUEST: everyMinutes must be an integer from 5 to 10080' });
      return true;
    }
    const sink = validateSink(body['sink']);
    if (!sink.ok) {
      sendJson(res, 400, { error: `BAD_REQUEST: ${sink.message}` });
      return true;
    }
    let params: Record<string, string | number | boolean> = {};
    const workspaceRef = parseWorkspaceSpecId(spec);
    if (workspaceRef) {
      const found = await dbGetWorkspaceSpec(workspaceId, workspaceRef.slug, workspaceRef.version);
      if (!found) {
        sendJson(res, 404, { error: 'SPEC_NOT_FOUND' });
        return true;
      }
      const coerced = coerceParams(found.params, body['params']);
      if (!coerced.ok) {
        sendJson(res, 400, { error: `BAD_REQUEST: ${coerced.message}` });
        return true;
      }
      params = coerced.values;
    } else if (!getQuerySpec(spec)) {
      sendJson(res, 400, { error: 'UNKNOWN_QUERY_SPEC' });
      return true;
    }
    if (!(await dbGetLatestDatasetVersion(workspaceId, dataset))) {
      sendJson(res, 404, { error: 'DATASET_NOT_FOUND' });
      return true;
    }
    const schedule = await dbCreateAnalyticsSchedule({
      workspaceId,
      createdBy: auth.principal.id,
      spec,
      dataset,
      params,
      everyMinutes,
      sink: sink.sink,
    });
    sendJson(res, 201, { schedule });
    return true;
  }

  if (schedulesMatch && req.method === 'GET') {
    const workspaceId = schedulesMatch[1]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    sendJson(res, 200, { schedules: await dbListAnalyticsSchedules(workspaceId) });
    return true;
  }

  const scheduleMatch = pathname.match(SCHEDULE_PATH);
  if (scheduleMatch && req.method === 'DELETE') {
    const workspaceId = scheduleMatch[1]!;
    const scheduleId = scheduleMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'write'))) return true;
    if (!requireUuid(res, scheduleId, 'scheduleId')) return true;
    if (!(await dbDeleteAnalyticsSchedule(workspaceId, scheduleId))) {
      sendJson(res, 404, { error: 'SCHEDULE_NOT_FOUND' });
      return true;
    }
    sendJson(res, 200, { deleted: scheduleId });
    return true;
  }

  // Scheduled Postgres -> Parquet exports: POST/GET /api/workspaces/:id/analytics/exports
  const exportsMatch = pathname.match(EXPORTS_PATH);
  if (exportsMatch && req.method === 'POST') {
    const workspaceId = exportsMatch[1]!;
    const auth = await authorize(req, res, workspaceId, 'write');
    if (!auth) return true;
    if (!(await analyticsReady(res))) return true;

    const body = await readJsonObject(req);
    const validated = validateExportConfig(body);
    if (!validated.ok) {
      sendJson(res, 400, { error: `BAD_REQUEST: ${validated.message}` });
      return true;
    }
    const workspaceDb = await dbGetWorkspaceDatabase(workspaceId);
    if (!workspaceDb) {
      sendJson(res, 400, {
        error: 'DATABASE_NOT_PROVISIONED: provision a database for this workspace before scheduling Postgres exports',
      });
      return true;
    }
    const created = await dbCreateAnalyticsExport({
      workspaceId,
      createdBy: auth.principal.id,
      ...validated.config,
    });
    sendJson(res, 201, { export: created });
    return true;
  }

  if (exportsMatch && req.method === 'GET') {
    const workspaceId = exportsMatch[1]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    sendJson(res, 200, { exports: await dbListAnalyticsExports(workspaceId) });
    return true;
  }

  // Trigger an immediate Postgres -> Parquet export: POST /api/workspaces/:id/analytics/exports/:exportId/run
  const exportRunMatch = pathname.match(EXPORT_RUN_PATH);
  if (exportRunMatch && req.method === 'POST') {
    const workspaceId = exportRunMatch[1]!;
    const exportId = exportRunMatch[2]!;
    const auth = await authorize(req, res, workspaceId, 'write');
    if (!auth) return true;
    if (!requireUuid(res, exportId, 'exportId')) return true;
    if (!(await analyticsReady(res))) return true;

    const existing = await dbGetAnalyticsExport(workspaceId, exportId);
    if (!existing) {
      sendJson(res, 404, { error: 'EXPORT_NOT_FOUND' });
      return true;
    }
    const body = await readJsonObject(req);
    const suppliedKey = body['idempotencyKey'];
    if (
      suppliedKey !== undefined &&
      (typeof suppliedKey !== 'string' || !suppliedKey.trim() || suppliedKey.length > 200)
    ) {
      sendJson(res, 400, { error: 'BAD_REQUEST: idempotencyKey must be a non-empty string' });
      return true;
    }
    const idempotencyKey =
      typeof suppliedKey === 'string'
        ? suppliedKey
        : `pg-export-manual:${exportId}:${randomUUID()}`;

    const { job, created } = await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'analytics_export',
      idempotencyKey,
      { exportId },
      auth.principal.id
    );
    sendJson(res, created ? 201 : 200, {
      job: { id: job.id, jobType: job.jobType, state: job.state, idempotencyKey: job.idempotencyKey },
      created,
    });
    return true;
  }

  // Delete a Postgres -> Parquet export schedule: DELETE /api/workspaces/:id/analytics/exports/:exportId
  const exportMatch = pathname.match(EXPORT_PATH);
  if (exportMatch && req.method === 'DELETE') {
    const workspaceId = exportMatch[1]!;
    const exportId = exportMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'write'))) return true;
    if (!requireUuid(res, exportId, 'exportId')) return true;
    if (!(await dbDeleteAnalyticsExport(workspaceId, exportId))) {
      sendJson(res, 404, { error: 'EXPORT_NOT_FOUND' });
      return true;
    }
    sendJson(res, 200, { deleted: exportId });
    return true;
  }

  // List recent analytics runs: GET /api/workspaces/:id/analytics/runs
  const runsMatch = pathname.match(RUNS_PATH);
  if (runsMatch && req.method === 'GET') {
    const workspaceId = runsMatch[1]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    sendJson(res, 200, { runs: await dbListAnalyticsRuns(workspaceId) });
    return true;
  }

  // Submit one named query: POST /api/workspaces/:id/analytics/queries
  const queriesMatch = pathname.match(QUERIES_PATH);
  if (queriesMatch && req.method === 'POST') {
    const workspaceId = queriesMatch[1]!;
    const auth = await authorize(req, res, workspaceId, 'read');
    if (!auth) return true;
    if (!(await analyticsReady(res))) return true;

    const body = await readJsonObject(req);
    const rawSnapshotId = body['snapshotId'];
    const rawSnapshotSeq = body['snapshotSeq'];
    if (
      rawSnapshotId !== undefined &&
      (typeof rawSnapshotId !== 'string' || !UUID_PATTERN.test(rawSnapshotId))
    ) {
      sendJson(res, 400, { error: 'BAD_REQUEST: snapshotId must be a UUID when supplied' });
      return true;
    }
    if (
      rawSnapshotSeq !== undefined &&
      (typeof rawSnapshotSeq !== 'number' ||
        !Number.isSafeInteger(rawSnapshotSeq) ||
        rawSnapshotSeq < 1)
    ) {
      sendJson(res, 400, { error: 'BAD_REQUEST: snapshotSeq must be a positive integer when supplied' });
      return true;
    }

    // Resolve the target dataset version and optional DuckLake snapshot.
    // Explicit `snapshotId` or `snapshotSeq` pins the query strictly to that
    // historical snapshot's `part_keys`; omitting both uses the latest snapshot
    // (or falls back to the immutable version's `objectKeys` for pre-M9 rows).
    let datasetVersionId = body['datasetVersionId'];
    let resolvedSnapshot: AnalyticsSnapshotRecord | null = null;
    const querySpec = body['querySpec'];

    if (typeof rawSnapshotId === 'string') {
      const snap = await dbGetDatasetSnapshotById(workspaceId, rawSnapshotId);
      if (!snap) {
        sendJson(res, 404, { error: 'SNAPSHOT_NOT_FOUND' });
        return true;
      }
      if (typeof body['dataset'] === 'string' && snap.dataset !== body['dataset']) {
        sendJson(res, 404, { error: 'SNAPSHOT_NOT_FOUND' });
        return true;
      }
      if (typeof datasetVersionId === 'string' && snap.datasetVersionId !== datasetVersionId) {
        sendJson(res, 404, { error: 'SNAPSHOT_NOT_FOUND' });
        return true;
      }
      if (typeof rawSnapshotSeq === 'number' && snap.snapshotSeq !== rawSnapshotSeq) {
        sendJson(res, 404, { error: 'SNAPSHOT_NOT_FOUND' });
        return true;
      }
      resolvedSnapshot = snap;
      datasetVersionId = snap.datasetVersionId;
    } else if (typeof rawSnapshotSeq === 'number') {
      let targetSlug: string | null = typeof body['dataset'] === 'string' ? body['dataset'] : null;
      if (!targetSlug && typeof datasetVersionId === 'string' && UUID_PATTERN.test(datasetVersionId)) {
        const refVersion = await dbGetDatasetVersion(workspaceId, datasetVersionId);
        if (!refVersion) {
          sendJson(res, 404, { error: 'DATASET_VERSION_NOT_FOUND' });
          return true;
        }
        targetSlug = refVersion.dataset;
      }
      if (!targetSlug) {
        sendJson(res, 400, {
          error: 'BAD_REQUEST: snapshotSeq requires dataset (slug) or datasetVersionId',
        });
        return true;
      }
      const snap = await dbGetDatasetSnapshotBySeq(workspaceId, targetSlug, rawSnapshotSeq);
      if (!snap) {
        sendJson(res, 404, { error: 'SNAPSHOT_NOT_FOUND' });
        return true;
      }
      resolvedSnapshot = snap;
      datasetVersionId = snap.datasetVersionId;
    } else if (datasetVersionId === undefined && typeof body['dataset'] === 'string') {
      const latestSnap = await dbGetLatestDatasetSnapshot(workspaceId, body['dataset']);
      if (latestSnap) {
        resolvedSnapshot = latestSnap;
        datasetVersionId = latestSnap.datasetVersionId;
      } else {
        const latest = await dbGetLatestDatasetVersion(workspaceId, body['dataset']);
        if (!latest) {
          sendJson(res, 404, { error: 'DATASET_NOT_FOUND' });
          return true;
        }
        datasetVersionId = latest.id;
      }
    }

    if (typeof datasetVersionId !== 'string' || !UUID_PATTERN.test(datasetVersionId)) {
      sendJson(res, 400, { error: 'BAD_REQUEST: datasetVersionId must be a UUID (or pass dataset: <slug>)' });
      return true;
    }
    if (typeof querySpec !== 'string') {
      sendJson(res, 400, { error: 'UNKNOWN_QUERY_SPEC' });
      return true;
    }
    // A workspace spec carries its own parameters; a built-in spec takes none.
    let queryParams: Record<string, string | number | boolean> = {};
    const workspaceRef = parseWorkspaceSpecId(querySpec);
    if (workspaceRef) {
      const spec = await dbGetWorkspaceSpec(workspaceId, workspaceRef.slug, workspaceRef.version);
      if (!spec) {
        sendJson(res, 404, { error: 'SPEC_NOT_FOUND' });
        return true;
      }
      const coerced = coerceParams(spec.params, body['params']);
      if (!coerced.ok) {
        sendJson(res, 400, { error: `BAD_REQUEST: ${coerced.message}` });
        return true;
      }
      queryParams = coerced.values;
    } else if (!getQuerySpec(querySpec)) {
      sendJson(res, 400, { error: 'UNKNOWN_QUERY_SPEC' });
      return true;
    }

    const version = await dbGetDatasetVersion(workspaceId, datasetVersionId);
    if (!version) {
      sendJson(res, 404, { error: 'DATASET_VERSION_NOT_FOUND' });
      return true;
    }

    if (!resolvedSnapshot) {
      resolvedSnapshot = await dbGetLatestSnapshotForVersion(workspaceId, datasetVersionId);
    }

    const suppliedKey = body['idempotencyKey'];
    if (
      suppliedKey !== undefined &&
      (typeof suppliedKey !== 'string' || !suppliedKey.trim() || suppliedKey.length > 200)
    ) {
      sendJson(res, 400, { error: 'BAD_REQUEST: idempotencyKey must be a non-empty string' });
      return true;
    }
    const paramsDigest = Object.keys(queryParams).length
      ? ':' + createHash('sha256').update(JSON.stringify(queryParams, Object.keys(queryParams).sort())).digest('hex').slice(0, 16)
      : '';
    const snapshotDigest = resolvedSnapshot ? `:snap=${resolvedSnapshot.id}` : '';
    const idempotencyKey =
      typeof suppliedKey === 'string'
        ? suppliedKey
        : `analytics:${datasetVersionId}${snapshotDigest}:${querySpec}${paramsDigest}`;

    const { job, created } = await dbEnqueueJob(
      randomUUID(),
      workspaceId,
      'analytics_query',
      idempotencyKey,
      {
        datasetVersionId,
        ...(resolvedSnapshot ? { snapshotId: resolvedSnapshot.id } : {}),
        querySpec,
        params: queryParams,
        resultId: randomUUID(),
      },
      auth.principal.id
    );
    sendJson(res, created ? 201 : 200, {
      job: { id: job.id, jobType: job.jobType, state: job.state, idempotencyKey: job.idempotencyKey },
      ...(resolvedSnapshot
        ? { snapshotId: resolvedSnapshot.id, snapshotSeq: resolvedSnapshot.snapshotSeq }
        : {}),
      created,
    });
    return true;
  }

  // Poll one job: GET /api/workspaces/:id/analytics/queries/:jobId
  const statusMatch = pathname.match(QUERY_STATUS_PATH);
  if (statusMatch && req.method === 'GET') {
    const workspaceId = statusMatch[1]!;
    const jobId = statusMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    if (!requireUuid(res, jobId, 'jobId')) return true;

    const job = await dbGetAnalyticsJob(workspaceId, jobId);
    if (!job) {
      sendJson(res, 404, { error: 'JOB_NOT_FOUND' });
      return true;
    }
    const result = job.state === 'completed' ? await dbGetAnalyticsResultByJob(workspaceId, jobId) : null;
    sendJson(res, 200, {
      jobId: job.id,
      state: job.state,
      jobType: job.jobType,
      errorCode: job.errorCode,
      errorSummary: job.errorSummary,
      resultId: result?.id ?? null,
      result,
    });
    return true;
  }

  // Result rows as JSON for the dashboard: GET .../results/:resultId/rows
  const rowsMatch = pathname.match(RESULT_ROWS_PATH);
  if (rowsMatch && req.method === 'GET') {
    const workspaceId = rowsMatch[1]!;
    const resultId = rowsMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    if (!requireUuid(res, resultId, 'resultId')) return true;
    if (!(await analyticsReady(res))) return true;

    const result = await dbGetAnalyticsResult(workspaceId, resultId);
    if (!result) {
      sendJson(res, 404, { error: 'RESULT_NOT_FOUND' });
      return true;
    }
    assertWorkspaceKey(result.objectKey, workspaceId);
    const bytes = await objectStore!.get(result.objectKey);
    if (!bytes) {
      sendJson(res, 404, { error: 'RESULT_NOT_FOUND' });
      return true;
    }

    const requested = Number(url.searchParams.get('limit') ?? '');
    const rows = await readParquetRows(
      bytes,
      Number.isFinite(requested) && requested > 0 ? requested : undefined
    );
    sendJson(res, 200, { resultId, querySpec: result.querySpec, ...rows });
    return true;
  }

  // Result bytes for the explicit local backend (no presigner). Production R2
  // callers use the presigned URL the metadata route returns instead.
  const contentMatch = pathname.match(RESULT_CONTENT_PATH);
  if (contentMatch && req.method === 'GET') {
    const workspaceId = contentMatch[1]!;
    const resultId = contentMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    if (!requireUuid(res, resultId, 'resultId')) return true;
    if (!objectStore) {
      sendJson(res, 503, { error: 'ANALYTICS_NOT_CONFIGURED: no storage backend configured' });
      return true;
    }

    const result = await dbGetAnalyticsResult(workspaceId, resultId);
    if (!result) {
      sendJson(res, 404, { error: 'RESULT_NOT_FOUND' });
      return true;
    }
    assertWorkspaceKey(result.objectKey, workspaceId);
    const bytes = await objectStore.get(result.objectKey);
    if (!bytes) {
      sendJson(res, 404, { error: 'RESULT_NOT_FOUND' });
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apache.parquet',
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': `attachment; filename="${resultId}.parquet"`,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(bytes);
    return true;
  }

  // Fetch one result artifact: GET /api/workspaces/:id/analytics/results/:resultId
  const resultMatch = pathname.match(RESULT_PATH);
  if (resultMatch && req.method === 'GET') {
    const workspaceId = resultMatch[1]!;
    const resultId = resultMatch[2]!;
    if (!(await authorize(req, res, workspaceId, 'read'))) return true;
    if (!requireUuid(res, resultId, 'resultId')) return true;

    const result = await dbGetAnalyticsResult(workspaceId, resultId);
    if (!result) {
      sendJson(res, 404, { error: 'RESULT_NOT_FOUND' });
      return true;
    }

    const downloadUrl = r2Provider
      ? await r2Provider.generatePresignedDownloadUrl(result.objectKey, PRESIGNED_EXPIRY_SECONDS)
      : `/api/workspaces/${workspaceId}/analytics/results/${resultId}/content`;
    sendJson(res, 200, {
      result,
      downloadUrl,
      expiresInSeconds: r2Provider ? PRESIGNED_EXPIRY_SECONDS : 0,
    });
    return true;
  }

  return false;
}
