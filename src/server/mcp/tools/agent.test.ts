import { and, eq, ne } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { proposeDraft } from "@/server/commands/agent-draft"
import { startAgentRun } from "@/server/commands/agent-run"
import { activityEvent, agentDraft, artifact, intake } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { AGENT_TOOLS } from "./agent"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return {
    actor,
    db,
    teamId: seeded.teamId,
    userId: seeded.userId,
    workspaceId: seeded.workspaceId,
  }
}

async function makeRun(
  db: Awaited<ReturnType<typeof seedAgent>>["db"],
  actor: WorkspaceActor,
) {
  return startAgentRun(db, actor, {
    contextType: "none",
    model: "test-model",
    prompt: "Draft a change",
    provider: "fake",
    skillVersionIds: [],
  })
}

async function makePendingDraft(
  db: Awaited<ReturnType<typeof seedAgent>>["db"],
  actor: WorkspaceActor,
  teamId: string,
  kind: "intake.create" | "artifact.create" = "intake.create",
) {
  const run = await makeRun(db, actor)
  const draft =
    kind === "intake.create"
      ? await proposeDraft(db, {
          kind,
          payload: {
            context: "Initial context",
            expectedOutcome: "Initial result",
            teamId,
            title: "Initial title",
          },
          run,
        })
      : await proposeDraft(db, {
          kind,
          payload: {
            bodyMarkdown: "# Plan",
            kind: "spec",
            title: "Drafted doc",
          },
          run,
        })
  return { draft, run }
}

function byId(id: string) {
  const item = AGENT_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function notNull<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what} to exist`)
  return value
}

describe("agent tools: reads", () => {
  test("list_agent_runs pages the workspace runs and stays scoped", async () => {
    const { actor, db, teamId, workspaceId } = await seedAgent(["agent:read"])
    await makeRun(db, actor)
    await makeRun(db, actor)
    const result = parseText(
      await runTool(byId("list_agent_runs"), { actor, db }, { limit: 1 }),
    )
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ workspaceId })
    expect(typeof result.nextCursor).toBe("string")
    const page = parseText(
      await runTool(
        byId("list_agent_runs"),
        { actor, db },
        { cursor: result.nextCursor },
      ),
    )
    expect(page.items).toHaveLength(1)
    expect(page.items[0].id).not.toBe(result.items[0].id)
    // A run of another workspace does not appear.
    const foreign = await seedOwner(db)
    await makeRun(db, foreign.actor)
    const all = parseText(
      await runTool(byId("list_agent_runs"), { actor, db }, { limit: 50 }),
    )
    expect(all.items).toHaveLength(2)
    void teamId
  })

  test("list_pending_agent_runs groups the pending drafts by run", async () => {
    const { actor, db, teamId } = await seedAgent(["agent:read"])
    const { run } = await makePendingDraft(db, actor, teamId)
    await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Second",
        expectedOutcome: "Second result",
        teamId,
        title: "Second title",
      },
      run,
    })
    const result = parseText(
      await runTool(byId("list_pending_agent_runs"), { actor, db }, {}),
    )
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      draftCount: 2,
      prompt: "Draft a change",
      runId: run.id,
    })
    expect(result[0].startedAt).toBe(run.startedAt.toISOString())
  })

  test("get_agent_run returns the run with its drafts, events and skills; a foreign run is a not-found", async () => {
    const { actor, db, teamId } = await seedAgent(["agent:read"])
    const { draft, run } = await makePendingDraft(db, actor, teamId)
    const result = parseText(
      await runTool(byId("get_agent_run"), { actor, db }, { runId: run.id }),
    )
    expect(result).toMatchObject({ id: run.id, prompt: "Draft a change" })
    expect(result.drafts.map((item: { id: string }) => item.id)).toEqual([
      draft.id,
    ])
    expect(Array.isArray(result.events)).toBe(true)
    expect(result.skills).toEqual([])
    const foreign = await seedOwner(db)
    const foreignRun = await makeRun(db, foreign.actor)
    const refused = await runTool(
      byId("get_agent_run"),
      { actor, db },
      {
        runId: foreignRun.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      key: "errors.agentRun.notFound",
    })
  })
})

describe("agent tools: decisions", () => {
  test("apply_agent_draft applies the draft, records decidedBy and audits as ai_agent", async () => {
    const { actor, db, teamId, userId } = await seedAgent(["agent:write"])
    const { draft } = await makePendingDraft(
      db,
      actor,
      teamId,
      "artifact.create",
    )
    const result = parseText(
      await runTool(
        byId("apply_agent_draft"),
        { actor, db },
        {
          draftId: draft.id,
        },
      ),
    )
    expect(result).toMatchObject({
      decidedByUserId: userId,
      id: draft.id,
      status: "applied",
    })
    const created = notNull(
      await db.query.artifact.findFirst({
        where: eq(artifact.title, "Drafted doc"),
      }),
      "created artifact",
    )
    expect(created.createdByUserId).toBe(userId)
    // The decision activity keeps the agent kind in the audit trail.
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "agent_draft.applied"),
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actorKind: "ai_agent" })
    expect(events[0].actorUserId).toBe(userId)
    // The CAS: a second decision on the same draft is refused.
    const again = await runTool(
      byId("apply_agent_draft"),
      { actor, db },
      {
        draftId: draft.id,
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({
      key: "errors.draft.alreadyDecided",
    })
  })

  test("apply_agent_draft applies an intake.create draft as the key's user (M3b guard)", async () => {
    // Regression: applyIntakeDraft used to be human-only, so a keyed agent
    // applying its own intake draft failed with forbidden.
    const { actor, db, teamId, userId, workspaceId } = await seedAgent([
      "agent:write",
    ])
    const { draft } = await makePendingDraft(db, actor, teamId, "intake.create")
    const result = parseText(
      await runTool(
        byId("apply_agent_draft"),
        { actor, db },
        {
          draftId: draft.id,
        },
      ),
    )
    expect(result).toMatchObject({
      appliedRecordType: "intake",
      decidedByUserId: userId,
      id: draft.id,
      status: "applied",
    })
    // The intake is created in the workspace, authored by the key's user.
    const created = notNull(
      await db.query.intake.findFirst({
        where: and(
          eq(intake.sourceAgentDraftId, draft.id),
          eq(intake.workspaceId, workspaceId),
        ),
      }),
      "created intake",
    )
    expect(created).toMatchObject({
      createdByUserId: userId,
      origin: "ai_agent",
      status: "open",
      teamId,
      title: "Initial title",
    })
    // The audit records the agent kind and the key on both events.
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, created.id),
    })
    expect(events).toHaveLength(2)
    for (const event of events) {
      expect(event.actorCredentialId).toBe("key_1")
      expect(event.actorKind).toBe("ai_agent")
      expect(event.actorUserId).toBe(userId)
    }
    expect(events.map((event) => event.type).sort()).toEqual([
      "agent_draft.applied",
      "intake.created",
    ])
    // The CAS: a second apply of the same draft answers already-decided.
    const again = await runTool(
      byId("apply_agent_draft"),
      { actor, db },
      {
        draftId: draft.id,
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({
      key: "errors.draft.alreadyDecided",
    })
    expect(await db.select().from(intake)).toHaveLength(1)
  })

  test("apply_agent_draft of an unknown draft or one from another workspace is not found", async () => {
    const { actor, db, teamId } = await seedAgent(["agent:write"])
    const foreign = await seedOwner(db)
    const { draft } = await makePendingDraft(db, foreign.actor, foreign.teamId)
    const unknown = await runTool(
      byId("apply_agent_draft"),
      { actor, db },
      { draftId: "missing-draft" },
    )
    expect(unknown.isError).toBe(true)
    expect(parseText(unknown)).toMatchObject({
      code: "NOT_FOUND",
      key: "errors.draft.notFound",
    })
    const refused = await runTool(
      byId("apply_agent_draft"),
      { actor, db },
      {
        draftId: draft.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      code: "NOT_FOUND",
      key: "errors.draft.notFound",
    })
    const row = notNull(
      await db.query.agentDraft.findFirst({
        where: eq(agentDraft.id, draft.id),
      }),
      "foreign draft",
    )
    expect(row.status).toBe("pending")
    void teamId
  })

  test("reject_agent_draft rejects with a redacted reason and the CAS holds", async () => {
    const { actor, db, teamId, userId } = await seedAgent(["agent:write"])
    const { draft } = await makePendingDraft(db, actor, teamId)
    const result = parseText(
      await runTool(
        byId("reject_agent_draft"),
        { actor, db },
        {
          draftId: draft.id,
          reason: "wrong scope for this team",
        },
      ),
    )
    expect(result).toMatchObject({
      decidedByUserId: userId,
      id: draft.id,
      rejectReason: "wrong scope for this team",
      status: "rejected",
    })
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "agent_draft.rejected"),
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ actorKind: "ai_agent" })
    const again = await runTool(
      byId("reject_agent_draft"),
      { actor, db },
      {
        draftId: draft.id,
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({
      key: "errors.draft.alreadyDecided",
    })
  })

  test("reject_agent_run rejects every pending draft of the run in one call", async () => {
    const { actor, db, teamId, userId } = await seedAgent(["agent:write"])
    const { draft, run } = await makePendingDraft(db, actor, teamId)
    await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Second",
        expectedOutcome: "Second result",
        teamId,
        title: "Second title",
      },
      run,
    })
    const second = notNull(
      await db.query.agentDraft.findFirst({
        where: and(eq(agentDraft.runId, run.id), ne(agentDraft.id, draft.id)),
      }),
      "second draft",
    )
    const result = parseText(
      await runTool(
        byId("reject_agent_run"),
        { actor, db },
        {
          runId: run.id,
          reason: "stop here",
        },
      ),
    )
    expect(result).toMatchObject({ id: run.id })
    const rows = await db.query.agentDraft.findMany({
      where: eq(agentDraft.runId, run.id),
    })
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.status).toBe("rejected")
      expect(row.decidedByUserId).toBe(userId)
      expect(row.rejectReason).toBe("stop here")
    }
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "agent_draft.rejected"),
    })
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
    // A run without pending drafts is a no-op that returns the run.
    const again = parseText(
      await runTool(
        byId("reject_agent_run"),
        { actor, db },
        {
          runId: run.id,
        },
      ),
    )
    expect(again).toMatchObject({ id: run.id })
    // A run of another workspace is a not-found.
    const foreign = await seedOwner(db)
    const foreignRun = await makeRun(db, foreign.actor)
    const refused = await runTool(
      byId("reject_agent_run"),
      { actor, db },
      {
        runId: foreignRun.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      key: "errors.agentRun.notFound",
    })
    void second
  })
})

describe("agent tools: feedback", () => {
  test("set_agent_run_feedback stores the vote with the decider and a redacted note", async () => {
    const { actor, db, teamId, userId } = await seedAgent(["agent:write"])
    const { run } = await makePendingDraft(db, actor, teamId)
    const result = parseText(
      await runTool(
        byId("set_agent_run_feedback"),
        { actor, db },
        {
          feedback: "down",
          note: "off target, password=0123456789abcdef",
          runId: run.id,
        },
      ),
    )
    expect(result).toMatchObject({
      feedback: "down",
      feedbackByUserId: userId,
      id: run.id,
    })
    expect(result.feedbackNote).toContain("[redacted]")
    expect(result.feedbackNote).not.toContain("0123456789abcdef")
    // The schema mirrors the fn validator: the feedback enum is closed.
    expect(
      byId("set_agent_run_feedback").input.safeParse({
        feedback: "sideways",
        runId: run.id,
      }).success,
    ).toBe(false)
    expect(
      byId("set_agent_run_feedback").input.safeParse({
        feedback: "up",
        note: "x".repeat(2001),
        runId: run.id,
      }).success,
    ).toBe(false)
  })

  test("set_agent_run_feedback of a run from another workspace is a not-found", async () => {
    const { actor, db, teamId } = await seedAgent(["agent:write"])
    const foreign = await seedOwner(db)
    const { run } = await makePendingDraft(db, foreign.actor, foreign.teamId)
    const refused = await runTool(
      byId("set_agent_run_feedback"),
      { actor, db },
      {
        feedback: "up",
        runId: run.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      key: "errors.agentRun.notFound",
    })
    void teamId
  })
})

describe("agent tools: scope gates", () => {
  const bare = (scopes: ApiScope[]): McpActor => ({
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent",
    role: "member",
    scopes,
    userId: "u_1",
    workspaceId: "w_1",
  })
  const readTools = [
    "list_agent_runs",
    "list_pending_agent_runs",
    "get_agent_run",
  ]
  const writeTools = [
    "apply_agent_draft",
    "reject_agent_draft",
    "reject_agent_run",
    "set_agent_run_feedback",
  ]

  test("each tool stays behind its own scope", () => {
    const read = toolNamesForActor(bare(["agent:read"]))
    for (const id of readTools) expect(read).toContain(id)
    for (const id of writeTools) expect(read).not.toContain(id)
    const write = toolNamesForActor(bare(["agent:write"]))
    for (const id of writeTools) expect(write).toContain(id)
    for (const id of readTools) expect(write).not.toContain(id)
    const none = toolNamesForActor(bare([]))
    for (const id of [...readTools, ...writeTools]) {
      expect(none).not.toContain(id)
    }
  })
})
