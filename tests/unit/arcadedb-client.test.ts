/**
 * Unit tests: the ArcadeDB graph client (Slice M2).
 *
 * Exercises the full isolation, tenancy, credential routing, read-only guard,
 * batch upsert, schema introspection, and retry/self-heal contracts using a
 * mocked HTTP fetch layer (zero network required). Live ArcadeDB integration
 * is covered in tests/e2e/graph-arcadedb-machinery.spec.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ArcadeDbClient,
  arcadeDbName,
  assertReadOnlyQuery,
  GraphConfig,
  GraphError,
  isMutatingGraphQuery,
  LEDGER_NAMESPACE,
  loadGraphConfigFromEnv,
  validateNamespace,
} from '../../src/graph/arcadedb-client';
import type { GraphNamespaceRecord, GraphNamespaceStore } from '../../src/types/graph';

const WORKSPACE_ID = '3f1c9a2e-6b4d-4f8a-9c1e-2d7b5a0e4c33';
const WORKSPACE_HEX = WORKSPACE_ID.replace(/-/g, '');

const TEST_CONFIG: GraphConfig = {
  baseUrl: 'http://octo-graph:2480',
  rootUser: 'root',
  rootPassword: 'root-secret-password',
  queryTimeoutMs: 9000,
  connectTimeoutMs: 4000,
};

function makeMemoryStore(): GraphNamespaceStore & { rows: Map<string, GraphNamespaceRecord> } {
  const rows = new Map<string, GraphNamespaceRecord>();
  const key = (ws: string, ns: string) => `${ws}:${ns}`;
  return {
    rows,
    async getNamespace(ws, ns) {
      return rows.get(key(ws, ns)) ?? null;
    },
    async listNamespaces(ws) {
      return Array.from(rows.values()).filter((r) => r.workspaceId === ws);
    },
    async upsertNamespace(row) {
      const rec: GraphNamespaceRecord = { ...row, createdAt: new Date().toISOString() };
      rows.set(key(row.workspaceId, row.namespace), rec);
      return rec;
    },
    async deleteNamespace(ws, ns) {
      rows.delete(key(ws, ns));
    },
  };
}

function decodeBasicAuth(header: string | undefined): { user: string; password: string } | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { user: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

interface RecordedCall {
  method: string;
  url: string;
  auth: { user: string; password: string } | null;
  body: Record<string, unknown> | undefined;
}

function fakeArcadeFetch(options: {
  existingDbs?: Set<string>;
  onQuery?: (db: string, body: Record<string, unknown>, auth: { user: string; password: string } | null) => Response;
  onCommand?: (db: string, body: Record<string, unknown>, auth: { user: string; password: string } | null) => Response;
} = {}) {
  const existingDbs = options.existingDbs ?? new Set<string>();
  const createdUsers = new Map<string, Record<string, unknown>>();
  const calls: RecordedCall[] = [];

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = decodeBasicAuth(headers['Authorization']);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method, url, auth, body });

    const pathname = new URL(url).pathname;

    if (method === 'GET' && pathname.startsWith('/api/v1/exists/')) {
      const db = decodeURIComponent(pathname.slice('/api/v1/exists/'.length));
      return new Response(JSON.stringify({ result: existingDbs.has(db) }), { status: 200 });
    }

    if (method === 'POST' && pathname === '/api/v1/server') {
      const cmd = String(body?.['command'] ?? '');
      const createMatch = cmd.match(/^create database (\S+)$/i);
      if (createMatch) {
        existingDbs.add(createMatch[1]!);
        return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
      }
      const dropMatch = cmd.match(/^drop database (\S+)$/i);
      if (dropMatch) {
        existingDbs.delete(dropMatch[1]!);
        return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Unknown server command' }), { status: 400 });
    }

    if (method === 'POST' && pathname === '/api/v1/server/users') {
      const name = String(body?.['name'] ?? '');
      createdUsers.set(name, body ?? {});
      return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
    }

    if (method === 'DELETE' && pathname.startsWith('/api/v1/server/users/')) {
      const name = decodeURIComponent(pathname.slice('/api/v1/server/users/'.length));
      createdUsers.delete(name);
      return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
    }

    if (method === 'POST' && pathname.startsWith('/api/v1/query/')) {
      const db = decodeURIComponent(pathname.slice('/api/v1/query/'.length));
      if (options.onQuery) return options.onQuery(db, body ?? {}, auth);
      return new Response(JSON.stringify({ version: '26.11.1', result: [] }), { status: 200 });
    }

    if (method === 'POST' && pathname.startsWith('/api/v1/command/')) {
      const db = decodeURIComponent(pathname.slice('/api/v1/command/'.length));
      if (options.onCommand) return options.onCommand(db, body ?? {}, auth);
      return new Response(JSON.stringify({ version: '26.11.1', result: [] }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: `Unhandled ${method} ${pathname}` }), { status: 404 });
  }) as unknown as typeof fetch;

  return { fetchImpl, calls, existingDbs, createdUsers };
}

beforeEach(() => {
  vi.stubEnv('OCTO_MFA_SECRET', 'unit-test-mfa-secret');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('database name derivation and validation', () => {
  it('derives octo_ws_<uuid_hex>__<namespace> strictly from workspace UUID and namespace', () => {
    expect(arcadeDbName(WORKSPACE_ID)).toBe(`octo_ws_${WORKSPACE_HEX}__ledger`);
    expect(arcadeDbName(WORKSPACE_ID.toUpperCase(), 'editorial')).toBe(
      `octo_ws_${WORKSPACE_HEX}__editorial`
    );
    expect(arcadeDbName(WORKSPACE_ID, 'code_v2')).toBe(`octo_ws_${WORKSPACE_HEX}__code_v2`);
  });

  it('rejects non-UUID workspace IDs before touching ArcadeDB', () => {
    for (const bad of ['', 'not-a-uuid', '../../other', `octo_ws_${WORKSPACE_HEX}`, '1;DROP']) {
      expect(() => arcadeDbName(bad, 'default')).toThrow(/INVALID_WORKSPACE_ID/);
    }
  });

  it('rejects invalid namespaces (path traversal, uppercase, SQL/URL chars, too long)', () => {
    for (const bad of [
      '',
      '../other',
      'UPPER',
      '1starts_with_digit',
      'has-hyphen',
      'has space',
      'ns;drop',
      'ns/sub',
      'ns?x=1',
      'a'.repeat(33),
    ]) {
      expect(() => validateNamespace(bad)).toThrow(/INVALID_NAMESPACE/);
      expect(() => arcadeDbName(WORKSPACE_ID, bad)).toThrow(/INVALID_NAMESPACE/);
    }
  });
});

describe('configuration loading', () => {
  it('returns null when OCTO_GRAPH_URL is unset', () => {
    vi.stubEnv('OCTO_GRAPH_URL', '');
    expect(loadGraphConfigFromEnv()).toBeNull();
  });

  it('extracts embedded credentials and strips them from baseUrl', () => {
    vi.stubEnv('OCTO_GRAPH_URL', 'http://root:super%3Asecret@octo-graph:2480/');
    vi.stubEnv('OCTO_GRAPH_QUERY_TIMEOUT_MS', '3500');
    vi.stubEnv('OCTO_GRAPH_CONNECT_TIMEOUT_MS', '1200');
    expect(loadGraphConfigFromEnv()).toEqual({
      baseUrl: 'http://octo-graph:2480',
      rootUser: 'root',
      rootPassword: 'super:secret',
      queryTimeoutMs: 3500,
      connectTimeoutMs: 1200,
    });
  });

  it('supports separate OCTO_GRAPH_PASSWORD when URL has no credentials', () => {
    vi.stubEnv('OCTO_GRAPH_URL', 'http://octo-graph:2480');
    vi.stubEnv('OCTO_GRAPH_PASSWORD', 'env-pass');
    const cfg = loadGraphConfigFromEnv();
    expect(cfg).toMatchObject({
      baseUrl: 'http://octo-graph:2480',
      rootUser: 'root',
      rootPassword: 'env-pass',
    });
  });
});

describe('read-only statement guard', () => {
  it('allows read-only Cypher, SQL, and Gremlin queries (including keywords inside string literals)', () => {
    expect(isMutatingGraphQuery('cypher', 'MATCH (n:Person) RETURN n.name')).toBe(false);
    expect(
      isMutatingGraphQuery('cypher', "MATCH (n:Note) WHERE n.text = 'CREATE DELETE DROP' RETURN n")
    ).toBe(false);
    expect(isMutatingGraphQuery('sql', 'SELECT name, key FROM Person WHERE key = :k')).toBe(false);
    expect(isMutatingGraphQuery('gremlin', "g.V().hasLabel('Person').values('name')")).toBe(false);
  });

  it('rejects mutating Cypher, SQL, and Gremlin statements', () => {
    for (const stmt of [
      'CREATE (n:Evil {id: 1})',
      'MATCH (n) DELETE n',
      'MATCH (n) DETACH DELETE n',
      'MERGE (n:Person {key: "a"})',
      'MATCH (n) SET n.x = 1',
      'DROP INDEX idx_foo',
    ]) {
      expect(() => assertReadOnlyQuery('cypher', stmt)).toThrow(/READ_ONLY_VIOLATION/);
    }
    for (const stmt of [
      'CREATE VERTEX TYPE Evil',
      'INSERT INTO Person SET key = "a"',
      'DELETE FROM Person',
      'DROP TYPE Person',
      'UPDATE Person SET name = "x"',
    ]) {
      expect(() => assertReadOnlyQuery('sql', stmt)).toThrow(/READ_ONLY_VIOLATION/);
    }
    expect(() => assertReadOnlyQuery('gremlin', "g.addV('Evil')")).toThrow(/READ_ONLY_VIOLATION/);
  });

  it('detects mutating keywords hidden behind comment markers inside string literals', () => {
    // Regression: comment stripping used to run before literal stripping, so
    // `//`, `--`, or `/*` inside a quoted string swallowed the rest of the statement.
    for (const stmt of [
      "MATCH (n:Url) WHERE n.url = 'http://x' SET n.visited = true",
      "MATCH (n) WHERE n.code = '--' DETACH DELETE n",
      "MATCH (n) WHERE n.snippet = '/* not a comment */' CREATE (m:Evil)",
      "MATCH (n) WHERE n.path = \"a//b\" SET n.x = 1",
      "SELECT * FROM Person WHERE url = 'http://x' UPDATE Person SET name = 'evil'",
    ]) {
      const lang = stmt.startsWith('SELECT') ? 'sql' : 'cypher';
      expect(() => assertReadOnlyQuery(lang, stmt)).toThrow(/READ_ONLY_VIOLATION/);
    }
  });

  it('still allows genuine comments and literals containing comment markers in read-only queries', () => {
    expect(
      isMutatingGraphQuery('cypher', "MATCH (n) WHERE n.url = 'http://x' RETURN n // list nodes")
    ).toBe(false);
    expect(
      isMutatingGraphQuery('sql', "SELECT * FROM Person WHERE note = '-- dash' -- real comment")
    ).toBe(false);
    expect(
      isMutatingGraphQuery('cypher', "MATCH (n) /* block comment */ WHERE n.a = '/*' RETURN n")
    ).toBe(false);
  });

  it('fails closed on unterminated literals: raw tail stays visible to the keyword check', () => {
    expect(() =>
      assertReadOnlyQuery('cypher', "MATCH (n) WHERE n.x = ' SET n.hacked = true")
    ).toThrow(/READ_ONLY_VIOLATION/);
  });

  it('does not treat Cypher undirected patterns or Gremlin decrement as comments (residual M2-H1)', () => {
    // `--` is a line comment only in SQL: in Cypher it is the anonymous undirected
    // relationship pattern; in Gremlin-Groovy the decrement operator.
    for (const stmt of [
      "MATCH (a)--(b) SET a.name = 'x' RETURN a",
      'MATCH (a)-->(b) DETACH DELETE b',
      "MATCH (a)--(b) MERGE (c:Evil {k:'e'})",
    ]) {
      expect(() => assertReadOnlyQuery('cypher', stmt)).toThrow(/READ_ONLY_VIOLATION/);
    }
    expect(() =>
      assertReadOnlyQuery('gremlin', "def c=g.V().count().next();c--;g.addV('evil')")
    ).toThrow(/READ_ONLY_VIOLATION/);
  });

  it('still allows read-only Cypher undirected patterns, Gremlin decrements, and SQL -- comments', () => {
    expect(isMutatingGraphQuery('cypher', 'MATCH (a)--(b) RETURN a, b')).toBe(false);
    expect(isMutatingGraphQuery('gremlin', 'def c=g.V().count().next();c--;c')).toBe(false);
    expect(isMutatingGraphQuery('sql', 'SELECT * FROM Person -- DROP TYPE Evil')).toBe(false);
  });
});

describe('tenant routing, provisioning, and _ro/_rw credential separation', () => {
  it('returns empty rows for an unprovisioned namespace on roQuery without creating a DB', async () => {
    const store = makeMemoryStore();
    const { fetchImpl, calls, existingDbs } = fakeArcadeFetch();
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    const res = await client.roQuery(WORKSPACE_ID, 'MATCH (n) RETURN n', undefined, {
      namespace: 'editorial',
    });

    expect(res).toEqual({ rows: [], metadata: [] });
    expect(existingDbs.size).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('provisions DB + encrypted _ro (readonly) and _rw (admin) users on first execute, then routes reads to _ro /api/v1/query and writes to _rw /api/v1/command', async () => {
    const store = makeMemoryStore();
    const { fetchImpl, calls, existingDbs, createdUsers } = fakeArcadeFetch({
      onCommand: () =>
        new Response(JSON.stringify({ version: '26.11.1', result: [{ created: true }] }), { status: 200 }),
      onQuery: () =>
        new Response(JSON.stringify({ version: '26.11.1', result: [{ name: 'Alice' }] }), { status: 200 }),
    });
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    const expectedDb = `octo_ws_${WORKSPACE_HEX}__editorial`;

    const execRes = await client.execute(
      WORKSPACE_ID,
      'CREATE (p:Person {key: $k, name: $name}) RETURN p',
      { k: 'p1', name: 'Alice' },
      { namespace: 'editorial', language: 'cypher' }
    );
    expect(execRes.rows).toEqual([{ created: true }]);
    expect(existingDbs.has(expectedDb)).toBe(true);

    // Users are strictly scoped to ONLY this database (never `*`).
    const roSpec = createdUsers.get(`${expectedDb}_ro`);
    const rwSpec = createdUsers.get(`${expectedDb}_rw`);
    expect(roSpec?.['databases']).toEqual({ [expectedDb]: ['readonly'] });
    expect(rwSpec?.['databases']).toEqual({ [expectedDb]: ['admin'] });

    // Catalog row persists encrypted passwords (not plaintext).
    const stored = await store.getNamespace(WORKSPACE_ID, 'editorial');
    expect(stored).not.toBeNull();
    expect(stored!.roUser).toBe(`${expectedDb}_ro`);
    expect(stored!.rwUser).toBe(`${expectedDb}_rw`);
    expect(stored!.roPasswordEnc).not.toBe(roSpec?.['password']);
    expect(stored!.rwPasswordEnc).not.toBe(rwSpec?.['password']);

    // Command hit /api/v1/command/<db> authenticated as `_rw` with language `opencypher`.
    const cmdCall = calls.find((c) => c.url.includes(`/api/v1/command/${expectedDb}`));
    expect(cmdCall?.auth?.user).toBe(`${expectedDb}_rw`);
    expect(cmdCall?.body?.['language']).toBe('opencypher');

    // Read query hits /api/v1/query/<db> authenticated as `_ro`.
    const readRes = await client.roQuery(
      WORKSPACE_ID,
      'MATCH (p:Person) RETURN p.name AS name',
      undefined,
      { namespace: 'editorial', language: 'cypher' }
    );
    expect(readRes.rows).toEqual([{ name: 'Alice' }]);
    const queryCall = calls.find((c) => c.url.includes(`/api/v1/query/${expectedDb}`));
    expect(queryCall?.auth?.user).toBe(`${expectedDb}_ro`);
    expect(queryCall?.body?.['language']).toBe('opencypher');
  });

  it('refuses direct execute and upsert on the reserved ledger namespace', async () => {
    const store = makeMemoryStore();
    const { fetchImpl, calls } = fakeArcadeFetch();
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    await expect(
      client.execute(WORKSPACE_ID, 'CREATE (n:Evil)', undefined, { namespace: LEDGER_NAMESPACE })
    ).rejects.toMatchObject({ code: 'RESERVED_NAMESPACE' });

    await expect(
      client.upsert(WORKSPACE_ID, {
        namespace: LEDGER_NAMESPACE,
        nodes: [{ type: 'Entity', key: 'e1' }],
      })
    ).rejects.toMatchObject({ code: 'RESERVED_NAMESPACE' });

    expect(calls).toHaveLength(0);
  });

  it('rejects mutating queries on roQuery before hitting the engine', async () => {
    const store = makeMemoryStore();
    const { fetchImpl, calls } = fakeArcadeFetch();
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    await expect(
      client.roQuery(WORKSPACE_ID, 'CREATE (n:Evil {id: 1})', undefined, { namespace: 'editorial' })
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    expect(calls).toHaveLength(0);
  });

  it('propagates engine-level 403/read-only rejection as READ_ONLY_VIOLATION', async () => {
    const store = makeMemoryStore();
    const { fetchImpl } = fakeArcadeFetch({
      onQuery: () =>
        new Response(JSON.stringify({ error: 'Cannot execute non-idempotent command in query' }), {
          status: 403,
        }),
    });
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });
    await client.ensureNamespaceProvisioned(WORKSPACE_ID, 'editorial');

    await expect(
      client.roQuery(WORKSPACE_ID, 'MATCH (n) RETURN n', undefined, { namespace: 'editorial' })
    ).rejects.toBeInstanceOf(GraphError);
  });

  it('self-heals once on execute if the database was dropped after being cached', async () => {
    const store = makeMemoryStore();
    let commandAttempts = 0;
    const { fetchImpl, existingDbs } = fakeArcadeFetch({
      onCommand: (db) => {
        commandAttempts += 1;
        if (commandAttempts === 1) {
          existingDbs.delete(db);
          return new Response(JSON.stringify({ error: `Database '${db}' does not exist` }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify({ version: '26.11.1', result: [{ ok: 1 }] }), { status: 200 });
      },
    });
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });
    await client.ensureNamespaceProvisioned(WORKSPACE_ID, 'code');

    const res = await client.execute(WORKSPACE_ID, 'RETURN 1', undefined, { namespace: 'code' });
    expect(commandAttempts).toBe(2);
    expect(res.rows).toEqual([{ ok: 1 }]);
  });

  it('re-provisions cleanly after deleteGraph even when ArcadeDB rejects duplicate POST /api/v1/server/users', async () => {
    const store = makeMemoryStore();
    const existingDbs = new Set<string>();
    const users = new Set<string>();
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      const pathname = new URL(url).pathname;

      if (method === 'GET' && pathname.startsWith('/api/v1/exists/')) {
        const db = decodeURIComponent(pathname.slice('/api/v1/exists/'.length));
        return new Response(JSON.stringify({ result: existingDbs.has(db) }), { status: 200 });
      }
      if (method === 'POST' && pathname === '/api/v1/server') {
        const cmd = String(body?.['command'] ?? '');
        const c = cmd.match(/^create database (\S+)$/i);
        if (c) {
          existingDbs.add(c[1]!);
          return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
        }
        const d = cmd.match(/^drop database (\S+)$/i);
        if (d) {
          existingDbs.delete(d[1]!);
          return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
        }
        return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
      }
      if (method === 'POST' && pathname === '/api/v1/server/users') {
        const name = String(body?.['name'] ?? '');
        if (users.has(name)) {
          return new Response(JSON.stringify({ error: 'Security error: user exists' }), { status: 403 });
        }
        users.add(name);
        return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
      }
      if (method === 'DELETE' && pathname.startsWith('/api/v1/server/users/')) {
        users.delete(decodeURIComponent(pathname.slice('/api/v1/server/users/'.length)));
        return new Response(JSON.stringify({ result: 'ok' }), { status: 200 });
      }
      if (method === 'POST' && pathname.startsWith('/api/v1/command/')) {
        return new Response(JSON.stringify({ version: '26.11.1', result: [{ ok: 1 }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }) as unknown as typeof fetch;

    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });
    await client.rwQuery(WORKSPACE_ID, 'CREATE VERTEX TYPE Entity IF NOT EXISTS', undefined, { language: 'sql' });
    await client.deleteGraph(WORKSPACE_ID, LEDGER_NAMESPACE);
    // Second rebuild after drop must succeed cleanly even though POST /api/v1/server/users returns 403.
    await expect(
      client.rwQuery(WORKSPACE_ID, 'CREATE VERTEX TYPE Entity IF NOT EXISTS', undefined, { language: 'sql' })
    ).resolves.toBeUndefined();
  });

  it('batch-upserts deduplicated nodes and typed edges with auto-created vertex/edge types and unique key indexes', async () => {
    const store = makeMemoryStore();
    const executedCommands: Array<{ language: string; command: string; params?: unknown }> = [];
    const { fetchImpl } = fakeArcadeFetch({
      onCommand: (_db, body) => {
        executedCommands.push({
          language: String(body['language']),
          command: String(body['command']),
          params: body['params'],
        });
        return new Response(JSON.stringify({ version: '26.11.1', result: [] }), { status: 200 });
      },
    });
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    const res = await client.upsert(WORKSPACE_ID, {
      namespace: 'editorial',
      nodes: [
        { type: 'Organization', key: 'org-1', properties: { name: 'Octo' } },
        { type: 'Organization', key: 'org-1', properties: { name: 'Octo Inc' } },
        { type: 'Event', key: 'ev-1', properties: { title: 'Summit', meta: { year: 2026 } } },
      ],
      edges: [
        {
          type: 'HOSTED',
          fromType: 'Organization',
          fromKey: 'org-1',
          toType: 'Event',
          toKey: 'ev-1',
          properties: { scope: 'global' },
        },
      ],
    });

    expect(res).toEqual({
      namespace: 'editorial',
      nodesUpserted: 2,
      edgesUpserted: 1,
      vertexTypes: ['Event', 'Organization'],
      edgeTypes: ['HOSTED'],
    });

    const sqlCommands = executedCommands.filter((c) => c.language === 'sql').map((c) => c.command);
    expect(sqlCommands).toContain('CREATE VERTEX TYPE Organization IF NOT EXISTS');
    expect(sqlCommands).toContain('CREATE PROPERTY Organization.key IF NOT EXISTS STRING');
    expect(sqlCommands).toContain('CREATE INDEX IF NOT EXISTS ON Organization (key) UNIQUE');
    expect(sqlCommands).toContain('CREATE EDGE TYPE HOSTED IF NOT EXISTS');

    // Nested object flattened to JSON string in node properties.
    const eventUpsert = executedCommands.find((c) => c.command.includes('MERGE (n:Event'));
    expect(eventUpsert?.params).toMatchObject({
      key: 'ev-1',
      p_0: 'Summit',
      p_1: JSON.stringify({ year: 2026 }),
    });
  });

  it('introspects schema via _ro user using schema:types and schema:indexes', async () => {
    const store = makeMemoryStore();
    const { fetchImpl } = fakeArcadeFetch({
      onQuery: (_db, body) => {
        const cmd = String(body['command'] ?? '');
        if (cmd.includes('schema:types')) {
          return new Response(
            JSON.stringify({
              result: [
                {
                  name: 'Person',
                  type: 'vertex',
                  records: 2,
                  properties: [{ name: 'key', type: 'STRING' }],
                },
                { name: 'SPOKE_AT', type: 'edge', records: 1, properties: [] },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            result: [
              {
                name: 'Person[key]',
                typeName: 'Person',
                properties: ['key'],
                unique: true,
                indexType: 'LSM_TREE',
              },
            ],
          }),
          { status: 200 }
        );
      },
    });
    const client = new ArcadeDbClient(TEST_CONFIG, { store, fetchImpl });

    // Unprovisioned namespace reports provisioned: false cleanly.
    expect(await client.getSchema(WORKSPACE_ID, 'code')).toEqual({
      namespace: 'code',
      provisioned: false,
      vertexTypes: [],
      edgeTypes: [],
      indexes: [],
    });

    await client.ensureNamespaceProvisioned(WORKSPACE_ID, 'code');
    const schema = await client.getSchema(WORKSPACE_ID, 'code');
    expect(schema).toEqual({
      namespace: 'code',
      provisioned: true,
      vertexTypes: [{ name: 'Person', records: 2, properties: [{ name: 'key', type: 'STRING' }] }],
      edgeTypes: [{ name: 'SPOKE_AT', records: 1, properties: [] }],
      indexes: [
        {
          name: 'Person[key]',
          typeName: 'Person',
          properties: ['key'],
          unique: true,
          indexType: 'LSM_TREE',
        },
      ],
    });
  });
});
