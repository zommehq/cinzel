# Cinzel: validação antes do merge e da release

Contrato de evidência que o time cumpre antes de pedir ou fazer um merge. CI verde prova os testes; não prova o fluxo do usuário. Este documento não autoriza merge, release, migration nem deploy: cada um desses passos exige a aprovação explícita do responsável do projeto.

Todo item termina em **PASS**, **FAIL**, **NOT RUN** ou **BLOCKED**. Item não provado nunca é PASS. Com FAIL, NOT RUN ou BLOCKED em item obrigatório, a entrega é parcial e o registro diz o que falta.

## 1. Camadas de teste

Uma linha por camada, com onde ela roda depois do travessão.

- unit: `bun run test` — CI `checks`
- integration: covered: unit
- contract: `bunx vitest run src/server/mcp-catalog.test.ts src/server/mcp/toolsets.test.ts src/server/mcp-http.test.ts` — CI `checks`, dentro de `bun run test`
- e2e: `bun run test:e2e` — CI `e2e`, quatro shards, só em PR
- mutation: `bun --no-env-file run test:mutation` — gate manual de release; Stryker no módulo transacional inteiro
- design: `bun run lint:design` — CI `checks`; `design.yml` em PR que toca `DESIGN.md` ou `src/`
- types: `bun run typecheck` — CI `checks`
- lint: `bun run lint` — CI `checks`
- migration: `bunx vitest run scripts/migrate-libsql.test.ts` — CI `checks`; ensaio em dump, só na release com migration
- manifests: `bunx vitest run scripts/cinzel-manifests.test.ts scripts/collab-manifests.test.ts scripts/edger-ingressroute.test.ts` — CI `checks`
- property: `bun --no-env-file run test:property --maxWorkers=1` — CI `checks`, também dentro de `bun run test`
- audit: `bun --no-env-file run audit:deps` — CI `dependency-audit`, só em PR; não bloqueia o workflow
- edger-smoke: manual: job `edger-smoke` do CI em PR, com `bun run test:e2e:edger`; o checkout local não tem o binário EdgeR
- security: manual: revisão especializada no PR, em mudança de autenticação, permissão, segredo ou entrada não confiável
- visual: n/a: o contrato do `DESIGN.md` é verificado por `lint:design` e por medições nos e2e, como `tests/e2e/icon-sizes.e2e.test.ts`; o que depende de olho fica na seção 3
- load: n/a: a admissão do worker é uma configuração experimental, sem SLA; reavaliar quando o hub colaborativo passar a servir tráfego real

Para rodar e2e local, use a sua porta e uma saída fora do checkout:

```sh
PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright-cinzel E2E_PORT=<porta> CI=1 \
  bun run test:e2e -- --output=/tmp/<dir> <specs>
```

Os testes de colaboração usam o hub local. Passe os specs de colaboração explicitamente e em uma invocação separada dos outros specs. Repita com `COLLAB_ENABLED=false` para os controles que exercitam o editor normal. Os shards que não selecionam os specs explicitamente rodam com a flag desligada.

Para verificar a leitura e a escrita MCP antes do checkpoint no Chromium:

```bash
E2E_COLLAB_LIVE_RPC=1 bun run test:e2e -- \
  tests/e2e/collab-project-initiative.e2e.test.ts \
  tests/e2e/collab-artifact.e2e.test.ts \
  --grep 'ponte MCP ao vivo' --workers=1
```

O runner usa uma chave sintética por execução, liga a ponte ao hub no loopback e posterga o checkpoint apenas nessa fixture local.

Falha de timeout com a máquina sobrecarregada não prova defeito nem ausência dele. Repita só o que falhou com a carga baixa e registre a carga das duas rodadas.

### Mutação por ferramenta

Use Node 24 e as dependências do lockfile. `stryker.config.json` seleciona todo `src/server/db/transaction.ts`, sem excluir linhas ou mutantes. O perfil `vitest.mutation.config.ts` executa apenas os testes transacionais, com SQLite e libSQL reais, um worker e pool `forks`. O limiar que determina a falha é 80%; os limites de classificação do relatório são 80% e 90%.

Preserve os relatórios JSON e HTML em `reports/mutation/`, a saída do comando e a identidade do código/configuração/lockfile executados. Registre mortos, sobreviventes, sem cobertura, timeouts e erros. Sobreviventes continuam no denominador; uma justificativa estática não prova equivalência universal. Erro de setup ou crash não conta como mutante morto. A ferramenta complementa as mutações nomeadas das regressões, sem substituí-las.

### Propriedades do parser

`src/lib/markdown.property.test.ts` executa três grupos em filhos Bun: terminação para tokens hostis, janela de leitura e aceitação de links com AST exata. Os casos gerados têm limites explícitos e fixtures permanentes; a gramática de URLs é deliberadamente limitada. O pai impõe 20 segundos por filho e preserva diagnóstico integral em `test-results/markdown-properties/` quando há falha. Só `ETIMEDOUT` durante uma chamada aberta do parser é classificado como deadline do parser; falha de buffer, processo ou setup fica separada.

O resultado informa a seed, o path de shrinking e as contagens observadas de casos gerados e literais. Reproduza o contraexemplo pelo pai, mantendo o watchdog:

```sh
CINZEL_PROPERTY_SEED=<seed> CINZEL_PROPERTY_PATH=<path> \
  bun --no-env-file run test:property --maxWorkers=1 -t 'links:'
```

Troque `links:` por `termination:` ou `window:` conforme a falha. O path só se aplica a caso gerado e exige seed; para falha literal, omita-o. Preserve o caso reduzido como regressão permanente. Uma rodada finita não prova terminação para toda entrada possível.

### Smoke real EdgeR no CI

O job `edger-smoke` usa Linux x86_64, Node 24 e Bun 1.4.4. `scripts/prepare-edger-smoke.sh` prepara um diretório próprio sob `RUNNER_TEMP`: exporta uma imagem EdgeR fixada por digest com `crane`, preserva o binário e os core workers compilados, e baixa sqld e Deno com hashes de arquivo e binário conferidos antes da execução. Os pins e as URLs ficam no script. Esse layout independe de um checkout irmão do EdgeR; os caminhos são passados explicitamente ao launcher local.

A preparação identifica o EdgeR pelo digest e pelo hash do binário. Esse executável não interpreta flags de versão: sua inicialização fica com o launcher configurado do smoke. No encerramento, o Playwright envia `SIGTERM` ao launcher e aguarda até cinco segundos, permitindo que o handler limpe os filhos que usam grupos de processo próprios.

O smoke constrói e executa o worker no runtime EdgeR real e abre o fluxo com Playwright. O Playwright encaminha a saída padrão do launcher para o log do job, além dos erros, para preservar o diagnóstico do runtime. O job guarda `runtime-receipt.json` e os artefatos do navegador, e limpa somente seu diretório de runtime. Não publica imagem nem altera produção. Download, digest e leitura do layout não provam compatibilidade de ABI nem sucesso do smoke: sem run no head do PR, essa camada permanece **NOT RUN**. Artefato Linux não é prova de execução no macOS.

### Auditoria consultiva

O comando exige Bun 1.4.4 e grava `bun-audit.json`, `bun-audit.stderr.log` e `status.json` em `test-results/dependency-audit/`. A classificação distingue **CLEAN** (relatório vazio válido e exit 0), **VULNERABILITIES** (advisories em formato válido) e **AUDIT_ERROR** (execução, formato ou protocolo inválido). Um erro de auditoria nunca significa ausência de vulnerabilidades.

O CI preserva os três arquivos mesmo quando o comando falha e usa `continue-on-error` nessa etapa. O workflow verde não transforma advisories ou erro em CLEAN. As contagens são pares pacote/advisory e IDs distintos do provedor; IDs diferentes podem apontar para a mesma URL. O relatório é um sinal para triagem de aplicabilidade, sem afirmar que cada advisory é uma vulnerabilidade explorável do aplicativo.

## 2. Antes do merge

Vale para todo PR com código, no **SHA exato do head**. Um head novo refaz o que ele afeta. Evidência só é reaproveitada se código, configuração, dependências, artefatos gerados e ambiente relevantes não mudaram; mudança de dependência, lockfile, schema, migration, tipo gerado ou runtime invalida a evidência.

| # | Item | Prova |
|---|---|---|
| 1 | CI `checks` verde | Run no head |
| 2 | CI `e2e` verde nos quatro shards | Run no head |
| 3 | Revisão em outra instância, com todo achado corrigido ou fechado com motivo | Relatório do revisor |
| 4 | Revisão de segurança, se a mudança toca o que a camada acima lista | Parecer no PR |
| 5 | Cada teste novo mata uma mutação nomeada, que foi executada | Mutação e resultado |
| 6 | Fluxo visível exercitado, se houver (seção 3) | Teste ou verificação registrada |
| 7 | Sem string fixa fora do i18n, e `pt-BR` e `en` atualizados | `bun run test`, revisão |
| 8 | MCP: tool nova documentada, em um toolset e nas listas fixas dos testes | `src/server/mcp-catalog.test.ts`, `toolsets.test.ts`, os smokes |
| 9 | CI `edger-smoke` verde em PR com código ou runtime | Run e recibo do runtime no head |
| 10 | Auditoria consultiva executada e classificada, com limites ou triagem registrados | Três artefatos de `dependency-audit`; advisories não são gate automático |

PR só de documentação pode ficar fora dos itens 1 a 10, com o motivo registrado no PR. O CI também ignora esses caminhos.

## 3. Fluxo visível ao usuário

O ambiente é o servidor local do head exato, com a porta de cada agente e banco de teste. Não existe preview por PR. Em produção não se cria dado para verificar nada.

- **Automatize o determinístico:** navegação, dado salvo, permissão, texto visível, estado vazio, recusa do servidor. Afirme as transições, não só o fim do fluxo. O e2e espera `html[data-hydrated]` antes de interagir.
- **Verifique o estado que o usuário tem,** não só o banco vazio: lista longa, registro arquivado, valor atual de um seletor que saiu das opções.
- **Fica manual o que depende de olho:** sobreposição, corte, alcance de rolagem, qualidade percebida. Registre como checklist, em 390×667 e 1280×800, no tema claro e no escuro.
- **Regressão achada na mão** ganha o menor teste automatizado útil antes de fechar.

Quem faz essa verificação no navegador é a pessoa que revisa o PR; o autor do código roda só o que é de terminal.

## 4. Release

A release de produção segue o procedimento privado dos mantenedores.

## 5. Registro

Comentário no PR da entrega:

```text
Validação de <PR>, head <SHA completo>, base <SHA>
1 CI checks: PASS, run <url>
2 CI e2e: PASS, run <url>
3 Revisão: PASS, <n> achados, todos fechados
4 Segurança: NOT RUN, a mudança não toca autenticação nem entrada não confiável
...
Não coberto: <o que ficou de fora>
```

Parecer de revisão de segurança fica no PR, com um ponteiro no comentário da entrega.
