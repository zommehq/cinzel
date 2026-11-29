import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import { startAgentRun } from "@/server/commands/agent-run"
import { createIssue, deleteIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import { agentRun, agentRunContext, agentRunEvent } from "@/server/db/schema"
import { MCP_TOOLS, type McpActor, runTool } from "@/server/mcp-tools"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { handleAiChatRequest } from "./chat-http"
import { loadRunContext } from "./context"
import { fakeAiFetch } from "./fake-fetch"
import { runAgentChat } from "./run-chat"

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

const testEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
} as const

function request(
  prompt: string,
  origin?: string,
  context?: unknown,
  contexts?: unknown,
) {
  return new Request("http://localhost:3000/ai/chat", {
    body: JSON.stringify({
      context: [],
      forwardedProps: {
        locale: "pt-BR",
        ...(context !== undefined ? { context } : {}),
        ...(contexts !== undefined ? { contexts } : {}),
      },
      messages: [
        { content: "Older prompt ignored", id: "message-older", role: "user" },
        { content: prompt, id: "message-latest", role: "user" },
      ],
      runId: "client-run-id",
      threadId: "client-thread-id",
      tools: [],
    }),
    headers: {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
    },
    method: "POST",
  })
}

function dependencies(
  db: ReturnType<typeof createMemoryDb>,
  actor: WorkspaceActor | null,
  now = new Date("2026-09-25T15:00:00.000Z"),
) {
  return {
    db,
    env: testEnv,
    now: () => now,
    resolveActor: async () => actor,
  }
}

describe("POST /ai/chat HTTP handler", () => {
  test("invalid contexts cannot create a 21st failed run or call the provider", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let providerCalls = 0
    const deps = {
      ...dependencies(db, owner.actor),
      runChat: (
        input: Parameters<typeof runAgentChat>[0],
        options: Parameters<typeof runAgentChat>[1],
      ) =>
        runAgentChat(
          {
            ...input,
            input: {
              ...input.input,
              fetchImpl: async (...args) => {
                providerCalls += 1
                return fakeAiFetch(...args)
              },
            },
          },
          options,
        ),
    }
    const contexts = [
      { type: "project", id: "missing" },
      { type: "issue", id: "also-missing" },
    ]
    const statuses: number[] = []
    for (let index = 0; index < 21; index += 1) {
      const response = await handleAiChatRequest(
        request("Review", undefined, undefined, contexts),
        deps,
      )
      statuses.push(response.status)
      const body = await response.json()
      expect(body).toMatchObject({
        key:
          index < 20
            ? "errors.agentRun.contextNotFound"
            : "errors.ai.rateLimited",
      })
    }
    expect(statuses).toEqual([...Array.from({ length: 20 }, () => 404), 429])
    expect(await db.select().from(agentRun)).toHaveLength(20)
    expect(await db.select().from(agentRunContext)).toHaveLength(40)
    const valid = await handleAiChatRequest(
      request("Review", undefined, undefined, []),
      deps,
    )
    expect(valid.status).toBe(429)
    expect(providerCalls).toBe(0)
  })

  test("two invalid requests competing for the last hourly slot create at most one run", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const deps = dependencies(db, owner.actor)
    for (let index = 0; index < 19; index += 1) {
      await startAgentRun(db, owner.actor, {
        contextType: "none",
        model: "fake",
        now: deps.now(),
        prompt: "Existing",
        provider: "fake",
      })
    }
    const responses = await Promise.all(
      Array.from({ length: 2 }, () =>
        handleAiChatRequest(
          request("Review", undefined, undefined, [
            { type: "project", id: "missing" },
          ]),
          deps,
        ),
      ),
    )
    expect(responses.map((response) => response.status).sort()).toEqual([
      404, 429,
    ])
    await Promise.all(responses.map((response) => response.text()))
    expect(await db.select().from(agentRun)).toHaveLength(20)
    expect(await db.select().from(agentRunContext)).toHaveLength(1)
  })

  test.each([129, 60_000])(
    "rejects ids of length %i in both transports before any query",
    async (length) => {
      const queries: string[] = []
      const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
      const owner = await seedOwner(db)
      const deps = dependencies(db, owner.actor)
      for (const legacy of [false, true]) {
        queries.length = 0
        const context = { type: "project", id: "x".repeat(length) }
        const response = await handleAiChatRequest(
          request(
            "Review",
            undefined,
            legacy ? context : undefined,
            legacy ? undefined : [{ type: "issue", id: "first" }, context],
          ),
          deps,
        )
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({
          key: legacy
            ? "errors.ai.promptInvalid"
            : "errors.agentRun.contextsInvalid",
        })
        expect(queries).toEqual([])
        expect(await db.select().from(agentRun)).toEqual([])
        expect(await db.select().from(agentRunContext)).toEqual([])
      }
    },
  )

  test("accepts 128-character ids through legacy and list validation", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const context = { type: "project", id: "x".repeat(128) }
    for (const legacy of [false, true]) {
      const response = await handleAiChatRequest(
        request(
          "Review",
          undefined,
          legacy ? context : undefined,
          legacy ? undefined : [context],
        ),
        dependencies(db, owner.actor),
      )
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({
        key: "errors.agentRun.contextNotFound",
      })
    }
    expect(await db.select().from(agentRun)).toHaveLength(1)
  })

  test("own trash audits all pairs with 400 while foreign and missing issues have identical 404 bodies", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Primary",
    })
    const own = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Own trash",
    })
    const foreign = await createIssue(db, {
      actor: outsider.actor,
      teamId: outsider.teamId,
      title: "Foreign trash",
    })
    await deleteIssue(db, { actor: owner.actor, issueId: own.id })
    await deleteIssue(db, { actor: outsider.actor, issueId: foreign.id })
    let providerCalls = 0
    const deps = {
      ...dependencies(db, owner.actor),
      runChat: (
        input: Parameters<typeof runAgentChat>[0],
        options: Parameters<typeof runAgentChat>[1],
      ) =>
        runAgentChat(
          {
            ...input,
            input: {
              ...input.input,
              fetchImpl: async (...args) => {
                providerCalls += 1
                return fakeAiFetch(...args)
              },
            },
          },
          options,
        ),
    }
    const bodies: unknown[] = []
    for (const [index, id] of [own.id, foreign.id, "missing-issue"].entries()) {
      const contexts = [
        { type: "project", id: project.id },
        { type: "issue", id },
      ]
      const response = await handleAiChatRequest(
        request("Review", undefined, undefined, contexts),
        deps,
      )
      expect(response.status).toBe(index === 0 ? 400 : 404)
      const body = await response.json()
      bodies.push(body)
      expect(body).toEqual({
        code: index === 0 ? "VALIDATION" : "NOT_FOUND",
        key:
          index === 0
            ? "errors.issue.deleted"
            : "errors.agentRun.contextNotFound",
      })
      const runs = await db.select().from(agentRun)
      expect(runs).toHaveLength(index + 1)
      const run = runs[index]
      expect(run).toMatchObject({
        contextId: project.id,
        contextType: "project",
        errorKey:
          index === 0
            ? "errors.issue.deleted"
            : "errors.agentRun.contextNotFound",
        status: "failed",
      })
      expect(
        await db
          .select()
          .from(agentRunContext)
          .where(eq(agentRunContext.runId, run.id)),
      ).toMatchObject(
        contexts.map((context, position) => ({
          contextId: context.id,
          contextType: context.type,
          position,
        })),
      )
    }
    expect(bodies[1]).toEqual(bodies[2])
    expect(providerCalls).toBe(0)
  })

  test("a list issue trashed after reservation keeps the domain error and the complete audit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Trash after reservation",
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Primary",
    })
    let providerCalls = 0
    const response = await handleAiChatRequest(
      request("Review", undefined, undefined, [
        { type: "project", id: project.id },
        { type: "issue", id: issue.id },
      ]),
      {
        ...dependencies(db, owner.actor),
        runChat: (input, options) =>
          runAgentChat(
            {
              ...input,
              input: {
                ...input.input,
                fetchImpl: async (...args) => {
                  providerCalls += 1
                  return fakeAiFetch(...args)
                },
              },
            },
            {
              ...options,
              loadContext: async (...args) => {
                await deleteIssue(db, { actor: owner.actor, issueId: issue.id })
                return loadRunContext(...args)
              },
            },
          ),
      },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ key: "errors.issue.deleted" })
    expect(await db.select().from(agentRun)).toMatchObject([
      {
        status: "failed",
        errorKey: "errors.issue.deleted",
        contextId: project.id,
      },
    ])
    expect(await db.select().from(agentRunContext)).toHaveLength(2)
    expect(providerCalls).toBe(0)
  })

  test("two contexts reach the provider prompt, audit rows and both MCP reads in order", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createProject(db, {
      actor: owner.actor,
      name: "First selected roadmap",
    })
    const second = await createProject(db, {
      actor: owner.actor,
      name: "Second selected roadmap",
    })
    const contexts = [
      { type: "project", id: first.id },
      { type: "project", id: second.id },
    ]
    const providerBodies: string[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      providerBodies.push(String(init?.body ?? ""))
      return fakeAiFetch(input, init)
    }
    const response = await handleAiChatRequest(
      request("Write a plan", undefined, undefined, contexts),
      {
        ...dependencies(db, owner.actor),
        runChat: (input, deps) =>
          runAgentChat(
            { ...input, input: { ...input.input, fetchImpl } },
            deps,
          ),
      },
    )
    await response.text()
    expect(response.status).toBe(200)
    const runId = response.headers.get("x-agent-run-id")
    const prompt = providerBodies.join("\n")
    expect(prompt).toContain("First selected roadmap")
    expect(prompt).toContain("Second selected roadmap")
    expect(prompt.indexOf("First selected roadmap")).toBeLessThan(
      prompt.indexOf("Second selected roadmap"),
    )
    expect(await db.select().from(agentRunContext)).toMatchObject([
      { runId, position: 0, contextType: "project", contextId: first.id },
      { runId, position: 1, contextType: "project", contextId: second.id },
    ])
    const actor: McpActor = {
      ...owner.actor,
      credentialId: "test",
      kind: "ai_agent",
      scopes: ["agent:read"],
    }
    for (const id of ["get_agent_run", "list_agent_runs"]) {
      const tool = MCP_TOOLS.find((item) => item.id === id)
      if (!tool) throw new Error(`Missing tool ${id}`)
      const result = await runTool(
        tool,
        { actor, db },
        id === "get_agent_run" ? { runId } : {},
      )
      const payload = JSON.parse(result.content[0]?.text ?? "null")
      expect(result.isError).not.toBe(true)
      expect(
        id === "get_agent_run" ? payload.contexts : payload.items[0].contexts,
      ).toEqual(contexts)
    }
  })

  test("a foreign second context refuses the entire run and audits failure without provider calls", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const first = await createProject(db, { actor: owner.actor, name: "Local" })
    const second = await createProject(db, {
      actor: outsider.actor,
      name: "Foreign",
    })
    let providerCalls = 0
    const response = await handleAiChatRequest(
      request("Write a plan", undefined, undefined, [
        { type: "project", id: first.id },
        { type: "project", id: second.id },
      ]),
      {
        ...dependencies(db, owner.actor),
        runChat: (input, deps) =>
          runAgentChat(
            {
              ...input,
              input: {
                ...input.input,
                fetchImpl: async (...args) => {
                  providerCalls += 1
                  return fakeAiFetch(...args)
                },
              },
            },
            deps,
          ),
      },
    )
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      key: "errors.agentRun.contextNotFound",
    })
    expect(providerCalls).toBe(0)
    expect(await db.select().from(agentRun)).toMatchObject([
      { status: "failed", errorKey: "errors.agentRun.contextNotFound" },
    ])
  })

  test("the legacy single context still reaches the prompt and is the primary audit context", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Legacy roadmap",
    })
    const providerBodies: string[] = []
    const response = await handleAiChatRequest(
      request("Write a plan", undefined, { type: "project", id: project.id }),
      {
        ...dependencies(db, owner.actor),
        runChat: (input, deps) =>
          runAgentChat(
            {
              ...input,
              input: {
                ...input.input,
                fetchImpl: async (url, init) => {
                  providerBodies.push(String(init?.body ?? ""))
                  return fakeAiFetch(url, init)
                },
              },
            },
            deps,
          ),
      },
    )
    await response.text()
    expect(response.status).toBe(200)
    expect(providerBodies.join("\n")).toContain("Legacy roadmap")
    expect(await db.select().from(agentRun)).toMatchObject([
      { contextType: "project", contextId: project.id, status: "completed" },
    ])
  })

  test.each([
    null,
    {},
    "bad",
    [null],
    [{ type: "none", id: "x" }],
    [
      { type: "issue", id: "x" },
      { type: "issue", id: "x" },
    ],
    Array.from({ length: 6 }, (_, id) => ({ type: "issue", id: String(id) })),
    [{ type: "issue", id: "" }],
    [{ type: "other", id: "x" }],
    [{ type: "issue", id: 12 }],
  ])("refuses malformed context lists: %j", async (contexts) => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const response = await handleAiChatRequest(
      request("Write a plan", undefined, undefined, contexts),
      dependencies(db, owner.actor),
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      key: "errors.agentRun.contextsInvalid",
    })
    expect(await db.select().from(agentRun)).toEqual([])
  })

  test("accepts exactly five distinct contexts", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const projects = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        createProject(db, {
          actor: owner.actor,
          name: `Selected project ${index}`,
        }),
      ),
    )
    const response = await handleAiChatRequest(
      request(
        "Write a plan",
        undefined,
        undefined,
        projects.map(({ id }) => ({ id, type: "project" })),
      ),
      dependencies(db, owner.actor),
    )
    await response.text()
    expect(response.status).toBe(200)
    expect(await db.select().from(agentRunContext)).toHaveLength(5)
  })

  test("an empty contexts list overrides an invalid legacy context", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const response = await handleAiChatRequest(
      request("Write a plan", undefined, { type: "invalid" }, []),
      dependencies(db, owner.actor),
    )
    await response.text()
    expect(response.status).toBe(200)
    expect(await db.select().from(agentRun)).toMatchObject([
      { contextType: "none", contextId: null },
    ])
  })

  test("returns 401 without an authenticated workspace actor", async () => {
    const db = createMemoryDb()
    const response = await handleAiChatRequest(request("Write a plan"), {
      ...dependencies(db, null),
    })

    expect(response.status).toBe(401)
  })

  test.each(["", " ", "x".repeat(8_001)])(
    "rejects an empty or overlong prompt",
    async (prompt) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const response = await handleAiChatRequest(request(prompt), {
        ...dependencies(db, owner.actor),
      })

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        key: "errors.ai.promptInvalid",
      })
    },
  )

  test("returns 403 for an untrusted Origin", async () => {
    const db = createMemoryDb()
    const response = await handleAiChatRequest(
      request("Write a plan", "https://untrusted.example"),
      { ...dependencies(db, null) },
    )

    expect(response.status).toBe(403)
  })

  test("returns 429 at twenty runs in the previous hour", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-09-25T15:00:00.000Z")
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        startAgentRun(db, owner.actor, {
          contextType: "none",
          model: "test-model",
          now: new Date(now.getTime() - index),
          prompt: "previous request",
          provider: "fake",
        }),
      ),
    )
    const response = await handleAiChatRequest(request("Write a plan"), {
      ...dependencies(db, owner.actor, now),
    })

    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({
      key: "errors.ai.rateLimited",
    })
  })

  // Mutation captured: removing the byte cap turns this 413 into a later validation error.
  test("rejects a request body above 64 KiB without trusting Content-Length", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const body = JSON.stringify({ padding: "x".repeat(70 * 1024) })
    const response = await handleAiChatRequest(
      new Request("http://localhost:3000/ai/chat", {
        body,
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      dependencies(db, owner.actor),
    )

    expect(response.status).toBe(413)
    expect(await response.json()).toMatchObject({
      key: "errors.ai.promptInvalid",
    })
  })

  // Mutation captured: skipping the context precheck would persist a failed run.
  test("returns the same 404 without reserving a run for invalid contexts", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const foreignProject = await createProject(db, {
      actor: outsider.actor,
      name: "Foreign project",
    })
    const now = new Date("2026-09-25T15:00:00.000Z")
    const foreignResponse = await handleAiChatRequest(
      request("Write a plan", undefined, {
        id: foreignProject.id,
        type: "project",
      }),
      dependencies(db, owner.actor, now),
    )
    const missingResponse = await handleAiChatRequest(
      request("Write a plan", undefined, {
        id: "missing-project-id",
        type: "project",
      }),
      dependencies(db, owner.actor, now),
    )
    const runs = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.actorUserId, owner.userId))

    expect(foreignResponse.status).toBe(404)
    expect(missingResponse.status).toBe(404)
    expect(await foreignResponse.json()).toEqual(await missingResponse.json())
    expect(runs).toEqual([])
    expect(await db.select().from(agentRunEvent)).toEqual([])
  })

  // Mutation captured: accepting an incomplete type/id pair reaches the provider.
  test("rejects contexts with an invalid type/id pair before calling the provider", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    let fetchCalls = 0
    const fetchImpl: typeof fetch = async () => {
      fetchCalls += 1
      return Response.json(
        { error: { message: "Unexpected provider request" } },
        { status: 500 },
      )
    }
    const runChat: typeof runAgentChat = (input, runDependencies) =>
      runAgentChat(
        { ...input, input: { ...input.input, fetchImpl } },
        runDependencies,
      )
    const contexts = [
      { type: "project" },
      { type: "project", id: null },
      { type: "none", id: "some-id" },
    ]
    const responses: Response[] = []
    for (const context of contexts) {
      responses.push(
        await handleAiChatRequest(request("Write a plan", undefined, context), {
          ...dependencies(db, owner.actor),
          runChat,
        }),
      )
    }
    const responseBodies = await Promise.all(
      responses.map((response) => response.text()),
    )
    const runs = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.actorUserId, owner.userId))

    expect(fetchCalls).toBe(0)
    expect(responses.map((response) => response.status)).toEqual([
      404, 404, 404,
    ])
    expect(responseBodies.map((body) => JSON.parse(body))).toEqual(
      Array.from({ length: contexts.length }, () => ({
        code: "NOT_FOUND",
        key: "errors.agentRun.contextNotFound",
      })),
    )
    expect(runs).toEqual([])
    expect(await db.select().from(agentRunEvent)).toEqual([])
  })

  test("returns a fake SSE stream and run header", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const response = await handleAiChatRequest(request("Write a plan"), {
      ...dependencies(db, owner.actor),
    })
    const runId = response.headers.get("x-agent-run-id")
    const body = await response.text()

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(runId).toBeTruthy()
    expect(visibleText(body)).toContain("Rascunho pronto para revisão.")
  })
})
