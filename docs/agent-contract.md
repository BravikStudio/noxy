# Contrato do agent

Implementado em `server/lib/node-system.ts` (`createAgentClient`). O servidor chama `baseUrl` do node com `Authorization: Bearer <token do node>`; o token em claro fica no registro em memória (`setRuntimeNodeToken`) ou em `NOXY_NODE_TOKEN_<NODE_ID>`.

## HTTP

| Método | Caminho | Uso |
| --- | --- | --- |
| `GET` | `/health` | `{ ok, version? }` |
| `POST` | `/v1/instances` | cria instância; responde `{ runtimeId, status }` |
| `DELETE` | `/v1/instances/:id` | remove (404 é aceito) |
| `GET` | `/v1/instances/:id/status` | `{ status }` |
| `GET` | `/v1/instances/:id/resources` | consumo/limites; normalizado para stats do console |
| `POST` | `/v1/instances/:id/{start,stop,restart}` | power (`kill` do Client API vira `stop`) |
| `POST` | `/v1/instances/:id/commands` | `{ command }` (fallback do console) |
| `GET` | `/v1/instances/:id/files?path=` | listagem |
| `GET` | `/v1/instances/:id/files/content?path=` | leitura |
| `PUT` | `/v1/instances/:id/files/content` | `{ path, contentBase64 }` |
| `POST` | `/v1/instances/:id/files/create-directory` | `{ name, path? }` |
| `POST` | `/v1/instances/:id/files/delete` | `{ root?, files[] }` |
| `PUT` | `/v1/instances/:id/files/rename` | `{ root?, files: [{from,to}] }` |
| `POST` | `/v1/instances/:id/files/copy` | `{ location }` |
| `POST` | `/v1/instances/:id/files/chmod` | `{ root?, files: [{file,mode}] }` |
| `POST` | `/v1/instances/:id/files/compress` | `{ root?, files[] }` |
| `POST` | `/v1/instances/:id/files/decompress` | `{ root?, file }` |
| `POST` | `/v1/instances/:id/backups` | cria; aceita `{ uuid, name, ignored }` |
| `DELETE` | `/v1/instances/:id/backups/:ref` | remove |
| `POST` | `/v1/instances/:id/backups/restore` | `{ backupUuid, truncateDirectory?, downloadUrl?, adapter? }` |

## WebSocket

`ws://<node>/v1/instances/:runtimeId/console?token=<agentToken>`

O agente deve aceitar eventos no formato `{ event, args }`. O servidor repassa eventos do navegador e devolve os mensagens do agente. Se o WS do agente não existir, o servidor usa os endpoints HTTP (`resources`, `commands`, `start/stop/restart`) como fallback.

## Status

Valores aceitos: `pending | running | stopped | failed | deleted`.
