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
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { normalizeTelegramBotUsername } from "../src/lib/telegram-bot-username"
import { resolveBlobLocation } from "../src/server/blob/config"
import {
  CLIENT_SECRET_PATTERNS,
  configuredNeedles,
  scanForSecrets,
} from "./check-client-secrets"
import { buildChildEnv } from "./lib/child-env"
import {
  assertManifestSecrets,
  assertNoSecretEnvCollision,
  BridgeSecretName,
  GithubBindingsSecretName,
  GithubPrivateKeySecretName,
  manifestSecretNames,
  TelegramSecretName,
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
  "COLLAB_LIVE_RPC_URL",
  "TELEGRAM_BOT_USERNAME",
  "GITHUB_APP_ID",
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
  "COLLAB_LIVE_RPC_URL",
  "TELEGRAM_BOT_USERNAME",
  "GITHUB_APP_ID",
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

const IPV6_HOST = /^\[[0-9a-f:.]+\]$/
const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}$/
const DNS_LABEL = "[a-z0-9]([a-z0-9-]*[a-z0-9])?"
const DNS_HOST = new RegExp(`^${DNS_LABEL}(\\.${DNS_LABEL})*\\.?$`)

/**
 * One host literal after WHATWG parsing: a bracketed IPv6, a dotted IPv4 or a
 * DNS name. WHATWG keeps `,` and `*` in the host (Bun decodes even `%2C`), so
 * the allowlist is what refuses wildcards and punctuation: the EdgeR
 * serialization of the manifest into a Deno list must never split one grant or
 * read an additional one out of it.
 */
function exactHost(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253) return false
  if (IPV6_HOST.test(hostname)) return true
  if (IPV4_HOST.test(hostname))
    return hostname.split(".").every((octet) => Number(octet) <= 255)
  return DNS_HOST.test(hostname)
}

/**
 * CIN-89: the operator-configured hub origin. The validation mirrors the
 * client's `fixedEndpoint` contract (`src/server/collab/live-room-client.ts`):
 * an http(s) origin with no credentials, no path outside the root, no query
 * and no fragment, and one exact host literal (`exactHost`). Returns the
 * canonical origin for `env:` and the exact host:port destination (default
 * port included) for `allowNet:`. The error names the option, never the value.
 */
function hubBridge(value: string): { destination: string; origin: string } {
  const message =
    "COLLAB_LIVE_RPC_URL must be an http(s) origin without credentials, path, query or fragment"
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(message)
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    !exactHost(url.hostname)
  ) {
    throw new Error(message)
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80")
  return {
    destination: `${url.hostname}:${port}`,
    origin: url.origin,
  }
}

/**
 * CIN-76: the operator-configured public bot username. The rule lives in
 * `src/lib/telegram-bot-username.ts`, shared with the settings section and
 * the runtime scheduler: one ASCII segment of letters, digits and
 * underscores, 5–32 characters, starting with a letter — the shape Telegram
 * itself issues, so `@`, URLs, slashes, inner spaces and any YAML structure
 * are refused. Surrounding blanks are tolerated and dropped, whatever
 * spelling the fill reaches. The error names the option, never the value.
 */
function botUsername(value: string): string {
  const name = normalizeTelegramBotUsername(value)
  if (name === null) {
    throw new Error(
      "TELEGRAM_BOT_USERNAME must be 5 to 32 ASCII letters, digits or underscores, starting with a letter",
    )
  }
  return name
}

/**
 * CIN-139: the operator-configured public App id — the only configuration
 * signal for the GitHub integration. The rule mirrors the runtime parser's
 * `normalizeDecimalId` (`src/server/github/config.ts`) boundary for the
 * string form: a positive safe-integer decimal without leading zeros, which
 * is already its canonical form. Surrounding blanks are tolerated and
 * dropped, whatever spelling the fill reaches. The private key and the
 * bindings are vault material and never read here: their raw presence in the
 * environment configures nothing. The error names the option, never the
 * value.
 */
const GITHUB_APP_ID = /^[1-9][0-9]{0,15}$/
function githubAppId(value: string): string {
  const id = value.trim()
  if (!GITHUB_APP_ID.test(id) || !Number.isSafeInteger(Number(id))) {
    throw new Error(
      "GITHUB_APP_ID must be a positive decimal App id without leading zeros",
    )
  }
  return id
}

/** The one `allowNet:` item spelling that grants `destination`, or null. */
function manifestGrantDestination(
  template: string,
  destination: string,
): string {
  const lines = template.replaceAll("\r\n", "\n").split("\n")
  const headers = lines.flatMap((line, index) =>
    /^allowNet:/.test(line) ? [index] : [],
  )
  const header = headers[0]
  if (
    headers.length !== 1 ||
    header === undefined ||
    !/^allowNet:\s*(?:#.*)?$/.test(lines[header] ?? "")
  ) {
    throw new Error("manifest template is missing allowNet")
  }
  // A self-hosted template may indent its items differently: join the list
  // at the indentation of its own items, never at a fixed two spaces.
  let indent = ""
  for (let index = header + 1; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (/^\S/.test(line) && !line.startsWith("#")) break
    const item = /^\s+-\s+(.+?)\s*$/.exec(line)?.[1]
    if (!item) continue
    if (indent === "") indent = /^[ \t]+/.exec(line)?.[0] ?? "  "
    const scalar = item
      .replace(/\s+#.*$/, "")
      .trim()
      .toLowerCase()
    if ([destination, `"${destination}"`, `'${destination}'`].includes(scalar))
      return template
  }
  lines.splice(header + 1, 0, `${indent || "  "}- ${yamlQuote(destination)}`)
  return lines.join("\n")
}

/** Appends `name` to the `secrets:` block unless the block already lists it. */
function manifestGrantSecret(template: string, name: string): string {
  const lines = template.split("\n")
  // Same header shape the parser accepts: block list, trailing blanks allowed.
  const header = lines.findIndex((line) => /^secrets:[ \t]*$/.test(line))
  if (header === -1) throw new Error("manifest template is missing secrets")
  let last = header
  // Same rule as the grant insertion: the new declaration joins the block
  // at the indentation of its existing items.
  let indent = "  "
  for (let index = header + 1; index < lines.length; index++) {
    const line = lines[index] ?? ""
    if (/^[^ \t]/.test(line) && !line.startsWith("#")) break
    const declared = /^([ \t]+)-[ \t]+([A-Z_][A-Z0-9_]*)[ \t]*$/u.exec(line)
    if (!declared?.[2]) continue
    if (declared[2] === name) return template
    indent = declared[1] ?? indent
    last = index
  }
  lines.splice(last + 1, 0, `${indent}- ${name}`)
  return lines.join("\n")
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
  // CIN-89: the hub origin only makes sense with the flag on, and reaches
  // the package as the canonical origin; the vault keeps the secret value.
  const liveRpcUrl = values.get("COLLAB_LIVE_RPC_URL")
  if (liveRpcUrl !== undefined) {
    if (values.get("COLLAB_ENABLED") !== "true") {
      throw new Error("COLLAB_LIVE_RPC_URL requires COLLAB_ENABLED=true")
    }
    values.set("COLLAB_LIVE_RPC_URL", hubBridge(liveRpcUrl).origin)
  }
  // CIN-76: the public bot username only; the token is a vault name and never
  // reaches the installer, so its raw presence in the environment configures
  // nothing here.
  const botName = values.get("TELEGRAM_BOT_USERNAME")
  if (botName !== undefined) {
    values.set("TELEGRAM_BOT_USERNAME", botUsername(botName))
  }
  // CIN-139: the public App id only; the private key and the bindings are
  // vault names and never reach the installer, so their raw presence in the
  // environment configures nothing here.
  const appId = values.get("GITHUB_APP_ID")
  if (appId !== undefined) {
    values.set("GITHUB_APP_ID", githubAppId(appId))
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
  // CIN-89: a hub origin was validated in `collectInstallEnv`, but the map
  // may come from a direct caller, so the fill re-checks it and refuses an
  // origin offered without the flag on.
  const liveRpcUrl = envValues.get("COLLAB_LIVE_RPC_URL")
  let bridge: { destination: string; origin: string } | undefined
  if (liveRpcUrl !== undefined && liveRpcUrl !== "") {
    if (envValues.get("COLLAB_ENABLED") !== "true") {
      throw new Error("COLLAB_LIVE_RPC_URL requires COLLAB_ENABLED=true")
    }
    bridge = hubBridge(liveRpcUrl)
  }
  // CIN-76: the map may come from a direct caller, so the fill re-validates
  // the bot username and refuses any other shape. The token value is never
  // read here: the vault holds it, the manifest only carries the name.
  const botNameValue = envValues.get("TELEGRAM_BOT_USERNAME")
  let bot: string | undefined
  if (botNameValue !== undefined && botNameValue !== "") {
    bot = botUsername(botNameValue)
  }
  // CIN-139: the map may come from a direct caller, so the fill re-validates
  // the App id and refuses any other shape: an invalid string never reaches
  // the manifest, so it grants nothing. The vault values are never read here.
  const appIdValue = envValues.get("GITHUB_APP_ID")
  let github: string | undefined
  if (appIdValue !== undefined && appIdValue !== "") {
    github = githubAppId(appIdValue)
  }
  assertNoSecretEnvCollision(template)
  assertManifestSecrets(
    template,
    bridge ? "allowed" : "forbidden",
    bot ? "allowed" : "forbidden",
    github ? "allowed" : "forbidden",
  )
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
        // The hub origin, the bot name and the App id are emitted
        // canonical, whatever spelling the map holds.
        const value =
          key === "COLLAB_LIVE_RPC_URL"
            ? bridge?.origin
            : key === "TELEGRAM_BOT_USERNAME"
              ? bot
              : key === "GITHUB_APP_ID"
                ? github
                : envValues.get(key)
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
  let filled = `${out.join("\n").replace(/\n+$/, "")}\n`
  if (bridge) {
    // One exact host:port grant and the vault name, neither duplicated. The
    // value itself never enters the manifest: the EdgeR vault supplies it.
    filled = manifestGrantDestination(filled, bridge.destination)
    filled = manifestGrantSecret(filled, BridgeSecretName)
  }
  if (bot) {
    // CIN-76: same mechanism — one exact grant for the Telegram API and the
    // vault name once. The token value never comes from the installer.
    filled = manifestGrantDestination(filled, "api.telegram.org:443")
    filled = manifestGrantSecret(filled, TelegramSecretName)
  }
  if (github) {
    // CIN-139: same mechanism — one exact grant for the GitHub API (the one
    // public destination, never a host from provider input or return) and
    // the two vault names once each. Neither value comes from the installer.
    filled = manifestGrantDestination(filled, "api.github.com:443")
    filled = manifestGrantSecret(filled, GithubPrivateKeySecretName)
    filled = manifestGrantSecret(filled, GithubBindingsSecretName)
  }
  assertNoSecretEnvCollision(filled)
  assertManifestSecrets(
    filled,
    bridge ? "required" : "forbidden",
    bot ? "required" : "forbidden",
    github ? "required" : "forbidden",
  )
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

/**
 * The `build:edger` entry, spawned as the script itself under the `bun`
 * that PATH resolves (the same binary the operator's `bun run
 * edger:install` used; the test workers of this repo are Node, so
 * `process.execPath` would not name a runtime that can load the script).
 * Bun auto-loads `.env` from the working directory for every script it
 * runs, and `--no-env-file` keeps that reload from pulling vault-shaped
 * values back into the build process after the filtered `env` left them
 * out. The build script guards its own subprocesses the same way.
 * `--directory-only` makes the child deliver the output directory without
 * a ZIP of its own: the scan below inspects the assets first, and only
 * `createInstallPackage` compresses, so a rejected asset leaves no ZIP on
 * disk. The flag carries no configuration value.
 */
function runBuild(repoRoot: string, env: RedactEnv): void {
  const built = spawnSync(
    "bun",
    [
      "--no-env-file",
      join(repoRoot, "scripts/build-edger.ts"),
      "--directory-only",
    ],
    {
      cwd: repoRoot,
      env: buildChildEnv(env) as NodeJS.ProcessEnv,
      stdio: "inherit",
    },
  )
  if (built.error) {
    throw new Error(`build:edger failed: ${built.error.message}`)
  }
  if (built.status !== 0) throw new Error("build:edger failed")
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
  // The client scan runs in this process, on the values this process' own
  // config loader resolved and the caller handed in `options.env` (under
  // `bun run edger:install` that is Bun's dotenv loader, so quotes,
  // comments and expansion are already applied; a partial dotenv re-parse
  // would drift from it). The build child runs on the allowlisted
  // environment and sees no configured values, so this scan — before the
  // package is zipped or sent — is what keeps a configured value out of
  // the uploaded artifact. Matches are reported by file path only.
  const clientDir = join(options.artifactDir, "client")
  if (existsSync(clientDir)) {
    const leaked = scanForSecrets(
      clientDir,
      configuredNeedles(options.env),
      CLIENT_SECRET_PATTERNS,
    )
    if (leaked.length > 0) {
      const from = options.repoRoot ?? root
      throw new Error(
        `Client bundle contains a configured secret: ${leaked
          .map((path) => relative(from, path))
          .join(", ")}`,
      )
    }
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
