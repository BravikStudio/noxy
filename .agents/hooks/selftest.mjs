#!/usr/bin/env node
// Valida os hooks com payloads sintéticos. Uso: node .agents/hooks/selftest.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

function run(hook, input) {
  const res = spawnSync(process.execPath, [path.join(here, hook)], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
  });
  if (res.status !== 0) throw new Error(`${hook} saiu com ${res.status}: ${res.stderr}`);
  return res.stdout.trim() ? JSON.parse(res.stdout) : {};
}

function decision(out) {
  return out?.hookSpecificOutput?.permissionDecision ?? null;
}

const cases = [
  ['guard-git bloqueia push', 'guard-git.mjs', { tool_input: { command: 'git push origin main' } }, 'deny'],
  ['guard-git pede confirmação em restore', 'guard-git.mjs', { tool_input: { command: 'git checkout -- server/index.ts' } }, 'ask'],
  ['guard-git ignora leitura', 'guard-git.mjs', { tool_input: { command: 'git status --short' } }, null],
  ['secrets-guard detecta token', 'secrets-guard.mjs', { tool_input: { file_path: 'server/tests/x.test.ts', content: 'const t = "gho_abcdefghijklmnopqrstuvwxyz12";' } }, 'ask'],
  ['secrets-guard ignora texto normal', 'secrets-guard.mjs', { tool_input: { file_path: 'README.md', content: '# Noxy' } }, null],
  ['scope-guard bloqueia fora do repo', 'scope-guard.mjs', { tool_input: { file_path: 'C:/Users/public/fora.txt' } }, 'deny'],
  ['scope-guard bloqueia config', 'scope-guard.mjs', { tool_input: { file_path: path.join(root, 'server', 'config.yml') } }, 'deny'],
  ['scope-guard permite arquivo do repo', 'scope-guard.mjs', { tool_input: { file_path: path.join(root, 'server', 'index.ts') } }, null],
];

let failed = 0;
for (const [name, hook, input, expected] of cases) {
  const actual = decision(run(hook, input));
  const ok = actual === expected;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (esperado=${expected}, obtido=${actual})`);
  if (!ok) failed++;
}

console.log(`\n${cases.length - failed}/${cases.length} casos passaram.`);
process.exit(failed ? 1 : 0);
