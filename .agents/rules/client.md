# Regra: cliente (`client/`)

- Stack: React 18 + Vite + TypeScript. Rotas de API em `client/src/api/client.ts`.
- Nunca embutir token, segredo ou URL privada de node no bundle do cliente.
- Console usa `api.servers.websocket()` e recebe `{ token, socket }`; o socket é aberto com ticket, não com token do agent.
- Proxy Vite `/api/tenants` precisa de `ws: true` para upgrade do WebSocket.
- Preferir componentes existentes em `client/src/components/ui/` antes de criar novos.
- Validar com `cd client && bun run build`. Erros pré-existentes de TypeScript devem ser informados, não escondidos com `@ts-ignore`.
