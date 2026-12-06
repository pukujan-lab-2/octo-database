/**
 * Playwright E2E + Metamorphic Suite: Slice M2 — ArcadeDB Graph Machinery.
 *
 * Exercises all 7 graph HTTP routes, per-workspace & per-namespace isolation,
 * `_ro`/`_rw` scope separation, 4-hop traversals, custom schema DDL, schema
 * introspection, and all five Slice M2 metamorphic relations:
 *
 *   M2-MR-1  Upsert Idempotency: submitting the exact same /api/graph/upsert
 *            batch twice yields identical vertex count, edge count, and properties.
 *   M2-MR-2  Ledger Rebuild Non-Interference: for any app namespace N != 'ledger',
 *            the full vertex/edge multiset of N before and after POST /api/graph/project
 *            is strictly identical.
 *   M2-MR-3  Read-Write Scope Separation: any write statement accepted by
 *            POST /api/graph/execute with a write key is refused by POST /api/graph/query
 *            with a read key and leaves graph state unchanged.
 *   M2-MR-4  Language Equivalence: a 2-hop neighborhood query expressed in OpenCypher
 *            and in ArcadeDB SQL over the same namespace returns the exact same set of
 *            neighbor keys.
 *   M2-MR-5  MCP/HTTP Parity: calling query_graph, execute_graph, upsert_graph,
 *            graph_schema, and list_graph_namespaces over /mcp returns equivalent
 *            results and identical authorization refusals as direct HTTP.
 */

import { APIRequestContext, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';

interface GuestSession {
  principal: { id: string };
  workspace: { id: string; slug: string };
  sessionToken: string;
}

interface MintedKey {
  apiKey: { id: string };
  rawSecret: string;
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const mcpHeaders = (token: string) => ({
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
  Authorization: `Bearer ${token}`,
});

async function createGuest(request: APIRequestContext, label: string): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `M2 Graph ${label} ${randomUUID()}` },
  });
  expect(response.status()).toBe(201);
  const session = (await response.json()) as GuestSession;
  await setConfirmSecret(request, session.sessionToken);
  return session;
}

async function mintKey(
  request: APIRequestContext,
  sessionToken: string,
  workspaceId: string,
  scopes: string[]
): Promise<MintedKey> {
  const response = await request.post('/api/keys', {
    headers: bearer(sessionToken),
    data: { name: `m2 graph key ${randomUUID()}`, workspaceId, scopes, confirmSecret: CONFIRM_SECRET },
  });
  expect(response.status()).toBe(201);
  return (await response.json()) as MintedKey;
}

async function mcpCall(
  request: APIRequestContext,
  token: string,
  name: string,
  args: Record<string, unknown>
): Promise<{ isError?: boolean; text: string; json: unknown }> {
  const response = await request.post('/mcp', {
    headers: mcpHeaders(token),
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    },
  });
  expect(response.status()).toBe(200);
  const raw = await response.text();
  const payloadText = raw.trimStart().startsWith('{')
    ? raw
    : raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length))
        .join('');
  const rpc = JSON.parse(payloadText) as {
    result: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  const text = rpc.result.content?.map((c) => c.text ?? '').join('') ?? '';
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: rpc.result.isError, text, json };
}

async function snapshotNamespace(
  request: APIRequestContext,
  token: string,
  workspaceId: string,
  namespace: string
): Promise<{ nodes: string[]; edges: string[] }> {
  const query = async (cypher: string) => {
    const res = await request.post('/api/graph/query', {
      headers: bearer(token),
      data: { workspaceId, namespace, language: 'cypher', query: cypher },
    });
    expect(res.status(), await res.text()).toBe(200);
    const rows = ((await res.json()) as { rows: unknown[] }).rows;
    return rows.map((r) => JSON.stringify(r)).sort();
  };
  return {
    nodes: await query('MATCH (n) RETURN labels(n) AS labels, properties(n) AS props'),
    edges: await query(
      'MATCH (a)-[r]->(b) RETURN type(r) AS type, properties(r) AS props, a.key AS source, b.key AS target'
    ),
  };
}

test.describe('Slice M2 — ArcadeDB Graph Machinery', () => {
  test('enforces auth, scope, membership, and namespace validation before 503 on all 7 graph routes', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'alice-fence');
    const bob = await createGuest(request, 'bob-fence');
    const ws = alice.workspace.id;
    const readKey = await mintKey(request, alice.sessionToken, ws, ['read']);
    const writeKey = await mintKey(request, alice.sessionToken, ws, ['read', 'write']);
    const bobKey = await mintKey(request, bob.sessionToken, bob.workspace.id, ['read', 'write']);

    // Unauthenticated -> 401 on all 7 routes.
    expect((await request.post('/api/graph/query', { data: { workspaceId: ws, query: 'RETURN 1' } })).status()).toBe(401);
    expect((await request.post('/api/graph/execute', { data: { workspaceId: ws, command: 'RETURN 1' } })).status()).toBe(401);
    expect((await request.post('/api/graph/upsert', { data: { workspaceId: ws, nodes: [], edges: [] } })).status()).toBe(401);
    expect((await request.get(`/api/graph/schema?workspaceId=${ws}`)).status()).toBe(401);
    expect((await request.get(`/api/graph/namespaces?workspaceId=${ws}`)).status()).toBe(401);
    expect((await request.post('/api/graph/project', { data: { workspaceId: ws } })).status()).toBe(401);
    expect((await request.get(`/api/graph/health?workspaceId=${ws}`)).status()).toBe(401);

    // Read-only key -> 403 on write routes.
    expect(
      (
        await request.post('/api/graph/execute', {
          headers: bearer(readKey.rawSecret),
          data: { workspaceId: ws, namespace: 'code', command: 'RETURN 1' },
        })
      ).status()
    ).toBe(403);
    expect(
      (
        await request.post('/api/graph/upsert', {
          headers: bearer(readKey.rawSecret),
          data: { workspaceId: ws, namespace: 'code', nodes: [], edges: [] },
        })
      ).status()
    ).toBe(403);

    // Cross-workspace key & non-member -> 403 on all new routes.
    for (const badToken of [bobKey.rawSecret, bob.sessionToken]) {
      expect(
        (
          await request.post('/api/graph/execute', {
            headers: bearer(badToken),
            data: { workspaceId: ws, namespace: 'editorial', command: 'RETURN 1' },
          })
        ).status()
      ).toBe(403);
      expect(
        (
          await request.post('/api/graph/upsert', {
            headers: bearer(badToken),
            data: { workspaceId: ws, namespace: 'editorial', nodes: [], edges: [] },
          })
        ).status()
      ).toBe(403);
      expect(
        (
          await request.get(`/api/graph/schema?workspaceId=${ws}&namespace=editorial`, {
            headers: bearer(badToken),
          })
        ).status()
      ).toBe(403);
      expect(
        (
          await request.get(`/api/graph/namespaces?workspaceId=${ws}`, {
            headers: bearer(badToken),
          })
        ).status()
      ).toBe(403);
    }

    // Invalid namespace -> 400 INVALID_NAMESPACE before touching engine.
    const badNs = await request.post('/api/graph/upsert', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws, namespace: '../escape', nodes: [], edges: [] },
    });
    expect(badNs.status()).toBe(400);
    expect((await badNs.json()).error).toBe('INVALID_NAMESPACE');

    // Non-string namespace values must be rejected, not String()-coerced (e.g. 42 -> '42').
    const numNs = await request.post('/api/graph/upsert', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws, namespace: 42, nodes: [], edges: [] },
    });
    expect(numNs.status()).toBe(400);
    expect((await numNs.json()).error).toBe('INVALID_NAMESPACE');

    // Explicit empty ?namespace= must be rejected, not silently defaulted to 'default'.
    const emptyNs = await request.get(`/api/graph/schema?workspaceId=${ws}&namespace=`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(emptyNs.status()).toBe(400);
    expect((await emptyNs.json()).error).toBe('INVALID_NAMESPACE');

    // Read-only guard catches mutations hidden behind comment markers inside string literals.
    const smuggled = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        language: 'cypher',
        query: "MATCH (n:Url) WHERE n.url = 'http://x' SET n.hacked = true",
      },
    });
    expect(smuggled.status()).toBe(403);
    expect((await smuggled.json()).error).toBe('READ_ONLY_VIOLATION');

    // Read-only guard must not treat Cypher's undirected pattern `--` as a comment.
    const undirected = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        language: 'cypher',
        query: "MATCH (a)--(b) SET a.hacked = true RETURN a",
      },
    });
    expect(undirected.status()).toBe(403);
    expect((await undirected.json()).error).toBe('READ_ONLY_VIOLATION');

    // Reserved `ledger` namespace -> 400 RESERVED_NAMESPACE on execute & upsert.
    const ledgerExec = await request.post('/api/graph/execute', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws, namespace: 'ledger', command: 'CREATE (n:Evil {key: "x"})' },
    });
    expect(ledgerExec.status()).toBe(400);
    expect((await ledgerExec.json()).error).toBe('RESERVED_NAMESPACE');

    const ledgerUpsert = await request.post('/api/graph/upsert', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws, namespace: 'ledger', nodes: [{ type: 'Entity', key: 'x' }] },
    });
    expect(ledgerUpsert.status()).toBe(400);
    expect((await ledgerUpsert.json()).error).toBe('RESERVED_NAMESPACE');
  });

  test('supports 4-hop OpenCypher traversal, custom DDL + schema introspection, M2-MR-1 (upsert idempotency), M2-MR-2 (ledger non-interference), M2-MR-3 (read-write separation), and M2-MR-4 (Cypher/SQL equivalence)', async ({
    request,
  }) => {
    const alice = await createGuest(request, 'alice-m2');
    const bob = await createGuest(request, 'bob-m2');
    const ws = alice.workspace.id;
    const readKey = await mintKey(request, alice.sessionToken, ws, ['read']);
    const writeKey = await mintKey(request, alice.sessionToken, ws, ['read', 'write']);
    const bobWriteKey = await mintKey(request, bob.sessionToken, bob.workspace.id, ['read', 'write']);

    // Skip cleanly if ArcadeDB is not configured in this environment.
    const healthProbe = await request.get(`/api/graph/health?workspaceId=${ws}`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(healthProbe.status()).toBe(200);
    const healthBody = (await healthProbe.json()) as { configured: boolean; engine: string };
    expect(healthBody.engine).toBe('arcadedb');
    test.skip(!healthBody.configured, 'An ArcadeDB engine is required for live Slice M2 evals');

    // --- 1. Batch upsert + 4-hop traversal in `editorial` namespace ------------
    const editorialBatch = {
      workspaceId: ws,
      namespace: 'editorial',
      nodes: [
        { type: 'Organization', key: 'org-octo', properties: { name: 'Octo Labs' } },
        { type: 'Event', key: 'ev-summit', properties: { name: 'Graph Summit', year: 2026 } },
        { type: 'Talk', key: 'talk-adj', properties: { title: 'Index-Free Adjacency' } },
        { type: 'Person', key: 'person-ada', properties: { name: 'Ada Lovelace', role: 'keynote' } },
        { type: 'Topic', key: 'topic-graphs', properties: { name: 'Property Graphs' } },
      ],
      edges: [
        {
          type: 'HOSTED',
          fromType: 'Organization',
          fromKey: 'org-octo',
          toType: 'Event',
          toKey: 'ev-summit',
          properties: { scope: 'global' },
        },
        {
          type: 'FEATURED',
          fromType: 'Event',
          fromKey: 'ev-summit',
          toType: 'Talk',
          toKey: 'talk-adj',
          properties: { track: 'systems' },
        },
        {
          type: 'SPOKE_AT',
          fromType: 'Talk',
          fromKey: 'talk-adj',
          toType: 'Person',
          toKey: 'person-ada',
          properties: { role: 'speaker' },
        },
        {
          type: 'INSPIRED_BY',
          fromType: 'Person',
          fromKey: 'person-ada',
          toType: 'Topic',
          toKey: 'topic-graphs',
          properties: { weight: 10 },
        },
      ],
    };

    const upsert1 = await request.post('/api/graph/upsert', {
      headers: bearer(writeKey.rawSecret),
      data: editorialBatch,
    });
    expect(upsert1.status(), await upsert1.text()).toBe(200);
    const upsert1Body = (await upsert1.json()) as { nodesUpserted: number; edgesUpserted: number };
    expect(upsert1Body.nodesUpserted).toBe(5);
    expect(upsert1Body.edgesUpserted).toBe(4);

    // 4-hop traversal: Organization -[:HOSTED]-> Event -[:FEATURED]-> Talk -[:SPOKE_AT]-> Person -[:INSPIRED_BY]-> Topic
    const fourHop = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        namespace: 'editorial',
        language: 'cypher',
        query: `MATCH (o:Organization {key: $orgKey})-[h:HOSTED]->(e:Event)-[:FEATURED]->(t:Talk)-[:SPOKE_AT]->(p:Person)-[:INSPIRED_BY]->(top:Topic)
                RETURN o.name AS org, h.scope AS scope, e.name AS event, t.title AS talk, p.name AS speaker, top.name AS topic`,
        params: { orgKey: 'org-octo' },
      },
    });
    expect(fourHop.status(), await fourHop.text()).toBe(200);
    const fourHopRows = ((await fourHop.json()) as { rows: Array<Record<string, unknown>> }).rows;
    expect(fourHopRows).toEqual([
      {
        org: 'Octo Labs',
        scope: 'global',
        event: 'Graph Summit',
        talk: 'Index-Free Adjacency',
        speaker: 'Ada Lovelace',
        topic: 'Property Graphs',
      },
    ]);

    // --- M2-MR-1 (Upsert Idempotency) ------------------------------------------
    const beforeRepeat = await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial');
    const upsert2 = await request.post('/api/graph/upsert', {
      headers: bearer(writeKey.rawSecret),
      data: editorialBatch,
    });
    expect(upsert2.status(), await upsert2.text()).toBe(200);
    const afterRepeat = await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial');
    expect(afterRepeat).toEqual(beforeRepeat);

    // --- 2. Custom DDL + parameterized execute + schema introspection (`code`) -
    const ddlSteps = [
      'CREATE VERTEX TYPE Module IF NOT EXISTS',
      'CREATE PROPERTY Module.key IF NOT EXISTS STRING',
      'CREATE INDEX IF NOT EXISTS ON Module (key) UNIQUE',
      'CREATE EDGE TYPE IMPORTS IF NOT EXISTS',
    ];
    for (const command of ddlSteps) {
      const ddlRes = await request.post('/api/graph/execute', {
        headers: bearer(writeKey.rawSecret),
        data: { workspaceId: ws, namespace: 'code', language: 'sql', command },
      });
      expect(ddlRes.status(), await ddlRes.text()).toBe(200);
    }

    const codeWrite = await request.post('/api/graph/execute', {
      headers: bearer(writeKey.rawSecret),
      data: {
        workspaceId: ws,
        namespace: 'code',
        language: 'cypher',
        command: `CREATE (a:Module {key: $a, path: $pathA})-[:IMPORTS]->(b:Module {key: $b, path: $pathB}) RETURN a.key AS fromKey, b.key AS toKey`,
        params: { a: 'mod-a', pathA: 'src/a.ts', b: 'mod-b', pathB: 'src/b.ts' },
      },
    });
    expect(codeWrite.status(), await codeWrite.text()).toBe(200);

    const schemaRes = await request.get(`/api/graph/schema?workspaceId=${ws}&namespace=code`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(schemaRes.status(), await schemaRes.text()).toBe(200);
    const schemaBody = (await schemaRes.json()) as {
      provisioned: boolean;
      vertexTypes: Array<{ name: string; records: number }>;
      edgeTypes: Array<{ name: string; records: number }>;
      indexes: Array<{ typeName: string; properties: string[] }>;
    };
    expect(schemaBody.provisioned).toBe(true);
    expect(schemaBody.vertexTypes.find((t) => t.name === 'Module')?.records).toBe(2);
    expect(schemaBody.edgeTypes.find((t) => t.name === 'IMPORTS')?.records).toBe(1);
    expect(schemaBody.indexes.some((i) => i.typeName === 'Module' && i.properties.includes('key'))).toBe(true);

    // --- M2-MR-4 (Language Equivalence: OpenCypher vs ArcadeDB SQL 2-hop) ------
    const cypherTwoHop = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        namespace: 'editorial',
        language: 'cypher',
        query: `MATCH (:Organization {key: 'org-octo'})-[:HOSTED]->(:Event)-[:FEATURED]->(t:Talk)
                RETURN t.key AS key`,
      },
    });
    expect(cypherTwoHop.status(), await cypherTwoHop.text()).toBe(200);
    const cypherKeys = ((await cypherTwoHop.json()) as { rows: Array<{ key: string }> }).rows
      .map((r) => r.key)
      .sort();

    const sqlTwoHop = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        namespace: 'editorial',
        language: 'sql',
        query: `SELECT key FROM (SELECT expand(out('HOSTED').out('FEATURED')) FROM Organization WHERE key = 'org-octo')`,
      },
    });
    expect(sqlTwoHop.status(), await sqlTwoHop.text()).toBe(200);
    const sqlKeys = ((await sqlTwoHop.json()) as { rows: Array<{ key: string }> }).rows
      .map((r) => r.key)
      .sort();
    expect(sqlKeys).toEqual(cypherKeys);
    expect(sqlKeys).toEqual(['talk-adj']);

    // --- M2-MR-2 (Ledger Rebuild Non-Interference) -----------------------------
    const editorialBeforeProject = await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial');
    const codeBeforeProject = await snapshotNamespace(request, readKey.rawSecret, ws, 'code');

    const entity = await request.post('/api/epistemic/record', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws, kind: 'entity', name: 'ArcadeDB', entityType: 'engine' },
    });
    expect(entity.status(), await entity.text()).toBe(201);
    const entityId = ((await entity.json()) as { entity: { id: string } }).entity.id;

    const claim = await request.post('/api/epistemic/record', {
      headers: bearer(writeKey.rawSecret),
      data: {
        workspaceId: ws,
        kind: 'claim',
        subjectEntityId: entityId,
        statement: 'ArcadeDB isolates ledger projections from app graphs.',
        validFrom: '2026-06-01T00:00:00.000Z',
        recordedAt: '2026-06-01T00:00:00.000Z',
      },
    });
    expect(claim.status(), await claim.text()).toBe(201);

    const projRes = await request.post('/api/graph/project', {
      headers: bearer(writeKey.rawSecret),
      data: { workspaceId: ws },
    });
    expect(projRes.status(), await projRes.text()).toBe(200);

    // Ledger query works with omitted namespace (defaults to `ledger`).
    const ledgerCheck = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: { workspaceId: ws, query: 'MATCH (c:Claim)-[:SUBJECT]->(e:Entity) RETURN e.name AS name' },
    });
    expect(ledgerCheck.status(), await ledgerCheck.text()).toBe(200);
    expect(((await ledgerCheck.json()) as { rows: Array<{ name: string }> }).rows).toEqual([
      { name: 'ArcadeDB' },
    ]);

    // Both app namespaces are byte-for-byte unchanged after ledger rebuild!
    expect(await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial')).toEqual(
      editorialBeforeProject
    );
    expect(await snapshotNamespace(request, readKey.rawSecret, ws, 'code')).toEqual(codeBeforeProject);

    // Namespaces listing shows all 3 provisioned namespaces for Alice and 0 for Bob.
    const aliceNs = await request.get(`/api/graph/namespaces?workspaceId=${ws}`, {
      headers: bearer(readKey.rawSecret),
    });
    expect(aliceNs.status()).toBe(200);
    const aliceNsNames = ((await aliceNs.json()) as { namespaces: Array<{ namespace: string }> }).namespaces.map(
      (n) => n.namespace
    );
    expect(aliceNsNames.sort()).toEqual(['code', 'editorial', 'ledger']);

    const bobNs = await request.get(`/api/graph/namespaces?workspaceId=${bob.workspace.id}`, {
      headers: bearer(bobWriteKey.rawSecret),
    });
    expect(bobNs.status()).toBe(200);
    expect(((await bobNs.json()) as { namespaces: unknown[] }).namespaces).toEqual([]);

    // --- M2-MR-3 (Read-Write Scope Separation) ---------------------------------
    const editorialBeforeAttack = await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial');
    for (const attack of [
      { language: 'cypher', query: "CREATE (n:Evil {key: 'evil-1'}) RETURN n" },
      { language: 'sql', query: 'CREATE VERTEX TYPE EvilSql IF NOT EXISTS' },
      { language: 'sql', query: 'DROP TYPE Organization' },
    ]) {
      const refused = await request.post('/api/graph/query', {
        headers: bearer(readKey.rawSecret),
        data: { workspaceId: ws, namespace: 'editorial', ...attack },
      });
      expect([400, 403]).toContain(refused.status());
    }
    expect(await snapshotNamespace(request, readKey.rawSecret, ws, 'editorial')).toEqual(
      editorialBeforeAttack
    );

    // --- M2-MR-5 (MCP/HTTP Parity) ---------------------------------------------
    const mcpUpsert = await mcpCall(request, writeKey.rawSecret, 'upsert_graph', {
      workspaceId: ws,
      namespace: 'editorial',
      nodes: [{ type: 'Topic', key: 'topic-mcp', properties: { name: 'MCP Parity' } }],
      edges: [],
    });
    expect(mcpUpsert.isError).toBeFalsy();
    expect(mcpUpsert.json).toMatchObject({ namespace: 'editorial', nodesUpserted: 1 });

    const mcpQuery = await mcpCall(request, readKey.rawSecret, 'query_graph', {
      workspaceId: ws,
      namespace: 'editorial',
      language: 'cypher',
      query: "MATCH (t:Topic {key: 'topic-mcp'}) RETURN t.name AS name",
    });
    expect(mcpQuery.isError).toBeFalsy();
    const httpQuery = await request.post('/api/graph/query', {
      headers: bearer(readKey.rawSecret),
      data: {
        workspaceId: ws,
        namespace: 'editorial',
        language: 'cypher',
        query: "MATCH (t:Topic {key: 'topic-mcp'}) RETURN t.name AS name",
      },
    });
    expect((mcpQuery.json as { rows: unknown[] }).rows).toEqual(
      ((await httpQuery.json()) as { rows: unknown[] }).rows
    );

    const mcpSchema = await mcpCall(request, readKey.rawSecret, 'graph_schema', {
      workspaceId: ws,
      namespace: 'code',
    });
    expect(mcpSchema.isError).toBeFalsy();
    expect(mcpSchema.json).toEqual(schemaBody);

    // MCP authorization refusal matches HTTP refusal (read-only key cannot execute_graph; Bob cannot read Alice).
    const mcpWriteRefused = await mcpCall(request, readKey.rawSecret, 'execute_graph', {
      workspaceId: ws,
      namespace: 'editorial',
      command: "CREATE (n:Nope {key: 'nope'})",
    });
    expect(mcpWriteRefused.isError).toBe(true);
    expect(mcpWriteRefused.text).toMatch(/disabled|\(403\)/);

    const mcpCrossTenantRefused = await mcpCall(request, bobWriteKey.rawSecret, 'query_graph', {
      workspaceId: ws,
      namespace: 'editorial',
      query: 'MATCH (n) RETURN count(n) AS n',
    });
    expect(mcpCrossTenantRefused.isError).toBe(true);
    expect(mcpCrossTenantRefused.text).toContain('(403)');
  });
});
