/**
 * Idempotent Postgres -> Qdrant backfill script.
 *
 * Streams all canonical chunk embeddings from PostgreSQL (`octo.chunks` +
 * `octo.chunk_embeddings`) in keyset-paginated batches and upserts them into
 * Qdrant with full workspace/document/metadata payload and named vectors
 * (`text`, `multimodal`). Safe to interrupt and re-run at any time.
 *
 * Usage:
 *   npm run qdrant:backfill
 *   npm run qdrant:backfill -- --workspace <uuid> --batch 512
 */

import * as fs from 'node:fs';
import { QdrantClient, loadQdrantConfigFromEnv } from '../src/rag/qdrant-client';
import { dbPool, dbReadChunksForQdrantBatch, servicePool } from '../src/server/db';
import { buildQdrantPointsFromRows } from '../src/server/qdrant-sync';

if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

interface CliArgs {
  workspaceId?: string;
  batchSize: number;
}

function parseArgs(argv: string[]): CliArgs {
  let workspaceId: string | undefined;
  let batchSize = 256;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspaceId = argv[i + 1];
      i += 1;
    } else if (arg === '--batch' && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isInteger(n) && n >= 16 && n <= 1000) {
        batchSize = n;
      }
      i += 1;
    }
  }
  return { workspaceId, batchSize };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadQdrantConfigFromEnv();
  if (!cfg) {
    console.error('[qdrant:backfill] OCTO_QDRANT_URL is not set. Nothing to backfill.');
    process.exitCode = 1;
    return;
  }

  const client = new QdrantClient(cfg);
  console.log(
    `[qdrant:backfill] Ensuring collection "${cfg.collection}" at ${cfg.url} (batch=${args.batchSize}${args.workspaceId ? `, workspace=${args.workspaceId}` : ''})...`
  );
  await client.ensureCollection();

  let afterChunkId: string | undefined;
  let totalChunks = 0;
  let totalPoints = 0;
  let nextLogAt = 2000;
  const startedAt = Date.now();

  while (true) {
    const rows = await dbReadChunksForQdrantBatch({
      workspaceId: args.workspaceId,
      afterChunkId,
      limit: args.batchSize,
    });
    if (rows.length === 0) break;

    const points = buildQdrantPointsFromRows(rows);
    if (points.length > 0) {
      await client.upsertPoints(points);
    }

    const distinctChunkIds = new Set(rows.map((r) => r.chunkId));
    totalChunks += distinctChunkIds.size;
    totalPoints += points.length;
    afterChunkId = rows[rows.length - 1]!.chunkId;

    if (totalPoints >= nextLogAt) {
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const rate = Math.round(totalPoints / Math.max((Date.now() - startedAt) / 1000, 0.1));
      console.log(
        `[qdrant:backfill] Progress: ${totalPoints.toLocaleString()} points synced (${elapsedSec}s, ~${rate}/s)`
      );
      nextLogAt += 2000;
    }

    if (distinctChunkIds.size < args.batchSize || !afterChunkId) {
      break;
    }
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const status = await client.health();
  console.log(
    `[qdrant:backfill] Done in ${elapsedSec}s: scanned ${totalChunks.toLocaleString()} chunks, upserted ${totalPoints.toLocaleString()} points. Qdrant collection pointsCount=${status.pointsCount ?? 'unknown'}.`
  );
}

main()
  .catch((err) => {
    console.error('[qdrant:backfill] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all([dbPool.end().catch(() => undefined), servicePool.end().catch(() => undefined)]);
  });
