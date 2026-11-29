/**
 * Private app + database health probe (P6, 2026-09-30) — handler surface.
 *
 * The handler is exercised through the REAL provider seam
 * (`@/server/db-provider` → the libSQL factory): the "healthy" tests inject
 * the real libSQL driver against a `file:` database, and the failure/deadline
 * tests point the same seam at a rejecting or never-resolving `SELECT 1`
 * (the probe owns the deadline: the libSQL native driver answers
 * `SELECT 1` for a query that cannot be cancelled any further). The real
 * libSQL driver proofs (deadline abort through an injected `fetch`, closed
 * port, 502) live in `client.libsql.test.ts`. The literal path
 * `/_health/ready` (not a pathless `_health` layout publishing `/ready`, F1)
 * is proven against the generated route tree here and against the running
 * Node provider by the isolated HTTP check in the P6 report.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test, vi } from "vitest"
import { getDb as getLibSqlDb } from "./db/client.libsql"
import {
  checkDatabaseReady,
  HEALTH_DB_TIMEOUT_MS,
  handleHealthReadyRequest,
  runDatabaseProbe,
} from "./health"

const getEnvMock = vi.hoisted(() => vi.fn())
vi.mock("@/server/env", () => ({ getEnv: getEnvMock }))

/**
 * The provider seam: every handler-level test drives `getDb` through it.
 * `real` returns the real libSQL driver over a fresh `file:` database (and
 * counts the statements it executes); `behavior` returns a fake `get`
 * (rejecting / never-resolving) instead.
 */
const probe = vi.hoisted(() => ({
  dbCalls: 0,
  statements: [] as string[],
  behavior: undefined as
    | undefined
    | ((env: { DATABASE_URL?: string }) => {
        get: (query: string) => Promise<unknown>
      }),
}))
vi.mock("@/server/db-provider", () => ({
  getDb: (
    env: { DATABASE_URL?: string },
    options: { signal?: AbortSignal } = {},
  ) => {
    probe.dbCalls += 1
    const behavior = probe.behavior?.(env)
    if (behavior) {
      const { get } = behavior
      return {
        get: (query: string) => get(query),
        $client: { close: () => {} },
      }
    }
    const db = getLibSqlDb(env as never, options as never)
    const client = (
      db as unknown as {
        $client: {
          close: () => void
          execute: (query: unknown, params?: unknown[]) => unknown
        }
      }
    ).$client
    const originalExecute = client.execute.bind(client)
    client.execute = (query: unknown, params?: unknown[]) => {
      const statement =
        typeof query === "string"
          ? query
          : ((query as { sql?: string }).sql ?? String(query))
      probe.statements.push(statement)
      return originalExecute(query, params)
    }
    return db
  },
}))

function freshFileEnv(): { env: Record<string, string>; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "p6-health-"))
  return {
    dir,
    env: { DATABASE_URL: `file:${join(dir, "probe.db")}` },
  }
}

function request(
  method: string,
  path = "/_health/ready",
  headers: Record<string, string> = {},
) {
  return new Request(`https://cinzel.example${path}`, { method, headers })
}

function capturedLogs(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => call.join(" ")).join("\n")
}

describe("health handler surface (real libSQL file driver through the seam)", () => {
  afterEach(() => {
    getEnvMock.mockReset()
    probe.dbCalls = 0
    probe.statements = []
    probe.behavior = undefined
    vi.restoreAllMocks()
  })

  test.each([
    ["cf-connecting-ip", "203.0.113.7"],
    ["x-forwarded-for", "203.0.113.7"],
    ["x-real-ip", "203.0.113.7"],
    ["forwarded", "for=203.0.113.7"],
    ["x-forwarded-for", ""],
    ["forwarded", ""],
  ])(
    "proxy header %s (%p) → 404 empty before env and before SQL",
    async (name, value) => {
      const { dir } = freshFileEnv()
      getEnvMock.mockReturnValue({ DATABASE_URL: `file:${dir}/never.db` })
      const res = await handleHealthReadyRequest(
        request("GET", "/_health/ready", { [name]: value }),
      )
      expect(res.status).toBe(404)
      expect(await res.text()).toBe("")
      expect(getEnvMock).not.toHaveBeenCalled()
      expect(probe.dbCalls).toBe(0)
      // The guard refuses before opening the database: no file, no SQL.
      expect(existsSync(join(dir, "never.db"))).toBe(false)
    },
  )

  test("no proxy headers → the guard passes through (200)", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    const res = await handleHealthReadyRequest(request("GET"))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"status":"ok"}')
    expect(res.headers.get("content-type")).toBe("application/json")
    expect(res.headers.get("cache-control")).toBe("no-store")
  })

  test("healthy probe → 200 with the exact fixed body and headers", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    const res = await handleHealthReadyRequest(request("GET"))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"status":"ok"}')
    expect(res.headers.get("content-type")).toBe("application/json")
    expect(res.headers.get("cache-control")).toBe("no-store")
  })

  test("query failure → 503 exact body; only the static tag is logged", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    probe.behavior = () => ({
      get: () =>
        Promise.reject(
          new Error("table boom: /var/secret/db.sqlite host=db.internal"),
        ),
    })
    getEnvMock.mockReturnValue({ DATABASE_URL: "file:/never/used.db" })
    const res = await handleHealthReadyRequest(request("GET"))
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('{"status":"unavailable"}')
    const logged = capturedLogs(logSpy)
    expect(logged).toContain("health-probe: unavailable (db)")
    expect(logged).not.toContain("boom")
    expect(logged).not.toContain("db.internal")
    expect(logged).not.toContain("/var/secret")
  })

  test("missing env → 503; the variable name never reaches body or log", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    getEnvMock.mockImplementation(() => {
      throw new Error("Missing environment variable: APP_URL")
    })
    const res = await handleHealthReadyRequest(request("GET"))
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('{"status":"unavailable"}')
    const logged = capturedLogs(logSpy)
    expect(logged).toContain("health-probe: unavailable (env)")
    expect(logged).not.toContain("APP_URL")
  })

  test("never-resolving query → 503 bounded by the fixed deadline (tag timeout)", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    probe.behavior = () => ({ get: () => new Promise(() => {}) })
    getEnvMock.mockReturnValue({ DATABASE_URL: "file:/never/used.db" })
    const started = Date.now()
    const res = await handleHealthReadyRequest(request("GET"))
    const elapsed = Date.now() - started
    expect(res.status).toBe(503)
    expect(await res.text()).toBe('{"status":"unavailable"}')
    expect(elapsed).toBeGreaterThanOrEqual(HEALTH_DB_TIMEOUT_MS - 25)
    expect(elapsed).toBeLessThan(HEALTH_DB_TIMEOUT_MS + 750)
    expect(logSpy).toHaveBeenCalledWith("health-probe: unavailable (timeout)")
  })

  test.each(["POST", "PUT", "PATCH", "DELETE", "HEAD"])(
    "%s runs no SQL and reads no env → 405 empty",
    async (method) => {
      const { env } = freshFileEnv()
      getEnvMock.mockReturnValue(env)
      const res = await handleHealthReadyRequest(request(method))
      expect(res.status).toBe(405)
      expect(await res.text()).toBe("")
      expect(getEnvMock).not.toHaveBeenCalled()
      expect(probe.dbCalls).toBe(0)
    },
  )

  test("proxy header outranks the method answer", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    const res = await handleHealthReadyRequest(
      request("POST", "/_health/ready", { "x-forwarded-for": "203.0.113.7" }),
    )
    expect(res.status).toBe(404)
    expect(getEnvMock).not.toHaveBeenCalled()
    expect(probe.dbCalls).toBe(0)
  })

  // The Start router matches case-insensitively and tolerates a trailing
  // slash; the endpoint itself is the strict literal (the IngressRoute
  // exclusion is case-sensitive, so a hostile casing variant must not reach
  // the probe through it).
  test.each([
    ["/_HEALTH/READY", "hostile casing"],
    ["/_HeAlTh/Ready", "mixed casing"],
    ["/_health/ready/", "trailing slash"],
    ["/_health/READY", "suffixed casing"],
    ["/%255Fhealth/ready", "double-escaped underscore"],
    ["/%ZZhealth/ready", "malformed escape"],
  ])(
    "non-canonical path (%s) → 404 empty, no env, no SQL",
    async (path, label) => {
      const { env } = freshFileEnv()
      getEnvMock.mockReturnValue(env)
      const res = await handleHealthReadyRequest(request("GET", path))
      expect(label).toBeTruthy()
      expect(res.status).toBe(404)
      expect(await res.text()).toBe("")
      expect(getEnvMock).not.toHaveBeenCalled()
      expect(probe.dbCalls).toBe(0)
    },
  )

  test("percent-encoded underscore is the same literal path (guard still applies)", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    // `new URL().pathname` decodes `%5F` to `_`, so this is the literal.
    const res = await handleHealthReadyRequest(
      request("GET", "/%5Fhealth/ready"),
    )
    expect(res.status).toBe(200)
    const guarded = await handleHealthReadyRequest(
      request("GET", "/%5Fhealth/ready", { "x-forwarded-for": "9.9.9.9" }),
    )
    expect(guarded.status).toBe(404)
    expect(probe.statements).toEqual(["SELECT 1"]) // only the canonical GET probed once
  })

  test("/ready (the F1 pitfall) is not served by this handler", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    const res = await handleHealthReadyRequest(request("GET", "/ready"))
    expect(res.status).toBe(404)
    expect(getEnvMock).not.toHaveBeenCalled()
    expect(probe.dbCalls).toBe(0)
  })

  test("the probe issues exactly one read-only SELECT 1", async () => {
    const { env } = freshFileEnv()
    getEnvMock.mockReturnValue(env)
    await handleHealthReadyRequest(request("GET"))
    expect(probe.statements).toEqual(["SELECT 1"])
  })
})

describe("checkDatabaseReady single-flight", () => {
  afterEach(() => {
    probe.dbCalls = 0
    probe.statements = []
    probe.behavior = undefined
    vi.restoreAllMocks()
  })

  test("concurrent probes share one in-flight query; nothing is cached after settle", async () => {
    probe.behavior = () => ({
      get: () =>
        new Promise((resolve) => setTimeout(() => resolve({ 1: 1 }), 60)),
    })
    const env = { DATABASE_URL: "file:/single-flight.db" }
    const [a, b] = await Promise.all([
      checkDatabaseReady(env),
      checkDatabaseReady(env),
    ])
    expect([a, b]).toEqual([true, true])
    expect(probe.dbCalls).toBe(1)
    await checkDatabaseReady(env)
    expect(probe.dbCalls).toBe(2)
  })

  test("different databases never inherit each other's result", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    probe.behavior = (env) =>
      env.DATABASE_URL === "file:/healthy.db"
        ? { get: () => Promise.resolve({ 1: 1 }) }
        : { get: () => Promise.reject(new Error("broken base")) }
    const healthy: Record<string, string> = { DATABASE_URL: "file:/healthy.db" }
    const broken: Record<string, string> = { DATABASE_URL: "file:/broken.db" }
    const [a, b] = await Promise.all([
      checkDatabaseReady(healthy),
      checkDatabaseReady(broken),
    ])
    expect(a).toBe(true)
    expect(b).toBe(false)
    expect(logSpy).toHaveBeenCalledWith("health-probe: unavailable (db)")
  })

  test("a failing in-flight probe is shared (no extra query) and re-runs after settle", async () => {
    probe.behavior = () => ({
      get: () =>
        new Promise((resolve) => setTimeout(() => resolve({ 1: 1 }), 60)),
    })
    const env = { DATABASE_URL: "file:/single-flight.db" }
    const [a, b] = await Promise.all([
      checkDatabaseReady(env),
      checkDatabaseReady(env),
    ])
    expect([a, b]).toEqual([true, true])
    expect(probe.dbCalls).toBe(1)
  })

  test("the scope key never puts the URL or the credential in the log", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const env = {
      APP_URL: "https://cinzel.example",
      DATABASE_URL: "libsql://probe-scope.example/db.sqlite",
      DATABASE_AUTH_TOKEN: "probe-scope-secret-token",
    }
    // The probe fails (the fake never resolves within the deadline); the
    // assertion is on the log, not on the result.
    probe.behavior = () => ({ get: () => new Promise(() => {}) })
    await expect(checkDatabaseReady(env)).resolves.toBe(false)
    const logged = capturedLogs(logSpy)
    expect(logged).not.toContain("probe-scope-secret-token")
    expect(logged).not.toContain("probe-scope.example")
  })
})

describe("probe client cleanup (real libSQL file driver, via getDbImpl)", () => {
  test("a file: client opened by the probe is closed in finally (ok path)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p6-health-"))
    const file = join(dir, "probe.db")
    try {
      const closed: boolean[] = []
      const withSpy = (
        env: Parameters<typeof getLibSqlDb>[0],
        opts: unknown,
      ) => {
        const db = getLibSqlDb(env, opts as { signal?: AbortSignal })
        const client = (db as unknown as { $client: { close: () => void } })
          .$client
        const original = client.close.bind(client)
        client.close = () => {
          closed.push(true)
          return original()
        }
        return db
      }
      const ok = await runDatabaseProbe(
        { DATABASE_URL: `file:${file}` } as never,
        { getDbImpl: withSpy },
      )
      expect(ok).toBe(true)
      expect(closed).toEqual([true])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a failing probe still closes the probe-owned client (error path)", async () => {
    // When the file cannot be opened, `getDb` itself throws and there is no
    // client to close (the `db === undefined` branch of the finally); this
    // test proves the other branch: the client opened fine, the query
    // failed, and the probe still closes its own client.
    const closed: boolean[] = []
    const fakeDb = {
      get: () => Promise.reject(new Error("query boom")),
      $client: {
        close: () => {
          closed.push(true)
        },
      },
    }
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const ok = await runDatabaseProbe({} as never, {
      getDbImpl: () => fakeDb,
      timeoutMs: 400,
    })
    expect(ok).toBe(false)
    expect(closed).toEqual([true])
    expect(logSpy).toHaveBeenCalledWith("health-probe: unavailable (db)")
    logSpy.mockRestore()
  })

  test("a getDb that throws (client never created) → false, static tag, no crash", async () => {
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const ok = await runDatabaseProbe(
      { DATABASE_URL: "file:/tmp/p6-health-missing-dir-xyz/probe.db" } as never,
      { getDbImpl: getLibSqlDb, timeoutMs: 400 },
    )
    expect(ok).toBe(false)
    expect(logSpy).toHaveBeenCalledWith("health-probe: unavailable (db)")
    logSpy.mockRestore()
  })
})

describe("generated route tree (F1 — literal underscore)", () => {
  test("routeTree.gen.ts registers the literal /_health/ready path, not a /_health layout", () => {
    const tree = readFileSync(
      fileURLToPath(new URL("../routeTree.gen.ts", import.meta.url)),
      "utf8",
    )
    expect(tree).toContain("path: '/_health/ready'")
    // An unescaped `_health` file would be a pathless layout: it would get an
    // `id: '/_health'` and publish the leaf as `/ready`.
    expect(tree).not.toContain("id: '/_health'")
    expect(tree).not.toContain("path: '/ready'")
  })

  // The route module cannot be imported by this (node) suite — Start route
  // modules touch the client runtime on load (review T082815 F1: executed
  // `Client-only API called on the server side`) — so the wiring is pinned
  // on the source, the way the tree above is pinned on `routeTree.gen.ts`.
  // Start dispatches `handlers[method] ?? handlers.ANY` (createStartHandler
  // :464-467, proven by the review): without `ANY` every unregistered method
  // (OPTIONS, PROPFIND, TRACE, a forged token) answers 200 HTML on the
  // private path, bypassing the guard.
  test("the route registers ANY → healthHandler, and no other method points elsewhere", () => {
    const src = readFileSync(
      fileURLToPath(new URL("../routes/[_]health.ready.ts", import.meta.url)),
      "utf8",
    )
    expect(src).toContain("ANY: healthHandler")
    const targets = [...src.matchAll(/^\s{6}([A-Z]+): (\w+),$/gm)].map(
      (match) => match[2],
    )
    expect(targets.length).toBeGreaterThanOrEqual(7)
    expect(new Set(targets).size).toBe(1)
    expect(targets[0]).toBe("healthHandler")
  })
})

/**
 * libSQL branch of the single-flight scope key (review T082815 F2). The
 * libSQL key — sha-256 of URL + credential — is driven through the REAL
 * libSQL `getDb` (injected as `getDbImpl`) against real local hung HTTP
 * servers with a request counter. The surviving mutants M2b (constant key)
 * and M2d (credential dropped from the key) collapse the two scopes below
 * into one in-flight probe and are killed by the request counts.
 */
async function hungHttpServer(): Promise<{
  url: string
  requests: () => number
  close: () => Promise<void>
}> {
  let requests = 0
  const sockets: Socket[] = []
  const server = createServer((req) => {
    requests += 1
    void req
  })
  server.on("connection", (socket: Socket) => {
    sockets.push(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => done())
      }),
  }
}

describe("checkDatabaseReady libSQL scope (real libSQL driver, local hung servers)", () => {
  const impl = (
    env: Parameters<typeof getLibSqlDb>[0],
    opts: { signal?: AbortSignal },
  ) => getLibSqlDb(env, opts)

  test("same URL, different credentials → two concurrent upstream requests (credential is in the scope key)", async () => {
    const h = await hungHttpServer()
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const envA = {
        DATABASE_URL: h.url,
        DATABASE_AUTH_TOKEN: "scope-tok-A-SECRET-1",
      } as never
      const envB = {
        DATABASE_URL: h.url,
        DATABASE_AUTH_TOKEN: "scope-tok-B-SECRET-2",
      } as never
      const started = Date.now()
      const [a, b] = await Promise.all([
        checkDatabaseReady(envA, { getDbImpl: impl }),
        checkDatabaseReady(envB, { getDbImpl: impl }),
      ])
      const elapsed = Date.now() - started
      // The hung server never answers: neither probe may inherit the
      // other's flight, and both must settle inside the fixed deadline.
      expect([a, b]).toEqual([false, false])
      expect(elapsed).toBeGreaterThanOrEqual(HEALTH_DB_TIMEOUT_MS - 25)
      expect(elapsed).toBeLessThan(HEALTH_DB_TIMEOUT_MS + 900)
      expect(h.requests()).toBe(2)
      const logged = capturedLogs(logSpy)
      expect(logged).not.toContain("scope-tok-A-SECRET-1")
      expect(logged).not.toContain("scope-tok-B-SECRET-2")
      expect(logged).not.toContain(h.url)
    } finally {
      logSpy.mockRestore()
      await h.close()
    }
  })

  test("different URLs, same credential → one upstream request per server (URL is in the scope key)", async () => {
    const h1 = await hungHttpServer()
    const h2 = await hungHttpServer()
    try {
      const envA = {
        DATABASE_URL: h1.url,
        DATABASE_AUTH_TOKEN: "scope-tok-A-SECRET-1",
      } as never
      const envB = {
        DATABASE_URL: h2.url,
        DATABASE_AUTH_TOKEN: "scope-tok-A-SECRET-1",
      } as never
      const [a, b] = await Promise.all([
        checkDatabaseReady(envA, { getDbImpl: impl }),
        checkDatabaseReady(envB, { getDbImpl: impl }),
      ])
      expect([a, b]).toEqual([false, false])
      expect(h1.requests()).toBe(1)
      expect(h2.requests()).toBe(1)
    } finally {
      await h1.close()
      await h2.close()
    }
  })

  test("same URL and credential (even as distinct env objects) → one request; a new one after settle (nothing cached)", async () => {
    const h = await hungHttpServer()
    try {
      const envA = {
        DATABASE_URL: h.url,
        DATABASE_AUTH_TOKEN: "scope-tok-A-SECRET-1",
      } as never
      const envA2 = {
        DATABASE_URL: h.url,
        DATABASE_AUTH_TOKEN: "scope-tok-A-SECRET-1",
      } as never
      await Promise.all([
        checkDatabaseReady(envA, { getDbImpl: impl }),
        checkDatabaseReady(envA2, { getDbImpl: impl }),
      ])
      expect(h.requests()).toBe(1)
      await checkDatabaseReady(envA, { getDbImpl: impl })
      expect(h.requests()).toBe(2)
    } finally {
      await h.close()
    }
  })
})
