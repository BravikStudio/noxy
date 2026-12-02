# Operação

## Requisitos

- Bun 1.3+
- Redis (opcional em dev: `allowInMemoryFallback: true`)
- Node/agent rodando em cada máquina de node

## Instalação e execução

```bash
bun install
cp server/config.yml.example server/config.yml
# ajuste security.encryptionKey (32+ bytes), database.url e o restante
bun run dev:server     # API :8787
bun run dev:client     # Vite :5173
```

Portas padrão: API `8787`, Vite `5173`, broker MQTT TCP `porta+1000`, WS `porta+1001`.

> `server/config.yml`, `server/data/` e `.env*` são ignorados. Nunca versionar credenciais.

## Banco

- `server/schema.yml` é a fonte do schema; `createNoxyDB().migrate()` cria tabelas/colunas/índices faltantes.
- Para SQLite, colunas `UNIQUE NOT NULL` são adicionadas como nullable e o índice único é criado depois (bancos legados sem `uuid` funcionam).
- Em dev foi usado `sqlite://./data/noxy-run.db` para não alterar o banco copiado do legado.

## Testes e validação

```bash
cd server
bunx tsc --noEmit
bun test tests/account.test.ts tests/admin.test.ts tests/admin_more.test.ts \
  tests/auth.test.ts tests/console.test.ts tests/core.test.ts \
  tests/mqtt-service.test.ts tests/servers.test.ts \
  tests/sessions_audit.test.ts tests/tenants.test.ts

cd ../client
bun run build
```

A suíte completa inclui testes legados que dependem de serviços externos (broker/auth); veja `tasks/known-issues.md`.

## Hooks e governança

- `AGENTS.md` na raiz e `.agents/` (rules, agents, skills, hooks).
- `node .agents/hooks/selftest.mjs` valida os hooks.
- `.github/workflows/ci.yml` roda typecheck/testes do servidor e build do cliente.
- Backlog local em `tasks/` (ignorado pelo Git).

## Branches

`main` (estável), `development` (integração), `feature/*`, `hotfix/*`. Commits/push exigem confirmação do autor conforme `AGENTS.md`.
