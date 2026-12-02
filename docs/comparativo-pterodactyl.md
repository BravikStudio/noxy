# Comparativo: Pterodactyl 1.15.3 × Noxy

Fonte: `C:\Users\z3n\Downloads\panel-1.15.3` (somente leitura). Contagens de `routes/*.php`: admin 97, client 62, application 42, remote 12, auth 8, base 4 (225 no total). Noxy: ~122 registros em `server/modules/*/index.ts`.

## Cobertura

| Área | Pterodactyl 1.15.3 | Noxy | Situação |
|---|---|---|---|
| Stack | Laravel/PHP, MySQL, Redis, Wings | Bun/Hono, SQLite/PG/MySQL, MQTT, agent HTTP/WS | Substituída |
| Client API | 62 rotas (conta, 2FA, chaves, SSH, atividade, arquivos, schedules, allocs, subusers, backups, startup) | 24 rotas | Núcleo presente; cauda longa no backlog |
| Application API | 42 rotas | 6 rotas | Inicial |
| Remote/daemon | `/api/remote/*` (12) | `/v1/instances/*` + console WS | Equivalente funcional, contrato próprio |
| Admin | 97 rotas de UI | API admin com 45 registros; UI Admin/Wallet ainda stub | Parcial |
| Nodes/allocations | CRUD completo + auto-deploy | CRUD + enrollment token | Parcial |
| Eggs | IDs numéricos, import/export, scripts, variáveis | UUID + variáveis | Parcial |
| Console | ticket Wings + proxy | ticket HMAC + relay local | Funcionando |
| Backups | S3/local, download, lock | metadados + create/restore/delete no agent | Parcial |
| Schedules | engine nativa no daemon | worker com cron no servidor | Equivalente funcional |
| Databases | criação real em hosts MySQL | metadados + senha AES-256-GCM | Gap de provisionamento |
| Auth | sessão, 2FA, recovery, API keys, reCAPTCHA | sessão, TOTP, API keys `nx_` | Parcial |

## Decisão arquitetural

Portar **comportamento**, não acoplamento: o Noxy não chama a API do Panel nem executa Wings. Onde o Panel usava `/api/remote/*`, o Noxy usa o contrato descrito em [agent-contract.md](./agent-contract.md).

## Backlog

A lista detalhada com IDs, prioridades, dependências e critérios de aceite está em `tasks/pterodactyl-parity.md` (pasta local ignorada pelo Git). Resumo das prioridades:

1. Application API completo (users, nodes, allocations, locations, servers).
2. Client API essencial (account/activity/command/databases).
3. Remote/SFTP e provisionamento real de databases.
4. Schedules, allocations, subusers, startup, upload/download, backups avançados.
5. UI Admin completa, egg import/export, 2FA recovery/WebAuthn, rate limit.
