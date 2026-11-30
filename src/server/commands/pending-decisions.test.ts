import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { updateCadenceDays } from "@/lib/project-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  intake,
  notification,
  project,
  team,
  workspaceMembership,
} from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft, rejectDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import {
  createIntake,
  declineIntake,
  requestIntakeClarification,
  respondToIntakeClarification,
} from "./intake"
import { deleteNotifications, markNotificationsRead } from "./notification"
import { setNotificationPreference } from "./notification-preference"
import {
  emitOverdueUpdateReminders,
  listPendingDecisions,
  pendingDecisionsBatchMax,
} from "./pending-decisions"
import { createProject, updateProject } from "./project"
import { postProjectUpdate } from "./project-update"
import {
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "./team-workspace-move"

// A frozen clock: every cadence assertion compares against this instant.
const NOW = new Date("2026-10-15T12:00:00.000Z")
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)

/** One draft waiting on the run's requester, through the real commands. */
async function seedPendingDraft(
  db: ReturnType<typeof createMemoryDb>,
  requester: { actor: WorkspaceActor },
  teamId: string,
  title: string,
) {
  const run = await startAgentRun(db, requester.actor, {
    contextType: "none",
    model: "test-model",
    prompt: `Draft ${title}`,
    provider: "fake",
  })
  return proposeDraft(db, {
    kind: "intake.create",
    payload: { teamId, title },
    run,
  })
}

/** A live project led by `leadUserId` whose last update is `lastUpdateAt`. */
async function seedOverdueProject(
  db: ReturnType<typeof createMemoryDb>,
  owner: Awaited<ReturnType<typeof seedOwner>>,
  name: string,
  leadUserId: string,
  lastUpdateAt: Date,
) {
  const created = await createProject(db, {
    actor: owner.actor,
    leadUserId,
    name,
    now: lastUpdateAt,
  })
  await postProjectUpdate(db, {
    actor: owner.actor,
    body: "Kickoff is done.",
    health: "on_track",
    now: lastUpdateAt,
    projectId: created.id,
  })
  return created
}

async function noticesFor(
  db: ReturnType<typeof createMemoryDb>,
  userId: string,
  eventType?: string,
) {
  return db
    .select({ id: notification.id, eventId: notification.activityEventId })
    .from(notification)
    .innerJoin(
      activityEvent,
      eq(notification.activityEventId, activityEvent.id),
    )
    .where(
      eventType
        ? sql`${notification.userId} = ${userId} and ${activityEvent.type} = ${eventType}`
        : eq(notification.userId, userId),
    )
}

async function eventsOfType(
  db: ReturnType<typeof createMemoryDb>,
  type: string,
) {
  return db.select().from(activityEvent).where(eq(activityEvent.type, type))
}

describe("listPendingDecisions", () => {
  test("shows each member only their own drafts, questions and overdue projects", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await seedPendingDraft(db, peer, owner.teamId, "Peer draft")
    const intakeMine = await createIntake(db, {
      actor: peer.actor,
      teamId: owner.teamId,
      title: "Peer intake",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: intakeMine.id,
      now: ago(3),
      question: "Which endpoint?",
    })
    await seedOverdueProject(db, owner, "Owner project", owner.userId, ago(9))

    const peerQueue = await listPendingDecisions(db, peer.actor, { now: NOW })
    expect(peerQueue.map((row) => [row.kind, row.targetTitle]).sort()).toEqual([
      ["agent_draft", "Peer draft"],
      ["intake_clarification", "Peer intake"],
    ])

    const ownerQueue = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(ownerQueue).toEqual([
      {
        createdAt: ago(9),
        id: expect.any(String),
        kind: "project_update",
        leadName: "Owner",
        recommendation: null,
        targetId: expect.any(String),
        targetTitle: "Owner project",
      },
    ])
  })

  test("a draft from a run executed for a member waits on that member", async () => {
    // The CIN-132 contract: a scheduled run carries the user id it was
    // created for and an agent actor kind; the queue keys on that member.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const scheduledActor = {
      ...peer.actor,
      credentialId: "key_schedule",
      kind: "ai_agent" as const,
    }
    const run = await startAgentRun(db, scheduledActor, {
      contextType: "none",
      model: "test-model",
      prompt: "Weekly report",
      provider: "fake",
    })
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId: owner.teamId, title: "Weekly report draft" },
      run,
    })

    const peerQueue = await listPendingDecisions(db, peer.actor, { now: NOW })
    expect(peerQueue.find((row) => row.id === draft.id)?.kind).toBe(
      "agent_draft",
    )
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
  })

  test("a draft whose record left the workspace leaves the queue", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const target = await seedOwner(db)
    // The move needs the owner role on both sides: the same user leads both.
    await db.insert(workspaceMembership).values({
      createdAt: NOW,
      email: owner.actor.email,
      id: generateId(),
      role: "owner",
      updatedAt: NOW,
      userId: owner.userId,
      workspaceId: target.workspaceId,
    })
    // Both seeded workspaces use the `PLA` key; rename the source team so
    // the move does not collide with the destination's own key.
    await db.update(team).set({ key: "MIG" }).where(eq(team.id, owner.teamId))
    const draft = await seedPendingDraft(
      db,
      owner,
      owner.teamId,
      "Moving team draft",
    )
    const peerQueue = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(peerQueue.map((row) => row.id)).toContain(draft.id)

    const preview = await previewTeamWorkspaceMove(db, {
      targetWorkspaceId: target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    await moveTeamToWorkspace(db, {
      expectedPreviewHash: preview.previewHash,
      targetWorkspaceId: target.workspaceId,
      teamId: owner.teamId,
      userId: owner.userId,
    })
    const after = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(after.map((row) => row.id)).not.toContain(draft.id)
  })

  test("a decided draft leaves the queue without losing its trail", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    // The peer requested the run; the owner (who reviews) rejects it.
    const draft = await seedPendingDraft(
      db,
      peer,
      owner.teamId,
      "Decided draft",
    )
    await rejectDraft(db, owner.actor, { draftId: draft.id, now: NOW })

    expect(await listPendingDecisions(db, peer.actor, { now: NOW })).toEqual([])
    // The record stays: the audit of the decision is intact.
    const rows = await db
      .select()
      .from(agentDraft)
      .where(eq(agentDraft.id, draft.id))
    expect(rows[0]?.status).toBe("rejected")
  })

  test("an intake waits on its creator until an answer, a decline or a new question moves it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const creator = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIntake(db, {
      actor: creator.actor,
      teamId: owner.teamId,
      title: "Waiting intake",
    })
    const asked = await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: ago(4),
      question: "What is the scope?",
    })
    const clarificationId = asked.clarifications[0]?.id ?? ""

    const waiting = await listPendingDecisions(db, creator.actor, {
      now: NOW,
    })
    expect(waiting).toEqual([
      {
        createdAt: ago(4),
        id: created.id,
        kind: "intake_clarification",
        leadName: null,
        recommendation: null,
        targetId: created.id,
        targetTitle: "Waiting intake",
      },
    ])
    // Not the asker's queue: the question is the creator's to answer.
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )

    await respondToIntakeClarification(db, {
      actor: creator.actor,
      clarificationId,
      intakeId: created.id,
      now: ago(3),
      response: "Scope is the queue.",
    })
    expect(await listPendingDecisions(db, creator.actor, { now: NOW })).toEqual(
      [],
    )

    // A new question opens a new wait (the row re-appears, re-stamped).
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: ago(2),
      question: "And the deadline?",
    })
    const again = await listPendingDecisions(db, creator.actor, { now: NOW })
    expect(again).toHaveLength(1)
    expect(again[0]?.createdAt).toEqual(ago(2))

    await declineIntake(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: ago(1),
      reason: "Superseded.",
    })
    expect(await listPendingDecisions(db, creator.actor, { now: NOW })).toEqual(
      [],
    )
    // The intake and its audit survive; only the wait is gone.
    const rows = await db.select().from(intake).where(eq(intake.id, created.id))
    expect(rows[0]?.status).toBe("declined")
  })

  test("an overdue project waits on its lead within the health cadence", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await seedOverdueProject(
      db,
      owner,
      "Cadence project",
      owner.userId,
      ago(8),
    )

    // Not yet due inside the cadence, due past it (`healthState` age).
    expect(
      await listPendingDecisions(db, owner.actor, {
        now: new Date(ago(8).getTime() + (updateCadenceDays - 1) * DAY),
      }),
    ).toEqual([])
    // Exactly at the cadence boundary the health is not yet missing_update.
    expect(
      await listPendingDecisions(db, owner.actor, {
        now: new Date(ago(8).getTime() + updateCadenceDays * DAY),
      }),
    ).toEqual([])
    const due = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(due).toHaveLength(1)
    expect(due[0]).toMatchObject({
      createdAt: ago(8),
      id: created.id,
      kind: "project_update",
      leadName: "Owner",
      targetTitle: "Cadence project",
    })
  })

  test("a project that never posted an update never waits", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await createProject(db, {
      actor: owner.actor,
      leadUserId: owner.userId,
      name: "Silent project",
      now: ago(30),
    })
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
  })

  test("closed, archived, trashed and reassignee-less projects leave the queue", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const closed = await seedOverdueProject(
      db,
      owner,
      "Closed",
      owner.userId,
      ago(9),
    )
    const archived = await seedOverdueProject(
      db,
      owner,
      "Archived",
      owner.userId,
      ago(9),
    )
    const trashed = await seedOverdueProject(
      db,
      owner,
      "Trashed",
      owner.userId,
      ago(9),
    )
    const reassigned = await seedOverdueProject(
      db,
      owner,
      "Reassigned",
      owner.userId,
      ago(9),
    )

    await updateProject(db, {
      actor: owner.actor,
      projectId: closed.id,
      now: NOW,
      status: "completed",
    })
    await db
      .update(project)
      .set({ archivedAt: NOW })
      .where(eq(project.id, archived.id))
    await db
      .update(project)
      .set({ deletedAt: NOW })
      .where(eq(project.id, trashed.id))
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: null,
      projectId: reassigned.id,
      now: NOW,
    })

    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
  })

  test("posting an update ends the wait and a future occurrence waits again", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await seedOverdueProject(
      db,
      owner,
      "Rolling project",
      owner.userId,
      ago(9),
    )
    expect(
      (await listPendingDecisions(db, owner.actor, { now: NOW })).map(
        (row) => row.kind,
      ),
    ).toEqual(["project_update"])

    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Back on schedule.",
      health: "on_track",
      now: NOW,
      projectId: created.id,
    })
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
    expect(
      await listPendingDecisions(db, owner.actor, {
        now: new Date(NOW.getTime() + 2 * DAY),
      }),
    ).toEqual([])
    // Future occurrence: the next cadence over, the same project waits again.
    const later = await listPendingDecisions(db, owner.actor, {
      now: new Date(NOW.getTime() + (updateCadenceDays + 1) * DAY),
    })
    expect(later).toHaveLength(1)
    expect(later[0]?.createdAt).toEqual(NOW)
  })

  test("reading the queue never writes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await seedPendingDraft(db, peer, owner.teamId, "Quiet read")
    await seedOverdueProject(db, owner, "Quiet project", owner.userId, ago(9))
    const beforeEvents = await eventsOfType(db, "project.update_overdue")
    const beforeNotices = await noticesFor(
      db,
      owner.userId,
      "project.update_overdue",
    )

    for (let pass = 0; pass < 3; pass += 1) {
      await listPendingDecisions(db, owner.actor, { now: NOW })
      await listPendingDecisions(db, peer.actor, { now: NOW })
    }

    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(
      beforeEvents.length,
    )
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(beforeNotices.length)
  })
})

describe("emitOverdueUpdateReminders", () => {
  test("reminds the lead once per cycle through the inbox fan-out", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await seedOverdueProject(
      db,
      owner,
      "Overdue one",
      owner.userId,
      ago(9),
    )

    const result = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(result).toEqual({ emitted: 1, examined: 1 })

    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "ai_agent",
      actorUserId: null,
      targetId: created.id,
      targetType: "project",
      workspaceId: owner.workspaceId,
    })
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      cycleKey: String(ago(9).getTime()),
      recipientUserId: owner.userId,
    })

    // The scheduler event does not self-exclude the lead: the reminder row
    // lands on the lead's inbox.
    const notices = await noticesFor(db, owner.userId, "project.update_overdue")
    expect(notices).toHaveLength(1)
    expect(notices[0]?.eventId).toBe(events[0]?.id)
  })

  test("a retry and a re-run keep one notice per cycle", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Dedup project", owner.userId, ago(9))

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    // Same tick retried, and a second hourly tick over unchanged state.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(
      await emitOverdueUpdateReminders(db, {
        now: new Date(NOW.getTime() + DAY),
      }),
    ).toEqual({ emitted: 0, examined: 0 })

    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(1)
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(1)
  })

  test("two crons racing the same cycle land one notice", async () => {
    // Fresh database so both passes see an un-announced cycle: both read
    // the candidate before either writes, and the per-write guard (one
    // atomic batch each) lets only one event and one notice land.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Racing project", owner.userId, ago(9))

    const [first, second] = await Promise.all([
      emitOverdueUpdateReminders(db, { now: NOW }),
      emitOverdueUpdateReminders(db, { now: NOW }),
    ])
    expect(first.emitted + second.emitted).toBe(1)
    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(1)
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(1)
  })

  test("posting an update closes the cycle and a future occurrence re-notifies", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await seedOverdueProject(
      db,
      owner,
      "Closed cycle",
      owner.userId,
      ago(9),
    )
    await emitOverdueUpdateReminders(db, { now: NOW })

    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Update is in.",
      health: "on_track",
      now: NOW,
      projectId: created.id,
    })
    // Current cycle is over: re-running the scan announces nothing.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    // The queue stopped waiting the moment the update landed.
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )

    // A future occurrence: past the next cadence, a new cycle announces.
    const later = new Date(NOW.getTime() + (updateCadenceDays + 1) * DAY)
    expect(await emitOverdueUpdateReminders(db, { now: later })).toEqual({
      emitted: 1,
      examined: 1,
    })
    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(2)
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(2)
  })

  test("a silenced preference drops the notice, never the audit event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Silenced", owner.userId, ago(9))
    await setNotificationPreference(db, owner.actor, {
      enabled: false,
      event: "project_update_overdue",
    })

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(1)
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(0)
  })

  test("a lead who left the workspace gets no notice", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const lead = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await seedOverdueProject(db, owner, "Orphan lead", lead.userId, ago(9))
    await db
      .delete(workspaceMembership)
      .where(eq(workspaceMembership.userId, lead.userId))

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    expect(
      await noticesFor(db, lead.userId, "project.update_overdue"),
    ).toHaveLength(0)
  })

  test("the pass is bounded and takes the longest-waiting cycles first", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const older = await seedOverdueProject(
      db,
      owner,
      "Older",
      owner.userId,
      ago(20),
    )
    await seedOverdueProject(db, owner, "Newer", owner.userId, ago(9))

    const result = await emitOverdueUpdateReminders(db, { limit: 1, now: NOW })
    expect(result).toEqual({ emitted: 1, examined: 1 })
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(1)
    expect(events[0]?.targetId).toBe(older.id)

    // The batch bound is the exported maximum, whatever the caller asks.
    const capped = await emitOverdueUpdateReminders(db, {
      limit: 10_000,
      now: NOW,
    })
    expect(capped.examined).toBeLessThanOrEqual(pendingDecisionsBatchMax)
  })
})

describe("notices are pointers, not the decision", () => {
  test("reading or discarding the notice leaves the queue item standing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Pointer only", owner.userId, ago(9))
    await emitOverdueUpdateReminders(db, { now: NOW })
    const [notice] = await noticesFor(
      db,
      owner.userId,
      "project.update_overdue",
    )

    await markNotificationsRead(db, {
      actor: owner.actor,
      ids: [notice?.id ?? ""],
      now: NOW,
    })
    const stillThere = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(stillThere).toHaveLength(1)

    await deleteNotifications(db, {
      actor: owner.actor,
      ids: [notice?.id ?? ""],
    })
    expect(
      await listPendingDecisions(db, owner.actor, { now: NOW }),
    ).toHaveLength(1)
    // And the next scan does not re-announce the same cycle for the lost row.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
  })

  test("an overdue queue row does not depend on the notice existing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Queue first", owner.userId, ago(9))
    // No scan has run at all — the queue already waits on live state.
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(0)
    expect(
      await listPendingDecisions(db, owner.actor, { now: NOW }),
    ).toHaveLength(1)
    // And the draft/intake rows stand on their state machines too.
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const draft = await seedPendingDraft(
      db,
      peer,
      owner.teamId,
      "No notice yet",
    )
    const row = await listPendingDecisions(db, peer.actor, { now: NOW })
    expect(row.map((item) => item.id)).toContain(draft.id)
  })
})

describe("weekly draft recommendation in the queue (CIN-133 fix round)", () => {
  /**
   * The draft row CIN-132 will write for the weekly report: kind
   * `project.update`, target `project`, payload carrying a health validated
   * against `projectUpdateHealths` — plus free body and sources the queue
   * must never return. Inserted directly because this base's `proposeDraft`
   * has no kind for it yet (post-integration fixture).
   */
  async function seedWeeklyDraft(
    db: ReturnType<typeof createMemoryDb>,
    input: {
      owner: Awaited<ReturnType<typeof seedOwner>>
      payload: Record<string, unknown>
      projectId: string
      requester?: { actor: WorkspaceActor }
    },
  ) {
    const run = await startAgentRun(
      db,
      (input.requester ?? input.owner).actor,
      {
        contextType: "project",
        contextId: input.projectId,
        model: "test-model",
        prompt: "Weekly report",
        provider: "fake",
      },
    )
    await db.insert(agentDraft).values({
      appliedPayload: null,
      appliedRecordId: null,
      appliedRecordType: null,
      baseVersion: null,
      createdAt: ago(1),
      decidedAt: null,
      decidedByUserId: null,
      edited: false,
      id: generateId(),
      kind: "project.update",
      payload: JSON.stringify(input.payload),
      rejectReason: null,
      runId: run.id,
      status: "pending",
      targetId: input.projectId,
      targetType: "project",
      workspaceId: input.owner.workspaceId,
    })
    return run
  }

  test("the weekly draft shows the project name and the validated health", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Reported project",
      now: ago(3),
    })
    await seedWeeklyDraft(db, {
      owner,
      payload: {
        body: "Free text with dates and other members' notes.",
        health: "at_risk",
        sources: [{ id: "issue_1", type: "issue" }],
      },
      projectId: project.id,
    })

    const rows = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row).toMatchObject({
      kind: "agent_draft",
      recommendation: "at_risk",
      targetTitle: "Reported project",
    })
    // The queue is a pointer: no draft body, payload or source records.
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "createdAt",
      "id",
      "kind",
      "leadName",
      "recommendation",
      "targetId",
      "targetTitle",
    ])
  })

  test("an unexpected health value or draft kind yields no recommendation", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Guarded project",
      now: ago(3),
    })
    // The hostile/invalid class: wrong enum member, wrong JSON type, null.
    for (const health of ["green", { level: "on_track" }, null, ""]) {
      await seedWeeklyDraft(db, {
        owner,
        payload: { body: "Body.", health },
        projectId: project.id,
      })
    }
    // A health key on a draft that is not the weekly kind stays ignored.
    await db.insert(agentDraft).values({
      appliedPayload: null,
      appliedRecordId: null,
      appliedRecordType: null,
      baseVersion: null,
      createdAt: ago(1),
      decidedAt: null,
      decidedByUserId: null,
      edited: false,
      id: generateId(),
      kind: "intake.create",
      payload: JSON.stringify({ health: "on_track", title: "Not weekly" }),
      rejectReason: null,
      runId: (
        await startAgentRun(db, owner.actor, {
          contextType: "none",
          model: "test-model",
          prompt: "Foreign kind",
          provider: "fake",
        })
      ).id,
      status: "pending",
      targetId: owner.teamId,
      targetType: "team",
      workspaceId: owner.workspaceId,
    })

    const rows = await listPendingDecisions(db, owner.actor, { now: NOW })
    expect(rows).toHaveLength(5)
    expect(rows.map((row) => row.recommendation)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ])
    // The project-name projection stands for the weekly rows; the intake
    // draft keeps its payload title.
    const titles = rows.map((row) => row.targetTitle)
    expect(titles.filter((title) => title === "Guarded project")).toHaveLength(
      4,
    )
    expect(titles).toContain("Not weekly")
  })

  test("another member's weekly draft never carries its recommendation here", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Peer reported project",
      now: ago(3),
    })
    await seedWeeklyDraft(db, {
      owner,
      payload: { health: "off_track" },
      projectId: project.id,
      requester: peer,
    })

    // Not the owner's queue even though the owner could read the project:
    // the decision belongs to the member who requested the run.
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
    const peerRows = await listPendingDecisions(db, peer.actor, { now: NOW })
    expect(peerRows).toHaveLength(1)
    expect(peerRows[0]).toMatchObject({
      recommendation: "off_track",
      targetTitle: "Peer reported project",
    })
  })
})

describe("overdue reminders on reassignment (CIN-133)", () => {
  /** One reminded cycle under `leadUserId`, past the cadence at NOW. */
  async function seedRemindedProject(
    db: ReturnType<typeof createMemoryDb>,
    owner: Awaited<ReturnType<typeof seedOwner>>,
    name: string,
    leadUserId: string,
  ) {
    const created = await seedOverdueProject(
      db,
      owner,
      name,
      leadUserId,
      ago(9),
    )
    const first = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(first.emitted).toBe(1)
    return created
  }

  test("a project reassigned mid-cycle waits on the new lead with one notice", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await seedRemindedProject(
      db,
      owner,
      "Passed project",
      owner.userId,
    )

    // The lead changes inside the same open cycle, before any update.
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: peer.userId,
      now: NOW,
      projectId: created.id,
    })
    const second = await emitOverdueUpdateReminders(db, { now: NOW })

    // The occurrence is (cycle, authorized recipient): the new lead is told.
    expect(second.emitted).toBe(1)
    expect(second.examined).toBe(1)
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(1)
    // The retired lead keeps exactly the one notice it already had.
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(1)
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(2)
    expect(
      events.map((row) => JSON.parse(row.payload ?? "{}").recipientUserId),
    ).toEqual([owner.userId, peer.userId])
    // The queue moved with the lead: the new lead sees the overdue row.
    const peerRows = await listPendingDecisions(db, peer.actor, { now: NOW })
    expect(peerRows.map((row) => row.id)).toEqual([created.id])
    expect(await listPendingDecisions(db, owner.actor, { now: NOW })).toEqual(
      [],
    )
  })

  test("two crons racing after a reassignment land one notice for the new lead", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await seedRemindedProject(
      db,
      owner,
      "Raced project",
      owner.userId,
    )
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: peer.userId,
      now: NOW,
      projectId: created.id,
    })

    const [a, b] = await Promise.all([
      emitOverdueUpdateReminders(db, { now: NOW }),
      emitOverdueUpdateReminders(db, { now: NOW }),
    ])
    expect(a.emitted + b.emitted).toBe(1)
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(1)
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(2)
    // A third pass announces nothing further to anybody.
    const third = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(third.emitted).toBe(0)
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(1)
    expect(created).toBeTruthy()
  })

  test("a lead returning within the same cycle gets no second notice", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await seedRemindedProject(
      db,
      owner,
      "Flipped project",
      owner.userId,
    )
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: peer.userId,
      now: NOW,
      projectId: created.id,
    })
    await emitOverdueUpdateReminders(db, { now: NOW })
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(1)

    // Back to the original lead, still inside the same open cycle.
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: owner.userId,
      now: NOW,
      projectId: created.id,
    })
    const afterReturn = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(afterReturn.emitted).toBe(0)
    // The person who already received this cycle is never told it twice.
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(1)
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(1)
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(2)
  })

  test("a new cycle under the new lead announces that lead once again", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await seedRemindedProject(
      db,
      owner,
      "Relayed project",
      owner.userId,
    )
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: peer.userId,
      now: NOW,
      projectId: created.id,
    })
    await emitOverdueUpdateReminders(db, { now: NOW })

    // The new lead posts an update (closing the old cycle); it goes stale.
    await postProjectUpdate(db, {
      actor: peer.actor,
      body: "Back on it.",
      health: "on_track",
      now: ago(8),
      projectId: created.id,
    })
    const next = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(next.emitted).toBe(1)
    // Reference update + authorized recipient together form the occurrence:
    // one notice for the same lead in the new cycle.
    expect(
      await noticesFor(db, peer.userId, "project.update_overdue"),
    ).toHaveLength(2)
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(3)
    expect(JSON.parse(events[2]?.payload ?? "{}")).toEqual({
      cycleKey: String(ago(8).getTime()),
      recipientUserId: peer.userId,
    })
  })
})
