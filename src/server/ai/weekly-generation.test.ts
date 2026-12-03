import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { applyDraft } from "@/server/commands/agent-draft"
import { getAgentRun } from "@/server/commands/agent-run"
import { createIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import { agentDraft, agentRun, projectUpdate } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { fakeAiFetch } from "./fake-fetch"
import { generateWeeklyProjectUpdate } from "./weekly-generation"

const NOW = new Date("2026-11-30T12:00:00.000Z")
const DAY_MS = 24 * 60 * 60 * 1000

const fakeEnv = (api: "responses" | "chat-completions" = "responses") =>
  ({
    AI_API: api,
    AI_PROVIDER: "fake",
    APP_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
    ENV: "test",
  }) as never

const offlineEnv = () =>
  ({
    APP_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
    ENV: "test",
  }) as never

/**
 * Gateway configuration with synthetic credentials only: no real endpoint is
 * ever contacted because every request goes through the injected fetch, and
 * the base URL is a reserved-invalid host to prove it.
 */
const gatewayEnv = (
  models: string[],
  key = "fixture-weekly-gateway-credential",
) =>
  ({
    AI_CHAT_BASE_URL: "https://weekly-gateway.invalid/v1",
    AI_CHAT_MODELS: models.join(","),
    AI_GATEWAY_API_KEY: key,
    APP_URL: "http://localhost:3000",
    BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
    ENV: "test",
  }) as never

/** True when the provider request already carries a tool result message. */
function hasToolResultMessage(init?: RequestInit): boolean {
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
  const messages = Array.isArray((body as { messages?: unknown }).messages)
    ? ((body as { messages: { role?: string }[] }).messages ?? [])
    : []
  return messages.some((message) => message?.role === "tool")
}

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now: NOW })
  const project = await createProject(db, {
    actor: owner.actor,
    name: "Cadence Project",
    now: NOW,
    status: "in_progress",
  })
  await createIssue(db, {
    actor: owner.actor,
    now: new Date(NOW.getTime() - 2 * DAY_MS),
    projectId: project.id,
    teamId: owner.teamId,
    title: "Landed this week",
  })
  return { db, owner, project }
}

function generate(
  db: ReturnType<typeof createMemoryDb>,
  owner: Awaited<ReturnType<typeof seedOwner>>,
  projectId: string,
  env: ReturnType<typeof fakeEnv> = fakeEnv(),
  fetchImpl?: typeof fetch,
) {
  return generateWeeklyProjectUpdate(db, owner.actor, env, {
    ...(fetchImpl ? { fetchImpl } : {}),
    locale: "pt-BR",
    now: NOW,
    projectId,
  })
}

describe("weekly project update generation", () => {
  test("generates an audited run and a pending draft without publishing", async () => {
    const { db, owner, project } = await fixture()
    const result = await generate(db, owner, project.id)

    expect(result.deduped).toBe(false)
    expect(result.draft.kind).toBe("project.update")
    expect(result.draft.status).toBe("pending")
    expect(result.draft.targetId).toBe(project.id)
    const payload = JSON.parse(result.draft.payload)
    // The fake provider supplies the body; sources are the server's own.
    expect(payload.body).toBe("Resumo semanal para revisão.")
    expect(payload.projectId).toBe(project.id)
    expect(payload.sources.map((s: { type: string }) => s.type)).toContain(
      "issue",
    )
    expect(result.draft.runId).toBe(result.runId)

    // The run is audited to the member who asked, with the project context.
    const run = await getAgentRun(db, owner.actor, result.runId)
    expect(run.status).toBe("completed")
    expect(run.actorUserId).toBe(owner.userId)
    expect(run.contextType).toBe("project")
    expect(run.contextId).toBe(project.id)
    expect(
      run.events.map((event) => event.name).includes("propose_weekly_update"),
    ).toBe(true)

    // Generating publishes nothing: the approval posts the update.
    expect(await db.select().from(projectUpdate)).toEqual([])

    // Publishing happens only through the normal draft approval.
    const applied = await applyDraft(db, owner.actor, {
      draftId: result.draft.id,
      now: NOW,
    })
    expect(applied.status).toBe("applied")
    const updates = await db.select().from(projectUpdate)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.body).toBe("Resumo semanal para revisão.")
  })

  test("a provider failure fails the run and publishes nothing; the retry converges to one draft", async () => {
    const { db, owner, project } = await fixture()
    const failing: typeof fetch = async () =>
      new Response("upstream exploded", { status: 500 })
    await expect(
      generate(db, owner, project.id, fakeEnv(), failing),
    ).rejects.toMatchObject({ key: "errors.ai.providerFailed" })

    const [failedRun] = await db.select().from(agentRun)
    expect(failedRun?.status).toBe("failed")
    expect(failedRun?.errorKey).toBe("errors.ai.providerFailed")
    expect(await db.select().from(agentDraft)).toEqual([])
    expect(await db.select().from(projectUpdate)).toEqual([])

    // Retry after the failure: exactly one pending draft, no update.
    const first = await generate(db, owner, project.id)
    const second = await generate(db, owner, project.id)
    expect(second.deduped).toBe(true)
    expect(second.draft.id).toBe(first.draft.id)
    const drafts = await db.select().from(agentDraft)
    expect(drafts).toHaveLength(1)
    expect(await db.select().from(projectUpdate)).toEqual([])
  })

  test("concurrent generations converge on exactly one pending weekly draft", async () => {
    const { db, owner, project } = await fixture()
    const outcomes = await Promise.allSettled([
      generate(db, owner, project.id),
      generate(db, owner, project.id),
    ])
    const weeklyDrafts = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.kind, "project.update"))
    expect(weeklyDrafts).toHaveLength(1)
    // Both callers end with the same pending draft (the winner's or the
    // deduped read of it); neither published anything.
    for (const outcome of outcomes) {
      expect(outcome.status).toBe("fulfilled")
      if (outcome.status === "fulfilled") {
        expect(outcome.value.draft.id).toBe(weeklyDrafts[0]?.id)
      }
    }
    expect(await db.select().from(projectUpdate)).toEqual([])
  })

  test("a run whose model proposed nothing reports it and leaves no draft", async () => {
    const { db, owner, project } = await fixture()
    // The provider answers with plain text and never calls the tool.
    const noTool: typeof fetch = async (_input, init) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {}
      const hasToolResult = Array.isArray(
        (body as { messages?: unknown[] }).messages,
      )
        ? ((body as { messages: unknown[] }).messages ?? []).some(
            (message) =>
              typeof message === "object" &&
              message !== null &&
              (message as { role?: string }).role === "tool",
          )
        : false
      const content = hasToolResult
        ? "Done."
        : // First turn: answer as text only, no tool call.
          "The week looks fine."
      const chunk = `data: ${JSON.stringify({
        id: "chatcmpl-nobody",
        object: "chat.completion.chunk",
        created: 0,
        model: "stub",
        choices: [
          {
            index: 0,
            delta: hasToolResult ? { content } : { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
      })}\n\n`
      return new Response(`${chunk}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    }
    await expect(
      generate(db, owner, project.id, fakeEnv("chat-completions"), noTool),
    ).rejects.toMatchObject({ key: "errors.weeklyProjectUpdate.noDraft" })
    expect(await db.select().from(agentDraft)).toEqual([])
    expect(await db.select().from(projectUpdate)).toEqual([])
    const [run] = await db.select().from(agentRun)
    expect(run?.status).toBe("failed")
    expect(run?.errorKey).toBe("errors.weeklyProjectUpdate.noDraft")
  })

  test("a disabled AI answers the normal 503 before any record is created", async () => {
    const { db, owner, project } = await fixture()
    await expect(
      generate(db, owner, project.id, offlineEnv()),
    ).rejects.toMatchObject({ key: "errors.ai.notConfigured" })
    expect(await db.select().from(agentRun)).toEqual([])
    expect(await db.select().from(agentDraft)).toEqual([])
  })

  test("a member who cannot read the project generates nothing", async () => {
    const { db, project } = await fixture()
    const stranger = await seedOwner(db, { now: NOW })
    await expect(
      generateWeeklyProjectUpdate(db, stranger.actor, fakeEnv(), {
        locale: "pt-BR",
        now: NOW,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    expect(await db.select().from(agentRun)).toEqual([])
    expect(await db.select().from(agentDraft)).toEqual([])
  })

  test("generation reflects sources collected at call time, not stale ones", async () => {
    const { db, owner, project } = await fixture()
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Manual checkpoint published first",
      health: "at_risk",
      now: new Date(NOW.getTime() - 1 * DAY_MS),
      projectId: project.id,
    })
    const result = await generate(db, owner, project.id)
    const payload = JSON.parse(result.draft.payload)
    const types = payload.sources.map((s: { type: string }) => s.type)
    expect(types).toContain("update")
    expect(
      payload.sources.some((s: { ref: string }) => s.ref === "project"),
    ).toBe(true)
  })

  test("the gateway fallback proposes on the second model with the first audited", async () => {
    const { db, owner, project } = await fixture()
    const gatewayKey = "fixture-weekly-gateway-credential"
    const models = ["fixture/weekly-first", "fixture/weekly-second"]
    const seen: string[] = []
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const gatewayFetch: typeof fetch = async (url, init) => {
        const model = String(
          (JSON.parse(String(init?.body)) as { model?: string }).model,
        )
        seen.push(model)
        if (model === models[0])
          // The key rides inside the failure message: any leak of raw
          // provider text into rows or logs is caught by the last assertion.
          return Response.json(
            { error: { message: `unavailable behind ${gatewayKey}` } },
            { status: 503 },
          )
        return fakeAiFetch(url, init)
      }
      const result = await generate(
        db,
        owner,
        project.id,
        gatewayEnv(models, gatewayKey),
        gatewayFetch,
      )

      // The first model answers 503 before producing anything; the second
      // commits by calling propose_weekly_update, then closes the turn.
      expect(seen).toEqual([models[0], models[1], models[1]])
      expect(result.deduped).toBe(false)
      expect(result.draft.kind).toBe("project.update")
      expect(result.draft.status).toBe("pending")

      const run = await getAgentRun(db, owner.actor, result.runId)
      expect(run.status).toBe("completed")
      // The run records the model that really answered, and the fallback
      // that skipped the first one.
      expect(run.model).toBe(models[1])
      expect(
        run.events.map((event) => ({
          payload: JSON.parse(event.payload),
          type: event.type,
        })),
      ).toContainEqual({
        payload: { category: "attempt_failed", model: models[0], status: 503 },
        type: "model_fallback",
      })

      // One pending draft, zero published updates: fallback changes
      // neither the slot guard nor the draft/publish split.
      expect(await db.select().from(agentDraft)).toHaveLength(1)
      expect(await db.select().from(projectUpdate)).toEqual([])

      // The synthetic credential never reaches audit rows or the log path.
      expect(
        JSON.stringify([run.contexts, run.drafts, run.events, log.mock.calls]),
      ).not.toContain(gatewayKey)
    } finally {
      log.mockRestore()
    }
  })

  test("a gateway chain that never proposes keeps the provider failure public", async () => {
    const { db, owner, project } = await fixture()
    const models = ["fixture/weekly-dead-a", "fixture/weekly-dead-b"]
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const deadFetch: typeof fetch = async () =>
        Response.json(
          { error: { message: "upstream unavailable" } },
          { status: 500 },
        )
      await expect(
        generate(db, owner, project.id, gatewayEnv(models), deadFetch),
      ).rejects.toMatchObject({ key: "errors.ai.providerFailed" })
      const [run] = await db.select().from(agentRun)
      expect(run?.status).toBe("failed")
      expect(run?.errorKey).toBe("errors.ai.providerFailed")
      // No model committed, so the run keeps the chain's first model.
      expect(run?.model).toBe(models[0])
      expect(await db.select().from(agentDraft)).toEqual([])
      expect(await db.select().from(projectUpdate)).toEqual([])
    } finally {
      log.mockRestore()
    }
  })

  test("a provider error after the persisted proposal returns the draft with the failure audited", async () => {
    const { db, owner, project } = await fixture()
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      // The seam fails the provider only after the propose tool already
      // landed its draft: the next request carries the tool result.
      const lateFailure: typeof fetch = async (url, init) => {
        if (hasToolResultMessage(init))
          return Response.json(
            { error: { message: "late upstream failure" } },
            { status: 500 },
          )
        return fakeAiFetch(url, init)
      }
      // The proposal is persisted work: the caller receives the draft even
      // though the provider failed on the closing turn.
      const result = await generate(
        db,
        owner,
        project.id,
        fakeEnv("chat-completions"),
        lateFailure,
      )
      expect(result.deduped).toBe(false)
      expect(result.draft.kind).toBe("project.update")
      expect(result.draft.status).toBe("pending")

      // The failure keeps its trail: the run is failed with its key and one
      // error event; only the raw provider text is kept out of the rows.
      const run = await getAgentRun(db, owner.actor, result.runId)
      expect(run.status).toBe("failed")
      expect(run.errorKey).toBe("errors.ai.providerFailed")
      expect(run.events.filter((e) => e.type === "error")).toHaveLength(1)
      expect(run.drafts).toHaveLength(1)
      expect(JSON.stringify([run.events, run.drafts])).not.toContain(
        "late upstream failure",
      )

      // A retry answers the persisted draft, never a second proposal.
      const again = await generate(
        db,
        owner,
        project.id,
        fakeEnv("chat-completions"),
        lateFailure,
      )
      expect(again.deduped).toBe(true)
      expect(again.draft.id).toBe(result.draft.id)
      expect(await db.select().from(agentDraft)).toHaveLength(1)

      // Review stays mandatory: nothing published until the approval.
      expect(await db.select().from(projectUpdate)).toEqual([])
      const applied = await applyDraft(db, owner.actor, {
        draftId: result.draft.id,
        now: NOW,
      })
      expect(applied.status).toBe("applied")
      expect(await db.select().from(projectUpdate)).toHaveLength(1)
    } finally {
      log.mockRestore()
    }
  })

  test("a concurrent decision answers nothing: the next generation proposes a fresh draft", async () => {
    const { db, owner, project } = await fixture()
    const first = await generate(db, owner, project.id)

    // A reviewer decides while the requester is still on the way to the
    // run page: the decided draft is no one's pending answer anymore.
    await applyDraft(db, owner.actor, { draftId: first.draft.id, now: NOW })
    expect(await db.select().from(projectUpdate)).toHaveLength(1)

    // A new generation is not answered by the decided draft: it opens a
    // fresh run and proposes a new pending draft.
    const second = await generate(db, owner, project.id)
    expect(second.deduped).toBe(false)
    expect(second.runId).not.toBe(first.runId)
    expect(second.draft.status).toBe("pending")

    // The approval remains the only publication path: still exactly one
    // update, posted when the concurrent review applied the first draft.
    expect(await db.select().from(projectUpdate)).toHaveLength(1)
  })
})
