# Regra: segurança

- Nunca persistir segredo em arquivo, log, evidência, mensagem ou commit. Isso inclui `gho_*`, `ghp_*`, `github_pat_*`, `sk-*`, `AKIA*`, `ZX_*`, chaves privadas e senhas reais.
- `server/config.yml`, `server/data/` e `.env*` são ignorados — nunca forçar `git add -f` neles.
- `security.encryptionKey` vem de `config.yml`; em dev, usar valor claramente marcado como dev.
- Tokens de node (`hln_*`) ficam **somente no backend**, resolvidos por registro/env (`getRuntimeNodeToken`).
- O navegador recebe apenas ticket HMAC de console de curta duração; nunca a URL/token do agent.
- API keys de usuário usam prefixo `nx_` e devem ser criadas via `POST /user/api-keys`.
- Não logar corpo de requisição com credenciais, header `Authorization` ou conteúdo de banco.
- Ao revisar auth/WS/arquivos, acionar `security-reviewer`.
