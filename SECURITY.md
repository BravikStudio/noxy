# Política de Segurança

## Versões suportadas

| Versão | Suporte |
| --- | --- |
| `15.0.x` (desenvolvimento) | ✅ |
| `< 15.0` | ❌ |

## Como reportar

Use o canal **Report a vulnerability** em *Security → Advisories* deste repositório. Se o canal não estiver disponível, abra uma issue pública **sem** incluir detalhes exploráveis e sinalize que prefere contato privado.

Não anexe credenciais, tokens, arquivos `.env`, dumps de banco ou dados de produção. Inclua apenas:

- versão/commit afetado;
- componente (API, console WS, agent, auth, arquivos);
- passos mínimos para reproduzir e impacto esperado.

## Prazo de resposta

O mantenedor avalia os relatos em até 7 dias e informa se o caso foi aceito ou recusado. Correções são publicadas na branch `main` e, quando urgentes, via `hotfix/*`.

## Configuração segura

- Gere `server/config.yml` a partir de `config.yml.example` e troque `security.encryptionKey`.
- Nunca comite `server/config.yml`, `server/data/` ou arquivos `.env*`.
- Tokens de node ficam apenas no servidor; o navegador recebe somente um ticket de console de curta duração.
