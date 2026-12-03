import { existsSync, readFileSync } from "node:fs"
import { expect, test } from "vitest"
import { parse as parseYaml } from "yaml"
import { ApprovedSecretNames } from "./lib/edger-manifest"

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
}

// Mutation captured: admission drift (queue size, process count or wait deadline)
// must fail the manifest contract — the public replay proved the 1s deadline short.
// Top-level keys are read line-wise (the installer itself processes the template
// line by line), so the contract needs no YAML dependency or subprocess.
test("the worker manifest declares finite admission (queue 32 / 2 processes / 5s deadline)", () => {
  const worker = read("edger/manifest.yaml")
  const topLevel = (key: string) =>
    worker.match(new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m"))?.[1]
  expect(topLevel("queueLimit")).toBe("32")
  expect(topLevel("maxProcesses")).toBe("2")
  expect(topLevel("queueTimeout")).toBe('"5s"')
  expect(topLevel("basePath")).toBe('"/"')
  // Mutation captured: dropping the stream cap or the warmup path must fail.
  expect(topLevel("streamTimeout")).toBe('"120s"')
  expect(worker).toMatch(/^warmup:\n {2}path: \/sign-in\n/m)
  expect(
    worker
      .match(/^allowNet:\n((?: {2}- .+\n)+)/m)?.[1]
      .trimEnd()
      .split("\n")
      .map((line) => line.trim()),
  ).toEqual([
    "- cinzel.edger.svc.cluster.local:8080",
    "- api.cloudflare.com:443",
    "- ai-gateway.vercel.sh:443",
    "- 1427e570ac9806fcc2626c20e0d38b3d.r2.cloudflarestorage.com:443",
  ])
})

// Mutation captured: a worker renamed back or pointing at the retired host must fail.
// The route, certificate, sqld and backup live in namespace `edger`, managed by the
// EdgeR orchestrator; their old manifests left `deploy/k8s/` (git history at 9a5093e).
test("the worker manifest serves Cinzel without the retired host", () => {
  const worker = read("edger/manifest.yaml")
  expect(worker).toContain("name: cinzel")
  expect(worker).toContain('APP_URL: ""')
  // The retired private host (the old planner host) must never come back;
  // the generic pattern keeps the private hostname out of the public tree.
  expect(worker).not.toContain("planner")
})

// Mutation captured: a client with another server name, URL or env key, or one that
// brings back cinzel-local, must fail.
const PUBLIC_SERVERS = ["playwright", "cloudflare-docs", "bun"]

// The versioned `.mcp.json` is the single public client surface: it carries
// exactly the public documentation servers, with no operator-private server
// and no local CI server.
test("the versioned MCP client exposes only the public servers", () => {
  const configuration = JSON.parse(read(".mcp.json"))
  expect(Object.keys(configuration.mcpServers).sort()).toEqual(
    [...PUBLIC_SERVERS].sort(),
  )
  expect(configuration.mcpServers["cinzel-local"]).toBeUndefined()
  expect(configuration.mcpServers["cinzel-dja"]).toBeUndefined()
  expect(configuration.mcpServers["cinzel-zom"]).toBeUndefined()
})

// Local-only client configs (agent/editor configuration, untracked since the
// public-tree export): every one of the four known configs that exists on
// disk is checked on its own — a file that is absent never skips the rest.
// In a public clone none is present, so the test is skipped and the reason
// shows in the skip line.
const LOCAL_JSON_PATHS = [".cursor/mcp.json", ".pi/mcp.json"]
const TOML_FORMATS: Array<
  [string, (name: string, variable: string) => string]
> = [
  [
    ".grok/config.toml",
    (name, variable) =>
      `[mcp_servers.${name}]\nurl = "https://cinzel.app/mcp"\nheaders = { Authorization = "Bearer \${${variable}}" }`,
  ],
  [
    ".codex/config.toml",
    (name, variable) =>
      `[mcp_servers.${name}]\nurl = "https://cinzel.app/mcp"\nbearer_token_env_var = "${variable}"`,
  ],
]

const noLocalConfigs = [
  ...LOCAL_JSON_PATHS,
  ...TOML_FORMATS.map(([path]) => path),
].every((path) => !existsSync(new URL(`../${path}`, import.meta.url)))
if (noLocalConfigs) {
  // A public clone has no local configs to check — say so in the standard
  // output (the reporter swallows console.log).
  process.stdout.write(
    "cinzel-manifests: no local-only MCP client configs on disk — their assertions are skipped\n",
  )
}

test.skipIf(noLocalConfigs)(
  noLocalConfigs
    ? "the local MCP clients expose the same production servers and credential names — skipped: no local-only client configs on disk (public clone)"
    : "the local MCP clients expose the same production servers and credential names",
  () => {
    const servers = {
      "cinzel-dja": "CINZEL_DJA_API_KEY",
      "cinzel-zom": "CINZEL_ZOM_API_KEY",
    }
    for (const path of LOCAL_JSON_PATHS) {
      if (!existsSync(new URL(`../${path}`, import.meta.url))) continue
      const configuration = JSON.parse(read(path))
      expect(configuration.mcpServers["cinzel-local"]).toBeUndefined()
      for (const [name, variable] of Object.entries(servers)) {
        expect(configuration.mcpServers[name]?.url).toBe(
          "https://cinzel.app/mcp",
        )
        expect(configuration.mcpServers[name]?.headers?.Authorization).toBe(
          `Bearer \${${variable}}`,
        )
      }
    }
    for (const [path, format] of TOML_FORMATS) {
      if (!existsSync(new URL(`../${path}`, import.meta.url))) continue
      const text = read(path)
      for (const [name, variable] of Object.entries(servers)) {
        expect(text).toContain(format(name, variable))
      }
      expect(text).not.toContain("cinzel-local")
      expect(text).not.toContain("http_headers_helper")
    }
  },
)

// CIN-89: COLLAB_ENABLED is optional and non-secret: the template ships
// the empty placeholder, never a secret.
test("the worker manifest ships COLLAB_ENABLED as an empty, non-secret option", () => {
  const worker = read("edger/manifest.yaml")
  expect(worker).toContain('  COLLAB_ENABLED: ""')
  expect(worker).not.toMatch(/^ {2}- COLLAB_ENABLED\n/m)
})

test("the worker declares seven vault names and never duplicates them in env", () => {
  const worker = read("edger/manifest.yaml")
  expect(
    worker
      .match(/^secrets:\n((?: {2}- .+\n)+)/m)?.[1]
      .trim()
      .split("\n")
      .map((line) => line.trim().slice(2)),
  ).toEqual(ApprovedSecretNames)
  for (const name of ApprovedSecretNames) {
    expect(worker).not.toMatch(new RegExp(`^  ${name}:`, "m"))
  }
  expect(worker).toContain('  DATABASE_URL: ""')
  expect(worker).toContain('  CLOUDFLARE_ACCOUNT_ID: ""')
  expect(worker).toMatch(/^ {2}AI_TRANSCRIPTION_MODELS: ""$/m)
})

// CIN-119: public options, vault credentials and the hourly internal collector.
test("attachment blob options stay out of secret env and GC runs hourly", () => {
  const worker = read("edger/manifest.yaml")
  for (const name of [
    "ATTACHMENTS_S3_ENDPOINT",
    "ATTACHMENTS_S3_BUCKET",
    "ATTACHMENTS_S3_REGION",
  ])
    expect(worker).toContain(`  ${name}: ""`)
  for (const name of [
    "ATTACHMENTS_S3_ACCESS_KEY_ID",
    "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
  ])
    expect(ApprovedSecretNames).toContain(name)
  expect(worker).toContain(
    '  - schedule: "@every 1h"\n    path: /_internal/attachments/gc\n    method: POST',
  )
})

// CIN-133: the pending-decision scan must be scheduled, or the overdue
// project-update reminders never reach the queue. It is the hourly POST to
// the internal scan route, alongside the attachment GC.
test("the pending-decision scan runs hourly on the internal route", () => {
  const worker = read("edger/manifest.yaml")
  expect(worker).toContain(
    '  - schedule: "@every 1h"\n    path: /_internal/pending-decisions/scan\n    method: POST',
  )
})

// CIN-76 (F4): the tuple itself, not just "a telegram entry exists". The Node
// timer pins 15 s in `telegram-cron.test.ts`; the tick's queue budget assumes
// the 15 s cadence and the 30 s route ceiling, so a schedule, method or route
// edited on only one side must fail here (mutation captured: retiming this
// stanza to 20 s alone left every manifest test green before the pin).
test("the Telegram tick runs every 15 s as a POST on the internal route", () => {
  const worker = read("edger/manifest.yaml")
  expect(worker).toContain(
    '  - schedule: "@every 15s"\n    path: /_internal/telegram/tick\n    method: POST',
  )
})

// CIN-139 (mutation captured before the stanza existed: with no GitHub entry
// in the template this assertion was red, and removing or re-routing the
// stanza later fails it the same way). The tuple itself, like the Telegram
// pin above: the refresh cadence is the same 15 s the Node scheduler pins in
// `src/server/github-pr-cron.test.ts`, so the schedule, the method or the
// route edited on one side alone must fail here. The cron route stays one
// entry per path: every window calls the same tick. Declaring the cron
// grants no egress — the vault pair and api.github.com:443 follow the
// public App id in `edger:install`, and the unconfigured handler answers
// `off` without opening the database or the network (the wrapper's own
// suite proves that part).
test("the GitHub PR tick runs every 15 s as a POST on the internal route", () => {
  const worker = read("edger/manifest.yaml")
  expect(worker).toContain(
    '  - schedule: "@every 15s"\n    path: /_internal/github-pr/tick\n    method: POST',
  )
  // F3 (review cin139runtime-rev): parse the template, take every cron
  // entry on the GitHub path and compare the whole list with the single
  // expected tuple. Counting only the exact-tuple spelling let a second
  // entry on the same path survive with another method or cadence; the
  // parsed selection fails on any duplicate, whatever it says.
  const cron = (parseYaml(worker) as { cron: unknown }).cron
  expect(Array.isArray(cron)).toBe(true)
  const github = (cron as Array<Record<string, unknown>>).filter(
    (entry) => entry.path === "/_internal/github-pr/tick",
  )
  expect(github).toEqual([
    {
      schedule: "@every 15s",
      path: "/_internal/github-pr/tick",
      method: "POST",
    },
  ])
})

// CIN-139: the canonical template ships GitHub off. The public App id is the
// only configuration signal and reaches `env:` through the installer; the
// private key and the bindings join `secrets:` only when the id is set, and
// the api.github.com grant follows the same condition. The tick stanza is
// declared (it answers `off` unconfigured), so the rule is checked on the
// declaration lines, not on prose: a template edit that pre-declares any of
// them ships the egress or the vault material even on installs without a
// GitHub App.
test("the worker manifest ships GitHub off: no id, no vault name, no grant", () => {
  const worker = read("edger/manifest.yaml")
  // `env:` keys, `secrets:` entries and `allowNet:` items only — comments
  // may name the settings (the tick stanza does).
  expect(worker).not.toMatch(/^ {2}GITHUB_APP_[A-Z_]+:/m)
  expect(worker).not.toMatch(/^ {2}- GITHUB_APP_[A-Z_]+[ \t]*$/m)
  expect(worker).not.toMatch(/^ {2}- ["']?api\.github\.com:443/m)
})

// Mutation captured: the versioned allowNet carries the maintainers' own database
// and attachment hosts, and edger:install never rewrites allowNet. A self-hosting
// guide that stops telling the hoster to replace them leaves the hoster's worker
// unable to reach its own database and object store.
test("the self-hosting guides tell the hoster to replace the maintainers' allowNet hosts", () => {
  for (const path of [
    "deploy/edger/README.md",
    "docs/developers/06-operacao-e-deploy.adoc",
  ]) {
    const paragraph = read(path)
      .split(/\n\s*\n/)
      .find((block) => block.includes("`allowNet` versionado"))
    expect(paragraph, path).toBeDefined()
    expect(paragraph, path).toMatch(/`edger:install` não (troca|os troca)/)
    expect(paragraph, path).toContain("`DATABASE_URL`")
    expect(paragraph, path).toContain("`ATTACHMENTS_S3_ENDPOINT`")
  }
})

// Mutation captured: the local-environment guide must name the workspace the dev
// seed actually creates, not an older (private) name.
test("the local-environment guide names the workspace the dev seed creates", () => {
  const name = read("scripts/seed-dev.ts").match(
    /const workspaceName = "([^"]+)"/,
  )?.[1]
  expect(name).toBeDefined()
  expect(read("docs/developers/05-ambiente-local.adoc")).toContain(
    `workspace "${name}"`,
  )
})
