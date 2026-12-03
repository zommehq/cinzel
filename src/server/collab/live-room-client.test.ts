import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  createLiveRoomClient,
  isLiveRoomClientConfigRefusal,
  LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS,
  LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES,
  LIVE_ROOM_CLIENT_MAX_TIMEOUT_MS,
  LIVE_ROOM_CLIENT_TIMEOUT_MS,
  LIVE_ROOM_CLIENT_WINDOW_MS,
  LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES,
  type LiveRoomClient,
  type LiveRoomClientConfig,
  type LiveRoomDomainErrorCode,
  type LiveRoomReadInput,
  type LiveRoomReadResult,
  type LiveRoomWriteInput,
  type LiveRoomWriteResult,
} from "./live-room-client"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  isLiveRoomRpcRefusal,
  LIVE_ROOM_RPC_MAC_HEADER,
  LIVE_ROOM_RPC_PATH,
  LIVE_ROOM_RPC_TARGET_KINDS,
  LIVE_ROOM_RPC_VERSION,
  type LiveRoomRpcOutcome,
  type LiveRoomRpcRequest,
  type LiveRoomRpcResult,
  type LiveRoomRpcSecret,
  type LiveRoomRpcSignInput,
  type LiveRoomTargetKind,
} from "./live-room-rpc"

/**
 * Records the exact objects the client hands to the signer. The partial mock
 * keeps every hub-side function real and only wraps `signLiveRoomRpc`, so
 * the spy cannot change what gets signed or verified at the hub.
 */
const signedInputs: LiveRoomRpcSignInput[] = []
vi.mock("./live-room-rpc", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./live-room-rpc")>()
  return {
    ...actual,
    signLiveRoomRpc: async (input: LiveRoomRpcSignInput) => {
      signedInputs.push(input)
      return actual.signLiveRoomRpc(input)
    },
  }
})

const SECRET_TEXT = "live-room-client-test-secret-0123456789abcdef"
const SECRET: LiveRoomRpcSecret = new TextEncoder().encode(SECRET_TEXT)
const T0 = 1_770_000_000_000
const BASE_URL = "http://hub.internal"

/** Content kept byte for byte across the boundary. */
const CONTENT = '# Título da sala\n\nemoji 🚀 acentuação ção — "aspas" \\ barra'
/** A second content, so a mismatched hash is distinguishable. */
const OTHER = "# outra sala"

type ReadOutput = { content: string; contentHash: string }
type Outcome = LiveRoomRpcOutcome<ReadOutput>

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  )
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

async function okOutcome(content: string): Promise<Outcome> {
  return {
    output: { content, contentHash: await sha256Hex(content) },
    status: "ok",
  }
}

let clock = T0
function nowMs(): number {
  return clock
}

function readInput(
  kind: LiveRoomTargetKind = "project",
  overrides: Partial<Omit<LiveRoomReadInput, "target">> = {},
): LiveRoomReadInput {
  return {
    credentialId: "cred-1",
    target: { id: `target-${kind}`, kind },
    userId: "user-1",
    workspaceId: "workspace-1",
    ...overrides,
  }
}

function clientConfig(over: Partial<LiveRoomClientConfig> = {}) {
  return { baseUrl: BASE_URL, secret: SECRET, ...over }
}

interface HubSeen {
  envelopes: string[]
  fetchCalls: number
  requests: LiveRoomRpcRequest[]
}

interface HubOptions {
  outcome?: Outcome
  /** Maps the execute result to the wire answer; defaults to the real pairs. */
  respond?: (result: LiveRoomRpcResult<ReadOutput>) => Response
  secret?: LiveRoomRpcSecret
  seen?: HubSeen
}

/**
 * What the hub writes per the amended contract: the state only travels with
 * its pair — 200/ok, 401/rejected, 401/expired, 404/room-absent — and a
 * transport failure answers 502 with no contract body at all.
 */
function hubRespond(result: LiveRoomRpcResult<ReadOutput>): Response {
  switch (result.status) {
    case "ok":
      return new Response(
        JSON.stringify({
          content: result.output.content,
          contentHash: result.output.contentHash,
          status: "ok",
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      )
    case "rejected":
      return new Response(
        JSON.stringify({ reason: result.reason, status: "rejected" }),
        { headers: { "content-type": "application/json" }, status: 401 },
      )
    case "expired":
      return new Response(JSON.stringify({ status: "expired" }), {
        headers: { "content-type": "application/json" },
        status: 401,
      })
    case "room-absent":
      return new Response(JSON.stringify({ status: "room-absent" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      })
    default:
      return new Response("bad gateway", { status: 502 })
  }
}

/**
 * The hub side of the fixture: a fetch that hands the client's real Request
 * to `executeLiveRoomRpc` and answers with the hub's paired status JSON. A
 * broken signature or body is caught here, not mocked away.
 */
function hubFetch(over: HubOptions = {}): typeof fetch {
  const replay = createLiveRoomReplayGuard()
  const handler = async (request: LiveRoomRpcRequest): Promise<Outcome> => {
    over.seen?.requests.push(request)
    return over.outcome ?? (await okOutcome(CONTENT))
  }
  return (async (input: RequestInfo | URL) => {
    if (over.seen) over.seen.fetchCalls += 1
    const request = input instanceof Request ? input : new Request(input)
    if (over.seen) over.seen.envelopes.push(await request.clone().text())
    const result = await executeLiveRoomRpc(request, {
      handler,
      nowMs,
      replay,
      secret: over.secret ?? SECRET,
    })
    return (over.respond ?? hubRespond)(result)
  }) as typeof fetch
}

function makeClient(over: HubOptions & { timeoutMs?: number } = {}): {
  client: LiveRoomClient
  seen: HubSeen
} {
  const seen: HubSeen = { envelopes: [], fetchCalls: 0, requests: [] }
  const client = createLiveRoomClient(clientConfig(), {
    fetch: hubFetch({ ...over, seen }),
    nowMs,
    timeoutMs: over.timeoutMs,
  })
  return { client, seen }
}

/** A client whose fetch hangs until the signal aborts. */
function hangingClient(timeoutMs?: number) {
  return createLiveRoomClient(clientConfig(), {
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        )
      })) as typeof fetch,
    nowMs,
    timeoutMs,
  })
}

/**
 * A transport-level stub Response: the client reads only `status`, `headers`
 * and `body`, and the stream stays live until the client touches it, which
 * is what the budget tests observe.
 */
function stubResponse(
  body: ReadableStream<Uint8Array>,
  status: number,
  headers: Record<string, string>,
): Response {
  return { body, headers: new Headers(headers), status } as unknown as Response
}

let logSpy: ReturnType<typeof vi.spyOn>
let errorSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  clock = T0
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => {
  expect(logSpy).toHaveBeenCalledTimes(0)
  expect(errorSpy).toHaveBeenCalledTimes(0)
  vi.restoreAllMocks()
})

describe("the valid path, verified by the hub", () => {
  test("a signed read reaches the handler and returns content byte for byte", async () => {
    const ok = await okOutcome(CONTENT)
    const { client, seen } = makeClient({ outcome: ok })

    const result = await client.read(readInput("initiative"))

    expect(result).toEqual({
      content: CONTENT,
      contentHash: await sha256Hex(CONTENT),
      status: "ok",
    })
    // The hub verified the MAC over the exact bytes and handed over the
    // signed identity: a package that lost its bytes would not arrive here.
    expect(seen.requests).toHaveLength(1)
    expect(seen.requests[0]).toMatchObject({
      action: "read",
      credentialId: "cred-1",
      target: { id: "target-initiative", kind: "initiative" },
      userId: "user-1",
      workspaceId: "workspace-1",
    })
  })

  test("every target kind reads through the same fixed path", async () => {
    const ok = await okOutcome(CONTENT)
    for (const kind of LIVE_ROOM_RPC_TARGET_KINDS) {
      const { client, seen } = makeClient({ outcome: ok })
      expect((await client.read(readInput(kind))).status).toBe("ok")
      expect(seen.requests[0]?.target).toEqual({
        id: `target-${kind}`,
        kind,
      })
    }
  })

  test("the sent package is the signed canonical envelope", async () => {
    const ok = await okOutcome(CONTENT)
    const { client, seen } = makeClient({ outcome: ok })
    await client.read(readInput("artifact"))

    const wire = JSON.parse(seen.envelopes[0] ?? "junk") as Record<
      string,
      unknown
    >
    expect(wire).toEqual({
      action: "read",
      body: {},
      cred: "cred-1",
      exp: T0 + LIVE_ROOM_CLIENT_WINDOW_MS,
      iat: T0,
      id: "target-artifact",
      kind: "artifact",
      nonce: wire.nonce,
      usr: "user-1",
      v: LIVE_ROOM_RPC_VERSION,
      ws: "workspace-1",
    })
  })

  test("the client sends a fresh crypto nonce and a short window per read", async () => {
    const ok = await okOutcome(CONTENT)
    const { client, seen } = makeClient({ outcome: ok })
    await client.read(readInput())
    clock = T0 + 1_000
    await client.read(readInput())

    const nonces = seen.envelopes.map(
      (text) => (JSON.parse(text) as { nonce: string }).nonce,
    )
    expect(nonces[0]).toMatch(/^[a-f0-9-]{36}$/)
    expect(nonces[0]).not.toBe(nonces[1])
    const second = JSON.parse(seen.envelopes[1] ?? "junk") as {
      exp: number
      iat: number
    }
    expect(second.iat).toBe(T0 + 1_000)
    expect(second.exp - second.iat).toBe(LIVE_ROOM_CLIENT_WINDOW_MS)
    expect(second.exp - second.iat).toBeLessThanOrEqual(30_000)
  })

  test("only the MAC and content-type headers travel, with no credentials", async () => {
    const ok = await okOutcome(CONTENT)
    const seen: { request?: Request } = {}
    const inner = hubFetch({ outcome: ok })
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.request = input instanceof Request ? input : new Request(input)
        return inner(input, init)
      }) as typeof fetch,
      nowMs,
    })

    await client.read(readInput())

    const request = seen.request as Request
    expect(request.method).toBe("POST")
    expect(new URL(request.url).pathname).toBe(LIVE_ROOM_RPC_PATH)
    expect(request.headers.get("content-type")).toBe("application/json")
    expect(request.headers.get(LIVE_ROOM_RPC_MAC_HEADER)).toMatch(
      /^[a-f0-9]{64}$/,
    )
    expect(request.headers.get("authorization")).toBeNull()
    expect(request.headers.get("cookie")).toBeNull()
    expect(request.headers.get("x-cinzel-actor")).toBeNull()
  })

  test("the fetch runs once with redirects refused", async () => {
    const ok = await okOutcome(CONTENT)
    const calls: RequestInit[] = []
    const inner = hubFetch({ outcome: ok })
    const client = createLiveRoomClient(clientConfig(), {
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (init) calls.push(init)
        return inner(input, init)
      }) as typeof fetch,
      nowMs,
    })

    const result = await client.read(readInput())

    expect(result.status).toBe("ok")
    expect(calls).toHaveLength(1)
    expect(calls[0]?.redirect).toBe("error")
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe("a room state only travels on its real pair", () => {
  async function answers(
    body: BodyInit | null,
    status: number,
    headers: Record<string, string> = { "content-type": "application/json" },
  ): Promise<LiveRoomReadResult> {
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () =>
        new Response(body, { headers, status })) as typeof fetch,
      nowMs,
    })
    return await client.read(readInput())
  }

  test("404 with the room-absent body is the only absence", async () => {
    expect(
      await answers(JSON.stringify({ status: "room-absent" }), 404),
    ).toEqual({ status: "room-absent" })
  })

  test("the same room-absent JSON on 200 does not degrade to a read", async () => {
    // Absence lets the caller fall back to the canonical text: only a real
    // 404 may claim it.
    expect(
      await answers(JSON.stringify({ status: "room-absent" }), 200),
    ).toEqual({ status: "transport-error" })
  })

  test("the same room-absent JSON on 502 stays a transport failure", async () => {
    expect(
      await answers(JSON.stringify({ status: "room-absent" }), 502),
    ).toEqual({ status: "transport-error" })
  })

  test("an ok body answered on 404 or 502 is transport-error", async () => {
    const body = JSON.stringify({
      content: CONTENT,
      contentHash: await sha256Hex(CONTENT),
      status: "ok",
    })
    expect(await answers(body, 404)).toEqual({ status: "transport-error" })
    expect(await answers(body, 502)).toEqual({ status: "transport-error" })
  })

  test("403 with the forbidden body is its own state", async () => {
    expect(await answers(JSON.stringify({ status: "forbidden" }), 403)).toEqual(
      { status: "forbidden" },
    )
  })

  test("authorization detail on the 403 body is transport-error", async () => {
    const result = await answers(
      JSON.stringify({ reason: "not a member", status: "forbidden" }),
      403,
    )
    expect(result).toEqual({ status: "transport-error" })
    expect(JSON.stringify(result)).not.toContain("not a member")
  })

  test("401 with a rejected body reports the reason", async () => {
    expect(
      await answers(JSON.stringify({ reason: "mac", status: "rejected" }), 401),
    ).toEqual({ reason: "mac", status: "rejected" })
  })

  test("401 with the expired body reports expired", async () => {
    expect(await answers(JSON.stringify({ status: "expired" }), 401)).toEqual({
      status: "expired",
    })
  })

  test("401 with an unknown body is transport-error", async () => {
    expect(await answers(JSON.stringify({ status: "pending" }), 401)).toEqual({
      status: "transport-error",
    })
  })

  test("a rejected body on 200 is transport-error", async () => {
    expect(
      await answers(JSON.stringify({ reason: "mac", status: "rejected" }), 200),
    ).toEqual({ status: "transport-error" })
  })

  test("the forbidden pair on 404 is transport-error", async () => {
    expect(await answers(JSON.stringify({ status: "forbidden" }), 404)).toEqual(
      { status: "transport-error" },
    )
  })

  test("a hub that answers transport-error back is transport-error here", async () => {
    const { client } = makeClient({ outcome: { status: "transport-error" } })
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
  })
})

describe("a refusal is never a miss", () => {
  test("a hub MAC refusal arrives as 401/rejected", async () => {
    // The hub shares a different secret: the MAC check refuses there.
    const { client, seen } = makeClient({
      secret: new TextEncoder().encode("another-hub-secret-0123456789abcdef"),
    })
    expect(await client.read(readInput())).toEqual({
      reason: "mac",
      status: "rejected",
    })
    expect(seen.requests).toHaveLength(0)
  })

  test("a missing room is its own state and never a transport state", async () => {
    const { client, seen } = makeClient({ outcome: { status: "room-absent" } })
    const result = await client.read(readInput())
    expect(result).toEqual({ status: "room-absent" })
    expect(seen.requests).toHaveLength(1)
  })
})

describe("a transport failure, a cancel and a deadline stay themselves", () => {
  test("a fetch that throws is transport-error, never room-absent", async () => {
    let calls = 0
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () => {
        calls += 1
        throw new TypeError("connection refused")
      }) as typeof fetch,
      nowMs,
    })
    const result = await client.read(readInput())
    expect(result).toEqual({ status: "transport-error" })
    expect(result).not.toEqual({ status: "room-absent" })
    // No automatic retry: exactly one attempt.
    expect(calls).toBe(1)
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT)
  })

  test("a refused redirect is transport-error and is not followed", async () => {
    let calls = 0
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1
        // What fetch does with redirect:"error" on a 3xx.
        if (init?.redirect === "error")
          throw new TypeError("unexpected redirect")
        return new Response(null, { status: 200 })
      }) as typeof fetch,
      nowMs,
    })
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
    expect(calls).toBe(1)
  })

  test("a caller signal already aborted cancels without a fetch", async () => {
    let calls = 0
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () => {
        calls += 1
        return new Response("{}")
      }) as typeof fetch,
      nowMs,
    })
    const controller = new AbortController()
    controller.abort()
    expect(
      await client.read(readInput("project", { signal: controller.signal })),
    ).toEqual({ status: "cancelled" })
    expect(calls).toBe(0)
  })

  test("aborting mid-flight is cancelled, not timeout nor transport-error", async () => {
    const client = hangingClient()
    const controller = new AbortController()
    const pending = client.read(
      readInput("project", { signal: controller.signal }),
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    expect(await pending).toEqual({ status: "cancelled" })
  })

  test("the local deadline fires as timeout with no caller signal", async () => {
    const client = hangingClient(10)
    expect(await client.read(readInput())).toEqual({ status: "timeout" })
  })

  test("the deadline default is short and inside the signed window", () => {
    expect(LIVE_ROOM_CLIENT_TIMEOUT_MS).toBeLessThan(LIVE_ROOM_CLIENT_WINDOW_MS)
    expect(LIVE_ROOM_CLIENT_MAX_TIMEOUT_MS).toBe(LIVE_ROOM_CLIENT_WINDOW_MS)
  })
})

describe("a malformed or lying response is not a read", () => {
  async function answers(
    body: BodyInit,
    status = 200,
    headers: Record<string, string> = { "content-type": "application/json" },
  ): Promise<LiveRoomReadResult> {
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () =>
        new Response(body, { headers, status })) as typeof fetch,
      nowMs,
    })
    return await client.read(readInput())
  }

  test("a non-JSON body is transport-error", async () => {
    const result = await answers("<html>gateway</html>", 502)
    expect(result).toEqual({ status: "transport-error" })
    expect(result).not.toEqual({ status: "room-absent" })
  })

  test("an unknown status field is transport-error", async () => {
    expect(await answers(JSON.stringify({ status: "loading" }))).toEqual({
      status: "transport-error",
    })
  })

  test("an extra field on an ok body is transport-error", async () => {
    const hash = await sha256Hex(CONTENT)
    const result = await answers(
      JSON.stringify({
        content: CONTENT,
        contentHash: hash,
        extra: true,
        status: "ok",
      }),
    )
    expect(result).toEqual({ status: "transport-error" })
  })

  test("a hash that is not lowercase hex is transport-error", async () => {
    const hash = (await sha256Hex(CONTENT)).toUpperCase()
    expect(
      await answers(
        JSON.stringify({ content: CONTENT, contentHash: hash, status: "ok" }),
      ),
    ).toEqual({ status: "transport-error" })
  })

  test("an ok body whose hash is not the content is transport-error", async () => {
    // A tampered answer: right shape, hash of another content.
    const result = await answers(
      JSON.stringify({
        content: CONTENT,
        contentHash: await sha256Hex(OTHER),
        status: "ok",
      }),
    )
    expect(result).toEqual({ status: "transport-error" })
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT)
  })

  test("a malformed declared length is transport-error", async () => {
    const result = await answers("{}", 200, {
      "content-length": "NaN",
      "content-type": "application/json",
    })
    expect(result).toEqual({ status: "transport-error" })
  })

  test("a non-UTF-8 body is transport-error", async () => {
    const result = await answers(new Uint8Array([0xff, 0xfe]))
    expect(result).toEqual({ status: "transport-error" })
  })
})

describe("the response budgets", () => {
  test("content at the 200.000-unit text limit reads, inside the byte budget", async () => {
    // Every NUL escapes to six UTF-8 bytes, the budget's worst case.
    const content = "\u0000".repeat(LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS)
    const body = JSON.stringify({
      content,
      contentHash: await sha256Hex(content),
      status: "ok",
    })
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES,
    )
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
          status: 200,
        })) as typeof fetch,
      nowMs,
    })
    const result = await client.read(readInput())
    expect(result.status).toBe("ok")
    if (result.status === "ok") expect(result.content).toHaveLength(200_000)
  })

  test("one unit past the text limit is transport-error inside the byte budget", async () => {
    const content = "\u0000".repeat(LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS + 1)
    const body = JSON.stringify({
      content,
      contentHash: await sha256Hex(content),
      status: "ok",
    })
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES,
    )
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
          status: 200,
        })) as typeof fetch,
      nowMs,
    })
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
  })

  test("a declared length over budget refuses without opening the body", async () => {
    // The refusal is on the declared length, so the client must not open a
    // reader on the body at all: `getReader` calls are counted through a
    // proxy that keeps every other behavior of the real stream.
    let readersOpened = 0
    const inner = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ status: "room-absent" })),
        )
        controller.close()
      },
    })
    const stream = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "getReader") readersOpened += 1
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as unknown as ReadableStream<Uint8Array>
    const response = stubResponse(stream, 404, {
      "content-length": String(LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES + 1),
      "content-type": "application/json",
    })
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () => response) as typeof fetch,
      nowMs,
    })
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
    expect(readersOpened).toBe(0)
  })

  test("a stream over budget stops before its end, without a declared length", async () => {
    const totalChunks = 20 // 4 MB, over three times the 1.250.000 budget.
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(200_000))
        if (pulls === totalChunks) controller.close()
      },
    })
    const response = stubResponse(stream, 404, {
      "content-type": "application/json",
    })
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () => response) as typeof fetch,
      nowMs,
    })
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
    // The budget passes at the seventh chunk: the rest of the body is never
    // produced — the client failed before consuming it.
    expect(pulls).toBeLessThan(totalChunks)
  })

  test("the byte budget covers the text limit at the JSON escape worst case", () => {
    // 200.000 units at six bytes each, plus the fixed JSON framing.
    expect(LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES).toBeGreaterThanOrEqual(
      LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS * 6 + 64,
    )
  })
})

describe("configuration is build-time and absolute", () => {
  const badUrls: Array<[string, string]> = [
    ["relative path", "/live-room"],
    ["no scheme", "hub.internal"],
    ["non-http scheme", "ws://hub.internal"],
    ["credentials in the URL", "http://user:pass@hub.internal"],
    ["query on the base", "http://hub.internal/?token=abc"],
    ["fragment on the base", "http://hub.internal/#desk"],
    ["path prefix on the base", "http://hub.internal/inner/"],
  ]
  test.each(badUrls)("refuses %s", async (_label, baseUrl) => {
    const thrown = refusedByConfig(clientConfig({ baseUrl }))
    expect(thrown).toEqual({ reason: "url" })
    expect(isLiveRoomClientConfigRefusal(thrown)).toBe(true)
    expect(JSON.stringify(thrown)).not.toContain("token=abc")
    expect(JSON.stringify(thrown)).not.toContain("user:pass")
  })

  const badSecrets: Array<[string, LiveRoomRpcSecret | null | undefined]> = [
    ["absent", undefined],
    ["null", null],
    ["empty", ""],
    ["short", new TextEncoder().encode("x".repeat(16))],
    ["short text", "too-short-secret"],
  ]
  test.each(badSecrets)("refuses a %s secret", async (_label, secret) => {
    expect(
      isLiveRoomClientConfigRefusal(refusedByConfig(clientConfig({ secret }))),
    ).toBe(true)
  })

  test("the endpoint is the configured origin plus the one fixed path", async () => {
    const ok = await okOutcome(CONTENT)
    const seen: { url?: string } = {}
    const inner = hubFetch({ outcome: ok })
    const client = createLiveRoomClient(
      { baseUrl: "https://hub.internal", secret: SECRET },
      {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          seen.url = input instanceof Request ? input.url : String(input)
          return inner(input, init)
        }) as typeof fetch,
        nowMs,
      },
    )
    expect((await client.read(readInput())).status).toBe("ok")
    expect(seen.url).toBe("https://hub.internal/live-room")
  })

  test("a malformed identity refuses at signing, not on the wire", async () => {
    const { client, seen } = makeClient()
    await expect(
      client.read({
        ...readInput(),
        target: { id: "id with spaces", kind: "project" },
      }),
    ).rejects.toEqual({ reason: "shape" })
    expect(isLiveRoomRpcRefusal({ reason: "shape" })).toBe(true)
    expect(seen.fetchCalls).toBe(0)
  })

  test("config errors carry a slug, never a value", () => {
    expect(
      refusedByConfig({ baseUrl: "http://x", secret: "too-short-secret" }),
    ).toEqual({ reason: "secret" })
    expect(isLiveRoomClientConfigRefusal(new Error("x"))).toBe(false)
    expect(isLiveRoomClientConfigRefusal({ reason: "bogus" })).toBe(false)
  })
})

function refusedByConfig(config: LiveRoomClientConfig): unknown {
  try {
    createLiveRoomClient(config, { fetch: hubFetch(), nowMs })
    return { reason: "built" }
  } catch (thrown) {
    return thrown
  }
}

// ---------------------------------------------------------------------------
// The write operation. Same boundary, same fixture discipline: the hub side
// runs the real `executeLiveRoomRpc` over the client's real Request with the
// write envelope, and every room or domain state is answered on its pair.

/** A valid base hash (sha256 of the empty input), for a valid write base. */
const BASE_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

type WriteOutput = Record<string, unknown>
type WriteOutcome = LiveRoomRpcOutcome<WriteOutput>

interface WriteHubOptions {
  outcome?: WriteOutcome
  respond?: (result: LiveRoomRpcResult<WriteOutput>) => Response
  secret?: LiveRoomRpcSecret
  seen?: HubSeen
}

/** The hub's write answers: the command result only on 200, the protocol
 * states on their read pairs, and 502 with no contract body on transport. */
function hubRespondWrite(result: LiveRoomRpcResult<WriteOutput>): Response {
  switch (result.status) {
    case "ok":
      return new Response(
        JSON.stringify({ result: result.output, status: "ok" }),
        {
          headers: { "content-type": "application/json" },
          status: 200,
        },
      )
    case "rejected":
      return new Response(
        JSON.stringify({ reason: result.reason, status: "rejected" }),
        { headers: { "content-type": "application/json" }, status: 401 },
      )
    case "expired":
      return new Response(JSON.stringify({ status: "expired" }), {
        headers: { "content-type": "application/json" },
        status: 401,
      })
    case "room-absent":
      return new Response(JSON.stringify({ status: "room-absent" }), {
        headers: { "content-type": "application/json" },
        status: 404,
      })
    default:
      return new Response("bad gateway", { status: 502 })
  }
}

function hubWriteFetch(over: WriteHubOptions = {}): typeof fetch {
  const replay = createLiveRoomReplayGuard()
  const handler = async (
    request: LiveRoomRpcRequest,
  ): Promise<WriteOutcome> => {
    over.seen?.requests.push(request)
    return (
      over.outcome ?? {
        output: {
          applied: true,
          baseHash: request.action === "write" ? request.baseHash : null,
          echoed: request.action === "write" ? request.content : null,
        },
        status: "ok",
      }
    )
  }
  return (async (input: RequestInfo | URL) => {
    if (over.seen) over.seen.fetchCalls += 1
    const request = input instanceof Request ? input : new Request(input)
    if (over.seen) over.seen.envelopes.push(await request.clone().text())
    const result = await executeLiveRoomRpc<WriteOutput>(request, {
      handler,
      nowMs,
      replay,
      secret: over.secret ?? SECRET,
    })
    return (over.respond ?? hubRespondWrite)(result)
  }) as typeof fetch
}

function makeWriteClient(over: WriteHubOptions & { timeoutMs?: number } = {}): {
  client: LiveRoomClient
  seen: HubSeen
} {
  const seen: HubSeen = { envelopes: [], fetchCalls: 0, requests: [] }
  const client = createLiveRoomClient(clientConfig(), {
    fetch: hubWriteFetch({ ...over, seen }),
    nowMs,
    timeoutMs: over.timeoutMs,
  })
  return { client, seen }
}

function writeInput(
  over: Partial<LiveRoomWriteInput> = {},
): LiveRoomWriteInput {
  return {
    baseHash: BASE_HASH,
    content: CONTENT,
    credentialId: "cred-1",
    target: { id: "target-project", kind: "project" },
    userId: "user-1",
    workspaceId: "workspace-1",
    ...over,
  }
}

interface StubSeen {
  fetchCalls: number
  requests: Request[]
}

/** A write client whose transport answers a fixed Response per call. */
function writeStubbed(
  responseFor: (request: Request) => Response,
  over: { timeoutMs?: number } = {},
): { client: LiveRoomClient; seen: StubSeen } {
  const seen: StubSeen = { fetchCalls: 0, requests: [] }
  const client = createLiveRoomClient(clientConfig(), {
    fetch: (async (input: RequestInfo | URL) => {
      seen.fetchCalls += 1
      const request = input instanceof Request ? input : new Request(input)
      seen.requests.push(request)
      return responseFor(request)
    }) as typeof fetch,
    nowMs,
    timeoutMs: over.timeoutMs,
  })
  return { client, seen }
}

/**
 * Distribution guard: `Omit` over the raw sign union would drop the
 * write-branch fields, while `Omit` after `Extract` keeps them. If the
 * derived input ever loses `baseHash` or `content`, this line stops
 * compiling — the peer warning of 2026-12-01, made executable.
 */
type WriteFieldsKept = LiveRoomWriteInput extends {
  baseHash: string | null
  content: string
}
  ? true
  : false
const writeFieldsKept: WriteFieldsKept = true

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  })
}

function domainErrorAnswer(
  status: number,
  code: LiveRoomDomainErrorCode,
  key = "errors.issue.stale_base",
): Response {
  return jsonResponse({ code, key, status: "error" }, status)
}

describe("a write reaches the hub and answers with the command result", () => {
  test("a signed write verifies at the hub and carries the result through", async () => {
    const { client, seen } = makeWriteClient()
    const result = await client.write(writeInput())
    expect(result).toEqual({
      result: { applied: true, baseHash: BASE_HASH, echoed: CONTENT },
      status: "ok",
    })
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT)
    const request = seen.requests[0]
    expect(request?.action).toBe("write")
    if (request?.action === "write") {
      expect(request.baseHash).toBe(BASE_HASH)
      expect(request.content).toBe(CONTENT)
    }
    expect(request).toMatchObject({
      credentialId: "cred-1",
      target: { id: "target-project", kind: "project" },
      userId: "user-1",
      workspaceId: "workspace-1",
    })
    const envelope = JSON.parse(seen.envelopes[0])
    expect(Object.keys(envelope)).toEqual([
      "action",
      "body",
      "cred",
      "exp",
      "iat",
      "id",
      "kind",
      "nonce",
      "usr",
      "v",
      "ws",
    ])
    expect(envelope.action).toBe("write")
    expect(envelope.body).toEqual({ baseHash: BASE_HASH, content: CONTENT })
    expect(envelope.v).toBe(LIVE_ROOM_RPC_VERSION)
    expect(envelope.iat).toBe(T0)
    expect(envelope.exp - envelope.iat).toBe(LIVE_ROOM_CLIENT_WINDOW_MS)
    expect(seen.fetchCalls).toBe(1)
  })

  test("a write sends only the MAC and content-type headers", async () => {
    let captured: Request | null = null
    let capturedInit: RequestInit | undefined
    let calls = 0
    const inner = hubWriteFetch()
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1
        captured = input instanceof Request ? input : new Request(input)
        capturedInit = init
        return inner(input, init)
      }) as typeof fetch,
      nowMs,
    })
    expect((await client.write(writeInput())).status).toBe("ok")
    const headers = captured as unknown as Request
    expect(headers.method).toBe("POST")
    expect(headers.url).toBe(`http://hub.internal${LIVE_ROOM_RPC_PATH}`)
    expect([...headers.headers.keys()].sort()).toEqual([
      "content-type",
      LIVE_ROOM_RPC_MAC_HEADER,
    ])
    expect(headers.headers.get(LIVE_ROOM_RPC_MAC_HEADER)).toMatch(
      /^[a-f0-9]{64}$/,
    )
    expect(headers.headers.get("authorization")).toBeNull()
    expect(headers.headers.get("cookie")).toBeNull()
    expect(capturedInit?.redirect).toBe("error")
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal)
    expect(calls).toBe(1)
  })

  test("each write signs a fresh nonce and the short window", async () => {
    const { client, seen } = makeWriteClient()
    await client.write(writeInput())
    clock = T0 + 1_000
    await client.write(writeInput())
    const first = JSON.parse(seen.envelopes[0])
    const second = JSON.parse(seen.envelopes[1])
    expect(first.nonce).toMatch(/^[a-f0-9-]{36}$/)
    expect(second.nonce).toMatch(/^[a-f0-9-]{36}$/)
    expect(second.nonce).not.toBe(first.nonce)
    expect(first.iat).toBe(T0)
    expect(second.iat).toBe(T0 + 1_000)
    expect(first.exp - first.iat).toBe(LIVE_ROOM_CLIENT_WINDOW_MS)
    expect(second.exp - second.iat).toBe(LIVE_ROOM_CLIENT_WINDOW_MS)
  })

  test("a hub refusal of a write is a rejection slug, never a miss", async () => {
    const otherSecret = new TextEncoder().encode(
      "another-hub-secret-0123456789abcdef-x",
    )
    const { client } = makeWriteClient({ secret: otherSecret })
    const result = await client.write(writeInput())
    expect(result).toEqual({ reason: "mac", status: "rejected" })
    expect(result).not.toEqual({ status: "room-absent" })
  })

  test("an expired write envelope stays expired", async () => {
    // The signer's clock is frozen at T0 while the hub's shared clock has
    // already passed the envelope window: the hub answers expired, and the
    // client passes that state through without touching its absence path.
    const client = createLiveRoomClient(clientConfig(), {
      fetch: hubWriteFetch(),
      nowMs: () => T0,
    })
    clock = T0 + LIVE_ROOM_CLIENT_WINDOW_MS
    const result = await client.write(writeInput())
    expect(result).toEqual({ status: "expired" })
    expect(result).not.toEqual({ status: "room-absent" })
  })

  test("the handler's room-absent is the 404 that confirms a miss", async () => {
    const { client, seen } = makeWriteClient({
      outcome: { status: "room-absent" },
    })
    expect(await client.write(writeInput())).toEqual({ status: "room-absent" })
    // The write really was signed and delivered once before the hub missed.
    expect(seen.requests).toHaveLength(1)
  })

  test("a body above the target limit never goes on the wire", async () => {
    const { client, seen } = makeWriteClient()
    await expect(
      client.write(
        writeInput({
          content: "x".repeat(LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS + 1),
          target: { id: "target-artifact", kind: "artifact" },
        }),
      ),
    ).rejects.toEqual({ reason: "shape" })
    expect(seen.fetchCalls).toBe(0)
  })

  test("the signer and hub both receive the proposed metadata", async () => {
    const { client, seen } = makeWriteClient()
    const metadata = { name: "New project name" }
    const input = writeInput({ metadata })
    const before = signedInputs.length
    expect((await client.write(input)).status).toBe("ok")
    // The derived input kept the write branch (compile-time guard, run here).
    expect(writeFieldsKept).toBe(true)
    expect(signedInputs).toHaveLength(before + 1)
    const passed = signedInputs[before]
    // The object is the caller's fields plus exactly the client-managed
    // clock, nonce and secret: nothing rebuilt, dropped or added on the way.
    expect(Object.keys(passed).sort()).toEqual(
      [
        "action",
        "baseHash",
        "content",
        "credentialId",
        "expiresAtMs",
        "issuedAtMs",
        "metadata",
        "nonce",
        "secret",
        "target",
        "userId",
        "workspaceId",
      ].sort(),
    )
    expect(passed).toMatchObject({
      action: "write",
      baseHash: BASE_HASH,
      content: CONTENT,
      metadata,
    })
    expect(seen.requests).toEqual([
      expect.objectContaining({ action: "write", metadata }),
    ])
  })

  test("a malformed base hash refuses at signing, not on the wire", async () => {
    const { client, seen } = makeWriteClient()
    await expect(
      client.write(writeInput({ baseHash: "not-hex" })),
    ).rejects.toEqual({ reason: "shape" })
    expect(seen.fetchCalls).toBe(0)
  })
})

describe("a write refusal keeps the command's code, status and key", () => {
  const pairs: Array<[number, LiveRoomDomainErrorCode]> = [
    [400, "VALIDATION"],
    [401, "UNAUTHORIZED"],
    [403, "FORBIDDEN"],
    [404, "NOT_FOUND"],
    [409, "CONFLICT"],
    [429, "RATE_LIMITED"],
    [504, "TIMEOUT"],
  ]
  test.each(pairs)(
    "answers %i as the %s domain error",
    async (status, code) => {
      const { client } = writeStubbed(() => domainErrorAnswer(status, code))
      expect(await client.write(writeInput())).toEqual({
        code,
        httpStatus: status,
        key: "errors.issue.stale_base",
        status: "domain-error",
      })
    },
  )

  test("a conflict is a business error, never an absence", async () => {
    const { client } = writeStubbed(() =>
      domainErrorAnswer(409, "CONFLICT", "errors.collab.stale_base"),
    )
    const result: LiveRoomWriteResult = await client.write(writeInput())
    expect(result).toEqual({
      code: "CONFLICT",
      httpStatus: 409,
      key: "errors.collab.stale_base",
      status: "domain-error",
    })
    expect(result).not.toEqual({ status: "room-absent" })
  })

  test("a code on another status is an inconsistent answer", async () => {
    const { client } = writeStubbed(() => domainErrorAnswer(400, "CONFLICT"))
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })

  test("a prose key is not an i18n key", async () => {
    const { client } = writeStubbed(() =>
      domainErrorAnswer(404, "NOT_FOUND", "Sala não encontrada"),
    )
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })

  test("an error body with an extra field is malformed", async () => {
    const { client } = writeStubbed(() =>
      jsonResponse(
        {
          code: "FORBIDDEN",
          detail: "team:auditors",
          key: "errors.issue.forbidden",
          status: "error",
        },
        403,
      ),
    )
    const result = await client.write(writeInput())
    expect(result).toEqual({ status: "transport-error" })
    expect(JSON.stringify(result)).not.toContain("team:auditors")
  })

  test("the hub's TIMEOUT is not the client's own timeout", async () => {
    const stubbed = writeStubbed(() => domainErrorAnswer(504, "TIMEOUT"))
    expect(await stubbed.client.write(writeInput())).toEqual({
      code: "TIMEOUT",
      httpStatus: 504,
      key: "errors.issue.stale_base",
      status: "domain-error",
    })
    const hanging = hangingClient(10)
    expect(await hanging.write(writeInput())).toEqual({ status: "timeout" })
  })

  test("a domain error body on 200 is not a command result", async () => {
    const { client } = writeStubbed(() => domainErrorAnswer(200, "VALIDATION"))
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })
})

describe("a 404 is absent only when the hub confirmed it", () => {
  test("a NOT_FOUND on 404 is a business error, not a miss", async () => {
    const { client } = writeStubbed(() => domainErrorAnswer(404, "NOT_FOUND"))
    const result = await client.write(writeInput())
    expect(result).toEqual({
      code: "NOT_FOUND",
      httpStatus: 404,
      key: "errors.issue.stale_base",
      status: "domain-error",
    })
    expect(result).not.toEqual({ status: "room-absent" })
  })

  test("an unqualified 404 is transport, never the legacy fallback", async () => {
    const withDetail = writeStubbed(() =>
      jsonResponse({ detail: "x", status: "room-absent" }, 404),
    )
    expect(await withDetail.client.write(writeInput())).toEqual({
      status: "transport-error",
    })
    const plainText = writeStubbed(
      () => new Response("gone", { headers: {}, status: 404 }),
    )
    expect(await plainText.client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })

  test("absence JSON on another status never claims a miss", async () => {
    const on200 = writeStubbed(() =>
      jsonResponse({ status: "room-absent" }, 200),
    )
    expect(await on200.client.write(writeInput())).toEqual({
      status: "transport-error",
    })
    const on502 = writeStubbed(() =>
      jsonResponse({ status: "room-absent" }, 502),
    )
    expect(await on502.client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })

  test("the forbidden and rejected pairs keep their read semantics", async () => {
    const forbidden = writeStubbed(() =>
      jsonResponse({ status: "forbidden" }, 403),
    )
    expect(await forbidden.client.write(writeInput())).toEqual({
      status: "forbidden",
    })
    const rejected = writeStubbed(() =>
      jsonResponse({ reason: "replayed", status: "rejected" }, 401),
    )
    expect(await rejected.client.write(writeInput())).toEqual({
      reason: "replayed",
      status: "rejected",
    })
    const expired = writeStubbed(() => jsonResponse({ status: "expired" }, 401))
    expect(await expired.client.write(writeInput())).toEqual({
      status: "expired",
    })
  })
})

describe("write and read do not confuse each other's success", () => {
  test("a read ok body is not a write answer", async () => {
    const { client } = writeStubbed(() =>
      jsonResponse(
        { content: CONTENT, contentHash: BASE_HASH, status: "ok" },
        200,
      ),
    )
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
  })

  test("a write ok body is not a read answer", async () => {
    const { client } = writeStubbed(() =>
      jsonResponse({ result: { applied: true }, status: "ok" }, 200),
    )
    expect(await client.read(readInput())).toEqual({
      status: "transport-error",
    })
  })
})

describe("a write is sent once and is never rewritten", () => {
  test("a write whose transport breaks is transport-error and never re-sent", async () => {
    let calls = 0
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async () => {
        calls += 1
        throw new TypeError("connection dropped")
      }) as typeof fetch,
      nowMs,
    })
    const result = await client.write(writeInput())
    expect(result).toEqual({ status: "transport-error" })
    expect(result).not.toEqual({ status: "room-absent" })
    expect(calls).toBe(1)
  })

  test("a refused redirect is transport-error for a write too", async () => {
    let calls = 0
    const client = createLiveRoomClient(clientConfig(), {
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1
        if (init?.redirect === "error")
          throw new TypeError("unexpected redirect")
        return new Response(null, { status: 200 })
      }) as typeof fetch,
      nowMs,
    })
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
    expect(calls).toBe(1)
  })

  test("a caller signal already aborted cancels a write without a fetch", async () => {
    const { client, seen } = writeStubbed(() => new Response("{}"))
    const controller = new AbortController()
    controller.abort()
    expect(
      await client.write(writeInput({ signal: controller.signal })),
    ).toEqual({ status: "cancelled" })
    expect(seen.fetchCalls).toBe(0)
  })

  test("aborting a write mid-flight is cancelled, not absent", async () => {
    const client = hangingClient(5_000)
    const controller = new AbortController()
    const pending = client.write(writeInput({ signal: controller.signal }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    expect(await pending).toEqual({ status: "cancelled" })
  })

  test("the local deadline answers a write as timeout", async () => {
    const client = hangingClient(10)
    expect(await client.write(writeInput())).toEqual({ status: "timeout" })
  })
})

describe("the write budgets", () => {
  test("a declared length over the write budget refuses without opening the body", async () => {
    let readersOpened = 0
    const inner = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"status":"ok"}'))
        controller.close()
      },
    })
    const stream = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === "getReader") readersOpened += 1
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as unknown as ReadableStream<Uint8Array>
    const response = stubResponse(stream, 200, {
      "content-length": String(LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES + 1),
      "content-type": "application/json",
    })
    const { client } = writeStubbed(() => response)
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
    expect(readersOpened).toBe(0)
  })

  test("a stream over the write budget fails before its end is produced", async () => {
    const totalChunks = 20 // 4 MB, over twice the write budget.
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(200_000))
        if (pulls === totalChunks) controller.close()
      },
    })
    const response = stubResponse(stream, 200, {
      "content-type": "application/json",
    })
    const { client } = writeStubbed(() => response)
    expect(await client.write(writeInput())).toEqual({
      status: "transport-error",
    })
    expect(pulls).toBeLessThan(totalChunks)
  })

  test("the write budget carries body and metadata in one result object", async () => {
    // Worst-case escaping for a domain body plus metadata in the same object.
    const body = {
      result: {
        content: "\u0000".repeat(LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS),
        meta: {
          labels: ["collab", "live"],
          source: "command",
          touchedBy: "user-1",
        },
      },
      status: "ok" as const,
    }
    const text = JSON.stringify(body)
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(
      LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES,
    )
    const { client } = writeStubbed(() => jsonResponse(body, 200))
    const result = await client.write(writeInput())
    expect(result).toEqual({ result: body.result, status: "ok" })
  })

  test("the write budget leaves room for the envelope beyond the read budget", () => {
    expect(LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES).toBeGreaterThanOrEqual(
      LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS * 6 + 50_000,
    )
    expect(LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES).toBeGreaterThan(
      LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES,
    )
  })

  test("a non-JSON or broken write answer is transport, never absence", async () => {
    const html = writeStubbed(
      () =>
        new Response("<html>gateway</html>", {
          headers: { "content-type": "text/html" },
          status: 502,
        }),
    )
    const result = await html.client.write(writeInput())
    expect(result).toEqual({ status: "transport-error" })
    expect(result).not.toEqual({ status: "room-absent" })
  })
})

/**
 * A hub that ships the headers at once and then hangs the body: the first
 * chunk is delivered, the next pull waits forever and errors the reader the
 * moment the request signal aborts. The deterministic half-answer of the
 * amendment — headers sent, body never arrives.
 */
function hangingBodyClient(over: { timeoutMs?: number } = {}): {
  client: LiveRoomClient
  seen: StubSeen
} {
  const seen: StubSeen = { fetchCalls: 0, requests: [] }
  const client = createLiveRoomClient(clientConfig(), {
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.fetchCalls += 1
      const signal = init?.signal as AbortSignal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"status":"ok",'))
        },
        pull(controller) {
          signal.addEventListener(
            "abort",
            () => controller.error(new DOMException("aborted", "AbortError")),
            { once: true },
          )
          return new Promise<never>(() => {})
        },
      })
      return stubResponse(stream, 200, { "content-type": "application/json" })
    }) as typeof fetch,
    nowMs,
    timeoutMs: over.timeoutMs,
  })
  return { client, seen }
}

describe("the deadline covers the body, not just the headers", () => {
  test("a read whose body stalls after the headers times out", async () => {
    const { client, seen } = hangingBodyClient({ timeoutMs: 20 })
    const result = await client.read(readInput())
    // The reader surfaced the abort as a stream failure; the lifetime class
    // must still be visible, and a stalled answer is never an absence.
    expect(result).toEqual({ status: "timeout" })
    expect(result).not.toEqual({ status: "room-absent" })
    expect(result).not.toEqual({ status: "transport-error" })
    expect(seen.fetchCalls).toBe(1)
  })

  test("a caller that aborts during a stalled read body cancels", async () => {
    const { client } = hangingBodyClient({ timeoutMs: 5_000 })
    const controller = new AbortController()
    const pending = client.read(
      readInput("project", { signal: controller.signal }),
    )
    await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    expect(await pending).toEqual({ status: "cancelled" })
  })

  test("a write whose body stalls times out, is never absent and never re-sent", async () => {
    const { client, seen } = hangingBodyClient({ timeoutMs: 20 })
    const result: LiveRoomWriteResult = await client.write(writeInput())
    expect(result).toEqual({ status: "timeout" })
    expect(result).not.toEqual({ status: "room-absent" })
    // Emitted headers do not finalize the window, and a stalled answer is
    // never rewritten.
    expect(seen.fetchCalls).toBe(1)
  })
})
