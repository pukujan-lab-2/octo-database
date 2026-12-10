/**
 * Code orphan checker for Octo's `src/` modules.
 *
 * Uses dependency-cruiser across `src/`, `scripts/`, and `tests/` to verify
 * that no non-entrypoint implementation file in `src/` is completely unreferenced
 * (zero incoming imports). Prevents coding agents from leaving dead files behind.
 */

import { execSync } from 'node:child_process';

const ALLOWED_ENTRYPOINTS = new Set([
  'src/server/index.ts',
]);

const ALLOWED_PREFIXES = [
  'src/types/',
];

const raw = execSync(
  'npx depcruise src scripts tests --no-config --ts-config tsconfig.json --do-not-follow node_modules --output-type json',
  { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 }
);

const report = JSON.parse(raw);
const orphans = report.modules
  .filter((m) => m.orphan && m.source.startsWith('src/'))
  .map((m) => m.source)
  .filter(
    (src) =>
      !ALLOWED_ENTRYPOINTS.has(src) &&
      !ALLOWED_PREFIXES.some((prefix) => src.startsWith(prefix))
  );

if (orphans.length > 0) {
  console.error('FAIL  check:orphans found unreferenced module(s) in src/:');
  for (const o of orphans) console.error(`  - ${o}`);
  process.exit(1);
}

console.log('ok    check:orphans verified 0 unreferenced implementation modules in src/');
