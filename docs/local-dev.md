# Desenvolvimento local

> O runtime local usa a identidade Cinzel. A versão hospedada responde em `https://cinzel.app`.

## Provedor Node/Bun

Caminho padrão. `bun run dev` sobe o Vite com `vite.config.node.ts`: SSR no mesmo processo. `getEnv` lê `process.env`.

O Bun carrega `.env` e `.env.local` ao iniciar e não sobrescreve variáveis que já vieram do shell ou do container. O config também chama `loadEnv` do Vite (prefixo vazio, modo `development` ou `production`) e só preenche nomes que ainda estejam ausentes. Só variáveis `VITE_` entram no bundle do client. Segredos ficam no `.env` local, no shell ou no ambiente do container.

```bash
bun install
cp .env.example .env
# preencher BETTER_AUTH_SECRET com 32+ caracteres
mkdir -p .data
bun run db:migrate:libsql
bun run dev
```

App: `http://localhost:3000`  
Banco: `file:.data/cinzel-dev.db` (`.data/` está no `.gitignore`)

Build e servidor de produção (`dist/node`, migração no arranque, `/health`):

```bash
bun run build
bun run start
```

`PORT` padrão é 3000. `server/index.ts` escuta em `0.0.0.0`.

Docker (sem segredo no arquivo; o compose exige `BETTER_AUTH_SECRET` no ambiente):

```bash
export BETTER_AUTH_SECRET='…'
docker compose -f compose.example.yaml up --build
```

O volume nomeado monta em `/data` (`DATABASE_URL=file:/data/cinzel.db`). `compose.example.yaml` é um exemplo e define `ENV=production`. Não use esse arquivo como deploy.

Opcional, conta piloto (só local):

```bash
CINZEL_ENABLE_DEV_AUTH_SEED=true bun run db:seed-dev
```

O e-mail da conta é `CINZEL_SEED_EMAIL`. Sem essa variável o seed usa `owner@cinzel.local`.

## EdgeR

Variante local do worker (`bun run edger:dev`): sobe um `sqld` e o EdgeR local com portas dedicadas (padrão 8081 e 19080). Requer Deno e `sqld` 0.24.x no `PATH` e o binário do EdgeR (`EDGER_BIN`, ou `target/debug/edger` no checkout do EdgeR; `EDGER_REPO` troca o diretório de `workers/core`). O app responde em `http://cinzel.localhost:19080/` (vhost). Flags: `--no-build`, `--port 19080`, `--db-port 8081`, `--host cinzel.localhost`.

`bun run test:e2e:edger` roda o smoke nesse vhost e reusa o `edger:dev` se ele já estiver no ar. Não usa o harness de `bun run test:e2e`.

Validação:

```bash
bun run test:unit
bun run lint
bun run typecheck
bun run test:e2e
```

Build do worker para hospedagem: `bun run build:edger` (gera `dist/cinzel-edger.zip`). O caminho de produção está em [docs/developers/06-operacao-e-deploy.adoc](developers/06-operacao-e-deploy.adoc).

## E2E

`bun run test:e2e` pega o lock exclusivo, cria `.data/` se faltar, migra `file:.data/cinzel-e2e.db` e sobe o Vite node em :3000 (ou reusa o processo que já responde `GET /sign-in` com 200, foi iniciado com esse arquivo e tem o cwd deste checkout). `APP_URL`, `ENV` e `BETTER_AUTH_SECRET` entram só quando o processo ainda não os tem; o fallback do segredo fica no harness. O arquivo e2e permanece entre as suítes. Ao parar listeners em :3000, só sinaliza uma árvore cujo comando contém `vite`; o processo pai só recebe o sinal se o comando dele também contém `vite`.
