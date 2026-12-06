/**
 * Unit tests for the ArcadeDB ledger graph projector (issue #12 / Slice M2).
 *
 * The projector targets ONLY the reserved `ledger` namespace so app-owned
 * namespaces are never touched. It drops the `ledger` database first, creates
 * vertex/edge types and unique `id` indexes on the fresh database before any
 * node is merged, and flattens timestamps/nested objects to primitives.
 */

import { describe, expect, it } from 'vitest';
import { LEDGER_NAMESPACE, type GraphClient } from '../../src/graph/arcadedb-client';
import { GRAPH_SCHEMA_VERSION, ProjectionInput, projectWorkspaceGraph } from '../../src/graph/projector';

const WORKSPACE = '11111111-1111-1111-1111-111111111111';

interface Call {
  command: string;
  params?: Record<string, unknown>;
  language?: string;
}

/** Records the commands, params, and deleted namespaces in order. */
function recordingClient(): {
  client: GraphClient;
  calls: Call[];
  deletedNamespaces: string[];
} {
  const calls: Call[] = [];
  const deletedNamespaces: string[] = [];
  const client = {
    deleteGraph: async (_workspaceId: string, namespace = LEDGER_NAMESPACE) => {
      deletedNamespaces.push(namespace);
    },
    rwQuery: async (
      _workspaceId: string,
      command: string,
      params?: Record<string, unknown>,
      options?: { language?: string }
    ) => {
      calls.push({ command, params, language: options?.language ?? 'cypher' });
    },
  } as unknown as GraphClient;
  return { client, calls, deletedNamespaces };
}

const LEDGER: ProjectionInput = {
  entities: [{ id: 'e-1', name: 'Policy', entityType: 'policy' }],
  claims: [
    {
      id: 'c-1',
      statement: 'A claim.',
      subjectEntityId: 'e-1',
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
      recordedAt: '2026-01-01T00:00:00.000Z',
      supersededAt: null,
      provenance: { run: 'r-1' },
    },
  ],
  evidence: [{ id: 'v-1', locator: null, quote: null, contentHash: null, sourceFileId: null }],
  perspectives: [{ id: 'p-1', name: 'Analyst' }],
  beliefs: [
    {
      id: 'b-1',
      perspectiveId: 'p-1',
      claimId: 'c-1',
      stance: 'believes',
      confidence: 0.9,
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: null,
      recordedAt: '2026-01-01T00:00:00.000Z',
      supersededAt: null,
    },
  ],
  claimRelations: [
    {
      id: 'r-1',
      fromClaimId: 'c-1',
      toClaimId: 'c-1',
      relation: 'supports',
      recordedAt: '2026-01-01T00:00:00.000Z',
      supersededAt: null,
    },
  ],
  claimEvidence: [{ id: 'ce-1', claimId: 'c-1', evidenceId: 'v-1', stance: 'supports' }],
};

describe('Graph projector (ArcadeDB ledger namespace)', () => {
  it('deletes ONLY the ledger namespace, then creates vertex/edge types and unique id indexes before merging nodes', async () => {
    const { client, calls, deletedNamespaces } = recordingClient();

    await projectWorkspaceGraph(client, WORKSPACE, LEDGER);

    expect(deletedNamespaces).toEqual(['ledger']);

    const indexCalls = calls.filter((c) => c.command.startsWith('CREATE INDEX'));
    expect(indexCalls.map((c) => c.command)).toEqual([
      'CREATE INDEX IF NOT EXISTS ON Entity (id) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Claim (id) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Evidence (id) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Perspective (id) UNIQUE',
      'CREATE INDEX IF NOT EXISTS ON Belief (id) UNIQUE',
    ]);
    expect(indexCalls.every((c) => c.language === 'sql')).toBe(true);

    const edgeTypeCalls = calls.filter((c) => c.command.startsWith('CREATE EDGE TYPE'));
    expect(edgeTypeCalls.map((c) => c.command)).toEqual([
      'CREATE EDGE TYPE SUBJECT IF NOT EXISTS',
      'CREATE EDGE TYPE ABOUT IF NOT EXISTS',
      'CREATE EDGE TYPE HELD_BY IF NOT EXISTS',
      'CREATE EDGE TYPE CITES IF NOT EXISTS',
      'CREATE EDGE TYPE RELATES IF NOT EXISTS',
    ]);

    // All schema DDL runs before the first OpenCypher MERGE.
    const firstMerge = calls.findIndex((c) => c.command.includes('MERGE'));
    const lastDdl = calls.reduce(
      (idx, call, i) => (call.language === 'sql' ? i : idx),
      -1
    );
    expect(firstMerge).toBeGreaterThan(lastDdl);
  });

  it('flattens Date timestamps and provenance objects to primitives', async () => {
    const { client, calls } = recordingClient();

    const withDate = {
      ...LEDGER,
      claims: [
        {
          ...LEDGER.claims[0]!,
          recordedAt: new Date('2026-01-01T00:00:00.000Z') as unknown as string,
        },
      ],
    };

    await projectWorkspaceGraph(client, WORKSPACE, withDate);

    const claimWrite = calls.find((c) => c.command.includes('MERGE (c:Claim'));
    const rows = claimWrite?.params?.['rows'] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!['recordedAt']).toBe('2026-01-01T00:00:00.000Z');
    expect(rows[0]!['provenance']).toBe(JSON.stringify({ run: 'r-1' }));
  });

  it('reports the projected counts', async () => {
    const { client } = recordingClient();

    const counts = await projectWorkspaceGraph(client, WORKSPACE, LEDGER);

    expect(counts).toEqual({ entityCount: 1, claimCount: 1, evidenceCount: 1, relationCount: 1 });
    expect(GRAPH_SCHEMA_VERSION).toBe('1');
  });
});
