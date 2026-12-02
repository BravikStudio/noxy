# API

Base: `http://localhost:8787/api`. Todas as respostas são JSON. Erros seguem `{ "errors": [{ "code", "detail" }] }` (APIs estilo Painel) ou `{ "error": "..." }` (módulos legados).

## Autenticação

| Forma | Uso |
| --- | --- |
| `Authorization: Bearer <token de sessão>` | Rotas de tenant/usuario/admin |
| `Authorization: Bearer nx_<id>.<secret>` | API keys de usuário (`/api/client`, `/user`) |
| `Authorization: Bearer <applicationKey>` | `/api/application` (`config.api.applicationKey`) |
| Ticket HMAC na query | WebSocket do console (`?token=...`) |

Registro/login: `POST /api/auth/register`, `POST /api/auth/login` (aceita `totpCode` quando 2FA está ativa).

## Grupos

### Tenant (`/api/tenants/:tenantId/...`)

- `GET /servers`, `POST /servers`, `PATCH /servers/:id`, `DELETE /servers/:id`
- `GET|POST /servers/:id/status`, `POST /servers/:id/power`
- `GET /servers/:id/websocket`, `/ws`, `/resources`
- `GET|POST /servers/:id/subusers`, `/databases`, `/backups`, `/schedules`
- `GET /nests` (catálogo com eggs aninhados), `GET /resources`

### Client API (`/api/client/...`)

- `GET /`, `GET /servers`, `GET /servers/:id`
- `GET|POST /servers/:id/websocket`, `/ws`, `/resources`
- `POST /servers/:id/power`
- Arquivos: `list-directory`, `contents`, `create-directory`, `delete`, `rename`, `copy`, `chmod`, `compress`, `decompress`, `write`
- Backups: list/create/restore/delete

### Application API (`/api/application/...`)

- `GET /`, `GET /users`, `GET|POST /nodes`, `GET /servers`

### Admin (`/api/admin/...`)

CRUD de `locations`, `nodes`, `allocations`, `nests`, `eggs`, `egg_variables`, `database-hosts`, `mounts`, além de packages e diagnósticos.

## Exemplo

```bash
curl -s http://localhost:8787/api/tenants \
  -H "Authorization: Bearer <token>"
# { "items": [ { "id": "...", "name": "Default", ... } ] }
```

> Nunca cole tokens reais em documentação, logs ou commits. Use valores fictícios.
