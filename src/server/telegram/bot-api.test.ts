import { describe, expect, it, vi } from "vitest"
import {
  createTelegramBotApi,
  TelegramInputError,
  TelegramRejectedError,
  TelegramRetryableError,
  TelegramTransportError,
} from "./bot-api"

/**
 * The adapter is tested against a fake fetch only: no socket leaves the
 * process. Hostile payloads use harmless local placeholders (the token below
 * and `https://leak.example`) so any leak into an error message is greppable.
 */

const TOKEN = "1234567:LEAKtokenLEAKtokenLEAKtokenLEAKtoken"
const BASE = `https://api.telegram.org/bot${TOKEN}`

interface RecordedCall {
  url: string
  init: RequestInit
}

interface FakeTransport {
  calls: RecordedCall[]
  fetchImpl: typeof fetch
}

function fakeFetch(
  ...responders: Array<(call: RecordedCall) => Response | Promise<Response>>
): FakeTransport {
  const calls: RecordedCall[] = []
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const call: RecordedCall = { url: String(input), init: init ?? {} }
    calls.push(call)
    const responder =
      responders[Math.min(calls.length - 1, responders.length - 1)]
    return responder(call)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function apiWith(
  fetchImpl: typeof fetch,
  extra?: { longPollTimeoutSeconds?: number; deadlineMs?: number },
) {
  return createTelegramBotApi({
    token: TOKEN,
    fetchImpl,
    longPollTimeoutSeconds: 2,
    deadlineMs: 20_000,
    ...extra,
  })
}

const okPage = (result: unknown): Response =>
  jsonResponse(200, { ok: true, result })

describe("createTelegramBotApi config", () => {
  it.each([
    ["empty", ""],
    ["no colon", "1234567"],
    ["path injection", "1234567:abc/../../evil"],
    ["authority injection", "1234567:abc@leak.example"],
    ["query injection", "1234567:abc?x=1"],
    ["whitespace", "1234567:abc def"],
    ["non numeric id", "abc:LEAKtokenLEAKtokenLEAKtokenLEAKtoken"],
  ])("refuses token %s before any request", (_label, token) => {
    const transport = fakeFetch(() => okPage([]))
    expect(() =>
      createTelegramBotApi({ token, fetchImpl: transport.fetchImpl }),
    ).toThrow(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })

  it("rejects an out-of-envelope long-poll timeout or a too-short deadline", () => {
    const transport = fakeFetch(() => okPage([]))
    for (const timeout of [0, 1.5, 51]) {
      expect(() =>
        createTelegramBotApi({
          token: TOKEN,
          fetchImpl: transport.fetchImpl,
          longPollTimeoutSeconds: timeout,
        }),
      ).toThrow(TelegramInputError)
    }
    // The local deadline must outlast the long-poll hold plus read headroom.
    expect(() =>
      createTelegramBotApi({
        token: TOKEN,
        fetchImpl: transport.fetchImpl,
        longPollTimeoutSeconds: 5,
        deadlineMs: 5_500,
      }),
    ).toThrow(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })

  it("never leaks the token through a config error message", () => {
    try {
      createTelegramBotApi({
        token: "12:bad token",
        fetchImpl: fakeFetch(() => okPage([])).fetchImpl,
      })
      throw new Error("expected throw")
    } catch (error) {
      expect(error).toBeInstanceOf(TelegramInputError)
      expect((error as Error).message).not.toContain("bad token")
    }
  })
})

describe("getUpdates request shape", () => {
  it("POSTs JSON to the closed URL with the long-poll fields", async () => {
    const transport = fakeFetch(() => okPage([]))
    const api = apiWith(transport.fetchImpl)
    await expect(api.getUpdates({ limit: 100, offset: 42 })).resolves.toEqual(
      [],
    )
    expect(transport.calls).toHaveLength(1)
    const call = transport.calls[0]
    expect(call.url).toBe(`${BASE}/getUpdates`)
    expect(call.init.method).toBe("POST")
    expect((call.init.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    )
    expect(call.init.redirect).toBe("error")
    expect(call.init.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.parse(call.init.body as string)).toEqual({
      offset: 42,
      limit: 100,
      timeout: 2,
      allowed_updates: ["message"],
    })
  })

  it("omits offset when absent", async () => {
    const transport = fakeFetch(() => okPage([]))
    await apiWith(transport.fetchImpl).getUpdates({ limit: 1 })
    expect(
      JSON.parse(transport.calls[0].init.body as string),
    ).not.toHaveProperty("offset")
  })

  it.each([
    ["zero", 0],
    ["over one hundred", 101],
    ["fractional", 1.5],
    ["missing", undefined],
  ])("refuses a page limit %s before any request", async (_label, limit) => {
    const transport = fakeFetch(() => okPage([]))
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: limit as number }),
    ).rejects.toBeInstanceOf(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })

  it.each([
    ["negative", -1],
    ["fractional", 2.5],
    ["unsafe", Number.MAX_SAFE_INTEGER + 1],
  ])("refuses a %s offset before any request", async (_label, offset) => {
    const transport = fakeFetch(() => okPage([]))
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: 10, offset }),
    ).rejects.toBeInstanceOf(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })
})

describe("getUpdates page normalization", () => {
  const privateStart = {
    update_id: 1,
    message: {
      text: "/start Ab-_9",
      chat: { id: 555, type: "private" },
      date: 1,
    },
  }

  it("keeps the id alone for every update that is not a private /start link", async () => {
    const transport = fakeFetch(() =>
      okPage([
        privateStart,
        // group /start with a positive id: only the private filter separates it
        {
          update_id: 2,
          message: { text: "/start Ab-_9", chat: { id: 987, type: "group" } },
        },
        {
          update_id: 3,
          message: { text: "olá", chat: { id: 555, type: "private" } },
        },
        { update_id: 4, callback_query: { id: "cb" } },
        {
          update_id: 5,
          message: {
            text: `/start ${"a".repeat(65)}`,
            chat: { id: 7, type: "private" },
          },
        },
        {
          update_id: 6,
          message: { text: "/start", chat: { id: 7, type: "private" } },
        },
        {
          update_id: 7,
          message: { text: "/start a+b", chat: { id: 7, type: "private" } },
        },
        {
          update_id: 8,
          message: {
            text: "/start@cinzelbot Ab",
            chat: { id: 7, type: "private" },
          },
        },
        {
          update_id: 9,
          message: {
            text: "/start Ab extra",
            chat: { id: 7, type: "private" },
          },
        },
        // over the 52-bit cap: id only, the link cannot be stored losslessly
        {
          update_id: 10,
          message: {
            text: "/start Ab",
            chat: { id: 2 ** 52 + 1, type: "private" },
          },
        },
        // exactly at the cap: kept, decimal string, no float loss
        {
          update_id: 11,
          message: {
            text: "/start Ab",
            chat: { id: 2 ** 52, type: "private" },
          },
        },
      ]),
    )
    const receipts = await apiWith(transport.fetchImpl).getUpdates({
      limit: 100,
    })
    expect(receipts.map((r) => r.updateId)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ])
    expect(receipts[0]).toEqual({
      updateId: 1,
      start: { code: "Ab-_9", chatId: "555" },
    })
    expect(receipts[10]).toEqual({
      updateId: 11,
      start: { code: "Ab", chatId: "4503599627370496" },
    })
    for (const receipt of receipts.slice(1, 10)) {
      expect(receipt.start).toBeUndefined()
    }
  })

  it.each([
    ["non-array result", { ok: true, result: { update_id: 1 } }],
    ["missing result", { ok: true }],
    ["null result", { ok: true, result: null }],
    [
      "element without an id",
      { ok: true, result: [{ message: { text: "x" } }] },
    ],
    ["fractional update id", { ok: true, result: [{ update_id: 1.5 }] }],
    ["unsafe update id", { ok: true, result: [{ update_id: 2 ** 53 }] }],
    ["non-object element", { ok: true, result: [42] }],
    ["body is not JSON", "not-json{{"],
    ["ok is not boolean", { ok: "true", result: [] }],
  ])(
    "refuses a malformed page (%s) without a partial result",
    async (_label, body) => {
      const transport = fakeFetch(
        () =>
          new Response(typeof body === "string" ? body : JSON.stringify(body), {
            status: 200,
          }),
      )
      await expect(
        apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
      ).rejects.toBeInstanceOf(TelegramTransportError)
      expect(transport.calls).toHaveLength(1)
    },
  )

  it("refuses a hostile oversize body", async () => {
    const transport = fakeFetch(
      () => new Response("x".repeat(2 * 1024 * 1024 + 1), { status: 200 }),
    )
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
    ).rejects.toBeInstanceOf(TelegramTransportError)
  })

  it("confirms nothing and never retries by itself", async () => {
    const transport = fakeFetch(() => okPage([privateStart]))
    await apiWith(transport.fetchImpl).getUpdates({ limit: 10 })
    expect(transport.calls).toHaveLength(1)
  })
})

describe("failure classes", () => {
  const leaky = {
    ok: false,
    error_code: 400,
    description: `Bad Request: chat not found https://leak.example/${TOKEN}`,
  }

  it("classifies a definitive refusal and sanitizes the description", async () => {
    const transport = fakeFetch(() => jsonResponse(400, leaky))
    const failure = await apiWith(transport.fetchImpl)
      .getUpdates({ limit: 10 })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(TelegramRejectedError)
    const rejected = failure as TelegramRejectedError
    expect(rejected.httpStatus).toBe(400)
    expect(rejected.errorCode).toBe(400)
    expect(rejected.message).not.toContain("chat not found")
    expect(rejected.message).not.toContain("leak.example")
    expect(rejected.message).not.toContain(TOKEN)
    expect(JSON.stringify(rejected)).not.toContain("leak.example")
    expect(JSON.stringify(rejected)).not.toContain(TOKEN)
  })

  it("treats a 2xx error envelope as a sanitized transport failure", async () => {
    const transport = fakeFetch(() => jsonResponse(200, leaky))
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
    ).rejects.toMatchObject({
      name: "TelegramTransportError",
      message: "telegram transport failure",
    })
  })

  it("keeps a positive integer retry_after on 429 and sanitizes the rest", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(429, {
        ok: false,
        error_code: 429,
        description: `Too Many Requests: retry after 37 https://leak.example/${TOKEN}`,
        parameters: { retry_after: 37 },
      }),
    )
    const failure = (await apiWith(transport.fetchImpl)
      .getUpdates({ limit: 10 })
      .catch((error: unknown) => error)) as TelegramRetryableError
    expect(failure).toBeInstanceOf(TelegramRetryableError)
    expect(failure.mode).toBe("limited")
    expect(failure.retryAfterSeconds).toBe(37)
    expect(failure.message).not.toContain("leak.example")
    expect(failure.message).not.toContain(TOKEN)
  })

  it.each([
    ["a string", "37"],
    ["zero", 0],
    ["negative", -2],
    ["fractional", 1.5],
    ["missing parameters", undefined],
  ])(
    "treats a 429 with %s retry_after as limited without a number",
    async (_label, retryAfter) => {
      const parameters =
        retryAfter === undefined ? undefined : { retry_after: retryAfter }
      const transport = fakeFetch(() =>
        jsonResponse(429, {
          ok: false,
          error_code: 429,
          description: "flood",
          parameters,
        }),
      )
      const failure = (await apiWith(transport.fetchImpl)
        .getUpdates({ limit: 10 })
        .catch((error: unknown) => error)) as TelegramRetryableError
      expect(failure).toBeInstanceOf(TelegramRetryableError)
      expect(failure.mode).toBe("limited")
      expect(failure.retryAfterSeconds).toBeUndefined()
    },
  )

  describe.each([
    ["an empty body", () => new Response("", { status: 429 })],
    [
      "a text body",
      () =>
        new Response("Too Many Requests https://leak.example", { status: 429 }),
    ],
    [
      "truncated json",
      () => new Response('{"ok":false,"parameters":{"retry_a', { status: 429 }),
    ],
    [
      "json without ok",
      () =>
        new Response('{"error_code":429,"parameters":{"retry_after":9}}', {
          status: 429,
        }),
    ],
    [
      "undecodable bytes",
      () => new Response(new Uint8Array([255, 254, 0, 65]), { status: 429 }),
    ],
    [
      "a body over the cap",
      () =>
        new Response(new Uint8Array(2 * 1024 * 1024 + 1).fill(0x20), {
          status: 429,
        }),
    ],
  ])("a 429 with %s", (_label, makeBody) => {
    it("stays limited with no hint, from one sanitized request", async () => {
      const transport = fakeFetch(() => makeBody())
      const failure = (await apiWith(transport.fetchImpl)
        .getUpdates({ limit: 10 })
        .catch((error: unknown) => error)) as TelegramRetryableError
      expect(failure).toBeInstanceOf(TelegramRetryableError)
      expect(failure.mode).toBe("limited")
      expect(failure.retryAfterSeconds).toBeUndefined()
      expect(failure.message).not.toContain("leak.example")
      expect(failure.message).not.toContain(TOKEN)
      expect(transport.calls).toHaveLength(1)
    })
  })

  it("keeps a stalled 429 read limited when the deadline stops it", async () => {
    vi.useFakeTimers()
    try {
      const stalled = new Response(
        new ReadableStream<Uint8Array>({ start() {} }),
        { status: 429 },
      )
      const transport = fakeFetch(() => stalled)
      const api = apiWith(transport.fetchImpl, { deadlineMs: 4_000 })
      const pending = api.getUpdates({ limit: 10 })
      void pending.catch(() => undefined)
      await vi.advanceTimersByTimeAsync(4_000)
      const failure = (await pending.catch(
        (error: unknown) => error,
      )) as TelegramRetryableError
      expect(failure).toBeInstanceOf(TelegramRetryableError)
      expect(failure.mode).toBe("limited")
      expect(failure.retryAfterSeconds).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ["500", 500],
    ["502", 502],
    ["400", 400],
    ["200", 200],
  ])(
    "an unreadable body on %s stays a transport error",
    async (_label, status) => {
      const transport = fakeFetch(
        () => new Response("upstream proxy said no", { status }),
      )
      await expect(
        apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
      ).rejects.toBeInstanceOf(TelegramTransportError)
    },
  )

  it("classifies 5xx as temporary with no retry hint", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(502, {
        ok: false,
        error_code: 502,
        description: "Bad gateway",
      }),
    )
    const failure = (await apiWith(transport.fetchImpl)
      .sendMessage({ chatId: "7", text: "oi" })
      .catch((error: unknown) => error)) as TelegramRetryableError
    expect(failure).toBeInstanceOf(TelegramRetryableError)
    expect(failure.mode).toBe("temporary")
    expect(failure.retryAfterSeconds).toBeUndefined()
  })

  it("rejects an update page on HTTP failure even if its envelope says ok", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(502, { ok: true, result: [{ update_id: 1 }] }),
    )
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
    ).rejects.toMatchObject({ mode: "temporary" })
    expect(transport.calls).toHaveLength(1)
  })

  it("refuses a redirect instead of following it", async () => {
    const transport = fakeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `https://leak.example/${TOKEN}` },
        }),
    )
    await expect(
      apiWith(transport.fetchImpl).getUpdates({ limit: 10 }),
    ).rejects.toBeInstanceOf(TelegramTransportError)
  })

  it("collapses a throwing fetch into a sanitized transport error", async () => {
    const fetchImpl = (async () => {
      throw new Error(`connect failed for ${BASE} ${TOKEN}`)
    }) as unknown as typeof fetch
    const failure = (await apiWith(fetchImpl)
      .getUpdates({ limit: 10 })
      .catch((error: unknown) => error)) as Error
    expect(failure).toBeInstanceOf(TelegramTransportError)
    expect(failure.message).not.toContain(TOKEN)
    expect(failure.message).not.toContain("api.telegram.org")
    expect((failure as Error & { cause?: unknown }).cause).toBeUndefined()
  })
})

describe("deadline and cancellation", () => {
  it("aborts a hanging fetch at the local deadline", async () => {
    vi.useFakeTimers()
    try {
      let seenSignal: AbortSignal | undefined
      const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal ?? undefined
        return new Promise<Response>(() => undefined)
      }) as unknown as typeof fetch
      const api = apiWith(fetchImpl, { deadlineMs: 4_000 })
      const pending = api.getUpdates({ limit: 10 })
      let settled = false
      void pending.catch(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(3_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).rejects.toBeInstanceOf(TelegramTransportError)
      expect(seenSignal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("covers the response read, not only the fetch", async () => {
    vi.useFakeTimers()
    try {
      const stalled = new Response(
        new ReadableStream<Uint8Array>({ start() {} }),
        { status: 200 },
      )
      const transport = fakeFetch(() => stalled)
      const api = apiWith(transport.fetchImpl, { deadlineMs: 4_000 })
      const rejected = expect(
        api.getUpdates({ limit: 10 }),
      ).rejects.toBeInstanceOf(TelegramTransportError)
      await vi.advanceTimersByTimeAsync(4_000)
      await rejected
    } finally {
      vi.useRealTimers()
    }
  })

  it("never issues a second request after a deadline", async () => {
    vi.useFakeTimers()
    try {
      const transport = fakeFetch(
        () => new Promise<Response>(() => undefined) as unknown as Response,
      )
      const api = apiWith(transport.fetchImpl, {
        longPollTimeoutSeconds: 1,
        deadlineMs: 3_000,
      })
      const rejected = expect(
        api.getUpdates({ limit: 10 }),
      ).rejects.toBeInstanceOf(TelegramTransportError)
      await vi.advanceTimersByTimeAsync(3_000)
      await rejected
      expect(transport.calls).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("sendMessage", () => {
  it("rejects delivery on HTTP failure even if its envelope says ok", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(502, { ok: true, result: { message_id: 1 } }),
    )
    await expect(
      apiWith(transport.fetchImpl).sendMessage({ chatId: "7", text: "x" }),
    ).rejects.toMatchObject({ mode: "temporary" })
  })

  it.each([undefined, { message_id: "1" }])(
    "rejects a success envelope without a valid message receipt (%j)",
    async (result) => {
      const transport = fakeFetch(() => jsonResponse(200, { ok: true, result }))
      await expect(
        apiWith(transport.fetchImpl).sendMessage({ chatId: "7", text: "x" }),
      ).rejects.toBeInstanceOf(TelegramTransportError)
    },
  )

  it("POSTs the prepared text with MarkdownV2 and no link preview", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(200, {
        ok: true,
        result: {
          message_id: 9,
          chat: { id: 123, type: "private" },
          text: "olá",
        },
      }),
    )
    await expect(
      apiWith(transport.fetchImpl).sendMessage({
        chatId: "123",
        text: "olá \\*mundo\\*",
      }),
    ).resolves.toBeUndefined()
    const call = transport.calls[0]
    expect(call.url).toBe(`${BASE}/sendMessage`)
    expect(JSON.parse(call.init.body as string)).toEqual({
      chat_id: 123,
      text: "olá \\*mundo\\*",
      parse_mode: "MarkdownV2",
      link_preview_options: { is_disabled: true },
    })
  })

  it("accepts a chat id exactly at 52 bits and sends it losslessly", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(200, { ok: true, result: { message_id: 1 } }),
    )
    await apiWith(transport.fetchImpl).sendMessage({
      chatId: "4503599627370496",
      text: "x",
    })
    expect(JSON.parse(transport.calls[0].init.body as string).chat_id).toBe(
      4503599627370496,
    )
  })

  it.each([
    ["empty", ""],
    ["zero", "0"],
    ["negative", "-5"],
    ["leading zero", "007"],
    ["non decimal", "12a"],
    ["over 52 bits", "4503599627370497"],
  ])("refuses chat id %s before any request", async (_label, chatId) => {
    const transport = fakeFetch(() => okPage([]))
    await expect(
      apiWith(transport.fetchImpl).sendMessage({ chatId, text: "x" }),
    ).rejects.toBeInstanceOf(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })

  it.each([
    ["empty text", ""],
    ["over the 4096 contract", "x".repeat(4097)],
  ])("refuses %s before any request", async (_label, text) => {
    const transport = fakeFetch(() => okPage([]))
    await expect(
      apiWith(transport.fetchImpl).sendMessage({ chatId: "7", text }),
    ).rejects.toBeInstanceOf(TelegramInputError)
    expect(transport.calls).toHaveLength(0)
  })

  it("accepts exactly 4096 characters", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(200, { ok: true, result: { message_id: 1 } }),
    )
    await apiWith(transport.fetchImpl).sendMessage({
      chatId: "7",
      text: "x".repeat(4096),
    })
    expect(
      JSON.parse(transport.calls[0].init.body as string).text,
    ).toHaveLength(4096)
  })

  it("never echoes the chat id or the token from a refusal", async () => {
    const transport = fakeFetch(() =>
      jsonResponse(400, {
        ok: false,
        error_code: 400,
        description: `Bad Request: chat id 987654321 not found https://leak.example/${TOKEN}`,
      }),
    )
    const failure = (await apiWith(transport.fetchImpl)
      .sendMessage({ chatId: "987654321", text: "x" })
      .catch((error: unknown) => error)) as TelegramRejectedError
    expect(failure).toBeInstanceOf(TelegramRejectedError)
    expect(failure.message).not.toContain("987654321")
    expect(failure.message).not.toContain(TOKEN)
  })
})
