# Regra: git e GitHub

- Confirmação explícita do autor é obrigatória para: `git commit`, `git push`, `git reset --hard`, `git clean`, rebase/filter-repo, `git branch -D`, troca/remoção de remoto, `gh repo create|delete|rename|edit|transfer` e qualquer `gh api` com método de escrita.
- Nunca alterar `git config --global` ou `git config --system`. Configuração local ao repo é permitida.
- Usar `gh` para inspecionar/criar branches e PRs; usar `git` para o histórico local.
- Branches: `main` (estável), `development` (integração), `feature/*`, `hotfix/*`.
- Não criar commit com segredo, `.env`, `server/config.yml` ou `server/data/*`.
- Não reescrever histórico publicado sem autorização.
- Antes do push, conferir `git status` e garantir que apenas arquivos intencionais foram incluídos.
