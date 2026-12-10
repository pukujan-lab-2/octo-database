/**
 * Postgres <-> Qdrant drift checker and optional auto-repair CLI.
 *
 * Usage:
 *   npm run qdrant:drift
 *   npm run qdrant:drift -- --repair
 *   npm run qdrant:drift -- --workspace <uuid> --deep --repair
 */

import * as fs from 'node:fs';
import { QdrantClient, loadQdrantConfigFromEnv } from '../src/rag/qdrant-client';
import { dbPool, servicePool } from '../src/server/db';
import { checkAndRepairQdrantDrift } from '../src/server/qdrant-sync';

if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let workspaceId: string | undefined;
  let repair = false;
  let deepCheck = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repair') repair = true;
    else if (arg === '--deep') deepCheck = true;
    else if (arg === '--workspace' && argv[i + 1]) {
      workspaceId = argv[i + 1];
      i += 1;
    }
  }

  const cfg = loadQdrantConfigFromEnv();
  if (!cfg) {
    console.error('[qdrant:drift] OCTO_QDRANT_URL is not set.');
    process.exitCode = 1;
    return;
  }

  const client = new QdrantClient(cfg);
  const report = await checkAndRepairQdrantDrift(client, { workspaceId, repair, deepCheck });
  console.log(JSON.stringify(report, null, 2));

  if (!repair && (report.driftedWorkspaces.length > 0 || report.orphanedDeadWorkspacePoints > 0)) {
    process.exitCode = 2;
  }
}

main()
  .catch((err) => {
    console.error('[qdrant:drift] Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.all([dbPool.end().catch(() => undefined), servicePool.end().catch(() => undefined)]);
  });
