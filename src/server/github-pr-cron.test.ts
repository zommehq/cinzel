import { spawnSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { eq } from "drizzle-orm"
import { expect, test, vi } from "vitest"
import { linkGithubPr } from "@/server/commands/github-pr"
import { createIssue } from "@/server/commands/issue"
import { issueGithubPr } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { handleGithubPrCronRequest, startGithubPrCron } from "./github-pr-cron"
import { startTelegramCron } from "./telegram-cron"

const now = new Date("2026-12-03T12:00:00Z")
const headSha = "a".repeat(40)
const grant = { installationId: "123", repositoryId: "456" }

function localEnv(): AppEnv {
  return {
    APP_URL: "http://127.0.0.1:3000",
    BETTER_AUTH_SECRET: "isolated-cron-test",
    DATABASE_URL: "file::memory:",
    ENV: "test",
  }
}

function cronRequest(
  method = "POST",
  headers: HeadersInit = { "x-edger-internal": "true" },
) {
  return new Request("https://cinzel.example/_internal/github-pr/tick", {
    headers,
    method,
  })
}

async function fixture() {
  const db = createMemoryDb()
  const { actor, teamId } = await seedOwner(db, { now })
  const issue = await createIssue(db, {
    actor,
    now,
    teamId,
    title: "Validate the packaged refresh",
  })
  const link = await linkGithubPr(db, {
    actor,
    issueId: issue.id,
    now,
    readGrant: async () => grant,
    url: "https://github.com/acme/widgets/pull/42",
    verify: async () => ({ prNumber: 42, repositoryId: grant.repositoryId }),
  })
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  })
  const env: AppEnv = {
    ...localEnv(),
    GITHUB_APP_ID: "789",
    GITHUB_APP_BINDINGS: JSON.stringify([
      {
        installationId: grant.installationId,
        repositories: [{ fullName: "acme/widgets", id: grant.repositoryId }],
        workspaceId: actor.workspaceId,
      },
    ]),
    GITHUB_APP_PRIVATE_KEY: privateKey,
  }
  return { db, env, link }
}

function syntheticResponse(input: Parameters<typeof fetch>[0]): Response {
  const url = new URL(input instanceof Request ? input.url : String(input))
  expect(url.origin).toBe("https://api.github.com")
  switch (url.pathname) {
    case "/app/installations/123/access_tokens":
      return Response.json({ token: "fixture-installation-token" })
    case "/repos/acme/widgets/pulls/42":
      return Response.json({
        base: { repo: { full_name: "acme/widgets", id: 456 } },
        head: { sha: headSha },
        merged_at: null,
        number: 42,
        state: "open",
      })
    case `/repos/acme/widgets/commits/${headSha}/check-runs`:
      return Response.json({
        check_runs: [
          {
            conclusion: "success",
            head_sha: headSha,
            id: 1,
            status: "completed",
          },
        ],
        total_count: 1,
      })
    case `/repos/acme/widgets/commits/${headSha}/status`:
      return new Response(null, { status: 204 })
    default:
      throw new Error("Unexpected address in the synthetic transport")
  }
}

test("the runtime boundary refuses web requests before reading configuration or the database", async () => {
  const env = vi.fn(localEnv)
  const getDatabase = vi.fn(() => {
    throw new Error("Unexpected database lookup")
  })
  const deps = { env, getDatabase }
  const refused = [
    await handleGithubPrCronRequest(cronRequest(), {
      ...deps,
      edgerBundle: false,
    }),
    await handleGithubPrCronRequest(cronRequest(), deps),
    await handleGithubPrCronRequest(cronRequest("POST", {}), {
      ...deps,
      edgerBundle: true,
    }),
    await handleGithubPrCronRequest(
      cronRequest("POST", {
        "x-edger-internal": "true",
        "x-forwarded-for": "192.0.2.1",
      }),
      { ...deps, edgerBundle: true },
    ),
  ]
  expect(refused.map((response) => response.status)).toEqual([
    404, 404, 404, 404,
  ])
  const wrongMethod = await handleGithubPrCronRequest(cronRequest("GET"), {
    ...deps,
    edgerBundle: true,
  })
  expect(wrongMethod.status).toBe(405)
  expect(wrongMethod.headers.get("allow")).toBe("POST")
  expect(env).not.toHaveBeenCalled()
  expect(getDatabase).not.toHaveBeenCalled()
})

test("an authorized EdgeR tick with no GitHub configuration never opens the database", async () => {
  const getDatabase = vi.fn(() => {
    throw new Error("Unexpected database lookup")
  })
  const fetchImpl = vi.fn<typeof fetch>()
  const response = await handleGithubPrCronRequest(cronRequest(), {
    edgerBundle: true,
    env: localEnv,
    fetchImpl,
    getDatabase,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(await response.json()).toEqual({ status: "off" })
  expect(getDatabase).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})

test("an authorized EdgeR tick persists PR and CI for the actual link", async () => {
  const { db, env, link } = await fixture()
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    syntheticResponse(input),
  )
  const response = await handleGithubPrCronRequest(cronRequest(), {
    edgerBundle: true,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase: () => db,
    now: () => now,
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({
    inspected: 1,
    refreshed: 1,
    status: "ran",
  })
  const [saved] = await db
    .select()
    .from(issueGithubPr)
    .where(eq(issueGithubPr.id, link.id))
  expect(saved).toMatchObject({
    checkState: "succeeded",
    headSha,
    prState: "open",
  })
  expect(fetchImpl).toHaveBeenCalledTimes(4)
})

test("EdgeR reports a sanitized refresh failure and retries on the next tick", async () => {
  const { db, env, link } = await fixture()
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
  const getDatabase = vi
    .fn(() => db)
    .mockImplementationOnce(() => {
      throw new Error("private-synthetic-database-detail")
    })
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
    syntheticResponse(input),
  )
  const deps = {
    edgerBundle: true,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase,
    now: () => now,
  }

  try {
    const failure = await handleGithubPrCronRequest(cronRequest(), deps)
    expect(failure.status).toBe(500)
    expect(failure.headers.get("cache-control")).toBe("no-store")
    expect(await failure.json()).toEqual({ status: "error" })
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      "cinzel github PR refresh failed",
    )
    expect(fetchImpl).not.toHaveBeenCalled()

    const resumed = await handleGithubPrCronRequest(cronRequest(), deps)
    expect(resumed.status).toBe(200)
    const [saved] = await db
      .select()
      .from(issueGithubPr)
      .where(eq(issueGithubPr.id, link.id))
    expect(saved).toMatchObject({
      prState: "open",
      checkState: "succeeded",
      headSha,
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  } finally {
    warning.mockRestore()
  }
})

test("Node schedules the same tick without piling up an interval that fires mid-refresh", async () => {
  const { db, env, link } = await fixture()
  const getDatabase = vi.fn(() => db)
  const timer = { unref: vi.fn() }
  const clearIntervalFn = vi.fn()
  const setIntervalFn = vi.fn((_fire: () => void, _ms: number) => timer)
  let releaseToken = () => {}
  const tokenGate = new Promise<void>((resolve) => {
    releaseToken = resolve
  })
  const fetchImpl = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    await tokenGate
    return syntheticResponse(input)
  })
  const handle = startGithubPrCron({
    clearIntervalFn,
    env: () => env,
    fetchImpl: fetchImpl as typeof fetch,
    getDatabase,
    now: () => now,
    setIntervalFn,
  })
  try {
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    expect(setIntervalFn).toHaveBeenCalledWith(expect.any(Function), 15_000)
    expect(timer.unref).toHaveBeenCalledOnce()
    const fire = setIntervalFn.mock.calls[0]?.[0]
    expect(fire).toBeDefined()
    fire?.()
    expect(getDatabase).toHaveBeenCalledOnce()
    releaseToken()
    await vi.waitFor(async () => {
      const [saved] = await db
        .select()
        .from(issueGithubPr)
        .where(eq(issueGithubPr.id, link.id))
      expect(saved?.checkState).toBe("succeeded")
    })
    await vi.waitFor(() => {
      fire?.()
      expect(getDatabase).toHaveBeenCalledTimes(2)
    })
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  } finally {
    releaseToken()
    handle.stop()
  }
  expect(clearIntervalFn).toHaveBeenCalledExactlyOnceWith(timer)
  setIntervalFn.mock.calls[0]?.[0]()
  expect(getDatabase).toHaveBeenCalledTimes(2)
})

// F2 (review cin139runtime-rev): the real launcher, not only the helper.
// A child process runs `server/index.ts` itself against a synthetic
// distribution module, with the real migrations on a temporary database
// and `Bun.serve` stubbed. Each scheduler starter reads the migrated
// database before recording itself, so the child proves the boot order
// (migrations → Telegram → GitHub → serve). Dropping the launcher's call
// to `startGithubPrCron` reddens the case with the export (the starter is
// there and never runs); the legacy-bundle control keeps the Telegram
// cron and the post-migration order when the export is absent.
const LAUNCHER_CHILD = `import { Database } from "bun:sqlite"
const events = []
const dbPath = process.env.CINZEL_CHILD_DB ?? ""
globalThis.launcherStarted = (name) => {
  const db = new Database(dbPath, { readonly: true })
  try {
    const table = db
      .query("SELECT name FROM sqlite_master WHERE name = 'github_pr_installation'")
      .get()
    const applied = db
      .query("SELECT name FROM __migrations WHERE name = '0049_github_pr_refresh'")
      .get()
    if (!table || !applied) throw new Error("migrations not visible to " + name)
    events.push(name)
  } finally {
    db.close()
  }
  return { stop() {} }
}
const listen = Promise.withResolvers()
Object.defineProperty(Bun, "serve", {
  value: (options) => {
    events.push("serve")
    listen.resolve(options)
    return { port: options.port }
  },
})
await import(process.env.CINZEL_CHILD_ENTRY)
let health = 0
let bundle = 0
try {
  const options = await listen.promise
  health = (await options.fetch(new Request("http://127.0.0.1/health"))).status
  bundle = (await options.fetch(new Request("http://127.0.0.1/_fixture"))).status
} catch (error) {
  console.error(String(error))
  process.exit(1)
}
process.stdout.write(JSON.stringify({ bundle, events, health }))
`

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))

function bootLauncher(withGithubExport: boolean): {
  bundle: number
  events: string[]
  health: number
} {
  const fixture = mkdtempSync(join(tmpdir(), "cinzel-launcher-"))
  try {
    mkdirSync(join(fixture, "server"))
    mkdirSync(join(fixture, "dist/node/client"), { recursive: true })
    mkdirSync(join(fixture, "dist/node/server"), { recursive: true })
    symlinkSync(
      join(repoRoot, "node_modules"),
      join(fixture, "node_modules"),
      "dir",
    )
    // The launcher copy reaches its real imports through the fixture: copy
    // the migration script and the journal exactly as the shipped tree has
    // them, so the child migrates this composition.
    for (const dir of ["scripts", "drizzle"]) {
      cpSync(join(repoRoot, dir), join(fixture, dir), { recursive: true })
    }
    writeFileSync(
      join(fixture, "server/index.ts"),
      readFileSync(join(repoRoot, "server/index.ts"), "utf8"),
    )
    writeFileSync(
      join(fixture, "dist/node/server/server.js"),
      [
        'export default { fetch: () => new Response("fixture") }',
        'export const startTelegramCron = () => globalThis.launcherStarted("telegram")',
        ...(withGithubExport
          ? [
              'export const startGithubPrCron = () => globalThis.launcherStarted("github")',
            ]
          : []),
      ].join("\n"),
    )
    const dbPath = join(fixture, "launcher.sqlite")
    writeFileSync(join(fixture, "boot.mjs"), LAUNCHER_CHILD)
    const run = spawnSync("bun", ["--no-env-file", "boot.mjs"], {
      cwd: fixture,
      encoding: "utf8",
      env: {
        CINZEL_CHILD_DB: dbPath,
        CINZEL_CHILD_ENTRY: pathToFileURL(join(fixture, "server/index.ts"))
          .href,
        DATABASE_URL: `file:${dbPath}`,
        PATH: process.env.PATH,
        PORT: "39001",
      },
      timeout: 30_000,
    })
    const output = `${run.stdout}${run.stderr}`
    expect(run.status, output).toBe(0)
    const line = run.stdout.split("\n").find((text) => text.startsWith("{"))
    expect(line, output).toBeDefined()
    return JSON.parse(line ?? "") as {
      bundle: number
      events: string[]
      health: number
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

test("the Node launcher starts the GitHub refresh after migrating, between Telegram and serving", () => {
  const observed = bootLauncher(true)
  expect(observed.events).toEqual(["telegram", "github", "serve"])
  expect(observed.health).toBe(200)
  expect(observed.bundle).toBe(200)
}, 60_000)

test("the Node launcher boots a bundle without the GitHub export and keeps Telegram and the order", () => {
  const observed = bootLauncher(false)
  expect(observed.events).toEqual(["telegram", "serve"])
  expect(observed.health).toBe(200)
  expect(observed.bundle).toBe(200)
}, 60_000)

// The other half of the F2 contract: the entrypoint must publish the
// export the launcher reads. Removing `export { startGithubPrCron }` from
// `src/server.ts` reddens this test while the launcher child stays green
// (the bundle there is synthetic) — the two decouplings fail separately.
test("the server entrypoint publishes the refresh export the Node launcher reads", async () => {
  const entry: Record<string, unknown> = await import("../server")
  expect(entry.startGithubPrCron).toBe(startGithubPrCron)
  expect(entry.startTelegramCron).toBe(startTelegramCron)
})
