#!/usr/bin/env node
// PreToolUse (Write/Edit): sinaliza conteúdo com aparência de segredo.
// Nunca imprime o valor encontrado — apenas o rótulo e o arquivo.
const PATTERNS = [
  [/\bgh[oops]_[A-Za-z0-9]{20,}\b/, 'token GitHub'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/, 'PAT GitHub'],
  [/\bsk-[A-Za-z0-9_-]{20,}\b/, 'chave de API'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'chave AWS'],
  [/\bZX_[A-Za-z0-9]{8,}\b/, 'valor ZX_'],
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/, 'chave privada'],
];

const SENSITIVE_PATH = /(^|[/\\])(\.env(?:\..*)?|server[/\\]config\.yml|server[/\\]data[/\\])/i;

const chunks = [];
for await (const c of process.stdin) chunks.push(c);

try {
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  const ti = input.tool_input || {};
  const file = String(ti.file_path || ti.path || '');
  const content = `${ti.content || ''}\n${ti.new_string || ''}`;
  const labels = PATTERNS.filter(([re]) => re.test(content)).map(([, label]) => label);
  if (SENSITIVE_PATH.test(file)) labels.push('arquivo de config/segredo ignorado');

  if (labels.length) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason:
          `Conteúdo com aparência de segredo (${labels.join(', ')}) em ${file || 'arquivo informado'}. ` +
          `Confirme com o autor e nunca persista credenciais (AGENTS.md, .agents/rules/security.md).`,
      },
    }));
  }
} catch (err) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: `Erro interno do secrets-guard (${err.message}). Confirme manualmente.`,
    },
  }));
}
process.exit(0);
