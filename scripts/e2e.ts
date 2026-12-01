/**
 * Serialized Playwright runner. The suite shares one dev server and one
 * database, so two runs at once corrupt each other. This wrapper takes an
 * exclusive lock (an atomically created directory) before Playwright and
 * releases it on exit.
 *
 * Node (default, `bun run dev` / `vite.config.node.ts`):
 *   Creates `.data/` if needed, migrates `file:.data/cinzel-e2e.db` with
 *   `migrateLibsql`, and passes that URL to the dev server. `APP_URL`,
 *   `ENV`, and `BETTER_AUTH_SECRET` fill in only when the process does not
 *   already have them. `AI_PROVIDER=fake` is forced so E2E never calls a
 *   paid provider (`cinzel-e2e-secret-min-32-chars-local-only` is the
 *   harness fallback, not a production secret). Existing listeners are
 *   never reused or signaled unless E2E_KEEP_SERVER=1 is explicit. A
 *   busy port makes the newly spawned strict-port server fail, and another
 *   worktree on :3000 is never touched.
 *   Processes spawned by this run are recorded with their start time and
 *   stopped only while the PID still has that start time. Set
 *   E2E_KEEP_SERVER=1 to skip start/stop of the app server.
 *
 * E2E_PORT (integer 1024-65535; invalid exits 2): runs everything on that
 *   port instead of 3000, which stays untouched. The dev server is started
 *   with `--port <p> --strictPort`, the database becomes
 *   `file:.data/cinzel-e2e-<p>.db`, the lock and log become
 *   `.playwright-mcp/e2e-<p>.lock` and `dev-server-<p>.log`. Existing
 *   listeners on `<p>` are never reused or signaled unless
 *   E2E_KEEP_SERVER=1 is explicit.
 *   `playwright.config.ts` reads the same variable for `baseURL` and
 *   `webServer.url`.
 *
 *   bun run test:e2e
 *   bun run test:e2e -- tests/e2e/auth-lifecycle.e2e.test.ts
 *   E2E_PORT=3110 bun run test:e2e -- tests/e2e/auth-lifecycle.e2e.test.ts
 *
 * E2E_COLLAB_LIVE_RPC=1 (live-RPC proof mode, collaboration specs only): the
 *   signed app→hub bridge (CIN-89) runs against this run's own hub on
 *   loopback. The bridge pair is minted for the invocation — a random
 *   synthetic `COLLAB_LIVE_RPC_SECRET` and a `COLLAB_LIVE_RPC_URL` computed
 *   from this run's collaboration port — so no operator credential is ever
 *   inherited by the bridge, and neither value is logged. The hub also gets
 *   `CINZEL_E2E_COLLAB_STORE_HOLD_MS`, the fixture-only checkpoint hold that
 *   `src/server/collab/main.ts` reads only under `ENV=local`; ordinary runs
 *   and production keep the hub defaults. A non-local `ENV` exits 2.
 *
 * The `soho` process registry is optional: `SOHO_BIN` (a path or bare name)
 * selects it, otherwise the first `soho` on `PATH` is used, and the script
 * runs without it (the registry steps are skipped).
 */

import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { dirname, join, resolve } from "node:path"
import { planE2e } from "./lib/e2e-port"
import { ensurePrivateSqliteFile } from "./lib/private-sqlite"
import { processStartTime } from "./lib/process-identity"
import { redactSecrets } from "./lib/redact"
import { resolveSohoBin } from "./lib/soho-bin"
import { formatCounts, migrateLibsql } from "./migrate-libsql"

let plan: ReturnType<typeof planE2e>
try {
  plan = planE2e(process.env.E2E_PORT)
} catch (error: unknown) {
  console.error(
    `e2e: ${error instanceof Error ? error.message : "invalid E2E_PORT"}`,
  )
  process.exit(2)
}
const LOCK = join(process.cwd(), ".playwright-mcp", plan.lockName)
const WAIT_MS = 15 * 60 * 1000
const STALE_MS = 20 * 60 * 1000
const POLL_MS = 2000
const PORT = plan.port
const COLLAB_PORT = PORT + 2
const VITE_BIN = join(process.cwd(), "node_modules/vite/bin/vite.js")
// Where the `soho` binary lives (see scripts/lib/soho-bin.ts); absent when no
// soho is installed, and every soho call below is then skipped.
const SOHO_BIN = resolveSohoBin(
  process.env.SOHO_BIN,
  process.env.PATH,
  existsSync,
)
const SIGN_IN = plan.signInUrl
const DEV_LOG = join(process.cwd(), ".playwright-mcp", plan.devLogName)
const COLLAB_LOG = join(
  process.cwd(),
  ".playwright-mcp",
  `collab-hub-${PORT}-${process.pid}.log`,
)
const E2E_DATABASE_URL = plan.databaseUrl
const E2E_SECRET = "cinzel-e2e-secret-min-32-chars-local-only"
// Break-glass token for tests/e2e/root-token.e2e.test.ts; the dev server
// and Playwright (which inherits process.env) must share it.
const E2E_ROOT_TOKEN = "cinzel-e2e-root-token-min-32-chars-local-only"

const playwrightArgs = process.argv.slice(2)
function outputDirFromArgs(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument.startsWith("--output=") && argument.length > 9)
      return resolve(process.cwd(), argument.slice(9))
    if (
      argument === "--output" &&
      args[index + 1] !== undefined &&
      !args[index + 1].startsWith("-")
    )
      return resolve(process.cwd(), args[index + 1])
  }
  return undefined
}

const PLAYWRIGHT_OUTPUT_DIR = outputDirFromArgs(playwrightArgs)
const COLLAB_OUTPUT_LOG = PLAYWRIGHT_OUTPUT_DIR
  ? join(PLAYWRIGHT_OUTPUT_DIR, `collab-hub-${PORT}.log`)
  : undefined
const specArgs = playwrightArgs.filter(
  (arg) =>
    !arg.startsWith("-") &&
    (arg.includes("tests/e2e/") || arg.endsWith(".e2e.test.ts")),
)
const collabSpecs = [
  "collab-artifact.e2e.test.ts",
  "collab-description.e2e.test.ts",
  "collab-project-initiative.e2e.test.ts",
]
const isCollabSpec = (arg: string) =>
  collabSpecs.some((name) => arg.includes(name))
const collabSpecRequested = specArgs.some(isCollabSpec)
const ordinarySpecRequested = specArgs.some((arg) => !isCollabSpec(arg))
if (collabSpecRequested && ordinarySpecRequested) {
  console.error(
    "e2e: collaboration and ordinary specs must run in separate invocations; " +
      `run ${collabSpecs.join(", ")} separately from ordinary specs`,
  )
  process.exit(2)
}
// An explicit false is useful for the flag-off control in the collaboration
// spec; ordinary runs never inherit a production or local flag accidentally.
const collabSpecSelected =
  collabSpecRequested && process.env.COLLAB_ENABLED !== "false"
process.env.COLLAB_ENABLED = collabSpecSelected ? "true" : "false"

// Live-RPC proof mode (see the header): the bridge pair is minted here so the
// operator's own COLLAB_LIVE_RPC_* never reach the bridge. The mode is local:
// an inherited non-local ENV fails the run instead of proving a fake bridge.
const liveRpcMode = process.env.E2E_COLLAB_LIVE_RPC === "1"
if (liveRpcMode && !collabSpecRequested) {
  console.error(
    "e2e: E2E_COLLAB_LIVE_RPC=1 needs collaboration specs in the invocation",
  )
  process.exit(2)
}
if (liveRpcMode && !collabSpecSelected) {
  console.error(
    "e2e: E2E_COLLAB_LIVE_RPC=1 runs with the hub on; drop COLLAB_ENABLED=false",
  )
  process.exit(2)
}
if (liveRpcMode && process.env.ENV && process.env.ENV !== "local") {
  console.error(
    `e2e: E2E_COLLAB_LIVE_RPC=1 is a local-only mode, not ENV=${process.env.ENV}`,
  )
  process.exit(2)
}
// Synthetic per-invocation bridge credentials: 32 random bytes of hex for the
// MAC secret, and the loopback origin of the hub this very run starts.
const LIVE_RPC_SECRET = randomBytes(32).toString("hex")
const LIVE_RPC_URL = `http://127.0.0.1:${COLLAB_PORT}`
// Checkpoint hold the hub applies only when it reads this under ENV=local
// (src/server/collab/main.ts). The proof window stays far inside it; the
// other collaboration scenarios keep the hub defaults.
const LIVE_RPC_STORE_HOLD_MS = "60000"

type ManagedProcess = {
  pid: number
  startTime: string
}

const managedProcesses: ManagedProcess[] = []

function tryLock(): boolean {
  // The parent is gitignored and missing in a fresh checkout or worktree;
  // without it the atomic mkdir below fails with ENOENT and every run would
  // wait forever for a lock nobody holds.
  mkdirSync(dirname(LOCK), { recursive: true })
  try {
    mkdirSync(LOCK, { recursive: false })
    writeFileSync(
      join(LOCK, "owner"),
      `${process.pid} ${new Date().toISOString()}\n`,
    )
    return true
  } catch {
    return false
  }
}

function lockIsStale(): boolean {
  try {
    return Date.now() - statSync(LOCK).mtimeMs > STALE_MS
  } catch {
    return false
  }
}

const started = Date.now()
let announced = false
while (!tryLock()) {
  if (lockIsStale()) {
    console.error(`e2e: removing stale lock ${LOCK}`)
    rmSync(LOCK, { recursive: true, force: true })
    continue
  }
  if (!announced) {
    console.error("e2e: another run holds the lock, waiting…")
    announced = true
  }
  if (Date.now() - started > WAIT_MS) {
    console.error("e2e: gave up waiting for the lock after 15 minutes")
    process.exit(1)
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, POLL_MS)
}

const release = () => rmSync(LOCK, { recursive: true, force: true })
let terminating = false
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (terminating) return
    terminating = true
    stopManagedProcesses()
    release()
    process.exit(130)
  })
}

function registerWithSoho(pid: number) {
  if (!SOHO_BIN) return
  const result = spawnSync(SOHO_BIN, ["procs", "add", String(pid)], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  if (result.error || result.status !== 0)
    console.error(`e2e: process registry unavailable for pid ${pid}`)
}

function rememberProcess(pid: number, label: string): ManagedProcess {
  const startTime = processStartTime(pid)
  if (!startTime)
    throw new Error(`e2e: could not record ${label} process ${pid}`)
  const managed = { pid, startTime }
  managedProcesses.push(managed)
  registerWithSoho(pid)
  console.error(`e2e: ${label} started (pid ${pid})`)
  return managed
}

function stillManaged(managed: ManagedProcess): boolean {
  return processStartTime(managed.pid) === managed.startTime
}

function sleep(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createServer()
    probe.once("error", () =>
      reject(new Error(`e2e: port ${port} is already occupied`)),
    )
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()))
  })
}

async function signInReady(): Promise<boolean> {
  try {
    const response = await fetch(SIGN_IN, {
      signal: AbortSignal.timeout(5000),
    })
    return response.status === 200
  } catch {
    return false
  }
}

function fill(env: NodeJS.ProcessEnv, key: string, value: string) {
  if (!env[key]?.trim()) env[key] = value
}

function nodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  env.DATABASE_URL = E2E_DATABASE_URL
  env.AI_PROVIDER = "fake"
  env.COLLAB_ENABLED = collabSpecSelected ? "true" : "false"
  if (collabSpecSelected) env.COLLAB_PORT = String(COLLAB_PORT)
  else delete env.COLLAB_PORT
  if (liveRpcMode) {
    // Assigned, never filled: the bridge runs with this pair and nothing the
    // operator may have configured for a real deployment.
    env.COLLAB_LIVE_RPC_URL = LIVE_RPC_URL
    env.COLLAB_LIVE_RPC_SECRET = LIVE_RPC_SECRET
  }
  fill(
    env,
    "APP_URL",
    plan.custom ? `http://localhost:${PORT}` : "http://localhost:3000",
  )
  fill(env, "ENV", "local")
  fill(env, "BETTER_AUTH_SECRET", E2E_SECRET)
  return env
}

function startDevServer(env: NodeJS.ProcessEnv) {
  const log = openSync(DEV_LOG, "a")
  try {
    // A custom port is forced with --strictPort so a busy port fails instead
    // of drifting to another one (3000 included). The direct Vite entry is
    // the process leader recorded below; no shell or package runner is in
    // the signal path.
    const args = ["dev", "--host", "--config", "vite.config.node.ts"]
    if (liveRpcMode) {
      // The proof's listeners stay on loopback: this run's app binds 127.0.0.1
      // only, beside the hub it already pins to 127.0.0.1.
      args.splice(2, 0, "127.0.0.1")
    }
    if (plan.custom) args.push("--port", String(PORT), "--strictPort")
    const child = spawn("node", [VITE_BIN, ...args], {
      detached: true,
      env,
      stdio: ["ignore", log, log],
    })
    child.unref()
    if (child.pid === undefined)
      throw new Error("e2e: dev server did not start")
    return rememberProcess(child.pid, "dev server")
  } finally {
    closeSync(log)
  }
}

function collabEnv(): NodeJS.ProcessEnv {
  const env = nodeEnv()
  env.COLLAB_ENABLED = "true"
  env.COLLAB_HOST = "127.0.0.1"
  env.COLLAB_PORT = String(COLLAB_PORT)
  env.COLLAB_MAX_STATE_BYTES = "16384"
  if (liveRpcMode) env.CINZEL_E2E_COLLAB_STORE_HOLD_MS = LIVE_RPC_STORE_HOLD_MS
  return env
}

function startCollabHub() {
  const log = openSync(COLLAB_LOG, "a")
  const env = collabEnv()
  console.error(`e2e: collab hub capture ${COLLAB_LOG}`)
  try {
    const build = spawnSync("bun", ["run", "build:collab"], {
      env,
      stdio: ["ignore", log, log],
    })
    if (build.error || build.status !== 0)
      throw new Error("e2e: collaboration hub build failed")
    const child = spawn("node", [join(process.cwd(), "dist/collab/main.mjs")], {
      detached: true,
      env,
      stdio: ["ignore", log, log],
    })
    child.unref()
    if (child.pid === undefined)
      throw new Error("e2e: collab hub did not start")
    return rememberProcess(child.pid, "collab hub")
  } finally {
    closeSync(log)
  }
}

function preserveCollabLog() {
  if (!existsSync(COLLAB_LOG)) return
  const outputDir = PLAYWRIGHT_OUTPUT_DIR
  if (outputDir === undefined || COLLAB_OUTPUT_LOG === undefined) {
    console.error(`e2e: collab hub log ${COLLAB_LOG}`)
    return
  }
  mkdirSync(outputDir, { recursive: true })
  copyFileSync(COLLAB_LOG, COLLAB_OUTPUT_LOG)
  console.error(`e2e: collab hub log ${COLLAB_OUTPUT_LOG}`)
}

// The hub answers exactly "ok" (200) on /collab/health. Any other answer on
// the port is a different listener that took it before the hub bound (a
// sibling run's dev server); the hub's bind then fails without the process
// exiting, so without this the readiness poll would chase the foreign
// listener for the whole 90 s.
async function collabHubHealth(): Promise<
  { state: "ok" } | { state: "foreign"; status: number } | { state: "pending" }
> {
  try {
    const response = await fetch(
      `http://127.0.0.1:${COLLAB_PORT}/collab/health`,
      { signal: AbortSignal.timeout(5000) },
    )
    const body = await response.text()
    if (response.status === 200 && body === "ok") return { state: "ok" }
    return { state: "foreign", status: response.status }
  } catch {
    return { state: "pending" }
  }
}

async function waitForCollabHub(managed: ManagedProcess) {
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (!stillManaged(managed))
      throw new Error("e2e: collab hub exited before becoming ready")
    const health = await collabHubHealth()
    if (health.state === "foreign")
      throw new Error(
        `e2e: port ${COLLAB_PORT} is already taken by another process ` +
          `(its /collab/health answered ${health.status}, not the hub's "ok"); ` +
          `the collab hub never bound it — free the port and retry`,
      )
    if (health.state === "ok") {
      sleep(200)
      if (stillManaged(managed)) return
    }
    if (!stillManaged(managed))
      throw new Error("e2e: collab hub exited before becoming ready")
    sleep(1000)
  }
  throw new Error("e2e: collab hub did not answer /collab/health within 90s")
}

function stopManagedProcess(managed: ManagedProcess) {
  if (!stillManaged(managed)) {
    console.error(
      `e2e: refusing to signal pid ${managed.pid}; process identity changed`,
    )
    return
  }
  const result = SOHO_BIN
    ? spawnSync(SOHO_BIN, ["procs", "stop", String(managed.pid)], {
        stdio: ["ignore", "ignore", "ignore"],
      })
    : undefined
  for (let i = 0; i < 25 && stillManaged(managed); i++) sleep(200)
  if (!stillManaged(managed)) return
  if (result && (result.error || result.status !== 0))
    console.error(`e2e: soho could not stop managed pid ${managed.pid}`)
  const group = -managed.pid
  try {
    if (!stillManaged(managed)) return
    process.kill(group, "SIGTERM")
  } catch {
    console.error(`e2e: could not signal managed pid ${managed.pid}`)
    return
  }
  for (let i = 0; i < 25 && stillManaged(managed); i++) sleep(200)
  if (!stillManaged(managed)) return
  try {
    if (!stillManaged(managed)) return
    process.kill(group, "SIGKILL")
  } catch {
    console.error(`e2e: could not stop managed pid ${managed.pid}`)
  }
}

function stopManagedProcesses() {
  for (const managed of [...managedProcesses].reverse())
    stopManagedProcess(managed)
}

/**
 * Ready only when `/sign-in` answers and the spawned Vite leader still has
 * the recorded identity. A foreign process on the port is never signaled;
 * the direct strict-port child exits and this run fails instead.
 */
async function waitUntilReady(managed?: ManagedProcess) {
  const deadline = Date.now() + 90_000
  let answered = false
  while (Date.now() < deadline) {
    const up = await signInReady()
    if (up && (!managed || stillManaged(managed))) return
    if (managed && !stillManaged(managed))
      throw new Error("e2e: dev server exited before becoming ready")
    answered = answered || up
    sleep(1000)
  }
  throw new Error(
    answered
      ? `e2e: :${PORT} answered /sign-in but the listener is not the dev server this run recognizes`
      : "e2e: dev server did not answer /sign-in within 90s",
  )
}

async function ensureDevServer() {
  if (process.env.E2E_KEEP_SERVER) return
  await assertPortFree(PORT)
  const managed = startDevServer(nodeEnv())
  await waitUntilReady(managed)
}

let status = 1
try {
  fill(process.env, "CINZEL_ROOT_TOKEN", E2E_ROOT_TOKEN)
  // Specs that open the database directly read this. With a custom port it
  // must be the server's database, so an inherited value never wins.
  if (plan.custom) process.env.E2E_DATABASE_URL = E2E_DATABASE_URL
  mkdirSync(join(process.cwd(), ".data"), { recursive: true })
  ensurePrivateSqliteFile(E2E_DATABASE_URL)
  const env = nodeEnv()
  const counts = await migrateLibsql(env)
  console.error(`e2e: ${formatCounts(counts)}`)
  await ensureDevServer()
  if (collabSpecSelected) {
    if (COLLAB_PORT > 65535 || COLLAB_PORT === 3000 || COLLAB_PORT === 3210)
      throw new Error(
        `e2e: derived collaboration port ${COLLAB_PORT} is invalid`,
      )
    await assertPortFree(COLLAB_PORT)
    const hub = startCollabHub()
    await waitForCollabHub(hub)
    console.error(`e2e: collab hub ready on :${COLLAB_PORT}`)
    if (liveRpcMode)
      // Names the origin only: the minted secret is never logged.
      console.error(
        `e2e: live-RPC bridge mode on ${LIVE_RPC_URL} (synthetic secret)`,
      )
  }
  const result = spawnSync("bunx", ["playwright", "test", ...playwrightArgs], {
    stdio: "inherit",
  })
  status = result.status ?? 1
} catch (error: unknown) {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "e2e failed"
  console.error(redactSecrets(message, process.env))
  status = 1
} finally {
  stopManagedProcesses()
  preserveCollabLog()
  release()
}
process.exit(status)
