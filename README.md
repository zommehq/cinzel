# Cinzel

Cinzel é um sistema de gestão de projetos no estilo Linear para times de software,
fortemente assistido por IA: intakes, iniciativas, projetos, milestones, issues,
documentos, updates e comentários — criados e evoluidos por pessoas e agentes pelo
mesmo caminho, com permissões, validação e auditoria iguais. Agentes não têm
caminho de escrita privilegiado.

A versão hospedada responde em [cinzel.app](https://cinzel.app).

## Stack

- TanStack Start em React 19 (`@tanstack/react-start`, `@tanstack/react-router`), Tailwind v4 CSS-first e componentes shadcn sobre Base UI (`@base-ui/react`), com o preset `b1tNnAT7w`. Tokens e padrões em [DESIGN.md](DESIGN.md).
- SQLite via libSQL (arquivo local ou `sqld`/Turso sobre HTTP) com Drizzle; `bun run db:migrate:libsql` aplica `drizzle/*.sql` em ordem de journal.
- Better Auth em `/auth/*` (e-mail + senha com verificação, OTP para reset, política de cadastro `open`/`invite`).
- Servidor MCP em `/mcp` (Streamable HTTP), com chaves de API por usuário e escopos fechados.
- IA via TanStack AI: chat, embeddings e transcrição no Vercel AI Gateway quando `AI_GATEWAY_API_KEY` está configurada; caminho genérico compatível com OpenAI (`AI_BASE_URL` + `AI_API_KEY`) para hospedagem própria; provider fake determinístico em `ENV=local`.

## Como rodar local

Requer Bun 1.4 e, para o EdgeR, Deno e `sqld` no `PATH`.

```bash
bun install
cp .env.example .env
# Preencha BETTER_AUTH_SECRET no .env (32+ caracteres) e ajuste os demais valores.
# Para um banco novo, use DATABASE_URL=file:.data/cinzel-dev.db.
mkdir -p .data
bun run db:migrate:libsql
# Conta piloto (opcional, só com ENV=local):
CINZEL_ENABLE_DEV_AUTH_SEED=true bun run db:seed-dev
bun run dev
```

A aplicação abre em `http://localhost:3000` (`vite.config.node.ts`; SSR no mesmo processo).
O e-mail de login do seed é `CINZEL_SEED_EMAIL` (padrão `owner@cinzel.local`).

Outras variantes:

```bash
bun run build && bun run start        # servidor de produção Node (dist/node)
docker compose -f compose.example.yaml up --build   # Docker (ver docs/local-dev.md)
bun run edger:dev                    # EdgeR local (ver docs/developers/06-operacao-e-deploy.adoc)
```

## Testes

```bash
bun run test            # unit (Vitest)
bun run typecheck       # tsc --noEmit
bun run lint            # Biome + lint de design
bun run test:e2e        # Playwright, provedor Node (ver docs/local-dev.md)
```

## Documentação

O manual (produto, desenvolvimento e operação) está em [docs/README.adoc](docs/README.adoc):

- [docs/business/](docs/business/_index.adoc) — visão geral, glossário, jornadas, escopo;
- [docs/developers/](docs/developers/_index.adoc) — arquitetura, modelo de dados, contratos, segurança, ambiente local, operação e deploy;
- [docs/adr/](docs/adr/README.md) — decisões de arquitetura (ADRs).

[AGENTS.md](AGENTS.md) traz as regras de trabalho e as decisões do stack; [DESIGN.md](DESIGN.md) traz os tokens e padrões visuais.

## Licença

Este projeto é licenciado sob [FSL-1.1-MIT](LICENSE) (Functional Source License, Version 1.1, MIT Future License): uso permitido para qualquer propósito não concorrente; converte para MIT no segundo aniversário da data de publicação. Material de terceiros copiado ou incluído está listado em [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
