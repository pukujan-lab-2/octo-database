/**
 * Octo MCP Cold-Start Eval Submitter (Slice M10B).
 *
 * Parses a Promptfoo JSON eval report and ships it into Octo's own surfaces:
 *   1. OpenTelemetry traces -> POST /api/workspaces/:id/otel/v1/traces
 *   2. Phoenix span annotations -> POST /api/workspaces/:id/otel/v1/span_annotations?sync=true
 *   3. Raw eval report JSON -> POST /api/files/upload
 *   4. Optional (`--file-issues`): deduplicated `eval-regression` GitHub issues
 *      keyed strictly by `(case_id, failure_class)` via `gh`.
 *
 * Pure builder/grouping functions are exported for deterministic unit tests.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export interface EvalCaseResult {
  caseId: string;
  category: string;
  failureClass: string;
  provider: string;
  mcpMode: 'full' | 'surfaces' | 'thin' | 'unknown';
  pass: boolean;
  score: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  error: string | null;
  outputSnippet: string;
}

export interface EvalRunSummary {
  runId: string;
  timestamp: string;
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  results: EvalCaseResult[];
}

export interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export interface OtlpTracesPayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface PhoenixSpanAnnotation {
  span_id: string;
  name: string;
  annotator_kind: 'CODE' | 'LLM' | 'HUMAN';
  result: {
    score: number;
    label: 'PASS' | 'FAIL';
    explanation: string;
  };
}

export interface EvalRegressionGroup {
  caseId: string;
  failureClass: string;
  fingerprint: string;
  fingerprintMarker: string;
  failures: EvalCaseResult[];
}

export interface ExistingGitHubIssue {
  number: number;
  title: string;
  body: string;
}

export interface GhRunner {
  listOpenRegressionIssues(): ExistingGitHubIssue[];
  createIssue(title: string, body: string, labels: string[]): { number?: number; url: string };
  commentIssue(issueNumber: number, body: string): void;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function inferMcpMode(providerLabel: string): EvalCaseResult['mcpMode'] {
  const lower = providerLabel.toLowerCase();
  if (lower.includes('mode=thin') || lower.includes('| thin')) return 'thin';
  if (lower.includes('surfaces=')) return 'surfaces';
  if (lower.includes('/mcp')) return 'full';
  return 'unknown';
}

function extractRawResultRows(raw: unknown): Array<Record<string, unknown>> {
  if (!raw || typeof raw !== 'object') return [];
  const root = raw as Record<string, unknown>;
  const outer = root['results'];
  if (Array.isArray(outer)) {
    return outer.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
  }
  if (outer && typeof outer === 'object') {
    const inner = (outer as Record<string, unknown>)['results'];
    if (Array.isArray(inner)) {
      return inner.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
    }
  }
  return [];
}

/** Parses Promptfoo JSON output (v2 or v3 structure) into a normalized EvalRunSummary. */
export function parsePromptfooOutput(raw: unknown): EvalRunSummary {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const timestamp = asString(root['timestamp']) || new Date().toISOString();
  const runId =
    asString(root['evalId']) ||
    `eval-${createHash('sha256').update(timestamp).digest('hex').slice(0, 12)}`;

  const rows = extractRawResultRows(raw);
  const results: EvalCaseResult[] = rows.map((row, index) => {
    const vars = (row['vars'] && typeof row['vars'] === 'object' ? row['vars'] : {}) as Record<string, unknown>;
    const providerObj =
      row['provider'] && typeof row['provider'] === 'object'
        ? (row['provider'] as Record<string, unknown>)
        : null;
    const providerLabel =
      asString(providerObj?.['label']) ||
      asString(providerObj?.['id']) ||
      asString(row['provider']) ||
      'unknown-provider';

    const responseObj =
      row['response'] && typeof row['response'] === 'object'
        ? (row['response'] as Record<string, unknown>)
        : null;
    const tokenUsage =
      (responseObj?.['tokenUsage'] && typeof responseObj['tokenUsage'] === 'object'
        ? (responseObj['tokenUsage'] as Record<string, unknown>)
        : null) ??
      (row['tokenUsage'] && typeof row['tokenUsage'] === 'object'
        ? (row['tokenUsage'] as Record<string, unknown>)
        : null);

    const grading =
      row['gradingResult'] && typeof row['gradingResult'] === 'object'
        ? (row['gradingResult'] as Record<string, unknown>)
        : null;

    const pass = typeof row['success'] === 'boolean' ? row['success'] : Boolean(grading?.['pass']);
    const score = asNumber(row['score'], pass ? 1 : 0);
    const error =
      asString(row['error']) ||
      (!pass ? asString(grading?.['reason']) : '') ||
      null;

    const rawOutput =
      asString(responseObj?.['output']) ||
      asString(row['output']) ||
      (responseObj?.['output'] !== undefined ? JSON.stringify(responseObj['output']) : '');

    return {
      caseId: asString(vars['case_id']) || `case-${index + 1}`,
      category: asString(vars['category']) || 'unknown',
      failureClass: asString(vars['failure_class']) || 'unspecified_failure',
      provider: providerLabel,
      mcpMode: inferMcpMode(providerLabel),
      pass,
      score,
      latencyMs: asNumber(row['latencyMs'], 0),
      promptTokens: asNumber(tokenUsage?.['prompt'], 0),
      completionTokens: asNumber(tokenUsage?.['completion'], 0),
      error,
      outputSnippet: rawOutput.slice(0, 400),
    };
  });

  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  const failed = total - passed;
  return {
    runId,
    timestamp,
    total,
    passed,
    failed,
    passRate: total === 0 ? 1 : Number((passed / total).toFixed(4)),
    results,
  };
}

function deterministicHex(seed: string, bytes: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, bytes * 2);
}

export function resultSpanKey(result: EvalCaseResult, index: number): string {
  return `${result.caseId}::${result.provider}::${index}`;
}

/** Builds an OTLP/HTTP JSON traces payload for Octo `/api/workspaces/:id/otel/v1/traces`. */
export function buildOtlpTracesPayload(
  summary: EvalRunSummary,
  options: { serviceName?: string } = {}
): { payload: OtlpTracesPayload; spanIdsByKey: Map<string, string> } {
  const serviceName = options.serviceName ?? 'octo-mcp-cold-start-eval';
  const traceId = deterministicHex(`trace:${summary.runId}`, 16);
  const rootSpanId = deterministicHex(`root:${summary.runId}`, 8);
  const baseMs = Number.isFinite(Date.parse(summary.timestamp)) ? Date.parse(summary.timestamp) : Date.now();
  const spanIdsByKey = new Map<string, string>();

  const NS_PER_MS = BigInt(1_000_000);
  let cursorMs = baseMs;
  const childSpans: OtlpSpan[] = summary.results.map((result, index) => {
    const key = resultSpanKey(result, index);
    const spanId = deterministicHex(`span:${summary.runId}:${key}`, 8);
    spanIdsByKey.set(key, spanId);
    const durationMs = Math.max(1, Math.round(result.latencyMs || 1));
    const startNs = BigInt(cursorMs) * NS_PER_MS;
    const endNs = BigInt(cursorMs + durationMs) * NS_PER_MS;
    cursorMs += durationMs;

    const attributes: OtlpAttribute[] = [
      { key: 'openinference.span.kind', value: { stringValue: 'EVALUATOR' } },
      { key: 'eval.run_id', value: { stringValue: summary.runId } },
      { key: 'eval.case_id', value: { stringValue: result.caseId } },
      { key: 'eval.category', value: { stringValue: result.category } },
      { key: 'eval.failure_class', value: { stringValue: result.failureClass } },
      { key: 'eval.provider', value: { stringValue: result.provider } },
      { key: 'eval.mcp_mode', value: { stringValue: result.mcpMode } },
      { key: 'eval.pass', value: { boolValue: result.pass } },
      { key: 'eval.score', value: { doubleValue: result.score } },
      { key: 'llm.token_count.prompt', value: { intValue: String(Math.round(result.promptTokens)) } },
      { key: 'llm.token_count.completion', value: { intValue: String(Math.round(result.completionTokens)) } },
    ];
    if (result.error) {
      attributes.push({ key: 'eval.error', value: { stringValue: result.error.slice(0, 500) } });
    }

    return {
      traceId,
      spanId,
      parentSpanId: rootSpanId,
      name: `mcp_cold_start:${result.caseId}`,
      kind: 1,
      startTimeUnixNano: startNs.toString(),
      endTimeUnixNano: endNs.toString(),
      attributes,
      status: result.pass
        ? { code: 1 }
        : { code: 2, message: result.error ?? `Failed ${result.failureClass}` },
    };
  });

  const rootStartNs = BigInt(baseMs) * NS_PER_MS;
  const rootEndNs = BigInt(Math.max(baseMs + 1, cursorMs)) * NS_PER_MS;
  const rootSpan: OtlpSpan = {
    traceId,
    spanId: rootSpanId,
    name: 'mcp_cold_start_eval_run',
    kind: 1,
    startTimeUnixNano: rootStartNs.toString(),
    endTimeUnixNano: rootEndNs.toString(),
    attributes: [
      { key: 'openinference.span.kind', value: { stringValue: 'CHAIN' } },
      { key: 'eval.run_id', value: { stringValue: summary.runId } },
      { key: 'eval.total', value: { intValue: String(summary.total) } },
      { key: 'eval.passed', value: { intValue: String(summary.passed) } },
      { key: 'eval.failed', value: { intValue: String(summary.failed) } },
      { key: 'eval.pass_rate', value: { doubleValue: summary.passRate } },
    ],
    status: summary.failed === 0 ? { code: 1 } : { code: 2, message: `${summary.failed}/${summary.total} failed` },
  };

  return {
    payload: {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: serviceName } },
              { key: 'eval.suite', value: { stringValue: 'mcp-cold-start' } },
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'octo.eval.mcp_cold_start', version: '1.0.0' },
              spans: [rootSpan, ...childSpans],
            },
          ],
        },
      ],
    },
    spanIdsByKey,
  };
}

/** Builds Phoenix span annotations payload for `/api/workspaces/:id/otel/v1/span_annotations?sync=true`. */
export function buildPhoenixAnnotationsPayload(
  summary: EvalRunSummary,
  spanIdsByKey: Map<string, string>
): { data: PhoenixSpanAnnotation[] } {
  const data: PhoenixSpanAnnotation[] = [];
  summary.results.forEach((result, index) => {
    const spanId = spanIdsByKey.get(resultSpanKey(result, index));
    if (!spanId) return;
    data.push({
      span_id: spanId,
      name: 'cold_start_pass',
      annotator_kind: 'CODE',
      result: {
        score: result.score,
        label: result.pass ? 'PASS' : 'FAIL',
        explanation: result.pass
          ? `${result.caseId} passed on ${result.provider} (${result.mcpMode})`
          : `${result.caseId} [${result.failureClass}] failed on ${result.provider}: ${result.error ?? 'assertion failed'}`,
      },
    });
  });
  return { data };
}

/** Deterministic deduplication key strictly scoped to `(case_id, failure_class)`. */
export function regressionFingerprint(caseId: string, failureClass: string): string {
  const normalized = `${caseId.trim().toLowerCase()}::${failureClass.trim().toLowerCase()}`;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function regressionFingerprintMarker(caseId: string, failureClass: string): string {
  const fp = regressionFingerprint(caseId, failureClass);
  return `<!-- octo-eval-fingerprint:${fp} case_id=${caseId} failure_class=${failureClass} -->`;
}

/** Groups failing eval cases by `(case_id, failure_class)` for deduplicated issue filing. */
export function groupRegressions(summary: EvalRunSummary): EvalRegressionGroup[] {
  const byKey = new Map<string, EvalRegressionGroup>();
  for (const result of summary.results) {
    if (result.pass) continue;
    const fp = regressionFingerprint(result.caseId, result.failureClass);
    const existing = byKey.get(fp);
    if (existing) {
      existing.failures.push(result);
    } else {
      byKey.set(fp, {
        caseId: result.caseId,
        failureClass: result.failureClass,
        fingerprint: fp,
        fingerprintMarker: regressionFingerprintMarker(result.caseId, result.failureClass),
        failures: [result],
      });
    }
  }
  return Array.from(byKey.values());
}

export function buildRegressionIssueContent(
  group: EvalRegressionGroup,
  meta: { runId: string; timestamp: string; reportFileId?: string }
): { title: string; body: string; labels: string[] } {
  const title = `[eval-regression] ${group.caseId} (${group.failureClass})`;
  const rows = group.failures.map(
    (f) =>
      `- **Provider:** \`${f.provider}\` (\`${f.mcpMode}\`) | **Score:** ${f.score} | **Error:** ${f.error ?? 'assertion failed'}`
  );
  const body = [
    group.fingerprintMarker,
    `## Cold-Start MCP Eval Regression`,
    '',
    `- **Case ID:** \`${group.caseId}\``,
    `- **Failure Class:** \`${group.failureClass}\``,
    `- **Run ID:** \`${meta.runId}\` (${meta.timestamp})`,
    ...(meta.reportFileId ? [`- **Octo Report File ID:** \`${meta.reportFileId}\``] : []),
    '',
    '### Failing Runs',
    ...rows,
  ].join('\n');

  return { title, body, labels: ['eval-regression'] };
}

/** Creates or updates deduplicated `eval-regression` issues keyed by `(case_id, failure_class)`. */
export function reconcileRegressionIssues(
  groups: EvalRegressionGroup[],
  meta: { runId: string; timestamp: string; reportFileId?: string },
  gh: GhRunner
): Array<{ action: 'created' | 'updated'; fingerprint: string; issueNumber?: number }> {
  if (groups.length === 0) return [];
  const openIssues = gh.listOpenRegressionIssues();
  const actions: Array<{ action: 'created' | 'updated'; fingerprint: string; issueNumber?: number }> = [];

  for (const group of groups) {
    const { title, body, labels } = buildRegressionIssueContent(group, meta);
    const match = openIssues.find(
      (issue) =>
        issue.body.includes(`octo-eval-fingerprint:${group.fingerprint}`) ||
        issue.title.trim() === title
    );
    if (match) {
      gh.commentIssue(match.number, body);
      actions.push({ action: 'updated', fingerprint: group.fingerprint, issueNumber: match.number });
    } else {
      const created = gh.createIssue(title, body, labels);
      actions.push({ action: 'created', fingerprint: group.fingerprint, issueNumber: created.number });
    }
  }
  return actions;
}

export function createGhCliRunner(repo?: string): GhRunner {
  const repoArgs = repo ? ['-R', repo] : [];
  return {
    listOpenRegressionIssues() {
      const raw = execFileSync(
        'gh',
        ['issue', 'list', ...repoArgs, '--label', 'eval-regression', '--state', 'open', '--limit', '200', '--json', 'number,title,body'],
        { encoding: 'utf8' }
      );
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as ExistingGitHubIssue[]) : [];
    },
    createIssue(title: string, body: string, labels: string[]) {
      const args = ['issue', 'create', ...repoArgs, '--title', title, '--body', body];
      for (const label of labels) args.push('--label', label);
      const url = execFileSync('gh', args, { encoding: 'utf8' }).trim();
      const match = url.match(/\/issues\/(\d+)$/);
      return { url, number: match ? Number(match[1]) : undefined };
    },
    commentIssue(issueNumber: number, body: string) {
      execFileSync('gh', ['issue', 'comment', String(issueNumber), ...repoArgs, '--body', body], {
        encoding: 'utf8',
      });
    },
  };
}

export interface SubmitEvalOptions {
  baseUrl: string;
  token: string;
  workspaceId: string;
  rawReport: unknown;
  fileIssues?: boolean;
  repo?: string;
  fetchImpl?: typeof fetch;
  ghRunner?: GhRunner;
}

export async function submitEvalRunToOcto(options: SubmitEvalOptions): Promise<{
  summary: EvalRunSummary;
  tracesStatus: number;
  annotationsStatus: number;
  uploadStatus: number;
  reportFileId?: string;
  issueActions: Array<{ action: 'created' | 'updated'; fingerprint: string; issueNumber?: number }>;
}> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const authHeaders = { Authorization: `Bearer ${options.token}` };
  const ws = encodeURIComponent(options.workspaceId);

  const summary = parsePromptfooOutput(options.rawReport);
  const { payload: tracesPayload, spanIdsByKey } = buildOtlpTracesPayload(summary);
  const annotationsPayload = buildPhoenixAnnotationsPayload(summary, spanIdsByKey);

  const tracesRes = await fetchImpl(`${baseUrl}/api/workspaces/${ws}/otel/v1/traces`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(tracesPayload),
  });

  const annotationsRes = await fetchImpl(
    `${baseUrl}/api/workspaces/${ws}/otel/v1/span_annotations?sync=true`,
    {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify(annotationsPayload),
    }
  );

  const reportJson = JSON.stringify({ summary, rawReport: options.rawReport }, null, 2);
  const uploadRes = await fetchImpl(`${baseUrl}/api/files/upload`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: options.workspaceId,
      name: `evals/mcp-cold-start/${summary.runId}.json`,
      mimeType: 'application/json',
      data: Buffer.from(reportJson, 'utf8').toString('base64'),
      dataEncoding: 'base64',
    }),
  });

  let reportFileId: string | undefined;
  try {
    const uploadBody = (await uploadRes.json()) as { id?: string; file?: { id?: string } };
    reportFileId = uploadBody?.id ?? uploadBody?.file?.id;
  } catch {
    reportFileId = undefined;
  }

  let issueActions: Array<{ action: 'created' | 'updated'; fingerprint: string; issueNumber?: number }> = [];
  if (options.fileIssues) {
    const groups = groupRegressions(summary);
    const gh = options.ghRunner ?? createGhCliRunner(options.repo);
    issueActions = reconcileRegressionIssues(
      groups,
      { runId: summary.runId, timestamp: summary.timestamp, reportFileId },
      gh
    );
  }

  return {
    summary,
    tracesStatus: tracesRes.status,
    annotationsStatus: annotationsRes.status,
    uploadStatus: uploadRes.status,
    reportFileId,
    issueActions,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const reportPath = args.find((arg) => !arg.startsWith('--'));
  const fileIssues = args.includes('--file-issues');
  const repoFlagIndex = args.indexOf('--repo');
  const repo = repoFlagIndex >= 0 ? args[repoFlagIndex + 1] : process.env['OCTO_EVAL_GITHUB_REPO'];

  if (!reportPath) {
    console.error('Usage: npx tsx evals/mcp-cold-start/submit-to-octo.ts <promptfoo-output.json> [--file-issues] [--repo owner/repo]');
    process.exit(1);
  }

  const baseUrl = process.env['OCTO_MCP_BASE_URL'] ?? 'http://127.0.0.1:3001';
  const token = process.env['OCTO_MCP_TOKEN'];
  const workspaceId = process.env['OCTO_EVAL_WORKSPACE_ID'];
  if (!token || !workspaceId) {
    console.error('OCTO_MCP_TOKEN and OCTO_EVAL_WORKSPACE_ID are required.');
    process.exit(1);
  }

  const rawReport = JSON.parse(readFileSync(reportPath, 'utf8')) as unknown;
  const result = await submitEvalRunToOcto({
    baseUrl,
    token,
    workspaceId,
    rawReport,
    fileIssues,
    repo,
  });

  console.log(
    JSON.stringify(
      {
        runId: result.summary.runId,
        passed: result.summary.passed,
        failed: result.summary.failed,
        total: result.summary.total,
        passRate: result.summary.passRate,
        tracesStatus: result.tracesStatus,
        annotationsStatus: result.annotationsStatus,
        uploadStatus: result.uploadStatus,
        reportFileId: result.reportFileId ?? null,
        issueActions: result.issueActions,
      },
      null,
      2
    )
  );
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
