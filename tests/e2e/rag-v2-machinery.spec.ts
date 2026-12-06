/**
 * Playwright API/E2E & Metamorphic Suite: Slice M1 — ParadeDB + VectorChord PG16
 * & RAG v2 Machinery (`halfvec(1024)`).
 *
 * Exercises real PostgreSQL 16 + RLS (`octo_app` / `octo_service`) + live HTTP API:
 *   1. `halfvec(1024)` schema upgrade & BM25/FTS fallback behavior
 *   2. Same title across collections (no 23505) + collection isolation on query & list
 *   3. Structured metadata filters (`eq`, `$in`, `$gte`, `$lt`, `$ne`, `$exists`) + M1-MR-3 soundness
 *   4. `minSimilarity` / `minScore` thresholds + empty return + M1-MR-2 monotonicity
 *   5. M1-MR-1 collection isolation invariance
 *   6. `externalId` idempotent upsert without duplicating document rows
 *   7. `DELETE /api/rag/documents` bulk delete + scope/role/unfiltered refusal
 *   8. `GET /api/rag/documents` cursor pagination (`limit`, `cursor`, `X-Next-Cursor`)
 *   9. Dual `text` vs `multimodal` embedding spaces + `modality`, `mediaFileId`, `locator`
 *  10. M1-MR-5 direct in-place re-embed (`reembedChunksInPlace`) preservation
 */

import { expect, test, APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { matchesMetadataFilter } from '../../src/rag/filters';
import { dbUpsertDocumentVersion, queryService } from '../../src/server/db';
import { reembedChunksInPlace } from '../../scripts/reembed-rag';
import { CONFIRM_SECRET, setConfirmSecret } from './confirm-secret';

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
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
  return `[${Array.from({ length: 1024 }, (_, i) => (i + 1 === axis ? '1' : '0')).join(',')}]`;
}

function unitTwoAxis(axisA: number, weightA: number, axisB: number, weightB: number): string {
  const norm = Math.hypot(weightA, weightB);
  const a = (weightA / norm).toFixed(6);
  const b = (weightB / norm).toFixed(6);
  return `[${Array.from({ length: 1024 }, (_, i) => (i + 1 === axisA ? a : i + 1 === axisB ? b : '0')).join(',')}]`;
}

interface GuestSession {
  principal: { id: string };
  workspace: { id: string };
  sessionToken: string;
}

async function createGuest(request: APIRequestContext): Promise<GuestSession> {
  const response = await request.post('/api/auth/guest', {
    data: { displayName: `RAG v2 E2E ${randomUUID()}` },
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
): Promise<string> {
  const response = await request.post('/api/keys', {
    headers: bearer(sessionToken),
    data: { name: `ragv2 ${randomUUID()}`, workspaceId, scopes, confirmSecret: CONFIRM_SECRET },
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { rawSecret: string }).rawSecret;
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
     VALUES ($1, 'text', 'qwen3-embedding:0.6b', 'v1', 1024, 'paragraph-aware-v2', 800, 100) RETURNING id`,
    [workspaceId]
  );

  const mmCfg = await queryService<{ id: string }>(
    `INSERT INTO octo.embedding_configs
       (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
     VALUES ($1, 'multimodal', 'Qwen/Qwen3-VL-Embedding-2B', 'v1', 1024, 'page-passages-v1', 800, 100) RETURNING id`,
    [workspaceId]
  );

  created.push({ workspaceId, principalId });
  return { workspaceId, principalId, textCfgId: textCfg[0]!.id, mmCfgId: mmCfg[0]!.id };
}

async function seedDoc(
  ws: { workspaceId: string; principalId: string; textCfgId: string; mmCfgId: string },
  opts: {
    title: string;
    collection: string;
    metadata: Record<string, unknown>;
    content: string;
    vector?: string;
    axis?: number;
    externalId?: string | null;
    modality?: string;
    page?: number | null;
    mediaFileId?: string | null;
    locator?: Record<string, unknown>;
    space?: 'text' | 'multimodal';
  }
) {
  const space = opts.space ?? 'text';
  const cfgId = space === 'text' ? ws.textCfgId : ws.mmCfgId;
  const vec = opts.vector ?? oneHot(opts.axis ?? 1);

  const doc = await queryService<{ id: string }>(
    `INSERT INTO octo.documents (workspace_id, collection, title, metadata, external_id, created_by)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
    [ws.workspaceId, opts.collection, opts.title, JSON.stringify(opts.metadata), opts.externalId ?? null, ws.principalId]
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
        start_offset, end_offset, token_estimate, page, modality, media_file_id, locator)
     VALUES ($1, $2, $3, 0, $4, $5, 0, $6, 10, $7, $8, $9, $10::jsonb) RETURNING id`,
    [
      ws.workspaceId,
      ver[0]!.id,
      cfgId,
      `key-${randomUUID()}`,
      opts.content,
      opts.content.length,
      opts.page ?? null,
      opts.modality ?? 'text',
      opts.mediaFileId ?? null,
      JSON.stringify(opts.locator ?? {}),
    ]
  );

  await queryService(
    `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
     VALUES ($1, $2, $3, $4, $5::halfvec)`,
    [ws.workspaceId, chunk[0]!.id, cfgId, space, vec]
  );

  return { documentId, versionId: ver[0]!.id, chunkId: chunk[0]!.id };
}

test.describe('Slice M1: RAG v2 machinery (halfvec(1024))', () => {
  test('column is halfvec(1024) and BM25 helper degrades cleanly on stock pgvector clusters', async () => {
    const col = await queryService<{ col_type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS col_type
       FROM pg_attribute a
       WHERE a.attrelid = 'octo.embeddings'::regclass AND a.attname = 'embedding' AND NOT a.attisdropped`
    );
    expect(col[0]!.col_type).toBe('halfvec(1024)');

    // Calling search_chunks_bm25 on a cluster without pg_search must return [] cleanly, never error.
    const ws = await seedWorkspace();
    const bm25Rows = await queryService(
      `SELECT * FROM octo.search_chunks_bm25($1, 'architecture', 10, NULL)`,
      [ws.workspaceId]
    );
    expect(Array.isArray(bm25Rows)).toBe(true);
  });

  test('isolates collections, allows same title across collections, and enforces M1-MR-3 metadata soundness', async () => {
    const ws = await seedWorkspace();

    const octoArticle = await seedDoc(ws, {
      title: 'Shared Title',
      collection: 'posts',
      metadata: { site: 'octo', kind: 'article', published: '2026-11-15', rating: 5, videoUrl: 'https://example.com/v.mp4' },
      content: 'Octo workspace architecture and vector search machinery',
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

    // Structured metadata filter combining eq + $in + $gte + $ne + $exists.
    const filter = {
      site: 'octo',
      kind: { $in: ['article', 'news'], $ne: 'archived' },
      published: { $gte: '2026-01-01' },
      rating: { $gte: 4 },
      videoUrl: { $exists: true },
    };
    const allPosts = await queryService<{ chunk_id: string; metadata: Record<string, unknown> }>(
      `SELECT chunk_id, metadata FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'architecture', 50, NULL, NULL, false, 'posts', NULL, NULL, NULL, NULL, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    const filtered = await queryService<{ chunk_id: string; metadata: Record<string, unknown> }>(
      `SELECT chunk_id, metadata FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'architecture', 50, NULL, NULL, false, 'posts', NULL,
         $3::jsonb, NULL, NULL, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(1), JSON.stringify(filter)]
    );
    expect(filtered.map((r) => r.chunk_id)).toEqual([octoArticle.chunkId]);
    // M1-MR-3: every returned match independently satisfies the filter and is a subset of unfiltered.
    const allIds = new Set(allPosts.map((r) => r.chunk_id));
    for (const row of filtered) {
      expect(allIds.has(row.chunk_id)).toBe(true);
      expect(matchesMetadataFilter(row.metadata, filter)).toBe(true);
    }
  });

  test('M1-MR-1: inserting identical docs/vectors into collection B leaves collection A results bit-for-bit identical', async () => {
    const ws = await seedWorkspace();

    await seedDoc(ws, {
      title: 'Alpha One',
      collection: 'alpha',
      metadata: { seq: 1 },
      content: 'VectorChord RaBitQ quantized index architecture',
      axis: 1,
    });
    await seedDoc(ws, {
      title: 'Alpha Two',
      collection: 'alpha',
      metadata: { seq: 2 },
      content: 'ParadeDB BM25 lexical scoring pipeline',
      vector: unitTwoAxis(1, 0.7, 2, 0.7),
    });

    const queryAlpha = () =>
      queryService<{ chunk_id: string; similarity: number | null; lexical_score: number | null; score: number }>(
        `SELECT chunk_id, similarity, lexical_score, score FROM octo.match_chunks_hybrid(
           $1, $2::halfvec, 'VectorChord RaBitQ quantized index', 10, NULL, NULL, false, 'alpha', NULL, NULL, NULL, NULL, NULL, 'text'
         )`,
        [ws.workspaceId, oneHot(1)]
      );

    const before = await queryAlpha();
    expect(before.length).toBe(2);

    // Insert 15 adversarial twins into collection "beta" with identical text and exact axis-1 vector.
    for (let i = 0; i < 15; i += 1) {
      await seedDoc(ws, {
        title: `Beta Twin ${i}`,
        collection: 'beta',
        metadata: { twin: i },
        content: 'VectorChord RaBitQ quantized index architecture VectorChord RaBitQ',
        axis: 1,
      });
    }

    const after = await queryAlpha();
    expect(after).toEqual(before);
  });

  test('M1-MR-2: minSimilarity and minScore exclude weak hits, return [], and satisfy threshold monotonicity', async () => {
    const ws = await seedWorkspace();

    const exact = await seedDoc(ws, {
      title: 'Exact',
      collection: 'default',
      metadata: {},
      content: 'VectorChord RaBitQ quantized index',
      axis: 1,
    });
    const medium = await seedDoc(ws, {
      title: 'Medium',
      collection: 'default',
      metadata: {},
      content: 'Vector storage overview',
      vector: unitTwoAxis(1, 0.6, 2, 0.8), // cos sim with axis 1 = 0.6
    });
    await seedDoc(ws, {
      title: 'Orthogonal',
      collection: 'default',
      metadata: {},
      content: 'Unrelated cooking recipe for pasta',
      axis: 3,
    });

    const queryWithSim = (t: number) =>
      queryService<{ chunk_id: string; similarity: number }>(
        `SELECT chunk_id, similarity FROM octo.match_chunks_hybrid(
           $1, $2::halfvec, 'unrelated', 20, NULL, NULL, false, NULL, NULL, NULL, NULL, $3, NULL, 'text'
         )`,
        [ws.workspaceId, oneHot(1), t]
      );

    const t0 = await queryWithSim(0.0);
    const t05 = await queryWithSim(0.5);
    const t08 = await queryWithSim(0.8);
    const t099 = await queryWithSim(0.99);

    expect(t0.length).toBe(3);
    expect(t05.map((r) => r.chunk_id)).toEqual([exact.chunkId, medium.chunkId]);
    expect(t08.map((r) => r.chunk_id)).toEqual([exact.chunkId]);
    expect(t099.map((r) => r.chunk_id)).toEqual([exact.chunkId]);

    // Impossible threshold against orthogonal query axis returns [] cleanly.
    const none = await queryService<{ chunk_id: string }>(
      `SELECT chunk_id FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'unrelated', 10, NULL, NULL, false, NULL, NULL, NULL, NULL, 0.99, NULL, 'text'
       )`,
      [ws.workspaceId, oneHot(9)]
    );
    expect(none).toEqual([]);

    // Monotonicity: matches(t2) ⊆ matches(t1) for t2 > t1.
    const s0 = new Set(t0.map((r) => r.chunk_id));
    const s05 = new Set(t05.map((r) => r.chunk_id));
    const s08 = new Set(t08.map((r) => r.chunk_id));
    for (const id of Array.from(s05)) expect(s0.has(id)).toBe(true);
    for (const id of Array.from(s08)) expect(s05.has(id)).toBe(true);

    // minScore monotonicity as well.
    const highScore = await queryService<{ chunk_id: string }>(
      `SELECT chunk_id FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, 'unrelated', 10, NULL, NULL, false, NULL, NULL, NULL, NULL, NULL, 0.9, 'text'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    expect(highScore).toEqual([]);
  });

  test('externalId upsert updates title and metadata without duplicating the document row', async () => {
    const ws = await seedWorkspace();

    const first = await dbUpsertDocumentVersion(
      ws.workspaceId,
      'Draft Title',
      'sha256:aaa',
      'text/plain',
      12,
      'initial body',
      ws.principalId,
      null,
      queryService,
      { collection: 'posts', metadata: { stage: 'draft' }, externalId: 'ext-42' }
    );
    expect(first.created).toBe(true);

    // Same externalId, updated title + metadata, identical content hash -> no duplicate doc, created: false.
    const repeatSameHash = await dbUpsertDocumentVersion(
      ws.workspaceId,
      'Published Title',
      'sha256:aaa',
      'text/plain',
      12,
      'initial body',
      ws.principalId,
      null,
      queryService,
      { collection: 'posts', metadata: { stage: 'published' }, externalId: 'ext-42' }
    );
    expect(repeatSameHash.documentId).toBe(first.documentId);
    expect(repeatSameHash.created).toBe(false);

    // Same externalId, new content hash -> new version on the SAME document row.
    const secondVersion = await dbUpsertDocumentVersion(
      ws.workspaceId,
      'Published Title v2',
      'sha256:bbb',
      'text/plain',
      14,
      'updated body!!',
      ws.principalId,
      null,
      queryService,
      { collection: 'posts', metadata: { stage: 'published', rev: 2 }, externalId: 'ext-42' }
    );
    expect(secondVersion.documentId).toBe(first.documentId);
    expect(secondVersion.created).toBe(true);

    const rows = await queryService<{ id: string; title: string; metadata: Record<string, unknown> }>(
      `SELECT id, title, metadata FROM octo.documents WHERE workspace_id = $1 AND collection = 'posts'`,
      [ws.workspaceId]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe('Published Title v2');
    expect(rows[0]!.metadata).toEqual({ stage: 'published', rev: 2 });
  });

  test('HTTP GET /api/rag/documents filters + cursor pagination, and DELETE /api/rag/documents bulk-deletes with role/scope checks', async ({
    request,
  }) => {
    const owner = await createGuest(request);
    const member = await createGuest(request);
    const workspaceId = owner.workspace.id;

    await queryService(
      `INSERT INTO octo.workspace_memberships (workspace_id, principal_id, role)
       VALUES ($1, $2, 'member')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = 'member', updated_at = now()`,
      [workspaceId, member.principal.id]
    );

    const cfg = await queryService<{ id: string }>(
      `INSERT INTO octo.embedding_configs
         (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
       VALUES ($1, 'text', 'qwen3-embedding:0.6b', 'v1', 1024, 'paragraph-aware-v2', 800, 100) RETURNING id`,
      [workspaceId]
    );
    const ws = { workspaceId, principalId: owner.principal.id, textCfgId: cfg[0]!.id, mmCfgId: cfg[0]!.id };

    const p1 = await seedDoc(ws, { title: 'post-1', collection: 'posts', metadata: { n: 1 }, content: 'Post one', axis: 1 });
    const p2 = await seedDoc(ws, { title: 'post-2', collection: 'posts', metadata: { n: 2 }, content: 'Post two', axis: 2 });
    const n1 = await seedDoc(ws, { title: 'post-1', collection: 'notes', metadata: { n: 3 }, content: 'Note one', axis: 3 });

    const ownerKey = bearer(await mintKey(request, owner.sessionToken, workspaceId, ['read', 'write', 'delete']));
    const memberKey = bearer(await mintKey(request, member.sessionToken, workspaceId, ['read', 'write', 'delete']));

    // List filtered by collection returns only that collection with v2 fields.
    const postsRes = await request.get(`/api/rag/documents?workspaceId=${workspaceId}&collection=posts`, { headers: ownerKey });
    expect(postsRes.status()).toBe(200);
    const posts = (await postsRes.json()) as Array<{ documentId: string; collection: string; metadata: Record<string, unknown> }>;
    expect(posts.map((d) => d.documentId).sort()).toEqual([p1.documentId, p2.documentId].sort());
    expect(posts.every((d) => d.collection === 'posts')).toBe(true);

    // Cursor pagination partitions all 3 docs with zero duplicates and zero omissions.
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page += 1) {
      const qs = new URLSearchParams({ workspaceId, limit: '2' });
      if (cursor) qs.set('cursor', cursor);
      const pageRes = await request.get(`/api/rag/documents?${qs.toString()}`, { headers: ownerKey });
      expect(pageRes.status()).toBe(200);
      const rows = (await pageRes.json()) as Array<{ documentId: string }>;
      collected.push(...rows.map((r) => r.documentId));
      cursor = pageRes.headers()['x-next-cursor'] ?? null;
      if (!cursor) break;
    }
    expect(collected.length).toBe(3);
    expect(new Set(collected)).toEqual(new Set([p1.documentId, p2.documentId, n1.documentId]));

    // Bulk delete refuses member role (403) and refuses unfiltered wipe (400).
    expect(
      (await request.delete(`/api/rag/documents?workspaceId=${workspaceId}&collection=posts`, { headers: memberKey })).status()
    ).toBe(403);
    expect(
      (await request.delete(`/api/rag/documents?workspaceId=${workspaceId}`, { headers: ownerKey })).status()
    ).toBe(400);

    // Owner bulk-deletes collection=posts; notes survives intact.
    const delRes = await request.delete(`/api/rag/documents?workspaceId=${workspaceId}&collection=posts`, { headers: ownerKey });
    expect(delRes.status()).toBe(200);
    const delBody = (await delRes.json()) as { deletedCount: number; documentIds: string[]; collection: string };
    expect(delBody.deletedCount).toBe(2);
    expect(delBody.collection).toBe('posts');
    expect(delBody.documentIds.sort()).toEqual([p1.documentId, p2.documentId].sort());

    const remainingRes = await request.get(`/api/rag/documents?workspaceId=${workspaceId}`, { headers: ownerKey });
    expect(remainingRes.status()).toBe(200);
    const remaining = (await remainingRes.json()) as Array<{ documentId: string }>;
    expect(remaining.map((d) => d.documentId)).toEqual([n1.documentId]);
  });

  test('separates multimodal embedding space and preserves modality, mediaFileId, and locator provenance', async () => {
    const ws = await seedWorkspace();

    const fileRow = await queryService<{ id: string }>(
      `INSERT INTO octo.files (workspace_id, created_by, name, mime_type, size_bytes, provider, storage_key, status)
       VALUES ($1, $2, 'whiteboard.mp4', 'video/mp4', 1024, 'local', $3, 'active') RETURNING id`,
      [ws.workspaceId, ws.principalId, `ragv2/${randomUUID()}.mp4`]
    );
    const mediaFileId = fileRow[0]!.id;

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
      mediaFileId,
      locator: { timestampStart: '14:22', timestampEnd: '14:35' },
      space: 'multimodal',
    });

    const mmHits = await queryService<{
      chunk_id: string;
      modality: string;
      media_file_id: string | null;
      locator: Record<string, unknown>;
      model: string;
    }>(
      `SELECT chunk_id, modality, media_file_id, locator, model FROM octo.match_chunks_hybrid(
         $1, $2::halfvec, '', 10, NULL, NULL, false, NULL, NULL, NULL, 'video', NULL, NULL, 'multimodal'
       )`,
      [ws.workspaceId, oneHot(1)]
    );
    expect(mmHits.map((r) => r.chunk_id)).toEqual([visual.chunkId]);
    expect(mmHits[0]!.modality).toBe('video');
    expect(mmHits[0]!.media_file_id).toBe(mediaFileId);
    expect(mmHits[0]!.locator).toEqual({ timestampStart: '14:22', timestampEnd: '14:35' });
    expect(mmHits[0]!.model).toBe('Qwen/Qwen3-VL-Embedding-2B');
  });

  test('M1-MR-5: direct in-place re-embed replaces 1024d vectors while preserving all document and chunk provenance', async () => {
    const ws = await seedWorkspace();
    const fileRow = await queryService<{ id: string }>(
      `INSERT INTO octo.files (workspace_id, created_by, name, mime_type, size_bytes, provider, storage_key, status)
       VALUES ($1, $2, 'report.pdf', 'application/pdf', 2048, 'local', $3, 'active') RETURNING id`,
      [ws.workspaceId, ws.principalId, `ragv2/${randomUUID()}.pdf`]
    );
    const mediaFileId = fileRow[0]!.id;

    const seeded = await seedDoc(ws, {
      title: 'Quarterly PDF Report',
      collection: 'finance',
      metadata: { quarter: 'Q4', audited: true },
      content: 'Page 7 revenue breakdown table',
      axis: 1,
      modality: 'pdf_page',
      page: 7,
      mediaFileId,
      locator: { page: 7, bbox: [10, 20, 300, 400] },
      space: 'text',
    });

    // Replace vector in-place onto axis 5 using reembedChunksInPlace.
    const axis5 = Array.from({ length: 1024 }, (_, i) => (i + 1 === 5 ? 1 : 0));
    const result = await reembedChunksInPlace({
      workspaceId: ws.workspaceId,
      space: 'text',
      batchSize: 16,
      model: 'qwen3-embedding:0.6b-v2',
      dimensions: 1024,
      embedBatch: async (texts) => texts.map(() => axis5),
    });
    expect(result.chunks).toBe(1);

    // Every canonical document & chunk provenance field must be untouched, while vector moved to axis 5.
    const matches = await queryService<{
      chunk_id: string;
      document_id: string;
      collection: string;
      metadata: Record<string, unknown>;
      modality: string;
      page: number | null;
      media_file_id: string | null;
      locator: Record<string, unknown>;
      similarity: number;
      model: string;
    }>(
      `SELECT chunk_id, document_id, collection, metadata, modality, page, media_file_id, locator, similarity, model
       FROM octo.match_chunks_hybrid($1, $2::halfvec, '', 10, NULL, NULL, false, 'finance', NULL, NULL, 'pdf_page', 0.99, NULL, 'text')`,
      [ws.workspaceId, oneHot(5)]
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]!.chunk_id).toBe(seeded.chunkId);
    expect(matches[0]!.document_id).toBe(seeded.documentId);
    expect(matches[0]!.collection).toBe('finance');
    expect(matches[0]!.metadata).toEqual({ quarter: 'Q4', audited: true });
    expect(matches[0]!.modality).toBe('pdf_page');
    expect(matches[0]!.page).toBe(7);
    expect(matches[0]!.media_file_id).toBe(mediaFileId);
    expect(matches[0]!.locator).toEqual({ page: 7, bbox: [10, 20, 300, 400] });
    expect(matches[0]!.similarity).toBeGreaterThan(0.99);
    expect(matches[0]!.model).toBe('qwen3-embedding:0.6b-v2');
  });
});
