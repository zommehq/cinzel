import { and, eq, or, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { AgentContextType } from "@/lib/agent-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  agentRunEvent,
  artifact,
  artifactLink,
  intake,
  issue,
  notification,
  skill,
  skillVersion,
  team,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { ForbiddenError, NotFoundError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  applyDraft,
  proposeDraft,
  rejectAgentRun,
  rejectDraft,
} from "./agent-draft"
import { listPendingAgentDraftRuns, startAgentRun } from "./agent-run"
import { createArtifact, trashArtifact, updateArtifact } from "./artifact"
import { createIntake, getIntake } from "./intake"
import { createIssue } from "./issue"
import { createProject } from "./project"
import {
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "./team-workspace-move"
import { createWorkspaceWithOwner } from "./workspace"

async function makeRun(
  db: ReturnType<typeof createMemoryDb>,
  actor: WorkspaceActor,
  context: { contextId?: string; contextType?: AgentContextType } = {},
  skillVersionIds: string[] = [],
) {
  return startAgentRun(db, actor, {
    contextId: context.contextId,
    contextType: context.contextType ?? "none",
    model: "test-model",
    prompt: "Draft a change",
    provider: "fake",
    skillVersionIds,
  })
}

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
    name: "Draft skill",
    ownerUserId: null,
    scope: "workspace",
    status: "active",
    teamId: null,
    updatedAt: now,
    workspaceId: owner.workspaceId,
  })
  await db.insert(skillVersion).values({
    authorUserId: owner.userId,
    bodyMarkdown: "Generate complete drafts.",
    createdAt: now,
    id: versionId,
    skillId: id,
    version: 2,
    workspaceId: owner.workspaceId,
  })
  return { id, versionId }
}

describe("agent draft commands", () => {
  test("applies an edited Intake atomically with human authorship and run provenance", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Initial context",
        expectedOutcome: "Initial result",
        teamId: owner.teamId,
        title: "Initial title",
      },
      run,
    })
    const agentActor: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }
    await expect(
      applyDraft(db, agentActor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.common.forbidden" })
    expect(await db.select().from(intake)).toEqual([])

    const applied = await applyDraft(db, owner.actor, {
      draftId: draft.id,
      edits: {
        context: "Reviewed context",
        expectedOutcome: "Reviewed result",
        title: "Reviewed title",
      },
    })
    const created = await getIntake(db, {
      actor: owner.actor,
      intakeId: applied.appliedRecordId ?? "",
    })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))

    expect(created).toMatchObject({
      agentSource: { draftId: draft.id, runId: run.id },
      context: "Reviewed context",
      createdByUserId: owner.userId,
      expectedOutcome: "Reviewed result",
      origin: "ai_agent",
      sourceAgentDraftId: draft.id,
      title: "Reviewed title",
    })
    expect(applied).toMatchObject({
      appliedRecordId: created.id,
      appliedRecordType: "intake",
      edited: true,
      status: "applied",
    })
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorKind: "human",
          actorUserId: owner.userId,
          type: "intake.created",
        }),
        expect.objectContaining({
          actorKind: "human",
          actorUserId: owner.userId,
          type: "agent_draft.applied",
        }),
      ]),
    )
    expect(await db.select().from(intake)).toHaveLength(1)
    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided", status: 409 })
  })

  test("applying an unknown or foreign draft is not found, a decided one a conflict", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const foreign = await seedOwner(db)
    const foreignRun = await makeRun(db, foreign.actor)
    const foreignDraft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "Foreign" },
      run: foreignRun,
    })

    await expect(
      applyDraft(db, owner.actor, { draftId: generateId() }),
    ).rejects.toMatchObject({ key: "errors.draft.notFound", status: 404 })
    await expect(
      applyDraft(db, owner.actor, { draftId: foreignDraft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.notFound", status: 404 })
    const [untouched] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, foreignDraft.id))
    expect(untouched?.status).toBe("pending")

    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "Own" },
      run,
    })
    await rejectDraft(db, owner.actor, { draftId: draft.id })
    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided", status: 409 })
  })

  test("applies a draft as the key's user when the actor is an accountable agent", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "Agent title" },
      run,
    })
    const agentActor: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
    }
    const applied = await applyDraft(db, agentActor, {
      draftId: draft.id,
    })
    expect(applied).toMatchObject({
      decidedByUserId: owner.userId,
      id: draft.id,
      status: "applied",
    })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.applied"))
    expect(events).toEqual([
      expect.objectContaining({
        actorKind: "ai_agent",
        actorUserId: owner.userId,
      }),
    ])
    const rows = await db.select().from(artifact)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      createdByUserId: owner.userId,
      title: "Agent title",
    })
  })

  test("revalidates an edited Intake Team in the draft workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const foreign = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Proposed" },
      run,
    })

    await expect(
      applyDraft(db, owner.actor, {
        draftId: draft.id,
        edits: { teamId: foreign.teamId },
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))

    expect(savedDraft?.status).toBe("pending")
    expect(await db.select().from(intake)).toEqual([])
  })

  test("validates proposed Intake Teams and strict payload keys", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const foreign = await seedOwner(db)
    const run = await makeRun(db, owner.actor)

    await expect(
      proposeDraft(db, {
        kind: "intake.create",
        payload: { teamId: foreign.teamId, title: "Foreign" },
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidTarget" })
    await expect(
      proposeDraft(db, {
        kind: "intake.create",
        payload: { origin: "human", teamId: owner.teamId, title: "Spoofed" },
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    expect(await db.select().from(agentDraft)).toEqual([])
  })

  test("concurrent Intake proposals stop at five drafts per run", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const proposals = await Promise.allSettled(
      Array.from({ length: 6 }, (_, index) =>
        proposeDraft(db, {
          kind: "intake.create",
          payload: {
            teamId: owner.teamId,
            title: `Proposal ${index}`,
          },
          run,
        }),
      ),
    )
    const rows = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.runId, run.id))

    expect(
      proposals.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(5)
    expect(rows).toHaveLength(5)
  })

  test("concurrent Intake applications create one record and one decision", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "One Intake" },
      run,
    })

    const results = await Promise.allSettled([
      applyDraft(db, owner.actor, { draftId: draft.id }),
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ])
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    const [created] = await db.select().from(intake)
    const decisions = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.applied"))

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1)
    expect(savedDraft?.status).toBe("applied")
    expect(created?.sourceAgentDraftId).toBe(draft.id)
    expect(decisions).toHaveLength(1)
  })

  test("retains applied Intake and audit when parent workspace deletion is blocked", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Retained Intake" },
      run,
    })
    const applied = await applyDraft(db, owner.actor, { draftId: draft.id })

    await expect(
      db.delete(agentDraft).where(eq(agentDraft.id, draft.id)).execute(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    await expect(
      db.delete(agentRun).where(eq(agentRun.id, run.id)).execute(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    expect(await db.select().from(intake)).toMatchObject([
      { id: applied.appliedRecordId, sourceAgentDraftId: draft.id },
    ])

    const eventsBefore = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
    await expect(
      db.delete(workspace).where(eq(workspace.id, owner.workspaceId)),
    ).rejects.toThrow(/activity_event is append-only/)

    expect(await db.select().from(intake)).toMatchObject([
      { id: applied.appliedRecordId, sourceAgentDraftId: draft.id },
    ])
    expect(await db.select().from(agentDraft)).toHaveLength(1)
    expect(await db.select().from(agentRun)).toHaveLength(1)
    expect(
      await db.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(eventsBefore)
    expect(await db.select({ id: workspace.id }).from(workspace)).toEqual([
      { id: owner.workspaceId },
    ])
  })

  test("rolls back Intake creation and resets the draft when its event fails", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Must roll back" },
      run,
    })
    await db.run(sql`
      create trigger fail_agent_intake_created before insert on activity_event
      when new.type = 'intake.created'
      begin select raise(abort, 'injected intake event failure'); end
    `)

    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toThrow(/injected intake event failure/)
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))

    expect(savedDraft?.status).toBe("pending")
    expect(await db.select().from(intake)).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "agent_draft.applied")),
    ).toEqual([])
  })

  test("rolls back the Intake and draft when the Team foreign key fails in the transaction", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Team race" },
      run,
    })
    await db.run(sql`
      create trigger remove_intake_team before insert on intake
      when new.sourceAgentDraftId is not null
      begin delete from team where id = new.teamId; end
    `)

    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/)
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))

    expect(savedDraft?.status).toBe("pending")
    expect(await db.select().from(intake)).toEqual([])
    expect(
      await db.select().from(team).where(eq(team.id, owner.teamId)),
    ).toHaveLength(1)
  })

  test("keeps rejected Intake drafts free of Intakes and supports Intake rejection targets", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const target = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Existing target",
    })
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Rejected proposal" },
      run,
    })
    await db
      .update(agentDraft)
      .set({ targetId: target.id, targetType: "intake" })
      .where(eq(agentDraft.id, draft.id))

    await rejectDraft(db, owner.actor, { draftId: draft.id })
    const [decision] = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.rejected"))

    expect(decision).toMatchObject({
      actorKind: "human",
      targetId: target.id,
      targetType: "intake",
    })
    expect(await db.select().from(intake)).toHaveLength(1)
  })

  test("applies artifact creation with source skill, context link, edits and activity", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Roadmap",
    })
    const selectedSkill = await makeSkill(db, owner)
    const run = await makeRun(
      db,
      owner.actor,
      {
        contextId: project.id,
        contextType: "project",
      },
      [selectedSkill.versionId],
    )
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "First title" },
      run,
    })

    await applyDraft(db, owner.actor, {
      draftId: draft.id,
      edits: { title: "Reviewed title" },
    })
    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided", status: 409 })
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    const [created] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, savedDraft?.appliedRecordId ?? ""))
    const links = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.artifactId, created?.id ?? ""))
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.applied"))

    expect(savedDraft).toMatchObject({
      appliedRecordType: "artifact",
      edited: true,
      status: "applied",
    })
    expect(JSON.parse(savedDraft?.appliedPayload ?? "{}")).toMatchObject({
      title: "Reviewed title",
    })
    expect(created).toMatchObject({
      sourceTemplate: `skill:${selectedSkill.id}`,
      status: "draft",
      templateVersion: "2",
      title: "Reviewed title",
      workspaceId: owner.workspaceId,
    })
    expect(links).toMatchObject([
      { targetId: project.id, targetType: "project" },
    ])
    expect(events).toMatchObject([
      {
        actorKind: "human",
        actorUserId: owner.userId,
        targetId: created?.id,
        targetType: "artifact",
      },
    ])
    const [savedRun] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, run.id))
    expect(savedRun?.reviewStatus).toBe("reviewed")
  })

  test("concurrent artifact.create applications claim and create only once", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "One result" },
      run,
    })

    const results = await Promise.all([
      applyDraft(db, owner.actor, { draftId: draft.id }).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      ),
      applyDraft(db, owner.actor, { draftId: draft.id }).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (reason) => ({ status: "rejected" as const, reason }),
      ),
    ])

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1)
    const rejected = results.find((result) => result.status === "rejected")
    expect(rejected).toMatchObject({
      reason: { key: "errors.draft.alreadyDecided", status: 409 },
    })
    expect(
      await db
        .select()
        .from(artifact)
        .where(eq(artifact.workspaceId, owner.workspaceId)),
    ).toHaveLength(1)
  })

  test("creates a document from artifact context without linking to its source", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const source = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Source document",
    })
    const run = await makeRun(db, owner.actor, {
      contextId: source.id,
      contextType: "artifact",
    })
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# New", kind: "spec", title: "New document" },
      run,
    })

    const applied = await applyDraft(db, owner.actor, { draftId: draft.id })
    const [created] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, applied.appliedRecordId ?? ""))
    const links = await db
      .select()
      .from(artifactLink)
      .where(eq(artifactLink.artifactId, applied.appliedRecordId ?? ""))
    const [savedRun] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, run.id))

    expect(created?.title).toBe("New document")
    expect(links).toEqual([])
    expect(savedRun).toMatchObject({
      contextId: source.id,
      contextType: "artifact",
    })
  })

  test("applies artifact updates at the proposed version and leaves stale drafts pending", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const existing = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Current document",
    })
    const draft = await proposeDraft(db, {
      kind: "artifact.update",
      payload: { artifactId: existing.id, bodyMarkdown: "# Updated" },
      run,
    })

    await applyDraft(db, owner.actor, { draftId: draft.id })
    const [updatedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    const [updated] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, existing.id))
    expect(updatedDraft).toMatchObject({ edited: false, status: "applied" })
    expect(updated).toMatchObject({
      bodyMarkdown: "# Updated",
      currentVersion: 2,
    })

    const stale = await proposeDraft(db, {
      kind: "artifact.update",
      payload: { artifactId: existing.id, bodyMarkdown: "# Stale" },
      run,
    })
    await updateArtifact(db, owner.actor, {
      artifactId: existing.id,
      bodyMarkdown: "# Concurrent update",
      expectedVersion: 2,
    })
    await expect(
      applyDraft(db, owner.actor, { draftId: stale.id }),
    ).rejects.toMatchObject({
      key: "errors.draft.stale",
      status: 409,
    })
    const [pending] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, stale.id))
    expect(pending?.status).toBe("pending")
  })

  test("rejects tombstoned artifact update drafts without changing review state or audit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const active = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Active document",
    })
    const accepted = await proposeDraft(db, {
      kind: "artifact.update",
      payload: { artifactId: active.id, bodyMarkdown: "# Active update" },
      run,
    })
    expect(accepted).toMatchObject({
      baseVersion: 1,
      status: "pending",
      targetId: active.id,
      targetType: "artifact",
    })

    const removed = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Removed document",
    })
    await trashArtifact(db, owner.actor, { artifactId: removed.id })
    const draftsBefore = await db
      .select({ id: agentDraft.id, status: agentDraft.status })
      .from(agentDraft)
      .where(eq(agentDraft.runId, run.id))
    const runBefore = await db
      .select({ reviewStatus: agentRun.reviewStatus, status: agentRun.status })
      .from(agentRun)
      .where(eq(agentRun.id, run.id))
    const activityBefore = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
    const runEventsBefore = await db
      .select({ id: agentRunEvent.id })
      .from(agentRunEvent)

    await expect(
      proposeDraft(db, {
        kind: "artifact.update",
        payload: { artifactId: removed.id, bodyMarkdown: "# Hidden update" },
        run,
      }),
    ).rejects.toMatchObject({
      key: "errors.draft.invalidTarget",
      status: 404,
    })

    expect(
      await db
        .select({ id: agentDraft.id, status: agentDraft.status })
        .from(agentDraft)
        .where(eq(agentDraft.runId, run.id)),
    ).toEqual(draftsBefore)
    expect(
      await db
        .select({
          reviewStatus: agentRun.reviewStatus,
          status: agentRun.status,
        })
        .from(agentRun)
        .where(eq(agentRun.id, run.id)),
    ).toEqual(runBefore)
    expect(
      await db.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(activityBefore)
    expect(
      await db.select({ id: agentRunEvent.id }).from(agentRunEvent),
    ).toEqual(runEventsBefore)
  })

  test("keeps a large draft payload whole and applies it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const body = `# Big\n\n${"lorem ipsum ".repeat(3_000)}`
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: body, kind: "spec", title: "Big document" },
      run,
    })
    const [stored] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(stored?.payload.length).toBeGreaterThan(20_000)
    expect(() => JSON.parse(stored?.payload ?? "")).not.toThrow()

    const applied = await applyDraft(db, owner.actor, { draftId: draft.id })
    const [created] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, applied.appliedRecordId ?? ""))
    expect(created?.bodyMarkdown).toBe(body)
  })

  test("masks only Bearer tokens and preserves suffixes in stored draft payloads", async () => {
    // Mutation captured: spaces consumed as part of a Bearer token truncate persisted prose.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const body = [
      "Send a Bearer token in the Authorization header.",
      "The bearer of bad news arrived yesterday.",
      "Use Bearer tokens for this API.",
      "Bearer abc1234\nfor this API",
      "Bearer abc1234\r\nfor this API",
      "Bearer abc1234\tfor this API",
      "Bearer abc1234\nDocumentation. follows",
      "Bearer abc1234\r\nDocumentation. follows",
      "Bearer abc1234\tDocumentation. follows",
      "Authorization: Bearer abcdefghijkl\n# NextHeading\n\nParagraph stays.",
    ].join("\n")
    const expectedBody = [
      "Send a Bearer [redacted] in the Authorization header.",
      "The Bearer [redacted] bad news arrived yesterday.",
      "Use Bearer [redacted] for this API.",
      "Bearer [redacted]\nfor this API",
      "Bearer [redacted]\r\nfor this API",
      "Bearer [redacted]\tfor this API",
      "Bearer [redacted]\nDocumentation. follows",
      "Bearer [redacted]\r\nDocumentation. follows",
      "Bearer [redacted]\tDocumentation. follows",
      "Authorization: Bearer [redacted]\n# NextHeading\n\nParagraph stays.",
    ].join("\n")
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: body, kind: "spec", title: "Bearer guidance" },
      run,
    })
    const [stored] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))

    expect(JSON.parse(stored?.payload ?? "null").bodyMarkdown).toBe(
      expectedBody,
    )

    const applied = await applyDraft(db, owner.actor, { draftId: draft.id })
    const [created] = await db
      .select()
      .from(artifact)
      .where(eq(artifact.id, applied.appliedRecordId ?? ""))

    expect(created?.bodyMarkdown).toBe(expectedBody)
  })

  test("keeps the run under review while a failed apply puts a draft back", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const existing = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Current document",
    })
    const stale = await proposeDraft(db, {
      kind: "artifact.update",
      payload: { artifactId: existing.id, bodyMarkdown: "# Stale" },
      run,
    })
    const other = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Other", kind: "spec", title: "Other" },
      run,
    })
    await updateArtifact(db, owner.actor, {
      artifactId: existing.id,
      bodyMarkdown: "# Concurrent update",
      expectedVersion: 1,
    })
    await rejectDraft(db, owner.actor, { draftId: other.id })
    await expect(
      applyDraft(db, owner.actor, { draftId: stale.id }),
    ).rejects.toMatchObject({ key: "errors.draft.stale" })
    const [after] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, run.id))
    expect(after?.reviewStatus).toBe("pending")
  })

  test("creates an issue through the normal command and associates project context", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Roadmap",
    })
    const run = await makeRun(db, owner.actor, {
      contextId: project.id,
      contextType: "project",
    })
    const draft = await proposeDraft(db, {
      kind: "issue.create",
      payload: {
        description: "Original description",
        teamId: owner.teamId,
        title: "Ship the feature",
      },
      run,
    })

    await applyDraft(db, owner.actor, {
      draftId: draft.id,
      edits: { description: "Reviewed description" },
    })
    const [savedDraft] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    const [created] = await db
      .select()
      .from(issue)
      .where(eq(issue.id, savedDraft?.appliedRecordId ?? ""))

    expect(savedDraft).toMatchObject({
      appliedRecordType: "issue",
      edited: true,
      status: "applied",
    })
    expect(created).toMatchObject({
      description: "Reviewed description",
      projectId: project.id,
      teamId: owner.teamId,
      title: "Ship the feature",
    })
  })

  test("validates payloads and rejects cross-workspace draft targets", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const foreignArtifact = await createArtifact(db, outsider.actor, {
      kind: "spec",
      title: "Foreign document",
    })

    await expect(
      proposeDraft(db, {
        kind: "artifact.create",
        payload: { title: "Missing body" },
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
    await expect(
      proposeDraft(db, {
        kind: "artifact.update",
        payload: { artifactId: foreignArtifact.id, bodyMarkdown: "# Leak" },
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidTarget" })
  })

  test("enforces five drafts and claims every decision only once", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const createPendingDraft = () =>
      proposeDraft(db, {
        kind: "issue.create",
        payload: {
          description: "",
          teamId: owner.teamId,
          title: "Proposed issue",
        },
        run,
      })

    const applied = await createPendingDraft()
    await applyDraft(db, owner.actor, { draftId: applied.id })
    const rejected = await createPendingDraft()
    const pending = await createPendingDraft()
    await createPendingDraft()
    await createPendingDraft()
    const [runWithPending] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, run.id))
    expect(runWithPending?.reviewStatus).toBe("pending")
    await expect(createPendingDraft()).rejects.toMatchObject({
      key: "errors.draft.limitReached",
    })

    await rejectDraft(db, owner.actor, {
      draftId: rejected.id,
      reason: "No longer needed",
    })
    await expect(
      rejectDraft(db, owner.actor, { draftId: rejected.id }),
    ).rejects.toMatchObject({ key: "errors.draft.alreadyDecided", status: 409 })
    await rejectAgentRun(db, owner.actor, {
      runId: run.id,
      reason: "Review complete",
    })

    const rows = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.runId, run.id))
    const states = new Map(rows.map((row) => [row.id, row.status]))
    const [savedPending] = await db
      .select()
      .from(agentDraft)
      .where(
        and(eq(agentDraft.id, pending.id), eq(agentDraft.status, "rejected")),
      )
    const [savedRun] = await db
      .select()
      .from(agentRun)
      .where(eq(agentRun.id, run.id))

    expect(states.get(applied.id)).toBe("applied")
    expect(states.get(rejected.id)).toBe("rejected")
    expect(savedPending).toBeDefined()
    expect([...states.values()].sort()).toEqual([
      "applied",
      "rejected",
      "rejected",
      "rejected",
      "rejected",
    ])
    expect(savedRun?.reviewStatus).toBe("reviewed")
    await expect(
      rejectAgentRun(db, owner.actor, { runId: generateId() }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("rejects drafts and runs as the key's user when the actor is an accountable agent", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Initial context",
        expectedOutcome: "Initial result",
        teamId: owner.teamId,
        title: "Initial title",
      },
      run,
    })
    const agentActor: WorkspaceActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
    }
    const rejected = await rejectDraft(db, agentActor, {
      draftId: draft.id,
      reason: "not needed",
    })
    expect(rejected).toMatchObject({
      decidedByUserId: owner.userId,
      id: draft.id,
      status: "rejected",
    })
    await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "Second",
        expectedOutcome: "Second result",
        teamId: owner.teamId,
        title: "Second title",
      },
      run,
    })
    const decided = await rejectAgentRun(db, agentActor, {
      reason: "stop",
      runId: run.id,
    })
    expect(decided).toMatchObject({ id: run.id })
    const rows = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.runId, run.id))
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.status).toBe("rejected")
      expect(row.decidedByUserId).toBe(owner.userId)
    }
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.rejected"))
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
  })

  test("requires an accountable actor and hides foreign drafts", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# Plan", kind: "spec", title: "Plan" },
      run,
    })
    const aiActor: WorkspaceActor = { ...owner.actor, kind: "ai_agent" }

    await expect(
      applyDraft(db, aiActor, { draftId: draft.id }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    await expect(
      applyDraft(db, outsider.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.notFound", status: 404 })
    await expect(
      applyDraft(db, owner.actor, {
        draftId: draft.id,
        edits: { status: "published" },
      }),
    ).rejects.toMatchObject({ key: "errors.draft.invalidPayload" })
  })

  test("a draft whose target left the workspace on a team move is refused before any write and still rejectable", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const target = await createWorkspaceWithOwner(db, {
      teamKey: "DST",
      teamName: "Destination",
      userId: owner.userId,
      workspaceName: "Destination Workspace",
    })
    const row = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Moving",
    })
    const doc = await createArtifact(db, owner.actor, {
      kind: "doc",
      links: [{ target: { id: row.id, type: "issue" } }],
      title: "Moving doc",
    })
    const run = await makeRun(db, owner.actor, {
      contextId: doc.id,
      contextType: "artifact",
    })
    const draft = await proposeDraft(db, {
      kind: "artifact.update",
      payload: { artifactId: doc.id, bodyMarkdown: "# Moved target" },
      run,
    })
    const bodyBefore = await db.query.artifact.findFirst({
      where: eq(artifact.id, doc.id),
    })
    const preview = await previewTeamWorkspaceMove(db, {
      teamId: owner.teamId,
      targetWorkspaceId: target.workspaceId,
      userId: owner.userId,
    })
    await moveTeamToWorkspace(db, {
      expectedPreviewHash: preview.previewHash,
      targetWorkspaceId: target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })

    // The source stops offering the pending review, and the apply is
    // refused with the draft's own NOT_FOUND before any write.
    expect(await listPendingAgentDraftRuns(db, owner.actor)).toEqual([])
    await expect(
      applyDraft(db, owner.actor, { draftId: draft.id }),
    ).rejects.toMatchObject({ key: "errors.draft.notFound", status: 404 })
    const [afterApply] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(afterApply).toMatchObject({
      status: "pending",
      workspaceId: owner.workspaceId,
    })
    // The moved document is untouched and no decision event was written.
    const moved = await db.query.artifact.findFirst({
      where: eq(artifact.id, doc.id),
    })
    expect(moved?.workspaceId).toBe(target.workspaceId)
    expect(moved?.bodyMarkdown).toBe(bodyBefore?.bodyMarkdown)
    const decisionEvents = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        or(
          eq(activityEvent.type, "agent_draft.applied"),
          eq(activityEvent.type, "agent_draft.rejected"),
        ),
      )
    expect(decisionEvents).toEqual([])

    // The rejection of the orphaned draft still decides it.
    await rejectDraft(db, owner.actor, { draftId: draft.id })
    const [decided] = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(decided).toMatchObject({
      status: "rejected",
      workspaceId: owner.workspaceId,
    })
    expect(await listPendingAgentDraftRuns(db, owner.actor)).toEqual([])
  })
})

describe("draft proposals as pending decisions (CIN-133)", () => {
  async function proposedEvents(
    db: ReturnType<typeof createMemoryDb>,
  ): Promise<(typeof activityEvent.$inferSelect)[]> {
    return db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "agent_draft.proposed"))
  }

  async function proposalNotices(
    db: ReturnType<typeof createMemoryDb>,
    userId: string,
  ) {
    return db
      .select({ id: notification.id })
      .from(notification)
      .innerJoin(
        activityEvent,
        eq(notification.activityEventId, activityEvent.id),
      )
      .where(
        sql`${notification.userId} = ${userId} and ${activityEvent.type} = 'agent_draft.proposed'`,
      )
  }

  test("proposing a draft tells the member who requested the run", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Tell the requester" },
      run,
    })

    const events = await proposedEvents(db)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "ai_agent",
      actorUserId: owner.userId,
      issueId: null,
      targetId: run.id,
      targetType: "agent_run",
      workspaceId: owner.workspaceId,
    })
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      draftId: draft.id,
      runId: run.id,
    })

    // The requester is the audience of an AI-actor event: unlike a human
    // write, the agent acting for them does not self-exclude them.
    expect(await proposalNotices(db, owner.userId)).toHaveLength(1)
    const [row] = await db
      .select()
      .from(notification)
      .where(eq(notification.userId, owner.userId))
    expect(row?.activityEventId).toBe(events[0]?.id)
  })

  test("the per-run cap refuses a sixth draft without event or notice", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const run = await makeRun(db, owner.actor)
    for (let index = 0; index < 5; index += 1) {
      await proposeDraft(db, {
        kind: "intake.create",
        payload: { teamId: owner.teamId, title: `Capped ${index}` },
        run,
      })
    }
    await expect(
      proposeDraft(db, {
        kind: "intake.create",
        payload: { teamId: owner.teamId, title: "Sixth" },
        run,
      }),
    ).rejects.toMatchObject({ key: "errors.draft.limitReached" })

    expect(await proposedEvents(db)).toHaveLength(5)
    expect(await proposalNotices(db, owner.userId)).toHaveLength(5)
    const drafts = await db
      .select({ id: agentDraft.id })
      .from(agentDraft)
      .where(eq(agentDraft.runId, run.id))
    expect(drafts).toHaveLength(5)
  })

  test("a requester who left the workspace is not notified, the audit stays", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const run = await makeRun(db, peer.actor)
    await db
      .delete(workspaceMembership)
      .where(eq(workspaceMembership.userId, peer.userId))

    await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Orphaned requester" },
      run,
    })

    // The audit event still lands (the run happened); the inbox row does
    // not, because the recipient is no longer a member.
    expect(await proposedEvents(db)).toHaveLength(1)
    expect(await proposalNotices(db, peer.userId)).toHaveLength(0)
  })
})
