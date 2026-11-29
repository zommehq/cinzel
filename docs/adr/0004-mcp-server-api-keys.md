# ADR 0004: Servidor MCP em `/mcp` com chaves de API por usuário

> Registro legado: esta decisão foi escrita sob a marca Planner. Os nomes e variáveis abaixo descrevem o estado daquele corte.

- **Date:** 2026-09-21
- **Status:** Accepted
- **Relates to:** [0002-cloudflare-d1-command-path](./0002-cloudflare-d1-command-path.md), [0003-solid-ui-pivot-and-i18n](./0003-solid-ui-pivot-and-i18n.md)

## Context

Planner precisa que agentes externos (Claude Code, Codex, Cursor, Grok)
leiam e escrevam issues do workspace piloto sem abrir a UI. Até aqui o app
só autentica por cookie de sessão; não há credencial máquina-a-máquina nem
transporte MCP. `AGENTS.md` mantém "Complete MCP server implementation" fora
do MVP, mas "future MCP servers are planned", e a matriz de decisão diz que
MCP deve entrar como capacidade de workspace com conexão por usuário/agente.

Regras que limitam a solução: `BR-AUT-002` (backend autoritativo),
`BR-AUT-004`/`BR-AUT-005` e `BR-AIA-004`/`BR-AIA-007` (IA e humano no mesmo
modelo de permissão; nada disponível só para IA), `BR-AUT-006` (segredos
nunca versionados), `BR-AUD-001`/`BR-AUD-002` (activity com tipo de ator
`human`/`ai_agent`), `BR-WSP-006` e `BR-WSP-012` (ator distinguível;
membership validada no servidor a cada acesso).

Referências estudadas: Skedly (`src/server/mcp-http.ts`, `mcp-server.ts`,
`api-actor.ts`, `api-readers.ts`; `@better-auth/api-key` + Agents SDK
`createMcpHandler` stateless em Workers) e lowcode-studio (`/api/mcp`
JSON-RPC artesanal sobre Hono, chave `lwc_` com SHA-256 em tabela própria,
`authKind: "api_key"` no contexto).

## Decision

1. **Credencial:** chave de API por usuário via `@better-auth/api-key`
   (mesmo par de versões do Skedly: `better-auth@1.7.4` +
   `@better-auth/api-key@1.7.4`). Tabela `apikey` gerada pelo plugin no
   schema Drizzle (`sqliteTable`), migração aditiva em `drizzle/`.
   `referenceId = user.id`; `configId = "agent"`; prefixo `tsk_agent_`;
   nome obrigatório; **expiração obrigatória** (máx. 365 dias); hash em
   repouso; chave em claro exibida uma única vez; revogar desabilita, não
   apaga. `enableSessionForAPIKeys: false`: a chave nunca satisfaz
   `requireSession`/`requireWorkspaceMember`; ela só alcança o que o
   catálogo MCP expõe.
2. **Vínculo de workspace:** cada chave nasce ligada a **um** workspace do
   emissor (`metadata.workspaceId`). A cada request o servidor reavalia a
   membership (`requireActor`) e monta o mesmo `WorkspaceActor` que a UI usa;
   membership removida, usuário banido, chave expirada/revogada/desconhecida
   respondem o **mesmo 401** (sem oráculo). 403 só para escopo insuficiente.
3. **Escopos fechados no servidor:** `workspace:read`, `issues:read`,
   `issues:write`. Formato `<recurso>:<ação>` guardado como
   `permissions` do plugin. Escopo desconhecido gravado numa chave antiga é
   descartado, não herdado.
4. **Ator e auditoria:** `WorkspaceActor.kind` passa a ser
   `"human" | "ai_agent"` e ganha `credentialId?`. `activity_event` ganha
   `actorKind` (default `human`) e `actorCredentialId`. `recordActivity`
   grava ambos. Nenhum command muda de assinatura: a IA entra pelo mesmo
   `db + actor`.
5. **Transporte:** rota de arquivo `src/routes/mcp.ts` (`GET`/`POST`/`DELETE`)
   com import dinâmico de `src/server/mcp-http.ts`, no padrão de
   `src/routes/api/auth/$.ts`. Handler `createMcpHandler` de
   `@modelcontextprotocol/server@2.0.0` (Streamable HTTP **stateless**, sem
   Durable Object), validador `CfWorkerJsonSchemaValidator` (Ajv usa `eval`,
   bloqueado no Workers). **Não** adotar o pacote `agents`: seus peers
   (`@ai-sdk/react`, `@tanstack/ai`, `@x402/*`, `@cloudflare/codemode`) não
   existem nesta árvore Solid. A credencial é resolvida antes do protocolo e
   entra por `handler.fetch(request, { authInfo })` com `token: ""`.
6. **Origin:** se o header `Origin` estiver presente, ele precisa casar com
   `resolveTrustedOrigins(env)` (wildcards só em `ENV=local`); caso contrário
   403. Sem `Origin` (curl, Claude Code, Codex) passa. Sem CORS nesta fatia.
7. **Catálogo único de tools:** `src/server/mcp-tools.ts` declara cada tool
   como `{ id, scope, title, description, input (zod), run({ actor, db }) }`
   e chama **exatamente um command** de `src/server/commands`. O servidor
   registra só as tools cujo escopo a chave tem (ausência em `tools/list`,
   não 403 na chamada). Primeira fatia: 6 leituras e 7 escritas por issue
   (ver história 04/05). Sem tools em lote, sem destrutivas, sem
   administração de workspace/time/projeto.
8. **Erros:** `AppError` vira resultado `isError: true` com
   `{ code, key }` (a `key` é a chave i18n, como no restante do domínio);
   erro não previsto vira `INTERNAL` sem mensagem interna.
9. **Gestão:** emissão/listagem/revogação só por server function sob
   `requireWorkspaceMember` (cada usuário gerencia as próprias chaves);
   os endpoints HTTP do plugin (`/api/auth/api-key/*`) são bloqueados em
   `auth-http.ts` em todos os métodos. UI em Settings → "Chaves de API".
10. **Clientes:** quinto servidor `planner-local` em `.mcp.json`,
    `.cursor/mcp.json`, `.codex/config.toml`, `.grok/config.toml`
    apontando para `http://localhost:3000/mcp` com
    `Authorization: Bearer ${PLANNER_MCP_API_KEY}`; a variável é documentada
    em `.env.example` sem valor.

## Out of scope (explicit)

- OAuth/DCR para clientes MCP, resources, prompts, sampling, notificações
  `listChanged`, sessões stateful/Durable Objects.
- Chaves de workspace/organização, chaves administráveis por admin de
  terceiros, rotação automática.
- Tools de administração (workspace, time, membership, projeto), operações
  em lote, initiatives/milestones/cycles (entram com os próprios slices).
- REST `/api/v1` (o catálogo permite, mas não há consumidor).
- Fila de aprovação para escritas via MCP: a chave age **como o usuário
  emissor**, com a permissão dele (`BR-AUT-005`); a revisão humana de
  drafts continua sendo o fluxo de agent runs do épico 04.

## Consequences

- `better-auth` sobe de 1.7.2 para 1.7.4 (peer do plugin). Os testes de
  auth existentes (`src/server/auth/*.test.ts`, `tests/e2e/auth-*.e2e.test.ts`)
  são o gate da subida.
- Cada request MCP faz uma escrita em D1 (`requestCount`/`lastRequest` do
  plugin) além da consulta de membership. Aceitável para o piloto.
- `activity_event` passa a distinguir ator humano de agente; a UI de
  atividade pode exibir isso depois sem nova migração.
- Adotar `@modelcontextprotocol/server@2` diretamente, e não o wrapper
  `agents`, significa manter à mão a checagem de `Origin` e de rota.
- Um `@modelcontextprotocol/sdk@1.29.0` órfão existe em `node_modules` (não
  está no `bun.lock`); não deve ser importado.

## Verification

- Unit (memória): catálogo × escopos (`toolNamesForActor`), integridade do
  catálogo (ids únicos, todo escopo liga ≥1 tool, descrição útil), cada tool
  executa o command e grava `actorKind = ai_agent`, mapeamento de erros.
- Workers (D1): 401 sem/with chave inválida, `tools/list` por escopo,
  `tools/call` cria issue e activity reais, membership removida → 401,
  `Origin` estranho → 403, endpoints do plugin → 404.
- E2E: Settings cria chave (exibida uma vez) e revoga; smoke `POST /mcp`
  `tools/list` + `tools/call get_workspace` com a chave criada.
- Manual: `claude mcp list` / Cursor reconhecem `planner-local` e listam as
  tools com a chave em `PLANNER_MCP_API_KEY`.
