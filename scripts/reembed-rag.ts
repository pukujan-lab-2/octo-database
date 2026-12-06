/**
 * Direct RAG embedding backfill / rebuild (Slice 8 + Slice M1 RAG v2).
 *
 * Default mode re-embeds every existing chunk directly from `octo.chunks.content`
 * in batches without dropping chunks or re-running PDF OCR, preserving PDF
 * per-page passages, `document_id`, `collection`, `metadata`, `modality`,
 * `page`, `media_file_id`, and `locator`.
 *
 * Pass `--rechunk` to rebuild chunks from `octo.document_versions.extracted_text`
 * for non-PDF text documents (the legacy chunker-migration path).
 *
 * Options:
 *   --workspace <uuid>          Limit backfill to one workspace
 *   --space text|multimodal     Target embedding space (default: text)
 *   --batch <n>                 Batch size per embedding request (default: 32)
 *   --rechunk                   Re-chunk text versions from extracted_text
 *
 * Runs on the SERVICE pool (BYPASSRLS). Idempotent and safe to re-run.
 */

import { pathToFileURL } from 'node:url';
import {
  embedMultimodalInputs,
  embedTexts,
  loadEmbeddingConfigFromEnv,
  loadMultimodalEmbeddingConfigFromEnv,
} from '../src/rag/embeddings';
import { RAG_CHUNKER, RAG_CHUNK_OVERLAP, RAG_CHUNK_SIZE, RAG_MODEL_VERSION } from '../src/rag/ingest';
import { chunkKey, chunkText, type ChunkConfig } from '../src/rag/pipeline';
import { queryService, servicePool, withTransaction } from '../src/server/db';

const MODEL_VERSION = RAG_MODEL_VERSION;
const CHUNKER = RAG_CHUNKER;
const CHUNK_SIZE = RAG_CHUNK_SIZE;
const CHUNK_OVERLAP = RAG_CHUNK_OVERLAP;

export interface ReembedCliArgs {
  workspaceId: string | null;
  space: 'text' | 'multimodal';
  batchSize: number;
  rechunk: boolean;
}

export function parseReembedArgs(argv: string[]): ReembedCliArgs {
  let workspaceId: string | null = null;
  let space: 'text' | 'multimodal' = 'text';
  let batchSize = 32;
  let rechunk = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspaceId = argv[++i]!;
    } else if (arg === '--space' && argv[i + 1]) {
      const val = argv[++i]!;
      if (val !== 'text' && val !== 'multimodal') {
        throw new Error(`Invalid --space "${val}" (expected text or multimodal)`);
      }
      space = val;
    } else if (arg === '--batch' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n > 0 && n <= 256) batchSize = n;
    } else if (arg === '--rechunk') {
      rechunk = true;
    }
  }
  return { workspaceId, space, batchSize, rechunk };
}

async function ensureConfig(
  workspaceId: string,
  space: 'text' | 'multimodal',
  model: string,
  dimensions: number
): Promise<string> {
  const inserted = await queryService<{ id: string }>(
    `INSERT INTO octo.embedding_configs
       (workspace_id, embedding_space, model, model_version, dimensions, chunker, chunk_size, chunk_overlap)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (workspace_id, embedding_space, model, model_version, chunker, chunk_size, chunk_overlap)
     DO NOTHING
     RETURNING id`,
    [workspaceId, space, model, MODEL_VERSION, dimensions, CHUNKER, CHUNK_SIZE, CHUNK_OVERLAP]
  );
  if (inserted[0]) return inserted[0].id;

  const existing = await queryService<{ id: string }>(
    `SELECT id FROM octo.embedding_configs
      WHERE workspace_id = $1 AND embedding_space = $2 AND model = $3 AND model_version = $4
        AND chunker = $5 AND chunk_size = $6 AND chunk_overlap = $7`,
    [workspaceId, space, model, MODEL_VERSION, CHUNKER, CHUNK_SIZE, CHUNK_OVERLAP]
  );
  return existing[0]!.id;
}

/**
 * Re-embeds every chunk directly in place from `octo.chunks.content` without
 * modifying documents, versions, or chunk provenance (`modality`, `page`,
 * `media_file_id`, `locator`).
 */
export async function reembedChunksInPlace(options: {
  workspaceId: string | null;
  space: 'text' | 'multimodal';
  batchSize: number;
  model: string;
  dimensions: number;
  embedBatch: (texts: string[]) => Promise<number[][]>;
}): Promise<{ chunks: number }> {
  const rows = await queryService<{ id: string; workspace_id: string; content: string }>(
    `SELECT c.id, c.workspace_id, c.content
       FROM octo.chunks c
      WHERE ($1::uuid IS NULL OR c.workspace_id = $1)
      ORDER BY c.workspace_id, c.document_version_id, c.chunk_index`,
    [options.workspaceId]
  );

  const configIds = new Map<string, string>();
  const getConfigId = async (workspaceId: string): Promise<string> => {
    let id = configIds.get(workspaceId);
    if (!id) {
      id = await ensureConfig(workspaceId, options.space, options.model, options.dimensions);
      configIds.set(workspaceId, id);
    }
    return id;
  };

  let embeddedTotal = 0;
  for (let i = 0; i < rows.length; i += options.batchSize) {
    const batch = rows.slice(i, i + options.batchSize);
    const vectors = await options.embedBatch(batch.map((r) => r.content));

    await withTransaction(async (tx) => {
      for (let j = 0; j < batch.length; j += 1) {
        const row = batch[j]!;
        const configId = await getConfigId(row.workspace_id);
        await tx.query(
          `DELETE FROM octo.embeddings
            WHERE chunk_id = $1 AND embedding_space = $2 AND config_id <> $3`,
          [row.id, options.space, configId]
        );
        await tx.query(
          `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
           VALUES ($1, $2, $3, $4, $5::halfvec)
           ON CONFLICT (chunk_id, config_id) DO UPDATE
             SET embedding = EXCLUDED.embedding, embedding_space = EXCLUDED.embedding_space`,
          [row.workspace_id, row.id, configId, options.space, `[${vectors[j]!.join(',')}]`]
        );
      }
    }, servicePool);

    embeddedTotal += batch.length;
    if (embeddedTotal % (options.batchSize * 10) === 0 || embeddedTotal === rows.length) {
      console.log(`  re-embedded ${embeddedTotal}/${rows.length} chunks (space=${options.space})`);
    }
  }

  return { chunks: embeddedTotal };
}

async function main(): Promise<void> {
  const args = parseReembedArgs(process.argv.slice(2));
  const textConfig = args.space === 'text' ? loadEmbeddingConfigFromEnv() : null;
  const mmConfig = args.space === 'multimodal' ? loadMultimodalEmbeddingConfigFromEnv() : null;

  if (args.space === 'text' && !textConfig) {
    console.error(
      'reembed-rag: no embedding provider configured (set OCTO_EMBEDDING_BASE_URL and OCTO_EMBEDDING_MODEL)'
    );
    process.exit(2);
  }
  if (args.space === 'multimodal' && !mmConfig) {
    console.error(
      'reembed-rag: no multimodal embedding provider configured (set OCTO_MULTIMODAL_EMBEDDING_URL)'
    );
    process.exit(2);
  }

  const activeModel = args.space === 'text' ? textConfig!.model : mmConfig!.model;
  const activeDims = args.space === 'text' ? textConfig!.dimensions : mmConfig!.dimensions;

  if (!args.rechunk) {
    const outcome = await reembedChunksInPlace({
      workspaceId: args.workspaceId,
      space: args.space,
      batchSize: args.batchSize,
      model: activeModel,
      dimensions: activeDims,
      embedBatch: async (texts) =>
        args.space === 'text'
          ? (await embedTexts(textConfig!, texts)).vectors
          : (await embedMultimodalInputs(mmConfig!, texts.map((t) => ({ text: t })))).vectors,
    });

    console.log(
      JSON.stringify({
        mode: 'in-place-chunks',
        space: args.space,
        model: activeModel,
        dimensions: activeDims,
        chunks: outcome.chunks,
      })
    );
    return;
  }

  // Legacy re-chunk path for text versions when chunker rules change.
  const configIds = new Map<string, string>();
  const getConfigId = async (workspaceId: string): Promise<string> => {
    let id = configIds.get(workspaceId);
    if (!id) {
      id = await ensureConfig(workspaceId, args.space, activeModel, activeDims);
      configIds.set(workspaceId, id);
    }
    return id;
  };

  const versions = await queryService<{ id: string; workspace_id: string; extracted_text: string }>(
    `SELECT id, workspace_id, extracted_text
       FROM octo.document_versions
      WHERE extraction_status = 'extracted' AND extracted_text IS NOT NULL
        AND split_part(mime_type, ';', 1) <> 'application/pdf'
        AND ($1::uuid IS NULL OR workspace_id = $1)
      ORDER BY workspace_id, version_number`,
    [args.workspaceId]
  );

  const chunkConfig: ChunkConfig = {
    model: activeModel,
    modelVersion: MODEL_VERSION,
    dimensions: activeDims,
    chunker: CHUNKER,
    chunkSize: CHUNK_SIZE,
    chunkOverlap: CHUNK_OVERLAP,
  };

  let chunkTotal = 0;
  for (const version of versions) {
    const configId = await getConfigId(version.workspace_id);
    const chunks = chunkText(version.extracted_text, chunkConfig).map((c) => ({
      ...c,
      chunkKey: chunkKey(version.id, configId, c.chunkIndex),
    }));
    if (chunks.length === 0) continue;

    const vectors: number[][] = [];
    for (let i = 0; i < chunks.length; i += args.batchSize) {
      const batch = chunks.slice(i, i + args.batchSize);
      const res =
        args.space === 'text'
          ? await embedTexts(textConfig!, batch.map((c) => c.content))
          : await embedMultimodalInputs(mmConfig!, batch.map((c) => ({ text: c.content })));
      vectors.push(...res.vectors);
    }

    await withTransaction(async (tx) => {
      await tx.query(
        `DELETE FROM octo.embeddings
          WHERE embedding_space = $2
            AND chunk_id IN (SELECT id FROM octo.chunks WHERE document_version_id = $1)`,
        [version.id, args.space]
      );
      await tx.query('DELETE FROM octo.chunks WHERE document_version_id = $1', [version.id]);

      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        const inserted = await tx.query(
          `INSERT INTO octo.chunks
             (workspace_id, document_version_id, config_id, chunk_index, chunk_key, content,
              start_offset, end_offset, token_estimate)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [
            version.workspace_id, version.id, configId, chunk.chunkIndex, chunk.chunkKey,
            chunk.content, chunk.startOffset, chunk.endOffset, chunk.tokenEstimate,
          ]
        );
        const chunkId = (inserted.rows[0] as { id: string }).id;
        await tx.query(
          `INSERT INTO octo.embeddings (workspace_id, chunk_id, config_id, embedding_space, embedding)
           VALUES ($1, $2, $3, $4, $5::halfvec)`,
          [version.workspace_id, chunkId, configId, args.space, `[${vectors[i]!.join(',')}]`]
        );
      }
    }, servicePool);

    chunkTotal += chunks.length;
    console.log(`  ${version.workspace_id}  ${version.id}  ${chunks.length} chunks`);
  }

  console.log(
    JSON.stringify({
      mode: 'rechunk',
      space: args.space,
      model: activeModel,
      dimensions: activeDims,
      versions: versions.length,
      chunks: chunkTotal,
    })
  );
}

const isEntrypoint = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isEntrypoint) {
  main()
    .catch((err) => {
      console.error(err);
      process.exit(1);
    })
    .finally(() => servicePool.end().catch(() => undefined));
}
