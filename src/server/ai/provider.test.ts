import { chat, toolDefinition } from "@tanstack/ai"
import { describe, expect, test, vi } from "vitest"
import { z } from "zod"
import { getEnv } from "@/server/env"
import { AppError } from "@/server/errors"
import { fakeAiFetch } from "./fake-fetch"
import {
  aiSecretKeys,
  CAPACITY_ERROR_CODE,
  CAPACITY_ERROR_KEY,
  createSafeAiLogger,
  createTextAdapter,
  isCapacityError,
  isCapacityErrorPayload,
  redactConfiguredSecrets,
  resolveAiApiKey,
  resolveAiConfig,
  resolveEmbeddingsConfig,
  withholdToolArgsSample,
} from "./provider"

const prompt =
  "Draft the service contract\nInclude request and response behavior."

describe("resolveAiConfig", () => {
  // Mutation captured: changing the production defaults or state precedence
  // changes these values and fails the provider configuration contract.
  test("resolves fake, remote, and disabled states with the gateway defaults", () => {
    expect(resolveAiConfig({ ENV: "local" })).toEqual({
      api: "responses",
      baseURL: "https://opencode.ai/zen/v1",
      model: "gpt-6-luna",
      state: "fake",
    })
    expect(
      resolveAiConfig({
        ENV: "production",
        OPENCODE_CINZEL_API_KEY: " zen-key ",
      }),
    ).toEqual({
      api: "responses",
      apiKey: "zen-key",
      baseURL: "https://opencode.ai/zen/v1",
      model: "gpt-6-luna",
      state: "remote",
    })
    expect(resolveAiConfig({ ENV: "production" })).toEqual({
      api: "responses",
      baseURL: "https://opencode.ai/zen/v1",
      model: "gpt-6-luna",
      state: "disabled",
    })
  })

  // Mutation captured: dropping the fallback would break the generic
  // gateway path that self-hosted workers still use.
  test("prefers the generic AI_API_KEY and keeps OPENCODE_CINZEL_API_KEY as fallback", () => {
    expect(resolveAiApiKey({ ENV: "production", AI_API_KEY: "gateway" })).toBe(
      "gateway",
    )
    expect(
      resolveAiApiKey({
        ENV: "production",
        AI_API_KEY: "gateway",
        OPENCODE_CINZEL_API_KEY: "zen",
      }),
    ).toBe("gateway")
    expect(
      resolveAiApiKey({
        ENV: "production",
        OPENCODE_CINZEL_API_KEY: "zen",
      }),
    ).toBe("zen")
    // Whitespace-only values are absent, not keys.
    expect(
      resolveAiApiKey({ ENV: "production", AI_API_KEY: "   " }),
    ).toBeUndefined()
    expect(resolveAiConfig({ ENV: "production", AI_API_KEY: "   " })).toEqual(
      expect.objectContaining({ state: "disabled" }),
    )
  })

  test("resolves the embeddings endpoint on the chat provider", () => {
    expect(
      resolveEmbeddingsConfig({
        ENV: "production",
        AI_API_KEY: "gateway",
        AI_BASE_URL: "https://llm.example.invalid/v1",
      }),
    ).toEqual({
      apiKey: "gateway",
      baseURL: "https://llm.example.invalid/v1",
      dimensions: 256,
      fake: false,
      gateway: false,
      model: "embeddinggemma-300m",
    })
    expect(resolveEmbeddingsConfig({ ENV: "production" })).toBeNull()
    expect(
      resolveEmbeddingsConfig({
        ENV: "test",
        AI_API_KEY: "gateway",
        AI_EMBEDDINGS_MODEL: "custom-embed",
        AI_EMBEDDINGS_DIMENSIONS: "512",
      }),
    ).toMatchObject({ dimensions: 512, model: "custom-embed" })
    expect(() =>
      resolveEmbeddingsConfig({
        ENV: "production",
        AI_API_KEY: "gateway",
        AI_EMBEDDINGS_DIMENSIONS: "0",
      }),
    ).toThrow("invalid AI_EMBEDDINGS_DIMENSIONS")
    expect(() =>
      resolveEmbeddingsConfig({
        ENV: "production",
        AI_API_KEY: "gateway",
        AI_EMBEDDINGS_DIMENSIONS: "abc",
      }),
    ).toThrow("invalid AI_EMBEDDINGS_DIMENSIONS")
  })

  // Mutation captured: allowing fake in production violates the provider gate.
  test("accepts fake only in local and test environments", () => {
    expect(resolveAiConfig({ ENV: "local", AI_PROVIDER: "fake" }).state).toBe(
      "fake",
    )
    expect(resolveAiConfig({ ENV: "test", AI_PROVIDER: "fake" }).state).toBe(
      "fake",
    )
    expect(() =>
      resolveAiConfig({ ENV: "production", AI_PROVIDER: "fake" }),
    ).toThrow("invalid AI_PROVIDER")
    expect(() =>
      resolveAiConfig({ ENV: "local", AI_PROVIDER: "other" }),
    ).toThrow("invalid AI_PROVIDER")
  })

  // Mutation captured: removing AI_API validation accepts an unsupported API.
  test("validates AI_API and allows the Chat Completions override", () => {
    expect(
      resolveAiConfig({ ENV: "local", AI_API: "chat-completions" }).api,
    ).toBe("chat-completions")
    expect(() => resolveAiConfig({ ENV: "local", AI_API: "invalid" })).toThrow(
      "invalid AI_API",
    )
  })

  // Mutation captured: returning an adapter for disabled state skips the 503.
  test("throws the configured AppError when AI is disabled", () => {
    const config = resolveAiConfig({ ENV: "production" })
    try {
      createTextAdapter(config, { sessionId: "session-test" })
      throw new Error("expected a not-configured error")
    } catch (error) {
      expect(error).toBeInstanceOf(AppError)
      expect(error).toMatchObject({
        key: "errors.ai.notConfigured",
        status: 503,
      })
    }
  })
})

describe("createTextAdapter with fakeAiFetch", () => {
  // Mutation captured: skipping the tool turn or losing the prompt-derived
  // title makes the real TanStack chat contract fail in either API format.
  test.each(["responses", "chat-completions"] as const)(
    "executes a proposed artifact and streams final text with %s",
    async (api) => {
      let proposedTitle = ""
      const proposeArtifact = toolDefinition({
        name: "propose_artifact",
        description: "Propose a document draft.",
        inputSchema: z.object({
          bodyMarkdown: z.string(),
          kind: z.literal("spec"),
          title: z.string(),
        }),
      }).server(async ({ title }) => {
        proposedTitle = title
        return { accepted: true }
      })

      const config = resolveAiConfig({
        ENV: "test",
        AI_API: api,
        AI_PROVIDER: "fake",
      })
      const chunks: unknown[] = []
      const stream = chat({
        adapter: createTextAdapter(config, { sessionId: "session-test" }),
        messages: [{ role: "user", content: prompt }],
        tools: [proposeArtifact],
      })
      for await (const chunk of stream) chunks.push(chunk)

      expect(proposedTitle).toBe("Draft the service contract")
      expect(JSON.stringify(chunks)).toContain("Rascunho pronto para revisão.")
    },
  )

  // Mutation captured: omitting Zen headers or the Responses API path breaks
  // the OpenCode request contract even when the provider accepts the key.
  test("sends Zen session headers through the configured adapter", async () => {
    const requests: Request[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init)
      requests.push(request)
      return fakeAiFetch(request)
    }
    const adapter = createTextAdapter(
      resolveAiConfig({
        ENV: "production",
        OPENCODE_CINZEL_API_KEY: "zen-key",
      }),
      { fetchImpl, sessionId: "session-123" },
    )
    const stream = chat({
      adapter,
      messages: [{ role: "user", content: prompt }],
    })
    for await (const chunk of stream) {
      void chunk
    }

    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe("https://opencode.ai/zen/v1/responses")
    expect(requests[0]?.headers.get("authorization")).toBe("Bearer zen-key")
    expect(requests[0]?.headers.get("x-opencode-session")).toBe("session-123")
    // The conversation id is the stable prefix-cache key per run/session.
    expect(requests[0]?.headers.get("x-conversation-id")).toBe("session-123")
    expect(requests[0]?.headers.get("user-agent")).toContain("cinzel")
  })
})

describe("capacity error classification", () => {
  // The gateway reports `llm_capacity` both as a 503 before admission and
  // inside an admitted SSE stream (HTTP 200); both must map to the same key.
  test("recognizes the gateway code through the error chain", () => {
    const apiError = Object.assign(new Error("503 llm capacity exhausted"), {
      code: CAPACITY_ERROR_CODE,
      status: 503,
    })
    expect(isCapacityError(apiError)).toBe(true)
    // Wrapped one level deeper (provider SDK cause chain).
    expect(isCapacityError(new Error("outer", { cause: apiError }))).toBe(true)
    expect(isCapacityError({ error: apiError })).toBe(true)
    // A different 503 code is not capacity.
    const other = Object.assign(new Error("503 something else"), {
      code: "other_error",
      status: 503,
    })
    expect(isCapacityError(other)).toBe(false)
    expect(isCapacityError("plain failure")).toBe(false)
    expect(isCapacityError(undefined)).toBe(false)
  })

  test("classifies the RUN_ERROR payload the adapter keeps", () => {
    expect(
      isCapacityErrorPayload(
        `${CAPACITY_ERROR_CODE}: capacity exhausted`,
        undefined,
      ),
    ).toBe(true)
    expect(isCapacityErrorPayload("other failure", CAPACITY_ERROR_CODE)).toBe(
      true,
    )
    expect(isCapacityErrorPayload("other failure", "503")).toBe(false)
    expect(isCapacityErrorPayload(undefined, undefined)).toBe(false)
  })

  test("capacity and provider failures are distinct keys", () => {
    expect(CAPACITY_ERROR_KEY).toBe("errors.ai.capacity")
    expect(CAPACITY_ERROR_KEY).not.toBe("errors.ai.providerFailed")
  })
})

describe("provider log sanitization", () => {
  // Mutation captured: an opaque gateway key echoed in a 401 body would
  // reach the log verbatim without the exact-value removal.
  test("redactConfiguredSecrets replaces the exact configured values only", () => {
    expect(
      redactConfiguredSecrets("key opaque-gateway-key-12345 end", {
        AI_API_KEY: "opaque-gateway-key-12345",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      }),
    ).toBe("key [redacted] end")
    // The fallback value is stripped even when the other key wins.
    expect(
      redactConfiguredSecrets("x legacy-secret-value-999", {
        AI_API_KEY: "opaque-gateway-key-12345",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: "legacy-secret-value-999",
      }),
    ).toBe("x [redacted]")
    // A short value is redacted too: the gateway accepts it, so it is a
    // secret whatever its length.
    expect(
      redactConfiguredSecrets("x ab12cd3", {
        AI_API_KEY: "ab12cd3",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      }),
    ).toBe("x [redacted]")
    // No configured key: nothing to redact, nothing rewritten.
    expect(
      redactConfiguredSecrets("x opaque-gateway-key-12345", {
        AI_API_KEY: "",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      }),
    ).toBe("x opaque-gateway-key-12345")
  })

  test("the safe adapter logger strips the key from messages and meta", () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(...args)
    })
    const logger = createSafeAiLogger({
      AI_API_KEY: "opaque-gateway-key-12345",
      ENV: "test",
      OPENCODE_CINZEL_API_KEY: undefined,
    })
    logger.error("cinzel-ai.chatStream fatal", {
      error: { message: "401 bad key opaque-gateway-key-12345" },
    })
    spy.mockRestore()
    const flat = errors.flat().map(String).join(" ")
    expect(flat).toContain("[redacted]")
    expect(flat).not.toContain("opaque-gateway-key-12345")
  })

  test("serializes the meta as JSON text even without secrets configured", () => {
    const errors: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      errors.push(...args)
    })
    const logger = createSafeAiLogger({
      AI_API_KEY: undefined,
      ENV: "test",
      OPENCODE_CINZEL_API_KEY: undefined,
    })
    logger.error("plain message", { code: "llm_capacity" })
    spy.mockRestore()
    expect(errors).toEqual(["plain message", '{"code":"llm_capacity"}'])
  })

  // Mutation captured: the SDK's default `maxRetries: 2` replays a 503
  // refusal twice more; the gateway counts every replayed attempt.
  test("a 503 llm_capacity refusal reaches the provider exactly once", async () => {
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return Response.json(
        { error: { code: CAPACITY_ERROR_CODE, message: "llm capacity" } },
        { status: 503, headers: { "retry-after": "0" } },
      )
    }
    const adapter = createTextAdapter(
      resolveAiConfig({
        AI_API: "chat-completions",
        AI_PROVIDER: "fake",
        ENV: "test",
      }),
      { fetchImpl, sessionId: "session-503" },
    )
    const chunks: unknown[] = []
    const stream = chat({
      adapter,
      messages: [{ content: prompt, role: "user" }],
    })
    for await (const chunk of stream) chunks.push(chunk)

    expect(calls).toBe(1)
    expect(JSON.stringify(chunks)).toContain("RUN_ERROR")
  })
})

test("isolates Gateway and legacy embedding credentials", () => {
  const env = {
    ENV: "production",
    AI_BASE_URL: "https://legacy.invalid/v1",
    AI_API_KEY: "fixture-legacy-provider",
    AI_GATEWAY_API_KEY: "fixture-vercel-provider",
    AI_CHAT_BASE_URL: "https://gateway.invalid/v1",
    AI_CHAT_MODELS: "vendor/chat-a,vendor/chat-b",
  }
  expect(resolveEmbeddingsConfig(env)).toMatchObject({
    apiKey: env.AI_GATEWAY_API_KEY,
    baseURL: env.AI_CHAT_BASE_URL,
    model: "openai/text-embedding-3-small",
  })
  expect(
    resolveEmbeddingsConfig({ ...env, AI_GATEWAY_API_KEY: " " }),
  ).toMatchObject({
    apiKey: env.AI_API_KEY,
    baseURL: env.AI_BASE_URL,
    model: "embeddinggemma-300m",
  })
  expect(redactConfiguredSecrets(env.AI_GATEWAY_API_KEY, env)).toBe(
    "[redacted]",
  )
})

test("uses Gateway embedding overrides and rejects invalid Gateway dimensions", () => {
  const env = {
    AI_GATEWAY_API_KEY: "fixture-vercel-provider",
    ENV: "production",
  }
  expect(
    resolveEmbeddingsConfig({
      ...env,
      AI_EMBEDDINGS_DIMENSIONS: " 64 ",
      AI_EMBEDDINGS_MODEL: " vendor/custom ",
    }),
  ).toMatchObject({
    baseURL: "https://ai-gateway.vercel.sh/v1",
    dimensions: 64,
    model: "vendor/custom",
  })
  for (const dimensions of ["0", "-1", "1.5", "bad", "9007199254740992"]) {
    expect(() =>
      resolveEmbeddingsConfig({ ...env, AI_EMBEDDINGS_DIMENSIONS: dimensions }),
    ).toThrow("invalid AI_EMBEDDINGS_DIMENSIONS")
  }
})

test("reads the runtime Gateway variables and falls back to default models for a blank list", () => {
  try {
    vi.stubEnv("APP_URL", "https://app.invalid")
    vi.stubEnv("DATABASE_URL", "file:fixture.db")
    vi.stubEnv("BETTER_AUTH_SECRET", "fixture-test-only-auth-secret")
    vi.stubEnv("ENV", "production")
    vi.stubEnv("AI_PROVIDER", "")
    vi.stubEnv("AI_API", "responses")
    vi.stubEnv("AUTH_SIGNUP", "")
    vi.stubEnv("AI_GATEWAY_API_KEY", "fixture-gateway-key")
    vi.stubEnv("AI_CHAT_MODELS", " , , ")
    vi.stubEnv("AI_CHAT_BASE_URL", " https://override.invalid/v1 ")
    expect(resolveAiConfig(getEnv())).toEqual({
      api: "chat-completions",
      apiKey: "fixture-gateway-key",
      baseURL: "https://override.invalid/v1",
      model: "anthropic/claude-haiku-5.5",
      models: [
        "anthropic/claude-haiku-5.5",
        "openai/gpt-6-luna",
        "deepseek/deepseek-v4.1-flash",
      ],
      state: "remote",
    })
    vi.stubEnv("ENV", "local")
    vi.stubEnv("AI_PROVIDER", "fake")
    expect(resolveAiConfig(getEnv())).toMatchObject({
      api: "responses",
      state: "fake",
    })
  } finally {
    vi.unstubAllEnvs()
  }
})

test("redacts the Gateway key before encoding nested logger metadata", () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const key = 'fixture-gateway-"key"'
    const logger = createSafeAiLogger({ ENV: "test", AI_GATEWAY_API_KEY: key })
    logger.error(`provider echoed ${key}`, {
      error: { message: `bad key ${key}` },
    })
    expect(spy.mock.calls).toEqual([
      [
        "provider echoed [redacted]",
        '{"error":{"message":"bad key [redacted]"}}',
      ],
    ])
  } finally {
    spy.mockRestore()
  }
})

describe("aiSecretKeys", () => {
  test("keeps configured keys of eight characters or more, longest first", () => {
    expect(
      aiSecretKeys({
        AI_GATEWAY_API_KEY: "fixture-gateway-key-12345",
        AI_API_KEY: "short",
        OPENCODE_CINZEL_API_KEY: "legacy-secret-value-999",
        ENV: "test",
      }),
    ).toEqual(["fixture-gateway-key-12345", "legacy-secret-value-999"])
  })

  test("returns an empty list when no key is configured", () => {
    expect(aiSecretKeys({ ENV: "test" })).toEqual([])
  })
})

describe("safe logger diagnostics", () => {
  test("caps the message and meta at 2,000 characters with CR and LF escaped", () => {
    const logs: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      logs.push(...args)
    })
    try {
      const logger = createSafeAiLogger({
        AI_API_KEY: "opaque-gateway-key-12345",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      })
      logger.error(
        `provider echoed opaque-gateway-key-12345\n${"x".repeat(20_000)}`,
        {
          detail: `a\nmuch longer meta\n${"b".repeat(20_000)}`,
        },
      )
      const flat = logs.flat().map(String)
      expect(flat.length).toBeGreaterThan(0)
      for (const line of flat) {
        expect(line.length).toBeLessThanOrEqual(2_000)
        expect(line).not.toContain("\r")
        expect(line).not.toContain("\n")
      }
      expect(flat.join(" ")).toContain("[redacted]")
      expect(flat.join(" ")).not.toContain("opaque-gateway-key-12345")
    } finally {
      spy.mockRestore()
    }
  })

  test("caps the clean message even without secrets configured", () => {
    const logs: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      logs.push(...args)
    })
    try {
      const logger = createSafeAiLogger({
        AI_API_KEY: undefined,
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      })
      logger.error(`line one\n${"y".repeat(20_000)}`)
      const flat = logs.flat().map(String)
      expect(flat[0]?.length).toBeLessThanOrEqual(2_000)
      expect(flat[0]).not.toContain("\r")
      expect(flat[0]).not.toContain("\n")
    } finally {
      spy.mockRestore()
    }
  })

  test("caps and escapes the meta even without secrets configured", () => {
    const logs: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      logs.push(...args)
    })
    try {
      const logger = createSafeAiLogger({
        AI_API_KEY: undefined,
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      })
      logger.error("plain message", {
        detail: `a\nmuch longer meta\n${"b".repeat(20_000)}`,
      })
      const flat = logs.flat().map(String)
      expect(flat[0]).toBe("plain message")
      expect(flat[1]).toContain("detail")
      expect(flat[1]).not.toContain("\r")
      expect(flat[1]).not.toContain("\n")
      for (const line of flat) {
        expect(line.length).toBeLessThanOrEqual(2_000)
      }
    } finally {
      spy.mockRestore()
    }
  })

  test("a tool-argument parse failure keeps its identity and crosses without the provider sample", () => {
    const logs: unknown[] = []
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => {
      logs.push(...args)
    })
    try {
      const logger = createSafeAiLogger({
        AI_API_KEY: "opaque-gateway-key-12345",
        ENV: "test",
        OPENCODE_CINZEL_API_KEY: undefined,
      })
      // The shape the adapter logs for malformed streamed tool arguments:
      // the message names the failure and source, the sample rides meta.
      logger.error(
        "cinzel-ai.processStreamChunks tool-args JSON parse failed",
        {
          error: {
            message: "Unterminated string in JSON at position 73",
          },
          rawArguments:
            '{"title":"Prepare the migration plan","bodyMarkdown":"secret opaque-gatew',
          source: "cinzel-ai.processStreamChunks",
          toolCallId: "call_A",
          toolName: "propose_artifact",
        },
      )
      const flat = logs.flat().map(String).join(" ")
      // The failure and its source stay identifiable, the call ids stay.
      expect(flat).toContain("tool-args JSON parse failed")
      expect(flat).toContain("sample=withheld")
      expect(flat).toContain("cinzel-ai.processStreamChunks")
      expect(flat).toContain("call_A")
      expect(flat).toContain("propose_artifact")
      // The provider sample is nowhere in the line.
      expect(flat).not.toContain("Prepare the migration plan")
      expect(flat).not.toContain("bodyMarkdown")
    } finally {
      spy.mockRestore()
    }
  })

  test("a thrown tool-argument parse failure logs the identified diagnostic, not the sample", () => {
    expect(
      withholdToolArgsSample(
        'Failed to parse tool arguments as JSON: {"title":"Prepare the migration plan"}',
      ),
    ).toBe(
      "cinzel-ai.chatStream tool-args JSON parse failed source=adapter sample=withheld",
    )
    expect(withholdToolArgsSample("401 bad key")).toBe("401 bad key")
  })
})
