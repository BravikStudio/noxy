# AGENTS.md — Noxy

Fonte de verdade para agentes que trabalham neste repositório. **Este projeto não usa `CLAUDE.md`**; regras antigas devem ser migradas para cá ou para `.agents/rules/`.

Precedência: `AGENTS.md` > `.agents/rules/*` > `README.md` > `docs/`. Em caso de conflito, **pare e pergunte** — nunca corrija silenciosamente.

## Idioma

- Respostas, docs e comentários: **pt-BR**.
- Código, rotas, nomes técnicos e mensagens de API: **inglês**.

## Regras críticas

1. **Causa raiz antes de mudar código**: investigue, implemente, valide.
2. **Menor mudança correta**: sem refatoração, abstração ou feature fora do pedido.
3. **Git/GitHub**: nunca `git commit`, `git push`, `git reset --hard`, `git clean`, rebase/filter-repo, troca de remoto, criação/exclusão de repo ou `git config --global` sem confirmação explícita do autor. Use `gh` para operações de repositório.
4. **Segredos**: nunca persista token, senha, chave, `.env`, `ZX_*` ou `gho_*` em arquivo, log, evidência ou commit. `server/config.yml`, `server/data/` e `.env*` são ignorados pelo Git.
5. **Ambiguidade, destruição ou irreversibilidade**: pergunte antes de agir.
6. **Validação obrigatória** antes de considerar concluído (ver abaixo).

## Pontos de entrada

| Área | Arquivo |
| --- | --- |
| Bootstrap da API | `server/index.ts` |
| Módulos Hono | `server/modules/*/index.ts` |
| Tipos compartilhados | `types/index.ts` |
| Agent HTTP/WS | `server/lib/node-system.ts` |
| Console WebSocket | `server/lib/console-ws.ts` |
| Schema/migrações | `server/schema.yml` |
| Cliente | `client/src/`, `client/src/api/client.ts` |

## Validação

```bash
cd server
bunx tsc --noEmit
bun test
cd ../client
bun run build
```

A suíte completa inclui testes legados que dependem de serviços externos (broker/auth); a suíte enxuta e as exceções estão no `README.md`.

## Governança local

- `.agents/rules/` — regras por área (`core`, `git`, `security`, `server`, `client`)
- `.agents/agents/` — definições dos agentes e quando acioná-los
- `.agents/skills/` — fluxos reutilizáveis (review, testes)
- `.agents/hooks/` — guardas locais (`guard-git`, `secrets-guard`, `scope-guard`) e `selftest.mjs`
- `.agents/settings.json` — configuração dos hooks
- `.agents/manifest.json` — inventário da configuração
- `.agents/README.md` — instruções de uso

## Agentes

| Agente | Uso |
| --- | --- |
| `architect` | impactos, contratos e acoplamento antes de mudanças grandes (somente leitura) |
| `backend-engineer` | implementação em `server/` e `types/` |
| `frontend-engineer` | implementação em `client/` |
| `security-reviewer` | auditoria de auth, tokens, segredos e WS (somente leitura) |
| `code-reviewer` | revisão independente do diff (somente leitura) |
| `tester` | testes de regressão e validação |

## Branches

`main` (estável) · `development` (integração) · `feature/*` · `hotfix/*`. Commits em `feature/*` e `hotfix/*` devem ser pequenos e revertíveis.
