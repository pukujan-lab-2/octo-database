import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  slug: 'ws-one',
  member: true as boolean,
  keyWorkspace: null as string | null,
}));

vi.mock('../../src/server/auth-context', () => ({
  authenticateRequest: vi.fn(async () => ({ principal: { id: 'p1', isPlatformOwner: false }, scopes: ['read'] })),
  requireScope: vi.fn(() => true),
  scopeDenied: vi.fn(),
  keyWorkspaceMatches: vi.fn((_auth: unknown, id: string) => state.keyWorkspace === null || state.keyWorkspace === id),
}));
vi.mock('../../src/server/db', () => ({
  dbGetWorkspaceMembership: vi.fn(async () => (state.member ? { role: 'member' } : null)),
  dbGetWorkspaceById: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111', slug: state.slug })),
}));

import { handleTracesRoutes } from '../../src/routes/traces';

const WS = '11111111-1111-4111-8111-111111111111';

function call(path: string, method = 'GET') {
  const req = { method, headers: {}, url: path } as never;
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (status: number) => {
      out.status = status;
    },
    end: (body?: string) => {
      out.body = body ?? '';
    },
  } as never;
  return handleTracesRoutes(req, res, new URL(`http://octo.test${path}`)).then((handled) => ({ handled, ...out }));
}

const fetchMock = vi.fn();

describe('trace reads (#442)', () => {
  beforeEach(() => {
    state.slug = 'ws-one';
    state.member = true;
    state.keyWorkspace = null;
    process.env['OCTO_PHOENIX_URL'] = 'http://phoenix.test';
    process.env['OCTO_PHOENIX_SECRET'] = 'secret';
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response('{"data":[{"id":"s1"}],"next_cursor":null}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  it('reads the workspace slug\'s project and passes the query through', async () => {
    const result = await call(`/api/workspaces/${WS}/otel/read/spans?limit=5&status_code=ERROR`);
    expect(result.status).toBe(200);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://phoenix.test/v1/projects/ws-one/spans?limit=5&status_code=ERROR');
  });

  it('cannot be pointed at another project by the caller', async () => {
    await call(`/api/workspaces/${WS}/otel/read/spans?project=other&project_identifier=other`);
    expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(/^http:\/\/phoenix\.test\/v1\/projects\/ws-one\/spans\?/);
  });

  it('does not route resources outside the allow-list', async () => {
    for (const resource of ['datasets', 'experiments', 'prompts', '../spans', 'spans/abc']) {
      const result = await call(`/api/workspaces/${WS}/otel/read/${resource}`);
      expect(result.handled).toBe(false);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a non-member and a key bound to another workspace', async () => {
    state.member = false;
    expect((await call(`/api/workspaces/${WS}/otel/read/traces`)).status).toBe(403);
    state.member = true;
    state.keyWorkspace = '22222222-2222-4222-8222-222222222222';
    expect((await call(`/api/workspaces/${WS}/otel/read/traces`)).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers a project Phoenix has not created yet with an empty result', async () => {
    fetchMock.mockResolvedValue(new Response('{"detail":"not found"}', { status: 404 }));
    const result = await call(`/api/workspaces/${WS}/otel/read/span_annotations?span_ids=a`);
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ data: [], next_cursor: null });
  });

  it('only reads with GET', async () => {
    expect((await call(`/api/workspaces/${WS}/otel/read/spans`, 'POST')).handled).toBe(false);
  });

  it('aliases standard Phoenix GET /otel/v1/projects/<slug-or-id>/<resource> strictly for this workspace', async () => {
    // 1. Matching workspace slug forwards directly to workspace slug's spans
    const bySlug = await call(`/api/workspaces/${WS}/otel/v1/projects/ws-one/spans?limit=10`);
    expect(bySlug.status).toBe(200);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://phoenix.test/v1/projects/ws-one/spans?limit=10');

    // 2. Foreign slug is rejected with 404 and zero Phoenix calls
    fetchMock.mockReset();
    const foreignSlug = await call(`/api/workspaces/${WS}/otel/v1/projects/ws-two/spans`);
    expect(foreignSlug.status).toBe(404);
    expect(foreignSlug.body).toContain('/otel/read/spans');
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Matching Phoenix Relay Global ID (Project:23 -> UHJvamVjdDoyMw==) verifies against own project and succeeds
    const ownId = Buffer.from('Project:23').toString('base64');
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: ownId, name: 'ws-one' } }), { status: 200 }))
      .mockResolvedValueOnce(new Response('{"data":[{"id":"s1"}],"next_cursor":null}', { status: 200 }));
    const byId = await call(`/api/workspaces/${WS}/otel/v1/projects/${encodeURIComponent(ownId)}/spans?limit=3`);
    expect(byId.status).toBe(200);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://phoenix.test/v1/projects/ws-one');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://phoenix.test/v1/projects/ws-one/spans?limit=3');

    // 4. Foreign Phoenix Relay Global ID (Project:99) returns 404 without fetching spans
    const foreignId = Buffer.from('Project:99').toString('base64');
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { id: ownId, name: 'ws-one' } }), { status: 200 }));
    const badId = await call(`/api/workspaces/${WS}/otel/v1/projects/${encodeURIComponent(foreignId)}/spans`);
    expect(badId.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns a self-correcting 404 hint on bare GET /otel/v1/spans', async () => {
    const result = await call(`/api/workspaces/${WS}/otel/v1/spans`);
    expect(result.status).toBe(404);
    expect(result.body).toContain(`/api/workspaces/${WS}/otel/read/spans`);
    expect(result.body).toContain(`/api/workspaces/${WS}/otel/v1/projects/ws-one/spans`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('forwards POST /otel/v1/trace_annotations and /otel/v1/session_annotations', async () => {
    const postCall = async (path: string, body: string) => {
      const listeners = new Map<string, Array<(arg?: unknown) => void>>();
      const req = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        url: path,
        on(event: string, cb: (arg?: unknown) => void) {
          const list = listeners.get(event) ?? [];
          list.push(cb);
          listeners.set(event, list);
          if (event === 'end') {
            queueMicrotask(() => {
              for (const fn of listeners.get('data') ?? []) fn(Buffer.from(body));
              for (const fn of listeners.get('end') ?? []) fn();
            });
          }
          return req;
        },
      } as never;
      const out = { status: 0, body: '' };
      const res = {
        writeHead: (status: number) => {
          out.status = status;
        },
        end: (data?: Buffer | string) => {
          out.body = data ? data.toString() : '';
        },
      } as never;
      const handled = await handleTracesRoutes(req, res, new URL(`http://octo.test${path}`));
      return { handled, ...out };
    };

    fetchMock.mockImplementation(async () => new Response('{"data":[]}', { status: 200 }));

    const traceRes = await postCall(`/api/workspaces/${WS}/otel/v1/trace_annotations?sync=true`, '{"data":[]}');
    expect(traceRes.handled).toBe(true);
    expect(traceRes.status).toBe(200);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://phoenix.test/v1/trace_annotations?sync=true');

    const sessRes = await postCall(`/api/workspaces/${WS}/otel/v1/session_annotations?sync=true`, '{"data":[]}');
    expect(sessRes.handled).toBe(true);
    expect(sessRes.status).toBe(200);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://phoenix.test/v1/session_annotations?sync=true');
  });
});
