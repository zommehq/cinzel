import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, test, vi } from "vitest"
import { AgentRunTimeline } from "@/components/app/agent-run-timeline"
import { I18nProvider } from "@/lib/i18n/context"
import { runAgentChat } from "@/server/ai/run-chat"
import * as commands from "@/server/commands/agent-run"
import { MCP_TOOLS, runTool } from "@/server/mcp-tools"
import { createFileDb, seedOwner } from "@/server/test/memory-db"

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})
async function delayedAudit(kind: string) {
  const { db, close } = createFileDb(":memory:")
  let release = () => {}
  const acknowledged = new Promise<void>((resolve) => {
    release = resolve
  })
  let notify = () => {}
  const persisted = new Promise<void>((resolve) => {
    notify = resolve
  })
  let delayed = false
  const realAppend = commands.appendAgentRunEvent
  try {
    const { actor } = await seedOwner(db)
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "info").mockImplementation(() => {})
    vi.spyOn(commands, "appendAgentRunEvent").mockImplementation(
      async (...args) => {
        const result = await realAppend(...args)
        if (args[2].type === "model_fallback" && !delayed) {
          delayed = true
          notify()
          await acknowledged
        }
        return result
      },
    )
    if (kind !== "cancel" && kind !== "success")
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "performance"],
      })
    const cancel = new AbortController()
    const models = [`probe/ack-${kind}-a`, `probe/ack-${kind}-b`]
    const calls: string[] = []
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
            return model === models[0]
              ? Response.json(
                  { error: { message: "fixture refusal" } },
                  { status: 503 },
                )
              : new Response(
                  'data: {"choices":[{"delta":{"content":"Recovered answer"}}]}\n\ndata: [DONE]\n\n',
                  { headers: { "content-type": "text/event-stream" } },
                )
          },
        },
      },
      {
        heartbeatIntervalMs: 0,
        ...(kind === "budget" || kind === "timeout"
          ? { timeoutMs: 40_000 }
          : {}),
      },
    )
    let bodySettled = false
    const bodyPromise = result.response.text().then((body) => {
      bodySettled = true
      return body
    })
    await persisted
    if (kind === "cancel") cancel.abort()
    if (kind === "budget") await vi.advanceTimersByTimeAsync(11_000)
    if (kind === "timeout") await vi.advanceTimersByTimeAsync(40_000)
    await Promise.resolve()
    const blocked = {
      calls: [...calls],
      bodySettled,
      status: (await commands.getAgentRun(db, actor, result.runId)).status,
    }
    release()
    await bodyPromise
    const run = await commands.getAgentRun(db, actor, result.runId)
    const tool = MCP_TOOLS.find((tool) => tool.id === "get_agent_run")
    if (!tool) throw new Error("missing get_agent_run tool")
    const wire = await runTool(
      tool,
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
    expect(wire.isError).toBeUndefined()
    const content = wire.content[0]
    if (content?.type !== "text") throw new Error("expected MCP text result")
    expect(JSON.parse(content.text).events).toEqual(
      JSON.parse(JSON.stringify(run.events)),
    )
    const pt = renderToStaticMarkup(
      <I18nProvider locale="pt-BR">
        <AgentRunTimeline events={run.events} />
      </I18nProvider>,
    )
    const en = renderToStaticMarkup(
      <I18nProvider locale="en">
        <AgentRunTimeline events={run.events} />
      </I18nProvider>,
    )
    return { calls, models, run, pt, en, blocked }
  } finally {
    release()
    close()
  }
}

test.each(["cancel", "budget", "timeout"])(
  "does not claim a next-model transition that never occurred during audit %s",
  async (kind) => {
    const { calls, models, run, pt, en, blocked } = await delayedAudit(kind)
    expect(blocked).toEqual({
      calls: [models[0]],
      bodySettled: false,
      status: "running",
    })
    expect(calls).toEqual([models[0]])
    expect(run.status).toBe(kind === "cancel" ? "cancelled" : "failed")
    expect(pt).not.toContain("a cadeia seguiu para o próximo modelo")
    expect(en).not.toContain("the chain moved to the next model")
    const audit = run.events.map((event) => ({
      type: event.type,
      payload: JSON.parse(event.payload),
    }))
    expect(audit[0]).toEqual({
      type: "model_fallback",
      payload: { model: models[0], category: "attempt_failed", status: 503 },
    })
    if (kind === "cancel") {
      expect(audit).toHaveLength(1)
    } else {
      expect(audit.map((event) => event.type)).toEqual([
        "model_fallback",
        "model_fallback",
        "error",
      ])
      expect(audit[1]?.payload).toEqual({
        model: models[0],
        category: "turn_budget",
        status: 503,
      })
      expect(audit[2]?.payload).toMatchObject({ model: models[0] })
    }
  },
)

test("a delayed but successful audit continues the next model and produces an accurate note", async () => {
  const { calls, models, run, pt, en } = await delayedAudit("success")
  expect(calls).toEqual(models)
  expect(run.status).toBe("completed")
  expect(pt).toContain(`O modelo ${models[0]} falhou.`)
  expect(en).toContain(`Model ${models[0]} failed.`)
  expect(pt).not.toContain("a cadeia seguiu para o próximo modelo")
  expect(en).not.toContain("the chain moved to the next model")
  expect(pt).not.toContain('role="alert"')
})
