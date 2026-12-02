# Configuração dos agentes — Noxy

Pasta de governança local do repositório. Todo agent deve ler `../AGENTS.md` antes de qualquer alteração e carregar as regras aplicáveis em `rules/`.

## Estrutura

```
.agents/
├── settings.json        # registro dos hooks (PreToolUse / PostToolUse)
├── manifest.json        # inventário de agentes, regras, skills e hooks
├── rules/               # regras por área
│   ├── core.md
│   ├── git.md
│   ├── security.md
│   ├── server.md
│   └── client.md
├── agents/              # quem faz o quê
│   ├── architect.md
│   ├── backend-engineer.md
│   ├── frontend-engineer.md
│   ├── security-reviewer.md
│   ├── code-reviewer.md
│   └── tester.md
├── skills/              # fluxos reutilizáveis
│   ├── code-review/SKILL.md
│   └── testing-validation/SKILL.md
└── hooks/               # guardas executáveis
    ├── guard-git.mjs
    ├── secrets-guard.mjs
    ├── scope-guard.mjs
    └── selftest.mjs
```

## Hooks

Os hooks recebem JSON no `stdin` e devolvem JSON no `stdout`. São **guardas de confirmação**, não substituem o julgamento do agente:

| Hook | Evento | Função |
| --- | --- | --- |
| `guard-git.mjs` | `PreToolUse` (shell) | pede confirmação/nega comandos git/gh que alteram histórico, remoto ou dados |
| `secrets-guard.mjs` | `PreToolUse` (Write/Edit) | sinaliza conteúdo com aparência de segredo |
| `scope-guard.mjs` | `PreToolUse` (Write/Edit) | bloqueia escrita fora do repo e em caminhos ignorados/sensíveis |
| `selftest.mjs` | manual | valida os três hooks com payloads de teste |

Executar o selftest:

```bash
node .agents/hooks/selftest.mjs
```

`settings.json` segue o formato de hooks do Claude Code, usando `$CLAUDE_PROJECT_DIR` como raiz. Em outros harnesses, aponte os mesmos scripts para os eventos equivalentes — a lógica dos hooks é independente de runtime (Node 18+).

## Regras de ouro

1. Nunca desative um hook para "passar" uma ação; peça confirmação ao autor.
2. Nunca escreva segredo em arquivo de config, log ou evidência.
3. Nunca altere `git config --global`.
4. Sempre rode `bunx tsc --noEmit` e `bun test` em `server/` após mudanças de backend.
