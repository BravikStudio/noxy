#!/usr/bin/env node
// PreToolUse (shell): ações git/gh que alteram histórico, remoto ou dados
// exigem confirmação do autor. O hook apenas sinaliza; nunca executa nada.
const GRAVE = new Set([
  'commit', 'push', 'reset --hard', 'clean', 'histórico', 'branch -D',
  'remoto', 'config global/system', 'gh repo', 'gh api escrita',
  'gh secrets/token/ssh', 'remoção recursiva',
]);

const RULES = [
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+commit\b/, 'commit'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+push\b/, 'push'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+reset\b[^|;&\n]*--hard\b/, 'reset --hard'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+clean\b/, 'clean'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+(rebase|filter-branch|filter-repo|update-ref)\b/, 'histórico'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+branch\b[^|;&\n]*\s-D\b/, 'branch -D'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+(checkout|restore)\b[^|;&\n]*(\s--\s|\s\.(\s|$))/, 'descarte de alterações'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+stash\s+(drop|clear)\b/, 'stash drop/clear'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+remote\s+(add|set-url|remove|rm|rename)\b/, 'remoto'],
  [/\bgit\b(?:\s+-[cC]\s+\S+)*\s+config\b[^|;&\n]*--(global|system)\b/, 'config global/system'],
  [/\bgh\s+repo\s+(create|delete|archive|unarchive|rename|edit|transfer)\b/, 'gh repo'],
  [/\bgh\s+api\b[^|;&\n]*(-X|--method)\s*(DELETE|PATCH|PUT|POST)\b/i, 'gh api escrita'],
  [/\bgh\s+(secret|auth\s+token|ssh-key|release\s+delete)\b/, 'gh secrets/token/ssh'],
  [/\b(rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)|Remove-Item\b[^|;&\n]*-Recurse)\b[^|;&\n]*(\.git\b|\.agents\b|AGENTS\.md)/i, 'remoção recursiva'],
];

const chunks = [];
for await (const c of process.stdin) chunks.push(c);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const cmd = String(input.tool_input?.command || '');
  const hits = RULES.filter(([re]) => re.test(cmd)).map(([, label]) => label);
  if (hits.length) {
    const decision = hits.some((h) => GRAVE.has(h)) ? 'deny' : 'ask';
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason:
          `${decision === 'deny' ? 'Bloqueado por padrão' : 'Requer confirmação explícita do autor'} (AGENTS.md, .agents/rules/git.md): ${hits.join(', ')}.`,
      },
    }));
  }
} catch (err) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `Erro interno do guard-git (${err.message}). Confirme manualmente.`,
    },
  }));
}
process.exit(0);
