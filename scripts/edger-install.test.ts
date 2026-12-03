import { spawn, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test, vi } from "vitest"
import { parse as parseYaml } from "yaml"
import {
  assertSemver,
  collectInstallEnv,
  createInstallPackage,
  fillManifest,
  installEdger,
  parseInstallArgs,
  readRootKey,
} from "./edger-install"

import { buildChildEnv } from "./lib/child-env"
import { fillLocalManifest } from "./lib/edger-local-manifest"
import {
  ApprovedSecretNames,
  assertManifestSecrets,
  assertNoSecretEnvCollision,
  BridgeSecretName,
  GithubBindingsSecretName,
  GithubPrivateKeySecretName,
  manifestSecretNames,
  TelegramSecretName,
} from "./lib/edger-manifest"
import { redactSecrets } from "./lib/redact"

const root = fileURLToPath(new URL("..", import.meta.url))
const secret = "ba-secret-0123456789abcdef0123456789abcd"
const rootKey = "root-key-0123456789abcdef0123456789abcd"
const databaseUrl = "libsql://db.cinzel.test/secret-database"
const token = "db-token-should-never-print-xyz"
const appUrl = "https://cinzel.app"
const cfAccount = "cf-account-should-never-print-xyz"
const cfEmailToken = "cf-email-token-should-never-print-xyz"
const email = "cinzel-notify@example.com"
const mcp = "mcp-key-should-not-enter-manifest"
const opencodeKey = "opencode-zen-test-key-secret"
const envName = "env-production-marker"
// CIN-76: a bot token the operator environment happens to carry; it must
// never enable the feature, enter the package or reach any log.
const botToken = "tg-token-should-never-print-xyz"
// CIN-139: synthetic vault material (a PKCS#8-shaped key with line breaks
// and a bindings JSON) the operator environment happens to carry. Neither
// enables the feature, and neither may enter the package, a subprocess or
// any log.
const githubKey =
  "-----BEGIN PRIVATE KEY-----\nZm9yZ2VkLXN5bnRoZXRpYy1wa2NzOC1rZXk=\n-----END PRIVATE KEY-----"
const githubBindings =
  '[{"workspaceId":"0f5f6c9e-2c9b-4d4e-9b7a-1f0e2d3c4b5a","installationId":"42","repositories":[{"id":"84","fullName":"zommehq/private-repo-fixture"}]}]'
const secrets = [
  secret,
  rootKey,
  databaseUrl,
  token,
  appUrl,
  cfAccount,
  cfEmailToken,
  email,
  mcp,
  opencodeKey,
  envName,
  botToken,
  githubKey,
  githubBindings,
]

const ADMIN_SCRIPT = `const configPath = process.argv[2]
const config = JSON.parse(await Bun.file(configPath).text())
const slash = configPath.lastIndexOf("/")
const dir = configPath.slice(0, slash)
let next = 0
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const id = String(next)
    next += 1
    const url = new URL(req.url)
    const bytes = new Uint8Array(await req.arrayBuffer())
    await Bun.write(dir + "/body-" + id + ".bin", bytes)
    const meta = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      authorization: req.headers.get("authorization") ?? "",
      contentType: req.headers.get("content-type"),
      origin: req.headers.get("origin"),
    }
    await Bun.write(dir + "/meta-" + id + ".json", JSON.stringify(meta))
    const header = req.headers.get("authorization") ?? ""
    if (header !== "Bearer " + config.rootKey) {
      return new Response("unauthorized", { status: 401 })
    }
    if (config.delayMs) await Bun.sleep(config.delayMs)
    if (url.pathname.endsWith("/promote")) {
      return new Response(config.promoteBody, {
        status: config.promoteStatus,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(config.installBody, {
      status: config.installStatus,
      headers: { "content-type": "application/json" },
    })
  },
})
await Bun.write(dir + "/port", String(server.port))
`

const UNZIP_SCRIPT = `const proc = Bun.spawn(
  ["unzip", "-p", process.argv[2], process.argv[3]],
  { stdout: "pipe", stderr: "pipe" },
)
const code = await proc.exited
const stdout = await new Response(proc.stdout).text()
if (code !== 0) {
  const stderr = await new Response(proc.stderr).text()
  console.error(stderr)
  process.exit(code === null ? 1 : code)
}
process.stdout.write(stdout)
`

interface CapturedRequest {
  authorization: string
  body: Buffer
  contentType: string | null
  method: string
  origin: string | null
  pathname: string
  search: string
}

interface FakeAdmin {
  baseUrl: string
  requests: () => CapturedRequest[]
  stop: () => Promise<void>
}

function expectClean(text: string): void {
  for (const value of secrets) expect(text).not.toContain(value)
}

function installEnv(): Record<string, string> {
  return {
    APP_URL: appUrl,
    AUTH_EMAIL_FROM: email,
    BETTER_AUTH_SECRET: secret,
    CLOUDFLARE_ACCOUNT_ID: cfAccount,
    CLOUDFLARE_EMAIL_API_TOKEN: cfEmailToken,
    DATABASE_AUTH_TOKEN: token,
    DATABASE_URL: databaseUrl,
    ENV: envName,
    OPENCODE_CINZEL_API_KEY: opencodeKey,
    AI_BASE_URL: "https://opencode.ai/zen/v1",
    AI_MODEL: "gpt-6-luna",
    AI_TRANSCRIPTION_MODEL: "parakeet-tdt-0.6b-v3",
    AI_API: "responses",
    AI_PROVIDER: "",
    CINZEL_MCP_API_KEY: mcp,
    ROOT_API_KEY: rootKey,
    TRUSTED_ORIGINS: "   ",
    TELEGRAM_BOT_TOKEN: botToken,
    GITHUB_APP_PRIVATE_KEY: githubKey,
    GITHUB_APP_BINDINGS: githubBindings,
  }
}

function writeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-fixture-"))
  writeFileSync(
    join(dir, "manifest.yaml"),
    readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
  )
  writeFileSync(join(dir, "deno.json"), "{}\n")
  return dir
}

function unzipEntry(zipPath: string, entry: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-unzip-"))
  try {
    const script = join(dir, "unzip.js")
    writeFileSync(script, `${UNZIP_SCRIPT}\n`)
    const result = spawnSync("bun", [script, zipPath, entry], {
      encoding: "utf8",
    })
    if (result.status !== 0) {
      throw new Error(result.stderr || "unzip failed")
    }
    return result.stdout
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function isCaptured(value: unknown): value is Omit<CapturedRequest, "body"> {
  if (!value || typeof value !== "object") return false
  const record = value as Record<string, unknown>
  return (
    typeof record.method === "string" &&
    typeof record.pathname === "string" &&
    typeof record.search === "string" &&
    typeof record.authorization === "string" &&
    (record.contentType === null || typeof record.contentType === "string") &&
    (record.origin === null || typeof record.origin === "string")
  )
}

async function startFakeAdmin(options: {
  delayMs?: number
  installBody: string
  installStatus: number
  promoteBody?: string
  promoteStatus?: number
}): Promise<FakeAdmin> {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-admin-"))
  chmodSync(dir, 0o700)
  const scriptPath = join(dir, "admin.js")
  const configPath = join(dir, "config.json")
  writeFileSync(scriptPath, `${ADMIN_SCRIPT}\n`)
  writeFileSync(
    configPath,
    `${JSON.stringify({
      delayMs: options.delayMs ?? 0,
      installBody: options.installBody,
      installStatus: options.installStatus,
      promoteBody: options.promoteBody ?? "",
      promoteStatus: options.promoteStatus ?? 200,
      rootKey,
    })}\n`,
    { mode: 0o600 },
  )
  const child = spawn("bun", [scriptPath, configPath], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr?.setEncoding("utf8")
  child.stderr?.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`.slice(-4000)
  })
  let exited = false
  child.once("exit", () => {
    exited = true
  })
  const stop = async () => {
    if (child.exitCode === null && !exited) {
      child.kill("SIGTERM")
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL")
          resolve()
        }, 1000)
        child.once("exit", () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const port = await waitForPort(join(dir, "port"), () => exited, stderrOf)
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      requests: () => readCaptured(dir),
      stop,
    }
  } catch (error) {
    await stop()
    throw error
  }

  function stderrOf(): string {
    return stderr.split(rootKey).join("[redacted]")
  }
}

function waitForPort(
  portFile: string,
  hasExited: () => boolean,
  stderrOf: () => string,
): Promise<number> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (hasExited()) {
        reject(new Error(`fake admin exited: ${stderrOf()}`))
        return
      }
      if (exists(portFile)) {
        const text = readFileSync(portFile, "utf8").trim()
        if (/^\d+$/.test(text)) {
          resolve(Number(text))
          return
        }
      }
      if (Date.now() - started > 5000) {
        reject(new Error(`fake admin did not listen: ${stderrOf()}`))
        return
      }
      setTimeout(tick, 25)
    }
    tick()
  })
}

function exists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function readCaptured(dir: string): CapturedRequest[] {
  if (!exists(dir)) return []
  const names = readdirSync(dir)
    .filter((name) => /^meta-\d+\.json$/.test(name))
    .sort(
      (left, right) => Number(left.slice(5, -5)) - Number(right.slice(5, -5)),
    )
  return names.map((name) => {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"))
    if (!isCaptured(parsed)) throw new Error("bad admin capture")
    const id = name.slice(5, -5)
    return { ...parsed, body: readFileSync(join(dir, `body-${id}.bin`)) }
  })
}

async function capture(
  run: () => Promise<void>,
): Promise<{ error?: unknown; logs: string }> {
  const lines: string[] = []
  const log = console.log
  const error = console.error
  const write = (...args: unknown[]) => {
    lines.push(args.map((item) => String(item)).join(" "))
  }
  console.log = write
  console.error = write
  try {
    await run()
    return { logs: lines.join("\n") }
  } catch (caught) {
    return { error: caught, logs: lines.join("\n") }
  } finally {
    console.log = log
    console.error = error
  }
}

describe("edger-install", () => {
  test("preserves vault declarations without serializing any secret value", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const names = manifestSecretNames(template)
    const values = new Map(Object.entries(installEnv()))
    for (const [index, name] of names.entries())
      values.set(name, `fixture-vault-value-${index}`)
    const filled = fillManifest(template, null, "1.2.3", values)
    expect(manifestSecretNames(filled)).toEqual(names)
    for (const [index, name] of names.entries()) {
      expect(filled).not.toContain(`fixture-vault-value-${index}`)
      expect(filled).not.toMatch(new RegExp(`^  ${name}:`, "m"))
      expect(
        redactSecrets(`fixture-vault-value-${index}`, {
          [name]: `fixture-vault-value-${index}`,
        }),
      ).toBe("[redacted]")
    }
  })

  test("installs without any vault values even on a staged path", async () => {
    const admin = await startFakeAdmin({
      installBody: "{}",
      installStatus: 201,
    })
    const fixture = writeFixture()
    try {
      const env = installEnv()
      const names = manifestSecretNames(
        readFileSync(join(fixture, "manifest.yaml"), "utf8"),
      )
      for (const name of names) delete env[name]
      const result = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env,
          host: null,
          noPromote: true,
          rootKey,
          staged: true,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(result.error).toBeUndefined()
      expect(admin.requests()).toHaveLength(1)
      const request = admin.requests()[0]
      if (!request) throw new Error("missing install request")
      expect(request.search).toBe("?staged=true")
      const zip = join(fixture, "uploaded.zip")
      writeFileSync(zip, request.body)
      expect(manifestSecretNames(unzipEntry(zip, "manifest.yaml"))).toEqual(
        names,
      )
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 20_000)

  test.each(ApprovedSecretNames)(
    "rejects approved env name %s without relying on declarations",
    (name) => {
      expect(() =>
        assertNoSecretEnvCollision(
          `env:\n  "${name}": "fixture-collision-value"\n`,
        ),
      ).toThrow(`manifest secret ${name} must not also appear in env`)
    },
  )

  test("rejects BOM and every unsupported control character before parsing", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const codes = [
      ...Array.from({ length: 32 }, (_, index) => index),
      ...Array.from({ length: 33 }, (_, index) => index + 0x7f),
      0xfeff,
    ].filter((code) => code !== 0x09 && code !== 0x0a)
    for (const code of codes) {
      expect(
        () =>
          manifestSecretNames(
            `# fixture${String.fromCharCode(code)}comment\n${template}`,
          ),
        `U+${code.toString(16)}`,
      ).toThrow(/BOM or unsupported control/)
    }
    expect(manifestSecretNames(template.replaceAll("\n", "\r\n"))).toEqual(
      ApprovedSecretNames,
    )
    expect(manifestSecretNames(`# fixture\tcomment\n${template}`)).toEqual(
      ApprovedSecretNames,
    )
  })

  test.each([false, true])(
    "rejects BOM secret collision before transport (staged=%s)",
    async (staged) => {
      const fixture = writeFixture()
      const transport = vi.fn(async () => new Response("{}", { status: 201 }))
      vi.stubGlobal("fetch", transport)
      try {
        const path = join(fixture, "manifest.yaml")
        const template = readFileSync(path, "utf8")
        const declarations = template.match(/^secrets:\n(?: {2}- .*\n)+/m)?.[0]
        if (!declarations) throw new Error("missing fixture declarations")
        const reordered = declarations + template.replace(declarations, "")
        writeFileSync(
          path,
          "\uFEFF" +
            reordered.replace(
              "env:\n",
              'env:\n  "AI_GATEWAY_API_KEY": "fixture-collision-value"\n',
            ),
        )
        const result = await capture(() =>
          installEdger({
            artifactDir: fixture,
            build: false,
            env: installEnv(),
            host: null,
            rootKey,
            staged,
            noPromote: staged,
            url: "http://127.0.0.1:19080",
            version: "1.2.3",
          }),
        )
        expect(transport.mock.calls).toHaveLength(0)
        expect(String(result.error)).toMatch(/manifest/)
        expect(String(result.error)).not.toContain("fixture-collision-value")
      } finally {
        vi.unstubAllGlobals()
        rmSync(fixture, { recursive: true, force: true })
      }
    },
  )

  test.each([false, true])(
    "rejects incomplete or repeated declarations before packaging or transport (staged=%s)",
    async (staged) => {
      const fixture = writeFixture()
      const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-refusal-"))
      const transport = vi.fn(async () => new Response("{}", { status: 201 }))
      vi.stubGlobal("fetch", transport)
      try {
        const path = join(fixture, "manifest.yaml")
        const template = readFileSync(path, "utf8")
        const names = manifestSecretNames(template)
        const cases = [
          {
            label: "legacy",
            template: template.replace(/^secrets:\n(?: {2}- .*\n)+/m, ""),
          },
          ...names.map((name) => ({
            label: name,
            template: template.replace(`  - ${name}\n`, ""),
          })),
          {
            label: "duplicate",
            template: template.replace(
              "secrets:\n",
              `secrets:\n  - ${names[0]}\n`,
            ),
          },
          {
            label: "duplicate-block",
            template: template.replace("env:\n", "secrets:\nenv:\n"),
          },
          {
            label: "extra",
            template: template.replace(
              "secrets:\n",
              "secrets:\n  - UNAPPROVED_NAME\n",
            ),
          },
          // A Unicode space after a name is part of the YAML scalar, so the
          // serialized set would differ from the approved one.
          ...["\u2028", "\u2029", "\u00a0"].map((suffix) => ({
            label: `unicode-suffix-${suffix.codePointAt(0)?.toString(16)}`,
            template: template.replace(
              `  - ${names[0]}\n`,
              `  - ${names[0]}${suffix}\n`,
            ),
          })),
        ]
        for (const item of cases) {
          transport.mockClear()
          writeFileSync(path, item.template)
          const result = await capture(() =>
            installEdger({
              artifactDir: fixture,
              build: false,
              env: installEnv(),
              host: null,
              rootKey,
              staged,
              noPromote: staged,
              tempParent: scratch,
              url: "http://127.0.0.1:19080",
              version: "1.2.3",
            }),
          )
          expect.soft(transport.mock.calls, item.label).toHaveLength(0)
          expect
            .soft(String(result.error), item.label)
            .toMatch(/manifest secret/)
          expect.soft(readdirSync(scratch), item.label).toEqual([])
        }
      } finally {
        vi.unstubAllGlobals()
        rmSync(fixture, { recursive: true, force: true })
        rmSync(scratch, { recursive: true, force: true })
      }
    },
  )

  test.each([
    '  BETTER_AUTH_SECRET: ""',
    '  DATABASE_AUTH_TOKEN: ""',
    '  CLOUDFLARE_EMAIL_API_TOKEN: ""',
    '  AI_GATEWAY_API_KEY: ""',
    '  "BETTER_AUTH_SECRET": "fixture-collision-value"',
    "  'AI_GATEWAY_API_KEY': ''",
    '  CINZEL_ROOT_TOKEN: "fixture-collision-value"',
  ])(
    "rejects a forged collision before contacting admin: %s",
    async (collision) => {
      const admin = await startFakeAdmin({
        installBody: "{}",
        installStatus: 201,
      })
      const fixture = writeFixture()
      try {
        const path = join(fixture, "manifest.yaml")
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace("env:\n", `env:\n${collision}\n`),
        )
        const result = await capture(() =>
          installEdger({
            artifactDir: fixture,
            build: false,
            env: installEnv(),
            host: null,
            rootKey,
            staged: true,
            url: admin.baseUrl,
            version: "1.2.3",
          }),
        )
        expect(String(result.error)).toMatch(/must not also appear in env/)
        expect(String(result.error)).not.toContain("fixture-collision-value")
        expect(admin.requests()).toEqual([])
      } finally {
        await admin.stop()
        rmSync(fixture, { recursive: true, force: true })
      }
    },
    20_000,
  )

  test.each([
    ["env:\n", 'env: { BETTER_AUTH_SECRET: "" }\n'],
    ["secrets:\n", "secrets: [BETTER_AUTH_SECRET]\n"],
    ["env:\n", '"env":\n'],
  ])("fails closed on unsupported template syntax %s", (from, to) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace(from, to)
    expect(() =>
      fillManifest(template, null, "1.2.3", collectInstallEnv(installEnv())),
    ).toThrow(/manifest/)
  })

  test("the dedicated local path moves vault names into env with escaped values", () => {
    const envValues = new Map(
      Object.entries({
        ...installEnv(),
        ENV: "local",
        DATABASE_URL: "http://127.0.0.1:8081",
        CINZEL_ROOT_TOKEN: 'fixture-"quoted"-value\nnext',
      }),
    )
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const local = fillLocalManifest({
      adminUrl: "http://127.0.0.1:19080",
      envValues,
      host: "cinzel.localhost",
      template,
    })
    expect(local).not.toContain("secrets:")
    // DJA-612: local development delivers by direct fetch; the egress
    // block (and its comment run) is cut like the secrets block.
    expect(local).not.toContain("egress:")
    expect(local).toContain(`BETTER_AUTH_SECRET: "${secret}"`)
    expect(local).toContain(
      'CINZEL_ROOT_TOKEN: "fixture-\\"quoted\\"-value\\nnext"',
    )
    expect(local).toContain('hosts:\n  - "cinzel.localhost"')
    expect(local).toContain('DATABASE_URL: "http://127.0.0.1:8081"')
    for (const name of manifestSecretNames(template))
      expect(local).toMatch(new RegExp(`^  ${name}:`, "m"))
    const production = fillManifest(template, null, "1.2.3", envValues)
    expect(production).not.toContain(secret)
    expect(manifestSecretNames(production)).toEqual(ApprovedSecretNames)
  })

  test.each([
    ["http://127.0.0.1:8081", "127.0.0.1:8081"],
    ["http://localhost:18443/", "localhost:18443"],
    ["http://127.0.0.1", "127.0.0.1:80"],
    ["http://localhost:80/", "localhost:80"],
  ])(
    "local database grants only the exact destination %s",
    (database, target) => {
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const local = fillLocalManifest({
        adminUrl: "http://127.0.0.1:19080",
        envValues: new Map(
          Object.entries({
            ...installEnv(),
            ENV: "local",
            DATABASE_URL: database,
          }),
        ),
        host: "cinzel.localhost",
        template,
      })
      expect(local).toContain(`allowNet:\n  - "${target}"\n`)
      expect(local).toContain("  - cinzel.edger.svc.cluster.local:8080")
      expect(local).not.toMatch(
        /^\s*-\s*["']?(?:localhost|127\.0\.0\.1)["']?\s*$/m,
      )
      expect(readFileSync(join(root, "edger/manifest.yaml"), "utf8")).toBe(
        template,
      )
      const production = fillManifest(
        template,
        null,
        "1.2.3",
        collectInstallEnv(installEnv()),
      )
      expect(production).toContain(`DATABASE_URL: "${databaseUrl}"`)
      expect(production).not.toContain(target)
    },
  )

  test.each([
    "127.0.0.1:8081",
    '"127.0.0.1:8081"',
    "'127.0.0.1:8081' # existing",
  ])("local database does not duplicate an existing permission %s", (entry) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("allowNet:\n", `allowNet:\n  - ${entry}\n`)
    const local = fillLocalManifest({
      adminUrl: "http://127.0.0.1:19080",
      envValues: new Map(
        Object.entries({
          ...installEnv(),
          ENV: "local",
          DATABASE_URL: "http://127.0.0.1:8081",
        }),
      ),
      host: "cinzel.localhost",
      template,
    })
    const block = local.split("allowNet:\n")[1]?.split(/^\S/m)[0] ?? ""
    expect(block.match(/127\.0\.0\.1:8081/g)).toHaveLength(1)
  })

  test.each([
    undefined,
    "",
    "invalid",
    "https://localhost:8081",
    "http://remote.test:8081",
    "http://127.0.0.1.evil.test:8081",
    "http://localhost.evil.test",
    "http://user:pass@localhost:8081",
    "http://localhost:8081/?secret=x",
    "http://localhost:8081/#fragment",
    "http://localhost/path",
    "http://127.1:8081",
    "http://0x7f000001:8081",
    "http://localhost:8081?",
    "http://localhost:8081#",
  ])("local database rejects unsafe or absent URL %s", (database) => {
    const envValues = new Map(Object.entries({ ...installEnv(), ENV: "local" }))
    if (database === undefined) envValues.delete("DATABASE_URL")
    else envValues.set("DATABASE_URL", database)
    expect(() =>
      fillLocalManifest({
        adminUrl: "http://127.0.0.1:19080",
        envValues,
        host: "cinzel.localhost",
        template: readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
      }),
    ).toThrowError("local manifest requires a loopback HTTP DATABASE_URL")
  })

  test.each([
    "# allowNet:\n",
    "other:\n  allowNet:\n",
    "allowNet: [localhost]\n",
    "allowNet: true\n",
  ])("local database refuses unsupported allowNet %s", (replacement) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("allowNet:\n", replacement)
    expect(() =>
      fillLocalManifest({
        adminUrl: "http://127.0.0.1:19080",
        envValues: new Map(
          Object.entries({
            ...installEnv(),
            ENV: "local",
            DATABASE_URL: "http://127.0.0.1:8081",
          }),
        ),
        host: "cinzel.localhost",
        template,
      }),
    ).toThrowError("manifest template is missing allowNet")
  })

  test("local database ignores a matching destination in another block or comment", () => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace(
      "allowNet:\n",
      "other:\n  - 127.0.0.1:8081\n# allowNet:\n#  - 127.0.0.1:8081\nallowNet:\n",
    )
    const local = fillLocalManifest({
      adminUrl: "http://127.0.0.1:19080",
      envValues: new Map(
        Object.entries({
          ...installEnv(),
          ENV: "local",
          DATABASE_URL: "http://127.0.0.1:8081",
        }),
      ),
      host: "cinzel.localhost",
      template,
    })
    expect(local).toContain('allowNet:\n  - "127.0.0.1:8081"\n')
  })

  test.each([
    "https://cinzel.app",
    "http://127.0.0.1.evil.test",
    "http://localhost.evil.test",
    "http://user@localhost",
    "https://localhost",
  ])("rejects a local fallback at %s", (adminUrl) => {
    expect(() =>
      fillLocalManifest({
        adminUrl,
        envValues: new Map([["ENV", "local"]]),
        host: "cinzel.localhost",
        template: "",
      }),
    ).toThrow(/loopback/)
  })

  test("rejects local fallback for a production environment even on loopback", () => {
    expect(() =>
      fillLocalManifest({
        adminUrl: "http://127.0.0.1:19080",
        envValues: new Map([["ENV", "production"]]),
        host: "cinzel.localhost",
        template: "",
      }),
    ).toThrow(/ENV=local/)
  })

  test("accepts only a semver without leading zeros as the version", () => {
    expect(assertSemver("1.2.3")).toBe("1.2.3")
    expect(() => assertSemver("")).toThrow(/semver/)
    expect(() => assertSemver("01.2.3")).toThrow(/semver/)
    expect(() => assertSemver("1.02.3")).toThrow(/semver/)
  })

  test("has no default version: the release chooses it", () => {
    const args = [
      "bun",
      "script",
      "--url",
      "https://edger.example",
      "--no-host",
    ]
    expect(() => parseInstallArgs(args)).toThrow(/--version is required/)
    expect(() => parseInstallArgs([...args, "--version", "abc"])).toThrow(
      /semver/,
    )
    expect(parseInstallArgs([...args, "--version", "1.0.0"]).version).toBe(
      "1.0.0",
    )
  })

  test("requires only non-secret configuration and ignores vault values", () => {
    for (const key of ["ENV", "APP_URL", "DATABASE_URL"]) {
      const env = installEnv()
      delete env[key]
      expect(() => collectInstallEnv(env)).toThrow(`${key} is required`)
    }
    const env = {
      ...installEnv(),
      BETTER_AUTH_SECRET: "short",
      CINZEL_ROOT_TOKEN: "short",
    }
    const values = collectInstallEnv(env)
    for (const key of manifestSecretNames(
      readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
    )) {
      expect([...values.keys()]).not.toContain(key)
    }
    expect(values.has("TRUSTED_ORIGINS")).toBe(false)
    expect(values.get("CLOUDFLARE_ACCOUNT_ID")).toBe(cfAccount)
  })

  test("passes AUTH_SIGNUP through and refuses unknown values", () => {
    expect(
      collectInstallEnv({ ...installEnv(), AUTH_SIGNUP: "invite" }).get(
        "AUTH_SIGNUP",
      ),
    ).toBe("invite")
    expect(collectInstallEnv(installEnv()).has("AUTH_SIGNUP")).toBe(false)
    let message = ""
    try {
      collectInstallEnv({ ...installEnv(), AUTH_SIGNUP: "closed" })
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/AUTH_SIGNUP/)
    expect(message).not.toContain("closed")
  })

  test("passes AUTH_IP_HEADERS through when configured", () => {
    expect(
      collectInstallEnv({
        ...installEnv(),
        AUTH_IP_HEADERS: "x-real-ip",
      }).get("AUTH_IP_HEADERS"),
    ).toBe("x-real-ip")
    expect(collectInstallEnv(installEnv()).has("AUTH_IP_HEADERS")).toBe(false)
  })

  // CIN-89: the collab flag is optional and non-secret: an explicit value
  // passes through verbatim and absent/blank never invents a value.
  test.each(["true", "false"])(
    "passes an explicit COLLAB_ENABLED through as %s",
    (value) => {
      expect(
        collectInstallEnv({ ...installEnv(), COLLAB_ENABLED: value }).get(
          "COLLAB_ENABLED",
        ),
      ).toBe(value)
    },
  )

  test("leaves COLLAB_ENABLED out of the collection when unset or blank", () => {
    expect(collectInstallEnv(installEnv()).has("COLLAB_ENABLED")).toBe(false)
    expect(
      collectInstallEnv({ ...installEnv(), COLLAB_ENABLED: "   " }).has(
        "COLLAB_ENABLED",
      ),
    ).toBe(false)
  })

  // Non-secret model configuration still travels through env.
  test("passes configured AI values and drops empty AI_PROVIDER", () => {
    const values = collectInstallEnv(installEnv())
    expect(values.has("OPENCODE_CINZEL_API_KEY")).toBe(false)
    expect(values.get("AI_BASE_URL")).toBe("https://opencode.ai/zen/v1")
    expect(values.get("AI_MODEL")).toBe("gpt-6-luna")
    expect(values.get("AI_TRANSCRIPTION_MODEL")).toBe("parakeet-tdt-0.6b-v3")
    expect(values.get("AI_API")).toBe("responses")
    expect(values.has("AI_PROVIDER")).toBe(false)
  })

  // The generic key belongs to the vault; embedding settings remain configuration.
  test("omits the generic AI key and passes the embeddings settings", () => {
    const values = collectInstallEnv({
      ...installEnv(),
      AI_API_KEY: "generic-gateway-key-for-test",
      AI_GATEWAY_API_KEY: "fixture-vercel-key",
      AI_CHAT_MODELS: "vendor/a,vendor/b",
      AI_CHAT_BASE_URL: "https://gateway.invalid/v1",
      AI_EMBEDDINGS_DIMENSIONS: "256",
      AI_EMBEDDINGS_MODEL: "embeddinggemma-300m",
    })
    expect(values.has("AI_API_KEY")).toBe(false)
    expect(values.has("AI_GATEWAY_API_KEY")).toBe(false)
    expect(values.get("AI_CHAT_MODELS")).toBe("vendor/a,vendor/b")
    expect(values.get("AI_CHAT_BASE_URL")).toBe("https://gateway.invalid/v1")
    expect(values.get("AI_EMBEDDINGS_MODEL")).toBe("embeddinggemma-300m")
    expect(values.get("AI_EMBEDDINGS_DIMENSIONS")).toBe("256")
  })

  test("requires a remote DATABASE_URL when ENV=production", () => {
    const production = { ...installEnv(), ENV: "production" }
    let message = ""
    try {
      collectInstallEnv({ ...production, DATABASE_URL: "file:.data/x.db" })
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/DATABASE_URL/)
    expect(message).not.toContain("file:.data/x.db")
    for (const url of [
      "libsql://db.cinzel.test/cinzel",
      "https://db.cinzel.test",
      "http://127.0.0.1:8080",
    ]) {
      expect(
        collectInstallEnv({ ...production, DATABASE_URL: url }).get(
          "DATABASE_URL",
        ),
      ).toBe(url)
    }
    expect(
      collectInstallEnv({
        ...installEnv(),
        DATABASE_URL: "file:.data/x.db",
      }).get("DATABASE_URL"),
    ).toBe("file:.data/x.db")
  })

  test("reads the root key from a 0600 file or from EDGER_ROOT_KEY", () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-key-"))
    try {
      const path = join(dir, "root-key")
      writeFileSync(path, `${rootKey}\n`, { mode: 0o600 })
      expect(
        readRootKey(path, { EDGER_ROOT_KEY: "other-root-key-not-used-here" }),
      ).toBe(rootKey)
      expect(readRootKey(undefined, { EDGER_ROOT_KEY: `${rootKey}\n` })).toBe(
        rootKey,
      )
      let message = ""
      try {
        readRootKey(undefined, {})
      } catch (error) {
        message = error instanceof Error ? error.message : ""
      }
      expect(message).toMatch(/EDGER_ROOT_KEY/)
      expect(message).not.toContain(rootKey)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("refuses a group/world-readable root key file without echoing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-key-mode-"))
    try {
      const path = join(dir, "root-key")
      writeFileSync(path, `${rootKey}\n`, { mode: 0o600 })
      chmodSync(path, 0o644)
      let message = ""
      try {
        readRootKey(path, {})
      } catch (error) {
        message = error instanceof Error ? error.message : ""
      }
      expect(message).toMatch(/group or others/)
      expect(message).not.toContain(rootKey)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("parses the production flags", () => {
    expect(
      parseInstallArgs([
        "bun",
        "scripts/edger-install.ts",
        "--",
        "--url",
        "https://edger.example",
        "--host",
        "cinzel.app",
        "--version",
        "1.2.3",
        "--no-build",
        "--staged",
        "--root-key-file",
        "/tmp/root-key",
      ]),
    ).toEqual({
      build: false,
      host: "cinzel.app",
      noPromote: false,
      rootKeyFile: "/tmp/root-key",
      staged: true,
      url: "https://edger.example",
      version: "1.2.3",
    })
    expect(() =>
      parseInstallArgs(["bun", "script", "--url", "http://127.0.0.1:9"]),
    ).toThrow(/--host or --no-host is required/)
  })

  test("requires --staged when --no-promote is set", () => {
    const args = [
      "bun",
      "script",
      "--url",
      "https://edger.example",
      "--no-host",
      "--version",
      "1.2.3",
    ]
    expect(() => parseInstallArgs([...args, "--no-promote"])).toThrow(
      /--no-promote requires --staged/,
    )
    expect(
      parseInstallArgs([...args, "--staged", "--no-promote"]),
    ).toMatchObject({
      noPromote: true,
      staged: true,
    })
  })

  test("--no-host installs on the name route only", () => {
    expect(
      parseInstallArgs([
        "bun",
        "script",
        "--url",
        "http://127.0.0.1:9",
        "--no-host",
        "--version",
        "1.2.3",
      ]).host,
    ).toBeNull()
    expect(() =>
      parseInstallArgs([
        "bun",
        "script",
        "--url",
        "http://127.0.0.1:9",
        "--no-host",
        "--host",
        "cinzel.app",
      ]),
    ).toThrow(/exclusive/)

    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-nohost-"))
    try {
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env: installEnv(),
        envValues: collectInstallEnv(installEnv()),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      const manifest = readFileSync(pkg.manifestPath, "utf8")
      expect(manifest).not.toMatch(/^\s*#?\s*hosts:/m)
      expect(manifest).not.toMatch(/^\s*#?\s*-\s+"?cinzel\.djalmajr\.dev/m)
      expect(manifest).toContain('basePath: "/"')
      expect(manifest).toContain('version: "1.2.3"')
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // Mutation captured: the installer must not drop the finite-admission keys (queue 32 /
  // 2 processes / 5s deadline) or the basePath/egress when filling version/hosts/env.
  test("filling the real template preserves finite admission, basePath and egress", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const filled = fillManifest(
      template,
      "cinzel.localhost",
      "0.0.0-test",
      new Map<string, string>([
        ["APP_URL", "http://cinzel.localhost:19080"],
        ["BETTER_AUTH_SECRET", "0123456789abcdef0123456789abcdef"],
        ["DATABASE_URL", "http://127.0.0.1:8080"],
        ["ENV", "local"],
      ]),
    )
    expect(filled).toContain("queueLimit: 32")
    expect(filled).toContain("maxProcesses: 2")
    expect(filled).toContain("minProcesses: 1")
    expect(filled).toContain('queueTimeout: "5s"')
    expect(filled).toContain('basePath: "/"')
    // DJA-612: the egress guard block survives the fill.
    expect(filled).toMatch(/^egress:\n {2}enabled: true\n/m)
    expect(filled).toContain("cinzel.edger.svc.cluster.local:8080")
    expect(filled).toContain("api.cloudflare.com:443")
    expect(filled).toContain("ai-gateway.vercel.sh:443")
    expect(filled).toContain('version: "0.0.0-test"')
    expect(filled).toContain('  - "cinzel.localhost"')
    expect(filled).toContain('ENV: "local"')
  })

  test("writes hosts, version and private modes, and drops empty env keys", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-stage-"))
    const configuredEnv = { ...installEnv(), AUTH_IP_HEADERS: "x-real-ip" }
    try {
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env: configuredEnv,
        envValues: collectInstallEnv(configuredEnv),
        host: "cinzel.app",
        tempParent: scratch,
        version: "1.2.3",
      })
      expect(statSync(pkg.parent).mode & 0o777).toBe(0o700)
      expect(statSync(pkg.manifestPath).mode & 0o777).toBe(0o600)
      const manifest = readFileSync(pkg.manifestPath, "utf8")
      expect(manifest).toContain('version: "1.2.3"')
      expect(manifest).toContain('  - "cinzel.app"')
      expect(manifest).toContain(`ENV: "${envName}"`)
      expect(manifest).toContain(`APP_URL: "${appUrl}"`)
      expect(manifest).not.toContain(secret)
      expect(manifest).toContain(`DATABASE_URL: "${databaseUrl}"`)
      expect(manifest).not.toContain(opencodeKey)
      expect(manifest).toContain('AI_BASE_URL: "https://opencode.ai/zen/v1"')
      expect(manifest).toContain('AI_MODEL: "gpt-6-luna"')
      expect(manifest).toContain(
        'AI_TRANSCRIPTION_MODEL: "parakeet-tdt-0.6b-v3"',
      )
      expect(manifest).toContain('AI_API: "responses"')
      expect(manifest).not.toContain(token)
      expect(manifest).toContain(`CLOUDFLARE_ACCOUNT_ID: "${cfAccount}"`)
      expect(manifest).not.toContain(cfEmailToken)
      expect(manifest).toContain(`AUTH_EMAIL_FROM: "${email}"`)
      expect(manifest).toContain('AUTH_IP_HEADERS: "x-real-ip"')
      expect(manifest).not.toContain("TRUSTED_ORIGINS")
      expect(manifest).not.toContain("CINZEL_MCP_API_KEY")
      expect(manifest).not.toContain(rootKey)
      expect(manifest).not.toMatch(/:\s*""/)
      expect(manifest).toContain("/favicon.ico")
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // CIN-89: an explicit value must reach the packaged manifest on disk.
  test.each(["true", "false"])(
    "packs an explicit COLLAB_ENABLED=%s into the packaged manifest",
    (value) => {
      const fixture = writeFixture()
      const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-collab-"))
      try {
        const env = { ...installEnv(), COLLAB_ENABLED: value }
        const pkg = createInstallPackage({
          artifactDir: fixture,
          env,
          envValues: collectInstallEnv(env),
          host: null,
          tempParent: scratch,
          version: "1.2.3",
        })
        const manifest = readFileSync(pkg.manifestPath, "utf8")
        expect(manifest).toContain(`COLLAB_ENABLED: "${value}"`)
        expect(manifest).not.toMatch(/:\s*""/)
      } finally {
        rmSync(fixture, { recursive: true, force: true })
        rmSync(scratch, { recursive: true, force: true })
      }
    },
  )

  test("never writes COLLAB_ENABLED to the packaged manifest when unset or blank", () => {
    for (const env of [
      installEnv(),
      { ...installEnv(), COLLAB_ENABLED: "" },
      { ...installEnv(), COLLAB_ENABLED: "  " },
    ]) {
      const fixture = writeFixture()
      const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-collab-off-"))
      try {
        const pkg = createInstallPackage({
          artifactDir: fixture,
          env,
          envValues: collectInstallEnv(env),
          host: null,
          tempParent: scratch,
          version: "1.2.3",
        })
        expect(readFileSync(pkg.manifestPath, "utf8")).not.toContain(
          "COLLAB_ENABLED",
        )
      } finally {
        rmSync(fixture, { recursive: true, force: true })
        rmSync(scratch, { recursive: true, force: true })
      }
    }
  })

  // CIN-89: an explicitly configured bridge ships the canonical origin, one
  // exact egress grant and the vault name — the value never leaves the vault.
  function allowNetBlock(text: string): string {
    return text.split("allowNet:\n")[1]?.split(/^\S/m)[0] ?? ""
  }

  function bridgeEnvValues(url: string): Map<string, string> {
    return collectInstallEnv({
      ...installEnv(),
      COLLAB_ENABLED: "true",
      COLLAB_LIVE_RPC_URL: url,
    })
  }

  test.each([
    ["https://hub.test:8443", "https://hub.test:8443", "hub.test:8443"],
    ["https://hub.test", "https://hub.test", "hub.test:443"],
    ["https://hub.test/", "https://hub.test", "hub.test:443"],
    [" https://hub.test:8443 ", "https://hub.test:8443", "hub.test:8443"],
    ["HTTPS://Hub.Test:8443", "https://hub.test:8443", "hub.test:8443"],
    ["http://hub.test", "http://hub.test", "hub.test:80"],
    ["http://hub.test:8080", "http://hub.test:8080", "hub.test:8080"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080", "127.0.0.1:8080"],
    ["https://[::1]:8443", "https://[::1]:8443", "[::1]:8443"],
    [
      "https://xn--bcher-kva.test",
      "https://xn--bcher-kva.test",
      "xn--bcher-kva.test:443",
    ],
  ])(
    "packs the hub origin %s as the canonical env value with the grant %s",
    (url, origin, destination) => {
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const filled = fillManifest(template, null, "1.2.3", bridgeEnvValues(url))
      expect(filled).toContain(`COLLAB_LIVE_RPC_URL: "${origin}"`)
      const block = allowNetBlock(filled)
      expect(block.split(destination).length - 1).toBe(1)
      expect(block).toContain("cinzel.edger.svc.cluster.local:8080")
      expect(block).toContain("api.cloudflare.com:443")
      expect(block).toContain("ai-gateway.vercel.sh:443")
      expect(block).toContain(
        "1427e570ac9806fcc2626c20e0d38b3d.r2.cloudflarestorage.com:443",
      )
      expect(manifestSecretNames(filled)).toEqual([
        ...ApprovedSecretNames,
        BridgeSecretName,
      ])
      expect(filled).not.toMatch(/^ {2}COLLAB_LIVE_RPC_SECRET:/m)
    },
  )

  test.each([
    "hub.test",
    "ftp://hub.test",
    "ws://hub.test:8443",
    "http://user:pass@hub.test",
    "http://user@hub.test:8443",
    "https://hub.test/rpc",
    "https://hub.test:8443/live-room",
    "https://hub.test?token=fixture-token-value",
    "https://hub.test#fragment",
    "https://hub.test:8443/x?q=1#f",
    "//hub.test",
    "https://*,hub.test",
    "https://*.hub.test",
    "https://*",
    "https://a,b.test",
    "https://a%2Cb.test",
    "https://hub.test:8443,evil.test",
    "https://[fe80::1%25eth0]:8443",
    "https://[::1]extra",
  ])("refuses the hub URL %s naming the option without the value", (url) => {
    let message = ""
    try {
      collectInstallEnv({
        ...installEnv(),
        COLLAB_ENABLED: "true",
        COLLAB_LIVE_RPC_URL: url,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message, url).toMatch(/COLLAB_LIVE_RPC_URL/)
    expect(message, url).not.toContain(url)
  })

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["blank", "   "],
    ["false", "false"],
    ["TRUE", "TRUE"],
  ] as const)("refuses a hub URL with COLLAB_ENABLED %s", (_label, flag) => {
    const env: Record<string, string> = {
      ...installEnv(),
      COLLAB_LIVE_RPC_URL: "https://hub.test:8443",
    }
    if (flag === undefined) delete env.COLLAB_ENABLED
    else env.COLLAB_ENABLED = flag
    let message = ""
    try {
      collectInstallEnv(env)
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/COLLAB_LIVE_RPC_URL requires COLLAB_ENABLED/)
    expect(message).not.toContain("hub.test")
    // The same refusal holds on the fill path with a direct map.
    expect(() =>
      fillManifest(
        readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
        null,
        "1.2.3",
        new Map(Object.entries(env)),
      ),
    ).toThrow(/COLLAB_LIVE_RPC_URL requires COLLAB_ENABLED/)
  })

  test.each([
    "hub.test:443",
    '"hub.test:443"',
    "'hub.test:443' # existing",
    "Hub.Test:443",
    '"HUB.TEST:443"',
  ])("does not duplicate an equivalent hub grant %s", (entry) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("allowNet:\n", `allowNet:\n  - ${entry}\n`)
    const filled = fillManifest(
      template,
      null,
      "1.2.3",
      bridgeEnvValues("https://hub.test"),
    )
    const block = allowNetBlock(filled).toLowerCase()
    expect(block.split("hub.test:443").length - 1).toBe(1)
    expect(manifestSecretNames(filled)).toEqual([
      ...ApprovedSecretNames,
      BridgeSecretName,
    ])
  })

  test("retains a bridge vault name already declared once", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const declaration = `  - ${BridgeSecretName}\n`
    const configured = template.replace(
      "secrets:\n",
      `secrets:\n${declaration}`,
    )
    const values = bridgeEnvValues("https://hub.test")
    const filled = fillManifest(configured, null, "1.2.3", values)

    expect(manifestSecretNames(filled).sort()).toEqual(
      [...ApprovedSecretNames, BridgeSecretName].sort(),
    )
    expect(() =>
      fillManifest(
        configured.replace(declaration, declaration + declaration),
        null,
        "1.2.3",
        values,
      ),
    ).toThrow(/manifest secrets mismatch:.*repeated \[COLLAB_LIVE_RPC_SECRET\]/)
  })

  test("accepts the secrets header with trailing blanks when granting", () => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("secrets:\n", "secrets: \n")
    const filled = fillManifest(
      template,
      null,
      "1.2.3",
      bridgeEnvValues("https://hub.test"),
    )
    expect(manifestSecretNames(filled)).toEqual([
      ...ApprovedSecretNames,
      BridgeSecretName,
    ])
    expect(filled).toContain("secrets: \n")
  })

  test("keeps the default package free of bridge grants, names and values", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const env = {
      ...installEnv(),
      COLLAB_ENABLED: "true",
      COLLAB_LIVE_RPC_SECRET: "vault-value-never-serialized",
    }
    const filled = fillManifest(template, null, "1.2.3", collectInstallEnv(env))
    expect(filled).not.toContain("COLLAB_LIVE_RPC")
    expect(filled).not.toContain("vault-value-never-serialized")
    expect(manifestSecretNames(filled)).toEqual(ApprovedSecretNames)
    expect(allowNetBlock(filled)).toBe(allowNetBlock(template))
  })

  test("refuses the bridge vault name in env, naming it without the value", () => {
    expect(() =>
      assertNoSecretEnvCollision(
        'env:\n  "COLLAB_LIVE_RPC_SECRET": "fixture-bridge-value"\n',
      ),
    ).toThrow(
      "manifest secret COLLAB_LIVE_RPC_SECRET must not also appear in env",
    )
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const forged = template.replace(
      "env:\n",
      'env:\n  "COLLAB_LIVE_RPC_SECRET": "fixture-bridge-value"\n',
    )
    let message = ""
    try {
      fillManifest(forged, null, "1.2.3", bridgeEnvValues("https://hub.test"))
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/COLLAB_LIVE_RPC_SECRET must not also appear/)
    expect(message).not.toContain("fixture-bridge-value")
  })

  test("redacts a bridge secret value the operator environment happens to carry", () => {
    const value = "bridge-secret-value-32-bytes-fixture"
    expect(
      redactSecrets(`signature failed for ${value}`, {
        COLLAB_LIVE_RPC_SECRET: value,
      }),
    ).toBe("signature failed for [redacted]")
  })

  test("never inherits the bridge secret into installer subprocesses", () => {
    const child = buildChildEnv({
      COLLAB_LIVE_RPC_SECRET: "vault-value-never-inherited",
      PATH: "/bin",
    })
    expect("COLLAB_LIVE_RPC_SECRET" in child).toBe(false)
  })

  test("packs the configured bridge into the real zip", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-bridge-zip-"))
    try {
      const env = {
        ...installEnv(),
        COLLAB_ENABLED: "true",
        COLLAB_LIVE_RPC_URL: " https://hub.test:8443 ",
        COLLAB_LIVE_RPC_SECRET: "vault-value-never-serialized",
      }
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env,
        envValues: collectInstallEnv(env),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        const manifest = unzipEntry(pkg.zipPath, "manifest.yaml")
        expect(manifest).toContain('COLLAB_ENABLED: "true"')
        expect(manifest).toContain(
          'COLLAB_LIVE_RPC_URL: "https://hub.test:8443"',
        )
        expect(allowNetBlock(manifest).split("hub.test:8443").length - 1).toBe(
          1,
        )
        expect(manifest).toContain("  - cinzel.edger.svc.cluster.local:8080")
        expect(manifestSecretNames(manifest)).toEqual([
          ...ApprovedSecretNames,
          BridgeSecretName,
        ])
        expect(manifest).not.toMatch(/^ {2}COLLAB_LIVE_RPC_SECRET:/m)
        expect(manifest).not.toContain("vault-value-never-serialized")
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // CIN-76: a configured bot ships the public username, one exact egress
  // grant and the vault name. The token value never comes from the installer:
  // its raw presence in the environment configures nothing and stays out.
  function telegramEnvValues(username: string): Map<string, string> {
    return collectInstallEnv({
      ...installEnv(),
      TELEGRAM_BOT_USERNAME: username,
    })
  }

  function telegramFilled(username: string): string {
    return fillManifest(
      readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
      null,
      "1.2.3",
      telegramEnvValues(username),
    )
  }

  test.each([
    ["cinzel_notify_bot", "cinzel_notify_bot"],
    ["abcde", "abcde"],
    ["Z9_9z", "Z9_9z"],
    ["a".repeat(32), "a".repeat(32)],
    [" MyTelegramBot ", "MyTelegramBot"],
    ["TelegramBot42", "TelegramBot42"],
  ])(
    "packs the bot username %s canonical with the exact grant and vault name",
    (_input, canonical) => {
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const filled = telegramFilled(_input)
      expect(filled).toContain(`TELEGRAM_BOT_USERNAME: "${canonical}"`)
      const block = allowNetBlock(filled)
      expect(block.split("api.telegram.org:443").length - 1).toBe(1)
      expect(block).toContain("cinzel.edger.svc.cluster.local:8080")
      expect(block).toContain("api.cloudflare.com:443")
      expect(block).toContain("ai-gateway.vercel.sh:443")
      expect(block).toContain(
        "1427e570ac9806fcc2626c20e0d38b3d.r2.cloudflarestorage.com:443",
      )
      expect(manifestSecretNames(filled)).toEqual([
        ...ApprovedSecretNames,
        TelegramSecretName,
      ])
      expect(filled).not.toMatch(/^ {2}TELEGRAM_BOT_TOKEN:/m)
      expect(filled).not.toContain(botToken)
      expect(manifestSecretNames(template)).toEqual(ApprovedSecretNames)
    },
  )

  test.each([
    "@cinzel_bot",
    "cinzel-bot",
    "cinzel.bot",
    "cinzel bot",
    "cinzel/bot",
    "cinzel:bot",
    "cinzel#tag",
    "abcd",
    "a".repeat(33),
    "1bot_ab",
    "_bot_ab",
    "https://t.me/cinzel_bot",
    "cinzel@t.me",
    "botname\nsecrets:\n  - X",
    "bot\rtoken",
    "🤖bot1234",
    "bot;443",
    "api.telegram.org:443",
  ])(
    "refuses the bot username %s naming the option without the value",
    (bad) => {
      let message = ""
      try {
        collectInstallEnv({ ...installEnv(), TELEGRAM_BOT_USERNAME: bad })
      } catch (error) {
        message = error instanceof Error ? error.message : ""
      }
      expect(message, bad).toMatch(/TELEGRAM_BOT_USERNAME/)
      expect(message, bad).not.toContain(bad)
      // The fill re-validates a direct map, independent of collectInstallEnv.
      const values = collectInstallEnv(installEnv())
      values.set("TELEGRAM_BOT_USERNAME", bad)
      let fillMessage = ""
      try {
        fillManifest(
          readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
          null,
          "1.2.3",
          values,
        )
      } catch (error) {
        fillMessage = error instanceof Error ? error.message : ""
      }
      expect(fillMessage, bad).toMatch(/TELEGRAM_BOT_USERNAME/)
      expect(fillMessage, bad).not.toContain(bad)
    },
  )

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["blank", "   "],
  ] as const)(
    "keeps the bot unconfigured when the username is %s",
    (_label, value) => {
      const env = installEnv()
      if (value === undefined) delete env.TELEGRAM_BOT_USERNAME
      else env.TELEGRAM_BOT_USERNAME = value
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const filled = fillManifest(
        template,
        null,
        "1.2.3",
        collectInstallEnv(env),
      )
      // The raw TELEGRAM_BOT_TOKEN every installEnv carries stays inert.
      expect(filled).not.toContain("TELEGRAM_BOT")
      expect(allowNetBlock(filled)).toBe(allowNetBlock(template))
      expect(manifestSecretNames(filled)).toEqual(ApprovedSecretNames)
    },
  )

  test.each([
    "api.telegram.org:443",
    '"api.telegram.org:443"',
    "'api.telegram.org:443' # existing",
    "API.Telegram.org:443",
    '"API.TELEGRAM.ORG:443"',
  ])("does not duplicate an equivalent bot grant %s", (entry) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("allowNet:\n", `allowNet:\n  - ${entry}\n`)
    const filled = fillManifest(
      template,
      null,
      "1.2.3",
      telegramEnvValues("cinzel_notify_bot"),
    )
    const block = allowNetBlock(filled).toLowerCase()
    expect(block.split("api.telegram.org:443").length - 1).toBe(1)
    expect(manifestSecretNames(filled)).toEqual([
      ...ApprovedSecretNames,
      TelegramSecretName,
    ])
  })

  test("retains a bot vault name already declared once", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const declaration = `  - ${TelegramSecretName}\n`
    const configured = template.replace(
      "secrets:\n",
      `secrets:\n${declaration}`,
    )
    const values = telegramEnvValues("cinzel_notify_bot")
    const filled = fillManifest(configured, null, "1.2.3", values)

    expect(manifestSecretNames(filled).sort()).toEqual(
      [...ApprovedSecretNames, TelegramSecretName].sort(),
    )
    expect(() =>
      fillManifest(
        configured.replace(declaration, declaration + declaration),
        null,
        "1.2.3",
        values,
      ),
    ).toThrow(/manifest secrets mismatch:.*repeated \[TELEGRAM_BOT_TOKEN\]/)
  })

  test("refuses the bot vault name in env, naming it without the value", () => {
    // Unconditional: the collision holds even with the bot unconfigured.
    expect(() =>
      assertNoSecretEnvCollision(
        'env:\n  "TELEGRAM_BOT_TOKEN": "fixture-token-value"\n',
      ),
    ).toThrow("manifest secret TELEGRAM_BOT_TOKEN must not also appear in env")
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const forged = template.replace(
      "env:\n",
      'env:\n  "TELEGRAM_BOT_TOKEN": "fixture-token-value"\n',
    )
    let message = ""
    try {
      fillManifest(
        forged,
        null,
        "1.2.3",
        telegramEnvValues("cinzel_notify_bot"),
      )
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message).toMatch(/TELEGRAM_BOT_TOKEN must not also appear/)
    expect(message).not.toContain("fixture-token-value")
  })

  test.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ] as const)(
    "keeps strict secret-name policy with bridge on %s, bot on %s and github on %s",
    (bridgeOn, botOn, githubOn) => {
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const env = installEnv()
      if (bridgeOn) {
        env.COLLAB_ENABLED = "true"
        env.COLLAB_LIVE_RPC_URL = "https://hub.test"
      }
      if (botOn) env.TELEGRAM_BOT_USERNAME = "cinzel_notify_bot"
      if (githubOn) env.GITHUB_APP_ID = "1234567"
      const filled = fillManifest(
        template,
        null,
        "1.2.3",
        collectInstallEnv(env),
      )
      const expected: string[] = [...ApprovedSecretNames]
      if (bridgeOn) expected.push(BridgeSecretName)
      if (botOn) expected.push(TelegramSecretName)
      if (githubOn)
        expected.push(GithubPrivateKeySecretName, GithubBindingsSecretName)
      expect(manifestSecretNames(filled)).toEqual(expected)
      expect(allowNetBlock(filled).includes("hub.test:443")).toBe(bridgeOn)
      expect(allowNetBlock(filled).includes("api.telegram.org:443")).toBe(botOn)
      expect(allowNetBlock(filled).includes("api.github.com:443")).toBe(
        githubOn,
      )
      // The configuration's own policy accepts; the opposite one refuses.
      expect(() =>
        assertManifestSecrets(
          filled,
          bridgeOn ? "required" : "forbidden",
          botOn ? "required" : "forbidden",
          githubOn ? "required" : "forbidden",
        ),
      ).not.toThrow()
      expect(() =>
        assertManifestSecrets(
          filled,
          bridgeOn ? "required" : "forbidden",
          botOn ? "required" : "forbidden",
          githubOn ? "forbidden" : "required",
        ),
      ).toThrow(/manifest secrets mismatch/)
    },
  )

  test("redacts a Telegram bot token value the operator environment happens to carry", () => {
    const value = "telegram-token-value-32-bytes-fixture"
    expect(
      redactSecrets(`webhook rejected for ${value}`, {
        TELEGRAM_BOT_TOKEN: value,
      }),
    ).toBe("webhook rejected for [redacted]")
  })

  test("never inherits the bot token into installer subprocesses", () => {
    const child = buildChildEnv({
      TELEGRAM_BOT_TOKEN: "vault-value-never-inherited",
      PATH: "/bin",
    })
    expect("TELEGRAM_BOT_TOKEN" in child).toBe(false)
  })

  test("packs the configured bot and bridge together into the real zip", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-telegram-zip-"))
    try {
      const env = {
        ...installEnv(),
        COLLAB_ENABLED: "true",
        COLLAB_LIVE_RPC_URL: "https://hub.test",
        TELEGRAM_BOT_USERNAME: " cinzel_notify_bot ",
        TELEGRAM_BOT_TOKEN: "vault-value-never-serialized",
      }
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env,
        envValues: collectInstallEnv(env),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        const manifest = unzipEntry(pkg.zipPath, "manifest.yaml")
        expect(manifest).toContain('TELEGRAM_BOT_USERNAME: "cinzel_notify_bot"')
        expect(
          allowNetBlock(manifest).split("api.telegram.org:443").length - 1,
        ).toBe(1)
        expect(allowNetBlock(manifest).split("hub.test:443").length - 1).toBe(1)
        expect(manifest).toContain("  - cinzel.edger.svc.cluster.local:8080")
        expect(manifestSecretNames(manifest)).toEqual([
          ...ApprovedSecretNames,
          BridgeSecretName,
          TelegramSecretName,
        ])
        expect(manifest).not.toMatch(/^ {2}TELEGRAM_BOT_TOKEN:/m)
        expect(manifest).not.toContain("vault-value-never-serialized")
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // CIN-139: a configured App ships the public id, one exact egress grant
  // and the two vault names. The private key and the bindings never come
  // from the installer: their raw presence in the environment configures
  // nothing and stays out. The id parses on the same boundaries as the
  // runtime parser (`src/server/github/config.ts`): a positive safe-integer
  // decimal without leading zeros, canonicalized to its decimal string.
  function githubEnvValues(id: string): Map<string, string> {
    return collectInstallEnv({ ...installEnv(), GITHUB_APP_ID: id })
  }

  function githubFilled(id: string): string {
    return fillManifest(
      readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
      null,
      "1.2.3",
      githubEnvValues(id),
    )
  }

  test.each([
    ["1", "1"],
    ["42", "42"],
    [" 1234567 ", "1234567"],
    ["10", "10"],
    ["9007199254740991", "9007199254740991"],
  ])(
    "packs the App id %s canonical with the exact grant and both vault names",
    (_input, canonical) => {
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const filled = githubFilled(_input)
      expect(filled).toContain(`GITHUB_APP_ID: "${canonical}"`)
      const block = allowNetBlock(filled)
      expect(block.split("api.github.com:443").length - 1).toBe(1)
      expect(block).toContain("cinzel.edger.svc.cluster.local:8080")
      expect(block).toContain("api.cloudflare.com:443")
      expect(block).toContain("ai-gateway.vercel.sh:443")
      expect(block).toContain(
        "1427e570ac9806fcc2626c20e0d38b3d.r2.cloudflarestorage.com:443",
      )
      expect(manifestSecretNames(filled)).toEqual([
        ...ApprovedSecretNames,
        GithubPrivateKeySecretName,
        GithubBindingsSecretName,
      ])
      // Names only: the vault values never reach the manifest, whatever
      // spelling (line breaks, JSON) they carry in the operator environment.
      expect(filled).not.toMatch(/^ {2}GITHUB_APP_(?:PRIVATE_KEY|BINDINGS):/m)
      expect(filled).not.toContain(githubKey)
      expect(filled).not.toContain(githubBindings)
      expect(filled).not.toContain("PRIVATE KEY")
      expect(manifestSecretNames(template)).toEqual(ApprovedSecretNames)
    },
  )

  test.each([
    "0",
    "01",
    "0042",
    "-1",
    "+1",
    "1e7",
    "abc",
    "1.5",
    "12 34",
    "0x1f",
    "*",
    "ghs_AbCdEf1234567890",
    "api.github.com",
    "10000000000000000",
    "12345678901234567",
    "9223372036854775807",
    "123; secrets:",
  ])("refuses the App id %s naming the option without the value", (bad) => {
    let message = ""
    try {
      collectInstallEnv({ ...installEnv(), GITHUB_APP_ID: bad })
    } catch (error) {
      message = error instanceof Error ? error.message : ""
    }
    expect(message, bad).toMatch(/GITHUB_APP_ID/)
    expect(message, bad).not.toContain(bad)
    // The fill re-validates a direct map, independent of collectInstallEnv:
    // an invalid string never reaches the manifest, so it grants nothing.
    const values = collectInstallEnv(installEnv())
    values.set("GITHUB_APP_ID", bad)
    let fillMessage = ""
    let filled = ""
    try {
      filled = fillManifest(
        readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
        null,
        "1.2.3",
        values,
      )
    } catch (error) {
      fillMessage = error instanceof Error ? error.message : ""
    }
    expect(fillMessage, bad).toMatch(/GITHUB_APP_ID/)
    expect(fillMessage, bad).not.toContain(bad)
    expect(filled, bad).toBe("")
  })

  test("keeps the safe-integer boundary the runtime parser shares", () => {
    // 2^53-1 is the last safe decimal; the 16-digit 2^53 is not safe and the
    // runtime parser (`normalizeDecimalId`) refuses it — same boundary here.
    expect(githubFilled("9007199254740991")).toContain(
      'GITHUB_APP_ID: "9007199254740991"',
    )
    expect(() => githubFilled("9007199254740992")).toThrow(/GITHUB_APP_ID/)
  })

  test.each([
    ["absent", undefined],
    ["empty", ""],
    ["blank", "   "],
  ] as const)(
    "keeps GitHub unconfigured when the App id is %s, whatever the vault values carry",
    (_label, value) => {
      const env = installEnv()
      if (value === undefined) delete env.GITHUB_APP_ID
      else env.GITHUB_APP_ID = value
      const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
      const filled = fillManifest(
        template,
        null,
        "1.2.3",
        collectInstallEnv(env),
      )
      // The raw private key and bindings every installEnv carries stay inert:
      // only the public id configures the feature.
      const githubEnvKeys = Object.keys(parseYaml(filled).env).filter((key) =>
        key.startsWith("GITHUB_APP"),
      )
      expect(githubEnvKeys).toEqual([])
      expect(allowNetBlock(filled)).toBe(allowNetBlock(template))
      expect(manifestSecretNames(filled)).toEqual(ApprovedSecretNames)
    },
  )

  test.each([
    "api.github.com:443",
    '"api.github.com:443"',
    "'api.github.com:443' # existing",
    "API.GitHub.com:443",
    '"API.GITHUB.COM:443"',
  ])("does not duplicate an equivalent App grant %s", (entry) => {
    const template = readFileSync(
      join(root, "edger/manifest.yaml"),
      "utf8",
    ).replace("allowNet:\n", `allowNet:\n  - ${entry}\n`)
    const filled = fillManifest(
      template,
      null,
      "1.2.3",
      githubEnvValues("1234567"),
    )
    const block = allowNetBlock(filled).toLowerCase()
    expect(block.split("api.github.com:443").length - 1).toBe(1)
    expect(manifestSecretNames(filled)).toEqual([
      ...ApprovedSecretNames,
      GithubPrivateKeySecretName,
      GithubBindingsSecretName,
    ])
  })

  test("retains the App vault names already declared once", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const declarations = `  - ${GithubPrivateKeySecretName}\n  - ${GithubBindingsSecretName}\n`
    const configured = template.replace(
      "secrets:\n",
      `secrets:\n${declarations}`,
    )
    const values = githubEnvValues("1234567")
    const filled = fillManifest(configured, null, "1.2.3", values)

    expect(manifestSecretNames(filled).sort()).toEqual(
      [
        ...ApprovedSecretNames,
        GithubPrivateKeySecretName,
        GithubBindingsSecretName,
      ].sort(),
    )
    expect(() =>
      fillManifest(
        configured.replace(declarations, declarations + declarations),
        null,
        "1.2.3",
        values,
      ),
    ).toThrow(
      /manifest secrets mismatch:.*repeated \[GITHUB_APP_PRIVATE_KEY(, )?.*\]/,
    )
  })

  test("filling twice does not duplicate the App grant or vault names", () => {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    const values = githubEnvValues("1234567")
    // A filled `--no-host` manifest drops the hosts marker, so the second
    // fill runs on a hosted fill: what is under test is the fill itself
    // being repeatable, not the host handling.
    const once = fillManifest(template, "cinzel.test", "1.2.3", values)
    const twice = fillManifest(once, "cinzel.test", "1.2.3", values)
    expect(twice).toBe(once)
    expect(allowNetBlock(once).split("api.github.com:443").length - 1).toBe(1)
    expect(manifestSecretNames(once)).toEqual([
      ...ApprovedSecretNames,
      GithubPrivateKeySecretName,
      GithubBindingsSecretName,
    ])
  })

  test("refuses the App vault names in env, whatever the configuration", () => {
    // Unconditional: the collision holds even with GitHub unconfigured.
    for (const name of [GithubPrivateKeySecretName, GithubBindingsSecretName]) {
      expect(() =>
        assertNoSecretEnvCollision(
          `env:\n  "${name}": "fixture-vault-value"\n`,
        ),
      ).toThrow(`manifest secret ${name} must not also appear in env`)
    }
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    for (const configured of [false, true]) {
      const forged = template.replace(
        "env:\n",
        `env:\n  "${GithubPrivateKeySecretName}": "fixture-private-key-value"\n  "${GithubBindingsSecretName}": "fixture-bindings-value"\n`,
      )
      const values = configured
        ? githubEnvValues("1234567")
        : collectInstallEnv(installEnv())
      let message = ""
      try {
        fillManifest(forged, null, "1.2.3", values)
      } catch (error) {
        message = error instanceof Error ? error.message : ""
      }
      expect(message).toMatch(/GITHUB_APP_PRIVATE_KEY must not also appear/)
      expect(message).not.toContain("fixture-private-key-value")
      expect(message).not.toContain("fixture-bindings-value")
    }
  })

  test("redacts a GitHub App private key the operator environment carries", () => {
    expect(
      redactSecrets(`installation token failed: ${githubKey}`, {
        GITHUB_APP_PRIVATE_KEY: githubKey,
      }),
    ).toBe("installation token failed: [redacted]")
    expect(
      redactSecrets(`bindings rejected: ${githubBindings}`, {
        GITHUB_APP_BINDINGS: githubBindings,
      }),
    ).toBe("bindings rejected: [redacted]")
  })

  test("never inherits the App vault values into installer subprocesses", () => {
    const child = buildChildEnv({
      GITHUB_APP_PRIVATE_KEY: "vault-value-never-inherited",
      GITHUB_APP_BINDINGS: "vault-bindings-never-inherited",
      PATH: "/bin",
    })
    expect("GITHUB_APP_PRIVATE_KEY" in child).toBe(false)
    expect("GITHUB_APP_BINDINGS" in child).toBe(false)
  })

  test("packs the configured App into the real zip", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-github-zip-"))
    try {
      const env = { ...installEnv(), GITHUB_APP_ID: " 1234567 " }
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env,
        envValues: collectInstallEnv(env),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        const manifest = unzipEntry(pkg.zipPath, "manifest.yaml")
        expect(manifest).toContain('GITHUB_APP_ID: "1234567"')
        expect(
          allowNetBlock(manifest).split("api.github.com:443").length - 1,
        ).toBe(1)
        expect(manifest).toContain("  - cinzel.edger.svc.cluster.local:8080")
        expect(manifestSecretNames(manifest)).toEqual([
          ...ApprovedSecretNames,
          GithubPrivateKeySecretName,
          GithubBindingsSecretName,
        ])
        expect(manifest).not.toMatch(
          /^ {2}GITHUB_APP_(?:PRIVATE_KEY|BINDINGS):/m,
        )
        expect(manifest).not.toContain(githubKey)
        expect(manifest).not.toContain(githubBindings)
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  test("packs the configured App, bot and bridge together into the real zip", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-all3-zip-"))
    try {
      const env = {
        ...installEnv(),
        COLLAB_ENABLED: "true",
        COLLAB_LIVE_RPC_URL: "https://hub.test",
        TELEGRAM_BOT_USERNAME: "cinzel_notify_bot",
        GITHUB_APP_ID: "1234567",
      }
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env,
        envValues: collectInstallEnv(env),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        const manifest = unzipEntry(pkg.zipPath, "manifest.yaml")
        const block = allowNetBlock(manifest)
        for (const destination of [
          "hub.test:443",
          "api.telegram.org:443",
          "api.github.com:443",
        ])
          expect(block.split(destination).length - 1, destination).toBe(1)
        expect(manifestSecretNames(manifest)).toEqual([
          ...ApprovedSecretNames,
          BridgeSecretName,
          TelegramSecretName,
          GithubPrivateKeySecretName,
          GithubBindingsSecretName,
        ])
        expect(manifest).not.toContain(githubKey)
        expect(manifest).not.toContain(githubBindings)
        expect(manifest).not.toContain(botToken)
        expect(manifest).toContain('GITHUB_APP_ID: "1234567"')
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // F1 (review cin76package-rev): a self-hosted template may indent its list
  // items with four spaces; an inserted grant or declaration must join the
  // block at the block's own indentation, never at a fixed two spaces.
  function reindentListBlock(
    text: string,
    block: string,
    indent: string,
  ): string {
    const out: string[] = []
    let inBlock = false
    for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
      if (/^[^ \t]/.test(line) && !line.startsWith("#")) {
        inBlock = new RegExp(`^${block}:`).test(line)
        out.push(line)
        continue
      }
      out.push(
        inBlock && line.startsWith("  - ") ? indent + line.slice(2) : line,
      )
    }
    return out.join("\n")
  }

  function reindentedTemplate(indent: string): string {
    const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
    return reindentListBlock(
      reindentListBlock(template, "allowNet", indent),
      "secrets",
      indent,
    )
  }

  const featureMatrix: ReadonlyArray<
    readonly [string, Record<string, string>]
  > = [
    ["neither", {}],
    [
      "bridge",
      { COLLAB_ENABLED: "true", COLLAB_LIVE_RPC_URL: "https://hub.test" },
    ],
    ["telegram", { TELEGRAM_BOT_USERNAME: "cinzel_notify_bot" }],
    [
      "both",
      {
        COLLAB_ENABLED: "true",
        COLLAB_LIVE_RPC_URL: "https://hub.test",
        TELEGRAM_BOT_USERNAME: "cinzel_notify_bot",
      },
    ],
  ]

  test.each([2, 4])(
    "inserts grants and declarations at the template's own %s-space indent",
    (spaces) => {
      const indent = " ".repeat(spaces)
      const template = reindentedTemplate(indent)
      for (const [label, change] of featureMatrix) {
        const filled = fillManifest(
          template,
          null,
          "1.2.3",
          collectInstallEnv({ ...installEnv(), ...change }),
        )
        const lines = filled.split("\n")
        const count = (line: string): number =>
          lines.filter((item) => item === line).length
        expect(count(`${indent}- "hub.test:443"`), label).toBe(
          label === "bridge" || label === "both" ? 1 : 0,
        )
        expect(count(`${indent}- "api.telegram.org:443"`), label).toBe(
          label === "telegram" || label === "both" ? 1 : 0,
        )
        expect(count(`${indent}- COLLAB_LIVE_RPC_SECRET`), label).toBe(
          label === "bridge" || label === "both" ? 1 : 0,
        )
        expect(count(`${indent}- TELEGRAM_BOT_TOKEN`), label).toBe(
          label === "telegram" || label === "both" ? 1 : 0,
        )
        // Every item of the two lists keeps the template indent: a fixed
        // two-space insertion would show up as a foreign-indented line.
        for (const block of ["allowNet", "secrets"]) {
          const section = filled.split(`${block}:\n`)[1]?.split(/^\S/m)[0] ?? ""
          for (const line of section.split("\n")) {
            if (!/^\s+-\s/.test(line)) continue
            expect(
              line.startsWith(`${indent}- `),
              `${label} ${block} item ${JSON.stringify(line)}`,
            ).toBe(true)
          }
        }
        // Existing items and the comment run around the lists survive.
        expect(filled).toContain(
          `${indent}- cinzel.edger.svc.cluster.local:8080`,
        )
        expect(filled).toContain(`${indent}- BETTER_AUTH_SECRET`)
        expect(filled).toContain("# DJA-612: webhook deliveries leave")
        expect(filled).toContain("# The persistent EdgeR worker needs only")
        // The real ZIP consumer parses the filled manifest.
        const parsed: { allowNet: string[]; secrets: string[] } =
          parseYaml(filled)
        expect(parsed.allowNet.filter((g) => g === "hub.test:443").length).toBe(
          label === "bridge" || label === "both" ? 1 : 0,
        )
        expect(
          parsed.allowNet.filter((g) => g === "api.telegram.org:443").length,
        ).toBe(label === "telegram" || label === "both" ? 1 : 0)
        const expectedSecrets: string[] = [...ApprovedSecretNames]
        if (label === "bridge" || label === "both")
          expectedSecrets.push(BridgeSecretName)
        if (label === "telegram" || label === "both")
          expectedSecrets.push(TelegramSecretName)
        expect(parsed.secrets, label).toEqual(expectedSecrets)
      }
    },
  )

  test("does not add a bot grant to a four-space list that already has the destination", () => {
    const template = reindentedTemplate("    ").replace(
      "allowNet:\n",
      'allowNet:\n    - "API.Telegram.org:443" # self-hosted\n',
    )
    const filled = fillManifest(
      template,
      null,
      "1.2.3",
      telegramEnvValues("cinzel_notify_bot"),
    )
    const block = allowNetBlock(filled)
    expect(block.toLowerCase().split("api.telegram.org:443").length - 1).toBe(1)
    expect(block).toContain('    - "API.Telegram.org:443" # self-hosted')
    expect(block).not.toMatch(/^ {2}- /m)
    expect(() => parseYaml(filled)).not.toThrow()
  })

  test("packs a four-space template into the real zip as valid YAML", () => {
    const fixture = mkdtempSync(join(tmpdir(), "cinzel-edger-indent-fx-"))
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-indent-zip-"))
    try {
      writeFileSync(join(fixture, "manifest.yaml"), reindentedTemplate("    "))
      writeFileSync(join(fixture, "deno.json"), "{}\n")
      const env = {
        ...installEnv(),
        TELEGRAM_BOT_USERNAME: "cinzel_notify_bot",
      }
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env,
        envValues: collectInstallEnv(env),
        host: null,
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        const manifest = unzipEntry(pkg.zipPath, "manifest.yaml")
        expect(() => parseYaml(manifest)).not.toThrow()
        expect(manifest).toContain('    - "api.telegram.org:443"')
        expect(manifest).toContain("    - TELEGRAM_BOT_TOKEN")
        expect(manifest).not.toMatch(
          /^ {2}- (?:api\.telegram\.org|BETTER_AUTH)/m,
        )
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // F2 (review cin76package-rev): the build spawn must reach the build script
  // with the filtered environment and without dotenv re-entry, observed by
  // the real subprocess chain, not by a direct call of the filter helper.
  const buildMarker = "cinzel-dotenv-marker-fixture"
  const gatewayValue = "cinzel-fixture-gateway-key-value"

  const BUILD_OBSERVER = `import { writeFileSync } from "node:fs"
import { join } from "node:path"
const seen = {
  marker: process.env.CINZEL_EDGER_BUILD_MARKER !== undefined,
  token: process.env.TELEGRAM_BOT_TOKEN !== undefined,
}
writeFileSync(join(process.cwd(), "observed.json"), JSON.stringify(seen))
console.log("observed marker=" + seen.marker + " token=" + seen.token)
`

  test("runBuild keeps the dotenv marker and installer secrets out of the build child", async () => {
    const buildRoot = mkdtempSync(join(tmpdir(), "cinzel-edger-buildroot-"))
    const artifact = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-buildtemp-"))
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
      installStatus: 201,
    })
    try {
      mkdirSync(join(buildRoot, "scripts"))
      writeFileSync(
        join(buildRoot, "package.json"),
        `${JSON.stringify({
          name: "fixture-build",
          scripts: { "build:edger": "bun scripts/build-edger.ts" },
        })}\n`,
      )
      writeFileSync(
        join(buildRoot, ".env"),
        `CINZEL_EDGER_BUILD_MARKER=${buildMarker}\n`,
      )
      writeFileSync(join(buildRoot, "scripts/build-edger.ts"), BUILD_OBSERVER)
      const captured = await capture(() =>
        installEdger({
          artifactDir: artifact,
          build: true,
          env: {
            ...installEnv(),
            PATH: process.env.PATH ?? "/bin",
            HOME: process.env.HOME ?? buildRoot,
            TMPDIR: process.env.TMPDIR ?? "/tmp",
            LANG: process.env.LANG ?? "C",
          },
          host: null,
          repoRoot: buildRoot,
          rootKey,
          staged: false,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(captured.error).toBeUndefined()
      const observed: { marker: boolean; token: boolean } = JSON.parse(
        readFileSync(join(buildRoot, "observed.json"), "utf8"),
      )
      expect(observed.marker).toBe(false)
      expect(observed.token).toBe(false)
      expect(captured.logs).not.toContain(buildMarker)
      expect(captured.logs).not.toContain(botToken)
    } finally {
      await admin.stop()
      rmSync(buildRoot, { recursive: true, force: true })
      rmSync(artifact, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  const VITE_STUB = `import { mkdirSync, writeFileSync } from "node:fs"
const seen = {
  marker: process.env.CINZEL_EDGER_BUILD_MARKER !== undefined,
  token: process.env.TELEGRAM_BOT_TOKEN !== undefined,
  value: process.env.AI_GATEWAY_API_KEY !== undefined,
}
writeFileSync("vite-observed.json", JSON.stringify(seen))
mkdirSync("dist/edger/server", { recursive: true })
mkdirSync("dist/edger/client", { recursive: true })
writeFileSync("dist/edger/server/app-chunk.js", "export default { fetch }\\n")
console.log(
  "vite stub marker=" + seen.marker + " token=" + seen.token,
)
`

  // A Vite stand-in that always writes the synthetic key literal into a
  // client asset, without reading the caller environment at all.
  const LEAKY_VITE_STUB = `${VITE_STUB}import { writeFileSync as w2 } from "node:fs"
w2("dist/edger/client/fixture.js", "const k = \\"${gatewayValue}\\";\\n")
`

  // A fake `zip` first on PATH records the environment names and the argv
  // values of the packaging child and leaves a tiny artifact where the
  // script expects the real one.
  const ZIP_STUB = `#!/bin/sh
m=false; t=false; v=false; f=false
[ -n "$CINZEL_EDGER_BUILD_MARKER" ] && m=true
[ -n "$TELEGRAM_BOT_TOKEN" ] && t=true
[ -n "$AI_GATEWAY_API_KEY" ] && v=true
for x in "$@"; do
  case "$x" in
    *${buildMarker}*|*${botToken}*|*${gatewayValue}*) f=true ;;
  esac
done
printf '{"marker":%s,"token":%s,"value":%s,"argv":%s}' \\
  "$m" "$t" "$v" "$f" > "$(dirname "$3")/zip-observed.json"
printf 'zip stub\\n' > "$3"
`

  const buildChainEnv = (
    fixture: string,
    overrides: Record<string, string> = {},
  ): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {
      PATH: `${join(fixture, "bin")}:${process.env.PATH ?? "/bin"}`,
      HOME: process.env.HOME ?? fixture,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      LANG: process.env.LANG ?? "C",
      TELEGRAM_BOT_TOKEN: botToken,
      AI_GATEWAY_API_KEY: gatewayValue,
      ...overrides,
    }
    // An override set to "" declares the variable absent from the caller
    // environment: drop it instead of shipping it empty, so a dotenv case
    // resolves the value only through the file.
    for (const [key, value] of Object.entries(env)) {
      if (value === "") delete env[key]
    }
    return env
  }

  function buildChainFixture(viteStub = VITE_STUB): {
    fixture: string
    envFile: string
  } {
    const fixture = mkdtempSync(join(tmpdir(), "cinzel-edger-buildchain-"))
    mkdirSync(join(fixture, "scripts"), { recursive: true })
    mkdirSync(join(fixture, "bin"), { recursive: true })
    mkdirSync(join(fixture, "edger"), { recursive: true })
    mkdirSync(join(fixture, "node_modules/vite/bin"), { recursive: true })
    writeFileSync(
      join(fixture, "package.json"),
      `${JSON.stringify({
        name: "fixture-chain",
        scripts: {
          "build:edger": "bun scripts/build-edger.ts",
          "edger:install": "bun scripts/edger-install.ts",
        },
      })}\n`,
    )
    const envFile = join(fixture, ".env")
    writeFileSync(envFile, `CINZEL_EDGER_BUILD_MARKER=${buildMarker}\n`)
    writeFileSync(
      join(fixture, "scripts/build-edger.ts"),
      readFileSync(join(root, "scripts/build-edger.ts"), "utf8"),
    )
    // The real script reaches its env filter and its parent-side scanner
    // through the shared modules: copy them so the fixture resolves the
    // same graph the real consumer runs.
    mkdirSync(join(fixture, "scripts/lib"), { recursive: true })
    for (const name of ["child-env.ts", "edger-manifest.ts", "redact.ts"]) {
      writeFileSync(
        join(fixture, "scripts/lib", name),
        readFileSync(join(root, "scripts/lib", name), "utf8"),
      )
    }
    writeFileSync(
      join(fixture, "scripts/check-client-secrets.ts"),
      readFileSync(join(root, "scripts/check-client-secrets.ts"), "utf8"),
    )
    // The installer CLI is exercised end to end too: copy its module graph
    // so the fixture resolves the same imports the real command runs.
    writeFileSync(
      join(fixture, "scripts/edger-install.ts"),
      readFileSync(join(root, "scripts/edger-install.ts"), "utf8"),
    )
    mkdirSync(join(fixture, "src/lib"), { recursive: true })
    writeFileSync(
      join(fixture, "src/lib/telegram-bot-username.ts"),
      readFileSync(join(root, "src/lib/telegram-bot-username.ts"), "utf8"),
    )
    mkdirSync(join(fixture, "src/server/blob"), { recursive: true })
    writeFileSync(
      join(fixture, "src/server/blob/config.ts"),
      readFileSync(join(root, "src/server/blob/config.ts"), "utf8"),
    )
    writeFileSync(join(fixture, "node_modules/vite/bin/vite.js"), viteStub)
    writeFileSync(
      join(fixture, "edger/manifest.yaml"),
      readFileSync(join(root, "edger/manifest.yaml"), "utf8"),
    )
    const zipStub = join(fixture, "bin", "zip")
    // Besides the marker artifact, the stub appends its zip-path argument
    // and working directory to a per-fixture call log, so a test can
    // count packaging calls, tell a build-side zip (under dist) from the
    // install-package zip (under the temporary directory), and see which
    // directory was packed.
    writeFileSync(
      zipStub,
      `${ZIP_STUB}echo "$3 $PWD" >> '${join(fixture, "zip-calls.log")}'\n`,
    )
    chmodSync(zipStub, 0o755)
    return { fixture, envFile }
  }

  test("the EdgeR build script keeps dotenv re-entry and inherited secrets out of its subprocesses", () => {
    const { fixture } = buildChainFixture()
    try {
      const run = spawnSync("bun", ["run", "build:edger"], {
        cwd: fixture,
        encoding: "utf8",
        env: buildChainEnv(fixture),
      })
      expect(run.stdout).not.toContain(buildMarker)
      expect(run.stderr).not.toContain(buildMarker)
      expect(run.stdout).not.toContain(gatewayValue)
      expect(run.stderr).not.toContain(gatewayValue)
      expect(run.status, run.stderr).toBe(0)
      for (const file of ["vite-observed.json", "dist/zip-observed.json"]) {
        const observed: {
          marker: boolean
          token: boolean
          value: boolean
          argv?: boolean
        } = JSON.parse(readFileSync(join(fixture, file), "utf8"))
        expect(observed.marker, file).toBe(false)
        expect(observed.token, file).toBe(false)
        expect(observed.value, file).toBe(false)
      }
      // The packaging child must not even receive the values as arguments.
      const zipObserved = JSON.parse(
        readFileSync(join(fixture, "dist", "zip-observed.json"), "utf8"),
      ) as { argv: boolean }
      expect(zipObserved.argv).toBe(false)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  // F1 (review cin76package-rev): the scan runs in the build process
  // itself, on the environment Bun's own dotenv loader resolved for it.
  // The cases cover the dotenv shapes a hand-rolled re-parse used to
  // misread (a trailing comment, surrounding quotes): the asset holds the
  // resolved value, so the build must refuse whatever spelling the file
  // used. The caller-environment case keeps the exported path.
  const dotenvCases = [
    [
      "a dotenv comment form",
      `AI_GATEWAY_API_KEY=${gatewayValue} # fixture comment\n`,
    ],
    ["a dotenv quoted form", `AI_GATEWAY_API_KEY="${gatewayValue}"\n`],
  ] as const
  test.each([["the caller environment", ""], ...dotenvCases] as const)(
    "the EdgeR build rejects a client asset holding the configured key from %s and leaves no zip",
    (_source, keyLine) => {
      const { fixture, envFile } = buildChainFixture(LEAKY_VITE_STUB)
      try {
        writeFileSync(
          envFile,
          `CINZEL_EDGER_BUILD_MARKER=${buildMarker}\n${keyLine}`,
        )
        const run = spawnSync("bun", ["run", "build:edger"], {
          cwd: fixture,
          encoding: "utf8",
          env: buildChainEnv(
            fixture,
            keyLine === "" ? {} : { AI_GATEWAY_API_KEY: "" },
          ),
        })
        const output = `${run.stdout}${run.stderr}`
        expect(run.status, output).not.toBe(0)
        expect(output).toContain(join("dist", "edger", "client", "fixture.js"))
        expect(output).not.toContain(gatewayValue)
        expect(existsSync(join(fixture, "dist", "cinzel-edger.zip"))).toBe(
          false,
        )
        expect(existsSync(join(fixture, "dist", "zip-observed.json"))).toBe(
          false,
        )
        // The scan rejects before the zip call: the stub never ran at all.
        expect(existsSync(join(fixture, "zip-calls.log"))).toBe(false)
      } finally {
        rmSync(fixture, { recursive: true, force: true })
      }
    },
  )

  // Control for the direct build (no installer, no flag): the scan passes
  // on synthetic fixture values, the ZIP is produced, and the stub ran
  // exactly once, for that ZIP.
  test("the direct EdgeR build zips once when the client assets are clean", () => {
    const { fixture } = buildChainFixture()
    try {
      const run = spawnSync("bun", ["run", "build:edger"], {
        cwd: fixture,
        encoding: "utf8",
        env: buildChainEnv(fixture),
      })
      const output = `${run.stdout}${run.stderr}`
      expect(run.status, output).toBe(0)
      expect(existsSync(join(fixture, "dist", "cinzel-edger.zip"))).toBe(true)
      const calls = readFileSync(join(fixture, "zip-calls.log"), "utf8")
        .trim()
        .split("\n")
      expect(calls).toHaveLength(1)
      // The single call is the build's own zip: the exact path the script
      // passes, packed from the inspected `dist/edger` tree (the shell's
      // PWD may resolve symlinked temp prefixes, so the cwd is matched by
      // suffix).
      expect(calls.join("\n")).toContain(
        join(fixture, "dist", "cinzel-edger.zip"),
      )
      expect(calls.join("\n")).toMatch(/\/dist\/edger$/)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  // F1 (review cin76package-rev): the installer inspects the artifact in
  // its own process, on the values its config loader resolved and the
  // caller authorized, before it zips or posts anything. The build child
  // runs allowlisted and cannot see the values, so without this in-process
  // scan the leaky asset below would reach the Admin. The cases vary the
  // configuration source (dotenv forms, exported environment) and keep a
  // clean control on loopback.
  const cliBaseEnv = `ENV=test\nAPP_URL=https://cinzel.test\nDATABASE_URL=libsql://db.cinzel.test/fixture\n`
  test.each([
    [
      "a dotenv comment form",
      `AI_GATEWAY_API_KEY=${gatewayValue} # fixture comment\n`,
      { AI_GATEWAY_API_KEY: "" },
    ],
    [
      "a dotenv quoted form",
      `AI_GATEWAY_API_KEY="${gatewayValue}"\n`,
      { AI_GATEWAY_API_KEY: "" },
    ],
    ["the exported environment", "", {}],
  ] as const)(
    "the installer CLI refuses a client asset holding the configured key from %s before uploading",
    async (_source, keyLine, overrides) => {
      const admin = await startFakeAdmin({
        installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
        installStatus: 201,
      })
      const { fixture, envFile } = buildChainFixture(LEAKY_VITE_STUB)
      try {
        writeFileSync(envFile, `${cliBaseEnv}${keyLine}`)
        const run = spawnSync(
          "bun",
          [
            "run",
            "edger:install",
            "--",
            "--url",
            admin.baseUrl,
            "--no-host",
            "--version",
            "1.2.3",
          ],
          {
            cwd: fixture,
            encoding: "utf8",
            env: buildChainEnv(fixture, {
              EDGER_ROOT_KEY: rootKey,
              ...overrides,
            }),
          },
        )
        const output = `${run.stdout}${run.stderr}`
        expect(run.status, output).not.toBe(0)
        expect(output).toContain(join("dist", "edger", "client", "fixture.js"))
        expect(output).not.toContain(gatewayValue)
        expect(output).not.toContain(rootKey)
        expect(admin.requests()).toHaveLength(0)
        // The refusal happens before any packaging: the build child
        // delivered the directory only, so no zip was called and no new
        // ZIP exists anywhere on the fixture.
        expect(existsSync(join(fixture, "dist", "cinzel-edger.zip"))).toBe(
          false,
        )
        expect(existsSync(join(fixture, "dist", "zip-observed.json"))).toBe(
          false,
        )
        expect(existsSync(join(fixture, "zip-calls.log"))).toBe(false)
      } finally {
        await admin.stop()
        rmSync(fixture, { recursive: true, force: true })
      }
    },
    30_000,
  )

  test("the installer CLI uploads a clean build configured through a dotenv comment form", async () => {
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
      installStatus: 201,
    })
    const { fixture, envFile } = buildChainFixture()
    try {
      writeFileSync(
        envFile,
        `${cliBaseEnv}CINZEL_EDGER_BUILD_MARKER=${buildMarker}\nAI_GATEWAY_API_KEY=${gatewayValue} # fixture comment\n`,
      )
      const run = spawnSync(
        "bun",
        [
          "run",
          "edger:install",
          "--",
          "--url",
          admin.baseUrl,
          "--no-host",
          "--version",
          "1.2.3",
        ],
        {
          cwd: fixture,
          encoding: "utf8",
          env: buildChainEnv(fixture, {
            EDGER_ROOT_KEY: rootKey,
            AI_GATEWAY_API_KEY: "",
          }),
        },
      )
      const output = `${run.stdout}${run.stderr}`
      expect(run.status, output).toBe(0)
      expect(output).toContain("cinzel 1.2.3 201")
      expect(output).not.toContain(gatewayValue)
      expect(output).not.toContain(buildMarker)
      expect(admin.requests()).toHaveLength(1)
      // Exactly one packaging call happened: the install package, under
      // the temporary directory, packed from the copied artifact tree the
      // parent scan inspected (the worker directory; the shell's PWD may
      // resolve symlinked temp prefixes, so it is matched by suffix). The
      // build child delivered the directory only, so nothing was zipped
      // under the fixture's dist.
      const calls = readFileSync(join(fixture, "zip-calls.log"), "utf8")
        .trim()
        .split("\n")
      expect(calls).toHaveLength(1)
      expect(calls.join("\n")).not.toContain(join(fixture, "dist"))
      expect(calls.join("\n")).toMatch(/\/cinzel-edger\.zip \/\S*\/worker$/)
      expect(existsSync(join(fixture, "dist", "cinzel-edger.zip"))).toBe(false)
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
    }
  }, 30_000)

  test("refuses a prebuilt artifact holding the configured key before posting", async () => {
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
      installStatus: 201,
    })
    const fixture = writeFixture()
    mkdirSync(join(fixture, "client"))
    writeFileSync(
      join(fixture, "client", "fixture.js"),
      `const k = "${gatewayValue}";\n`,
    )
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-scan-"))
    try {
      const captured = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env: { ...installEnv(), AI_GATEWAY_API_KEY: gatewayValue },
          host: "cinzel.app",
          rootKey,
          staged: false,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(captured.error).toBeDefined()
      const message = `${captured.error}`
      expect(message).toContain(join("client", "fixture.js"))
      expect(message).not.toContain(gatewayValue)
      expect(admin.requests()).toHaveLength(0)
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // CIN-139 F1 (mutation captured: a scan carrying only the raw bytes let
  // a ready package embed the vault material as a JS/JSON string literal
  // and post it to the Admin). Each value goes into its own prebuilt
  // client asset in its serialized spelling; the install must refuse in
  // this process, before the upload, naming the file and printing neither
  // spelling.
  test.each([
    ["GITHUB_APP_PRIVATE_KEY", githubKey],
    ["GITHUB_APP_BINDINGS", githubBindings],
  ])(
    "refuses a prebuilt artifact whose client serialized %s before posting",
    async (name, value) => {
      const admin = await startFakeAdmin({
        installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
        installStatus: 201,
      })
      const fixture = writeFixture()
      mkdirSync(join(fixture, "client"))
      const serialized = JSON.stringify(value)
      writeFileSync(
        join(fixture, "client", "fixture.js"),
        `const material = ${serialized};\n`,
      )
      const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-scan-"))
      try {
        const captured = await capture(() =>
          installEdger({
            artifactDir: fixture,
            build: false,
            env: { ...installEnv(), [name]: value },
            host: "cinzel.app",
            rootKey,
            staged: false,
            tempParent: scratch,
            url: admin.baseUrl,
            version: "1.2.3",
          }),
        )
        expect(captured.error).toBeDefined()
        const message = `${captured.error}`
        expect(message).toContain(join("client", "fixture.js"))
        expect(message).not.toContain(value)
        expect(message).not.toContain(serialized)
        // Refusal before upload: the Admin never saw a request, and no
        // packaging directory was left behind.
        expect(admin.requests()).toHaveLength(0)
        expect(readdirSync(scratch)).toEqual([])
      } finally {
        await admin.stop()
        rmSync(fixture, { recursive: true, force: true })
        rmSync(scratch, { recursive: true, force: true })
      }
    },
    20_000,
  )

  test("creates the temporary directory 0700 and restores the umask", () => {
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-umask-"))
    const broken = mkdtempSync(join(tmpdir(), "cinzel-edger-broken-"))
    const before = process.umask()
    try {
      const pkg = createInstallPackage({
        artifactDir: fixture,
        env: installEnv(),
        envValues: collectInstallEnv(installEnv()),
        host: "cinzel.app",
        tempParent: scratch,
        version: "1.2.3",
      })
      try {
        expect(process.umask()).toBe(before)
        expect(statSync(pkg.parent).mode & 0o777).toBe(0o700)
      } finally {
        rmSync(pkg.parent, { recursive: true, force: true })
      }
      expect(() =>
        createInstallPackage({
          artifactDir: broken,
          env: installEnv(),
          envValues: collectInstallEnv(installEnv()),
          host: "cinzel.app",
          tempParent: scratch,
          version: "1.2.3",
        }),
      ).toThrow(/manifest template is missing/)
      expect(process.umask()).toBe(before)
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
      rmSync(broken, { recursive: true, force: true })
    }
  })

  test("posts a zip whose manifest is filled and does not print secrets", async () => {
    const echoed = secrets.join(" ")
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({
        echo: echoed,
        name: "cinzel",
        staged: false,
        version: "1.2.3",
      }),
      installStatus: 201,
    })
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-run-"))
    try {
      const captured = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env: installEnv(),
          host: "cinzel.app",
          rootKey: `${rootKey}\n`,
          staged: false,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(captured.error).toBeUndefined()
      expect(captured.logs).toContain("cinzel 1.2.3 201")
      expectClean(captured.logs)
      expect(readdirSync(scratch)).toEqual([])

      const requests = admin.requests()
      expect(requests).toHaveLength(1)
      const posted = requests[0]
      if (!posted) throw new Error("missing install request")
      expect(posted.method).toBe("POST")
      expect(posted.pathname).toBe("/api/admin/workers/install")
      expect(posted.search).toBe("")
      expect(posted.authorization).toBe(`Bearer ${rootKey}`)
      expect(posted.contentType).toContain("application/zip")
      expect(posted.origin).toBeNull()

      const zipPath = join(fixture, "posted.zip")
      writeFileSync(zipPath, posted.body)
      const manifest = unzipEntry(zipPath, "manifest.yaml")
      expect(manifest).toContain("hosts:")
      expect(manifest).toContain('  - "cinzel.app"')
      expect(manifest).toContain('version: "1.2.3"')
      expect(manifest).not.toContain(secret)
      expect(manifest).toContain(`DATABASE_URL: "${databaseUrl}"`)
      expect(manifest).not.toContain("TRUSTED_ORIGINS")
      expect(manifest).not.toContain("CINZEL_MCP_API_KEY")
      expect(manifest).not.toContain(rootKey)
      expect(manifest).not.toMatch(/:\s*""/)
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 20_000)

  test("reports HTTP 409 without promoting or printing secrets", async () => {
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({
        code: "COLLISION",
        message: `cinzel@1.2.3 already installed ${secrets.join(" ")}`,
      }),
      installStatus: 409,
    })
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-409-"))
    try {
      const captured = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env: installEnv(),
          host: "cinzel.app",
          rootKey,
          staged: true,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      const message =
        captured.error instanceof Error ? captured.error.message : ""
      expect(message).toMatch(/HTTP 409 COLLISION/)
      expectClean(message)
      expectClean(captured.logs)
      expect(admin.requests()).toHaveLength(1)
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 20_000)

  test("installs staged and then promotes", async () => {
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({
        echo: secrets.join(" "),
        name: "cinzel",
        staged: true,
        version: "1.2.3",
      }),
      installStatus: 201,
      promoteBody: JSON.stringify({
        defaultVersion: "1.2.3",
        echo: secrets.join(" "),
        name: "cinzel",
        status: "promoted",
        version: "1.2.3",
      }),
      promoteStatus: 200,
    })
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-staged-"))
    try {
      const captured = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env: installEnv(),
          host: "cinzel.app",
          rootKey,
          staged: true,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(captured.error).toBeUndefined()
      expect(captured.logs).toContain("cinzel 1.2.3 201")
      expect(captured.logs).toContain("cinzel 1.2.3 200")
      expectClean(captured.logs)
      const requests = admin.requests()
      expect(requests).toHaveLength(2)
      const install = requests[0]
      const promote = requests[1]
      if (!install || !promote) throw new Error("missing requests")
      expect(install.search).toBe("?staged=true")
      expect(install.authorization).toBe(`Bearer ${rootKey}`)
      expect(promote.pathname).toBe("/api/admin/workers/cinzel/promote")
      expect(promote.search).toBe("?version=1.2.3")
      expect(promote.authorization).toBe(`Bearer ${rootKey}`)
      expect(promote.origin).toBeNull()
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 20_000)

  test("installs staged without promoting when requested", async () => {
    // Mutation captured: dropping the no-promote guard sends a second request that changes the default version.
    const admin = await startFakeAdmin({
      installBody: JSON.stringify({
        name: "cinzel",
        staged: true,
        version: "1.2.3",
      }),
      installStatus: 201,
    })
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-stage-only-"))
    try {
      const captured = await capture(() =>
        installEdger({
          artifactDir: fixture,
          build: false,
          env: installEnv(),
          host: null,
          noPromote: true,
          rootKey,
          staged: true,
          tempParent: scratch,
          url: admin.baseUrl,
          version: "1.2.3",
        }),
      )
      expect(captured.error).toBeUndefined()
      expect(captured.logs).toContain("cinzel 1.2.3 201")
      expect(captured.logs).not.toContain("cinzel 1.2.3 200")
      expectClean(captured.logs)
      const requests = admin.requests()
      expect(requests).toHaveLength(1)
      const install = requests[0]
      if (!install) throw new Error("missing install request")
      expect(install.pathname).toBe("/api/admin/workers/install")
      expect(install.search).toBe("?staged=true")
      expect(install.authorization).toBe(`Bearer ${rootKey}`)
      expect(readdirSync(scratch)).toEqual([])
    } finally {
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 20_000)

  test("refuses a direct no-promote install that is not staged", async () => {
    const fixture = writeFixture()
    try {
      await expect(
        installEdger({
          artifactDir: fixture,
          build: false,
          env: installEnv(),
          host: null,
          noPromote: true,
          rootKey,
          staged: false,
          url: "http://127.0.0.1:9",
          version: "1.2.3",
        }),
      ).rejects.toThrow(/--no-promote requires --staged/)
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  })

  test("removes the temporary package when SIGINT arrives mid-upload", async () => {
    const admin = await startFakeAdmin({
      delayMs: 15_000,
      installBody: JSON.stringify({ name: "cinzel", version: "1.2.3" }),
      installStatus: 201,
    })
    const fixture = writeFixture()
    const scratch = mkdtempSync(join(tmpdir(), "cinzel-edger-sigint-"))
    chmodSync(scratch, 0o700)
    const helper = mkdtempSync(join(tmpdir(), "cinzel-edger-sigint-run-"))
    let child: ReturnType<typeof spawn> | undefined
    try {
      const keyFile = join(helper, "root-key")
      writeFileSync(keyFile, `${rootKey}\n`, { mode: 0o600 })
      const runner = join(helper, "runner.ts")
      writeFileSync(
        runner,
        [
          `import { installEdger } from ${JSON.stringify(join(root, "scripts/edger-install.ts"))}`,
          "await installEdger({",
          `  artifactDir: ${JSON.stringify(fixture)},`,
          "  build: false,",
          "  env: process.env,",
          '  host: "cinzel.app",',
          '  rootKey: process.env.EDGER_ROOT_KEY ?? "",',
          `  tempParent: ${JSON.stringify(scratch)},`,
          `  url: ${JSON.stringify(admin.baseUrl)},`,
          '  version: "1.2.3",',
          "  staged: false,",
          "})",
          "",
        ].join("\n"),
      )
      child = spawn("bun", ["--no-env-file", runner], {
        cwd: root,
        env: {
          ...installEnv(),
          EDGER_ROOT_KEY: rootKey,
          HOME: process.env.HOME ?? "",
          PATH: process.env.PATH ?? "",
        } as unknown as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let stderr = ""
      child.stderr?.setEncoding("utf8")
      child.stderr?.on("data", (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-2000)
      })
      child.stdout?.on("data", () => {})
      const started = Date.now()
      let pkgDir = ""
      while (!pkgDir) {
        const found = readdirSync(scratch).find((name) =>
          name.startsWith("cinzel-edger-install-"),
        )
        if (found) {
          pkgDir = join(scratch, found)
          break
        }
        if (child.exitCode !== null) {
          throw new Error(`installer exited early: ${stderr}`)
        }
        if (Date.now() - started > 10_000) {
          throw new Error("installer did not create the package")
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      expect(statSync(pkgDir).mode & 0o777).toBe(0o700)
      // Deterministic gate: the installer registers its SIGINT/SIGTERM
      // handlers before the upload fetch (see watchTempForSignals in
      // edger-install.ts), so waiting until the fake admin has received
      // the upload (meta file written after the body is read, before the
      // delay) guarantees the handlers are registered before SIGINT.
      const uploadStart = Date.now()
      for (;;) {
        if (child.exitCode !== null) {
          throw new Error(`installer exited before the upload: ${stderr}`)
        }
        let received = false
        try {
          received = admin.requests().length >= 1
        } catch {
          received = false
        }
        if (received) break
        if (Date.now() - uploadStart > 15_000) {
          throw new Error("fake admin did not receive the upload")
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      child.kill("SIGINT")
      const exitCode = await new Promise<unknown>((resolve) => {
        const timer = setTimeout(() => resolve(child?.exitCode), 10_000)
        child?.once("exit", (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      if (exitCode !== 130) {
        throw new Error(`expected exit 130, got ${String(exitCode)}: ${stderr}`)
      }
      expect(readdirSync(scratch)).toEqual([])
      expectClean(stderr)
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGKILL")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2000)
          child?.once("exit", () => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      await admin.stop()
      rmSync(fixture, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
      rmSync(helper, { recursive: true, force: true })
    }
  }, 30_000)

  test("the CLI reports a missing env without printing secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-edger-cli-"))
    const keyFile = join(dir, "root-key")
    writeFileSync(keyFile, `${rootKey}\n`, { mode: 0o600 })
    try {
      const result = spawnSync(
        "bun",
        [
          "--no-env-file",
          "scripts/edger-install.ts",
          "--",
          "--url",
          "http://127.0.0.1:9",
          "--host",
          "cinzel.app",
          "--version",
          "1.2.3",
          "--no-build",
          "--root-key-file",
          keyFile,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            APP_URL: appUrl,
            AUTH_EMAIL_FROM: email,
            BETTER_AUTH_SECRET: secret,
            CLOUDFLARE_ACCOUNT_ID: cfAccount,
            CLOUDFLARE_EMAIL_API_TOKEN: cfEmailToken,
            DATABASE_AUTH_TOKEN: token,
            DATABASE_URL: databaseUrl,
            HOME: process.env.HOME ?? "",
            PATH: process.env.PATH ?? "",
          } as unknown as NodeJS.ProcessEnv,
        },
      )
      const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
      expect(result.status).not.toBe(0)
      expect(output).toMatch(/ENV is required/)
      expectClean(output)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test("declares the Gateway credential in the vault and rejects it as configuration", () => {
  const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
  expect(manifestSecretNames(template)).toContain("AI_GATEWAY_API_KEY")
  expect(ApprovedSecretNames).toContain("AI_GATEWAY_API_KEY")
  expect(() =>
    assertNoSecretEnvCollision('env:\n  "AI_GATEWAY_API_KEY": ""\n'),
  ).toThrow("manifest secret AI_GATEWAY_API_KEY must not also appear in env")
  expect(
    fillManifest(
      template,
      null,
      "1.2.3",
      new Map([
        ...Object.entries(installEnv()),
        ["AI_CHAT_MODELS", "vendor/a,vendor/b"],
        ["AI_CHAT_BASE_URL", "https://gateway.invalid/v1"],
        ["AI_GATEWAY_API_KEY", "fixture-must-not-be-written"],
      ]),
    ),
  ).toContain('AI_CHAT_MODELS: "vendor/a,vendor/b"')
})

test("renders the configured transcription chain from the installer environment", () => {
  const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
  const models = "openai/gpt-transcribe,openai/whisper-1"
  const populated = collectInstallEnv({
    ...installEnv(),
    AI_TRANSCRIPTION_MODELS: ` ${models} `,
  })
  expect(fillManifest(template, null, "1.2.3", populated)).toContain(
    `  AI_TRANSCRIPTION_MODELS: "${models}"`,
  )
  const blank = collectInstallEnv({
    ...installEnv(),
    AI_TRANSCRIPTION_MODELS: " ",
  })
  expect(fillManifest(template, null, "1.2.3", blank)).not.toContain(
    "AI_TRANSCRIPTION_MODELS:",
  )
})

test("attachment config is all-or-nothing and credentials never enter public env", () => {
  const env = {
    ...installEnv(),
    ATTACHMENTS_S3_ENDPOINT: "https://example.test",
    ATTACHMENTS_S3_BUCKET: "fixture",
    ATTACHMENTS_S3_ACCESS_KEY_ID: "fixture-key",
    ATTACHMENTS_S3_SECRET_ACCESS_KEY: "fixture-secret",
  }
  const values = collectInstallEnv(env)
  expect(values.get("ATTACHMENTS_S3_REGION")).toBe("auto")
  const template = readFileSync(join(root, "edger/manifest.yaml"), "utf8")
  const filled = fillManifest(template, null, "1.2.3", values)
  expect(filled).toContain('ATTACHMENTS_S3_ENDPOINT: "https://example.test"')
  expect(filled).not.toContain("fixture-key")
  expect(filled).not.toContain("fixture-secret")
  expect(() =>
    collectInstallEnv({ ...installEnv(), ATTACHMENTS_S3_BUCKET: "fixture" }),
  ).toThrow("BLOB_CONFIG")
})

test("attachment config installs without the vault credentials in the installer env", () => {
  // The two credentials live in the EdgeR vault (`secrets:`) and never reach
  // the installer, so the install validates only the public location.
  const values = collectInstallEnv({
    ...installEnv(),
    ATTACHMENTS_S3_ENDPOINT: "https://example.test",
    ATTACHMENTS_S3_BUCKET: "fixture",
    ATTACHMENTS_S3_REGION: "auto",
  })
  expect(values.get("ATTACHMENTS_S3_ENDPOINT")).toBe("https://example.test")
  expect(values.get("ATTACHMENTS_S3_BUCKET")).toBe("fixture")
  expect(values.get("ATTACHMENTS_S3_REGION")).toBe("auto")
  for (const partial of [
    { ATTACHMENTS_S3_ENDPOINT: "https://example.test" },
    { ATTACHMENTS_S3_REGION: "auto" },
    { ATTACHMENTS_S3_BUCKET: "fixture", ATTACHMENTS_S3_REGION: "auto" },
    {
      ATTACHMENTS_S3_ENDPOINT: "http://example.test",
      ATTACHMENTS_S3_BUCKET: "fixture",
    },
    {
      ATTACHMENTS_S3_ENDPOINT: "https://example.test",
      ATTACHMENTS_S3_BUCKET: "Bad_Bucket",
    },
  ]) {
    expect(() => collectInstallEnv({ ...installEnv(), ...partial })).toThrow(
      "BLOB_CONFIG",
    )
  }
})
