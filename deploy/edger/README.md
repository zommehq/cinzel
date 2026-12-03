# EdgeR — Cinzel local e caminho até a produção

O [EdgeR](https://github.com/djalmajr/edger) é a ferramenta pública que
executa este worker: empacota o app em um zip, faz o install via Admin API
e promove versões. Este README explica o caminho local e o de self-hosting
com os SEUS próprios valores (domínio, namespace, vault) — não acompanha
nenhum cluster do dono nem nenhuma infraestrutura específica.

## Pré-requisitos

- Bun, no repositório do Cinzel.
- `sqld` 0.24.x no `PATH` (o padrão do script é `127.0.0.1:8081`).
- Deno no `PATH`, ou `EDGER_DENO_BIN` apontando para o binário. O EdgeR
  executa o worker com Deno.
- Binário do [EdgeR](https://github.com/djalmajr/edger). Se
  `target/debug/edger` não existir no repo do EdgeR:

```bash
cd <repo-do-edger>
cargo build -p edger-orchestrator --bin edger
```

`EDGER_BIN` troca o binário. `EDGER_REPO` troca o diretório de `workers/core`
e `.edger/core-worker-overlays`. O cwd do processo EdgeR é esse repositório.

## Subir

Na raiz do Cinzel:

```bash
bun run edger:dev
```

Flags: `--no-build`, `--port 19080`, `--db-port 8081`, `--host cinzel.localhost`.

O script:

1. Roda `bun run build:edger`, salvo com `--no-build`.
2. Sobe `sqld --db-path .data/cinzel-edger.db --http-listen-addr 127.0.0.1:8081`
   e espera `GET /health` 200.
3. Aplica `drizzle/*.sql` por HTTP com `migrateLibsql` (`DATABASE_URL=http://127.0.0.1:8081`).
4. Copia `dist/edger` para `.data/edger-workers/cinzel` e grava o manifesto
   com `hosts` e `env`. O segredo vem de `BETTER_AUTH_SECRET` no ambiente, se
   existir e tiver 32+ caracteres; senão `crypto.randomBytes(32)`. Ele não é
   impresso. A cópia do template é apagada e o manifesto nasce de novo com
   modo `0600`. O arquivo fica em `.data/` (gitignored). Também grava um
   `deno.json` local: o diretório está dentro do repo, e sem esse arquivo o
   Deno sobe até o `tsconfig.json` (`types: ["vite/client"]`) e recusa o grafo
   do worker.
5. Grava a chave do control plane em `.data/edger-root-key`, criado já com
   modo `0600`. Se `ROOT_API_KEY` no ambiente tiver 32+ caracteres, esse
   valor é o conteúdo; senão `crypto.randomBytes(32)` em hex. A chave não é
   impressa — só o caminho do arquivo — e não entra no ambiente do processo.
   Sobe o EdgeR com `EDGER_ROOT_KEY_FILE` apontando para esse arquivo (o
   binário dá precedência ao arquivo sobre `ROOT_API_KEY`), `PORT`,
   `RUNTIME_WORKER_DIRS=.data/edger-workers`, os diretórios de core e
   `EDGER_API_KEYS_DB=.data/edger-api-keys.db`. Espera `GET /health` 200 e
   `GET /sign-in` com `Host: cinzel.localhost` 200.
6. Imprime `http://cinzel.localhost:19080/` e fica em primeiro plano. Ctrl-C
   encerra o `sqld` e o EdgeR. Falha em qualquer etapa também encerra os
   dois.

`ENV=local` no manifesto mostra o OTP de desenvolvimento na tela de ativação
e libera as origens curinga de localhost. `APP_URL` é
`http://cinzel.localhost:19080`.

## Portas e vhost

| O quê | Onde |
| --- | --- |
| Control plane e app | `0.0.0.0:$PORT` |
| App (vhost) | `Host: cinzel.localhost` |
| libSQL (`sqld`) | `127.0.0.1:8081` |

O binário do EdgeR escuta em todas as interfaces (`SocketAddr` `0.0.0.0`; o
script só exporta `PORT`, padrão `19080`). O control plane fica exposto na
rede local até o EdgeR ganhar bind em loopback. `/api/*`, `/health` e `/ready`
respondem sem o `Host` do vhost; o app em `ENV=local` responde a quem enviar
`Host: cinzel.localhost` para o IP da máquina. O `sqld` continua só em
`127.0.0.1`.

O Chrome resolve `*.localhost` sozinho. Abra `http://cinzel.localhost:19080/`.

`curl` precisa do header; sem ele o pedido não entra no worker:

```bash
curl -sS -D- -o /dev/null -H "Host: cinzel.localhost" http://127.0.0.1:19080/sign-in
curl -sS -o /dev/null -w "%{http_code}\n" http://cinzel.localhost:19080/sign-in
```

`GET /` no vhost redireciona. `GET /sign-in` responde 200. `GET /health` e
`GET /ready` no mesmo porto são o control plane, com ou sem o `Host` do app.

Chamadas de admin nesta máquina leem a chave do arquivo (modo `0600`). O
processo do EdgeR não tem `ROOT_API_KEY`; o header vai pelo stdin do `curl`,
sem colocar a chave no argv:

```bash
test -s .data/edger-root-key
(
  IFS= read -r EDGER_ROOT_KEY < .data/edger-root-key || :
  printf 'Authorization: Bearer %s\n' "$EDGER_ROOT_KEY"
) | curl -sS -H @- \
  "http://127.0.0.1:${PORT:-19080}/api/admin/workers"
```

## Smoke

Com o `edger:dev` já no ar (o config reusa o servidor se `GET /sign-in` no
vhost responde 200; se não estiver, o Playwright sobe `bun run edger:dev`,
incluindo o build):

```bash
bun run test:e2e:edger
```

Isso é `playwright test --config playwright.edger.config.ts`. Não usa
`scripts/e2e.ts`, não pega o lock e não mexe na porta 3000.

O spec cobre cadastro → OTP de desenvolvimento → onboarding → criar issue →
reload com a issue na lista → emitir chave de API → `POST /mcp` sem
`Authorization` responde 401 → `initialize` e `tools/list` com a chave →
`tools/call` `list_issues` devolve a issue criada.

## Parar

Ctrl-C no `edger:dev`. Os dois processos saem. O banco
`.data/cinzel-edger.db` permanece para a próxima subida (a migração
seguinte não reaplica o que já entrou).

## Caminho até a produção

Tudo abaixo usa o [EdgeR](https://github.com/djalmajr/edger) com os SEUS
valores — seu domínio, seu namespace, sua fonte de segredos e o `allowNet`
do manifesto.

Não executar daqui. O zip produzido por `bun run build:edger`
(`dist/cinzel-edger.zip`) leva o manifesto-template, com `hosts` comentado
e `env` vazio, e um `deno.json` com `{ "compilerOptions": { "strict": true } }`
para o artefato ter raiz de config própria. Antes do install, o manifesto
instalado precisa do vhost e do env de produção. Não comitar esses valores.

```bash
bun run build:edger
# Prefira o `edger:install` (seção «Deploy em produção»): ele preenche o
# manifesto num diretório temporário 0700 e apaga ao terminar, inclusive em
# erro. Só use o caminho manual se precisar inspecionar o zip; nunca comite
# segredo e apague o manifesto preenchido logo depois do rezip:
# editar dist/edger/manifest.yaml (hosts, env e allowNet) e rezipar
(cd dist/edger && zip -r -X ../cinzel-edger.zip . -x '*.DS_Store')
rm dist/edger/manifest.yaml
```

Em produção o manifesto vai **sem** `hosts` (`edger:install --no-host`): o
domínio chega pela rota por nome (ver «Deploy em produção»). `hosts` só
serve para quem publica o app num vhost do EdgeR, sem proxy na frente:

```yaml
hosts:
  - cinzel.app
```

`env` de produção no mesmo manifesto: `ENV=production`,
`APP_URL=https://<seu-dominio>`, `BETTER_AUTH_SECRET` com 32+ caracteres,
`DATABASE_URL` do libSQL remoto e `DATABASE_AUTH_TOKEN`. `AUTH_SIGNUP=invite`:
o host não aceita cadastro público, só e-mails com convite pendente. Fora de
`ENV=local` o OTP não aparece na tela; o envio usa o Cloudflare Email Service
REST (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` com permissão
"Email Sending: Edit" e `AUTH_EMAIL_FROM`).

O `allowNet` versionado lista os hosts da instância dos mantenedores: o
libSQL interno (`cinzel.edger.svc.cluster.local:8080`) e o endpoint do R2
de anexos. O `edger:install` não troca essa lista. Antes do install, troque
essas duas linhas pelo host e porta do SEU libSQL (`DATABASE_URL`) e do SEU
endpoint S3-compatível (`ATTACHMENTS_S3_ENDPOINT`); sem isso o worker não
alcança o seu banco nem os seus anexos. Mantenha `api.cloudflare.com:443`
(e-mail) e `ai-gateway.vercel.sh:443` (IA) se usar esses serviços. O Deno
não aceita curinga: um host por linha, com a porta.

A produção fica atrás de um Cloudflare Tunnel desde 2026-11-16 e usa
`AUTH_IP_HEADERS=cf-connecting-ip`: ali o `X-Real-Ip` é o IP do Pod do
cloudflared, igual para todos, e só o cloudflared chega ao Traefik. Com o
Traefik recebendo tráfego direto, sem Cloudflare na frente, use `x-real-ip`,
que o Traefik sobrescreve com o IP do cliente. Sem valor, vale o padrão
`cf-connecting-ip,x-forwarded-for`.

Migrar o banco remoto antes do primeiro tráfego. `--baseline` não lê os
`.sql`: só registra as tags do journal quando o schema importado já tem o
sentinela do fim do journal e `__migrations` está vazia.

```bash
DATABASE_URL='libsql://<host>' DATABASE_AUTH_TOKEN='<token>' \
  bun run db:migrate:libsql

# depois de um import cujo schema já está no fim do journal:
DATABASE_URL='libsql://<host>' DATABASE_AUTH_TOKEN='<token>' \
  bun run db:migrate:libsql -- --baseline
```

Primeira conta (`AUTH_SIGNUP=invite`): semeie só o dono contra o banco remoto
(senha aleatória descartada, nunca impressa; sem workspace — o onboarding
cria) e ele entra pelo fluxo "Esqueci minha senha"
(`/forgot-password` → `/reset-password`):

```bash
DATABASE_URL='libsql://<host>' DATABASE_AUTH_TOKEN='<token>' \
  bun run db:seed-owner -- --email <e-mail> [--name <nome>]
```

Install do zip na Admin API do EdgeR (corpo cru, sem `Origin` de browser):

```bash
test -s "$EDGER_ROOT_KEY_FILE"
(
  IFS= read -r EDGER_ROOT_KEY < "$EDGER_ROOT_KEY_FILE" || :
  printf 'Authorization: Bearer %s\n' "$EDGER_ROOT_KEY"
) | curl -sS -X POST -H @- "$EDGER_URL/api/admin/workers/install" \
  -H "content-type: application/zip" \
  --data-binary @dist/cinzel-edger.zip
```

Não reutilize a chave de `.data/edger-root-key` em produção. O `edger:dev`
não grava mais o literal `dev`.

`deploy/edger/ingressroute.yaml` mostra a IngressRoute de dev — o exemplo
de quem publica o app atrás de um Traefik com `/cinzel` (middleware
`cinzel-prefix`). O namespace do exemplo é `edger` e o host é o do app.
Nada é aplicado automaticamente; ajuste os nomes para o seu cluster.

## Deploy em produção

A ferramenta de deploy é o [EdgeR](https://github.com/djalmajr/edger); o
comando `edger:install` deste repositório usa a Admin API dele.

`edger:install` faz o build, preenche o manifesto com o env do processo (e
o vhost, se houver `--host`), e envia o zip para
`POST /api/admin/workers/install`. A saída mostra só o nome, a versão, o
status HTTP e o corpo já redigido.

```bash
bun run edger:install -- \
  --url "$EDGER_URL" \
  --no-host --staged \
  --version <semver> \
  --root-key-file "$EDGER_ROOT_KEY_FILE"
```

`--no-host` instala sem `hosts` (é o modo de produção); `--host <host>`
grava o vhost. Uma das duas é obrigatória.

`--version <semver>` é obrigatória e não tem valor padrão. O runbook 10,
seção «Versão», diz como escolher o número. `--no-build` reutiliza
`dist/edger`. `--staged` instala com `?staged=true` e em seguida chama
`POST /api/admin/workers/<name>/promote?version=<versão>`. Para testar a
versão antes da promoção, use `--staged --no-promote`: o comando instala e
encerra sem mudar a versão padrão. `--no-promote` isolado é inválido.

Obrigatórias no ambiente: `ENV`, `APP_URL`, `BETTER_AUTH_SECRET` (32
caracteres ou mais) e `DATABASE_URL`. Omitidas quando vazias:
`DATABASE_AUTH_TOKEN`, `TRUSTED_ORIGINS`, `CLOUDFLARE_ACCOUNT_ID`,
`CLOUDFLARE_EMAIL_API_TOKEN`, `AUTH_EMAIL_FROM`, `AUTH_SIGNUP` (`open`
aceita qualquer e-mail, `invite` exige convite pendente; sem valor, abre
com `ENV=local` e fecha nos demais — produção usa `invite`),
`CINZEL_ROOT_TOKEN` (break-glass; 32 caracteres ou mais, senão o install
recusa sem ecoar o valor). A root key do control plane vem de
`--root-key-file` ou, sem o arquivo, de `EDGER_ROOT_KEY`.

O manifesto preenchido fica só no diretório temporário do install (arquivo
em modo `0600`) e é apagado ao terminar. Variáveis já exportadas no processo
vencem o `.env` que o Bun carrega ao rodar o script.

**Atualizar uma versão já no ar.** Sempre `--no-host --staged`: a versão
nova entra staged e o `promote` a torna a padrão da rota `/cinzel`, de uma
vez, sem derrubar a anterior. Não dependa de "a maior versão ganha": depois
do primeiro `promote` o EdgeR segue o ponteiro de default, e um install sem
`--staged` não o move.

- **Smoke:** `--staged` instala e promove em seguida, então o smoke é
  logo depois do `promote`, no domínio. Se algo falhar, o rollback é
  imediato.
- **Rollback:** `promote` da versão anterior.

Use em `$EDGER_ROOT_KEY_FILE` o arquivo da root key com modo `0600`; não
exporte o valor literal.

```bash
test -s "$EDGER_ROOT_KEY_FILE"
(
  IFS= read -r EDGER_ROOT_KEY < "$EDGER_ROOT_KEY_FILE" || :
  printf 'Authorization: Bearer %s\n' "$EDGER_ROOT_KEY"
) | curl --fail-with-body -sS -X POST -H @- \
  "$EDGER_URL/api/admin/workers/cinzel/promote?version=<versão anterior>"
```

- **Limpeza:** apague versões antigas quando não servirem mais de
  rollback (`DELETE /api/admin/workers/cinzel?version=<versão>`). Apagar a
  versão promovida limpa o ponteiro e volta a valer a maior habilitada.

### IA

O worker lê a IA de `OPENCODE_CINZEL_API_KEY` (OpenCode Zen), com
`AI_BASE_URL`, `AI_MODEL` e `AI_API` opcionais (padrão
`https://opencode.ai/zen/v1`, `gpt-6-luna`, `responses`). Sem a chave fora
de `ENV=local`, o `/assistant` mostra "IA não configurada" e o resto do app
segue igual. `AI_PROVIDER=fake` só vale com `ENV=local` ou em teste; em
produção a configuração da IA falha com `invalid AI_PROVIDER`, e o install
omite a variável quando vazia.

O stream SSE manda `: ping` a cada 10 s, abaixo do `timeout` por frame do
EdgeR (30 s por padrão, campo `timeout:` do manifesto). Cada run tem prazo
de 120 s.

### GitHub App (opcional)

A integração de PRs lê três variáveis. `GITHUB_APP_ID` é pública e é o único
sinal de configuração: preenchida no ambiente do `edger:install` (decimal
positivo, sem zeros à esquerda), entra no manifesto como `env` e faz o
instalador conceder a saída única para a API do GitHub e declarar no bloco
`secrets` o par `GITHUB_APP_PRIVATE_KEY` (a chave PKCS#8 de assinatura) e
`GITHUB_APP_BINDINGS` (o vínculo workspace/instalação/repositórios, que pode
nomear repositórios privados). Configure os valores do worker no cofre do
EdgeR. Quando esses valores estão presentes no ambiente local, o instalador
os usa para verificar os arquivos do cliente e mascarar mensagens. O manifesto
declara os nomes em `secrets`. Se aparecerem em `env`, o instalador recusa o
manifesto sem mostrar os valores. Sem o ID, o pacote omite a configuração do
GitHub e o worker mantém a integração desligada.

O cron do manifesto chama `POST /_internal/github-pr/tick` a cada 15 s, a
mesma cadência do agendador Node. A estrofe declara a rota, não a saída: sem
o App configurado o tick responde `off` sem abrir banco nem rede, e a
concessão do destino e do par no cofre continua dependendo só do ID público
— instalar sem GitHub preserva os demais destinos e cron. Fora do bundle
EdgeR a rota responde 404 como caminho ausente, mesmo com header interno
forjado.

## Backup e restore do banco

### O que roda

Um CronJob diário baixa `GET /dump` do Service do banco (porta 8080, do
sqld compartilhado) com um token de leitura, valida o gzip, o `COMMIT;`
final e a tabela sentinela `__migrations`, e grava
`cinzel-<AAAAMMDDTHHMMSSZ>.sql.gz` num PVC montado em `/backups` e
compartilhado com outros bancos. São mantidos os 14 dumps mais novos
(`KEEP 14`).

O banco e o CronJob são geridos por quem opera o EdgeR no seu namespace.

### Rodar um backup agora

```bash
kubectl -n <namespace> create job --from=cronjob/<backup-cronjob> <backup-cronjob>-manual-$(date -u +%Y%m%d%H%M%S)
kubectl -n <namespace> logs job/<nome>
```

O log deve mostrar `backup ok: <nome> <bytes> bytes, kept <n>`.

### Ver e copiar um arquivo

Suba um pod temporário que monte o PVC de backups (somente leitura). O
modelo abaixo usa esse PVC compartilhado:

```bash
kubectl apply -f - <<'EOF'
apiVersion: v1
kind: Pod
metadata:
  name: cinzel-backup-shell
  namespace: <namespace>
spec:
  automountServiceAccountToken: false
  restartPolicy: Never
  containers:
    - name: shell
      image: curlimages/curl:8.22.0@sha256:58adaa4e8dca9c988bae2aba4ab3434a0bb2da16bbe3f92dec39ec7785166777
      command: ["sleep", "3600"]
      volumeMounts:
        - name: backups
          mountPath: /backups
          readOnly: true
        - name: tmp
          mountPath: /tmp
  volumes:
    - name: backups
      persistentVolumeClaim:
        claimName: <pvc-de-backups>
    - name: tmp
      emptyDir: {}
EOF
```

Liste os arquivos e copie o escolhido (o PVC é compartilhado: copie só
`cinzel-*.sql.gz`):

```bash
kubectl -n <namespace> exec cinzel-backup-shell -- ls -l /backups
kubectl -n <namespace> cp cinzel-backup-shell:/backups/<arquivo> ./<arquivo>
kubectl -n <namespace> delete pod cinzel-backup-shell --wait=false
```

### Provar um dump

```bash
bun run db:restore-test -- ./<arquivo>
```

O dump é SQL executável: restaurá-lo ou rodar `--check` nele executa esse
SQL. A checagem de `COMMIT;` e `__migrations` pega truncamento, não
adulteração. Só restaure arquivos vindos do PVC de backups ou de uma
 cópia que você guardou.

O comando deve terminar em `restore-test ok`.

O `restore-test` executa o dump num banco temporário, compara seu último
tag de migration com o último tag do journal do checkout e imprime
integridade, contagens por tabela e total de linhas. Ele não compara as
contagens com outro dump nem com valores esperados. Use um checkout cujo
journal corresponda ao dump.

### Restore real (incidente)

Restore no sqld compartilhado. **Atenção:** o sqld e o EdgeR desse
namespace servem outros bancos e workers; parar `deploy/sqld` ou
`deploy/edger` derruba todos, então qualquer passo que pare esses
Deployments é coordenado com quem opera o EdgeR. O destino do restore
precisa estar **vazio**.

1. Rode um backup agora e copie-o para guardar o estado atual.
2. Suspenda o CronJob do Cinzel:

   ```bash
   kubectl -n <namespace> patch cronjob <backup-cronjob> -p '{"spec":{"suspend":true}}'
   ```

3. Tire o Cinzel do ar sem parar o EdgeR inteiro: desabilite as versões do
   worker pela Admin API (`POST /api/admin/workers/cinzel/disable?version=<v>`,
   sempre com `version`, depois `recycle?version=<v>`). A alternativa
   `kubectl -n edger scale deploy/edger --replicas=0` **para todos os
   workers do EdgeR compartilhado**: só com coordenação de quem opera o
   EdgeR.
4. Garanta um banco `cinzel` vazio no sqld compartilhado. O procedimento
   para esvaziar ou renomear o banco `cinzel` nesse sqld (que atende outros
   bancos) não está documentado neste repositório: faça-o com o
   quem opera o EdgeR e guarde uma cópia do banco anterior.
5. Abra o port-forward mantendo o primeiro rótulo do Host, que é como o
   sqld escolhe o banco:

   ```bash
   kubectl -n <namespace> port-forward svc/cinzel 18081:8080
   ```

6. Em outro terminal, leia o valor do token de leitura do banco da fonte de
   segredos em memória e rode o restore. O valor não aparece no histórico nem
   é escrito em arquivo:

   ```bash
   DATABASE_AUTH_TOKEN='<lido em memória>' \
     bun run db:restore -- ./<arquivo> --url http://cinzel.localhost:18081
   ```

   Espere `restore ok: …`.
   O restore e o `restore-test` precisam do `sqlite3` nativo: use o do
   `PATH` ou aponte `SQLITE3_BIN` para o binário. O dump é carregado num
   SQLite local temporário. Depois as tabelas são copiadas para o destino em
   lotes de 4 MiB (`--batch-bytes` muda o limite em bytes); as leituras de
   verificação usam páginas de até 4 MiB de representação e 2.000 linhas,
   abaixo do limite de 10 MB de resposta do sqld, e índices, views e
   triggers são criados depois dos dados. O comando confere a contagem e um
   digest do conteúdo de cada tabela antes do `restore ok`.
   Se o restore falhar no meio e deixar tabelas no destino, volte ao passo 4:
   o banco `cinzel` precisa estar vazio de novo antes de outra tentativa.
7. Reabilite as versões do worker (ou religue `deploy/edger`, se foi
   parado, com coordenação) e execute o smoke da seção de deploy.
8. Reative o CronJob:

   ```bash
   kubectl -n <namespace> patch cronjob <backup-cronjob> -p '{"spec":{"suspend":false}}'
   ```

9. Apague a cópia do banco anterior só depois de alguns dias sem incidente.

### Falha do backup

Uma falha aparece em `kubectl -n <namespace> get jobs` como job `Failed` e no log
como `backup failed: <motivo>`. Os motivos são `http`, `gzip`, `empty`,
`truncated`, `no-migrations`, `missing <VAR>` ou `invalid KEEP`.

## Root token (break-glass)

Antes de habilitar o token num banco restaurado, migre a identidade existente
depois de aplicar as migrations do app. O script usa apenas `DATABASE_URL`
e `DATABASE_AUTH_TOKEN` do ambiente, mantém `user.id` e aborta sem gravar se
não encontrar exatamente uma identidade migrável:

```bash
DATABASE_URL='libsql://<host>' DATABASE_AUTH_TOKEN='<token>' \
  bun scripts/cinzel-migrate-identity.ts
```

Ele informa `renamed` ou `already-new` junto do ID preservado; ambos
comprovam o estado canônico. Uma colisão ou ausência encerra com status
diferente de zero. Faça esse passo no destino isolado após o restore/migrations
e antes do smoke. Não execute em produção como parte deste runbook sem a
janela operacional aprovada.

`CINZEL_ROOT_TOKEN` liga `POST /auth/root-token/sign-in`. Sem a variável, ou
com menos de 32 caracteres, a rota responde 404 vazio. O token só é aceito
numa requisição que não traz `cf-connecting-ip`, `x-forwarded-for`,
`x-real-ip` nem `forwarded` — um port-forward direto ao EdgeR, ou `ENV=local`.
O IngressRoute público também exclui `/auth/root-token`. Não há campo na
tela de login.

O primeiro login cria o usuário `root@cinzel.local` (nome `Root`, e-mail
verificado, sem senha e sem workspace). Os logins seguintes reusam essa
conta. A sessão expira em 12 horas. Cada login por token apaga as sessões
anteriores desse usuário, então fica uma sessão viva. Ele passa pelas mesmas
permissões de qualquer usuário; o onboarding cria o workspace.

Girar o `CINZEL_ROOT_TOKEN` (novo valor na fonte de segredos do worker;
depois `edger:install`) recusa o valor antigo. A sessão já emitida com o
valor anterior continua válida até o fim das 12 horas. Para encerrá-la na
hora, apague as linhas de `session` desse usuário. Use o port-forward do
banco `cinzel` (o sqld compartilhado escolhe o banco pelo primeiro rótulo
do Host) e o `DATABASE_AUTH_TOKEN` da fonte de segredos, lido em memória
(não imprima o token):

```bash
kubectl -n <namespace> port-forward svc/cinzel 18081:8080
```

```bash
cat > /tmp/revoke-root-session.mjs <<'EOF'
import { createClient } from "@libsql/client"
const db = createClient({
  url: process.env.DATABASE_URL,
  authToken: process.env.DATABASE_AUTH_TOKEN,
})
const result = await db.execute(
  "delete from session where userId = (select id from user where email = 'root@cinzel.local')",
)
console.log("root sessions deleted", result.rowsAffected ?? 0)
EOF
DATABASE_URL='http://cinzel.localhost:18081' DATABASE_AUTH_TOKEN='<token>' \
  bun /tmp/revoke-root-session.mjs
rm /tmp/revoke-root-session.mjs
```

A saída é a contagem de linhas apagadas. O comando não imprime o token nem
o cookie.

Gerar 48 caracteres e guardar na fonte de segredos do worker, chave
`CINZEL_ROOT_TOKEN` (o valor não entra no git e não deve ser impresso):

```bash
openssl rand -hex 24
```

São 48 caracteres hex. Coloque esse valor na chave `CINZEL_ROOT_TOKEN` na
fonte de segredos do worker — de onde as ferramentas de release montam o
`env` do manifesto do worker. Não commite, não logue e apague a linha do
histórico do shell se ela ficou com o valor.

`edger:install` copia `CINZEL_ROOT_TOKEN` do ambiente para o manifesto do
worker (arquivo temporário `0600`, apagado ao terminar). Exporte a chave no
processo do install, lida em memória da fonte de segredos, sem ecoar:

```bash
export CINZEL_ROOT_TOKEN='<lido em memória da fonte de segredos do worker>'
bun run edger:install -- \
  --url "$EDGER_URL" \
  --no-host --staged \
  --version <semver> \
  --root-key-file "$EDGER_ROOT_KEY_FILE"
unset CINZEL_ROOT_TOKEN
```

Sessão para um agente, pelo port-forward na rota por nome (`/cinzel`; o
`--host` define o domínio do cookie e a origem https, o prefixo `__Secure-`):

```bash
kubectl -n <namespace> port-forward svc/edger 13000:3000
export CINZEL_ROOT_TOKEN='<lido em memória da fonte de segredos do worker>'
bun run root:session -- \
  --url http://127.0.0.1:13000/cinzel \
  --host cinzel.app \
  --origin https://cinzel.app
unset CINZEL_ROOT_TOKEN
```

A saída é só `root session written to .data/root-storage-state.json` (modo
`0600`, diretório gitignored). O arquivo é um storage state do Playwright:
cookie de sessão no nome que o domínio espera (`__Secure-cinzel.session_token`
e `__Secure-cinzel.session_data`), `domain` do host, `httpOnly` e `secure`.
Em `ENV=local` um pedido http viria sem o prefixo `__Secure-`; o script
converte pelo `--origin`.
