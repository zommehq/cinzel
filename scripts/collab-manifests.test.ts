// Testes dos manifests do hub cinzel-collab (deploy/collab). Sem cluster
// e sem rede: parse YAML (yaml@2, presente no lockfile via
// @google/design.md — verificação local, `bunx vitest run scripts/
// collab-manifests.test.ts`), conferir portas, nomes, labels, ausência de
// segredo, o env file do fileKeyRef contra o initContainer e as
// referências TLS entre IngressRoute e Certificate.

import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { parseAllDocuments } from "yaml"

const ROOT = join(__dirname, "..")
const DIR = join(ROOT, "deploy", "collab")

// biome-ignore lint/suspicious/noExplicitAny: YAML parseado sem schema; os testes acessam chaves aninhadas
type Doc = Record<string, any>

function docsOf(name: string): Doc[] {
  const text = readFileSync(join(DIR, name), "utf8")
  return parseAllDocuments(text)
    .map((doc) => doc.toJS() as Doc)
    .filter((doc) => doc !== null && typeof doc === "object")
}

function docOf(name: string, kind: string): Doc {
  const docs = docsOf(name).filter((doc) => doc.kind === kind)
  if (docs.length !== 1)
    throw new Error(`${name}: exatamente uma ${kind} (achadas ${docs.length})`)
  return docs[0]
}

const BASE = [
  "namespace.yaml",
  "bao-serviceaccounts.yaml",
  "deployment.yaml",
  "service.yaml",
  "network-policy.yaml",
]

function deployment(): {
  pod: Doc
  init: Doc
  app: Doc
  volumes: Doc[]
} {
  const spec = docOf("deployment.yaml", "Deployment")
  const template = spec.spec.template
  const pod = template.spec
  const init = pod.initContainers[0]
  const app = pod.containers[0]
  const volumes = pod.volumes ?? []
  return { pod, init, app, volumes }
}

test("kustomization lista exatamente a base (certificado e rota ficam fora)", () => {
  const spec = docOf("kustomization.yaml", "Kustomization")
  expect(spec.apiVersion).toBe("kustomize.config.k8s.io/v1beta1")
  expect(spec.namespace).toBe("cinzel")
  // conjunto exato (a ordem dos resources não importa)
  expect([...spec.resources].sort()).toEqual([...BASE].sort())
  expect(
    docsOf("ingressroute.yaml").some((d) => d.kind === "IngressRoute"),
  ).toBe(true)
  expect(docsOf("certificate.yaml").some((d) => d.kind === "Certificate")).toBe(
    true,
  )
})

test("imagens: o initContainer e o app usam a mesma imagem do CI (tag ci)", () => {
  const { init, app } = deployment()
  expect(init.image).toBe("ghcr.io/zommehq/cinzel-collab:ci")
  expect(app.image).toBe("ghcr.io/zommehq/cinzel-collab:ci")
  expect(init.command).toEqual(["node", "/app/deploy/collab/bao-init.mjs"])
})

test("nomes e namespace do namespace cinzel", () => {
  const ns = docOf("namespace.yaml", "Namespace")
  expect(ns.metadata.name).toBe("cinzel")
  expect(ns.metadata.namespace).toBeUndefined()
  for (const name of [
    "deployment.yaml",
    "service.yaml",
    "network-policy.yaml",
  ]) {
    for (const doc of docsOf(name)) {
      expect(doc.metadata.namespace, `${name}/${doc.kind}`).toBe("cinzel")
    }
  }
  // ServiceAccount com namespace; ClusterRoleBinding é cluster-scoped
  const sa = docsOf("bao-serviceaccounts.yaml").find(
    (d) => d.kind === "ServiceAccount",
  )
  expect(sa?.metadata.namespace).toBe("cinzel")
  const binding = docsOf("bao-serviceaccounts.yaml").find(
    (d) => d.kind === "ClusterRoleBinding",
  )
  expect(binding?.metadata.namespace).toBeUndefined()
})

test("sa sem token automático + binding de delegação do OpenBao", () => {
  const docs = docsOf("bao-serviceaccounts.yaml")
  const sa = docs.find((d) => d.kind === "ServiceAccount")
  const binding = docs.find((d) => d.kind === "ClusterRoleBinding")
  expect(sa?.metadata.name).toBe("cinzel-collab")
  expect(sa?.automountServiceAccountToken).toBe(false)
  expect(binding?.roleRef?.name).toBe("system:auth-delegator")
  const subject = binding?.subjects?.[0]
  expect(subject).toEqual({
    kind: "ServiceAccount",
    name: "cinzel-collab",
    namespace: "cinzel",
  })
})

test("deployment: uma réplica, Recreate, sem PVC/secret, SA do hub", () => {
  const { pod, volumes } = deployment()
  const spec = docOf("deployment.yaml", "Deployment")
  expect(spec.spec.replicas).toBe(1)
  expect(spec.spec.strategy.type).toBe("Recreate")
  expect(pod.serviceAccountName).toBe("cinzel-collab")
  expect(pod.automountServiceAccountToken).toBe(false)
  const volumeKinds = new Set(volumes.flatMap((volume) => Object.keys(volume)))
  expect(volumeKinds).not.toContain("persistentVolumeClaim")
  expect(volumeKinds).not.toContain("secret")
  expect(volumeKinds).toContain("emptyDir")
  expect(volumeKinds).toContain("projected")
})

test("pod: segurança (não root, rootfs só leitura, seccomp, capabilities drop ALL, pull secret)", () => {
  const { pod, init, app } = deployment()
  expect(pod.securityContext.runAsNonRoot).toBe(true)
  expect(pod.securityContext.runAsUser).toBe(1000)
  expect(pod.securityContext.runAsGroup).toBe(1000)
  // seccomp no pod (os containers mantêm o próprio)
  expect(pod.securityContext.seccompProfile?.type).toBe("RuntimeDefault")
  for (const container of [init, app]) {
    expect(
      container.securityContext.allowPrivilegeEscalation,
      container.name,
    ).toBe(false)
    expect(
      container.securityContext.readOnlyRootFilesystem,
      container.name,
    ).toBe(true)
    expect(container.securityContext.seccompProfile?.type, container.name).toBe(
      "RuntimeDefault",
    )
    // nenhum capability
    expect(
      container.securityContext.capabilities?.drop,
      container.name,
    ).toEqual(["ALL"])
  }
  expect(pod.imagePullSecrets).toEqual([{ name: "ghcr-pull" }])
})

test("initContainer: env do script, mounts do env file e do JWT projetado", () => {
  const { init, volumes } = deployment()
  const env = Object.fromEntries(
    init.env.map((entry: Doc) => [entry.name, entry.value]),
  )
  expect(env).toEqual({
    BAO_ADDR: "https://bao.example.com",
    BAO_ROLE: "cinzel-collab",
    BAO_KV_PATH: "secret/data/cinzel/collab",
    JWT_PATH: "/var/run/secrets/bao/token",
    ENV_PATH: "/bao-env/collab.env",
  })
  expect(init.env.map((e: Doc) => e.name)).not.toContain("BAO_TOKEN")
  const mounts = Object.fromEntries(
    init.volumeMounts.map((entry: Doc) => [entry.name, entry.mountPath]),
  )
  expect(mounts).toEqual({
    "bao-env": "/bao-env",
    "bao-jwt": "/var/run/secrets/bao",
  })
  const baoEnv = volumes.find((v) => v.name === "bao-env")
  expect(baoEnv?.emptyDir?.medium).toBe("Memory")
  const baoJwt = volumes.find((v) => v.name === "bao-jwt")
  const projected = baoJwt?.projected?.sources?.[0]?.serviceAccountToken
  expect(projected?.audience).toBe(
    "https://kubernetes.default.svc.cluster.local",
  )
  expect(projected?.expirationSeconds).toBe(600)
  expect(projected?.path).toBe("token")
  // só o initContainer monta o volume de segredos
  const appMounts = deployment().app.volumeMounts.map((m: Doc) => m.name)
  expect(appMounts).not.toContain("bao-env")
})

test("app: ambiente fixo + as 3 chaves por fileKeyRef no env file", () => {
  const { app } = deployment()
  const fixed = Object.fromEntries(
    app.env
      .filter((entry: Doc) => entry.value !== undefined)
      .map((entry: Doc) => [entry.name, entry.value]),
  )
  expect(fixed).toEqual({
    APP_URL: "https://cinzel.app",
    ENV: "production",
    COLLAB_PORT: "8080",
    COLLAB_HOST: "0.0.0.0",
    COLLAB_IP_HEADER: "cf-connecting-ip",
  })
  const secrets: { name: string; ref: Record<string, unknown> }[] = app.env
    .filter((entry: Doc) => entry.valueFrom !== undefined)
    .map((entry: Doc) => ({
      name: entry.name,
      ref: entry.valueFrom.fileKeyRef,
    }))
  expect(secrets.map((entry) => entry.name).sort()).toEqual([
    "BETTER_AUTH_SECRET",
    "DATABASE_AUTH_TOKEN",
    "DATABASE_URL",
  ])
  for (const entry of secrets) {
    expect(entry.ref.path).toBe("collab.env")
    expect(entry.ref.volumeName).toBe("bao-env")
    expect(entry.ref.key).toBe(entry.name)
    expect(entry.ref.optional).toBe(false)
  }
  // o fileKeyRef aponta para o arquivo que o initContainer escreve
  const initEnv = Object.fromEntries(
    deployment().init.env.map((entry: Doc) => [entry.name, entry.value]),
  )
  expect(initEnv.ENV_PATH).toBe("/bao-env/collab.env")
})

test("probes do app: o caminho exato /collab/health na porta 8080", () => {
  const { app } = deployment()
  expect(app.ports).toEqual([
    { name: "http", containerPort: 8080, protocol: "TCP" },
  ])
  for (const probe of ["startupProbe", "readinessProbe", "livenessProbe"]) {
    expect(app[probe].httpGet, probe).toEqual({
      path: "/collab/health",
      port: "http",
    })
  }
  expect(app.startupProbe.failureThreshold).toBe(30)
  expect(app.startupProbe.periodSeconds).toBe(5)
  expect(app.livenessProbe.periodSeconds).toBe(30)
  // os limites seguem o modelo de recursos do EdgeR
  expect(app.resources.limits).toEqual({ cpu: "1", memory: "1Gi" })
  expect(app.resources.requests.memory).toBe("256Mi")
})

test("service: ClusterIP na 8080 selecionando o pod do hub", () => {
  const spec = docOf("service.yaml", "Service")
  expect(spec.spec.type).toBe("ClusterIP")
  expect(spec.spec.selector).toEqual({
    "app.kubernetes.io/name": "cinzel-collab",
  })
  expect(spec.spec.ports).toEqual([
    {
      name: "http",
      port: 8080,
      targetPort: 8080,
      protocol: "TCP",
    },
  ])
})

test("network policy: ingress do traefik confirmado; egress DNS, sqld e OpenBao", () => {
  const spec = docOf("network-policy.yaml", "NetworkPolicy")
  const templateLabels = docOf("deployment.yaml", "Deployment").spec.template
    .metadata.labels
  // o rótulo do template do pod é o que a sqld-ingress do EdgeR admite
  expect(templateLabels).toEqual({
    "app.kubernetes.io/name": "cinzel-collab",
  })
  expect(spec.spec.podSelector.matchLabels).toEqual(templateLabels)
  expect(spec.spec.policyTypes).toEqual(["Ingress", "Egress"])
  // ingress: namespace traefik (o embutido do k3s está desligado) +
  // rótulo do ingress confirmado no cluster
  const ingress = spec.spec.ingress[0]
  const from = ingress.from[0]
  expect(from.namespaceSelector.matchLabels).toEqual({
    "kubernetes.io/metadata.name": "traefik",
  })
  expect(from.podSelector.matchLabels).toEqual({
    "app.kubernetes.io/name": "traefik",
  })
  expect(ingress.ports).toEqual([{ protocol: "TCP", port: 8080 }])
  const egress = spec.spec.egress
  // DNS do cluster (kube-dns em kube-system, 53/UDP + 53/TCP)
  const dns = egress.find(
    (rule: Doc) =>
      rule.to?.[0]?.podSelector?.matchLabels?.["k8s-app"] === "kube-dns",
  )
  expect(dns?.to?.[0]?.namespaceSelector?.matchLabels).toEqual({
    "kubernetes.io/metadata.name": "kube-system",
  })
  expect(new Set((dns?.ports ?? []).map((p: Doc) => p.port))).toEqual(
    new Set([53]),
  )
  // sqld (Service cinzel no namespace edger, 8080; a sqld-ingress já
  // admite o rótulo do hub)
  const sqld = egress.find(
    (rule: Doc) =>
      rule.to?.[0]?.namespaceSelector?.matchLabels?.[
        "kubernetes.io/metadata.name"
      ] === "edger",
  )
  expect(sqld?.to?.[0]?.podSelector?.matchLabels).toEqual({
    "app.kubernetes.io/name": "sqld",
  })
  expect(sqld?.ports).toEqual([{ protocol: "TCP", port: 8080 }])
  // OpenBao in-cluster: namespace openbao, pods app: openbao, 8200 —
  // regra ativa (sem bloco comentado)
  const openbao = egress.find(
    (rule: Doc) =>
      rule.to?.[0]?.namespaceSelector?.matchLabels?.[
        "kubernetes.io/metadata.name"
      ] === "openbao",
  )
  expect(openbao?.to?.[0]?.podSelector?.matchLabels).toEqual({
    app: "openbao",
  })
  expect(openbao?.ports).toEqual([{ protocol: "TCP", port: 8200 }])
})

test("nenhum arquivo de deploy/collab contém CONFIRMAR", () => {
  for (const name of readdirSync(DIR)) {
    if (!statSync(join(DIR, name)).isFile()) continue
    const text = readFileSync(join(DIR, name), "utf8")
    expect(text, name).not.toMatch(/CONFIRMAR/)
  }
})

test("ingressroute: match exato /collab, prioridade 1000, tls própria", () => {
  const spec = docOf("ingressroute.yaml", "IngressRoute")
  const route = spec.spec.routes[0]
  expect(route.kind).toBe("Rule")
  // exato mais prefixo com barra: /collaborators não cai na rota
  expect(route.match).toBe(
    "Host(`cinzel.app`) && (Path(`/collab`) || PathPrefix(`/collab/`))",
  )
  // prioridade padrão do Traefik v3 = tamanho da regra em caracteres;
  // a regra do app tem 80, então 1000 ganha a disputa
  expect(route.priority).toBe(1000)
  // A rota do hub é pública somente pelo proxy Cloudflare; o middleware é
  // namespaced e deve ser ligado à regra, não apenas existir no cluster.
  expect(route.middlewares).toEqual([{ name: "cloudflare-only" }])
  expect(route.services).toEqual([{ name: "cinzel-collab", port: 8080 }])
  expect(spec.spec.entryPoints).toEqual(["websecure"])
  expect(spec.spec.tls.secretName).toBe("cinzel-collab-tls")
})

test("certificate: mesmo host, emissor letsencrypt-dns, secret coerente com a rota", () => {
  const spec = docOf("certificate.yaml", "Certificate")
  expect(spec.spec.secretName).toBe("cinzel-collab-tls")
  expect(spec.spec.dnsNames).toEqual(["cinzel.app"])
  expect(spec.spec.issuerRef).toEqual({
    kind: "ClusterIssuer",
    name: "letsencrypt-dns",
  })
  const route = docOf("ingressroute.yaml", "IngressRoute")
  expect(route.spec.tls.secretName).toBe(spec.spec.secretName)
})

test("nenhum manifest carrega valor de segredo", () => {
  const names = [...BASE, "ingressroute.yaml", "certificate.yaml"]
  for (const name of names) {
    const text = readFileSync(join(DIR, name), "utf8")
    expect(text, name).not.toMatch(/kind: Secret/)
    expect(text, name).not.toMatch(/stringData/)
    expect(text, name).not.toMatch(/Bearer /)
    expect(text, name).not.toMatch(/X-Vault-Token/)
  }
  // as únicas variáveis "sensíveis" do deployment são fileKeyRef
  const { app } = deployment()
  for (const entry of app.env) {
    if (
      ["BETTER_AUTH_SECRET", "DATABASE_URL", "DATABASE_AUTH_TOKEN"].includes(
        entry.name,
      )
    ) {
      expect(entry.value, entry.name).toBeUndefined()
      expect(entry.valueFrom?.fileKeyRef, entry.name).toBeDefined()
    }
  }
})

test("dockerfile: os dois digests do brief, build bun, health no caminho do hub", () => {
  const text = readFileSync(join(DIR, "Dockerfile"), "utf8")
  const lines = text.split("\n")
  const froms = lines.filter((line) => line.startsWith("FROM "))
  expect(froms[0]).toContain(
    "oven/bun:1.4.2-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f",
  )
  expect(froms[1]).toContain(
    "node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914",
  )
  expect(text).toContain("bun run build:collab")
  expect(text).toContain("--os=linux --cpu=x64 --libc=musl")
  expect(text).toContain('CMD ["node", "dist/collab/main.mjs"]')
  expect(text).toContain("HEALTHCHECK")
  expect(text).toContain("/collab/health")
  expect(text).toContain("EXPOSE 8080")
  expect(text).toContain("USER node")
  // Liga o pacote do GHCR ao repositório.
  expect(text).toContain(
    "LABEL org.opencontainers.image.source=https://github.com/zommehq/cinzel",
  )
})

test("workflow da imagem: docker do runner, build e push GHCR, token pelo login, proteção de main", () => {
  const text = readFileSync(
    join(ROOT, ".github", "workflows", "collab-image.yml"),
    "utf8",
  )
  const workflow = parseAllDocuments(text)[0]?.toJSON()
  const job = workflow?.jobs?.build
  // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
  expect(job["runs-on"]).toBe("${{ vars.CI_RUNNER || 'ubuntu-24.04' }}")
  // Proteção contra dispatch acidental; quem edita o workflow pode removê-la.
  expect(job.if).toBe("github.ref == 'refs/heads/main'")
  // Nunca em PR: só push em main e workflow_dispatch.
  expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"])
  // Permissões: só leitura no topo; packages: write só no job que publica.
  expect(workflow.permissions).toEqual({ contents: "read" })
  expect(job.permissions).toEqual({
    contents: "read",
    packages: "write",
  })
  // Push só em main e só no que entra na imagem.
  expect(workflow.on.push).toEqual({
    branches: ["main"],
    paths: [
      ".dockerignore",
      ".github/workflows/collab-image.yml",
      "bun.lock",
      "deploy/collab/Dockerfile",
      "deploy/collab/bao-init.mjs",
      "package.json",
      "public/**",
      "src/**",
      "tsconfig.json",
      "vite.config.collab.ts",
    ],
  })

  // As quatro actions são fixadas por SHA.
  const uses = job.steps.flatMap((step: { uses?: string }) =>
    step.uses ? [step.uses] : [],
  )
  expect(uses).toEqual([
    "actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "docker/setup-buildx-action@b5ca514318bd6ebac0fb2aedd5d36ec1b5c232a2",
    "docker/login-action@184bdaa0721073962dff0199f1fb9940f07167d1",
    "docker/build-push-action@601a80b39c9405e50806ae38af30926f9d957c47",
  ])
  for (const pin of uses) {
    expect(pin).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/)
  }
  expect(job.steps[0].with).toEqual({ "persist-credentials": false })

  // Build e push na mesma imagem, amd64, sem cache fora do checkout.
  const build = job.steps.find(
    (step: { uses?: string }) =>
      step.uses ===
      "docker/build-push-action@601a80b39c9405e50806ae38af30926f9d957c47",
  )
  expect(build).toBeDefined()
  expect(build.id).toBe("image")
  expect(build.with).toEqual({
    context: ".",
    file: "deploy/collab/Dockerfile",
    platforms: "linux/amd64",
    push: true,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
    tags: "ghcr.io/zommehq/cinzel-collab:${{ github.sha }}",
  })
  expect(JSON.stringify(build.with)).not.toMatch(
    /cache-from|cache-to|--no-cache|buildctl|BUILDKIT/i,
  )

  // Login no GHCR com o GITHUB_TOKEN, por env/with — nunca em argv.
  const login = job.steps.find(
    (step: { uses?: string }) =>
      step.uses ===
      "docker/login-action@184bdaa0721073962dff0199f1fb9940f07167d1",
  )
  expect(login).toBeDefined()
  expect(login.with).toEqual({
    registry: "ghcr.io",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
    username: "${{ github.actor }}",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
    password: "${{ secrets.GITHUB_TOKEN }}",
  })
  // O único segredo do workflow é o GITHUB_TOKEN do login.
  const secretMatches = text.match(/secrets\.[A-Za-z_]+/g) ?? []
  expect(secretMatches).toEqual(["secrets.GITHUB_TOKEN"])
  expect(text).not.toMatch(/mTLS|buildctl|tlscacert/i)
  expect(text).not.toMatch(/sem TLS/i)

  // O digest sai no step summary; o token nunca entra em nenhum run.
  for (const step of job.steps as { run?: string; env?: Doc }[]) {
    expect(step.run ?? "").not.toContain("${{")
  }
  const summary = job.steps.find(
    (step: { name?: string }) => step.name === "Digest no step summary",
  )
  expect(summary).toBeDefined()
  expect(summary.env).toEqual({
    // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
    TAG: "${{ github.sha }}",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: expressão literal do GitHub Actions
    DIGEST: "${{ steps.image.outputs.digest }}",
  })
  expect(summary.run).toContain('if [ -z "$digest" ]; then')
  expect(summary.run).toContain("docker buildx imagetools inspect")
  expect(summary.run).toContain('>> "$GITHUB_STEP_SUMMARY"')
})
test(".dockerignore lista os diretórios locais de agentes e estado", () => {
  const text = readFileSync(join(ROOT, ".dockerignore"), "utf8")
  const entries = new Set(text.split("\n").map((line) => line.trim()))
  for (const entry of [
    ".soho",
    ".worktrees",
    ".claude",
    ".codex",
    ".cursor",
    ".grok",
    ".pi",
    ".herdr-agents",
    ".agents",
  ]) {
    expect(entries, entry).toContain(entry)
  }
})
