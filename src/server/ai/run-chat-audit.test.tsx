import { sql } from "drizzle-orm"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, test, vi } from "vitest"
import { AgentRunTimeline } from "@/components/app/agent-run-timeline"
import { stepsFromRunEvents } from "@/components/app/assistant-trace"
import { I18nProvider } from "@/lib/i18n/context"
import { runAgentChat } from "@/server/ai/run-chat"
import { getAgentRun } from "@/server/commands/agent-run"
import { agentRunEvent } from "@/server/db/schema"
import { MCP_TOOLS, runTool } from "@/server/mcp-tools"
import { createFileDb, seedOwner } from "@/server/test/memory-db"

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
function sse(...frames: unknown[]) {
  return new Response(
    frames.map((x) => `data: ${JSON.stringify(x)}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  )
}
function fail(status: number) {
  return Response.json({ error: { message: "fixture refusal" } }, { status })
}

/** The text the client actually renders: the concatenated TEXT_MESSAGE_CONTENT deltas. */
function visibleText(body: string): string {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      try {
        return JSON.parse(line.slice(6)) as { type?: string; delta?: unknown }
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
async function fixture(kind: string) {
  const { db, close } = createFileDb(":memory:")
  try {
    if (kind === "audit-write-fails") {
      await db.run(sql`CREATE TRIGGER reject_fallback_audit
        BEFORE INSERT ON agent_run_event WHEN NEW.type = 'model_fallback'
        BEGIN SELECT RAISE(ABORT, 'fixture audit write refused'); END`)
    }
    const { actor } = await seedOwner(db)
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "info").mockImplementation(() => {})
    const cancel = new AbortController()
    const count =
      kind === "single-exhausted" ? 1 : kind === "three-exhausted" ? 3 : 2
    const models = Array.from(
      { length: count },
      (_, i) => `probe/${kind}-${i + 1}`,
    )
    const calls: string[] = []
    let bCalls = 0
    let auditBeforeSecond: string[] = []
    let startedSecond = () => {}
    const secondStarted = new Promise<void>((resolve) => {
      startedSecond = resolve
    })
    if (kind === "turn-timeout")
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      })
    const result = await runAgentChat(
      {
        actor,
        db,
        env: {
          ENV: "test",
          APP_URL: "https://app.invalid",
          BETTER_AUTH_SECRET: "fixture-unused-auth-secret",
          AI_GATEWAY_API_KEY: "fixture-gateway",
          AI_CHAT_MODELS: models.join(","),
        },
        input: {
          contextType: "none",
          locale: "pt-BR",
          prompt: "plan",
          signal: cancel.signal,
          fetchImpl: async (_url, init) => {
            const { model } = JSON.parse(String(init?.body))
            calls.push(model)
            if (model === models[0]) return fail(503)
            if (calls.length === 2) {
              const rows = await db
                .select({ type: agentRunEvent.type })
                .from(agentRunEvent)
              auditBeforeSecond = rows.map(({ type }) => type)
            }
            if (kind.endsWith("exhausted")) return fail(503)
            if (kind === "fatal-second") return fail(400)
            if (kind === "network-second")
              throw new TypeError("fetch failed: fixture refusal")
            if (kind === "late-stream-error")
              return sse(
                { choices: [{ delta: { content: "Partial answer" } }] },
                { error: { code: "llm_capacity", message: "late failure" } },
              )
            if (kind === "cancelled" || kind === "turn-timeout")
              return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal
                if (signal?.aborted) {
                  reject(signal.reason)
                  return
                }
                signal?.addEventListener("abort", () => reject(signal.reason), {
                  once: true,
                })
                startedSecond()
                if (kind === "cancelled") cancel.abort()
              })
            if (kind === "success-with-tool" && bCalls++ === 0)
              return sse({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "fixture-read-projects",
                          type: "function",
                          function: { name: "list_projects", arguments: "{}" },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              })
            return sse({
              choices: [{ delta: { content: "Recovered answer" } }],
            })
          },
        },
      },
      {
        heartbeatIntervalMs: 0,
        ...(kind === "budget-stop" ? { timeoutMs: 29_000 } : {}),
        ...(kind === "turn-timeout" ? { timeoutMs: 40_000 } : {}),
      },
    )
    const pendingBody = result.response.text()
    if (kind === "turn-timeout") {
      await secondStarted
      await vi.advanceTimersByTimeAsync(40_000)
    }
    const body = await pendingBody
    const run = await getAgentRun(db, actor, result.runId)
    const readTool = MCP_TOOLS.find((t) => t.id === "get_agent_run")
    if (!readTool) throw new Error("missing get_agent_run tool")
    const mcp = await runTool(
      readTool,
      {
        db,
        actor: {
          ...actor,
          credentialId: "fixture-reader",
          scopes: ["agent:read"],
        },
      },
      { runId: result.runId },
    )
    expect(mcp.isError).toBeUndefined()
    const content = mcp.content[0]
    if (content?.type !== "text") throw new Error("expected MCP text result")
    const wire = JSON.parse(content.text)
    expect(wire.events).toEqual(JSON.parse(JSON.stringify(run.events)))
    const markup = renderToStaticMarkup(
      <I18nProvider locale="pt-BR">
        <AgentRunTimeline events={run.events} />
      </I18nProvider>,
    )
    return { calls, models, body, run, markup, auditBeforeSecond }
  } finally {
    close()
  }
}

test.each([
  "exhausted",
  "fatal-second",
  "cancelled",
  "late-stream-error",
  "budget-stop",
  "turn-timeout",
])(
  "retains the first failed model in the public audit when %s",
  async (kind) => {
    const { calls, models, run, markup, auditBeforeSecond } =
      await fixture(kind)
    expect(calls).toEqual(kind === "budget-stop" ? models.slice(0, 1) : models)
    expect(run.status).toBe(kind === "cancelled" ? "cancelled" : "failed")
    if (kind !== "budget-stop")
      expect(auditBeforeSecond).toEqual(["model_fallback"])
    expect((markup.match(/role="alert"/g) ?? []).length).toBe(
      kind === "cancelled" ? 0 : 1,
    )
    expect(run.events.map((event) => event.type)).toEqual(
      kind === "cancelled"
        ? ["model_fallback"]
        : kind === "budget-stop"
          ? ["model_fallback", "model_fallback", "error"]
          : ["model_fallback", "error"],
    )
    expect(JSON.parse(run.events[0]?.payload ?? "null")).toEqual({
      model: models[0],
      category: "attempt_failed",
      status: 503,
    })
    expect(markup).toContain(
      kind === "budget-stop"
        ? `A cadeia parou após ${models[0]} porque o prazo não permitiu outra tentativa.`
        : `O modelo ${models[0]} falhou.`,
    )
    expect(markup).not.toContain("fixture refusal")
  },
)

test("a successful fallback remains an informational note and leaves tool tracing intact", async () => {
  const { calls, models, body, run, markup } =
    await fixture("success-with-tool")
  expect(calls).toEqual([models[0], models[1], models[1]])
  expect(visibleText(body)).toContain("Recovered answer")
  expect(run.status).toBe("completed")
  expect(markup).not.toContain('role="alert"')
  expect(markup).toContain(`O modelo ${models[0]} falhou.`)
  expect(stepsFromRunEvents(run.events)).toMatchObject([
    { name: "list_projects", status: "done", error: null },
  ])
  expect(
    run.events.filter((event) => event.type === "model_fallback"),
  ).toHaveLength(1)
})

test("a rejected audit insert does not block the next model or change the run status", async () => {
  const { calls, models, body, run } = await fixture("audit-write-fails")
  expect(calls).toEqual(models)
  expect(visibleText(body)).toContain("Recovered answer")
  expect(run.status).toBe("completed")
  expect(run.events.map((event) => event.type)).toEqual(["text"])
  expect(console.error).toHaveBeenCalledWith(
    "Could not record AI model fallback",
    expect.stringContaining("fixture audit write refused"),
  )
})

test.each([
  ["exhausted", 503, "retry_next", "errors.ai.providerFailed"],
  ["fatal-second", 400, "fatal", "errors.ai.providerFailed"],
  ["three-exhausted", 503, "retry_next", "errors.ai.providerFailed"],
  ["late-stream-error", undefined, "retry_next", "errors.ai.capacity"],
  ["single-exhausted", 503, "retry_next", "errors.ai.providerFailed"],
  ["network-second", undefined, "retry_next", "errors.ai.providerFailed"],
] as const)(
  "persists the terminal attempt in both readers after %s",
  async (kind, status, category, key) => {
    const { calls, models, run, markup } = await fixture(kind)
    expect(calls).toEqual(models)
    expect(run.status).toBe("failed")
    expect(markup.match(/role="alert"/g)).toHaveLength(1)
    expect(run.events.map((event) => event.type)).toEqual([
      ...models.slice(0, -1).map(() => "model_fallback"),
      "error",
    ])
    expect(JSON.parse(run.events.at(-1)?.payload ?? "null")).toEqual({
      key,
      model: models.at(-1),
      category,
      ...(status === undefined ? {} : { status }),
    })
    expect(JSON.stringify(run.events)).not.toContain("fixture refusal")
  },
)
