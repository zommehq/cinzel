import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, expect, test, vi } from "vitest"
import { AgentRunTimeline } from "@/components/app/agent-run-timeline"
import { stepsFromRunEvents } from "@/components/app/assistant-trace"
import { I18nProvider } from "@/lib/i18n/context"
import { runAgentChat } from "@/server/ai/run-chat"
import { getAgentRun } from "@/server/commands/agent-run"
import { createFileDb, seedOwner } from "@/server/test/memory-db"

const upstreamMessage = "private provider diagnostics"
const terminalError = "Não foi possível concluir a solicitação à IA."

afterEach(() => vi.restoreAllMocks())

function sse(frame: unknown) {
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

function fail(status: 503 | 429 | "capacity") {
  return status === "capacity"
    ? sse({ error: { code: "llm_capacity", message: upstreamMessage } })
    : Response.json({ error: { message: upstreamMessage } }, { status })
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

async function runCase(models: string[], respond: (model: string) => Response) {
  const { db, close } = createFileDb(":memory:")
  try {
    const { actor } = await seedOwner(db)
    vi.spyOn(console, "error").mockImplementation(() => {})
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
          fetchImpl: async (_url, init) => {
            const { model } = JSON.parse(String(init?.body))
            calls.push(model)
            return respond(model)
          },
        },
      },
      { heartbeatIntervalMs: 0 },
    )
    const body = await result.response.text()
    return { body, calls, run: await getAgentRun(db, actor, result.runId) }
  } finally {
    close()
  }
}

function timeline(
  events: Awaited<ReturnType<typeof getAgentRun>>["events"],
  locale: "pt-BR" | "en" = "pt-BR",
) {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <AgentRunTimeline events={events} />
    </I18nProvider>,
  )
}

test.each([503, 429, "capacity"] as const)(
  "renders recovery from %s as a note for the failed model",
  async (kind) => {
    const failed = `fixture/timeline-${kind}-a`
    const answered = `fixture/timeline-${kind}-b`
    const { body, calls, run } = await runCase([failed, answered], (model) =>
      model === failed
        ? fail(kind)
        : sse({ choices: [{ delta: { content: "Recovered answer" } }] }),
    )

    expect(calls).toEqual([failed, answered])
    expect(run).toMatchObject({
      status: "completed",
      model: answered,
      errorKey: null,
    })
    expect(visibleText(body)).toContain("Recovered answer")
    const markup = timeline(run.events)
    expect(markup).not.toContain('role="alert"')
    expect(markup).toContain(`O modelo ${failed} falhou.`)
    expect(timeline(run.events, "en")).toContain(`Model ${failed} failed.`)
    expect(markup).not.toContain(answered)
    expect(markup).not.toContain(upstreamMessage)
    expect(markup).not.toContain("tente novamente")
    expect(
      run.events.map(({ payload, type }) => ({
        payload: JSON.parse(payload),
        type,
      })),
    ).toEqual([
      {
        type: "model_fallback",
        payload: {
          model: failed,
          category: "attempt_failed",
          ...(kind === "capacity" ? {} : { status: kind }),
        },
      },
      { type: "text", payload: { text: "Recovered answer" } },
    ])
    expect(stepsFromRunEvents(run.events)).toEqual([])
  },
)

test.each([
  ["fixture/timeline-all-a", "fixture/timeline-all-b"],
  ["fixture/timeline-single-a"],
])(
  "renders only one terminal alert after the chain fails (%j)",
  async (...models) => {
    const { calls, run } = await runCase(models, () => fail(503))
    expect(calls).toEqual(models)
    expect(run).toMatchObject({
      status: "failed",
      errorKey: "errors.ai.providerFailed",
    })
    const advanced = models.length > 1
    expect(run.events.map(({ type }) => type)).toEqual(
      advanced ? ["model_fallback", "error"] : ["error"],
    )
    const markup = timeline(run.events)
    expect(markup.match(/role="alert"/g)).toHaveLength(1)
    expect(markup).toContain(terminalError)
    if (advanced) {
      expect(markup).toContain(`O modelo ${models[0]} falhou.`)
    } else {
      expect(markup).not.toContain("próximo modelo")
    }
    expect(markup).not.toContain(upstreamMessage)
  },
)
