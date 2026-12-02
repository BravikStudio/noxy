# Noxy

Painel de hosting auto-hospedado em TypeScript, evoluído do **Heliactyl Next 15**. O backend deixou de depender do Pterodactyl e passou a usar **nodes próprios + um agent HTTP/WS** para provisionar e operar instâncias.

> **Origem**: este código deriva do Heliactyl Next 15 (licença FOSL original, com cláusula de atribuição visível). A licença adotada neste repositório é a [AGPL-3.0](./LICENSE); confirme com o autor a compatibilidade da atribuição antes de redistribuir.

## Stack

| Camada | Tecnologia |
|---|---|
| Runtime | Bun 1.3+ |
| API | Hono 4 (REST + WebSocket) |
| Persistência | NoxyDB (SQLite / PostgreSQL / MySQL), Redis com fallback em memória |
| Realtime | Broker MQTT Aedes embarcado |
| Auth | Sessões, API keys (`nx_...`), TOTP (otpauth), OAuth2 Discord opcional |
| Frontend | React 18 + Vite |

## Estrutura

```
noxy/
├── server/            # API Hono, módulos, agent client, testes
│   ├── modules/       # auth, user, tenants, servers, admin, api-client, api-application
│   ├── lib/           # node-system, console-ws, mqtt, sessões, auditoria, schedules
│   ├── schema.yml     # schema declarativo e migrações automáticas
│   └── tests/         # suíte Bun
├── client/            # SPA React/Vite
├── types/             # tipos compartilhados
└── LICENSE / SECURITY.md
```

## Requisitos

- [Bun](https://bun.sh) 1.3+
- Redis (opcional em dev: `allowInMemoryFallback: true`)

## Início rápido

```bash
bun install
cp server/config.yml.example server/config.yml   # ajuste a chave de criptografia
bun run dev:server                               # API em http://localhost:8787
bun run dev:client                               # SPA em http://localhost:5173
```

`server/config.yml`, `server/data/` e `.env*` são ignorados pelo Git — **nunca comite credenciais**.

## Testes

```bash
cd server
bunx tsc --noEmit
bun test
```

> Alguns testes legados (`integration_server_create`, `mqtt-broker`, `mqtt-e2e`, `mqtt-auto-config`) dependem de Pterodactyl/Redis externo e não fazem parte da suíte enxuta.

## API (resumo)

- `GET /api/tenants/:tenantId/servers` — servidores do tenant
- `POST /api/tenants/:tenantId/servers` — cria instância no node
- `GET /api/tenants/:tenantId/servers/:id/websocket` — ticket `{ token, socket }` do console
- `GET /api/tenants/:tenantId/servers/:id/resources` — CPU/memória/disco/rede normalizados
- `POST /api/tenants/:tenantId/servers/:id/power` — `start` / `stop` / `restart`
- Arquivos: `list-directory`, `create-directory`, `delete`, `rename`, `copy`, `chmod`, `compress`, `decompress`, `write`
- Backups: criar, restaurar, excluir · Schedules, subusers, databases e mounts
- `/api/client/*` (usuário) e `/api/application/*` (admin, por `api.applicationKey`)

## Contrato do agent

O servidor chama o agent no `baseUrl` do node com `Authorization: Bearer <token do node>`:

- `GET /health`
- `POST|DELETE /v1/instances`, `GET /v1/instances/:id/status`, `GET /v1/instances/:id/resources`
- `POST /v1/instances/:id/{start,stop,restart,commands}`
- `GET|PUT /v1/instances/:id/files...`
- `POST /v1/instances/:id/backups[/restore]`, `DELETE /v1/instances/:id/backups/:ref`
- WebSocket: `ws://<node>/v1/instances/:runtimeId/console?token=<agentToken>`

O token do node **nunca** é exposto ao navegador: o console usa um ticket HMAC de curta duração e o backend faz o relay.

## Branches

| Branch | Uso |
|---|---|
| `main` | produção / estável |
| `development` | integração |
| `feature/*` | funcionalidades (ex.: `feature/console-ws-resources`) |
| `hotfix/*` | correções urgentes a partir de `main` |

## Governança dos agentes

Agentes devem ler [`AGENTS.md`](./AGENTS.md) antes de alterar o repositório. Regras por área, definições de agentes, skills e hooks ficam em [`.agents/`](./.agents/README.md). Para validar os hooks localmente:

```bash
node .agents/hooks/selftest.mjs
```

## Segurança

Reporte vulnerabilidades conforme [`SECURITY.md`](./SECURITY.md). Não publique tokens, senhas ou arquivos `.env`.

## Licença

[GNU Affero General Public License v3.0](./LICENSE).
