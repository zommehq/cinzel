import { createServer } from "node:http"
import type { Socket } from "node:net"
import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { AppDatabase } from "@/server/commands/types"
import { type DB, getDb } from "./client.libsql"
import { combineAbortSignals } from "./client-options"
import { runAtomic } from "./transaction"

const item = sqliteTable("item", {
  id: text("id").primaryKey(),
})

type OpenClient = {
  close: () => void
  execute: (sql: string) => Promise<unknown>
}

const open: OpenClient[] = []

function libsqlClient(db: DB): OpenClient {
  // `DB` is the command-facing sqlite type. The libsql driver also exposes
  // `$client`, which this test uses to create the table and close the handle.
  return (db as unknown as { $client: OpenClient }).$client
}

async function openDb() {
  const db = getDb({ DATABASE_URL: ":memory:" })
  const client = libsqlClient(db)
  open.push(client)
  await client.execute("create table item (id text primary key)")
  return db
}

afterEach(() => {
  for (const client of open) client.close()
  open.length = 0
})

describe("libsql getDb", () => {
  test("refuses a missing DATABASE_URL by name", () => {
    expect(() => getDb({})).toThrow(
      "Missing environment variable: DATABASE_URL",
    )
  })

  test("is the database commands already accept", async () => {
    const db = await openDb()
    const typed: AppDatabase = db
    expect(typeof typed.insert).toBe("function")
    expect("batch" in db && typeof db.batch === "function").toBe(true)
  })

  test("runAtomic batch rolls back when a later statement fails", async () => {
    const db = await openDb()
    await expect(
      runAtomic(db, [
        db.insert(item).values({ id: "a" }),
        db.insert(item).values({ id: "a" }),
      ]),
    ).rejects.toThrow(/UNIQUE constraint failed/)

    expect(await db.select().from(item)).toEqual([])
  })

  test("runAtomic batch commits when every statement succeeds", async () => {
    const db = await openDb()
    await runAtomic(db, [
      db.insert(item).values({ id: "a" }),
      db.insert(item).values({ id: "b" }),
    ])

    const rows = await db.select().from(item)
    expect(rows.map((row) => row.id).sort()).toEqual(["a", "b"])
  })
})

/**
 * P6 — the probe signal must abort the real HTTP request the libSQL driver
 * makes, not only bound the response time. The proofs below use the real
 * `@libsql/client` SDK (no mock pretending to abort): a local server that
 * hangs, a closed port and a 502 server, with `globalThis.fetch` wrapped
 * only to observe the `Request` the SDK actually sends.
 */

function openHangingServer() {
  const sockets: Socket[] = []
  const server = createServer((req) => {
    // Accept the connection and never answer: the probe must be the one to
    // cancel it.
    void req
  })
  server.on("connection", (socket: Socket) => {
    sockets.push(socket)
  })
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of sockets) socket.destroy()
            server.close(() => done())
          }),
      })
    })
  })
}

describe("combineAbortSignals", () => {
  test("aborts as soon as any input aborts (both directions)", async () => {
    const a = new AbortController()
    const b = new AbortController()
    const combined = combineAbortSignals(a.signal, b.signal)
    expect(combined.aborted).toBe(false)
    a.abort("probe deadline")
    expect(combined.aborted).toBe(true)

    const c = new AbortController()
    const d = new AbortController()
    const combined2 = combineAbortSignals(c.signal, d.signal)
    d.abort()
    expect(combined2.aborted).toBe(true)
  })

  test("an already-aborted input aborts the combined immediately", () => {
    const dead = new AbortController()
    dead.abort("prior")
    const live = new AbortController()
    const combined = combineAbortSignals(dead.signal, live.signal)
    expect(combined.aborted).toBe(true)
  })

  test("a single signal is returned as-is; no signal gives a stable one", () => {
    const only = new AbortController().signal
    expect(combineAbortSignals(only, null, undefined)).toBe(only)
    const stable = combineAbortSignals(undefined, null)
    expect(stable.aborted).toBe(false)
    const stableAgain = combineAbortSignals()
    expect(stableAgain.aborted).toBe(false)
  })
})

describe("libsql getDb with a probe signal (P6)", () => {
  test("file mode ignores the injected fetch (native driver) and works", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("file mode must not go through fetch")
    })
    const realFetch = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const db = getDb(
        { DATABASE_URL: ":memory:" },
        { signal: new AbortController().signal },
      )
      const row = await db.get<{ 1: number }>("SELECT 1")
      expect(row).toEqual({ 1: 1 })
      expect(fetchSpy).not.toHaveBeenCalled()
      libsqlClient(db).close()
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test("a hung HTTP request is really aborted by the probe signal (real SDK)", async () => {
    const server = await openHangingServer()
    const captured: Request[] = []
    const realFetch = globalThis.fetch
    // Keep a reference only: re-wrapping the Request with `new Request(...)`
    // marks it used and the driver's own fetch call would throw.
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      if (input instanceof Request) captured.push(input)
      return realFetch(input, init)
    }
    try {
      const db = getDb(
        { DATABASE_URL: server.url },
        { signal: AbortSignal.timeout(300) },
      )
      const started = Date.now()
      await expect(db.get("SELECT 1")).rejects.toBeTruthy()
      const elapsed = Date.now() - started
      expect(elapsed).toBeGreaterThanOrEqual(250)
      expect(elapsed).toBeLessThan(1500)
      // The real SDK issued the pipeline request through the injected
      // fetch, and the request's own signal was the one aborted.
      expect(captured.length).toBeGreaterThan(0)
      const first = captured[0]
      expect(first.method).toBe("POST")
      expect(new URL(first.url).pathname).toBe("/v2/pipeline")
      expect(first.signal.aborted).toBe(true)
    } finally {
      globalThis.fetch = realFetch
      await server.close()
    }
  })

  test("a closed port rejects fast (no listener ever opened)", async () => {
    const db = getDb({ DATABASE_URL: "http://127.0.0.1:1" })
    const started = Date.now()
    await expect(db.get("SELECT 1")).rejects.toBeTruthy()
    expect(Date.now() - started).toBeLessThan(3000)
  })

  test("a 502 from the server rejects the probe query", async () => {
    const sockets: Socket[] = []
    const server = createServer((_req, res) => {
      res.writeHead(502)
      res.end("Bad Gateway")
    })
    server.on("connection", (socket: Socket) => {
      sockets.push(socket)
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    try {
      const db = getDb({ DATABASE_URL: `http://127.0.0.1:${port}` })
      await expect(db.get("SELECT 1")).rejects.toBeTruthy()
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((done) => server.close(() => done()))
    }
  })
})

/**
 * P6 scope — the `getDb` config/signal contract (review T082815 F2). Only
 * the SDK's `createClient` is mocked (to capture the config); the wrapper
 * under test is the REAL one (`vi.importFresh` re-imports `client.libsql.ts`
 * with the real `combineAbortSignals` and the real schema), and the captured
 * `fetch` runs against a REAL local hung server with the REAL global
 * `fetch`. The surviving mutants M3b (wrapper drops the request's own
 * signal) and M3c (`libsql:` outside the HTTP branch) are killed below.
 */
type CapturedConfig = {
  fetch?: (request: Request) => Promise<unknown>
} & Record<string, unknown>

let freshModuleCounter = 0

async function captureGetDbConfig(
  env: { DATABASE_URL: string; DATABASE_AUTH_TOKEN?: string },
  signal: AbortSignal | undefined,
): Promise<CapturedConfig> {
  const captured: CapturedConfig[] = []
  vi.doMock("@libsql/client", () => ({
    createClient: (config: unknown) => {
      captured.push(config as CapturedConfig)
      return { close: () => undefined, execute: async () => ({ rows: [] }) }
    },
  }))
  try {
    // Cache-busted import (vitest 4 has no `vi.importFresh`): a NEW
    // `client.libsql` instance that resolves `@libsql/client` against the
    // factory above. The wrapper and `combineAbortSignals` inside it are
    // the real ones — only the SDK's `createClient` is replaced.
    freshModuleCounter += 1
    const modulePath = `./client.libsql?p6config=${freshModuleCounter}`
    const fresh = await import(modulePath)
    fresh.getDb(env, { signal })
    expect(captured.length).toBe(1)
    return captured[0]
  } finally {
    vi.doUnmock("@libsql/client")
  }
}

describe("libsql getDb config contract (SDK createClient mocked, real wrapper, real local fetch)", () => {
  test("remote http URL with a signal carries the fetch wrapper; file:/no-signal configs do not", async () => {
    const remote = await captureGetDbConfig(
      { DATABASE_URL: "http://127.0.0.1:1/probe.sqlite" },
      new AbortController().signal,
    )
    expect(typeof remote.fetch).toBe("function")
    const file = await captureGetDbConfig(
      { DATABASE_URL: ":memory:" },
      new AbortController().signal,
    )
    expect("fetch" in file).toBe(false)
    const noSignal = await captureGetDbConfig(
      { DATABASE_URL: "http://127.0.0.1:1/probe.sqlite" },
      undefined,
    )
    expect("fetch" in noSignal).toBe(false)
  })

  test("libsql: URL with a signal is the HTTP driver (fetch wrapper present)", async () => {
    // M3c: `libsql:` must stay inside the remote-URL branch — the SDK
    // expands it to https and the injected fetch is the only real
    // cancellation point of that request.
    const cfg = await captureGetDbConfig(
      { DATABASE_URL: "libsql://127.0.0.1:1/probe.sqlite" },
      new AbortController().signal,
    )
    expect(typeof cfg.fetch).toBe("function")
  })

  test("aborting the REQUEST's own signal (external signal alive) rejects the wrapper's real fetch", async () => {
    // M3b: the wrapper re-issues the request with
    // `combineAbortSignals(request.signal, options.signal)`. If
    // `request.signal` is dropped from the combine, this real local fetch
    // never settles and the test fails (the 3 s guard only turns a silent
    // hang into a failure).
    const server = await openHangingServer()
    try {
      const settle = (p: Promise<unknown>) =>
        Promise.race([
          p.then(
            () => "resolved" as const,
            () => "rejected" as const,
          ),
          new Promise<"timeout">((resolve) => {
            const timer = setTimeout(() => resolve("timeout"), 3000)
            timer.unref?.()
          }),
        ])
      // direction 1 (M3b killer): the request's own signal aborts while
      // the external (probe) signal is alive
      const cfg1 = await captureGetDbConfig(
        { DATABASE_URL: server.url },
        new AbortController().signal,
      )
      expect(typeof cfg1.fetch).toBe("function")
      if (typeof cfg1.fetch !== "function") return
      const own = new AbortController()
      const first = cfg1.fetch(
        new Request(server.url, { method: "POST", signal: own.signal }),
      )
      own.abort()
      expect(await settle(first)).toBe("rejected")
      // direction 2: the external signal aborts while the request's own
      // signal is alive (the probe-deadline direction, re-proven at the
      // wrapper level)
      const external = new AbortController()
      const cfg2 = await captureGetDbConfig(
        { DATABASE_URL: server.url },
        external.signal,
      )
      if (typeof cfg2.fetch !== "function") return
      const second = cfg2.fetch(
        new Request(server.url, {
          method: "POST",
          signal: new AbortController().signal,
        }),
      )
      external.abort()
      expect(await settle(second)).toBe("rejected")
    } finally {
      await server.close()
    }
  })
})
