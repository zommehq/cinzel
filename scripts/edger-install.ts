/**
 * Install the Cinzel worker on a remote EdgeR control plane.
 *
 *   bun run edger:install -- \
 *     --url <edger admin url> (--host cinzel.app | --no-host) \
 *     --version <semver> [--no-build] [--staged [--no-promote]] \
 *     [--root-key-file <path>]
 *
 * `--no-host` installs the worker without `hosts:`: it answers only on its
 * name route (`/cinzel/*`), which follows the promoted version. Production
 * maps the domain onto that route in Traefik (`addPrefix`), so versions of
 * the same worker never compete for the host.
 *
 * The root key and env values are never printed. The filled manifest
 * exists only under a 0700 temporary directory and is removed afterwards.
 */
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveBlobLocation } from "../src/server/blob/config"
import { buildChildEnv } from "./lib/child-env"
import {
  assertManifestSecrets,
  assertNoSecretEnvCollision,
  manifestSecretNames,
} from "./lib/edger-manifest"
import { type RedactEnv, redactSecrets } from "./lib/redact"

const root = fileURLToPath(new URL("..", import.meta.url))
const zipCap = 64 * 1024 * 1024
const usage = [
  "usage: bun run edger:install -- --url <edger admin url>",
  "(--host <host> | --no-host) --version <semver> [--no-build] [--staged [--no-promote]]",
  "[--root-key-file <path>]",
].join(" ")

const ENV_KEYS = [
  "ENV",
  "APP_URL",
  "BETTER_AUTH_SECRET",
  "DATABASE_URL",
  "DATABASE_AUTH_TOKEN",
  "TRUSTED_ORIGINS",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "AUTH_EMAIL_FROM",
  "AUTH_IP_HEADERS",
  "AUTH_SIGNUP",
  "COLLAB_ENABLED",
  "OPENCODE_CINZEL_API_KEY",
  "AI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "AI_BASE_URL",
  "AI_CHAT_BASE_URL",
  "AI_CHAT_MODELS",
  "AI_MODEL",
  "AI_TRANSCRIPTION_MODEL",
  "AI_TRANSCRIPTION_MODELS",
  "AI_PROVIDER",
  "AI_API",
  "AI_EMBEDDINGS_MODEL",
  "AI_EMBEDDINGS_DIMENSIONS",
  "CINZEL_ROOT_TOKEN",
  "ATTACHMENTS_S3_ENDPOINT",
  "ATTACHMENTS_S3_BUCKET",
  "ATTACHMENTS_S3_REGION",
  "ATTACHMENTS_S3_ACCESS_KEY_ID",
  "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
] as const

const REQUIRED_ENV = ["ENV", "APP_URL", "DATABASE_URL"] as const

const OPTIONAL_ENV = [
  "ATTACHMENTS_S3_ENDPOINT",
  "ATTACHMENTS_S3_BUCKET",
  "ATTACHMENTS_S3_REGION",
  "TRUSTED_ORIGINS",
  "CLOUDFLARE_ACCOUNT_ID",
  "AUTH_EMAIL_FROM",
  "AUTH_IP_HEADERS",
  "AUTH_SIGNUP",
  "COLLAB_ENABLED",
  "AI_BASE_URL",
  "AI_CHAT_BASE_URL",
  "AI_CHAT_MODELS",
  "AI_MODEL",
  "AI_TRANSCRIPTION_MODEL",
  "AI_TRANSCRIPTION_MODELS",
  "AI_PROVIDER",
  "AI_API",
  "AI_EMBEDDINGS_MODEL",
  "AI_EMBEDDINGS_DIMENSIONS",
] as const

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

type EnvKey = (typeof ENV_KEYS)[number]

export interface InstallArgs {
  build: boolean
  /** `null` with `--no-host`: the manifest gets no `hosts:`. */
  host: string | null
  noPromote: boolean
  rootKeyFile?: string
  staged: boolean
  url: string
  version: string
}

export interface InstallPackage {
  manifestPath: string
  name: string
  parent: string
  version: string
  zipPath: string
}

export interface InstallRunOptions {
  artifactDir: string
  build: boolean
  env: RedactEnv
  host: string | null
  noPromote?: boolean
  repoRoot?: string
  rootKey: string
  staged: boolean
  tempParent?: string
  url: string
  version: string
}

interface PackageOptions {
  artifactDir: string
  env: RedactEnv
  envValues: ReadonlyMap<string, string>
  host: string | null
  tempParent?: string
  version: string
}

interface HttpResult {
  body: string
  status: number
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "edger:install failed"
}

function readEnvValue(env: RedactEnv, key: string): string {
  const raw = env[key]
  return typeof raw === "string" ? raw.trim() : ""
}

function extraSecrets(env: RedactEnv, rootKey: string): string[] {
  const extra = [
    rootKey,
    env.ENV,
    env.APP_URL,
    env.TRUSTED_ORIGINS,
    env.AUTH_EMAIL_FROM,
    env.EDGER_ROOT_KEY,
    env.CINZEL_ROOT_TOKEN,
    env.ATTACHMENTS_S3_ACCESS_KEY_ID,
    env.ATTACHMENTS_S3_SECRET_ACCESS_KEY,
  ]
  const values: string[] = []
  for (const value of extra) {
    if (typeof value === "string") values.push(value)
  }
  return values
}

function redactOutput(message: string, env: RedactEnv, rootKey = ""): string {
  return redactSecrets(message, env, extraSecrets(env, rootKey))
}

function yamlQuote(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t")
  return `"${escaped}"`
}

function assertMode(path: string, expected: number, label: string): void {
  const mode = statSync(path).mode & 0o777
  if (mode !== expected) {
    const got = mode.toString(8)
    const want = expected.toString(8)
    throw new Error(`${label} mode is ${got}, expected ${want}`)
  }
}

export function assertSemver(version: string): string {
  if (!SEMVER.test(version)) throw new Error("--version must be a semver")
  return version
}

export function collectInstallEnv(env: RedactEnv): Map<EnvKey, string> {
  // Only the public location: the two credentials are vault names and never
  // reach the installer (`secrets:` in the template).
  const blobLocation = resolveBlobLocation(env)
  const values = new Map<EnvKey, string>()
  if (blobLocation) values.set("ATTACHMENTS_S3_REGION", blobLocation.region)
  for (const key of REQUIRED_ENV) {
    const value = readEnvValue(env, key)
    if (!value) throw new Error(`${key} is required`)
    values.set(key, value)
  }
  for (const key of OPTIONAL_ENV) {
    const value = readEnvValue(env, key)
    if (!value) continue
    values.set(key, value)
  }
  const signup = values.get("AUTH_SIGNUP")
  if (signup !== undefined && signup !== "open" && signup !== "invite") {
    throw new Error('AUTH_SIGNUP must be "open" or "invite"')
  }
  if (values.get("ENV") === "production") {
    const databaseUrl = values.get("DATABASE_URL") ?? ""
    if (
      !databaseUrl.startsWith("libsql:") &&
      !databaseUrl.startsWith("http:") &&
      !databaseUrl.startsWith("https:")
    ) {
      throw new Error(
        "DATABASE_URL must start with libsql:, http: or https: when ENV=production",
      )
    }
  }
  return values
}

export function parseHost(value: string): string {
  if (
    value.length === 0 ||
    value.length > 253 ||
    value.startsWith(".") ||
    value.endsWith(".") ||
    value.includes("..") ||
    !/^[a-z0-9.-]+$/i.test(value)
  ) {
    throw new Error("invalid --host")
  }
  return value
}

export function adminEndpoint(base: string, path: string): string {
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new Error("--url must be an absolute http(s) URL")
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("--url must be an absolute http(s) URL")
  }
  if (url.username || url.password) {
    throw new Error("--url must not include credentials")
  }
  const prefix = url.pathname.replace(/\/+$/, "")
  url.pathname = `${prefix}${path}`
  url.search = ""
  url.hash = ""
  return url.href
}

function failUsage(message: string): never {
  throw new Error(`${message}\n${usage}`)
}

export function parseInstallArgs(argv: readonly string[]): InstallArgs {
  const options: InstallArgs = {
    build: true,
    host: "",
    noPromote: false,
    staged: false,
    url: "",
    version: "",
  }
  let noHost = false
  const args = argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--") continue
    if (arg === "--no-build") {
      options.build = false
      continue
    }
    if (arg === "--staged") {
      options.staged = true
      continue
    }
    if (arg === "--no-promote") {
      options.noPromote = true
      continue
    }
    if (arg === "--no-host") {
      noHost = true
      continue
    }
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    const valued =
      flag === "--url" ||
      flag === "--host" ||
      flag === "--version" ||
      flag === "--root-key-file"
    if (!valued) failUsage(`unknown argument: ${arg}`)
    if (value === undefined) {
      index += 1
      value = args[index]
    }
    if (value === undefined || value.startsWith("--")) {
      failUsage(`${flag} requires a value`)
    }
    if (flag === "--url") options.url = value
    else if (flag === "--host") options.host = parseHost(value)
    else if (flag === "--version") options.version = assertSemver(value)
    else options.rootKeyFile = value
  }
  if (!options.url) failUsage("--url is required")
  if (noHost && options.host) failUsage("--host and --no-host are exclusive")
  if (noHost) options.host = null
  else if (!options.host) failUsage("--host or --no-host is required")
  if (options.noPromote && !options.staged) {
    failUsage("--no-promote requires --staged")
  }
  if (!options.version) failUsage("--version is required")
  return options
}

export function readRootKey(file: string | undefined, env: RedactEnv): string {
  if (file) {
    let exposed: boolean
    try {
      exposed = (statSync(file).mode & 0o077) !== 0
    } catch {
      throw new Error("cannot read --root-key-file")
    }
    if (exposed) {
      throw new Error(
        "--root-key-file must not be accessible by group or others (mode 0600 recommended)",
      )
    }
    let text: string
    try {
      text = readFileSync(file, "utf8")
    } catch {
      throw new Error("cannot read --root-key-file")
    }
    const key = text.trim()
    if (!key) throw new Error("--root-key-file is empty")
    return key
  }
  const fromEnv = readEnvValue(env, "EDGER_ROOT_KEY")
  if (!fromEnv) {
    throw new Error("root key is required: --root-key-file or EDGER_ROOT_KEY")
  }
  return fromEnv
}

export function fillManifest(
  template: string,
  host: string | null,
  version: string,
  envValues: ReadonlyMap<string, string>,
): string {
  for (const key of REQUIRED_ENV) {
    if (!envValues.has(key)) throw new Error(`${key} is required`)
  }
  assertNoSecretEnvCollision(template)
  assertManifestSecrets(template)
  const secretNames = new Set(manifestSecretNames(template))
  const lines = template.replaceAll("\r\n", "\n").split("\n")
  const out: string[] = []
  let versionWritten = false
  let hostsMarkerSeen = false
  let envWritten = false
  let skippingHostItems = false

  for (const line of lines) {
    if (skippingHostItems) {
      if (line.trim() === "" || /^\s*#/.test(line) || /^\s*-\s+/.test(line)) {
        continue
      }
      skippingHostItems = false
    }
    if (!versionWritten && /^version:\s*/.test(line)) {
      out.push(`version: ${yamlQuote(version)}`)
      versionWritten = true
      continue
    }
    if (/^#?\s*hosts:\s*$/.test(line)) {
      if (!hostsMarkerSeen && host !== null) {
        out.push("hosts:")
        out.push(`  - ${yamlQuote(host)}`)
      }
      hostsMarkerSeen = true
      skippingHostItems = true
      continue
    }
    if (/^env:\s*$/.test(line)) {
      out.push("env:")
      for (const key of ENV_KEYS) {
        if (secretNames.has(key)) continue
        const value = envValues.get(key)
        if (!value) continue
        out.push(`  ${key}: ${yamlQuote(value)}`)
      }
      envWritten = true
      continue
    }
    if (envWritten && /^\s+[A-Z0-9_]+:/.test(line)) continue
    out.push(line)
  }

  if (!versionWritten) throw new Error("manifest template is missing version")
  if (!hostsMarkerSeen) throw new Error("manifest template is missing hosts")
  if (!envWritten) throw new Error("manifest template is missing env")
  const filled = `${out.join("\n").replace(/\n+$/, "")}\n`
  assertNoSecretEnvCollision(filled)
  assertManifestSecrets(filled)
  return filled
}

function manifestName(yaml: string): string {
  const match = /^name:\s*["']?([^"'\s]+)["']?\s*$/m.exec(yaml)
  const name = match?.[1]
  if (!name) throw new Error("manifest template is missing name")
  return name
}

function writePrivateFile(path: string, contents: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, contents, { mode: 0o600, flag: "wx" })
  chmodSync(path, 0o600)
  assertMode(path, 0o600, "manifest")
}

function zipDirectory(
  workerDir: string,
  zipPath: string,
  env: RedactEnv,
): void {
  const zip = spawnSync("zip", ["-r", "-X", zipPath, ".", "-x", "*.DS_Store"], {
    cwd: workerDir,
    encoding: "utf8",
    // Cloudflare's ProcessEnv requires app secrets. The allowlist omits them.
    env: buildChildEnv(process.env) as NodeJS.ProcessEnv,
    stdio: "pipe",
  })
  if (zip.error) throw new Error(`zip failed: ${zip.error.message}`)
  if (zip.status !== 0) {
    throw new Error(redactOutput(`zip failed: ${zip.stderr}`, env))
  }
  const size = statSync(zipPath).size
  if (size > zipCap) {
    throw new Error(`zip is ${size} bytes; cap is ${zipCap}`)
  }
}

export function createInstallPackage(options: PackageOptions): InstallPackage {
  const sourceManifest = join(options.artifactDir, "manifest.yaml")
  if (!existsSync(sourceManifest))
    throw new Error("manifest template is missing")
  const filled = fillManifest(
    readFileSync(sourceManifest, "utf8"),
    options.host,
    options.version,
    options.envValues,
  )
  const previousUmask = process.umask(0o077)
  let parent = ""
  try {
    parent = mkdtempSync(
      join(options.tempParent ?? tmpdir(), "cinzel-edger-install-"),
    )
  } finally {
    process.umask(previousUmask)
  }
  try {
    chmodSync(parent, 0o700)
    assertMode(parent, 0o700, "temporary directory")
    const workerDir = join(parent, "worker")
    cpSync(options.artifactDir, workerDir, { recursive: true })
    const manifestPath = join(workerDir, "manifest.yaml")
    if (!existsSync(manifestPath)) {
      throw new Error("manifest template is missing")
    }
    writePrivateFile(manifestPath, filled)
    const zipPath = join(parent, "cinzel-edger.zip")
    zipDirectory(workerDir, zipPath, options.env)
    return {
      manifestPath,
      name: manifestName(filled),
      parent,
      version: options.version,
      zipPath,
    }
  } catch (error) {
    rmSync(parent, { recursive: true, force: true })
    throw error
  }
}

function runBuild(repoRoot: string, env: RedactEnv): void {
  const built = spawnSync(process.execPath, ["run", "build:edger"], {
    cwd: repoRoot,
    env: buildChildEnv(env) as NodeJS.ProcessEnv,
    stdio: "inherit",
  })
  if (built.error) {
    throw new Error(`bun run build:edger failed: ${built.error.message}`)
  }
  if (built.status !== 0) throw new Error("bun run build:edger failed")
}

function readJsonString(body: string, key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined
    }
    const value = (parsed as Record<string, unknown>)[key]
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

function bodyForLog(body: string): string {
  if (body.includes("\u0000") || body.length > 64 * 1024) {
    return `[response ${body.length} bytes]`
  }
  return body
}

function report(
  result: HttpResult,
  name: string,
  version: string,
  redact: (message: string) => string,
): void {
  const reportedName = redact(readJsonString(result.body, "name") ?? name)
  const reportedVersion = redact(
    readJsonString(result.body, "version") ?? version,
  )
  console.log(`${reportedName} ${reportedVersion} ${result.status}`)
  console.log(redact(bodyForLog(result.body)))
}

function httpFailure(step: string, status: number, body: string): Error {
  const code = readJsonString(body, "code")
  const label = code ? `HTTP ${status} ${code}` : `HTTP ${status}`
  return new Error(
    `edger:install: ${step} failed: ${label}\n${bodyForLog(body)}`,
  )
}

async function requestZip(
  url: string,
  rootKey: string,
  zipPath: string,
): Promise<HttpResult> {
  const response = await fetch(url, {
    body: new Uint8Array(readFileSync(zipPath)),
    headers: {
      authorization: `Bearer ${rootKey}`,
      "content-type": "application/zip",
    },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  })
  return { body: await response.text(), status: response.status }
}

async function requestPromote(
  url: string,
  rootKey: string,
): Promise<HttpResult> {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${rootKey}` },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  })
  return { body: await response.text(), status: response.status }
}

function assertHttp(step: string, result: HttpResult): void {
  if (result.status < 200 || result.status >= 300) {
    throw httpFailure(step, result.status, result.body)
  }
}

/**
 * Remove the temporary install package when the operator hits Ctrl-C
 * (SIGINT, exit 130) or the process is terminated (SIGTERM, exit 143).
 * The normal `finally` in `installEdger` never runs on a signal, so the
 * handler removes the directory itself. Registered only while the package
 * exists; the caller removes the listeners in its `finally`.
 */
function watchTempForSignals(parent: string): () => void {
  const cleanup = () => {
    try {
      rmSync(parent, { recursive: true, force: true })
    } catch {
      // Best effort on the signal path; the process is exiting.
    }
  }
  const onSigint = () => {
    cleanup()
    process.exit(130)
  }
  const onSigterm = () => {
    cleanup()
    process.exit(143)
  }
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  return () => {
    process.off("SIGINT", onSigint)
    process.off("SIGTERM", onSigterm)
  }
}

export async function installEdger(options: InstallRunOptions): Promise<void> {
  if (options.noPromote && !options.staged) {
    throw new Error("--no-promote requires --staged")
  }
  const envValues = collectInstallEnv(options.env)
  const version = assertSemver(options.version)
  const host = options.host === null ? null : parseHost(options.host)
  adminEndpoint(options.url, "/api/admin/workers/install")
  const rootKey = options.rootKey.trim()
  if (!rootKey) {
    throw new Error("root key is required: --root-key-file or EDGER_ROOT_KEY")
  }
  const redact = (message: string) =>
    redactOutput(message, options.env, options.rootKey)

  if (options.build) runBuild(options.repoRoot ?? root, options.env)
  if (!existsSync(join(options.artifactDir, "manifest.yaml"))) {
    throw new Error("missing dist/edger/manifest.yaml. Run without --no-build.")
  }

  let pkg: InstallPackage | undefined
  let stopWatching: (() => void) | undefined
  try {
    pkg = createInstallPackage({
      artifactDir: options.artifactDir,
      env: options.env,
      envValues,
      host,
      tempParent: options.tempParent,
      version,
    })
    stopWatching = watchTempForSignals(pkg.parent)
    const installUrl = new URL(
      adminEndpoint(options.url, "/api/admin/workers/install"),
    )
    if (options.staged) installUrl.searchParams.set("staged", "true")
    const installed = await requestZip(installUrl.href, rootKey, pkg.zipPath)
    assertHttp("install", installed)
    report(installed, pkg.name, version, redact)
    if (!options.staged || options.noPromote) return
    const promoteUrl = new URL(
      adminEndpoint(
        options.url,
        `/api/admin/workers/${encodeURIComponent(pkg.name)}/promote`,
      ),
    )
    promoteUrl.searchParams.set("version", version)
    const promoted = await requestPromote(promoteUrl.href, rootKey)
    assertHttp("promote", promoted)
    report(promoted, pkg.name, version, redact)
  } catch (error) {
    throw new Error(redact(errorMessage(error)))
  } finally {
    stopWatching?.()
    if (pkg) rmSync(pkg.parent, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  let rootKey = ""
  try {
    const args = parseInstallArgs(process.argv)
    rootKey = readRootKey(args.rootKeyFile, process.env)
    await installEdger({
      artifactDir: join(root, "dist/edger"),
      build: args.build,
      env: process.env,
      host: args.host,
      noPromote: args.noPromote,
      rootKey,
      staged: args.staged,
      url: args.url,
      version: args.version,
    })
  } catch (error) {
    console.error(redactOutput(errorMessage(error), process.env, rootKey))
    process.exitCode = 1
  }
}

function isDirectRun(): boolean {
  const meta = import.meta as ImportMeta & { main?: boolean }
  if (meta.main === true) return true
  const invoked = process.argv[1]
  if (!invoked) return false
  return fileURLToPath(import.meta.url) === invoked
}

if (isDirectRun()) void main()
