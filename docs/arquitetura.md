# Arquitetura

## Visão geral

```
Browser (React/Vite)
   │ REST + WS (ticket HMAC)
   ▼
Noxy Server (Bun + Hono)
   ├── Módulos Hono (auth, user, tenants, servers, admin, api-client, api-application, core)
   ├── NoxyDB (SQLite / PostgreSQL / MySQL) + Redis (fallback em memória)
   ├── Broker MQTT Aedes embarcado (+ portas MQTT/WS)
   ├── Schedule worker (cron)
   └── AgentClient ──HTTP/WS──▶ Agent do node
```

O servidor **não depende de serviços externos** para provisionamento. Nodes e instâncias são gerenciados pelo próprio agent.

## Bootstrap

`server/index.ts` → `createApp()`:

1. `loadConfig()` lê `server/config.yml`.
2. `createNoxyDB()` abre o banco e roda `migrate()` a partir de `server/schema.yml`.
3. `createRedis()` (in-memory fallback em dev).
4. `createSessionService()`, `createAuditService()`.
5. Broker MQTT embarcado + `createMQTTService()`.
6. `loadModules()` / `registerModules()` com ordem topológica por `dependencies` do manifesto.
7. API montada em `/api`; aliases `/auth/*`, `/tenants/*`, `/admin/*`, `/user/*`, `/core/*` no root.
8. `Bun.serve({ fetch: app.fetch, websocket: bunWebSocket })`.
9. Schedule worker se `jobs.enabled === true`.

## Módulos

| Módulo | Responsabilidade |
| --- | --- |
| `auth` | registro, login, sessões, TOTP (otpauth) |
| `user` | perfil, API keys (`nx_...`) |
| `tenants` | tenants, membros, cotas e recursos |
| `servers` | CRUD de instâncias, power, subusers, databases, backups, schedules, arquivos |
| `admin` | locations, nodes, allocations, nests, eggs, mounts, database hosts |
| `api-client` | superfície estilo Painel para usuários |
| `api-application` | superfície administrativa por chave de aplicação |
| `core` | metadados/eggs e config MQTT para o client |

## Persistência

- Schema declarativo em `server/schema.yml`; migrações adicionam colunas faltantes.
- SQLite em `server/data/` (ignorado pelo Git); PostgreSQL/MySQL suportados pela URL.
- Senhas de usuário com bcrypt; senhas de database com AES-256-GCM (`lib/crypto.ts`).
- Tokens de node são hash SHA-256 no banco; o valor em claro vive só no registro em memória/env.

## Realtime

- Aedes embarcado publica `noxy/tenant/<id>/<servers|members|resources>/updates` e `noxy/global/tenants/updates`.
- Mensagens são assinadas e criptografadas; chaves vêm do broker auto-configurado.
- Console usa WebSocket próprio (ver [console-ws.md](./console-ws.md)).
