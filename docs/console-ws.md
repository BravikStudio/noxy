# Console WebSocket

## Fluxo

1. O cliente chama `GET /api/tenants/:tenantId/servers/:id/websocket` (ou `/api/client/servers/:id/websocket`) com seu token de sessão/API key.
2. O servidor verifica posse/subusuário e emite um **ticket HMAC** de 5 minutos contendo `serverId`, `userId` e `exp`, assinado com `security.encryptionKey`.
3. A resposta traz `{ token, socket }`; `socket` aponta para `/api/tenants/.../ws?token=<ticket>` no mesmo servidor.
4. O navegador abre o WebSocket. O backend valida o ticket, resolve o node/runtime e abre um WS até o agent.
5. O token do node **nunca** chega ao navegador.

Implementação: `server/lib/console-ws.ts`.

## Eventos enviados pelo cliente

| Evento | Args | Ação |
| --- | --- | --- |
| `auth` | `[ticket]` | confirmado localmente com `auth success` |
| `send stats` | `[null]` | consulta `GET .../resources` e responde `stats` |
| `send logs` | `[null]` | repassado ao agent |
| `send command` | `["<linha>"]` | repassado ao agent; fallback `POST .../commands` |
| `set state` | `["start\|stop\|restart\|kill"]` | repassado; fallback power HTTP |

## Eventos recebidos pelo cliente

`auth success`, `status`, `console output`, `stats`.

`stats` é normalizado para o formato usado pela UI:

```json
{
  "state": "running",
  "memory_bytes": 0,
  "memory_limit_bytes": 536870912,
  "cpu_absolute": 0,
  "network": { "rx_bytes": 0, "tx_bytes": 0 },
  "disk_bytes": 0
}
```

## Falhas

- Ticket inválido/expirado → HTTP 401 antes do upgrade.
- Node sem runtime/token → HTTP 400.
- Agent indisponível → console abre (`auth success`), mas stats ficam `N/A` e comandos caem no fallback HTTP.
- Reconexão: a UI solicita novo ticket nos eventos `token expiring`/`token expired`.
