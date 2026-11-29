import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import { otpSendThrottle } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { FAKE_TRANSCRIPT } from "./fake-fetch"
import { CAPACITY_ERROR_CODE } from "./provider"
import {
  audioTypeSupported,
  claimTranscriptionSlot,
  DEFAULT_TRANSCRIPTION_MODEL,
  MAX_TRANSCRIPTION_BYTES,
  resolveTranscriptionConfig,
  TRANSCRIPTIONS_PER_HOUR,
  transcribeAudio,
  transcriptionClaimKey,
  utcHour,
} from "./transcribe"
import { handleAiTranscribeRequest } from "./transcribe-http"

const baseEnv = {
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
} as const

const fakeEnv: AppEnv = {
  ...baseEnv,
  AI_API_KEY: "fake-provider-key-not-a-secret-in-tests",
  AI_PROVIDER: "fake",
} as AppEnv

const disabledEnv: AppEnv = { ...baseEnv } as AppEnv

function audioRequest(
  bytes: Uint8Array,
  contentType = "audio/webm;codecs=opus",
) {
  return new Request("http://localhost:3000/ai/transcribe", {
    body: bytes.buffer as ArrayBuffer,
    headers: { "content-type": contentType },
    method: "POST",
  })
}

describe("audioTypeSupported", () => {
  test("accepts only webm/ogg, with or without codec parameters", () => {
    for (const type of [
      "audio/webm",
      "audio/webm;codecs=opus",
      "audio/ogg",
      "audio/ogg;codecs=opus",
    ]) {
      expect(audioTypeSupported(type), type).toBe(true)
    }
  })

  test("refuses everything else, including wav, mpeg, empty and text", () => {
    for (const type of [
      "",
      "audio/flac",
      "audio/mp4",
      "audio/mpeg",
      "audio/wav",
      "video/webm",
      "application/json",
    ]) {
      expect(audioTypeSupported(type), type).toBe(false)
    }
  })
})

describe("claimTranscriptionSlot", () => {
  test("allows TRANSCRIPTIONS_PER_HOUR claims and refuses the next one", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = Date.parse("2026-10-03T12:00:00.000Z")

    const results = await Promise.all(
      Array.from({ length: TRANSCRIPTIONS_PER_HOUR + 5 }, () =>
        claimTranscriptionSlot(db, owner.userId, now),
      ),
    )
    expect(results.filter((claim) => claim.allowed)).toHaveLength(
      TRANSCRIPTIONS_PER_HOUR,
    )

    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, transcriptionClaimKey(owner.userId)))
    expect(row).toMatchObject({
      day: utcHour(now),
      dayCount: TRANSCRIPTIONS_PER_HOUR,
    })
  })

  test("resets the counter when the UTC hour rolls over", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const hourStart = Date.parse("2026-10-03T12:00:00.000Z")
    const later = hourStart + 3600_000

    for (let i = 0; i < TRANSCRIPTIONS_PER_HOUR; i += 1) {
      await claimTranscriptionSlot(db, owner.userId, hourStart)
    }
    expect(await claimTranscriptionSlot(db, owner.userId, hourStart)).toEqual({
      allowed: false,
    })
    expect(await claimTranscriptionSlot(db, owner.userId, later)).toEqual({
      allowed: true,
    })

    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, transcriptionClaimKey(owner.userId)))
    expect(row).toMatchObject({ day: utcHour(later), dayCount: 1 })
  })

  test("prunes rows older than two days", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = Date.parse("2026-10-03T12:00:00.000Z")
    await db.insert(otpSendThrottle).values({
      day: utcHour(now - 3 * 24 * 3600_000),
      dayCount: 1,
      email: "stale@example.com",
      lastSentAt: now - 3 * 24 * 3600_000,
    })

    await claimTranscriptionSlot(db, owner.userId, now)
    const rows = await db.select().from(otpSendThrottle)
    expect(rows.map((row) => row.email)).not.toContain("stale@example.com")
  })
})

describe("transcribeAudio", () => {
  test("returns the deterministic fake transcript on the fake provider", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const result = await transcribeAudio({
      actor: owner.actor,
      audio: new Uint8Array([1]),
      contentType: "audio/webm",
      db,
      env: fakeEnv,
      now: new Date("2026-10-03T12:00:00.000Z"),
    })
    expect(result).toEqual({ text: FAKE_TRANSCRIPT })
  })

  test("uses AI_TRANSCRIPTION_MODEL as the model and the chat key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let seenModel: unknown
    let seenAuth: string | null = null
    const fetchImpl: typeof fetch = async (_input, init) => {
      const form = init?.body as FormData
      seenModel = form.get("model")
      seenAuth =
        (init?.headers as { Authorization?: string } | undefined)
          ?.Authorization ?? null
      return Response.json({ text: "ok", model: "m" })
    }
    const env: AppEnv = {
      ...baseEnv,
      AI_API_KEY: "super-secret-transcribe-key-xyz",
      AI_PROVIDER: "fake",
      ENV: "local",
      AI_TRANSCRIPTION_MODEL: "custom-model-v9",
    } as AppEnv
    const result = await transcribeAudio({
      actor: owner.actor,
      audio: new Uint8Array([1]),
      contentType: "audio/webm",
      db,
      env,
      fetchImpl,
      now: new Date("2026-10-03T12:00:00.000Z"),
    })
    expect(result).toEqual({ text: "ok" })
    expect(seenModel).toBe("custom-model-v9")
    // Local ENV with a real provider state off: fake → no Authorization.
    expect(seenAuth).toBeNull()
  })

  test("the default model is the Parakeet small one", () => {
    expect(DEFAULT_TRANSCRIPTION_MODEL).toBe("parakeet-tdt-0.6b-v3")
  })

  test("refuses an unsupported content type and an empty upload", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (const input of [
      { audio: new Uint8Array([1]), contentType: "video/mp4" },
      { audio: new Uint8Array([]), contentType: "audio/webm" },
    ]) {
      await expect(
        transcribeAudio({
          actor: owner.actor,
          audio: input.audio,
          contentType: input.contentType,
          db,
          env: fakeEnv,
        }),
      ).rejects.toMatchObject({
        key: "errors.ai.audioTypeUnsupported",
        status: 400,
      })
    }
  })

  test("refuses an upload above the 2 MiB cap", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const tooLarge = new Uint8Array(MAX_TRANSCRIPTION_BYTES + 1)
    await expect(
      transcribeAudio({
        actor: owner.actor,
        audio: tooLarge,
        contentType: "audio/webm",
        db,
        env: fakeEnv,
      }),
    ).rejects.toMatchObject({
      key: "errors.ai.audioTooLarge",
      status: 413,
    })
  })

  test("refuses with notConfigured when the provider is disabled", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      transcribeAudio({
        actor: owner.actor,
        audio: new Uint8Array([1]),
        contentType: "audio/webm",
        db,
        env: disabledEnv,
      }),
    ).rejects.toMatchObject({
      key: "errors.ai.notConfigured",
      status: 503,
    })
  })

  test("maps a 503 llm_capacity body to errors.ai.capacity", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        { error: { code: "llm_capacity", message: "queue full" } },
        { status: 503 },
      )
    await expect(
      transcribeAudio({
        actor: owner.actor,
        audio: new Uint8Array([1]),
        contentType: "audio/webm",
        db,
        env: fakeEnv,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ key: "errors.ai.capacity", status: 503 })
  })

  test("a 503 capacity log carries only the allow-listed code, never the body", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // swallow
    })
    // The 503 body can echo the request; a token-like string that the
    // sanitizer does NOT know (it is not a configured secret) must still
    // never reach the log.
    const echoedBody =
      '{"error":{"code":"llm_capacity","message":"echo Bearer echo-body-token-xyz"}}'
    const fetchImpl: typeof fetch = async () =>
      new Response(echoedBody, {
        headers: { "content-type": "application/json" },
        status: 503,
      })
    try {
      await expect(
        transcribeAudio({
          actor: owner.actor,
          audio: new Uint8Array([1]),
          contentType: "audio/webm",
          db,
          env: fakeEnv,
          fetchImpl,
        }),
      ).rejects.toMatchObject({ key: "errors.ai.capacity", status: 503 })
      const logs = consoleError.mock.calls
        .map((call) => String(call[0]))
        .join("\n")
      // The designed allow-listed code is logged…
      expect(logs).toContain(CAPACITY_ERROR_CODE)
      // …but the body never does.
      expect(logs).not.toContain("echo-body-token-xyz")
      expect(logs).not.toContain("message")
    } finally {
      consoleError.mockRestore()
    }
  })

  test("accepts only the webm/ogg base types; wav and mpeg are refused", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // The contract is the recording path: the server no longer parses the
    // container for a duration, so the accepted types are exactly the
    // recorder's.
    for (const type of ["audio/wav", "audio/mpeg"]) {
      await expect(
        transcribeAudio({
          actor: owner.actor,
          audio: new Uint8Array([1]),
          contentType: type,
          db,
          env: fakeEnv,
        }),
      ).rejects.toMatchObject({
        key: "errors.ai.audioTypeUnsupported",
        status: 400,
      })
    }
    const ok = await transcribeAudio({
      actor: owner.actor,
      audio: new Uint8Array([1]),
      contentType: "audio/webm;codecs=opus",
      db,
      env: fakeEnv,
    })
    expect(ok.text).toBe(FAKE_TRANSCRIPT)
  })

  test("a body that stalls after the headers still trips the deadline", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const stalledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        // Enqueues nothing: the body read hangs until the abort.
        bodyController = controller
      },
    })
    // What a real fetch does when its signal fires mid-body: the
    // in-flight consumption rejects with the abort reason.
    const fetchImpl: typeof fetch = (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          bodyController?.error(init?.signal?.reason ?? new Error("aborted"))
        },
        { once: true },
      )
      return Promise.resolve(
        new Response(stalledBody, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
    }
    await expect(
      transcribeAudio({
        actor: owner.actor,
        audio: new Uint8Array([1]),
        contentType: "audio/webm",
        db,
        env: fakeEnv,
        fetchImpl,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({
      key: "errors.ai.providerFailed",
      status: 502,
    })
  })

  test("a client abort after the headers answers the aborted error", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const controller = new AbortController()
    let bodyController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const stalledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        // Enqueues nothing: the body read hangs until the abort.
        bodyController = controller
      },
    })
    const fetchImpl: typeof fetch = (_input, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => {
          bodyController?.error(init?.signal?.reason ?? new Error("aborted"))
        },
        { once: true },
      )
      return Promise.resolve(
        new Response(stalledBody, {
          headers: { "content-type": "application/json" },
          status: 200,
        }),
      )
    }
    const pending = transcribeAudio({
      actor: owner.actor,
      audio: new Uint8Array([1]),
      contentType: "audio/webm",
      db,
      env: fakeEnv,
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 60_000,
    })
    setTimeout(() => controller.abort(), 20)
    await expect(pending).rejects.toMatchObject({ status: 408 })
  })

  test("maps provider failures to providerFailed and never logs the key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {
      // swallow
    })
    const fetchImpl: typeof fetch = async () =>
      new Response("boom", { status: 500 })
    try {
      await expect(
        transcribeAudio({
          actor: owner.actor,
          audio: new Uint8Array([1]),
          contentType: "audio/webm",
          db,
          env: {
            ...fakeEnv,
            AI_API_KEY: "super-secret-transcribe-key-xyz",
          } as AppEnv,
          fetchImpl,
        }),
      ).rejects.toMatchObject({
        key: "errors.ai.providerFailed",
        status: 502,
      })
      const logs = consoleError.mock.calls
        .map((call) => String(call[0]))
        .join("\n")
      expect(logs).not.toContain("super-secret-transcribe-key-xyz")
    } finally {
      consoleError.mockRestore()
    }
  })

  test("a 200 non-JSON body never reaches the logs (sentinel)", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sentinel = "private-t160532 spoken text"
    const spies = (["error", "warn", "info", "log"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    )
    // A non-JSON 200: the body read fails at the JSON parse, and on this
    // runtime the parse error message carries the body text — the log path
    // must not publish it.
    const fetchImpl: typeof fetch = async () =>
      new Response(`${sentinel} this is not json`, {
        headers: { "content-type": "application/json" },
        status: 200,
      })
    try {
      await expect(
        transcribeAudio({
          actor: owner.actor,
          audio: new Uint8Array([1]),
          contentType: "audio/webm",
          db,
          env: fakeEnv,
          fetchImpl,
        }),
      ).rejects.toMatchObject({
        key: "errors.ai.providerFailed",
        status: 502,
      })
      const logs = spies
        .flatMap((spy) => spy.mock.calls)
        .map((call) => String(call[0]))
        .join("\n")
      expect(logs).not.toContain(sentinel)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })

  test("times out at the injected deadline", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        )
      })
    await expect(
      transcribeAudio({
        actor: owner.actor,
        audio: new Uint8Array([1]),
        contentType: "audio/webm",
        db,
        env: fakeEnv,
        fetchImpl,
        timeoutMs: 30,
      }),
    ).rejects.toMatchObject({
      key: "errors.ai.providerFailed",
      status: 502,
    })
  })

  test("a client abort answers the aborted error", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const controller = new AbortController()
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        )
      })
    const pending = transcribeAudio({
      actor: owner.actor,
      audio: new Uint8Array([1]),
      contentType: "audio/webm",
      db,
      env: fakeEnv,
      fetchImpl,
      signal: controller.signal,
      timeoutMs: 60_000,
    })
    setTimeout(() => controller.abort(), 20)
    await expect(pending).rejects.toMatchObject({ status: 408 })
  })

  test("a second claim in the same hour is counted", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-10-03T12:00:00.000Z")
    for (let i = 0; i < 2; i += 1) {
      await transcribeAudio({
        actor: owner.actor,
        audio: new Uint8Array([1]),
        contentType: "audio/webm",
        db,
        env: fakeEnv,
        now,
      })
    }
    const [row] = await db
      .select()
      .from(otpSendThrottle)
      .where(eq(otpSendThrottle.email, transcriptionClaimKey(owner.userId)))
    expect(row).toMatchObject({ dayCount: 2 })
  })
})

describe("POST /ai/transcribe HTTP handler", () => {
  const dependencies = (
    db: ReturnType<typeof createMemoryDb>,
    actor: WorkspaceActor | null,
  ) => ({
    db,
    env: fakeEnv,
    resolveActor: async () => actor,
  })

  test("returns 401 without an authenticated workspace actor", async () => {
    const db = createMemoryDb()
    const response = await handleAiTranscribeRequest(
      audioRequest(new Uint8Array([1])),
      {
        ...dependencies(db, null),
      },
    )
    expect(response.status).toBe(401)
  })

  test("returns 403 for an untrusted Origin", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const hostile = new Request("http://localhost:3000/ai/transcribe", {
      body: new Uint8Array([1]).buffer as ArrayBuffer,
      headers: {
        "content-type": "audio/webm",
        origin: "https://untrusted.example",
      },
      method: "POST",
    })
    const forbidden = await handleAiTranscribeRequest(hostile, {
      ...dependencies(db, owner.actor),
    })
    expect(forbidden.status).toBe(403)
  })

  test("sends the Bearer key on the remote provider", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let seenAuth: string | null = null
    const fetchImpl: typeof fetch = async (_input, init) => {
      seenAuth =
        (init?.headers as { Authorization?: string } | undefined)
          ?.Authorization ?? null
      return Response.json({ text: "ok", model: "m" })
    }
    const response = await handleAiTranscribeRequest(
      audioRequest(new Uint8Array([1])),
      {
        db,
        env: {
          ...baseEnv,
          AI_API_KEY: "remote-gateway-key",
        } as AppEnv,
        fetchImpl,
        resolveActor: async () => owner.actor,
      },
    )
    expect(response.status).toBe(200)
    expect(seenAuth).toBe("Bearer remote-gateway-key")
  })

  test("answers { text } with the fake transcript", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const response = await handleAiTranscribeRequest(
      audioRequest(new Uint8Array([1])),
      dependencies(db, owner.actor),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ text: FAKE_TRANSCRIPT })
  })

  test("rejects an oversized upload with the i18n key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const huge = new Uint8Array(MAX_TRANSCRIPTION_BYTES + 1)
    const response = await handleAiTranscribeRequest(
      audioRequest(huge),
      dependencies(db, owner.actor),
    )
    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      key: "errors.ai.audioTooLarge",
    })
  })

  test("rejects an unsupported type with the i18n key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const response = await handleAiTranscribeRequest(
      audioRequest(new Uint8Array([1]), "video/mp4"),
      dependencies(db, owner.actor),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      key: "errors.ai.audioTypeUnsupported",
    })
  })

  test("refuses at the per-user hourly budget", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = Date.now()
    await db.insert(otpSendThrottle).values({
      day: utcHour(now),
      dayCount: TRANSCRIPTIONS_PER_HOUR,
      email: transcriptionClaimKey(owner.userId),
      lastSentAt: now,
    })
    const response = await handleAiTranscribeRequest(
      audioRequest(new Uint8Array([1])),
      { ...dependencies(db, owner.actor) },
    )
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      key: "errors.ai.rateLimited",
    })
  })
})

test("without a Gateway key transcription keeps the generic endpoint and key", () => {
  const env = {
    ...baseEnv,
    AI_API_KEY: "fixture-generic-key",
    AI_BASE_URL: "https://generic.invalid/v1",
    AI_CHAT_BASE_URL: "https://chat.invalid/v1",
    AI_CHAT_MODELS: "vendor/chat",
    AI_GATEWAY_API_KEY: " ",
    AI_TRANSCRIPTION_MODELS: "vendor/ignored",
  }
  expect(resolveTranscriptionConfig(env)).toEqual({
    apiKey: env.AI_API_KEY,
    baseURL: env.AI_BASE_URL,
    model: DEFAULT_TRANSCRIPTION_MODEL,
    state: "remote",
  })
  expect(resolveTranscriptionConfig({ ...env, AI_API_KEY: undefined })).toEqual(
    {
      state: "disabled",
    },
  )
})

describe("Gateway transcription", () => {
  const gatewayEnv = {
    ...baseEnv,
    AI_API_KEY: "fixture-legacy-key",
    AI_BASE_URL: "https://legacy.invalid/v1",
    AI_CHAT_BASE_URL: "https://chat.invalid/v1",
    AI_GATEWAY_API_KEY: " fixture-gateway-key ",
    AI_TRANSCRIPTION_MODEL: "legacy-model",
    ENV: "production",
    OPENCODE_CINZEL_API_KEY: "fixture-zen-key",
  }
  const defaults = [
    "openai/gpt-transcribe",
    "openai/whisper-1",
    "microsoft/mai-transcribe-2",
  ]

  function providerError(status: number, message = "provider failure") {
    return Response.json(
      { error: { message, type: "invalid_request_error" } },
      { status },
    )
  }

  async function fixture() {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const claimSlot = vi.fn(async () => ({ allowed: true }))
    return {
      claimSlot,
      input: {
        actor,
        audio: Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3),
        contentType: "audio/webm;codecs=opus",
        db,
        env: gatewayEnv,
      },
    }
  }

  test("uses the native SDK wire contract and advances on 503 then 429", async () => {
    const { claimSlot, input } = await fixture()
    const seen: string[] = []
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(String(url)).toBe(
        "https://ai-gateway.vercel.sh/v4/ai/transcription-model",
      )
      const headers = new Headers(init?.headers)
      expect(headers.get("authorization")).toBe("Bearer fixture-gateway-key")
      expect(headers.get("ai-gateway-auth-method")).toBe("api-key")
      expect(headers.get("ai-transcription-model-specification-version")).toBe(
        "4",
      )
      expect(JSON.parse(String(init?.body))).toEqual({
        audio: "GkXfow==",
        mediaType: "audio/webm",
      })
      seen.push(headers.get("ai-model-id") ?? "")
      if (seen.length === 1) return providerError(503)
      if (seen.length === 2) return providerError(429)
      return Response.json({ text: "ok" })
    }
    await expect(
      transcribeAudio(
        {
          ...input,
          env: {
            ...gatewayEnv,
            AI_TRANSCRIPTION_MODELS:
              " openai/gpt-transcribe, ,openai/gpt-transcribe, openai/whisper-1, vendor/third ",
          },
          fetchImpl,
        },
        { claimSlot },
      ),
    ).resolves.toEqual({ model: "vendor/third", text: "ok" })
    expect(seen).toEqual([...defaults.slice(0, 2), "vendor/third"])
    expect(claimSlot).toHaveBeenCalledTimes(1)
  })

  test("a blank model list uses the default chain and skips MAI for WebM bytes", async () => {
    const { claimSlot, input } = await fixture()
    const seen: Array<string | null> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen.push(new Headers(init?.headers).get("ai-model-id"))
      return providerError(503)
    }
    await expect(
      transcribeAudio(
        {
          ...input,
          env: { ...gatewayEnv, AI_TRANSCRIPTION_MODELS: " , , " },
          fetchImpl,
        },
        { claimSlot },
      ),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" })
    expect(seen).toEqual(defaults.slice(0, 2))
  })

  test.each([
    ["RIFF0000WAVE", "audio/wav"],
    ["ID3", "audio/mpeg"],
    [Uint8Array.of(0xff, 0xfb), "audio/mpeg"],
  ])("uses MAI for WAV/MP3 bytes (%s)", async (audio, mediaType) => {
    const { claimSlot, input } = await fixture()
    const seen: Array<string | null> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen.push(new Headers(init?.headers).get("ai-model-id"))
      expect(JSON.parse(String(init?.body))).toMatchObject({ mediaType })
      if (seen.length < 3) return providerError(503)
      return Response.json({ text: "ok" })
    }
    await expect(
      transcribeAudio(
        {
          ...input,
          audio:
            typeof audio === "string" ? new TextEncoder().encode(audio) : audio,
          fetchImpl,
        },
        { claimSlot },
      ),
    ).resolves.toEqual({ model: defaults[2], text: "ok" })
    expect(seen).toEqual(defaults)
  })

  test.each([
    ["ff fb (MPEG-1 Layer III)", Uint8Array.of(0xff, 0xfb)],
    ["ff fa (MPEG-1 Layer III, CRC)", Uint8Array.of(0xff, 0xfa)],
    ["ff f3 (MPEG-2 Layer III)", Uint8Array.of(0xff, 0xf3)],
    ["ff f2 (MPEG-2 Layer III)", Uint8Array.of(0xff, 0xf2)],
    ["ff e3 (MPEG-2.5 Layer III)", Uint8Array.of(0xff, 0xe3)],
    ["ff e2 (MPEG-2.5 Layer III)", Uint8Array.of(0xff, 0xe2)],
  ])("detects %s as an MP3 frame", async (_label, audio) => {
    const { claimSlot, input } = await fixture()
    const seen: Array<string | null> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen.push(new Headers(init?.headers).get("ai-model-id"))
      expect(JSON.parse(String(init?.body))).toMatchObject({
        mediaType: "audio/mpeg",
      })
      if (seen.length < 3) return providerError(503)
      return Response.json({ text: "ok" })
    }
    await expect(
      transcribeAudio({ ...input, audio, fetchImpl }, { claimSlot }),
    ).resolves.toEqual({ model: defaults[2], text: "ok" })
    expect(seen).toEqual(defaults)
  })

  test.each([
    ["ff eb (reserved version)", Uint8Array.of(0xff, 0xeb)],
    ["ff fe (Layer I)", Uint8Array.of(0xff, 0xfe)],
    ["ff fc (Layer II)", Uint8Array.of(0xff, 0xfc)],
    ["0x00 0x00 (sync absent)", Uint8Array.of(0x00, 0x00)],
    ["a lone 0xff byte", Uint8Array.of(0xff)],
  ])("refuses %s and skips MAI", async (_label, audio) => {
    const { claimSlot, input } = await fixture()
    const seen: Array<string | null> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seen.push(new Headers(init?.headers).get("ai-model-id"))
      expect(JSON.parse(String(init?.body))).toMatchObject({
        mediaType: "audio/webm",
      })
      return providerError(503)
    }
    await expect(
      transcribeAudio({ ...input, audio, fetchImpl }, { claimSlot }),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" })
    expect(seen).toEqual(defaults.slice(0, 2))
  })

  test("stops the chain on a 429 carrying code insufficient_quota with an unrecognized message", async () => {
    const { claimSlot, input } = await fixture()
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () =>
      Response.json(
        {
          error: {
            code: "insufficient_quota",
            message: "unrecognized provider rejection",
            type: "rate_limit_exceeded",
          },
        },
        { status: 429 },
      ),
    )
    await expect(
      transcribeAudio({ ...input, fetchImpl }, { claimSlot }),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("stops the chain on a 429 with a recognized message and no code", async () => {
    const { claimSlot, input } = await fixture()
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        providerError(429, "insufficient credits"),
      )
    await expect(
      transcribeAudio({ ...input, fetchImpl }, { claimSlot }),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("advances the chain on a 429 with no code and an unrecognized message", async () => {
    const { claimSlot, input } = await fixture()
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () =>
        Response.json(
          {
            error: {
              message: "unrecognized provider rejection",
              type: "rate_limit_exceeded",
            },
          },
          { status: 429 },
        ),
      )
      .mockImplementation(async () => Response.json({ text: "ok" }))
    await expect(
      transcribeAudio({ ...input, fetchImpl }, { claimSlot }),
    ).resolves.toEqual({ model: defaults[1], text: "ok" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  test.each([
    [400, "malformed request"],
    [402, "payment required"],
    [429, "insufficient credits"],
    [503, "budget exceeded"],
  ])("stops on HTTP %i with %s", async (status, message) => {
    const { claimSlot, input } = await fixture()
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => providerError(status, message))
      .mockImplementation(async () =>
        Response.json({ text: "unexpected fallback" }),
      )
    await expect(
      transcribeAudio({ ...input, fetchImpl }, { claimSlot }),
    ).rejects.toMatchObject({ code: "PROVIDER_FAILED" })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("a hung hop times out and the next hop only gets the remaining global budget", async () => {
    const { claimSlot, input } = await fixture()
    vi.useFakeTimers()
    try {
      const signals: AbortSignal[] = []
      let notifyStart = () => {}
      const started = new Promise<void>((resolve) => {
        notifyStart = resolve
      })
      const fetchImpl: typeof fetch = async (_url, init) => {
        const signal = init?.signal
        if (!signal) throw new Error("missing signal")
        signals.push(signal)
        notifyStart()
        return new Promise(() => {})
      }
      const result = transcribeAudio(
        { ...input, fetchImpl, timeoutMs: 20_000 },
        { claimSlot },
      )
      const settled = result.catch((error: unknown) => error)
      await started
      await vi.advanceTimersByTimeAsync(14_999)
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(signals[0]?.aborted).toBe(true)
      expect(signals).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(signals[1]?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await settled).toMatchObject({ code: "PROVIDER_FAILED" })
      expect(signals[1]?.aborted).toBe(true)
      expect(signals).toHaveLength(2)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test("a transport timeout from the SDK allows the next model to respond", async () => {
    const { claimSlot, input } = await fixture()
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error("transport timeout"), {
          code: "UND_ERR_HEADERS_TIMEOUT",
        })
      })
      .mockImplementationOnce(async () => Response.json({ text: "recovered" }))
    await expect(
      transcribeAudio({ ...input, fetchImpl }, { claimSlot }),
    ).resolves.toEqual({ model: defaults[1], text: "recovered" })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  test("client cancellation aborts a hung hop without starting another", async () => {
    const { claimSlot, input } = await fixture()
    const client = new AbortController()
    let notifyStart: (signal: AbortSignal) => void = () => {}
    const started = new Promise<AbortSignal>((resolve) => {
      notifyStart = resolve
    })
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (!init?.signal) throw new Error("missing signal")
      notifyStart(init.signal)
      return new Promise(() => {})
    })
    const result = transcribeAudio(
      { ...input, fetchImpl, signal: client.signal },
      { claimSlot },
    )
    const signal = await started
    client.abort()
    await expect(result).rejects.toMatchObject({ code: "ABORTED", status: 408 })
    expect(signal.aborted).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  test("HTTP returns only text and keeps SDK errors and credentials out of logs and errors", async () => {
    const { input } = await fixture()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const dependencies = {
        db: input.db,
        env: gatewayEnv,
        resolveActor: async () => input.actor,
      }
      const ok = await handleAiTranscribeRequest(audioRequest(input.audio), {
        ...dependencies,
        fetchImpl: async () => Response.json({ text: "ok" }),
      })
      expect(await ok.json()).toEqual({ text: "ok" })
      const rejected = await handleAiTranscribeRequest(
        audioRequest(input.audio),
        {
          ...dependencies,
          fetchImpl: async () =>
            providerError(400, gatewayEnv.AI_GATEWAY_API_KEY),
        },
      )
      expect(rejected.status).toBe(502)
      expect(await rejected.json()).toEqual({
        code: "PROVIDER_FAILED",
        key: "errors.ai.providerFailed",
      })
      expect(consoleError).toHaveBeenCalled()
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
        gatewayEnv.AI_GATEWAY_API_KEY.trim(),
      )
    } finally {
      consoleError.mockRestore()
    }
  })
})
