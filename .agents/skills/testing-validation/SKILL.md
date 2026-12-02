---
name: testing-validation
description: Como validar mudanças no Noxy e separar falhas novas de pré-existentes.
---

# Testing & Validation

## Backend

```bash
cd server
bunx tsc --noEmit
bun test
```

Suíte enxuta (sem dependências externas):

```bash
bun test tests/account.test.ts tests/admin.test.ts tests/admin_more.test.ts \
  tests/auth.test.ts tests/console.test.ts tests/core.test.ts \
  tests/mqtt-service.test.ts tests/servers.test.ts \
  tests/sessions_audit.test.ts tests/tenants.test.ts
```

Testes com dependência externa: `integration_server_create`, `mqtt-broker`, `mqtt-e2e`, `mqtt-auto-config`.

## Frontend

```bash
cd client
bun run build
```

## Critérios

- Nenhum erro novo de TypeScript.
- Nenhuma regressão na suíte enxuta.
- Falha pré-existente deve ser citada com o motivo, não omitida.
- Teste novo deve falhar sem a correção e passar com ela.
