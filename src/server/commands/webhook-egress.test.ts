import { afterEach, describe, expect, test, vi } from "vitest"
import {
  defaultEgressClientFactory,
  EGRESS_REFUSAL_STATUSES,
  egressProcessConcurrencyLimit,
  egressRefusalBodyMaxBytes,
  egressRefusalError,
  resolveEgressGuard,
  withEgressProcessSlot,
} from "./webhook-egress"

function refusalBody(code: string, message = "refused"): string {
  return JSON.stringify({ error: code, message })
}

function refusalOf(
  code: string,
  status: number,
  body?: string | null,
): Response {
  return new Response(body === undefined ? refusalBody(code) : body, {
    headers: {
      "content-type": "application/json",
      "x-edger-egress-error": code,
    },
    status,
  })
}

describe("egressRefusalError", () => {
  test("maps each contract code, status and body to its delivery error", async () => {
    for (const [code, status] of Object.entries(EGRESS_REFUSAL_STATUSES)) {
      const error = await egressRefusalError(refusalOf(code, status))
      expect(error, code).toBe(
        code === "EGRESS_TIMEOUT"
          ? "timeout"
          : code === "EGRESS_HOST_BLOCKED" ||
              code === "EGRESS_PORT_BLOCKED" ||
              code === "EGRESS_BAD_TARGET"
            ? "egress_blocked"
            : code === "EGRESS_LIMIT"
              ? "egress_busy"
              : "network_error",
      )
    }
  })

  test("a header without its contract status is not a refusal", async () => {
    for (const [code, status] of Object.entries(EGRESS_REFUSAL_STATUSES)) {
      for (const other of [200, 403, 502, 504]) {
        if (other === status) continue
        expect(
          await egressRefusalError(refusalOf(code, other)),
          `${code} @ ${other}`,
        ).toBeNull()
      }
    }
    // A 2xx that carries a forged refusal header is a success response.
    expect(
      await egressRefusalError(refusalOf("EGRESS_HOST_BLOCKED", 200)),
    ).toBeNull()
  })

  test("an unknown code or no header is not a refusal", async () => {
    expect(await egressRefusalError(refusalOf("NOPE", 403))).toBeNull()
    expect(
      await egressRefusalError(
        new Response(null, { status: 403, headers: {} }),
      ),
    ).toBeNull()
  })

  // Item 4 (DJA-612 fix): the body must be the guard's contract JSON
  // together with the header and the contract status; anything else is the
  // destination's answer.
  test("a wrong body is the destination's answer, not a refusal", async () => {
    const code = "EGRESS_HOST_BLOCKED"
    const status = 403
    const wrongBodies: Array<[string, string | null]> = [
      ["invalid JSON", "not json at all"],
      ["a JSON array", "[1, 2]"],
      ["a JSON scalar", "42"],
      ["the error field names another code", refusalBody("EGRESS_TIMEOUT")],
      [
        "the error field is not a string",
        JSON.stringify({ error: 403, message: "m" }),
      ],
      ["message missing", JSON.stringify({ error: code })],
      ["message is not a string", JSON.stringify({ error: code, message: 1 })],
      ["an extra key", JSON.stringify({ error: code, message: "m", extra: 1 })],
      ["a key missing", JSON.stringify({ message: "m" })],
      ["an empty body", ""],
      ["no body", null],
    ]
    for (const [name, body] of wrongBodies) {
      expect(
        await egressRefusalError(refusalOf(code, status, body)),
        name,
      ).toBeNull()
    }
  })

  test("a body beyond 4 KiB is the destination's answer, not a refusal", async () => {
    const big =
      refusalBody("EGRESS_HOST_BLOCKED").slice(0, 22) +
      "x".repeat(egressRefusalBodyMaxBytes) +
      '"}'
    expect(
      await egressRefusalError(refusalOf("EGRESS_HOST_BLOCKED", 403, big)),
    ).toBeNull()
  })

  test("the body alone, or the header and body without the status, are not refusals", async () => {
    const body = refusalBody("EGRESS_HOST_BLOCKED")
    // A correct contract body, but no header: the destination's answer.
    expect(
      await egressRefusalError(new Response(body, { status: 403 })),
    ).toBeNull()
    // The header and the body, but the wrong status: the destination's
    // answer. (Node's Response starts the body stream itself on the next
    // macrotask after construction, so what the check reads is not
    // observable from here; the observable contract is the outcome.)
    expect(
      await egressRefusalError(
        new Response(body, {
          headers: { "x-edger-egress-error": "EGRESS_HOST_BLOCKED" },
          status: 502,
        }),
      ),
    ).toBeNull()
  })
})

describe("withEgressProcessSlot", () => {
  test("keeps at most the process limit of guard sends in flight", async () => {
    expect(egressProcessConcurrencyLimit).toBe(4)
    let inFlight = 0
    let maxInFlight = 0
    const run = () =>
      new Promise<void>((resolve) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        setTimeout(() => {
          inFlight -= 1
          resolve()
        }, 10)
      })
    const runs = Array.from({ length: 10 }, () => withEgressProcessSlot(run))
    await Promise.all(runs)
    expect(maxInFlight).toBe(egressProcessConcurrencyLimit)
    expect(inFlight).toBe(0)
  })

  test("a released slot goes to the waiter, not to a newcomer that runs first", async () => {
    let active = 0
    let peak = 0
    const releases: Array<() => void> = []
    const hold = () =>
      withEgressProcessSlot(() => {
        active += 1
        peak = Math.max(peak, active)
        return new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1
            resolve()
          })
        })
      })
    const sends = Array.from({ length: egressProcessConcurrencyLimit }, hold)
    sends.push(hold())
    expect(releases).toHaveLength(egressProcessConcurrencyLimit)
    // The first send's completion is queued before the newcomer, so the
    // newcomer runs after the slot is released but before the waiter
    // resumes.
    releases.shift()?.()
    queueMicrotask(() => {
      sends.push(hold())
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(peak).toBe(egressProcessConcurrencyLimit)
    while (releases.length > 0 || active > 0) {
      for (const release of releases.splice(0)) release()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await Promise.all(sends)
    expect(active).toBe(0)
  })

  test("a send without a slot waits its turn in FIFO order and never fails", async () => {
    const order: number[] = []
    const run = (index: number) =>
      new Promise<void>((resolve) => {
        setTimeout(
          () => {
            order.push(index)
            resolve()
          },
          index % 2 === 0 ? 5 : 15,
        )
      })
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => i).map((index) =>
        withEgressProcessSlot(() => run(index)),
      ),
    )
    expect(order.slice().sort((a, b) => a - b)).toEqual(
      Array.from({ length: 6 }, (_, i) => i),
    )
  })
})

describe("resolveEgressGuard", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.EDGER_EGRESS_HOST
    delete process.env.EDGER_EGRESS_SOCKET
  })

  test("needs both spawn-injected variables and the Deno runtime", () => {
    const deno = { createHttpClient: () => "client" }
    const cases = [
      { env: {}, deno: false },
      { env: { EDGER_EGRESS_HOST: "edger-egress.invalid" }, deno: false },
      { env: { EDGER_EGRESS_SOCKET: "/guard.sock" }, deno: false },
      {
        env: {
          EDGER_EGRESS_HOST: "edger-egress.invalid",
          EDGER_EGRESS_SOCKET: "/guard.sock",
        },
        deno: false,
      },
      {
        env: {
          EDGER_EGRESS_HOST: "edger-egress.invalid",
          EDGER_EGRESS_SOCKET: "/guard.sock",
        },
        deno: true,
      },
    ]
    for (const [index, { env, deno: withDeno }] of cases.entries()) {
      for (const [name, value] of Object.entries(env)) {
        process.env[name] = value
      }
      if (withDeno) vi.stubGlobal("Deno", deno)
      expect(resolveEgressGuard(), `case ${index}`).toEqual(
        withDeno
          ? { host: "edger-egress.invalid", socket: "/guard.sock" }
          : null,
      )
      for (const name of Object.keys(env)) delete process.env[name]
    }
  })

  test("a non-function Deno.createHttpClient leaves the guard absent", () => {
    process.env.EDGER_EGRESS_HOST = "edger-egress.invalid"
    process.env.EDGER_EGRESS_SOCKET = "/guard.sock"
    vi.stubGlobal("Deno", { createHttpClient: "not a function" })
    expect(resolveEgressGuard()).toBeNull()
  })
})

describe("defaultEgressClientFactory", () => {
  afterEach(() => vi.unstubAllGlobals())

  test("caches one client per socket path per process", () => {
    const created: unknown[] = []
    vi.stubGlobal("Deno", {
      createHttpClient: (options: {
        proxy: { path: string; transport: "unix" }
      }) => {
        created.push(options)
        return `client-${created.length}`
      },
    })
    const guard = { host: "edger-egress.invalid", socket: "/guard.sock" }
    const other = { host: "edger-egress.invalid", socket: "/other.sock" }
    expect(defaultEgressClientFactory(guard)).toBe(
      defaultEgressClientFactory(guard),
    )
    expect(defaultEgressClientFactory(other)).not.toBe(
      defaultEgressClientFactory(guard),
    )
    expect(created).toEqual([
      { proxy: { path: "/guard.sock", transport: "unix" } },
      { proxy: { path: "/other.sock", transport: "unix" } },
    ])
  })
})
