# ADRs — Architecture Decision Records

Decisões de arquitetura do Cinzel, com o **porquê** (contexto + consequências),
não o como (isso fica no código e na `AGENTS.md`).

| # | Decisão | Estado |
|---|---|---|
| [0001](0001-local-first-read-and-command-write-path.md) | Read local-first, write by command path (era Electric/Postgres) | Substituída por 0002 |
| [0002](0002-cloudflare-d1-command-path.md) | Cloudflare Workers + D1 command path: SQLite como sistema de registro, escritas por command path | Aceita no SQLite e no command path; o alvo Cloudflare Workers + D1 saiu do repositório em 2026-10-15 (libSQL no node e no EdgeR) |
| [0003](0003-solid-ui-pivot-and-i18n.md) | UI lane SolidJS 2 + i18n completa | Substituída na UI por 0005 (a parte de i18n permanece) |
| [0004](0004-mcp-server-api-keys.md) | Servidor MCP em `/mcp` com chaves de API por usuário | Aceita |
| [0005](0005-react-shadcn-ui-pivot.md) | UI lane React 19 + shadcn (Base UI) no TanStack Start | Aceita |
| 0006 | Edição colaborativa (Yjs) só para descrições de issue, projeto e iniciativa e para documentos, com o Markdown canônico | Registrada sem arquivo: a decisão de 2026-10-25 consta em `AGENTS.md`; não há documento dedicado |

> Convenção preservada: numeração sequencial `NNNN-slug`. Decisões novas são
> documentos novos; uma decisão nova que revoga outra referencia a anterior e
> marca a antiga como "Superseded by NNNN" (equivalente em pt: "Substituída por
> NNNN"). Os ADRs 0001, 0002 e 0004 foram escritos sob a marca anterior (Planner)
> e trazem, no cabeçalho, a ressalva de que os nomes e variáveis descrevem o
> estado daquele corte; a identidade Cinzel substituiu a Planner em 2026-09-27.
> Os ADRs 0001–0005 são registros históricos: os nomes e variáveis ali escritos
> descrevem o estado daquele corte, não o código atual. Para a configuração
> vigente, consulte `AGENTS.md`.
