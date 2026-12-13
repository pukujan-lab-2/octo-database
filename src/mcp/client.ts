/**
 * Thin HTTP client for the Octo API.
 *
 * The MCP adapter is a client of the same public API every other surface uses;
 * it holds no database or provider credentials and duplicates no server policy.
 * Authority comes entirely from the bearer token: an account-wide key
 * (`octo_live_acc_`) sees every workspace the principal belongs to, while a
 * workspace-scoped key (`octo_live_ws_`) is confined to its own workspace by the
 * server, so the adapter needs no extra checks of its own.
 */

export class OctoApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`Octo API request failed (${status}): ${body}`);
    this.name = 'OctoApiError';
  }
}

export interface OctoApiOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export class OctoApi {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OctoApiOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new OctoApiError(response.status, text);
    return text ? JSON.parse(text) : null;
  }

  capabilities(): Promise<unknown> {
    return this.request('GET', '/api/capabilities');
  }

  me(): Promise<unknown> {
    return this.request('GET', '/api/me');
  }

  createWorkspace(input: {
    name: string;
    slug?: string;
    description?: string;
    retentionDays?: number;
  }): Promise<unknown> {
    return this.request('POST', '/api/workspaces', {
      name: input.name,
      ...(input.slug === undefined ? {} : { slug: input.slug }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
    });
  }

  mintKey(input: {
    name: string;
    workspaceId?: string;
    scopes?: string[];
    expiresInDays?: number;
  }): Promise<unknown> {
    return this.request('POST', '/api/keys', {
      name: input.name,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.scopes === undefined ? {} : { scopes: input.scopes }),
      ...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }),
    });
  }

  listWorkspaces(): Promise<unknown> {
    return this.request('GET', '/api/workspaces');
  }

  getWorkspace(workspaceId: string): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}`);
  }

  setWorkspaceBrief(input: { workspaceId: string; brief: string | null }): Promise<unknown> {
    return this.request('PATCH', `/api/workspaces/${encodeURIComponent(input.workspaceId)}`, {
      brief: input.brief,
    });
  }

  provisionDatabase(input: { workspaceId: string }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/database`
    );
  }

  queryWorkspaceDatabase(input: {
    workspaceId: string;
    sql: string;
    params?: unknown[];
    rowLimit?: number;
  }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/query`,
      {
        sql: input.sql,
        ...(input.params === undefined ? {} : { params: input.params }),
        ...(input.rowLimit === undefined ? {} : { rowLimit: input.rowLimit }),
      }
    );
  }

  listFiles(workspaceId: string): Promise<unknown> {
    return this.request('GET', `/api/files?workspaceId=${encodeURIComponent(workspaceId)}`);
  }

  uploadFile(input: {
    workspaceId: string;
    name: string;
    data: string;
    mimeType?: string;
  }): Promise<unknown> {
    return this.request('POST', '/api/files/upload', {
      workspaceId: input.workspaceId,
      name: input.name,
      mimeType: input.mimeType ?? 'application/octet-stream',
      data: input.data,
      dataEncoding: 'base64',
    });
  }

  // The content route returns raw bytes, not JSON, so it bypasses request()'s
  // JSON parsing and returns the bytes base64-encoded for transport over MCP.
  private async getBytes(path: string): Promise<string> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok) throw new OctoApiError(response.status, await response.text());
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.toString('base64');
  }

  downloadFile(input: {
    workspaceId: string;
    fileId: string;
    variant?: 'web_1080p' | 'web_720p' | 'web_opus' | 'web_webp' | 'pdf_optimized';
  }): Promise<string> {
    const variantPart = input.variant !== undefined ? `&variant=${encodeURIComponent(input.variant)}` : '';
    return this.getBytes(
      `/api/files/content?workspaceId=${encodeURIComponent(input.workspaceId)}&fileId=${encodeURIComponent(input.fileId)}${variantPart}`
    );
  }

  deleteFile(input: { workspaceId: string; fileId: string }): Promise<unknown> {
    return this.request(
      'DELETE',
      `/api/files/${encodeURIComponent(input.fileId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`
    );
  }

  query(input: {
    workspaceId: string;
    query?: string;
    limit?: number;
    filter?: {
      documentIds?: string[];
      titlePrefix?: string;
      latestVersionOnly?: boolean;
      collection?: string;
      collections?: string[];
      metadata?: Record<string, unknown>;
      modality?: 'text' | 'image' | 'pdf_page' | 'audio' | 'video';
    };
    rerank?: boolean;
    minSimilarity?: number;
    minScore?: number;
    minRerankScore?: number;
    space?: 'text' | 'multimodal' | 'audio' | 'both' | 'all';
    imageUrl?: string;
    includeMediaUrls?: boolean;
    graph?: boolean | { relations?: string[]; seeds?: number; hops?: 1 | 2 };
  }): Promise<unknown> {
    return this.request('POST', '/api/rag/query', {
      workspaceId: input.workspaceId,
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      ...(input.rerank === undefined ? {} : { rerank: input.rerank }),
      ...(input.minSimilarity === undefined ? {} : { minSimilarity: input.minSimilarity }),
      ...(input.minScore === undefined ? {} : { minScore: input.minScore }),
      ...(input.minRerankScore === undefined ? {} : { minRerankScore: input.minRerankScore }),
      ...(input.space === undefined ? {} : { space: input.space }),
      ...(input.imageUrl === undefined ? {} : { imageUrl: input.imageUrl }),
      ...(input.includeMediaUrls === undefined ? {} : { includeMediaUrls: input.includeMediaUrls }),
      ...(input.graph === undefined ? {} : { graph: input.graph }),
    });
  }

  ingestDocument(input: {
    workspaceId: string;
    title?: string;
    text?: string;
    mimeType?: string;
    fileId?: string;
    collection?: string;
    metadata?: Record<string, unknown>;
    externalId?: string;
    modality?: 'text' | 'image' | 'pdf_page' | 'audio' | 'video';
    mediaFileId?: string;
    locator?: Record<string, unknown>;
  }): Promise<unknown> {
    return this.request('POST', '/api/rag/documents', {
      workspaceId: input.workspaceId,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
      ...(input.fileId === undefined ? {} : { fileId: input.fileId }),
      ...(input.collection === undefined ? {} : { collection: input.collection }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.externalId === undefined ? {} : { externalId: input.externalId }),
      ...(input.modality === undefined ? {} : { modality: input.modality }),
      ...(input.mediaFileId === undefined ? {} : { mediaFileId: input.mediaFileId }),
      ...(input.locator === undefined ? {} : { locator: input.locator }),
    });
  }

  listDocuments(workspaceId: string, options: { collection?: string; titlePrefix?: string } = {}): Promise<unknown> {
    const qs = new URLSearchParams({ workspaceId });
    if (options.collection) qs.set('collection', options.collection);
    if (options.titlePrefix) qs.set('titlePrefix', options.titlePrefix);
    return this.request('GET', `/api/rag/documents?${qs.toString()}`);
  }

  getDocument(input: { workspaceId: string; documentId: string }): Promise<unknown> {
    return this.request(
      'GET',
      `/api/rag/documents/${encodeURIComponent(input.documentId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`
    );
  }

  renameDocument(input: { workspaceId: string; documentId: string; title: string }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/rag/documents/${encodeURIComponent(input.documentId)}/rename`,
      { workspaceId: input.workspaceId, title: input.title }
    );
  }

  deleteDocument(input: { workspaceId: string; documentId: string }): Promise<unknown> {
    return this.request(
      'DELETE',
      `/api/rag/documents/${encodeURIComponent(input.documentId)}?workspaceId=${encodeURIComponent(input.workspaceId)}`
    );
  }

  addDocumentLinks(input: {
    workspaceId: string;
    links: Array<{ fromDocumentId: string; toDocumentId: string; relation: string }>;
  }): Promise<unknown> {
    return this.request('POST', '/api/rag/links', { workspaceId: input.workspaceId, links: input.links });
  }

  listDocumentLinks(input: { workspaceId: string; documentId?: string }): Promise<unknown> {
    const params = new URLSearchParams({ workspaceId: input.workspaceId });
    if (input.documentId !== undefined) params.set('documentId', input.documentId);
    return this.request('GET', `/api/rag/links?${params}`);
  }

  removeDocumentLink(input: {
    workspaceId: string;
    fromDocumentId: string;
    toDocumentId: string;
    relation: string;
  }): Promise<unknown> {
    const params = new URLSearchParams(input);
    return this.request('DELETE', `/api/rag/links?${params}`);
  }

  graphQuery(input: {
    workspaceId: string;
    query: string;
    namespace?: string;
    language?: 'cypher' | 'sql' | 'gremlin';
    params?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<unknown> {
    return this.request('POST', '/api/graph/query', {
      workspaceId: input.workspaceId,
      query: input.query,
      ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.params === undefined ? {} : { params: input.params }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
  }

  graphExecute(input: {
    workspaceId: string;
    command: string;
    namespace?: string;
    language?: 'cypher' | 'sql' | 'gremlin';
    params?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<unknown> {
    return this.request('POST', '/api/graph/execute', {
      workspaceId: input.workspaceId,
      command: input.command,
      ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
      ...(input.language === undefined ? {} : { language: input.language }),
      ...(input.params === undefined ? {} : { params: input.params }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    });
  }

  graphUpsert(input: {
    workspaceId: string;
    namespace?: string;
    nodes?: Array<{ type: string; key: string; properties?: Record<string, unknown> }>;
    edges?: Array<{
      type: string;
      fromType: string;
      fromKey: string;
      toType: string;
      toKey: string;
      key?: string;
      properties?: Record<string, unknown>;
    }>;
  }): Promise<unknown> {
    return this.request('POST', '/api/graph/upsert', {
      workspaceId: input.workspaceId,
      ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
      ...(input.nodes === undefined ? {} : { nodes: input.nodes }),
      ...(input.edges === undefined ? {} : { edges: input.edges }),
    });
  }

  graphSchema(input: { workspaceId: string; namespace?: string }): Promise<unknown> {
    const params = new URLSearchParams({ workspaceId: input.workspaceId });
    if (input.namespace !== undefined) params.set('namespace', input.namespace);
    return this.request('GET', `/api/graph/schema?${params.toString()}`);
  }

  graphNamespaces(input: { workspaceId: string }): Promise<unknown> {
    const params = new URLSearchParams({ workspaceId: input.workspaceId });
    return this.request('GET', `/api/graph/namespaces?${params.toString()}`);
  }

  graphProject(input: { workspaceId: string }): Promise<unknown> {
    return this.request('POST', '/api/graph/project', { workspaceId: input.workspaceId });
  }

  graphHealth(input: { workspaceId: string }): Promise<unknown> {
    const params = new URLSearchParams({ workspaceId: input.workspaceId });
    return this.request('GET', `/api/graph/health?${params.toString()}`);
  }

  recordEpistemic(input: Record<string, unknown> & { workspaceId: string; kind: string }): Promise<unknown> {
    return this.request('POST', '/api/epistemic/record', input);
  }

  claimsAsOf(input: { workspaceId: string; asOfRecorded: string; asOfValid?: string }): Promise<unknown> {
    const params = new URLSearchParams({
      workspaceId: input.workspaceId,
      asOfRecorded: input.asOfRecorded,
    });
    if (input.asOfValid !== undefined) params.set('asOfValid', input.asOfValid);
    return this.request('GET', `/api/epistemic/claims-as-of?${params.toString()}`);
  }

  beliefAsOf(input: {
    workspaceId: string;
    perspectiveId: string;
    claimId: string;
    asOfRecorded: string;
    asOfValid?: string;
  }): Promise<unknown> {
    const params = new URLSearchParams({
      workspaceId: input.workspaceId,
      perspectiveId: input.perspectiveId,
      claimId: input.claimId,
      asOfRecorded: input.asOfRecorded,
    });
    if (input.asOfValid !== undefined) params.set('asOfValid', input.asOfValid);
    return this.request('GET', `/api/epistemic/belief-as-of?${params.toString()}`);
  }

  listOpsEvents(input: { workspaceId: string; errorCode?: string }): Promise<unknown> {
    const params = new URLSearchParams({ workspaceId: input.workspaceId });
    if (input.errorCode !== undefined) params.set('errorCode', input.errorCode);
    return this.request('GET', `/api/ops/events?${params.toString()}`);
  }

  readTraceData(input: { workspaceId: string; resource: string; query?: Record<string, string | number> }): Promise<unknown> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input.query ?? {})) params.set(key, String(value));
    const search = params.toString();
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/read/${input.resource}${search ? `?${search}` : ''}`
    );
  }

  /** Posts eval scores as Phoenix span annotations (JSON body). */
  recordEvalScores(input: { workspaceId: string; data: unknown[] }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/span_annotations?sync=true`,
      { data: input.data }
    );
  }

  listPrompts(input: { workspaceId: string; name?: string; limit?: number }): Promise<unknown> {
    const params = new URLSearchParams();
    if (input.name !== undefined) params.set('name', input.name);
    if (input.limit !== undefined) params.set('limit', String(input.limit));
    const qs = params.toString();
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/prompts${qs ? `?${qs}` : ''}`
    );
  }

  createPromptVersion(input: {
    workspaceId: string;
    name: string;
    promptDescription?: string;
    promptMetadata?: Record<string, unknown>;
    version: Record<string, unknown>;
  }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/prompts`,
      {
        prompt: {
          name: input.name,
          ...(input.promptDescription !== undefined ? { description: input.promptDescription } : {}),
          ...(input.promptMetadata !== undefined ? { metadata: input.promptMetadata } : {}),
        },
        version: input.version,
      }
    );
  }

  getPrompt(input: { workspaceId: string; name?: string; tag?: string; versionId?: string }): Promise<unknown> {
    const ws = encodeURIComponent(input.workspaceId);
    if (input.versionId) {
      return this.request('GET', `/api/workspaces/${ws}/otel/v1/prompt_versions/${encodeURIComponent(input.versionId)}`);
    }
    if (!input.name) throw new Error('Provide either name or versionId');
    if (input.tag) {
      return this.request(
        'GET',
        `/api/workspaces/${ws}/otel/v1/prompts/${encodeURIComponent(input.name)}/tags/${encodeURIComponent(input.tag)}`
      );
    }
    return this.request('GET', `/api/workspaces/${ws}/otel/v1/prompts/${encodeURIComponent(input.name)}/latest`);
  }

  listPromptVersions(input: { workspaceId: string; name: string; limit?: number }): Promise<unknown> {
    const qs = input.limit !== undefined ? `?limit=${input.limit}` : '';
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/prompts/${encodeURIComponent(input.name)}/versions${qs}`
    );
  }

  tagPromptVersion(input: {
    workspaceId: string;
    versionId: string;
    tag: string;
    description?: string;
  }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/prompt_versions/${encodeURIComponent(input.versionId)}/tags`,
      {
        name: input.tag,
        ...(input.description !== undefined ? { description: input.description } : {}),
      }
    );
  }

  deletePrompt(input: { workspaceId: string; name: string }): Promise<unknown> {
    return this.request(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/v1/prompts/${encodeURIComponent(input.name)}`
    );
  }

  getUxAnalytics(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/ux-analytics`);
  }

  enableUxAnalytics(input: { workspaceId: string; domain: string }): Promise<unknown> {
    return this.request('POST', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/ux-analytics`, {
      domain: input.domain,
    });
  }

  readUxAnalytics(input: { workspaceId: string; resource: string; query?: Record<string, string | number> }): Promise<unknown> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input.query ?? {})) params.set(key, String(value));
    const search = params.toString();
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/ux-analytics/read/${input.resource}${search ? `?${search}` : ''}`
    );
  }

  getTraceLink(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/otel/link`);
  }

  getOpsSummary(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/ops/summary?workspaceId=${encodeURIComponent(input.workspaceId)}`);
  }

  registerDataset(input: {
    workspaceId: string;
    dataset: string;
    name?: string;
    schema: Array<{ name: string; type: string }>;
    provenance: Record<string, unknown>;
    watermark?: string;
    idempotencyKey?: string;
    append?: boolean;
    parts: Array<{ partition: string; dataBase64: string }>;
  }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/datasets`,
      {
        dataset: input.dataset,
        format: 'parquet',
        ...(input.name === undefined ? {} : { name: input.name }),
        schema: input.schema,
        provenance: input.provenance,
        ...(input.watermark === undefined ? {} : { watermark: input.watermark }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.append === undefined ? {} : { append: input.append }),
        parts: input.parts,
      }
    );
  }

  submitAnalyticsQuery(input: {
    workspaceId: string;
    datasetVersionId?: string;
    dataset?: string;
    snapshotId?: string;
    snapshotSeq?: number;
    querySpec: string;
    params?: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/queries`,
      {
        ...(input.datasetVersionId === undefined ? {} : { datasetVersionId: input.datasetVersionId }),
        ...(input.dataset === undefined ? {} : { dataset: input.dataset }),
        ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
        ...(input.snapshotSeq === undefined ? {} : { snapshotSeq: input.snapshotSeq }),
        querySpec: input.querySpec,
        ...(input.params === undefined ? {} : { params: input.params }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      }
    );
  }

  registerAnalyticsSpec(input: {
    workspaceId: string;
    slug: string;
    dataset: string;
    sql: string;
    params?: Array<{ name: string; type: string }>;
  }): Promise<unknown> {
    const { workspaceId, ...body } = input;
    return this.request('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/analytics/specs`, body);
  }

  listAnalyticsSpecs(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/specs`);
  }

  createAnalyticsSchedule(input: {
    workspaceId: string;
    spec: string;
    dataset: string;
    params?: Record<string, unknown>;
    everyMinutes: number;
    sink: { table: string; mode: 'replace' | 'upsert'; keys?: string[] };
  }): Promise<unknown> {
    const { workspaceId, ...body } = input;
    return this.request('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/analytics/schedules`, body);
  }

  listAnalyticsSchedules(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/schedules`);
  }

  createAnalyticsExport(input: {
    workspaceId: string;
    dataset: string;
    sourceSchema?: string;
    sourceTable: string;
    watermarkColumn?: string;
    mode?: 'snapshot' | 'append';
    everyMinutes: number;
  }): Promise<unknown> {
    const { workspaceId, ...body } = input;
    return this.request('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/analytics/exports`, body);
  }

  listAnalyticsExports(input: { workspaceId: string }): Promise<unknown> {
    return this.request('GET', `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/exports`);
  }

  runAnalyticsExport(input: { workspaceId: string; exportId: string; idempotencyKey?: string }): Promise<unknown> {
    const { workspaceId, exportId, ...body } = input;
    return this.request(
      'POST',
      `/api/workspaces/${encodeURIComponent(workspaceId)}/analytics/exports/${encodeURIComponent(exportId)}/run`,
      body
    );
  }

  getAnalyticsQueryStatus(input: { workspaceId: string; jobId: string }): Promise<unknown> {
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/queries/${encodeURIComponent(input.jobId)}`
    );
  }

  getAnalyticsResult(input: { workspaceId: string; resultId: string }): Promise<unknown> {
    return this.request(
      'GET',
      `/api/workspaces/${encodeURIComponent(input.workspaceId)}/analytics/results/${encodeURIComponent(input.resultId)}`
    );
  }

  retryJob(input: { workspaceId: string; jobId: string }): Promise<unknown> {
    return this.request(
      'POST',
      `/api/jobs/${encodeURIComponent(input.jobId)}/retry?workspaceId=${encodeURIComponent(input.workspaceId)}`
    );
  }
}
