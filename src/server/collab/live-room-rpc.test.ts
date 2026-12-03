import { beforeEach, describe, expect, test, vi } from "vitest"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  isLiveRoomRpcRefusal,
  LIVE_ROOM_RPC_DOMAIN,
  LIVE_ROOM_RPC_MAC_HEADER,
  LIVE_ROOM_RPC_MAX_BODY_BYTES,
  LIVE_ROOM_RPC_MAX_SKEW_MS,
  LIVE_ROOM_RPC_MAX_WINDOW_MS,
  LIVE_ROOM_RPC_PATH,
  LIVE_ROOM_RPC_TARGET_KINDS,
  LIVE_ROOM_RPC_VERSION,
  type LiveRoomRpcExecuteOptions,
  type LiveRoomRpcOutcome,
  type LiveRoomRpcRequest,
  type LiveRoomRpcResult,
  type LiveRoomRpcSecret,
  type LiveRoomRpcSignInput,
  type LiveRoomTargetKind,
  signLiveRoomRpc,
} from "./live-room-rpc"

const SECRET_TEXT = "live-room-rpc-test-secret-0123456789abcdef"
const SECRET = new TextEncoder().encode(SECRET_TEXT)
const T0 = 1_770_000_000_000
const OK_OUTPUT = { handled: true } as const
type Output = typeof OK_OUTPUT
type Outcome = LiveRoomRpcOutcome<Output>
type ExecResult = LiveRoomRpcResult<Output>

let clock = T0
let nonceSeq = 0

function nextNonce(): string {
  nonceSeq += 1
  return `fixture-nonce-${nonceSeq}-padded`
}

beforeEach(() => {
  clock = T0
})

type ReadSign = Extract<LiveRoomRpcSignInput, { action: "read" }>
type WriteSign = Extract<LiveRoomRpcSignInput, { action: "write" }>

function readInput(
  kind: LiveRoomTargetKind = "project",
  overrides: Partial<Omit<ReadSign, "action" | "target">> = {},
): ReadSign {
  return {
    action: "read",
    credentialId: "cred-1",
    expiresAtMs: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
    issuedAtMs: clock,
    nonce: nextNonce(),
    secret: SECRET,
    target: { id: `target-${kind}`, kind },
    userId: "user-1",
    workspaceId: "workspace-1",
    ...overrides,
  }
}

function writeInput(
  kind: LiveRoomTargetKind = "project",
  overrides: Partial<Omit<WriteSign, "action" | "target">> = {},
): WriteSign {
  return {
    ...readInput(kind),
    action: "write",
    baseHash: "ab".repeat(32),
    content: "# new base",
    ...overrides,
  }
}

const OK: Outcome = { output: OK_OUTPUT, status: "ok" }
function okHandler() {
  return vi.fn(async (): Promise<Outcome> => OK)
}
function execOptions(
  over: Partial<LiveRoomRpcExecuteOptions<Output>> = {},
): LiveRoomRpcExecuteOptions<Output> {
  return {
    handler: over.handler ?? okHandler(),
    nowMs: over.nowMs ?? (() => clock),
    replay: over.replay ?? createLiveRoomReplayGuard(),
    secret: "secret" in over ? over.secret : SECRET,
  }
}
function exec(
  request: Request,
  over: Partial<LiveRoomRpcExecuteOptions<Output>> = {},
): Promise<ExecResult> {
  return executeLiveRoomRpc(request, execOptions(over))
}

async function macFor(
  text: string,
  over: { domain?: boolean; secret?: Uint8Array<ArrayBuffer> } = {},
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    over.secret ?? SECRET,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  )
  const body = new TextEncoder().encode(text)
  const message = over.domain === false ? body : domainPrefixed(body)
  const signature = await crypto.subtle.sign("HMAC", key, message)
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

function domainPrefixed(
  body: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const domain = new TextEncoder().encode(LIVE_ROOM_RPC_DOMAIN)
  const out = new Uint8Array(domain.byteLength + 1 + body.byteLength)
  out.set(domain, 0)
  out[domain.byteLength] = 0
  out.set(body, domain.byteLength + 1)
  return out
}

const WIRE_KEYS = [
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
] as const

function wireFields(overrides: Record<string, unknown> = {}) {
  return {
    action: "read",
    body: {},
    cred: "cred-1",
    exp: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
    iat: clock,
    id: "target-project",
    kind: "project",
    nonce: nextNonce(),
    usr: "user-1",
    v: LIVE_ROOM_RPC_VERSION,
    ws: "workspace-1",
    ...overrides,
  }
}

/** The hand-built envelope text in canonical order, for hostile fixtures. */
function canonicalText(overrides: Record<string, unknown> = {}): string {
  const fields = wireFields(overrides)
  const ordered: Record<string, unknown> = {}
  for (const key of WIRE_KEYS) ordered[key] = fields[key]
  return JSON.stringify(ordered)
}

interface RawRequestOptions {
  body?: ReadableStream<Uint8Array> | Uint8Array | string
  headers?: Record<string, string | null>
  mac?: string | null
  method?: string
  overrides?: Record<string, unknown>
  path?: string
  text?: string
}

async function signedRawRequest(
  over: RawRequestOptions = {},
): Promise<Request> {
  const text = over.text ?? canonicalText(over.overrides ?? {})
  let mac = over.mac
  if (mac === undefined) mac = await macFor(text)
  const headers = new Headers({
    "content-type": "application/json",
    [LIVE_ROOM_RPC_MAC_HEADER]: mac ?? "",
  })
  for (const [name, value] of Object.entries(over.headers ?? {})) {
    if (value === null) headers.delete(name)
    else headers.set(name, value)
  }
  const method = over.method ?? "POST"
  let body: BodyInit | null = null
  if (method !== "GET")
    body = (over.body ?? new TextEncoder().encode(text)) as BodyInit
  return new Request(
    `http://cinzel.internal${over.path ?? LIVE_ROOM_RPC_PATH}`,
    // duplex is required at runtime by undici for a stream body and missing
    // from this project's RequestInit type.
    { body, duplex: "half", headers, method } as RequestInit,
  )
}

/** A byte-for-byte re-delivery of a consumed request, as a client retry is. */
async function redeliver(
  request: Request,
  bytes: Uint8Array,
): Promise<Request> {
  return new Request(request.url, {
    body: bytes.slice(),
    headers: request.headers,
    method: "POST",
  })
}

async function signedBytesOf(
  input: LiveRoomRpcSignInput,
): Promise<{ bytes: Uint8Array; request: Request }> {
  const signed = await signLiveRoomRpc(input)
  const bytes = new Uint8Array(await signed.arrayBuffer())
  const request = new Request(signed.url, {
    body: bytes.slice(),
    headers: signed.headers,
    method: "POST",
  })
  return { bytes, request }
}

describe("valid paths for the three target kinds", () => {
  for (const kind of LIVE_ROOM_RPC_TARGET_KINDS) {
    test(`read ${kind}: the handler gets the verified identity and ids`, async () => {
      const seen: LiveRoomRpcRequest[] = []
      const handler = vi.fn(
        async (req: LiveRoomRpcRequest): Promise<Outcome> => {
          seen.push(req)
          return OK
        },
      )
      const { request } = await signedBytesOf(readInput(kind))

      const result = await exec(request, { handler })

      expect(result).toEqual({
        output: OK_OUTPUT,
        request: seen[0] as LiveRoomRpcRequest,
        status: "ok",
      })
      const req = seen[0] as Extract<LiveRoomRpcRequest, { action: "read" }>
      expect(req).toMatchObject({
        action: "read",
        credentialId: "cred-1",
        target: { id: `target-${kind}`, kind },
        userId: "user-1",
        workspaceId: "workspace-1",
      })
      expect(handler).toHaveBeenCalledTimes(1)
    })

    test(`write ${kind}: content and its base cross the boundary`, async () => {
      const seen: LiveRoomRpcRequest[] = []
      const handler = vi.fn(
        async (req: LiveRoomRpcRequest): Promise<Outcome> => {
          seen.push(req)
          return OK
        },
      )
      const { request } = await signedBytesOf(
        writeInput(kind, { baseHash: "cd".repeat(32), content: "# written" }),
      )

      const result = await exec(request, { handler })

      expect(result.status).toBe("ok")
      const req = seen[0] as Extract<LiveRoomRpcRequest, { action: "write" }>
      expect(req.action).toBe("write")
      expect(req.baseHash).toBe("cd".repeat(32))
      expect(req.content).toBe("# written")
    })
  }

  test("the signed envelope is canonical, versioned and MAC-headed", async () => {
    const request = await signLiveRoomRpc(writeInput())
    expect(request.method).toBe("POST")
    expect(new URL(request.url).pathname).toBe(LIVE_ROOM_RPC_PATH)
    expect(request.headers.get(LIVE_ROOM_RPC_MAC_HEADER)).toMatch(
      /^[a-f0-9]{64}$/,
    )
    const text = await request.text()
    expect(Object.keys(JSON.parse(text) as Record<string, unknown>)).toEqual([
      ...WIRE_KEYS,
    ])
    expect(text).toContain('"body":{"baseHash":')
  })

  test("a string secret and its bytes sign the same envelope", async () => {
    const nonce = nextNonce()
    const requestA = await signLiveRoomRpc(
      readInput("project", { nonce, secret: SECRET }),
    )
    const macA = requestA.headers.get(LIVE_ROOM_RPC_MAC_HEADER)
    const textA = await requestA.text()
    const requestB = await signLiveRoomRpc(
      readInput("project", { nonce, secret: SECRET_TEXT }),
    )
    const textB = await requestB.text()
    expect(textB).toBe(textA)
    expect(requestB.headers.get(LIVE_ROOM_RPC_MAC_HEADER)).toBe(macA)
  })

  test("the nonce is claimed before the handler runs", async () => {
    const events: string[] = []
    const inner = createLiveRoomReplayGuard()
    const replay = {
      claim(nonce: string, expiresAtMs: number, nowMs: number) {
        events.push("claim")
        return inner.claim(nonce, expiresAtMs, nowMs)
      },
      size: () => inner.size(),
    }
    const handler = vi.fn(async (): Promise<Outcome> => {
      events.push("handler")
      return OK
    })
    const { request } = await signedBytesOf(readInput())

    await exec(request, { handler, replay })

    expect(events).toEqual(["claim", "handler"])
  })
})

describe("the write body: base, typed metadata and accepted sizes", () => {
  test("bounds a document title after the same trimming as the update command", async () => {
    const title = "a".repeat(200)
    const request = await signLiveRoomRpc(
      writeInput("artifact", { metadata: { title: `  ${title}  ` } }),
    )
    const result = await exec(request)
    expect(result).toMatchObject({
      request: { kind: "artifact", metadata: { title } },
      status: "ok",
    })
  })

  async function refusesWithoutDispatch(text: string): Promise<void> {
    const handler = okHandler()
    const result = await exec(await signedRawRequest({ text }), { handler })
    expect(handler).toHaveBeenCalledTimes(0)
    expect(result).toEqual({ reason: "shape", status: "rejected" })
  }

  test("an explicit null baseHash round-trips as an explicit absence", async () => {
    const seen: LiveRoomRpcRequest[] = []
    const handler = vi.fn(async (req: LiveRoomRpcRequest): Promise<Outcome> => {
      seen.push(req)
      return OK
    })
    const { request } = await signedBytesOf(
      writeInput("project", { baseHash: null }),
    )

    const result = await exec(request, { handler })

    expect(result.status).toBe("ok")
    const req = seen[0] as Extract<LiveRoomRpcRequest, { action: "write" }>
    expect(req.baseHash).toBeNull()
  })

  test("a hand-built null base is a valid write, not a missing field", async () => {
    const seen: LiveRoomRpcRequest[] = []
    const handler = vi.fn(async (req: LiveRoomRpcRequest): Promise<Outcome> => {
      seen.push(req)
      return OK
    })
    const text = canonicalText({
      action: "write",
      body: { baseHash: null, content: "# written" },
    })

    const result = await exec(await signedRawRequest({ text }), { handler })

    expect(result.status).toBe("ok")
    const req = seen[0] as Extract<LiveRoomRpcRequest, { action: "write" }>
    expect(req.baseHash).toBeNull()
  })

  test("metadata crosses in canonical key order, as signed", async () => {
    const request = await signLiveRoomRpc(
      writeInput("project", {
        metadata: { name: "N", startDate: "2026-03-01", status: "paused" },
      }),
    )

    expect(await request.text()).toContain(
      '"metadata":{"name":"N","startDate":"2026-03-01","status":"paused"}',
    )
  })

  test("a reordered hand-built metadata fails the canonical check", async () => {
    await refusesWithoutDispatch(
      canonicalText({
        action: "write",
        body: {
          baseHash: "ab".repeat(32),
          content: "# written",
          metadata: { status: "paused", name: "N" },
        },
      }),
    )
  })

  test("metadata carrying the target's identity is refused, signed or hand-built", async () => {
    await expect(
      signLiveRoomRpc(
        writeInput("project", {
          metadata: { projectId: "target-project" },
        } as Partial<WriteSign>),
      ),
    ).rejects.toEqual({ reason: "shape" })
    await refusesWithoutDispatch(
      canonicalText({
        action: "write",
        body: {
          baseHash: "ab".repeat(32),
          content: "# written",
          metadata: { projectId: "target-project" },
        },
      }),
    )
  })

  test("metadata of the wrong kind is refused where it is signed", async () => {
    await expect(
      signLiveRoomRpc(
        writeInput("project", { metadata: { ownerUserId: "user-2" } }),
      ),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(
        writeInput("initiative", { metadata: { title: "doc title" } }),
      ),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(
        writeInput("artifact", { metadata: { status: "paused" } }),
      ),
    ).rejects.toEqual({ reason: "shape" })
  })

  test("a read body carrying metadata is refused", async () => {
    await refusesWithoutDispatch(canonicalText({ body: { metadata: {} } }))
  })

  test("each target's content cap refuses an over-long write at signing", async () => {
    await expect(
      signLiveRoomRpc(writeInput("project", { content: "x".repeat(20_001) })),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(
        writeInput("initiative", { content: "x".repeat(20_001) }),
      ),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(writeInput("artifact", { content: "x".repeat(200_001) })),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(writeInput("project", { content: "x".repeat(20_000) })),
    ).resolves.toBeInstanceOf(Request)
    await expect(
      signLiveRoomRpc(writeInput("artifact", { content: "x".repeat(200_000) })),
    ).resolves.toBeInstanceOf(Request)
  })
})

describe("hostile requests refuse and never dispatch", () => {
  async function refusesWithoutDispatch(
    request: Request,
    reason: "mac" | "shape" | "size",
  ): Promise<ExecResult> {
    const handler = okHandler()
    const result = await exec(request, { handler })
    expect(handler).toHaveBeenCalledTimes(0)
    expect(result).toEqual({ reason, status: "rejected" })
    return result
  }

  test("a payload tampered after signing fails the MAC", async () => {
    const { bytes, request } = await signedBytesOf(writeInput())
    const original = new TextDecoder().decode(bytes)
    const tampered = original.replace("# new base", "# nex base")
    expect(tampered).not.toBe(original)
    const rebuilt = new Request(request.url, {
      body: tampered,
      headers: request.headers,
      method: "POST",
    })

    const handler = okHandler()
    const result = await exec(rebuilt, { handler })

    expect(handler).toHaveBeenCalledTimes(0)
    expect(result).toEqual({ reason: "mac", status: "rejected" })
    expect(JSON.stringify(result)).not.toContain("# nex base")
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT)
    expect(Object.keys(result).sort()).toEqual(["reason", "status"])
  })

  test("another secret's MAC fails", async () => {
    const text = canonicalText()
    const mac = await macFor(text, {
      secret: new TextEncoder().encode("another-hub-secret-0123456789abcdef"),
    })
    await refusesWithoutDispatch(await signedRawRequest({ mac, text }), "mac")
  })

  test("a MAC taken from outside this domain fails", async () => {
    const text = canonicalText()
    const mac = await macFor(text, { domain: false })
    await refusesWithoutDispatch(await signedRawRequest({ mac, text }), "mac")
  })

  test("a truncated body refuses", async () => {
    const text = canonicalText()
    const declared = new TextEncoder().encode(text).byteLength + 10
    await refusesWithoutDispatch(
      await signedRawRequest({
        headers: { "content-length": String(declared) },
        text,
      }),
      "shape",
    )
  })

  test("an unknown action refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({ overrides: { action: "delete" } }),
      "shape",
    )
  })

  test("an unlisted kind refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({ overrides: { kind: "issue" } }),
      "shape",
    )
  })

  test("a higher protocol version refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({
        overrides: { v: LIVE_ROOM_RPC_VERSION + 1 },
      }),
      "shape",
    )
  })

  test("a URL carried as an RPC field refuses", async () => {
    const text = `${canonicalText().slice(0, -1)},"url":"http://evil"}`
    await refusesWithoutDispatch(await signedRawRequest({ text }), "shape")
  })

  test("fields out of canonical order refuse", async () => {
    const fields = wireFields()
    const reordered = JSON.stringify({
      action: fields.action,
      body: fields.body,
      cred: fields.cred,
      exp: fields.exp,
      id: fields.id,
      iat: fields.iat,
      kind: fields.kind,
      nonce: fields.nonce,
      usr: fields.usr,
      v: fields.v,
      ws: fields.ws,
    })
    await refusesWithoutDispatch(
      await signedRawRequest({ text: reordered }),
      "shape",
    )
  })

  test("a duplicated key is not the canonical document", async () => {
    const text = canonicalText().replace(
      '"action":"read"',
      '"action":"read","action":"read"',
    )
    await refusesWithoutDispatch(await signedRawRequest({ text }), "shape")
  })

  test("pretty-printed JSON is not canonical", async () => {
    const text = JSON.stringify(wireFields(), null, 1)
    await refusesWithoutDispatch(await signedRawRequest({ text }), "shape")
  })

  test("a non-UTF-8 body refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({
        body: new Uint8Array([0xff, 0xfe]),
        mac: "00".repeat(32),
        text: "x",
      }),
      "shape",
    )
  })

  test("a method other than POST refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({ method: "GET" }),
      "shape",
    )
  })

  test("the wrong destination path refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({ path: "/collab" }),
      "shape",
    )
  })

  test("a missing or malformed MAC header refuses", async () => {
    await refusesWithoutDispatch(await signedRawRequest({ mac: null }), "mac")
    await refusesWithoutDispatch(
      await signedRawRequest({ mac: "00".repeat(31) }),
      "mac",
    )
    const text = canonicalText()
    const upper = (await macFor(text)).toUpperCase()
    await refusesWithoutDispatch(
      await signedRawRequest({ mac: upper, text }),
      "mac",
    )
  })

  test("a missing content-type refuses", async () => {
    await refusesWithoutDispatch(
      await signedRawRequest({ headers: { "content-type": null } }),
      "shape",
    )
  })
})

describe("the secret", () => {
  const badSecrets: [string, LiveRoomRpcSecret | null | undefined][] = [
    ["absent", undefined],
    ["null", null],
    ["empty", ""],
    ["short", new Uint8Array(8)],
  ]
  test.each(badSecrets)(
    "a %s secret refuses before the body is read",
    async (_label, secret) => {
      // "not json" would report `shape` if the body were read and parsed:
      // `secret` proves the refusal happened before the body was touched.
      const handler = okHandler()
      const request = await signedRawRequest({ text: "not json" })

      const result = await exec(request, { handler, secret })

      expect(result).toEqual({ reason: "secret", status: "rejected" })
      expect(handler).toHaveBeenCalledTimes(0)
    },
  )

  test("signing without a usable secret refuses", async () => {
    await expect(
      signLiveRoomRpc(readInput("project", { secret: undefined })),
    ).rejects.toEqual({ reason: "secret" })
    await expect(
      signLiveRoomRpc(readInput("project", { secret: new Uint8Array(16) })),
    ).rejects.toEqual({ reason: "secret" })
  })

  test("a refused signature is a typed refusal object", async () => {
    const error = await signLiveRoomRpc(
      readInput("project", { secret: "" }),
    ).catch((thrown: unknown) => thrown)
    expect(isLiveRoomRpcRefusal(error)).toBe(true)
    expect(isLiveRoomRpcRefusal(new Error("x"))).toBe(false)
    expect(isLiveRoomRpcRefusal({ reason: "bogus" })).toBe(false)
  })

  test("an unusable hub secret refuses without crypto internals", async () => {
    const handler = okHandler()
    const result = await exec(await signedRawRequest(), {
      handler,
      secret: null,
    })
    expect(result).toEqual({ reason: "secret", status: "rejected" })
    expect(handler).toHaveBeenCalledTimes(0)
    expect(Object.keys(result).sort()).toEqual(["reason", "status"])
    expect(JSON.stringify(result)).not.toContain(SECRET_TEXT)
  })
})

describe("the size budget", () => {
  test("a declared length over budget refuses before the body is read", async () => {
    // "not json" would report `shape` if the body were read and parsed:
    // `size` proves the declared budget was enforced first.
    const handler = okHandler()
    const request = await signedRawRequest({
      headers: { "content-length": String(LIVE_ROOM_RPC_MAX_BODY_BYTES + 1) },
      text: "not json",
    })

    const result = await exec(request, { handler })

    expect(result).toEqual({ reason: "size", status: "rejected" })
    expect(handler).toHaveBeenCalledTimes(0)
  })

  test("a stream body past budget is refused without Content-Length", async () => {
    // The runtime may pre-buffer a stream body behind the Request
    // constructor, so what the contract can be held to here is: the cap
    // refuses with `size` (never a parse of the oversized body) and the
    // handler stays uncalled. Mid-read stops are proven by the stream that
    // breaks below.
    const handler = okHandler()
    const request = await signedRawRequest({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(800_000))
          controller.enqueue(new Uint8Array(800_000))
          controller.close()
        },
      }),
    })

    const result = await exec(request, { handler })

    expect(result).toEqual({ reason: "size", status: "rejected" })
    expect(handler).toHaveBeenCalledTimes(0)
  })

  test("a big signed body inside the budget is valid", async () => {
    // The budget is sized to the worst legitimate write: a body at the
    // artifact cap escaped at six bytes per UTF-16 unit, plus the 16 KiB of
    // document fields, plus the bounded envelope and metadata.
    const { request } = await signedBytesOf(
      writeInput("artifact", {
        content: "\u0001".repeat(200_000),
        metadata: { fields: { blob: "x".repeat(16_000) } },
      }),
    )
    const handler = okHandler()

    const bytes = new Uint8Array(await request.clone().arrayBuffer())
    expect(bytes.byteLength).toBeLessThanOrEqual(LIVE_ROOM_RPC_MAX_BODY_BYTES)
    const result = await exec(request, { handler })

    expect(result.status).toBe("ok")
  })

  test("a MAC-carrying body over the budget refuses on the read cap", async () => {
    // Hand-built with a valid MAC: no legitimate signature produces this
    // body, and the cap still refuses it before it is parsed.
    const handler = okHandler()
    const request = await signedRawRequest({
      overrides: {
        action: "write",
        body: {
          baseHash: "ab".repeat(32),
          content: "x".repeat(1_400_000),
        },
      },
    })

    const result = await exec(request, { handler })

    expect(result).toEqual({ reason: "size", status: "rejected" })
    expect(handler).toHaveBeenCalledTimes(0)
  })
})

describe("the time window", () => {
  test("an authentic envelope outside the window is expired, not dispatched", async () => {
    const { request } = await signedBytesOf(
      readInput("project", { expiresAtMs: clock + 10_000 }),
    )
    const handler = okHandler()
    clock += 10_000

    const result = await exec(request, { handler })

    expect(result).toEqual({ status: "expired" })
    expect(handler).toHaveBeenCalledTimes(0)
  })

  test("the expiry instant itself is already expired", async () => {
    const { request } = await signedBytesOf(
      readInput("project", { expiresAtMs: clock + 1 }),
    )
    clock += 1
    expect(await exec(request)).toEqual({ status: "expired" })
  })

  test("the window limit itself is valid", async () => {
    const { request } = await signedBytesOf(
      readInput("project", {
        expiresAtMs: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
      }),
    )
    expect((await exec(request)).status).toBe("ok")
  })

  test("the future bound accepts the skew and refuses more", async () => {
    const inside = await signedBytesOf(
      readInput("project", {
        expiresAtMs: clock + LIVE_ROOM_RPC_MAX_SKEW_MS + 10_000,
        issuedAtMs: clock + LIVE_ROOM_RPC_MAX_SKEW_MS,
      }),
    )
    expect((await exec(inside.request)).status).toBe("ok")
    const beyond = await signedBytesOf(
      readInput("project", {
        expiresAtMs: clock + LIVE_ROOM_RPC_MAX_SKEW_MS + 20_000,
        issuedAtMs: clock + LIVE_ROOM_RPC_MAX_SKEW_MS + 1,
      }),
    )
    expect(await exec(beyond.request)).toEqual({
      reason: "shape",
      status: "rejected",
    })
  })

  test("a window longer than the ceiling is never signed", async () => {
    await expect(
      signLiveRoomRpc(
        readInput("project", {
          expiresAtMs: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS + 1,
        }),
      ),
    ).rejects.toEqual({ reason: "shape" })
    await expect(
      signLiveRoomRpc(readInput("project", { expiresAtMs: clock })),
    ).rejects.toEqual({ reason: "shape" })
  })

  test("a hand-built oversized window refuses even with a valid MAC", async () => {
    await expect(
      exec(
        await signedRawRequest({
          overrides: { exp: clock + LIVE_ROOM_RPC_MAX_WINDOW_MS + 10_000 },
        }),
      ),
    ).resolves.toEqual({ reason: "shape", status: "rejected" })
  })
})

describe("replay", () => {
  test("a re-delivered write is refused and the callback runs once", async () => {
    const { bytes, request } = await signedBytesOf(writeInput())
    const guard = createLiveRoomReplayGuard()
    const handler = okHandler()

    const first = await exec(request, { handler, replay: guard })
    expect(first.status).toBe("ok")
    const second = await exec(await redeliver(request, bytes), {
      handler,
      replay: guard,
    })

    expect(second).toEqual({ reason: "replayed", status: "rejected" })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  test("the guard keys on the nonce, not the body", async () => {
    const guard = createLiveRoomReplayGuard()
    const nonce = nextNonce()
    const first = await signedRawRequest({ overrides: { nonce } })
    const second = await signedRawRequest({
      overrides: { nonce, ws: "workspace-2" },
    })

    expect((await exec(first, { replay: guard })).status).toBe("ok")
    expect(await exec(second, { replay: guard })).toEqual({
      reason: "replayed",
      status: "rejected",
    })
  })

  test("a transport failure consumes the nonce, so a blind retry cannot re-write", async () => {
    const { bytes, request } = await signedBytesOf(writeInput())
    const guard = createLiveRoomReplayGuard()
    let calls = 0
    const handler = vi.fn(async (): Promise<Outcome> => {
      calls += 1
      throw new Error("hub leg failed")
    })

    const first = await exec(request, { handler, replay: guard })
    expect(first).toEqual({ status: "transport-error" })
    expect(JSON.stringify(first)).not.toContain("hub leg failed")
    const second = await exec(await redeliver(request, bytes), {
      handler,
      replay: guard,
    })

    expect(second).toEqual({ reason: "replayed", status: "rejected" })
    expect(calls).toBe(1)
  })

  test("entries live no longer than the window ceiling", async () => {
    const guard = createLiveRoomReplayGuard()
    for (let i = 0; i < 50; i += 1) {
      clock = T0 + i * (LIVE_ROOM_RPC_MAX_WINDOW_MS + 10_000)
      expect(
        guard.claim(
          `guard-nonce-${i}-padded`,
          clock + LIVE_ROOM_RPC_MAX_WINDOW_MS,
          clock,
        ),
      ).toBe(true)
      expect(guard.size()).toBe(1)
    }
    const now = clock
    expect(guard.claim("guard-nonce-duplicate-pad", now + 30_000, now)).toBe(
      true,
    )
    expect(guard.claim("guard-nonce-duplicate-pad", now + 30_000, now)).toBe(
      false,
    )
  })

  test("a consumed request cannot be verified twice", async () => {
    const request = await signLiveRoomRpc(readInput())
    await request.arrayBuffer()
    const result = await exec(request)
    expect(result.status).toBe("rejected")
  })
})

describe("dispatch outcomes", () => {
  test("room-absent is its own state", async () => {
    const { request } = await signedBytesOf(readInput("artifact"))
    const handler = vi.fn(
      async (): Promise<Outcome> => ({
        status: "room-absent",
      }),
    )
    expect(await exec(request, { handler })).toEqual({ status: "room-absent" })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  test("the handler's own transport error is reported, not thrown", async () => {
    const { request } = await signedBytesOf(readInput("initiative"))
    const handler = vi.fn(
      async (): Promise<Outcome> => ({
        status: "transport-error",
      }),
    )
    expect(await exec(request, { handler })).toEqual({
      status: "transport-error",
    })
  })

  test("a handler that throws or answers junk is a transport error", async () => {
    const throwing = vi.fn(async (): Promise<Outcome> => {
      throw new Error("domain command fell over")
    })
    expect(await exec(await signedRawRequest(), { handler: throwing })).toEqual(
      { status: "transport-error" },
    )
    const junk = vi.fn(async () => ({ status: "maybe" }) as unknown as Outcome)
    expect(await exec(await signedRawRequest(), { handler: junk })).toEqual({
      status: "transport-error",
    })
  })

  test("the result carries the same frozen object the handler saw", async () => {
    let seen: LiveRoomRpcRequest | undefined
    const handler = vi.fn(async (req: LiveRoomRpcRequest): Promise<Outcome> => {
      seen = req
      return OK
    })
    const { request } = await signedBytesOf(readInput())
    const result = await exec(request, { handler })
    expect(result.status === "ok" && result.request).toBe(seen)
  })
})

describe("the validated state", () => {
  test("what was authorized cannot be altered between checks and use", async () => {
    const attempts: (() => void)[] = []
    const handler = vi.fn(async (req: LiveRoomRpcRequest): Promise<Outcome> => {
      attempts.push(() => {
        ;(req as { workspaceId: string }).workspaceId = "other"
      })
      attempts.push(() => {
        ;(req.target as { id: string }).id = "other"
      })
      attempts.push(() => {
        ;(req as { content: string }).content = "tampered"
      })
      return OK
    })
    const { request } = await signedBytesOf(writeInput())

    await exec(request, { handler })

    expect(attempts.length).toBe(3)
    for (const attempt of attempts) expect(attempt).toThrow(TypeError)
  })

  test("strict protocol: read bodies carry no fields, write bodies carry the base", async () => {
    await expect(
      exec(await signedRawRequest({ overrides: { body: { extra: 1 } } })),
    ).resolves.toEqual({ reason: "shape", status: "rejected" })
    await expect(
      exec(
        await signedRawRequest({
          overrides: { action: "write", body: { content: "x" } },
        }),
      ),
    ).resolves.toEqual({ reason: "shape", status: "rejected" })
    await expect(
      exec(
        await signedRawRequest({
          overrides: {
            action: "write",
            body: { baseHash: "AB".repeat(32), content: "x" },
          },
        }),
      ),
    ).resolves.toEqual({ reason: "shape", status: "rejected" })
  })

  test("identity ids and nonces outside the format refuse at signing", async () => {
    const shortNonce = {
      ...readInput("project"),
      nonce: "short",
    } as LiveRoomRpcSignInput
    await expect(signLiveRoomRpc(shortNonce)).rejects.toEqual({
      reason: "shape",
    })
    const badKind = {
      ...readInput("project"),
      target: { id: "t", kind: "release" },
    } as unknown as LiveRoomRpcSignInput
    await expect(signLiveRoomRpc(badKind)).rejects.toEqual({ reason: "shape" })
  })

  test("a stream that breaks mid-read is a refused request, not a throw", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("pipe broke"))
      },
    })
    const request = await signedRawRequest({ body: broken })
    await expect(exec(request)).resolves.toEqual({
      reason: "shape",
      status: "rejected",
    })
  })
})
