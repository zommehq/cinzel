/**
 * Local EdgeR repro: build the worker, migrate a sqld database, and serve
 * Cinzel on a vhost until Ctrl-C.
 *
 *   bun run edger:dev [--no-build] [--port 19080] [--db-port 8081] [--host cinzel.localhost]
 *
 * The auth secret is never printed. It is written only into
 * `.data/edger-workers/cinzel/manifest.yaml` (gitignored).
 * The control-plane root key is never printed. It is written only into
 * `.data/edger-root-key` (mode 0600) and passed as `EDGER_ROOT_KEY_FILE`.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { request as httpRequest } from "node:http"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  buildChildEnv,
  localEdgerChildEnv,
  runtimeChildEnv,
} from "./lib/child-env"
import {
  createShutdown,
  type ManagedChild,
  rememberChild,
} from "./lib/child-shutdown"
import { fillLocalManifest } from "./lib/edger-local-manifest"
import { resolveEdgerRuntime } from "./lib/edger-runtime"
import { ensurePrivateDirectory } from "./lib/private-sqlite"
import { processGroup, processStartTime } from "./lib/process-identity"
import { redactSecrets, secretEnvNames } from "./lib/redact"
import { formatCounts, migrateLibsql } from "./migrate-libsql"

const root = fileURLToPath(new URL("..", import.meta.url))
const usage =
  "usage: bun run edger:dev [--no-build] [--port 19080] [--db-port 8081] [--host cinzel.localhost]"

interface DevOptions {
  build: boolean
  dbPort: number
  host: string
  port: number
}

const children: ManagedChild[] = []
let shuttingDown = false
let secret = ""
let rootKey = ""
let sqldUrl = ""
const capturedSecrets: Record<string, string | undefined> = {}

function captureSecrets(): void {
  for (const name of secretEnvNames) {
    const value = process.env[name]
    if (typeof value === "string") capturedSecrets[name] = value
  }
}

function redact(message: string): string {
  return redactSecrets(message, capturedSecrets, [secret, rootKey, sqldUrl])
}

function log(message: string): void {
  console.log(redact(message))
}

function fail(message: string): never {
  throw new Error(redact(message))
}

function parsePort(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) fail(`${flag} requires a port`)
  const port = Number(value)
  if (port < 1 || port > 65535) fail(`${flag} is out of range`)
  return port
}

function parseHost(value: string): string {
  if (
    value.length === 0 ||
    value.length > 253 ||
    value.startsWith(".") ||
    value.endsWith(".") ||
    value.includes("..") ||
    !/^[a-z0-9.-]+$/i.test(value)
  ) {
    fail("invalid --host")
  }
  return value
}

function parseArgs(argv: readonly string[]): DevOptions {
  const options: DevOptions = {
    build: true,
    dbPort: 8081,
    host: "cinzel.localhost",
    port: 19080,
  }
  const args = argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--") continue
    if (arg === "--no-build") {
      options.build = false
      continue
    }
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (flag !== "--port" && flag !== "--db-port" && flag !== "--host") {
      fail(`unknown argument: ${arg}\n${usage}`)
    }
    if (value === undefined) {
      index += 1
      value = args[index]
    }
    if (value === undefined || value.startsWith("--")) {
      fail(`${flag} requires a value\n${usage}`)
    }
    if (flag === "--host") options.host = parseHost(value)
    else if (flag === "--port") options.port = parsePort(value, flag)
    else options.dbPort = parsePort(value, flag)
  }
  if (options.port === options.dbPort) {
    fail("--port and --db-port must differ")
  }
  return options
}

function resolveOnPath(name: string): string | null {
  const pathEnv = process.env.PATH
  if (!pathEnv) return null
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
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

function resolveSecret(): string {
  const fromEnv = process.env.BETTER_AUTH_SECRET?.trim()
  if (fromEnv) {
    if (fromEnv.length < 32) {
      fail("BETTER_AUTH_SECRET must be at least 32 characters")
    }
    return fromEnv
  }
  return randomBytes(32).toString("hex")
}

/** Env key when it is long enough; otherwise a fresh 32-byte hex key. Never `dev`. */
function resolveRootKey(): string {
  const fromEnv = process.env.ROOT_API_KEY?.trim() ?? ""
  if (fromEnv.length >= 32) return fromEnv
  if (fromEnv.length > 0) {
    log("edger:dev: ROOT_API_KEY ignored; need 32+ characters")
  }
  return randomBytes(32).toString("hex")
}

/**
 * Replace `path` with `contents` created at mode 0600.
 * `writeFile` does not change the mode of a file that already exists, and a
 * copy from `dist/edger` keeps the template mode. Unlink first, then create
 * with `wx` so the new inode is born private.
 */
function writePrivateFile(path: string, contents: string): void {
  rmSync(path, { force: true })
  writeFileSync(path, contents, { mode: 0o600, flag: "wx" })
  const mode = statSync(path).mode & 0o777
  if (mode !== 0o600) {
    fail(`${path} mode is ${mode.toString(8)}, expected 600`)
  }
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const socket = httpRequest(
      {
        hostname: "127.0.0.1",
        method: "HEAD",
        path: "/",
        port,
        timeout: 500,
      },
      (response) => {
        response.resume()
        finish(true)
      },
    )
    socket.on("error", () => finish(false))
    socket.on("timeout", () => {
      socket.destroy()
      finish(true)
    })
    socket.end()
  })
}

interface Probe {
  detail: string
  status: number
}

function requestStatus(
  port: number,
  path: string,
  hostHeader: string | undefined,
  timeoutMs: number,
): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    if (hostHeader) headers.Host = hostHeader
    const req = httpRequest(
      {
        headers,
        hostname: "127.0.0.1",
        method: "GET",
        path,
        port,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = []
        let size = 0
        response.on("data", (chunk: Buffer | string) => {
          if (size >= 400) return
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
          chunks.push(buf)
          size += buf.length
        })
        response.on("end", () => {
          const detail = Buffer.concat(chunks).subarray(0, 400).toString("utf8")
          resolve({ detail, status: response.statusCode ?? 0 })
        })
      },
    )
    req.on("error", reject)
    req.on("timeout", () => {
      req.destroy(new Error("timeout"))
    })
    req.end()
  })
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForStatus(
  label: string,
  child: ChildProcess,
  port: number,
  path: string,
  hostHeader: string | undefined,
  expected: number,
  timeoutMs: number,
  requestTimeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let last = "no response"
  while (Date.now() < deadline) {
    if (childExited(child)) fail(`${label} exited before it was ready`)
    const remaining = deadline - Date.now()
    try {
      const probe = await requestStatus(
        port,
        path,
        hostHeader,
        Math.min(Math.max(remaining, 1), requestTimeoutMs),
      )
      if (probe.status === expected) return
      const detail = redact(probe.detail).replaceAll(/\s+/g, " ").slice(0, 180)
      last =
        detail.length > 0
          ? `status ${probe.status} ${detail}`
          : `status ${probe.status}`
      if (Date.now() >= deadline) break
      await sleep(probe.status === 500 || probe.status === 503 ? 2_000 : 400)
      continue
    } catch (error) {
      last = error instanceof Error ? error.message : "request failed"
    }
    if (Date.now() >= deadline) break
    await sleep(400)
  }
  fail(`${label} was not ready within ${timeoutMs}ms (${last})`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function writePidFile(): void {
  const lines = [
    String(process.pid),
    ...children.flatMap((child) => (child.pid ? [String(child.pid)] : [])),
  ]
  writeFileSync(join(root, ".data/edger-dev.pids"), `${lines.join("\n")}\n`)
}

const stopChildren = createShutdown(
  children,
  {
    startTime: processStartTime,
    group: processGroup,
    kill: (pid, signal) => {
      process.kill(pid, signal)
    },
    sleep,
    log,
  },
  (code) => {
    rmSync(join(root, ".data/edger-dev.pids"), { force: true })
    process.exit(code)
  },
)

function shutdown(code: number): Promise<void> {
  shuttingDown = true
  return stopChildren(code)
}

function registerSignals(): void {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      void shutdown(0)
    })
  }
}

function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  // Allowlist only. A denylist left every other secret Bun had loaded
  // from `.env` in the child, visible in `ps eww`.
  return runtimeChildEnv(process.env, overrides) as NodeJS.ProcessEnv
}

function startProcess(
  label: string,
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const child = spawn(bin, args, {
    cwd,
    detached: true,
    env,
    stdio: "inherit",
  })
  const managed = rememberChild(child, processStartTime)
  children.push(managed)
  writePidFile()
  child.once("error", (error) => {
    console.error(
      `edger:dev: ${label} failed to start: ${redact(error.message)}`,
    )
    void shutdown(1)
  })
  child.once("exit", (code, signal) => {
    if (shuttingDown) return
    const how = signal ?? code
    console.error(`edger:dev: ${label} exited (${how})`)
    void shutdown(1)
  })
  if (!managed.startTime) {
    fail(
      `edger:dev: could not record ${label} process ${child.pid}; refusing startup`,
    )
  }
  log(`edger:dev: ${label} started (pid ${child.pid})`)
  return child
}

function assertArtifact(distDir: string): void {
  const required = [
    join(distDir, "manifest.yaml"),
    join(distDir, "server/server.js"),
    join(distDir, "client"),
  ]
  for (const path of required) {
    if (!existsSync(path)) {
      fail(`missing ${path}. Run without --no-build.`)
    }
  }
}

function assertDeno(): void {
  const configured = process.env.EDGER_DENO_BIN?.trim()
  if (configured) {
    if (!existsSync(configured)) fail("EDGER_DENO_BIN does not exist")
    return
  }
  if (!resolveOnPath("deno")) {
    fail("deno is not on PATH. Install Deno or set EDGER_DENO_BIN.")
  }
}

async function main(): Promise<void> {
  captureSecrets()
  registerSignals()
  rootKey = resolveRootKey()
  // The key now lives only in the 0600 file; keep it out of this process's
  // environment (visible in `ps eww`) and of every child.
  delete process.env.ROOT_API_KEY
  secret = resolveSecret()

  const options = parseArgs(process.argv)
  const distDir = join(root, "dist/edger")
  const sqld = resolveOnPath("sqld")
  if (!sqld) {
    fail("sqld is not on PATH. Install libSQL sqld (0.24.x) and retry.")
  }
  assertDeno()
  const { edgerRepo, edgerBin, coreDir, overlayDir, cwd } = resolveEdgerRuntime(
    process.env,
    root,
  )
  if (!existsSync(edgerBin)) {
    fail(
      `EdgeR binary not found at ${edgerBin}. From ${edgerRepo}: cargo build -p edger-orchestrator --bin edger. Set EDGER_BIN to override.`,
    )
  }
  if (!existsSync(coreDir)) fail(`missing EdgeR core workers: ${coreDir}`)
  if (!existsSync(overlayDir)) {
    fail(`missing EdgeR core overlay dir: ${overlayDir}`)
  }

  if (options.build) {
    log("edger:dev: bun run build:edger")
    const built = spawnSync(
      process.execPath,
      ["run", "--no-env-file", "build:edger"],
      {
        cwd: root,
        // Vite's EdgeR config does not load `.env`. Without this flag Bun
        // would put those secrets back into the build process.
        env: buildChildEnv(process.env) as NodeJS.ProcessEnv,
        stdio: "inherit",
      },
    )
    if (built.error) fail(`bun run build:edger failed: ${built.error.message}`)
    if (built.status !== 0) fail("bun run build:edger failed")
  }
  assertArtifact(distDir)

  if (await portInUse(options.dbPort)) {
    fail(`port ${options.dbPort} is already in use (sqld)`)
  }
  if (await portInUse(options.port)) {
    fail(`port ${options.port} is already in use (EdgeR)`)
  }

  mkdirSync(join(root, ".data"), { recursive: true })
  const rootKeyPath = join(root, ".data/edger-root-key")
  writePrivateFile(rootKeyPath, `${rootKey}\n`)
  log("edger:dev: root key .data/edger-root-key")
  const dbPath = join(root, ".data/cinzel-edger.db")
  ensurePrivateDirectory(dbPath)
  sqldUrl = `http://127.0.0.1:${options.dbPort}`
  const databaseUrl = sqldUrl
  const sqldChild = startProcess(
    "sqld",
    sqld,
    ["--db-path", dbPath, "--http-listen-addr", `127.0.0.1:${options.dbPort}`],
    root,
    childEnv({}),
  )
  await waitForStatus(
    "sqld /health",
    sqldChild,
    options.dbPort,
    "/health",
    undefined,
    200,
    20_000,
    3_000,
  )
  log(`edger:dev: sqld /health 200 on 127.0.0.1:${options.dbPort}`)

  try {
    const counts = await migrateLibsql({ DATABASE_URL: databaseUrl })
    log(`edger:dev: migrations ${formatCounts(counts)}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : "migration failed"
    fail(message)
  }

  const workersRoot = join(root, ".data/edger-workers")
  const workerDir = join(workersRoot, "cinzel")
  mkdirSync(workersRoot, { recursive: true })
  rmSync(workerDir, { recursive: true, force: true })
  cpSync(distDir, workerDir, { recursive: true })
  const envValues = new Map<string, string>([
    ["APP_URL", `http://${options.host}:${options.port}`],
    ["AUTH_EMAIL_FROM", ""],
    ["BETTER_AUTH_SECRET", secret],
    ["CLOUDFLARE_ACCOUNT_ID", ""],
    ["CLOUDFLARE_EMAIL_API_TOKEN", ""],
    ["DATABASE_AUTH_TOKEN", ""],
    ["DATABASE_URL", databaseUrl],
    ["ENV", "local"],
    ["OPENCODE_CINZEL_API_KEY", ""],
    ["AI_BASE_URL", ""],
    ["AI_GATEWAY_API_KEY", ""],
    ["AI_CHAT_BASE_URL", ""],
    ["AI_CHAT_MODELS", ""],
    ["AI_MODEL", ""],
    ["AI_PROVIDER", ""],
    ["AI_API", ""],
    ["CINZEL_MCP_API_KEY", ""],
    ["TRUSTED_ORIGINS", ""],
  ])
  const manifestPath = join(workerDir, "manifest.yaml")
  const filled = fillLocalManifest({
    adminUrl: `http://127.0.0.1:${options.port}`,
    envValues,
    host: options.host,
    template: readFileSync(manifestPath, "utf8"),
  })
  writePrivateFile(manifestPath, filled)
  const written = readFileSync(manifestPath, "utf8")
  if (!written.includes(`hosts:\n  - ${yamlQuote(options.host)}`)) {
    fail("manifest hosts were not written")
  }
  if (!written.includes(`BETTER_AUTH_SECRET: ${yamlQuote(secret)}`)) {
    fail("manifest env was not written")
  }
  // The worker lives under the repo. Without a local config, Deno walks up
  // to tsconfig.json (`types: ["vite/client"]`) and the bundle graph escapes
  // the worker directory.
  writeFileSync(
    join(workerDir, "deno.json"),
    `${JSON.stringify({ compilerOptions: { strict: true } }, null, 2)}\n`,
  )
  log("edger:dev: worker .data/edger-workers/cinzel")

  const edgerChild = startProcess(
    "EdgeR",
    edgerBin,
    [],
    cwd,
    localEdgerChildEnv(process.env, {
      EDGER_API_KEYS_DB: join(root, ".data/edger-api-keys.db"),
      EDGER_CORE_WORKER_DIR: coreDir,
      EDGER_CORE_WORKER_OVERLAY_DIR: overlayDir,
      EDGER_ROOT_KEY_FILE: rootKeyPath,
      EDGER_JS_RUNTIME: "process",
      ...(process.env.EDGER_DENO_BIN?.trim()
        ? { EDGER_DENO_BIN: process.env.EDGER_DENO_BIN.trim() }
        : {}),
      PORT: String(options.port),
      RUNTIME_WORKER_DIRS: workersRoot,
    }),
  )
  await waitForStatus(
    "EdgeR /health",
    edgerChild,
    options.port,
    "/health",
    undefined,
    200,
    30_000,
    3_000,
  )
  log("edger:dev: EdgeR /health 200")
  await waitForStatus(
    `GET /sign-in Host: ${options.host}`,
    edgerChild,
    options.port,
    "/sign-in",
    options.host,
    200,
    180_000,
    120_000,
  )
  log("edger:dev: GET /sign-in 200")
  log(`http://${options.host}:${options.port}/`)
  log("edger:dev: Ctrl-C stops sqld and EdgeR")
  await new Promise<void>(() => {
    // Foreground until a signal calls process.exit. Detached children
    // do not keep this process alive by themselves.
  })
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "edger:dev failed"
  console.error(redact(message))
  void shutdown(1)
})
