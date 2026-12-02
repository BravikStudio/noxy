#!/usr/bin/env node
// PreToolUse (Write/Edit): bloqueia escrita fora do repo e em caminhos sensíveis.
import path from 'node:path';

const root = path.resolve(
  process.env.CLAUDE_PROJECT_DIR || process.env.NOXY_ROOT || process.cwd()
);

const BLOCKED = [
  /(^|[/\\])\.git[/\\]/,
  /(^|[/\\])\.env(?:\..*)?$/i,
  /(^|[/\\])server[/\\]config\.yml$/i,
  /(^|[/\\])server[/\\]data[/\\]/i,
];

const chunks = [];
for await (const c of process.stdin) chunks.push(c);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const raw = String(input.tool_input?.file_path || input.tool_input?.path || '');
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
  const inside = target === root || target.startsWith(root + path.sep);
  const blocked = BLOCKED.some((re) => re.test(target.replace(root, '')));

  if (!inside || blocked) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          !inside
            ? `Fora da raiz do projeto (${root}). Este agent atua somente no noxy.`
            : `Caminho sensível/ignorado bloqueado: ${path.relative(root, target)} (AGENTS.md, .agents/rules/security.md).`,
      },
    }));
  }
} catch (err) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `Erro interno do scope-guard (${err.message}). Confirme manualmente.`,
    },
  }));
}
process.exit(0);
