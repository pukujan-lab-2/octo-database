#!/usr/bin/env tsx
/**
 * Octo CLI entrypoint (`npm run octo -- ...` or `octo ...` via bin/octo.mjs).
 */

import { runOctoCli } from '../src/cli/index';

const code = await runOctoCli(process.argv.slice(2));
process.exit(code);
