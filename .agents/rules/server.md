# Regra: servidor (`server/`, `types/`)

- Rotas vivem em `server/modules/*/index.ts`; registrar novos módulos via manifesto/carregador existente.
- Contrato do agent fica em `server/lib/node-system.ts` (`AgentClient`). Novos endpoints do agent devem ser opcionais quando possível, com fallback HTTP.
- Console WS em `server/lib/console-ws.ts`: ticket assinado, relay para `ws://<node>/v1/instances/:runtimeId/console`, stats normalizados para o formato esperado por `Console.tsx`.
- Mudanças de schema em `server/schema.yml` devem ser compatíveis com o DB existente; nunca apagar tabela sem confirmação.
- Tipos compartilhados em `types/index.ts`; evitar `any` novo quando houver tipo existente.
- Sempre validar: `cd server && bunx tsc --noEmit && bun test`.
- Testes legados com dependência externa (Pterodactyl/Redis) podem falhar por ambiente — declarar explicitamente.
