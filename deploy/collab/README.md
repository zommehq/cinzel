# Hub cinzel-collab

Hub de edição colaborativa (Hocuspocus/Yjs, Node >= 22) fora do EdgeR.
Este diretório é o material de referência de uma implantação do hub com
os SEUS próprios valores: imagens, namespace, vault, rotas e TLS. Não é
credencial e não acompanha nenhum cluster específico.

A imagem é `ghcr.io/zommehq/cinzel-collab`, construída e publicada pelo
CI (`.github/workflows/collab-image.yml`). O app em `/collab` enxerga um
hostname e um URL próprio via transporte `wss://<host>/collab?document=<id>`;
nada aqui liga o hub em produção automaticamente.

## Itens

- `Dockerfile` — build em `oven/bun:1.4.2-alpine`, runtime
  `node:22-alpine` (os dois com os digests fixados; o build força o
  node_modules de produção a `linux/x64/musl`), `USER node`, health em
  `/collab/health`.
- `bao-init.mjs` — initContainer (mesma imagem) que loga no OpenBao com o
  JWT projetado, lê o registro KV do hub e escreve o env file 0600 no
  formato `KEY='value'` (o da referência) lido por `fileKeyRef`. O endereço
  do vault, a role e o caminho KV vêm do env (`BAO_ADDR`, `BAO_ROLE`,
  `BAO_KV_PATH`); o script não tem default privado para nenhum dos três.
  Revoga o token do OpenBao ao terminar (melhor caso: falha não muda o
  resultado).
- `namespace.yaml`, `bao-serviceaccounts.yaml`, `network-policy.yaml`,
  `deployment.yaml`, `service.yaml` — base da kustomization. A política de
  rede cobre o ingress do Traefik e o egress para DNS, o banco (sqld) e o
  OpenBao.
- `ingressroute.yaml`, `certificate.yaml` — aplicados por último (fora da
  kustomization). A IngressRoute usa o match exato
  `Path(`/collab`) || PathPrefix(`/collab/`)` (não pega `/collaborators`) e
  `priority: 1000` — no Traefik v3 a prioridade padrão é o tamanho da
  regra em caracteres e a regra do app fica curta, então 1000 ganha a
  disputa.
- `kustomization.yaml` — base + digest da imagem, fixado no momento do corte.

## Variáveis do initContainer

Sem default privado: sem uma delas, o script sai com erro controlado que
nomeia a variável (`result=FAIL reason=<VAR>-missing`) e não imprime valor.

- `BAO_ADDR` (obrigatória) — origem do OpenBao: `https:` (qualquer origem
  válida) ou `http:` com host terminando em `.svc.cluster.local` (rota
  in-cluster, sem TLS). Não aceita outras origens, path, credencial ou query.
- `BAO_ROLE` (obrigatória) — role de delegação usada no login kubernetes.
- `BAO_KV_PATH` (obrigatória) — caminho do registro KV, no formato
  `secret/data/<caminho>`.

`JWT_PATH` e `ENV_PATH` mantêm defaults neutros do script (defaults do
cluster e do fileKeyRef) e podem ser sobrescritos pelo env.

O CI da imagem roda `runs-on` com fallback `ubuntu-24.04` (ou o runner
configurado via `vars.CI_RUNNER`) e faz build e push com o Docker do runner
(`setup-buildx-action`, `build-push-action`, `login-action`, todos pinados
por SHA). O `push` em `main` nos arquivos que entram na imagem e o
`workflow_dispatch` disparam o build; o digest sai no step summary. O `if`
de `main` evita build acidental de outro branch, mas não é fronteira de
segurança: quem tem escrita pode alterar a condição e publicar, usando
também o `GITHUB_TOKEN`.

## Pré-requisitos (fora do git)

1. OpenBao: uma role (audience
   `https://kubernetes.default.svc.cluster.local`, delegada ao
   ServiceAccount do hub) com leitura EXCLUSIVA do caminho KV do hub —
   registro com exatamente as chaves `BETTER_AUTH_SECRET`, `DATABASE_URL`
   e `DATABASE_AUTH_TOKEN`. O endereço interno do vault (`http:` com
   rota in-cluster, sem TLS) e os pods do vault no namespace dele são
   fatos do seu cluster.
2. O digest do build do CI no `images:` da kustomization.

Os fatos do cluster usados pelos manifests (Traefik, OpenBao, banco) são
seus: confirme namespace, rótulos e portas antes de aplicar.

## Ordem de aplicação

1. **Base** (com o digest já fixado): `kubectl apply -k deploy/collab`.
   Aguardar o pod Ready (o initContainer `bao-init` loga e escreve o env
   file; falha com `result=FAIL reason=<código>` e o pod não sobe —
   verificar com `kubectl -n cinzel logs deploy/cinzel-collab -c bao-init`).
2. **Health interno**:
   `kubectl -n cinzel port-forward svc/cinzel-collab 18080:8080` e
   `curl -fsS http://127.0.0.1:18080/collab/health` → `ok`.
3. **Certificado**: `kubectl apply -f deploy/collab/certificate.yaml` —
   aguardar `Ready` no Certificate (DNS-01).
4. **Rota pública**: `kubectl apply -f deploy/collab/ingressroute.yaml`.
   Confirmar que `https://cinzel.app/collab/health` responde `ok` (e que a
   rota do app em `/` continua indo para o EdgeR — ver a prioridade no
   cabeçalho do `ingressroute.yaml`).
5. **Teste wss**: uma conexão WebSocket longa
   `wss://cinzel.app/collab?document=<id>` (upgrade 101 e conexão
   mantida além do streamTimeout do EdgeR, que não se aplica aqui).

## Secret `ghcr-pull` (sem segredo em argv)

O pull secret é criado FORA do git. O JSON de login do GHCR fica num
arquivo dentro de um diretório efêmero criado com `umask 077`, o Secret
entra pelo stdin (`kubectl apply -f -`) e o diretório é apagado DEPOIS
do apply — nunca em argv, nunca com `shred` (que não existe no macOS).
O bloco roda num subshell, para que o `umask` não fique no shell de quem
o executa:

```sh
(
  umask 077
  LOGIN_DIR=$(mktemp -d)
  # O JSON de login do GHCR —
  # {"auths":{"ghcr.io":{"auth":"<base64 de usuário:token>"}}} — é escrito
  # em "$LOGIN_DIR/ghcr-login.json" FORA do argv (editor ou gerenciador de
  # senhas; o modo 0600 sai do umask). Nada do valor entra em argumento de
  # comando.
  cat <<EOF | kubectl -n cinzel apply -f -
apiVersion: v1
kind: Secret
metadata:
  name: ghcr-pull
  namespace: cinzel
type: kubernetes.io/dockerconfigjson
data:
  .dockerconfigjson: $(base64 < "$LOGIN_DIR/ghcr-login.json" | tr -d '\n')
EOF
  rm -rf "$LOGIN_DIR"
)
```

O `base64` lê o arquivo pelo stdin e as quebras de linha saem pelo `tr` —
funciona tanto no GNU (Linux) quanto no BSD (macOS); `base64 -w0` falha
no macOS.

## Riscos aceitos

Pontos levantados na revisão de segurança e aceitos pelo operador. Cada
item diz o que mitiga hoje e o que mudaria com uma alteração na infra:

- **JWT projetado com a audiência do API server**
  (`https://kubernetes.default.svc.cluster.local`), como no padrão
  `projected-service-account-token`. Quem capturar o JWT pode reusá-lo
  contra o kube-apiserver
  enquanto ele vale, inclusive para TokenReview e SubjectAccessReview,
  porque o ServiceAccount tem `system:auth-delegator`. Hoje o OpenBao não
  tem token próprio do Kubernetes e faz o TokenReview com o JWT do
  cliente, então a audiência não pode mudar só nesta role. Mitiga hoje:
  só o initContainer monta `bao-jwt` (`automountServiceAccountToken: false`;
  o container do app não monta o volume), o token projetado vale 600 s e
  o token do OpenBao obtido com ele é revogado logo depois da leitura, em
  melhor caso. Mudaria com um ServiceAccount próprio para o OpenBao, a
  audiência `openbao` em todas as roles e a retirada do
  `system:auth-delegator` dos clientes, com reinício e unseal do OpenBao.
- **Tráfego até o OpenBao interno em `http`** (`tls_disable` no listener
  interno): viajam em texto claro o JWT do login, o token do OpenBao que
  o login devolve e a resposta do KV com os três segredos
  (`BETTER_AUTH_SECRET`, `DATABASE_URL` e `DATABASE_AUTH_TOKEN`). A
  NetworkPolicy só limita com quem o pod fala; ela não impede que alguém
  com acesso ao nó, à rede de host ou à CNI leia esse tráfego. Mitiga
  hoje: o cluster tem um nó só, e o acesso ao nó e à rede do cluster é
  restrito. Mudaria com um listener interno com TLS (certificados do
  cluster).
- **O egress para o OpenBao vale para o pod inteiro**, não só para o
  initContainer: a NetworkPolicy do Kubernetes é por pod. Uma execução de
  código no hub, que fica exposto à internet, alcança o OpenBao na 8200 e
  os endpoints sem autenticação dele (`sys/health`, `sys/seal-status`).
  Mitiga hoje: o container do app não monta o JWT nem o env file do
  bootstrap, então não consegue fazer login no OpenBao. O token do
  bootstrap normalmente já foi revogado, mas a revogação é de melhor caso:
  se ela falhar, o token vale até o TTL da role (o ideal é um `token_ttl`
  curto na role do hub). Mudaria com um mecanismo de rede com
  granularidade por container, ou uma regra no OpenBao que só admita o
  namespace do hub durante o bootstrap.

## Rollback

1. Cortar a rota pública primeiro: `kubectl -n cinzel delete
   ingressroute cinzel-collab` (o host volta a ser só do app).
2. Escalar para zero (as salas são voláteis; o estado durável está no
   banco): `kubectl -n cinzel scale deploy cinzel-collab --replicas=0`.
3. Se o namespace foi criado por este corte e não tem mais nada:
   `kubectl -n cinzel delete certificate cinzel-collab-tls && kubectl
   delete ns cinzel` (a remoção definitiva fica com o operador).
4. A role do OpenBao fica (reutilizável; revogá-la só se o hub sair de
   produção). O `ghcr-pull` fica enquanto o namespace existir: apagar o
   namespace no passo 3 apaga o Secret junto, e um novo corte precisa
   recriá-lo.

## Verificação local (sem cluster, sem rede)

```sh
bunx vitest run scripts/collab-manifests.test.ts scripts/collab-bao-init.test.ts
python3 -c "import yaml, glob; [list(yaml.safe_load_all(open(f))) for f in sorted(glob.glob('deploy/collab/*.yaml'))]; print('ok')"
```
