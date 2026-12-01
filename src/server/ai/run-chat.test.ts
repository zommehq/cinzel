import { eq } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import { getAgentRun } from "@/server/commands/agent-run"
import { createSkill } from "@/server/commands/skill"
import { agentDraft, agentRun, agentRunEvent, team } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { runAgentChat, withHeartbeat } from "./run-chat"

const env = (api: "responses" | "chat-completions" = "responses") => ({
  AI_API: api,
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** The text the client actually renders: the concatenated TEXT_MESSAGE_CONTENT deltas. */
function visibleText(body: string): string {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      try {
        return JSON.parse(line.slice("data: ".length)) as {
          type?: string
          delta?: unknown
        }
      } catch {
        return null
      }
    })
    .filter(
      (event): event is { type?: string; delta?: unknown } => event !== null,
    )
    .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
    .map((event) => (typeof event.delta === "string" ? event.delta : ""))
    .join("")
}

describe("runAgentChat", () => {
  test.each(["responses", "chat-completions"] as const)(
    "completes a fake run and stores its draft and skill for %s",
    async (api) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      await createSkill(db, owner.actor, {
        bodyMarkdown: "Use concise acceptance criteria.",
        description: "",
        name: `Skill ${api}`,
        scope: "workspace",
      })

      const result = await runAgentChat({
        actor: owner.actor,
        db,
        env: env(api),
        input: {
          contextType: "none",
          locale: "pt-BR",
          prompt: "Write a delivery plan\nInclude acceptance criteria.",
        },
      })
      const streamText = await result.response.text()
      const [run] = await db
        .select()
        .from(agentRun)
        .where(eq(agentRun.id, result.runId))
      const drafts = await db
        .select()
        .from(agentDraft)
        .where(eq(agentDraft.runId, result.runId))

      expect(result.response.status).toBe(200)
      expect(result.response.headers.get("x-agent-run-id")).toBe(result.runId)
      expect(visibleText(streamText)).toContain("Rascunho pronto para revisão.")
      expect(run).toMatchObject({ provider: "fake", status: "completed" })
      expect(run?.resultText).toContain("Rascunho pronto para revisão.")
      expect(drafts).toHaveLength(1)
      expect(drafts[0]).toMatchObject({
        kind: "artifact.create",
        status: "pending",
      })
      expect(run?.reviewStatus).toBe("pending")
    },
  )

  test("uses the last user message and proposes an issue in a listed team", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: env(),
      input: {
        contextType: "none",
        locale: "en",
        prompt: "issue: Add retry handling\nHandle temporary failures.",
      },
    })
    await result.response.text()
    const drafts = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.runId, result.runId))

    expect(drafts).toHaveLength(1)
    expect(drafts[0]).toMatchObject({ kind: "issue.create", status: "pending" })
    expect(JSON.parse(drafts[0]?.payload ?? "{}")).toMatchObject({
      teamId: owner.teamId,
      title: "Add retry handling",
    })
  })

  test("marks a run cancelled when the request signal aborts", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const controller = new AbortController()
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"))
          return
        }
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        )
      })
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: env(),
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
        signal: controller.signal,
      },
    })
    const reader = result.response.body?.getReader()
    const pendingRead = reader?.read()
    await Promise.resolve()
    controller.abort()
    await pendingRead
    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, result.runId))

    expect(run?.status).toBe("cancelled")
  })

  // Mutation captured: forwarding RUN_ERROR leaks its message and leaves the run completed.
  test("hides provider error details and fails the run", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const serverLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        { error: { message: "Incorrect API key sk-test-123" } },
        { status: 401 },
      )
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: env(),
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
      },
    })
    const streamText = await result.response.text()
    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, result.runId))
    const events = await db
      .select()
      .from(agentRunEvent)
      .where(eq(agentRunEvent.runId, result.runId))

    expect(streamText).toContain("errors.ai.providerFailed")
    expect(streamText).not.toContain("sk-test")
    expect(streamText).not.toContain("Incorrect API key")
    expect(run).toMatchObject({
      errorKey: "errors.ai.providerFailed",
      status: "failed",
    })
    expect(JSON.stringify(events)).not.toContain("sk-test")
    expect(JSON.stringify(events)).not.toContain("Incorrect API key")
    expect(
      events.map(({ type, payload }) => ({
        type,
        payload: JSON.parse(payload),
      })),
    ).toEqual([
      {
        type: "error",
        payload: {
          key: "errors.ai.providerFailed",
          model: run?.model,
          category: "fatal",
          status: 401,
        },
      },
    ])
    expect(serverLog.mock.calls.flat().join(" ")).toContain(
      "Incorrect API key [redacted]",
    )
    expect(serverLog.mock.calls.flat().join(" ")).not.toContain("sk-test")
  })

  // Mutation captured: treating a capacity 503 as a generic provider failure
  // (or leaking the gateway message) must fail — capacity maps to its own key.
  test("maps the gateway capacity error to errors.ai.capacity without leaking details", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const serverLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        {
          error: {
            code: "llm_capacity",
            message: "llm capacity exhausted, retry later",
          },
        },
        { status: 503 },
      )
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: env(),
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
      },
    })
    const streamText = await result.response.text()
    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, result.runId))

    expect(streamText).toContain("errors.ai.capacity")
    expect(streamText).not.toContain("providerFailed")
    expect(streamText).not.toContain("llm capacity")
    expect(run).toMatchObject({
      errorKey: "errors.ai.capacity",
      status: "failed",
    })
    // The server log keeps the operational record (redacted), like the 401
    // path; the user-facing stream never carries the gateway details.
    expect(serverLog.mock.calls.flat().join(" ")).toContain("llm capacity")
  })

  // Mutation captured: an opaque gateway key (no sk-/Bearer shape) echoed in
  // a 401 body would reach the server log verbatim without the exact-value
  // removal at the provider boundary.
  // A long opaque credential and a short one: every configured value is a
  // secret, whatever its length.
  test.each(["syntheticOpaqueGatewayCredential123", "q7k8z9x"])(
    "never logs the configured key %s echoed in a 401 body",
    async (key) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const logs: string[] = []
      const capture = (...args: unknown[]) =>
        logs.push(args.map(String).join(" "))
      const spies = [
        vi.spyOn(console, "error").mockImplementation(capture),
        vi.spyOn(console, "warn").mockImplementation(capture),
        vi.spyOn(console, "info").mockImplementation(capture),
        vi.spyOn(console, "debug").mockImplementation(capture),
      ]
      const fetchImpl: typeof fetch = async () =>
        Response.json(
          {
            error: {
              code: "invalid_api_key",
              message: `Incorrect API key ${key}`,
            },
          },
          { status: 401 },
        )
      const result = await runAgentChat({
        actor: owner.actor,
        db,
        env: {
          AI_API: "chat-completions",
          AI_API_KEY: key,
          AI_BASE_URL: "https://fixture.invalid/v1",
          APP_URL: "http://localhost:3000",
          BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
          ENV: "test",
        },
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "plan",
        },
      })
      const streamText = await result.response.text()

      expect(streamText).toContain("errors.ai.providerFailed")
      expect(streamText).not.toContain(key)
      // Every captured console line (SDK diagnostics, TanStack fatal, the
      // Cinzel operational record) must be free of the key value.
      const everything = logs.join("\n")
      expect(everything).not.toContain(key)
      expect(everything).toContain("[redacted]")
      for (const spy of spies) spy.mockRestore()
    },
  )

  // Mutation captured: the SDK's default `maxRetries: 2` replays a 503
  // refusal twice more through the same fetch; the probe counted three.
  test("a chat 503 llm_capacity reaches the provider exactly once", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    vi.spyOn(console, "error").mockImplementation(() => {})
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return Response.json(
        { error: { code: "llm_capacity", message: "llm capacity" } },
        { status: 503, headers: { "retry-after": "0" } },
      )
    }
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: {
        AI_API: "chat-completions",
        AI_API_KEY: "fixture-key",
        AI_BASE_URL: "https://fixture.invalid/v1",
        APP_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
        ENV: "test",
      },
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "plan",
      },
    })
    const streamText = await result.response.text()

    expect(streamText).toContain("errors.ai.capacity")
    expect(calls).toBe(1)
  })

  // Mutation captured: folding reasoning_content into the answer text would
  // leak the model's thinking into the visible answer and the stored run.
  // The adapter keeps it on its own REASONING_* events (role "reasoning");
  // the visible answer is the TEXT_MESSAGE_CONTENT deltas only.
  test("keeps reasoning_content out of the visible answer and the stored transcript", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"secret thinking about the plan"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Rascunho pronto para revisão."}}]}\n\n',
      "data: [DONE]\n\n",
    ].join("")
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: env("chat-completions"),
      input: {
        contextType: "none",
        fetchImpl,
        locale: "pt-BR",
        prompt: "Prepare a plan",
      },
    })
    const streamText = await result.response.text()
    const visibleAnswer = streamText
      .split("\n")
      .map((line) => line.replace(/^data: /, ""))
      .filter((line) => line.startsWith("{"))
      .map((line) => {
        try {
          const event = JSON.parse(line) as { type?: string; delta?: string }
          return event
        } catch {
          return null
        }
      })
      .filter((event): event is { type?: string; delta?: string } =>
        Boolean(event),
      )
      .filter((event) => event.type === "TEXT_MESSAGE_CONTENT")
      .map((event) => event.delta ?? "")
      .join("")
    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, result.runId))
    const events = await db
      .select()
      .from(agentRunEvent)
      .where(eq(agentRunEvent.runId, result.runId))

    // The visible answer is exactly the assistant content: the reasoning
    // deltas travel on REASONING_* events and never join it.
    expect(visibleAnswer).toBe("Rascunho pronto para revisão.")
    expect(streamText).toContain('"type":"REASONING_MESSAGE_CONTENT"')
    // The stored answer is exactly the visible text; the run model has no
    // place for reasoning, so the persisted transcript drops it.
    expect(run?.resultText).toBe("Rascunho pronto para revisão.")
    expect(JSON.stringify(events)).not.toContain("secret thinking")
  })

  // Mutations captured: ignoring the deadline hangs the stream; aborting the SSE signal drops RUN_ERROR.
  test("fails and ends the stream when the total run timeout expires", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"))
          return
        }
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        )
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: env(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0, timeoutMs: 10 },
    )
    const reader = result.response.body?.getReader()
    const streamPromise = (async () => {
      const chunks: Uint8Array[] = []
      while (true) {
        const chunk = await reader?.read()
        if (!chunk || chunk.done) break
        chunks.push(chunk.value)
      }
      const size = chunks.reduce((total, chunk) => total + chunk.length, 0)
      const body = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        body.set(chunk, offset)
        offset += chunk.length
      }
      return new TextDecoder().decode(body)
    })()
    const streamText = await Promise.race([
      streamPromise,
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("test stream timeout"), 250),
      ),
    ])
    if (streamText === "test stream timeout") {
      await reader?.cancel()
    }
    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, result.runId))

    expect(streamText).not.toBe("test stream timeout")
    expect(streamText).toContain("errors.ai.providerFailed")
    expect(run).toMatchObject({
      errorKey: "errors.ai.providerFailed",
      status: "failed",
    })
  })

  // Mutation captured: rethrowing a context load error leaves its reserved run running.
  test("fails a reserved run when loading its context throws unexpectedly", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const serverLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const loadContext = async () => {
      throw new Error("db down")
    }

    await expect(
      runAgentChat(
        {
          actor: owner.actor,
          db,
          env: env(),
          input: {
            contextType: "none",
            locale: "en",
            prompt: "Prepare a plan",
          },
        },
        Object.assign({}, { loadContext }),
      ),
    ).rejects.toThrow("db down")

    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.actorUserId, owner.userId))

    expect(run).toMatchObject({
      errorKey: "errors.ai.providerFailed",
      status: "failed",
    })
    expect(serverLog.mock.calls.flat().join(" ")).toBe("db down")
  })

  // Security recheck P3: a failure between the context and the stream (the
  // team query) must not leave the reserved run running.
  test("fails a reserved run when preparing the stream throws", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const serverLog = vi.spyOn(console, "error").mockImplementation(() => {})
    const bound = (target: object, value: unknown) =>
      typeof value === "function" ? value.bind(target) : value
    const failingDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== "select") {
          return bound(target, Reflect.get(target, property, receiver))
        }
        return (...args: Parameters<typeof db.select>) => {
          const builder = target.select(...args)
          return new Proxy(builder, {
            get(inner, key, innerReceiver) {
              if (key !== "from") {
                return bound(inner, Reflect.get(inner, key, innerReceiver))
              }
              return (table: unknown) => {
                if (table === team) throw new Error("team query sk-team-secret")
                return inner.from(table as Parameters<typeof inner.from>[0])
              }
            },
          })
        }
      },
    })

    await expect(
      runAgentChat({
        actor: owner.actor,
        db: failingDb,
        env: env(),
        input: {
          contextType: "none",
          locale: "en",
          prompt: "Prepare a plan",
        },
      }),
    ).rejects.toThrow("team query")

    const [run] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.actorUserId, owner.userId))

    expect(run).toMatchObject({
      errorKey: "errors.ai.providerFailed",
      status: "failed",
    })
    expect(serverLog.mock.calls.flat().join(" ")).not.toContain(
      "sk-team-secret",
    )
  })
})

describe("withHeartbeat", () => {
  test("emits an SSE comment after ten quiet seconds", async () => {
    vi.useFakeTimers()
    const source = new ReadableStream<Uint8Array>({
      start() {},
    })
    const response = withHeartbeat(
      new Response(source, {
        headers: { "content-type": "text/event-stream" },
      }),
    )
    const reader = response.body?.getReader()
    const pending = reader?.read()
    await vi.advanceTimersByTimeAsync(10_000)
    const frame = await pending

    expect(new TextDecoder().decode(frame?.value)).toBe(": ping\n\n")
    await reader?.cancel()
  })
})

describe("Vercel AI Gateway chat", () => {
  const gatewayKey = "fixture-vercel-opaque-credential"
  const defaultModels = [
    "anthropic/claude-haiku-5.5",
    "openai/gpt-6-luna",
    "deepseek/deepseek-v4.1-flash",
  ]

  function sse(...frames: unknown[]) {
    return new Response(
      `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    )
  }

  function failure(status: number, message = "provider rejected request") {
    return Response.json({ error: { message } }, { status })
  }

  const answer = () =>
    sse({ choices: [{ delta: { content: "Gateway answer" } }] })

  async function setup(models?: string) {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const calls: {
      model: string
      url: string
      authorization: string | null
    }[] = []
    async function run(
      respond: (
        model: string,
        init?: RequestInit,
      ) => Response | Promise<Response>,
      options: { signal?: AbortSignal; timeoutMs?: number } = {},
    ) {
      const result = await runAgentChat(
        {
          actor,
          db,
          env: {
            ...env(),
            AI_PROVIDER: undefined,
            AI_API: "chat-completions",
            AI_API_KEY: "fixture-legacy-key",
            AI_BASE_URL: "https://legacy.invalid/v1",
            AI_GATEWAY_API_KEY: gatewayKey,
            AI_CHAT_MODELS: models,
          },
          input: {
            contextType: "none",
            fetchImpl: async (url, init) => {
              const { model } = JSON.parse(String(init?.body))
              calls.push({
                authorization: new Headers(init?.headers).get("authorization"),
                model,
                url: String(url),
              })
              return respond(model, init)
            },
            locale: "en",
            prompt: "plan",
            signal: options.signal,
          },
        },
        { heartbeatIntervalMs: 0, timeoutMs: options.timeoutMs },
      )
      const body = await result.response.text()
      const [row] = await db
        .select()
        .from(agentRun)
        .where(eq(agentRun.id, result.runId))
      const events = await db
        .select()
        .from(agentRunEvent)
        .where(eq(agentRunEvent.runId, result.runId))
      return { body, events, row }
    }
    return { calls, log, run }
  }

  test("audits a 503 and records the second model which answers", async () => {
    const { calls, log, run } = await setup()
    const { body, events, row } = await run((model) =>
      model === defaultModels[0] ? failure(503, gatewayKey) : answer(),
    )
    expect(calls).toEqual(
      defaultModels.slice(0, 2).map((model) => ({
        authorization: `Bearer ${gatewayKey}`,
        model,
        url: "https://ai-gateway.vercel.sh/v1/chat/completions",
      })),
    )
    expect(visibleText(body)).toContain("Gateway answer")
    expect(body).not.toContain(defaultModels[0])
    expect(row).toMatchObject({ model: defaultModels[1], status: "completed" })
    expect(
      events.map((event) => ({
        type: event.type,
        payload: JSON.parse(event.payload),
      })),
    ).toContainEqual({
      type: "model_fallback",
      payload: {
        model: defaultModels[0],
        category: "attempt_failed",
        status: 503,
      },
    })
    expect(JSON.stringify([events, log.mock.calls, body])).not.toContain(
      gatewayKey,
    )
  })

  test.each([429, "network", "timeout", "capacity"] as const)(
    "advances on %s and can reach the third model",
    async (kind) => {
      const models = ["a", "b", "c"].map(
        (suffix) => `fixture/${kind}-${suffix}`,
      )
      const { calls, run } = await setup(models.join(","))
      const { row } = await run((model) => {
        if (model === models[0]) {
          if (kind === "network") throw new TypeError("fetch failed")
          if (kind === "timeout")
            throw new DOMException("timed out", "TimeoutError")
          if (kind === "capacity")
            return sse({
              error: { code: "llm_capacity", message: "no capacity" },
            })
          return failure(kind)
        }
        return model === models[1] ? failure(503) : answer()
      })
      expect(calls.map(({ model }) => model)).toEqual(models)
      expect(row).toMatchObject({ model: models[2], status: "completed" })
    },
  )

  test.each([400, 402, "quota"] as const)(
    "stops the chain on %s",
    async (status) => {
      const { calls, run } = await setup("fixture/fatal-a,fixture/fatal-b")
      const { row } = await run(() =>
        status === "quota"
          ? failure(429, "insufficient_quota")
          : failure(status),
      )
      expect(calls.map(({ model }) => model)).toEqual(["fixture/fatal-a"])
      expect(row?.status).toBe("failed")
    },
  )

  test("user abort cancels the active fetch and stops fallback", async () => {
    const { calls, run } = await setup("fixture/abort-a,fixture/abort-b")
    const controller = new AbortController()
    let requestSignal: AbortSignal | null | undefined
    const { row } = await run(
      (_model, init) => {
        requestSignal = init?.signal
        controller.abort()
        return Promise.reject(new DOMException("Aborted", "AbortError"))
      },
      { signal: controller.signal },
    )
    expect(requestSignal?.aborted).toBe(true)
    expect(calls.map(({ model }) => model)).toEqual(["fixture/abort-a"])
    expect(row?.status).toBe("cancelled")
  })

  test("keeps emitted content and never switches after a stream error", async () => {
    const { calls, run } = await setup(
      "fixture/committed-a,fixture/committed-b",
    )
    const { body, row } = await run(() =>
      sse(
        { choices: [{ delta: { content: "Committed answer" } }] },
        { error: { code: "llm_capacity", message: "late capacity error" } },
      ),
    )
    expect(visibleText(body)).toContain("Committed answer")
    expect(body).toContain("errors.ai.capacity")
    expect(calls.map(({ model }) => model)).toEqual(["fixture/committed-a"])
    expect(row).toMatchObject({
      model: "fixture/committed-a",
      resultText: "Committed answer",
      status: "failed",
    })
  })

  test("opens the first model circuit across runs and lets it recover after cooldown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { calls, run } = await setup("fixture/circuit-a,fixture/circuit-b")
    for (let i = 0; i < 3; i += 1) {
      await run((model) =>
        model === "fixture/circuit-a" ? failure(503) : answer(),
      )
    }
    expect(calls.map(({ model }) => model)).toEqual(
      Array.from({ length: 3 }, () => [
        "fixture/circuit-a",
        "fixture/circuit-b",
      ]).flat(),
    )
    calls.length = 0
    await run(() => answer())
    expect(calls.map(({ model }) => model)).toEqual(["fixture/circuit-b"])
    calls.length = 0
    vi.setSystemTime(Date.now() + 120_000)
    await run(() => answer())
    expect(calls.map(({ model }) => model)).toEqual(["fixture/circuit-a"])
  })

  test("does not start another model when the turn budget is exhausted", async () => {
    vi.useFakeTimers({ toFake: ["performance"] })
    const { calls, run } = await setup("fixture/deadline-a,fixture/deadline-b")
    const clock = vi.spyOn(performance, "now").mockReturnValue(0)
    const { row } = await run(() => {
      clock.mockReturnValue(120_000)
      return failure(503)
    })
    expect(calls.map(({ model }) => model)).toEqual(["fixture/deadline-a"])
    expect(row?.status).toBe("failed")
  })
  test("aborts a stalled first fetch on the initial progress timer and advances", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    const { calls, run } = await setup("fixture/stalled-a,fixture/stalled-b")
    let upstreamAborted = false
    let started!: () => void
    const start = new Promise<void>((resolve) => {
      started = resolve
    })
    const result = run((model, init) => {
      if (model === "fixture/stalled-b") return answer()
      return new Promise((_, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            upstreamAborted = true
            reject(init.signal?.reason)
          },
          { once: true },
        )
        started()
      })
    })
    await start
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await result).row).toMatchObject({
      model: "fixture/stalled-b",
      status: "completed",
    })
    expect(upstreamAborted).toBe(true)
    expect(calls.map(({ model }) => model)).toEqual([
      "fixture/stalled-a",
      "fixture/stalled-b",
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  test("a one-model chain makes one attempt despite empty and repeated entries", async () => {
    const { calls, run } = await setup(" , fixture/only , , fixture/only ")
    expect((await run(() => failure(503))).row?.status).toBe("failed")
    expect(calls.map(({ model }) => model)).toEqual(["fixture/only"])
  })

  test("zero budget makes no provider request", async () => {
    const { calls, run } = await setup("fixture/no-budget")
    expect((await run(answer, { timeoutMs: 0 })).row?.status).toBe("failed")
    expect(calls).toEqual([])
  })
})

describe("provider output hardening", () => {
  const KEY = "opaque-gateway-key-12345"

  test("hides the configured key from the client stream and the persisted run", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = [
      `data: {"choices":[{"delta":{"content":"answer ${KEY} here"}}]}\n\n`,
      "data: [DONE]\n\n",
    ].join("")
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: {
        AI_API: "chat-completions",
        AI_API_KEY: KEY,
        APP_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
        ENV: "test",
      },
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
      },
    })
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(streamText).toContain("[redacted]")
    expect(streamText).not.toContain(KEY)
    expect(run.resultText).toContain("[redacted]")
    expect(run.resultText).not.toContain(KEY)
    const textEvents = run.events.filter((event) => event.type === "text")
    expect(textEvents.length).toBeGreaterThan(0)
    for (const event of textEvents) {
      expect(event.payload).toContain("[redacted]")
      expect(event.payload).not.toContain(KEY)
    }
  })

  test("caps a 10,000-character model in the SSE stream at 200 characters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const longModel = `vendor/${"x".repeat(10_000)}`
    const fetchImpl: typeof fetch = async () =>
      new Response(
        [
          'data: {"choices":[{"delta":{"content":"short answer"}}]}\n\n',
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" }, status: 200 },
      )
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: {
        AI_API: "chat-completions",
        AI_MODEL: longModel,
        AI_PROVIDER: "fake",
        APP_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
        ENV: "test",
      },
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
      },
    })
    const streamText = await result.response.text()
    const models = streamText
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice("data: ".length)) as {
            metadata?: { tanstack?: { model?: unknown } }
            model?: unknown
          }
        } catch {
          return null
        }
      })
      .filter(
        (
          event,
        ): event is {
          metadata?: { tanstack?: { model?: unknown } }
          model?: unknown
        } => event !== null,
      )
      .flatMap((event) => {
        const values: string[] = []
        if (typeof event.model === "string") values.push(event.model)
        const tanstackModel = event.metadata?.tanstack?.model
        if (typeof tanstackModel === "string") values.push(tanstackModel)
        return values
      })

    expect(models.length).toBeGreaterThan(0)
    for (const model of models) expect(model.length).toBeLessThanOrEqual(200)
  })

  test("caps and escapes a 20,000-character provider error in the server log", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const logs: string[] = []
    const capture = (...args: unknown[]) =>
      logs.push(args.map(String).join(" "))
    const spy = vi.spyOn(console, "error").mockImplementation(capture)
    const fetchImpl: typeof fetch = async () =>
      Response.json(
        {
          error: {
            message: `provider failure\n${"y".repeat(20_000)}\r\nmore`,
          },
        },
        { status: 500 },
      )
    const result = await runAgentChat({
      actor: owner.actor,
      db,
      env: {
        AI_API: "chat-completions",
        AI_API_KEY: "fixture-key",
        APP_URL: "http://localhost:3000",
        BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
        ENV: "test",
      },
      input: {
        contextType: "none",
        fetchImpl,
        locale: "en",
        prompt: "Prepare a plan",
      },
    })
    await result.response.text()

    const capped = logs.filter((line) => line.length > 0)
    expect(capped.length).toBeGreaterThan(0)
    for (const line of capped) {
      expect(line.length).toBeLessThanOrEqual(2_200)
      expect(line).not.toContain("\r")
      expect(line).not.toContain("\n")
    }
    spy.mockRestore()
  })
})

describe("hostile provider output", () => {
  const KEY = "opaque-gateway-key-12345"

  const keyedEnv = () => ({
    AI_API: "chat-completions" as const,
    AI_API_KEY: KEY,
    APP_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
    ENV: "test",
  })

  function frame(value: unknown): string {
    return `data: ${JSON.stringify(value)}\n\n`
  }

  function sseOf(...frames: unknown[]): string {
    return [...frames.map((value) => frame(value)), "data: [DONE]\n\n"].join("")
  }

  test("holds a key split across a reasoning event out of every destination", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = sseOf(
      { choices: [{ delta: { content: "start opaque-gatew" } }] },
      {
        choices: [{ delta: { reasoning_content: `thought ${KEY} inner` } }],
      },
      { choices: [{ delta: { content: "ay-key-12345 end" } }] },
    )
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    // The visible answer keeps its order and never carries the key.
    expect(streamText).not.toContain(KEY)
    expect(visibleText(streamText)).toBe("start [redacted] end")
    // The persisted run and its text event read the same redacted text.
    expect(run.resultText).toBe("start [redacted] end")
    const textEvents = run.events.filter((event) => event.type === "text")
    expect(textEvents.length).toBeGreaterThan(0)
    for (const event of textEvents) {
      expect(event.payload).not.toContain(KEY)
      expect(JSON.parse(event.payload).text).toBe("start [redacted] end")
    }
  })

  test("redacts a key in tool-call arguments and the draft it proposes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const argumentsJson = JSON.stringify({
      bodyMarkdown: `secret ${KEY} body`,
      kind: "spec",
      title: "probe",
    })
    const toolFrames = sseOf({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_probe",
                type: "function",
                function: {
                  name: "propose_artifact",
                  arguments: argumentsJson,
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
    const answer = sseOf({
      choices: [{ delta: { content: "done" } }],
    })
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(calls === 1 ? toolFrames : answer, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    }
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(streamText).not.toContain(KEY)
    expect(visibleText(streamText)).toBe("done")
    // The tool_call event payload and the created draft carry the redacted input.
    const toolCallEvents = run.events.filter(
      (event) => event.type === "tool_call",
    )
    expect(toolCallEvents.length).toBeGreaterThan(0)
    for (const event of toolCallEvents) {
      expect(event.payload).not.toContain(KEY)
      expect(JSON.parse(event.payload).bodyMarkdown).toBe(
        "secret [redacted] body",
      )
    }
    expect(run.drafts).toHaveLength(1)
    const draftPayload = JSON.parse(run.drafts[0]?.payload ?? "{}")
    expect(draftPayload.bodyMarkdown).toBe("secret [redacted] body")
    expect(JSON.stringify(run.drafts)).not.toContain(KEY)
    expect(run.resultText).not.toContain(KEY)
  })

  function toolArgText(body: string): string {
    return body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice("data: ".length)) as {
            delta?: unknown
            toolCallId?: unknown
            type?: string
          }
        } catch {
          return null
        }
      })
      .filter(
        (
          event,
        ): event is { delta?: unknown; toolCallId?: unknown; type?: string } =>
          event !== null,
      )
      .filter((event) => event.type === "TOOL_CALL_ARGS")
      .map((event) => (typeof event.delta === "string" ? event.delta : ""))
      .join("")
  }

  function reasoningText(body: string): string {
    return body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice("data: ".length)) as {
            delta?: unknown
            type?: string
          }
        } catch {
          return null
        }
      })
      .filter(
        (event): event is { delta?: unknown; type?: string } => event !== null,
      )
      .filter(
        (event) =>
          event.type === "REASONING_MESSAGE_CONTENT" ||
          event.type === "REASONING_MESSAGE_CHUNK",
      )
      .map((event) => (typeof event.delta === "string" ? event.delta : ""))
      .join("")
  }

  test("redacts a finish_reason that carries the key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = sseOf({
      choices: [{ delta: { content: "answer" }, finish_reason: KEY }],
    })
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(streamText).not.toContain(KEY)
    expect(streamText).toContain('"finishReason":"[redacted]"')
    expect(visibleText(streamText)).toBe("answer")
    expect(run.resultText).toBe("answer")
  })

  test.each([2, 6])(
    "holds a key split across %s tool-argument fragments out of every destination",
    async (fragmentCount) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const fullArguments = JSON.stringify({
        bodyMarkdown: `secret ${KEY} body`,
        kind: "spec",
        title: "probe",
      })
      const keyStart = fullArguments.indexOf(KEY)
      // First cut lands inside the key so it is split across fragments; the
      // remaining cuts spread over the rest of the JSON.
      const span = fullArguments.length - (keyStart + 5)
      const tailCuts = Array.from(
        { length: fragmentCount - 1 },
        (_, index) =>
          keyStart + 5 + Math.floor(span * ((index + 1) / (fragmentCount - 1))),
      ).filter((cut) => cut > keyStart + 5 && cut < fullArguments.length)
      const cuts = [keyStart + 5, ...tailCuts]
      const fragments: string[] = []
      let cursor = 0
      for (const cut of [...cuts, fullArguments.length]) {
        fragments.push(fullArguments.slice(cursor, cut))
        cursor = cut
      }
      expect(fragments.join("")).toBe(fullArguments)
      expect(fragments.length).toBe(fragmentCount)
      // The key is split across fragments: no single fragment carries it whole.
      expect(fragments.some((fragment) => fragment.includes(KEY))).toBe(false)
      expect(fragments[0]).toContain(KEY.slice(0, 5))
      const frames: unknown[] = fragments.map((fragment) => ({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_probe",
                  type: "function",
                  function: {
                    name: "propose_artifact",
                    arguments: fragment,
                  },
                },
              ],
            },
          },
        ],
      }))
      frames.push({
        choices: [{ delta: {}, finish_reason: "tool_calls" }],
      })
      const toolFrames = sseOf(...frames)
      const answer = sseOf({
        choices: [{ delta: { content: "done" } }],
      })
      let calls = 0
      const fetchImpl: typeof fetch = async () => {
        calls += 1
        return new Response(calls === 1 ? toolFrames : answer, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        })
      }
      const result = await runAgentChat(
        {
          actor: owner.actor,
          db,
          env: keyedEnv(),
          input: {
            contextType: "none",
            fetchImpl,
            locale: "en",
            prompt: "Prepare a plan",
          },
        },
        { heartbeatIntervalMs: 0 },
      )
      const streamText = await result.response.text()
      const run = await getAgentRun(db, owner.actor, result.runId)

      // The client never receives the key in any fragment, in any order,
      // and the safe parts reconstruct the arguments with the key redacted.
      const concatenated = toolArgText(streamText)
      expect(concatenated).not.toContain(KEY)
      expect(concatenated).toContain("[redacted]")
      // The full arguments are still parseable once the fragments are
      // reconstructed: the redaction cannot break the JSON.
      expect(() => JSON.parse(concatenated)).not.toThrow()
      expect(JSON.parse(concatenated).bodyMarkdown).toBe(
        "secret [redacted] body",
      )
      expect(streamText).not.toContain(KEY)
      expect(run.resultText).not.toContain(KEY)
      const toolCallEvents = run.events.filter(
        (event) => event.type === "tool_call",
      )
      expect(toolCallEvents.length).toBeGreaterThan(0)
      for (const event of toolCallEvents) {
        expect(event.payload).not.toContain(KEY)
        expect(JSON.parse(event.payload).bodyMarkdown).toBe(
          "secret [redacted] body",
        )
      }
      expect(run.drafts).toHaveLength(1)
      const draftPayload = JSON.parse(run.drafts[0]?.payload ?? "{}")
      expect(draftPayload.bodyMarkdown).toBe("secret [redacted] body")
      expect(JSON.stringify(run.drafts)).not.toContain(KEY)
    },
  )

  test.each([2, 6])(
    "holds a key split across %s reasoning deltas out of every destination",
    async (deltaCount) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const fullReasoning = `thought ${KEY} inner`
      const keyStart = fullReasoning.indexOf(KEY)
      // First cut lands inside the key so it is split across deltas; the
      // remaining cuts spread over the rest of the reasoning text.
      const span = fullReasoning.length - (keyStart + 5)
      const tailCuts = Array.from(
        { length: deltaCount - 1 },
        (_, index) =>
          keyStart + 5 + Math.floor(span * ((index + 1) / (deltaCount - 1))),
      ).filter((cut) => cut > keyStart + 5 && cut < fullReasoning.length)
      const cuts = [keyStart + 5, ...tailCuts]
      const fragments: string[] = []
      let cursor = 0
      for (const cut of [...cuts, fullReasoning.length]) {
        fragments.push(fullReasoning.slice(cursor, cut))
        cursor = cut
      }
      expect(fragments.join("")).toBe(fullReasoning)
      expect(fragments.length).toBeGreaterThanOrEqual(2)
      // The key is split across deltas: no single delta carries it whole.
      expect(fragments.some((fragment) => fragment.includes(KEY))).toBe(false)
      const frames: unknown[] = fragments.map((fragment) => ({
        choices: [
          {
            delta: {
              reasoning_content: fragment,
            },
          },
        ],
      }))
      frames.push({
        choices: [{ delta: {}, finish_reason: "stop" }],
      })
      const sse = sseOf(...frames)
      const fetchImpl: typeof fetch = async () =>
        new Response(sse, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        })
      const result = await runAgentChat(
        {
          actor: owner.actor,
          db,
          env: keyedEnv(),
          input: {
            contextType: "none",
            fetchImpl,
            locale: "en",
            prompt: "Prepare a plan",
          },
        },
        { heartbeatIntervalMs: 0 },
      )
      const streamText = await result.response.text()
      const run = await getAgentRun(db, owner.actor, result.runId)

      // The client never receives the key in any delta, in any order, and
      // the safe reasoning reconstructs the reasoning text redacted.
      const concatenated = reasoningText(streamText)
      expect(concatenated).not.toContain(KEY)
      expect(concatenated).toContain("[redacted]")
      // Nothing recorded anywhere carries the key.
      expect(streamText).not.toContain(KEY)
      expect(run.resultText).not.toContain(KEY)
      for (const event of run.events) {
        expect(event.payload).not.toContain(KEY)
      }
      expect(JSON.stringify(run.drafts)).not.toContain(KEY)
    },
  )

  // The F5 scenarios: a key split across a boundary event (a new TOOL_CALL_START of
  // another call, a TOOL_CALL_END that restarts the call, a REASONING_MESSAGE_END
  // followed by a continuation with the same id) must never reach the client, in any
  // per-id concatenation the client does.
  function toolFrame(index: number, id: string, name: string, args: string) {
    return {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index,
                id,
                type: "function",
                function: { name, arguments: args },
              },
            ],
          },
        },
      ],
    }
  }

  function sseEvents(body: string): Array<Record<string, unknown>> {
    return body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data: "))
      .flatMap((line) => {
        try {
          const parsed = JSON.parse(line.slice("data: ".length)) as {
            type?: string
          }
          return parsed.type ? [parsed] : []
        } catch {
          return []
        }
      })
  }

  function argsById(body: string): Record<string, string> {
    const byId = new Map<string, string>()
    for (const event of sseEvents(body)) {
      if (event.type !== "TOOL_CALL_ARGS") continue
      const id = String(event.toolCallId ?? "<none>")
      const delta = typeof event.delta === "string" ? event.delta : ""
      byId.set(id, (byId.get(id) ?? "") + delta)
    }
    return Object.fromEntries(byId)
  }

  function reasoningById(body: string): Record<string, string> {
    const byId = new Map<string, string>()
    for (const event of sseEvents(body)) {
      if (
        event.type !== "REASONING_MESSAGE_CONTENT" &&
        event.type !== "REASONING_MESSAGE_CHUNK"
      )
        continue
      const id = String(event.messageId ?? "<none>")
      const delta = typeof event.delta === "string" ? event.delta : ""
      byId.set(id, (byId.get(id) ?? "") + delta)
    }
    return Object.fromEntries(byId)
  }

  async function runWithFrames(frames: unknown[], answer = "done") {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const answerSse = sseOf({
      choices: [{ delta: { content: answer } }],
    })
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(calls === 1 ? sseOf(...frames) : answerSse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    }
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)
    return { streamText, run }
  }

  // Assert the client's per-id concatenation carries neither the key nor a
  // piece of it (an overlap of >= 5 characters): the client must never be able
  // to reassemble the key from the safe parts.
  function noKeyPiece(key: string, text: string) {
    expect(text).not.toContain(key)
    const overlaps: string[] = []
    for (let index = 0; index + 5 <= key.length; index += 1) {
      if (text.includes(key.slice(index, index + 5)))
        overlaps.push(key.slice(index, index + 5))
    }
    expect(overlaps).toEqual([])
  }

  test("holds a key split across a TOOL_CALL_START of another call", async () => {
    const full = JSON.stringify({
      bodyMarkdown: `secret ${KEY} body`,
      kind: "spec",
      title: "probe",
    })
    const cut = full.indexOf(KEY) + 5
    const { streamText } = await runWithFrames([
      toolFrame(0, "call_A", "propose_artifact", full.slice(0, cut)),
      toolFrame(1, "call_B", "list_projects", '{"query":"x"}'),
      toolFrame(0, "call_A", "propose_artifact", full.slice(cut)),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ])
    const byId = argsById(streamText)
    noKeyPiece(KEY, byId.call_A ?? "")
  })

  test("holds a key split across a TOOL_CALL_END that restarts the call", async () => {
    const full = JSON.stringify({
      bodyMarkdown: `secret ${KEY} body`,
      kind: "spec",
      title: "probe",
    })
    const cut = full.indexOf(KEY) + 5
    const { streamText } = await runWithFrames([
      toolFrame(0, "call_A", "propose_artifact", full.slice(0, cut)),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      toolFrame(0, "call_A", "propose_artifact", full.slice(cut)),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ])
    const byId = argsById(streamText)
    noKeyPiece(KEY, byId.call_A ?? "")
  })

  test("holds a key split across a REASONING_MESSAGE_END then a continuation", async () => {
    const { streamText } = await runWithFrames(
      [
        {
          choices: [{ delta: { reasoning_content: "thought opaque-gatew" } }],
        },
        { choices: [{ delta: { content: "x" } }] },
        {
          choices: [{ delta: { reasoning_content: "ay-key-12345 inner" } }],
        },
        { choices: [{ delta: { content: "done" }, finish_reason: "stop" }] },
      ],
      "done",
    )
    const byId = reasoningById(streamText)
    for (const value of Object.values(byId)) {
      noKeyPiece(KEY, value)
    }
  })

  test("emits ordinary text ending in a key-prefix character unchanged at the end of the stream", async () => {
    const ordinary = "the quick brown fox jumps over the lazy dog "
    const text = `${ordinary}o`
    const { streamText, run } = await runWithFrames(
      [{ choices: [{ delta: { content: text } }] }],
      "done",
    )
    expect(visibleText(streamText)).toBe(text)
    expect(run.resultText).toBe(text)
  })

  async function runWithSingleResponse(frames: unknown[]) {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = sseOf(...frames)
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)
    return { streamText, run }
  }

  // The CIN-130 innocent-suffix regression: a legitimate answer tail that is
  // also a short key prefix must reach the client as the text it is, and the
  // SSE answer and the stored transcript must stay identical.
  test.each([["stop"], ["opa"], ["opaq"]] as const)(
    "keeps ordinary text ending in the %s key prefix identical between the stream and the stored run",
    async (suffix) => {
      const text = `the plan is set ${suffix}`
      const { streamText, run } = await runWithSingleResponse([
        { choices: [{ delta: { content: text }, finish_reason: "stop" }] },
      ])
      expect(visibleText(streamText)).toBe(text)
      expect(streamText).not.toContain("[redacted]")
      expect(run.resultText).toBe(text)
      const textEvents = run.events.filter((event) => event.type === "text")
      expect(textEvents.length).toBeGreaterThan(0)
      for (const event of textEvents) {
        expect(event.payload).not.toContain("[redacted]")
        expect(JSON.parse(event.payload).text).toBe(text)
      }
    },
  )

  test("keeps a sensitive key prefix redacted in the stream and the stored run at a clean end", async () => {
    const { streamText, run } = await runWithSingleResponse([
      {
        choices: [
          {
            delta: { content: "the plan is set opaque" },
            finish_reason: "stop",
          },
        ],
      },
    ])
    expect(visibleText(streamText)).toBe("the plan is set [redacted]")
    expect(run.resultText).toBe("the plan is set [redacted]")
    noKeyPiece(KEY, visibleText(streamText))
    noKeyPiece(KEY, run.resultText ?? "")
    const textEvents = run.events.filter((event) => event.type === "text")
    expect(textEvents.length).toBeGreaterThan(0)
    for (const event of textEvents) {
      expect(event.payload).not.toContain(KEY.slice(0, 5))
      expect(JSON.parse(event.payload).text).toBe("the plan is set [redacted]")
    }
  })

  // A provider error inside the stream ends the iterator without a throw:
  // the run must still fail, and the retained tail the client sees must be
  // the same conservatively masked text the run stores.
  test.each([
    ["stop", "the plan is set st[redacted]"],
    ["opaque", "the plan is set [redacted]"],
  ] as const)(
    "keeps the retained tail of %s identical and masked when the provider signals an error inside the stream",
    async (suffix, expected) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const serverLog = vi.spyOn(console, "error").mockImplementation(() => {})
      const sse = sseOf(
        { choices: [{ delta: { content: `the plan is set ${suffix}` } }] },
        { error: { code: "server_error", message: "upstream exploded" } },
      )
      const fetchImpl: typeof fetch = async () =>
        new Response(sse, {
          headers: { "content-type": "text/event-stream" },
          status: 200,
        })
      const result = await runAgentChat(
        {
          actor: owner.actor,
          db,
          env: keyedEnv(),
          input: {
            contextType: "none",
            fetchImpl,
            locale: "en",
            prompt: "Prepare a plan",
          },
        },
        { heartbeatIntervalMs: 0 },
      )
      const streamText = await result.response.text()
      const run = await getAgentRun(db, owner.actor, result.runId)

      expect(run).toMatchObject({
        errorKey: "errors.ai.providerFailed",
        status: "failed",
      })
      expect(streamText).toContain("errors.ai.providerFailed")
      expect(visibleText(streamText)).toBe(expected)
      expect(run.resultText).toBe(expected)
      for (const event of run.events) {
        noKeyPiece(KEY, event.payload)
      }
      const logged = serverLog.mock.calls.flat().join(" ")
      expect(logged).toContain("upstream exploded")
      expect(logged).not.toContain(KEY.slice(0, 5))
    },
  )

  test("persists the conservatively flushed tail when the stream stalls past the timeout", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const encoder = new TextEncoder()
    let failStream: (reason: unknown) => void = () => {}
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        failStream = (reason) => controller.error(reason)
        controller.enqueue(
          encoder.encode(
            sseOf({
              choices: [{ delta: { content: "the plan is set stop" } }],
            }),
          ),
        )
      },
    })
    const fetchImpl: typeof fetch = async (_url, init) => {
      // A real fetch errors the body when its signal aborts; the timeout
      // must end the stalled read the same way.
      init?.signal?.addEventListener(
        "abort",
        () => failStream(init.signal?.reason),
        { once: true },
      )
      return new Response(stalled, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    }
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0, timeoutMs: 50 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(run).toMatchObject({
      errorKey: "errors.ai.providerFailed",
      status: "failed",
    })
    expect(visibleText(streamText)).toBe("the plan is set st[redacted]")
    expect(run.resultText).toBe("the plan is set st[redacted]")
  })

  test("keeps a split key out of tool-argument deltas when the provider signals an error", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const full = JSON.stringify({
      bodyMarkdown: `secret ${KEY} body`,
      kind: "spec",
      title: "probe",
    })
    const cut = full.indexOf(KEY) + 5
    const sse = sseOf(
      toolFrame(0, "call_A", "propose_artifact", full.slice(0, cut)),
      toolFrame(0, "call_A", "propose_artifact", full.slice(cut)),
      { error: { code: "server_error", message: "upstream exploded" } },
    )
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(run.status).toBe("failed")
    const byId = argsById(streamText)
    expect(byId.call_A ?? "").toContain("[redacted]")
    noKeyPiece(KEY, byId.call_A ?? "")
    for (const event of run.events) {
      noKeyPiece(KEY, event.payload)
    }
  })

  test("keeps a split key out of reasoning deltas when the provider signals an error", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const sse = sseOf(
      {
        choices: [{ delta: { reasoning_content: "thought opaque-gatew" } }],
      },
      {
        choices: [{ delta: { reasoning_content: "ay-key-12345 inner" } }],
      },
      { error: { code: "server_error", message: "upstream exploded" } },
    )
    const fetchImpl: typeof fetch = async () =>
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const streamText = await result.response.text()
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(run.status).toBe("failed")
    const byId = reasoningById(streamText)
    const concatenated = Object.values(byId).join("")
    expect(concatenated).toContain("[redacted]")
    for (const value of Object.values(byId)) {
      noKeyPiece(KEY, value)
    }
    for (const event of run.events) {
      noKeyPiece(KEY, event.payload)
    }
  })

  test("holds the retained tail masked when the user cancels mid-stream", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    let failStream: (reason: unknown) => void = () => {}
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        failStream = (reason) => controller.error(reason)
        controller.enqueue(
          encoder.encode(
            sseOf({
              choices: [{ delta: { content: "the plan is set stop" } }],
            }),
          ),
        )
      },
    })
    const fetchImpl: typeof fetch = async (_url, init) => {
      init?.signal?.addEventListener(
        "abort",
        () => failStream(init.signal?.reason),
        { once: true },
      )
      return new Response(stalled, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    }
    const controller = new AbortController()
    const result = await runAgentChat(
      {
        actor: owner.actor,
        db,
        env: keyedEnv(),
        input: {
          contextType: "none",
          fetchImpl,
          locale: "en",
          prompt: "Prepare a plan",
          signal: controller.signal,
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    // Let the text delta reach the redactor, then cancel: the release that
    // follows is a cancel release, so even the innocent-looking two-character
    // run must stay masked, never the raw text.
    const reader = result.response.body?.getReader()
    expect(reader).toBeDefined()
    let body = ""
    let aborted = false
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      body += decoder.decode(value, { stream: true })
      if (!aborted && body.includes("TEXT_MESSAGE_CONTENT")) {
        controller.abort()
        aborted = true
      }
    }
    const run = await getAgentRun(db, owner.actor, result.runId)

    expect(run).toMatchObject({ status: "cancelled" })
    expect(aborted).toBe(true)
    // The text delta reached the redactor (the safe-part event went out) and
    // the transport closes on the abort: the retained run is never released
    // to the client unmasked — an unmasked cancel tail must never appear.
    expect(body).toContain("TEXT_MESSAGE_CONTENT")
    expect(visibleText(body)).not.toContain("stop")
  })

  test("reports a tool-argument parse failure as an identified diagnostic without the raw provider sample", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // A synthetic provider sample of protected content that is not valid
    // JSON: the tool call cannot execute, the parse fails, and the console
    // may not receive the sample itself.
    const sample =
      '{"title":"Prepare the migration plan","bodyMarkdown":"secret opaque-gatew'
    const toolFrames = sseOf({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_A",
                type: "function",
                function: { name: "propose_artifact", arguments: sample },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
    const answer = sseOf({
      choices: [{ delta: { content: "done" } }],
    })
    let calls = 0
    const fetchImpl: typeof fetch = async () => {
      calls += 1
      return new Response(calls === 1 ? toolFrames : answer, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      })
    }
    const captured: string[] = []
    const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        captured.push(args.map(String).join(" "))
      }),
    )
    let status: string | undefined
    try {
      const result = await runAgentChat(
        {
          actor: owner.actor,
          db,
          env: keyedEnv(),
          input: {
            contextType: "none",
            fetchImpl,
            locale: "en",
            prompt: "Prepare a plan",
          },
        },
        { heartbeatIntervalMs: 0 },
      )
      await result.response.text()
      status = (await getAgentRun(db, owner.actor, result.runId))?.status
    } finally {
      for (const spy of spies) spy.mockRestore()
    }

    // The sample is provider content: no console line may carry it or any
    // five-character window of the configured key, on any log level.
    for (const line of captured) {
      expect(line).not.toContain("Prepare the migration plan")
      expect(line).not.toContain(sample)
      noKeyPiece(KEY, line)
    }
    // The failure is still diagnosed: the log names the parse failure and
    // its source, with the sample withheld (not silence).
    expect(
      captured.some(
        (line) =>
          line.includes("tool-args JSON parse failed") &&
          line.includes("sample=withheld"),
      ),
    ).toBe(true)
    // And the run still accounts for the failed call (it either fed the
    // tool error back or failed the run; both are acceptable outcomes).
    expect(status === "completed" || status === "failed").toBe(true)
  })
})
