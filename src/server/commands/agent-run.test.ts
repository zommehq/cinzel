import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import {
  agentDraft,
  agentRun,
  agentRunContext,
  agentRunEvent,
  agentRunSkill,
  skill,
  skillVersion,
} from "@/server/db/schema"
import { AppError, ForbiddenError, NotFoundError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft, rejectDraft } from "./agent-draft"
import {
  appendAgentRunEvent,
  finishAgentRun,
  getAgentRun,
  listAgentRuns,
  listPendingAgentDraftRuns,
  setAgentRunFeedback,
  startAgentRun,
} from "./agent-run"
import { createArtifact, trashArtifact } from "./artifact"
import { createIssue, deleteIssue } from "./issue"
import { createProject } from "./project"

async function makeSkill(
  db: ReturnType<typeof createMemoryDb>,
  owner: Awaited<ReturnType<typeof seedOwner>>,
) {
  const now = new Date("2026-09-25T12:00:00.000Z")
  const id = generateId()
  const versionId = generateId()
  await db.insert(skill).values({
    createdAt: now,
    createdByUserId: owner.userId,
    currentVersion: 1,
    description: "",
    id,
    name: "Run test skill",
    ownerUserId: null,
    scope: "workspace",
    status: "active",
    teamId: null,
    updatedAt: now,
    workspaceId: owner.workspaceId,
  })
  await db.insert(skillVersion).values({
    authorUserId: owner.userId,
    bodyMarkdown: "Use the test convention.",
    createdAt: now,
    id: versionId,
    skillId: id,
    version: 1,
    workspaceId: owner.workspaceId,
  })
  return { id, versionId }
}

describe("agent run commands", () => {
  test("starts a scoped run and records the selected skill version", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Roadmap",
    })
    const selectedSkill = await makeSkill(db, owner)

    const run = await startAgentRun(db, owner.actor, {
      contextId: project.id,
      contextType: "project",
      model: "test-model",
      prompt: "Review Bearer token-example-123",
      provider: "fake",
      skillVersionIds: [selectedSkill.versionId],
    })
    const linked = await db
      .select()
      .from(agentRunSkill)
      .where(eq(agentRunSkill.runId, run.id))

    expect(run).toMatchObject({
      contextId: project.id,
      contextType: "project",
      prompt: "Review Bearer [redacted]",
      reviewStatus: "pending",
      status: "running",
      workspaceId: owner.workspaceId,
    })
    expect(linked).toMatchObject([
      { position: 0, skillVersionId: selectedSkill.versionId },
    ])
    const detail = await getAgentRun(db, owner.actor, run.id)
    expect(detail.skills).toMatchObject([
      {
        id: selectedSkill.id,
        name: "Run test skill",
        position: 0,
        version: 1,
        versionId: selectedSkill.versionId,
      },
    ])
    expect(detail.contexts).toEqual([{ id: project.id, type: "project" }])
  })

  // Mutation captured: dropping the ordered context inserts would make the
  // read model fall back to only the primary context.
  test("persists multiple contexts in order and exposes them on reads", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createProject(db, {
      actor: owner.actor,
      name: "First context",
    })
    const second = await createProject(db, {
      actor: owner.actor,
      name: "Second context",
    })

    const run = await startAgentRun(db, owner.actor, {
      contextId: "ignored",
      contextType: "none",
      contexts: [
        { id: first.id, type: "project" },
        { id: second.id, type: "project" },
      ],
      model: "test-model",
      prompt: "Review both projects",
      provider: "fake",
    })
    const linked = await db
      .select({
        contextId: agentRunContext.contextId,
        contextType: agentRunContext.contextType,
        position: agentRunContext.position,
      })
      .from(agentRunContext)
      .where(eq(agentRunContext.runId, run.id))

    expect(linked).toEqual([
      { contextId: first.id, contextType: "project", position: 0 },
      { contextId: second.id, contextType: "project", position: 1 },
    ])
    await expect(getAgentRun(db, owner.actor, run.id)).resolves.toMatchObject({
      contexts: [
        { id: first.id, type: "project" },
        { id: second.id, type: "project" },
      ],
    })
    await expect(listAgentRuns(db, owner.actor)).resolves.toMatchObject({
      items: [
        {
          contexts: [
            { id: first.id, type: "project" },
            { id: second.id, type: "project" },
          ],
          id: run.id,
        },
      ],
    })
  })

  test.each([0, 1])(
    "keeps the deleted issue refusal in context position %i without revealing foreign records",
    async (position) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const outsider = await seedOwner(db)
      const project = await createProject(db, {
        actor: owner.actor,
        name: "Live context",
      })
      const ownIssue = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Deleted context",
      })
      const foreignIssue = await createIssue(db, {
        actor: outsider.actor,
        teamId: outsider.teamId,
        title: "Foreign deleted context",
      })
      await deleteIssue(db, { actor: owner.actor, issueId: ownIssue.id })
      await deleteIssue(db, { actor: outsider.actor, issueId: foreignIssue.id })
      const own = { id: ownIssue.id, type: "issue" as const }
      const live = { id: project.id, type: "project" as const }
      await expect(
        startAgentRun(db, owner.actor, {
          contextType: "none",
          contexts: position === 0 ? [own, live] : [live, own],
          model: "test-model",
          prompt: "Refuse a trashed issue",
          provider: "fake",
        }),
      ).rejects.toMatchObject({ key: "errors.issue.deleted", status: 400 })
      await expect(db.select().from(agentRun)).resolves.toMatchObject([
        { errorKey: "errors.issue.deleted", status: "failed" },
      ])
      await expect(db.select().from(agentRunContext)).resolves.toHaveLength(2)
      await expect(
        startAgentRun(db, owner.actor, {
          contextType: "none",
          contexts: [{ id: foreignIssue.id, type: "issue" }],
          model: "test-model",
          prompt: "Refuse without leaking trash state",
          provider: "fake",
        }),
      ).rejects.toMatchObject({
        key: "errors.agentRun.contextNotFound",
        status: 404,
      })
      const control = await startAgentRun(db, owner.actor, {
        contextType: "none",
        contexts: [live],
        model: "test-model",
        prompt: "Valid control",
        provider: "fake",
      })
      expect(control.status).toBe("running")
    },
  )

  test("audits a failed run when a later context is foreign", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const own = await createProject(db, {
      actor: owner.actor,
      name: "Own context",
    })
    const foreign = await createProject(db, {
      actor: outsider.actor,
      name: "Foreign context",
    })

    await expect(
      startAgentRun(db, owner.actor, {
        contextType: "none",
        contexts: [
          { id: own.id, type: "project" },
          { id: foreign.id, type: "project" },
        ],
        model: "test-model",
        prompt: "Must fail",
        provider: "fake",
      }),
    ).rejects.toMatchObject({
      key: "errors.agentRun.contextNotFound",
      status: 404,
    })
    await expect(db.select().from(agentRunContext)).resolves.toHaveLength(2)
    await expect(db.select().from(agentRun)).resolves.toMatchObject([
      {
        contextId: own.id,
        contextType: "project",
        errorKey: "errors.agentRun.contextNotFound",
        status: "failed",
      },
    ])
  })

  test("an empty context list wins over the legacy pair", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextId: "ignored",
      contextType: "project",
      contexts: [],
      model: "test-model",
      prompt: "No context",
      provider: "fake",
    })

    expect(run).toMatchObject({ contextId: null, contextType: "none" })
    await expect(db.select().from(agentRunContext)).resolves.toEqual([])
    await expect(getAgentRun(db, owner.actor, run.id)).resolves.toMatchObject({
      contexts: [],
    })
  })

  // Mutation captured: guarding only the primary issue would allow a later
  // issue to be trashed between validation and the atomic reservation.
  test("guards every issue context in the atomic reservation", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "First issue context",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Second issue context",
    })

    await expect(
      startAgentRun(
        beforeFirstBatch(db, () =>
          deleteIssue(db, { actor: owner.actor, issueId: second.id }).then(
            () => undefined,
          ),
        ),
        owner.actor,
        {
          contextType: "none",
          contexts: [
            { id: first.id, type: "issue" },
            { id: second.id, type: "issue" },
          ],
          model: "test-model",
          prompt: "Must not reserve",
          provider: "fake",
        },
      ),
    ).rejects.toMatchObject({
      key: "errors.issue.deleted",
      status: 400,
    })
    await expect(db.select().from(agentRun)).resolves.toMatchObject([
      {
        contextId: first.id,
        contextType: "issue",
        errorKey: "errors.issue.deleted",
        status: "failed",
      },
    ])
    await expect(db.select().from(agentRunContext)).resolves.toHaveLength(2)
  })

  test("failure audit cannot take a slot claimed between validation and its batch", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-10-23T12:00:00Z")
    const valid = {
      contextType: "none" as const,
      maxRunsPerHour: 20,
      model: "fake",
      now,
      prompt: "Valid reservation",
      provider: "fake",
    }
    for (let index = 0; index < 19; index += 1)
      await startAgentRun(db, owner.actor, valid)
    const interleaved = beforeFirstBatch(db, async () => {
      await startAgentRun(db, owner.actor, valid)
    })
    await expect(
      startAgentRun(interleaved, owner.actor, {
        ...valid,
        contexts: [{ type: "project", id: "missing" }],
      }),
    ).rejects.toMatchObject({ status: 429, key: "errors.ai.rateLimited" })
    const runs = await db.select().from(agentRun)
    expect(runs).toHaveLength(20)
    expect(runs.every((run) => run.status === "running")).toBe(true)
    expect(await db.select().from(agentRunContext)).toEqual([])
  })

  // Mutation captured: removing the quota predicate lets all 25 concurrent inserts succeed.
  test("atomically caps concurrent run reservations for one actor", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const attempts = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        startAgentRun(db, owner.actor, {
          contextType: "none",
          maxRunsPerHour: 20,
          model: "test-model",
          prompt: "Concurrent request",
          provider: "fake",
        }),
      ),
    )
    const created = attempts.filter((attempt) => attempt.status === "fulfilled")
    const rejected = attempts.filter((attempt) => attempt.status === "rejected")

    expect(created).toHaveLength(20)
    expect(rejected).toHaveLength(5)
    expect(
      rejected.map((attempt) =>
        attempt.status === "rejected"
          ? { key: attempt.reason.key, status: attempt.reason.status }
          : null,
      ),
    ).toEqual(
      Array.from({ length: 5 }, () => ({
        key: "errors.ai.rateLimited",
        status: 429,
      })),
    )
  })

  test("hides contexts and runs from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const foreignProject = await createProject(db, {
      actor: outsider.actor,
      name: "Foreign project",
    })

    await expect(
      startAgentRun(db, owner.actor, {
        contextId: foreignProject.id,
        contextType: "project",
        model: "test-model",
        prompt: "Review",
        provider: "fake",
      }),
    ).rejects.toMatchObject({
      key: "errors.agentRun.contextNotFound",
      status: 404,
    })

    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Review",
      provider: "fake",
    })
    await expect(
      getAgentRun(db, outsider.actor, run.id),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(listAgentRuns(db, outsider.actor)).resolves.toMatchObject({
      items: [],
    })
  })

  test("checks artifact contexts with an explicit rate limit before writing runs or events", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const active = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Active context",
    })
    const removed = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Removed context",
    })
    await trashArtifact(db, owner.actor, { artifactId: removed.id })
    const foreign = await createArtifact(db, outsider.actor, {
      kind: "spec",
      title: "Foreign context",
    })

    for (const maxRunsPerHour of [undefined, 20]) {
      for (const artifactId of [removed.id, foreign.id]) {
        const runsBefore = await db
          .select({ id: agentRun.id })
          .from(agentRun)
          .where(eq(agentRun.workspaceId, owner.workspaceId))
        const eventsBefore = await db
          .select({ id: agentRunEvent.id })
          .from(agentRunEvent)
          .innerJoin(agentRun, eq(agentRun.id, agentRunEvent.runId))
          .where(eq(agentRun.workspaceId, owner.workspaceId))
        expect(runsBefore).toEqual([])
        expect(eventsBefore).toEqual([])

        await expect(
          startAgentRun(db, owner.actor, {
            contextId: artifactId,
            contextType: "artifact",
            maxRunsPerHour,
            model: "test-model",
            prompt: "Must not start",
            provider: "fake",
          }),
        ).rejects.toMatchObject({
          key: "errors.agentRun.contextNotFound",
          status: 404,
        })

        expect(
          await db
            .select({ id: agentRun.id })
            .from(agentRun)
            .where(eq(agentRun.workspaceId, owner.workspaceId)),
        ).toEqual(runsBefore)
        expect(
          await db
            .select({ id: agentRunEvent.id })
            .from(agentRunEvent)
            .innerJoin(agentRun, eq(agentRun.id, agentRunEvent.runId))
            .where(eq(agentRun.workspaceId, owner.workspaceId)),
        ).toEqual(eventsBefore)
      }
    }

    const accepted = await startAgentRun(db, owner.actor, {
      contextId: active.id,
      contextType: "artifact",
      maxRunsPerHour: 20,
      model: "test-model",
      prompt: "Review this document",
      provider: "fake",
    })
    expect(accepted).toMatchObject({
      contextId: active.id,
      contextType: "artifact",
      workspaceId: owner.workspaceId,
    })
    expect(await db.select({ id: agentRun.id }).from(agentRun)).toEqual([
      { id: accepted.id },
    ])
  })

  test("appends redacted events with increasing sequence numbers", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Review",
      provider: "fake",
    })

    await appendAgentRunEvent(db, run.id, {
      payload: { text: "Bearer secret-one" },
      type: "tool_call",
    })
    await appendAgentRunEvent(db, run.id, {
      payload: ["sk-secret-two", "normal text"],
      type: "tool_result",
    })
    const result = await getAgentRun(db, owner.actor, run.id)

    expect(result.events.map((event) => event.seq)).toEqual([1, 2])
    expect(JSON.parse(result.events[0]?.payload ?? "{}")).toEqual({
      text: "Bearer [redacted]",
    })
    expect(JSON.parse(result.events[1]?.payload ?? "{}")).toEqual([
      "[redacted]",
      "normal text",
    ])
  })

  test("finishes runs, records feedback, and pages only the actor workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const first = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "First",
      provider: "fake",
    })
    await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Second",
      provider: "fake",
    })

    await finishAgentRun(db, first.id, {
      resultText: "Done with sk-providersecret",
      status: "completed",
      usage: { inputTokens: 3, outputTokens: 5 },
    })
    await setAgentRunFeedback(db, owner.actor, {
      feedback: "down",
      note: "password=0123456789abcdef",
      runId: first.id,
    })
    const [saved] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, first.id))
    const page = await listAgentRuns(db, owner.actor, { limit: 1 })
    const otherWorkspace = await listAgentRuns(db, outsider.actor)

    expect(saved?.reviewStatus).toBe("reviewed")
    expect(saved).toMatchObject({
      feedback: "down",
      feedbackByUserId: owner.userId,
      feedbackNote: "password=[redacted]",
      inputTokens: 3,
      outputTokens: 5,
      resultText: "Done with [redacted]",
      status: "completed",
    })
    expect(page.items).toHaveLength(1)
    expect(page.nextCursor).toBeTruthy()
    expect(otherWorkspace.items).toEqual([])
    await expect(
      listAgentRuns(db, owner.actor, {
        contextType: "project",
        contextId: "foreign",
      }),
    ).resolves.toMatchObject({ items: [] })
  })

  test("actorOnly lists only the caller's own runs, never an impersonable id", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const own = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Owner run",
      provider: "fake",
    })
    const theirs = await startAgentRun(db, member.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Member run",
      provider: "fake",
    })
    // Default: the shared workspace-wide scope (the `/assistant` page and
    // the MCP tool) still sees both runs.
    await expect(listAgentRuns(db, owner.actor)).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ id: own.id, contexts: [] }),
        expect.objectContaining({ id: theirs.id, contexts: [] }),
      ]),
    })
    // actorOnly: only the caller's own run — the filter is the caller's
    // session id, so no input can widen it to another user.
    const onlyOwn = await listAgentRuns(db, owner.actor, { actorOnly: true })
    expect(onlyOwn.items.map((row) => row.id)).toEqual([own.id])
    const onlyTheirs = await listAgentRuns(db, member.actor, {
      actorOnly: true,
    })
    expect(onlyTheirs.items.map((row) => row.id)).toEqual([theirs.id])
  })

  test("actorOnly pagination keeps the cursor inside the caller's scope", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const own = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Owner run",
      provider: "fake",
    })
    const theirs = await startAgentRun(db, member.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Member run",
      provider: "fake",
    })
    // The reviewer's shape: two runs per member at the SAME timestamp with
    // controlled, interleaved ids (member's …0001/…0003, caller's
    // …0002/…0004). Page one's cursor sits on the caller's newest run; the
    // cursor's "same timestamp, smaller id" branch must stay inside the
    // workspace and actor filters, or page two would list the member's runs.
    const startedAt = new Date(Date.parse("2026-10-03T12:00:00.000Z"))
    const memberIds = [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000003",
    ]
    const ownerIds = [
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000004",
    ]
    const memberRuns = [
      theirs,
      await startAgentRun(db, member.actor, {
        contextType: "none",
        model: "test-model",
        prompt: "Member run two",
        provider: "fake",
      }),
    ]
    const ownerRuns = [
      own,
      await startAgentRun(db, owner.actor, {
        contextType: "none",
        model: "test-model",
        prompt: "Owner run two",
        provider: "fake",
      }),
    ]
    for (const [run, id] of [
      [memberRuns[0], memberIds[0]],
      [memberRuns[1], memberIds[1]],
      [ownerRuns[0], ownerIds[0]],
      [ownerRuns[1], ownerIds[1]],
    ] as const) {
      await db
        .update(agentRun)
        .set({ id, startedAt })
        .where(eq(agentRun.id, run.id))
    }
    const page1 = await listAgentRuns(db, owner.actor, {
      actorOnly: true,
      limit: 1,
    })
    expect(page1.items.map((row) => row.id)).toEqual([ownerIds[1]])
    if (page1.nextCursor === null) throw new Error("a second page must exist")
    const page2 = await listAgentRuns(db, owner.actor, {
      actorOnly: true,
      cursor: page1.nextCursor,
    })
    // The caller's older run is the only candidate below the cursor:
    // page two is the caller's again — never the member's runs.
    expect(page2.items.map((row) => row.id)).toEqual([ownerIds[0]])
  })

  test("requires an accountable actor for feedback", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "First",
      provider: "fake",
    })
    const agentActor: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }
    await expect(
      setAgentRunFeedback(db, agentActor, {
        feedback: "up",
        runId: run.id,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const accountable: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
    }
    const saved = await setAgentRunFeedback(db, accountable, {
      feedback: "up",
      note: "useful",
      runId: run.id,
    })
    expect(saved).toMatchObject({
      feedback: "up",
      feedbackByUserId: owner.userId,
      id: run.id,
    })
  })

  test("lists old pending reviews, scopes them to the workspace, and removes decisions", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const base = new Date("2026-09-27T12:00:00.000Z")
    const older = await startAgentRun(db, owner.actor, {
      contextType: "none",
      maxRunsPerHour: 100,
      model: "test-model",
      now: base,
      prompt: "Older review Bearer token-example-123",
      provider: "fake",
    })
    const firstDraft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "First pending proposal" },
      run: older,
    })
    const secondDraft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Second pending proposal" },
      run: older,
    })

    for (let index = 1; index <= 9; index += 1) {
      await startAgentRun(db, owner.actor, {
        contextType: "none",
        maxRunsPerHour: 100,
        model: "test-model",
        now: new Date(base.getTime() + index * 60_000),
        prompt: `Newer run ${index}`,
        provider: "fake",
      })
    }
    const foreignRun = await startAgentRun(db, outsider.actor, {
      contextType: "none",
      maxRunsPerHour: 100,
      model: "test-model",
      now: new Date(base.getTime() + 700_000),
      prompt: "Foreign review",
      provider: "fake",
    })
    await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: outsider.teamId, title: "Foreign proposal" },
      run: foreignRun,
    })

    const ownerQueue = await listPendingAgentDraftRuns(db, owner.actor)
    const foreignQueue = await listPendingAgentDraftRuns(db, outsider.actor)
    expect(ownerQueue).toMatchObject([
      {
        draftCount: 2,
        prompt: "Older review Bearer [redacted]",
        runId: older.id,
      },
    ])
    expect(foreignQueue).toMatchObject([
      { draftCount: 1, prompt: "Foreign review", runId: foreignRun.id },
    ])

    await rejectDraft(db, owner.actor, { draftId: firstDraft.id })
    await expect(
      listPendingAgentDraftRuns(db, owner.actor),
    ).resolves.toMatchObject([{ draftCount: 1, runId: older.id }])
    await rejectDraft(db, owner.actor, { draftId: secondDraft.id })
    await expect(listPendingAgentDraftRuns(db, owner.actor)).resolves.toEqual(
      [],
    )
    expect(
      await db.select({ status: agentDraft.status }).from(agentDraft),
    ).toHaveLength(3)
  })

  test("maps a vanished run to the stable not-found key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    await expect(
      getAgentRun(db, owner.actor, generateId()),
    ).rejects.toMatchObject({
      key: "errors.agentRun.notFound",
    })
    await expect(
      setAgentRunFeedback(db, owner.actor, {
        feedback: "up",
        runId: generateId(),
      }),
    ).rejects.toBeInstanceOf(AppError)
  })

  test("keeps a pending draft of an unknown target type visible, with a known gone target as control", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Unknown target",
      provider: "fake",
    })
    // A target type the write path never produces: the read stays
    // conservative and keeps the review visible, like a null target.
    await db.insert(agentDraft).values({
      createdAt: new Date("2026-09-28T12:00:00.000Z"),
      id: generateId(),
      kind: "artifact.update",
      payload: JSON.stringify({
        artifactId: generateId(),
        bodyMarkdown: "?",
      }),
      runId: run.id,
      status: "pending",
      targetId: generateId(),
      targetType: "unknown",
      workspaceId: owner.workspaceId,
    })
    const listed = await listPendingAgentDraftRuns(db, owner.actor)
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ draftCount: 1, runId: run.id })
    // Control: the same shape with a known type whose record is not in
    // the workspace hides from this surface.
    await db.insert(agentDraft).values({
      createdAt: new Date("2026-09-28T12:01:00.000Z"),
      id: generateId(),
      kind: "issue.update",
      payload: JSON.stringify({ issueId: generateId(), title: "?" }),
      runId: run.id,
      status: "pending",
      targetId: generateId(),
      targetType: "issue",
      workspaceId: owner.workspaceId,
    })
    const after = await listPendingAgentDraftRuns(db, owner.actor)
    expect(after).toHaveLength(1)
    expect(after[0].draftCount).toBe(1)
    expect(after[0].runId).toBe(run.id)
  })
})
