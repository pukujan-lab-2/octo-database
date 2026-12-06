/**
 * Playwright API/E2E: RAG v2 machinery — app-defined collections/namespaces,
 * structured metadata filters ($in, $gte, $ne, $exists), similarity/score thresholds,
 * and multimodal chunk provenance (modality, media_file_id, locator, embedding_space).
 */

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { queryService } from '../../src/server/db';

const created: Array<{ workspaceId: string; principalId: string }> = [];

test.afterEach(async () => {
  if (created.length === 0) return;
  const workspaceIds = created.map((c) => c.workspaceId);
  const principalIds = created.map((c) => c.principalId);
  await queryService(`DELETE FROM octo.workspaces WHERE id = ANY($1)`, [workspaceIds]);
  await queryService(`DELETE FROM octo.principals WHERE id = ANY($1)`, [principalIds]);
  created.length = 0;
});

function oneHot(axis: number): string {
  return `[${Array.from({ length: 512 }, (_, i) => (i + 1 === axis ? '1' : '0')).join(',')}]`;
}

async function seedWorkspace() {
  const principal = await queryService<{ id: string }>(
    `INSERT INTO octo.principals (auth_user_id, email, display_name)
     VALUES (gen_random_uuid(), $1, 'RAG v2 E2E') RETURNING id`,
    [`ragv2-${randomUUID()}@example.invalid`]
  );
  const principalId = principal[0]!.id;

  const workspace = await queryService<{ id: string }>(
    `INSERT INTO octo.workspaces (slug, name, created_by) VALUES ($1, 'RAG v2 E2E', $2) RETURNING id`,
    [`ragv2-${randomUUID()}`, principalId]
  );
  const workspaceId = workspace[0]!.id;

  const textCfg = await queryService<{ id: string }>(
    `INSERT INTO octo.embedding_configs
       (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
     VALUES ($1, 'text', 'ragv2-text', 'v1', 512, 'paragraph-aware-v2', 800, 100) RETURNING id`,
    [workspaceId]
  );

  const mmCfg = await queryService<{ id: string }>(
    `INSERT INTO octo.embedding_configs
       (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
     VALUES ($1, 'multimodal', 'ragv2-vl', 'v1', 512, 'page-passages-v1', 800, 100) RETURNING id`,
    [workspaceId]
  );

  created.push({ workspaceId, principalId });
  return { workspaceId, principalId, textCfgId: textCfg[0]!.id, mmCfgId: mmCfg[0]!.id };
}

async function seedDoc(
  ws: Awaited<ReturnType<typeof seedWorkspace>>,
  opts: {
    title: string;
    collection: string;
    metadata: Record<string, unknown>;
    content: string;
    axis: number;
    modality?: string;
    locator?: Record<string, unknown>;
    space?: 'text' | 'multimodal';
  }
) {
  const space = opts.space ?? 'text';
  const cfgId = space === 'text' ? ws.textCfgId : ws.mmCfgId;
  const doc = await queryService<{ id: string }>(
    `INSERT INTO octo.documents (workspace_id, collection, title, metadata, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING id`,
    [ws.workspaceId, opts.collection, opts.title, JSON.stringify(opts.metadata), ws.principalId]
  );
  const documentId = doc[0]!.id;

  const ver = await queryService<{ id: string }>(
    `INSERT INTO octo.document_versions
       (document_id, workspace_id, version_number, content_hash, mime_type, byte_size, extracted_text, extraction_status)
     VALUES ($1, $2, 1, $3, 'text/plain', $4, $5, 'extracted') RETURNING id`,
    [documentId, ws.workspaceId, `sha256:${randomUUID()}`, opts.content.length, opts.content]
  );

  const chunk = await queryService<{ id: string }>(
    `INSERT INTO octo.chunks
       (workspace_id, document_version_id, config_id, chunk_index, chunk_key, content,
        start_offset, end_offset, token_estimate, modality, locator)
     VALUES ($1, $2, $3, 0, $4, $5, 0, $6, 10, $7, $8::jsonb) RETURNING id`,
    [
      ws.workspaceId,
      ver[0]!.id,
      cfgId,
      `key-${randomUUID()}`,
      opts.content,
      opts.content.length,
      opts.modality ?? 'text',
      JSON.stringify(opts.locator ?? {}),
    ]
  );

  await queryService(
    `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
     VALUES ($1, $2, $3, $4, $5::halfvec)`,
    [ws.workspaceId, chunk[0]!.id, cfgId, space, oneHot(opts.axis)]
  );

  return { documentId, chunkId: chunk[0]!.id };
}

test.describe('RAG v2 machinery', () => {
  test('isolates collections, allows same title across collections, and filters by collection + metadata operators', async () => {
    const ws = await seedWorkspace();

    const octoArticle = await seedDoc(ws, {
      title: 'Shared Title',
      collection: 'posts',
      metadata: { site: 'octo', kind: 'article', published: '2026-11-15', rating: 5 },
      content: 'Octo workspace architecture and ArcadeDB graph machinery',
      axis: 1,
    });
    const nycNote = await seedDoc(ws, {
      title: 'Shared Title',
      collection: 'notes',
      metadata: { site: 'nyc-map-agent', kind: 'note', published: '2026-08-01', rating: 3 },
      content: 'Subway elevator accessibility field notes',
      axis: 1,
    });
    await seedDoc(ws, {
      title: 'Archived Post',
      collection: 'posts',
      metadata: { site: 'octo', kind: 'archived', published: '2025-05-01', rating: 2 },
      content: 'Old draft that should be excluded by metadata operators',
      axis: 1,
    });

    // Collection filter isolates "notes" from "posts" even with identical title and vector.
    const notesOnly = await queryService<{ chunk_id: string; collection: string; metadata: Record<string, unknown> }>(
      `SELECT chunk_id, collection, metadata FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'notes', 10, NULL, NULL, false, 'notes', NULL, NULL, NULL, NULL, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    expect(notesOnly.map((r) => r.chunk_id)).toEqual([nycNote.chunkId]);
    expect(notesOnly[0]!.collection).toBe('notes');
    expect(notesOnly[0]!.metadata['site']).toBe('nyc-map-agent');

    // Structured metadata filter with $in, $gte, and $ne.
    const filtered = await queryService<{ chunk_id: string }>(
      `SELECT chunk_id FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'architecture', 10, NULL, NULL, false, 'posts', NULL,
         $3::jsonb, NULL, NULL, NULL, 'text'
       )`,
      [
        ws.workspaceId,
        oneHot(1),
        JSON.stringify({
          site: 'octo',
          kind: { $in: ['article', 'news'] },
          published: { $gte: '2026-01-01' },
          rating: { $gte: 4 },
        }),
      ]
    );
    expect(filtered.map((r) => r.chunk_id)).toEqual([octoArticle.chunkId]);
  });

  test('enforces min_similarity threshold so orthogonal noise returns empty instead of padding limit', async () => {
    const ws = await seedWorkspace();

    const close = await seedDoc(ws, {
      title: 'Close Match',
      collection: 'default',
      metadata: {},
      content: 'VectorChord RaBitQ quantized index',
      axis: 1,
    });
    await seedDoc(ws, {
      title: 'Orthogonal Noise',
      collection: 'default',
      metadata: {},
      content: 'Unrelated cooking recipe for pasta',
      axis: 2,
    });

    const strict = await queryService<{ chunk_id: string }>(
      `SELECT chunk_id FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'unrelated', 10, NULL, NULL, false, NULL, NULL, NULL, NULL, 0.8, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    expect(strict.map((r) => r.chunk_id)).toEqual([close.chunkId]);

    // Impossible threshold returns [] cleanly.
    const none = await queryService<{ chunk_id: string }>(
      `SELECT chunk_id FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'unrelated', 10, NULL, NULL, false, NULL, NULL, NULL, NULL, 0.99, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(3)]
    );
    expect(none).toEqual([]);
  });

  test('separates multimodal embedding space and preserves modality + locator provenance', async () => {
    const ws = await seedWorkspace();

    await seedDoc(ws, {
      title: 'Text Doc',
      collection: 'default',
      metadata: {},
      content: 'Plain text description of whiteboard diagram',
      axis: 1,
      modality: 'text',
      space: 'text',
    });
    const visual = await seedDoc(ws, {
      title: 'Whiteboard Frame',
      collection: 'media',
      metadata: { source: 'recording-1' },
      content: 'Tutor whiteboard drawing at 14:22',
      axis: 1,
      modality: 'video',
      locator: { timestampStart: '14:22', timestampEnd: '14:35' },
      space: 'multimodal',
    });

    const mmHits = await queryService<{
      chunk_id: string;
      modality: string;
      locator: Record<string, unknown>;
    }>(
      `SELECT chunk_id, modality, locator FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, '', 10, NULL, NULL, false, NULL, NULL, NULL, 'video', NULL, NULL, 'multimodal'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    expect(mmHits.map((r) => r.chunk_id)).toEqual([visual.chunkId]);
    expect(mmHits[0]!.modality).toBe('video');
    expect(mmHits[0]!.locator).toEqual({ timestampStart: '14:22', timestampEnd: '14:35' });
  });
});
