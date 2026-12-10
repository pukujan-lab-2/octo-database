/**
 * Lightweight secret-leak guard for tracked repository files.
 *
 * Scans tracked non-test source/config/doc files for high-confidence live
 * secret patterns (Google OAuth client secrets, GitHub PATs, OpenAI/Anthropic
 * keys, private key blocks, live Octo Vault grants) while allowing obvious
 * placeholder examples in `.env.example` and docs.
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';

const PATTERNS = [
  { name: 'Private key header', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'Google OAuth client secret', re: /GOCSPX-[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub PAT', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
  { name: 'GitHub fine-grained PAT', re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { name: 'OpenAI / OpenRouter live key', re: /\bsk-(?:proj-|or-v1-)[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Anthropic live key', re: /\bsk-ant-api03-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Live Octo Vault pass', re: /\bocto_vault_[A-Za-z0-9_-]{16,}\b/ },
];

const PLACEHOLDER_RE = /(?:your-|example|placeholder|dummy|fake|test-secret|generate_a_)/i;
const SKIP_PATH_RE = /^(?:tests\/|docs\/github-archive\/|package-lock\.json|frontend\/package-lock\.json)/;

const files = execSync('git ls-files', { encoding: 'utf8' })
  .split('\n')
  .map((f) => f.trim())
  .filter((f) => f && !SKIP_PATH_RE.test(f));

const findings = [];

for (const file of files) {
  let content;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1_000_000) continue;
    content = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (PLACEHOLDER_RE.test(line)) continue;
    for (const { name, re } of PATTERNS) {
      if (re.test(line)) {
        findings.push(`${file}:${i + 1}: potential ${name}`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error('FAIL  check:secrets found potential live credential(s):');
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`ok    check:secrets scanned ${files.length} tracked files (0 leaks)`);
