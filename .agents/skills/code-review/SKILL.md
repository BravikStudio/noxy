---
name: code-review
description: Fluxo de revisão independente antes de merge em development/main.
---

# Code Review

1. Carregar `AGENTS.md`, regras aplicáveis e o diff completo.
2. Confirmar que o pedido original foi atendido e nada extra foi introduzido.
3. Checar causa raiz, contratos e compatibilidade (rotas, `AgentClient`, schema, WS).
4. Checar segurança com o `security-reviewer` quando houver auth/token/arquivo.
5. Rodar validações: `bunx tsc --noEmit`, `bun test`, `bun run build` (quando aplicável).
6. Emitir veredito: **aprovar**, **aprovar com observações** ou **solicitar mudança** — sempre com arquivo:linha.
