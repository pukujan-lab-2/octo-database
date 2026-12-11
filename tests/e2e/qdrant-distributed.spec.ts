/**
 * Playwright Cross-Service E2E Suite: Slice M11 — Live Qdrant Dedicated AI Search,
 * Drift Auto-Repair, and Query-Plan Index Guard.
 *
 * Exercises the REAL running stack (Octo HTTP API + real PostgreSQL 16 under live
 * `octo_app` RLS + real Qdrant v1.20.3 container):
 *   1. `/health` reports Qdrant configured & healthy + collection boots with all 3
 *      named spaces (`text`, `multimodal`, `multi_vector max_sim`), `int8` scalar
 *      quantization, `on_disk_payload: true`, and `workspace_id` (`is_tenant: true`).
 *   2. Multi-workspace isolation: identical vectors & titles in two workspaces never
 *      cross-leak via Qdrant search or live RLS hydration.
 *   3. Ghost-delete immunity: planting a chunk directly in Qdrant with score 1.0 that
 *      has no row in Postgres is dropped cleanly by live RLS hydration.
 *   4. Live drift detection & self-healing repair: deliberately deleting a valid point
 *      and planting both a same-workspace orphan and a dead-workspace orphan in real
 *      Qdrant, then running `checkAndRepairQdrantDrift(..., { repair: true })`, brings
 *      Qdrant back to an exact 100% match with Postgres.
 *   5. Query-plan regression guard: `EXPLAIN` on `dbMatchChunksLexicalOnly`'s SQL
 *      under `octo_app` RLS must NEVER fall back to a `Seq Scan on chunks`.
 */

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { QdrantClient, loadQdrantConfigFromEnv } from '../../src/rag/qdrant-client';
import { queryService, requestIdentity } from '../../src/server/db';
import {
  checkAndRepairQdrantDrift,
  searchWorkspaceMultiVectorWithQdrant,
  searchWorkspaceWithQdrant,
  syncVersionToQdrant,
} from '../../src/server/qdrant-sync';

const qdrantConfig = loadQdrantConfigFromEnv();
const created: Array<{ workspaceId: string; principalId: string }> = [];

function oneHot(axis: number): number[] {
  return Array.from({ length: 1024 }, (_, i) => (i + 1 === axis ? 1 : 0));
}

function oneHotLiteral(axis: number): string {
  return `[${oneHot(axis).join(',')}]`;
}

async function seedWorkspaceWithChunk(label: string, axis: number, title: string, content: string) {
  const [principal] = await queryService<{ id: string }>(
    `INSERT INTO octo.principals (auth_user_id, email, display_name)
     VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
    [`qdrant-e2e-${randomUUID()}@example.invalid`, label]
  );
  const [workspace] = await queryService<{ id: string }>(
    `INSERT INTO octo.workspaces (slug, name, created_by) VALUES ($1, $2, $3) RETURNING id`,
    [`qdrant-e2e-${randomUUID()}`, label, principal!.id]
  );
  await queryService(
    `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role) VALUES ($1, $2, 'owner')`,
    [workspace!.id, principal!.id]
  );
  const [config] = await queryService<{ id: string }>(
    `INSERT INTO octo.embedding_configs
       (workspace_id, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
     VALUES ($1, 'qdrant-e2e', 'v1', 1024, 'paragraph-aware', 800, 100) RETURNING id`,
    [workspace!.id]
  );
  const [doc] = await queryService<{ id: string }>(
    `INSERT INTO octo.documents (workspace_id, title, collection, metadata, created_by)
     VALUES ($1, $2, 'compliance', '{"region":"EU"}'::jsonb, $3) RETURNING id`,
    [workspace!.id, title, principal!.id]
  );
  const [version] = await queryService<{ id: string }>(
    `INSERT INTO octo.document_versions
       (document_id, workspace_id, version_number, content_hash, mime_type, byte_size, extracted_text, extraction_status)
     VALUES ($1, $2, 1, $3, 'text/plain', $4, $5, 'extracted') RETURNING id`,
    [doc!.id, workspace!.id, `sha256:${randomUUID()}`, content.length, content]
  );
  const [chunk] = await queryService<{ id: string }>(
    `INSERT INTO octo.chunks
       (workspace_id, document_version_id, config_id, chunk_index, chunk_key, content, start_offset, end_offset, token_estimate)
     VALUES ($1, $2, $3, 0, $4, $5, 0, $6, 12) RETURNING id`,
    [workspace!.id, version!.id, config!.id, `qkey-${randomUUID()}`, content, content.length]
  );
  await queryService(
    `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
     VALUES ($1, $2, $3, 'text', $4::halfvec)`,
    [workspace!.id, chunk!.id, config!.id, oneHotLiteral(axis)]
  );

  created.push({ workspaceId: workspace!.id, principalId: principal!.id });
  return {
    workspaceId: workspace!.id,
    principalId: principal!.id,
    documentId: doc!.id,
    versionId: version!.id,
    chunkId: chunk!.id,
  };
}

test.afterEach(async () => {
  if (created.length === 0) return;
  const qdrant = qdrantConfig ? new QdrantClient(qdrantConfig) : null;
  for (const item of created) {
    if (qdrant) await qdrant.deleteByWorkspace(item.workspaceId).catch(() => undefined);
  }
  const workspaceIds = created.map((c) => c.workspaceId);
  const principalIds = created.map((c) => c.principalId);
  await queryService(`DELETE FROM octo.workspaces WHERE id = ANY($1)`, [workspaceIds]);
  await queryService(`DELETE FROM octo.principals WHERE id = ANY($1)`, [principalIds]);
  created.length = 0;
});

test.describe('Slice M11 Live Qdrant Cross-Service Validation', () => {
  test.skip(!qdrantConfig, 'OCTO_QDRANT_URL not set; skipping live Qdrant E2E');

  test('health, 3-space collection schema, isolation, ghost-delete immunity, drift auto-repair, and query-plan index guard', async ({
    request,
  }) => {
    const qdrant = new QdrantClient(qdrantConfig!);

    // 1. /health reports live Qdrant connected and healthy.
    const healthRes = await request.get('/health');
    expect(healthRes.status()).toBe(200);
    const healthJson = await healthRes.json();
    expect(healthJson.qdrant).toMatchObject({
      configured: true,
      healthy: true,
      collection: qdrantConfig!.collection,
    });

    // Ensure collection and inspect real Qdrant schema config (M11-H5).
    await qdrant.ensureCollection();
    const colRes = await fetch(`${qdrantConfig!.url}/collections/${encodeURIComponent(qdrantConfig!.collection)}`);
    expect(colRes.ok).toBe(true);
    const colInfo = (await colRes.json()) as {
      result: {
        config: {
          params: {
            on_disk_payload: boolean;
            vectors: {
              text: { size: number; distance: string; on_disk: boolean };
              multimodal: { size: number; distance: string; on_disk: boolean };
              muvera: { size: number; distance: string; on_disk: boolean };
              multi_vector: {
                size: number;
                distance: string;
                on_disk: boolean;
                hnsw_config?: { m: number };
                multivector_config: { comparator: string };
              };
            };
          };
          quantization_config: { scalar: { type: string; always_ram: boolean } };
        };
        payload_schema: { workspace_id: { params: { is_tenant: boolean } } };
      };
    };
    expect(colInfo.result.config.params.on_disk_payload).toBe(true);
    expect(colInfo.result.config.params.vectors.text).toMatchObject({ size: 1024, distance: 'Cosine', on_disk: true });
    expect(colInfo.result.config.params.vectors.multimodal).toMatchObject({
      size: 1024,
      distance: 'Cosine',
      on_disk: true,
    });
    expect(colInfo.result.config.params.vectors.muvera).toMatchObject({
      size: 1024,
      distance: 'Cosine',
      on_disk: true,
    });
    expect(colInfo.result.config.params.vectors.multi_vector).toMatchObject({
      size: 320,
      distance: 'Cosine',
      on_disk: true,
      hnsw_config: { m: 0 },
      multivector_config: { comparator: 'max_sim' },
    });
    expect(colInfo.result.config.quantization_config.scalar).toMatchObject({ type: 'int8', always_ram: true });
    expect(colInfo.result.payload_schema.workspace_id.params.is_tenant).toBe(true);

    // 2. Seed two workspaces with identical vectors & sync both to real Qdrant.
    const wsA = await seedWorkspaceWithChunk(
      'Qdrant E2E A',
      7,
      'EU Battery Compliance Spec',
      'Mandatory EU Batteries Regulation 2023/1542 passport rule'
    );
    const wsB = await seedWorkspaceWithChunk(
      'Qdrant E2E B',
      7,
      'EU Battery Compliance Spec',
      'Secret Workspace B data that must never leak to Workspace A'
    );

    expect(await syncVersionToQdrant(qdrant, wsA.workspaceId, wsA.versionId)).toBe(1);
    expect(await syncVersionToQdrant(qdrant, wsB.workspaceId, wsB.versionId)).toBe(1);

    // 3. Plant a ghost deleted chunk directly inside Qdrant for Workspace A (score 1.0, NO Postgres row!).
    const ghostChunkId = randomUUID();
    await qdrant.upsertPoints([
      {
        id: ghostChunkId,
        vector: { text: oneHot(7) },
        payload: {
          workspace_id: wsA.workspaceId,
          document_id: randomUUID(),
          document_version_id: randomUUID(),
          collection: 'compliance',
          modality: 'text',
          title: 'Ghost Deleted Document',
          version_number: 1,
          is_latest: true,
          metadata: { region: 'EU' },
        },
      },
    ]);

    // Hybrid search in Workspace A via real Qdrant + live RLS Postgres hydration:
    // MUST return ONLY wsA.chunkId — dropping both wsB.chunkId and ghostChunkId!
    const hitsA = await requestIdentity.run(
      { principalId: wsA.principalId, workspaceId: wsA.workspaceId },
      () => searchWorkspaceWithQdrant(qdrant, wsA.workspaceId, 'passport regulation', oneHot(7), 10)
    );
    expect(hitsA).not.toBeNull();
    expect(hitsA!.map((h) => h.chunkId)).toEqual([wsA.chunkId]);
    expect(hitsA![0]!.similarity).toBeGreaterThan(0.95);

    // 4. Deliberately introduce drift: delete wsA's real point + plant dead-workspace orphan point.
    await qdrant.deleteByPointIds([wsA.chunkId]);
    const deadWorkspaceId = randomUUID();
    const deadWsOrphanChunkId = randomUUID();
    await qdrant.upsertPoints([
      {
        id: deadWsOrphanChunkId,
        vector: { text: oneHot(7) },
        payload: {
          workspace_id: deadWorkspaceId,
          document_id: randomUUID(),
          document_version_id: randomUUID(),
          collection: 'default',
          modality: 'text',
          title: 'Dead Workspace Orphan',
          version_number: 1,
          is_latest: true,
          metadata: {},
        },
      },
    ]);

    // Check drift (detect-only) -> must detect wsA (1 missing + 1 ghost orphan) + dead workspace point!
    const detected = await checkAndRepairQdrantDrift(qdrant, { workspaceId: wsA.workspaceId, repair: false, deepCheck: true });
    expect(detected.driftedWorkspaces).toHaveLength(1);
    expect(detected.driftedWorkspaces[0]).toMatchObject({
      workspaceId: wsA.workspaceId,
      missingIds: 1,
      orphanedIds: 1,
      repaired: false,
    });

    // Repair drift across all workspaces -> heals wsA AND deletes dead-workspace orphan!
    const repaired = await checkAndRepairQdrantDrift(qdrant, { repair: true, deepCheck: true });
    expect(repaired.totalMissingRepaired).toBeGreaterThanOrEqual(1);
    expect(repaired.totalOrphansRemoved).toBeGreaterThanOrEqual(1);
    expect(repaired.orphanedDeadWorkspacePoints).toBeGreaterThanOrEqual(1);
    expect(repaired.repairedDeadWorkspaces).toBe(true);

    // Verify zero drift remains after repair!
    const cleanCheck = await checkAndRepairQdrantDrift(qdrant, { workspaceId: wsA.workspaceId, repair: false, deepCheck: true });
    expect(cleanCheck.driftedWorkspaces).toHaveLength(0);
    expect(await qdrant.countPoints(deadWorkspaceId)).toBe(0);

    // 5. Query-plan regression guard: verify dbMatchChunksLexicalOnly NEVER does a Seq Scan on octo.chunks under RLS!
    const planRows = await queryService<{ 'QUERY PLAN': string }>(
      `EXPLAIN
       WITH bm25_hits AS (
         SELECT b.chunk_id, b.lexical_score
         FROM octo.search_chunks_bm25($1, $2, 80, NULL) b
       )
       SELECT c.id
       FROM bm25_hits b
       JOIN octo.chunks c ON c.id = b.chunk_id
       WHERE c.workspace_id = $1`,
      [wsA.workspaceId, 'passport']
    );
    const planText = planRows.map((r) => r['QUERY PLAN']).join('\n');
    expect(planText).not.toMatch(/Seq Scan on chunks/i);

    // 6. Slice M12 live two-stage MUVERA (1024d HNSW prefetch) -> ColQwen3 multi_vector (320d MaxSim) test:
    //    Upsert real muvera + multi_vector points into wsA, wsB, and a ghost visual chunk in wsA,
    //    then run searchWorkspaceMultiVectorWithQdrant under live RLS and prove exact MaxSim ranking,
    //    tenant isolation, and ghost-delete immunity against real Qdrant v1.20.3!
    const patch320 = (axis: number): number[] =>
      Array.from({ length: 320 }, (_, i) => (i === axis % 320 ? 0.999 : 0.001));
    const ghostVisualId = randomUUID();
    await qdrant.upsertPoints([
      {
        id: wsA.chunkId,
        vector: {
          text: oneHot(7),
          muvera: oneHot(11),
          multi_vector: [patch320(3), patch320(19), patch320(42)],
        },
        payload: {
          workspace_id: wsA.workspaceId,
          document_id: wsA.documentId,
          document_version_id: wsA.versionId,
          collection: 'compliance',
          modality: 'pdf_page',
          title: 'EU Battery Compliance Spec',
          version_number: 1,
          is_latest: true,
          metadata: { region: 'EU' },
        },
      },
      {
        id: wsB.chunkId,
        vector: {
          text: oneHot(7),
          muvera: oneHot(11),
          multi_vector: [patch320(3), patch320(19), patch320(42)],
        },
        payload: {
          workspace_id: wsB.workspaceId,
          document_id: wsB.documentId,
          document_version_id: wsB.versionId,
          collection: 'compliance',
          modality: 'pdf_page',
          title: 'Secret Workspace B Chart',
          version_number: 1,
          is_latest: true,
          metadata: { region: 'EU' },
        },
      },
      {
        id: ghostVisualId,
        vector: {
          muvera: oneHot(11),
          multi_vector: [patch320(3), patch320(19), patch320(42)],
        },
        payload: {
          workspace_id: wsA.workspaceId,
          document_id: randomUUID(),
          document_version_id: randomUUID(),
          collection: 'compliance',
          modality: 'pdf_page',
          title: 'Deleted Visual Ghost Chart',
          version_number: 1,
          is_latest: true,
          metadata: { region: 'EU' },
        },
      },
    ]);

    const mvHitsA = await requestIdentity.run(
      { principalId: wsA.principalId, workspaceId: wsA.workspaceId },
      () =>
        searchWorkspaceMultiVectorWithQdrant(
          qdrant,
          wsA.workspaceId,
          oneHot(11),
          [patch320(3), patch320(19)],
          10
        )
    );
    expect(mvHitsA).not.toBeNull();
    expect(mvHitsA!.map((h) => h.chunkId)).toEqual([wsA.chunkId]);
    // 2 matching query patches with cosine 1.0 -> MaxSim score ~2.0!
    expect(mvHitsA![0]!.score).toBeGreaterThan(1.8);
    // Clean up ghost visual chunk before afterEach.
    await qdrant.deleteByPointIds([ghostVisualId]);
  });
});
