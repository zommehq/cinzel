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
  telegramConnection,
  telegramDelivery,
  workspaceMembership,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft, rejectDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import {
  createIntake,
  declineIntake,
  requestIntakeClarification,
  respondToIntakeClarification,
} from "./intake"
import {
  deleteNotifications,
  markNotificationsRead,
  telegramPendingCap,
} from "./notification"
import {
  setNotificationPreference,
  setTelegramNotificationPreference,
} from "./notification-preference"
import {
  emitOverdueUpdateReminders,
  listPendingDecisions,
  type PendingDecision,
  pendingDecisionsBatchMax,
} from "./pending-decisions"
import { createProject, updateProject } from "./project"
import { postProjectUpdate } from "./project-update"
import {
  moveTeamToWorkspace,
  previewTeamWorkspaceMove,
} from "./team-workspace-move"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  startTelegramConnection,
} from "./telegram-connection"
import { telegramDecisionSuspended } from "./telegram-delivery"

// A frozen clock: every cadence assertion compares against this instant.
const NOW = new Date("2026-10-15T12:00:00.000Z")
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW.getTime() - days * DAY)
const authSecret = "test-server-secret-0123456789abcdef-32"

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

/**
 * The whole queue through the page contract (CIN-136): the page every
 * existing scenario reads, unwrapped. Cursor follow-up is exercised in its
 * own block below.
 */
async function queueOf(
  db: ReturnType<typeof createMemoryDb>,
  actor: WorkspaceActor,
  input: { now?: Date } = {},
): Promise<PendingDecision[]> {
  const page = await listPendingDecisions(db, actor, input)
  return page.items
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

    const peerQueue = await queueOf(db, peer.actor, { now: NOW })
    expect(peerQueue.map((row) => [row.kind, row.targetTitle]).sort()).toEqual([
      ["agent_draft", "Peer draft"],
      ["intake_clarification", "Peer intake"],
    ])

    const ownerQueue = await queueOf(db, owner.actor, { now: NOW })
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

    const peerQueue = await queueOf(db, peer.actor, { now: NOW })
    expect(peerQueue.find((row) => row.id === draft.id)?.kind).toBe(
      "agent_draft",
    )
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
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
    const peerQueue = await queueOf(db, owner.actor, { now: NOW })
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
    const after = await queueOf(db, owner.actor, { now: NOW })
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

    expect(await queueOf(db, peer.actor, { now: NOW })).toEqual([])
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

    const waiting = await queueOf(db, creator.actor, { now: NOW })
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
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])

    await respondToIntakeClarification(db, {
      actor: creator.actor,
      clarificationId,
      intakeId: created.id,
      now: ago(3),
      response: "Scope is the queue.",
    })
    expect(await queueOf(db, creator.actor, { now: NOW })).toEqual([])

    // A new question opens a new wait (the row re-appears, re-stamped).
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: ago(2),
      question: "And the deadline?",
    })
    const again = await queueOf(db, creator.actor, { now: NOW })
    expect(again).toHaveLength(1)
    expect(again[0]?.createdAt).toEqual(ago(2))

    await declineIntake(db, {
      actor: owner.actor,
      intakeId: created.id,
      now: ago(1),
      reason: "Superseded.",
    })
    expect(await queueOf(db, creator.actor, { now: NOW })).toEqual([])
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
      await queueOf(db, owner.actor, {
        now: new Date(ago(8).getTime() + (updateCadenceDays - 1) * DAY),
      }),
    ).toEqual([])
    // Exactly at the cadence boundary the health is not yet missing_update.
    expect(
      await queueOf(db, owner.actor, {
        now: new Date(ago(8).getTime() + updateCadenceDays * DAY),
      }),
    ).toEqual([])
    const due = await queueOf(db, owner.actor, { now: NOW })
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
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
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

    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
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
      (await queueOf(db, owner.actor, { now: NOW })).map((row) => row.kind),
    ).toEqual(["project_update"])

    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Back on schedule.",
      health: "on_track",
      now: NOW,
      projectId: created.id,
    })
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
    expect(
      await queueOf(db, owner.actor, {
        now: new Date(NOW.getTime() + 2 * DAY),
      }),
    ).toEqual([])
    // Future occurrence: the next cadence over, the same project waits again.
    const later = await queueOf(db, owner.actor, {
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
      await queueOf(db, owner.actor, { now: NOW })
      await queueOf(db, peer.actor, { now: NOW })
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
    // `queue` is the internal Telegram eligibility marker (CIN-140): null
    // here, the lead never took the channel into; never publicly projected.
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      cycleKey: String(ago(9).getTime()),
      queue: null,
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
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])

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

  test("an occurrence refused by the queue cap keeps one event and gets its row when a slot opens", async () => {
    // F1 durable admission: with the link at its total ceiling (twice the
    // per-kind cap, parks included — the actionable quota itself is wide
    // open here), the pass writes the event (and the inbox row) but no
    // queue row; the next pass re-offers the Telegram admission against
    // the SAME event — no second event, no second notice, one row, no
    // duplicate — and once the row exists the occurrence stops being a
    // candidate.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Refused once", owner.userId, ago(9))
    const { code } = await startTelegramConnection(db, owner.actor, {
      now: NOW,
    })
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: "6123456789",
      code,
      now: NOW,
    })
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    const [linkRow] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, confirmed.connectionId))
    // A parked wall at the total ceiling: parks alone close the total
    // without holding the actionable quota.
    const wall = Array.from(
      { length: telegramPendingCap * 2 },
      (_, index) => `requeue-wall-${index}`,
    )
    await db.insert(activityEvent).values(
      wall.map((id) => ({
        createdAt: ago(1),
        id,
        issueId: null,
        payload: "{}",
        targetId: owner.workspaceId,
        targetType: "workspace",
        type: "issue.commented",
        workspaceId: owner.workspaceId,
      })),
    )
    await db.insert(telegramDelivery).values(
      wall.map((eventId) => ({
        authVersion: linkRow?.authVersion ?? "",
        connectionId: confirmed.connectionId,
        createdAt: ago(1),
        eventId,
        id: generateId(),
        lastError: telegramDecisionSuspended,
        nextAttemptAt: NOW,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })),
    )

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const events = await eventsOfType(db, "project.update_overdue")
    expect(events).toHaveLength(1)
    const overdueEventId = events[0]?.id as string
    const queuedRows = async () =>
      (
        await db
          .select({ id: telegramDelivery.id })
          .from(telegramDelivery)
          .where(eq(telegramDelivery.eventId, overdueEventId))
      ).length
    expect(await queuedRows()).toBe(0)

    // The sweep closes one parked row: the pass re-offers the admission
    // and the row lands on the same event.
    await db
      .update(telegramDelivery)
      .set({ lastError: "link_ineligible", status: "failed" })
      .where(eq(telegramDelivery.eventId, "requeue-wall-0"))
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await queuedRows()).toBe(1)
    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(1)
    expect(
      await noticesFor(db, owner.userId, "project.update_overdue"),
    ).toHaveLength(1)

    // A third pass finds the debt paid: not a candidate, still one row.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(await queuedRows()).toBe(1)
    // The announce was channel-eligible, so the event was born with the
    // owed marker pointing at that authorization generation (F1).
    const [marked] = await eventsOfType(db, "project.update_overdue")
    expect(JSON.parse(marked?.payload ?? "{}")).toMatchObject({
      queue: { authVersion: linkRow?.authVersion },
    })
  })

  test("an occurrence announced while the channel is off never returns to Telegram", async () => {
    // Eligibility is an announce-time fact, not a standing offer: the
    // lead linked but never took the category in, so the event carries no
    // marker; switching the preference on later must not resurrect the
    // reminder (the occurrence was never owed to the channel).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Off at announce", owner.userId, ago(9))
    const { code } = await startTelegramConnection(db, owner.actor, {
      now: NOW,
    })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: "6123456789",
      code,
      now: NOW,
    })

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const events = await eventsOfType(db, "project.update_overdue")
    expect(JSON.parse(events[0]?.payload ?? "{}").queue).toBeNull()
    expect(await rowsOf(db, events[0]?.id as string)).toBe(0)

    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(await rowsOf(db, events[0]?.id as string)).toBe(0)
    expect(await eventsOfType(db, "project.update_overdue")).toHaveLength(1)
  })

  test("a rotated authorization never inherits the owed reminder", async () => {
    // The debt is to the generation it was owed to: a re-confirmation (the
    // same chat, a new authVersion) is a new authorization, and the owed
    // re-offer must stop even with a free slot waiting.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Rotated link", owner.userId, ago(9))
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "rotate-wall",
    )

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const [event] = await eventsOfType(db, "project.update_overdue")
    const eventId = event?.id as string
    expect(JSON.parse(event?.payload ?? "{}")).toMatchObject({
      queue: { authVersion: linkRow.authVersion },
    })
    expect(await rowsOf(db, eventId)).toBe(0)

    // A slot opens, then the authorization rotates (re-confirmation).
    await closeParked(db, "rotate-wall-0")
    const again = await startTelegramConnection(db, owner.actor, { now: NOW })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: "6123456789",
      code: again.code,
      now: NOW,
    })
    const [after] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, confirmed.connectionId))
    expect(after?.authVersion).not.toBe(linkRow.authVersion)

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(await rowsOf(db, eventId)).toBe(0)
  })

  test("an opt-out stops the re-offer and taking the category back in resumes it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(db, owner, "Opt-out gap", owner.userId, ago(9))
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "optout-wall",
    )
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const [event] = await eventsOfType(db, "project.update_overdue")
    const eventId = event?.id as string
    await closeParked(db, "optout-wall-0")

    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: false,
      event: "project_update_overdue",
      now: NOW,
    })
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(await rowsOf(db, eventId)).toBe(0)

    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await rowsOf(db, eventId)).toBe(1)
  })

  test("a superseded cycle retires the owed reminder inside the insert", async () => {
    // The re-offer re-checks cycle and lead on a fresh project row inside
    // the queue insert itself: an update landing between the candidate
    // read and the fan-out batch (the project's race seam slips it there)
    // retires the debt exactly as it retires the first pass.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const projectId = (
      await seedOverdueProject(
        db,
        owner,
        "Moved mid-pass",
        owner.userId,
        ago(9),
      )
    ).id
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "move-wall",
    )
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const [event] = await eventsOfType(db, "project.update_overdue")
    const eventId = event?.id as string
    await closeParked(db, "move-wall-0")

    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(project)
        .set({ lastUpdateAt: NOW })
        .where(eq(project.id, projectId))
    })
    expect(await emitOverdueUpdateReminders(raced, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await rowsOf(db, eventId)).toBe(0)
  })

  test("a rotated authorization between the read and the insert never queues onto the new link", async () => {
    // Same seam, other arm: the candidate read sees the owed marker on the
    // current generation, then the link is disconnected and re-confirmed
    // (a new authorization with a new generation) before the fan-out
    // batch. The insert re-checks the generation against the live link,
    // so the old occurrence is never enqueued for the new one.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedOverdueProject(
      db,
      owner,
      "Rotated mid-pass",
      owner.userId,
      ago(9),
    )
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "gen-wall",
    )
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const [event] = await eventsOfType(db, "project.update_overdue")
    const eventId = event?.id as string
    await closeParked(db, "gen-wall-0")

    const raced = beforeFirstBatch(db, async () => {
      await disconnectTelegramConnection(db, owner.actor)
      const again = await startTelegramConnection(db, owner.actor, { now: NOW })
      await confirmTelegramConnection(db, {
        authSecret,
        chatId: "6123456789",
        code: again.code,
        now: NOW,
      })
    })
    expect(await emitOverdueUpdateReminders(raced, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await rowsOf(db, eventId)).toBe(0)
    // The new authorization stands, un-inherited: a fresh link, a fresh
    // generation, no queue row anywhere for the old event.
    const [after] = await db
      .select({
        authVersion: telegramConnection.authVersion,
        connectionId: telegramConnection.id,
      })
      .from(telegramConnection)
      .where(eq(telegramConnection.userId, owner.userId))
    expect(after?.connectionId).not.toBe(confirmed.connectionId)
    expect(after?.authVersion).not.toBe(linkRow.authVersion)
  })

  test("a wall of owed reminders without a free slot does not starve a newer project", async () => {
    // The candidate set must leave room: 50 announced-and-refused
    // occurrences (the oldest, one per project) fill the batch bound on
    // the first pass; while no quota slot is open they are not candidates
    // at all, so the next pass examines the newer project another lead is
    // waiting on instead of re-fanning refusals.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "starve-wall",
    )
    for (let index = 0; index < pendingDecisionsBatchMax; index += 1) {
      await seedOverdueProject(
        db,
        owner,
        `Starved ${index}`,
        owner.userId,
        ago(30 - index / 10),
      )
    }
    const newer = (
      await seedOverdueProject(db, owner, "Newer lead", peer.userId, ago(8))
    ).id

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: pendingDecisionsBatchMax,
      examined: pendingDecisionsBatchMax,
    })
    // The wall stays full: none of the fifty got a row.
    expect(await rowsOfType(db, owner.userId)).toBe(0)

    // The owed fifty leave the candidate set (no slot), so the newer
    // project is examined and announced on the very next pass.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    expect(
      await eventsForTarget(db, "project.update_overdue", newer),
    ).toHaveLength(1)

    // One parked row leaves the queue: exactly one total-ceiling slot is
    // free, so the per-link budget keeps exactly the OLDEST owed row in
    // the window (the actionable quota was never the wall) — the other
    // forty-nine owed rows leave the candidate set instead of spending
    // the batch bound on refusals.
    await closeParked(db, "starve-wall-0")
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await rowsOfType(db, owner.userId)).toBe(1)
  })

  test("a full actionable quota starves the pre-selection the same way, below the total ceiling", async () => {
    // Mirror wall: rows the due scan can act on, at the per-kind cap and
    // no parks — the total sits under the ceiling, yet the actionable
    // quota alone refuses admissions, so the owed fifty must still leave
    // the candidate window (the pre-selection must not disagree with the
    // fan-out about what a slot is).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillActionableQuota(db, owner, confirmed.connectionId, linkRow)
    for (let index = 0; index < pendingDecisionsBatchMax; index += 1) {
      await seedOverdueProject(
        db,
        owner,
        `Act-starved ${index}`,
        owner.userId,
        ago(30 - index / 10),
      )
    }
    const newer = (
      await seedOverdueProject(db, owner, "Act newer lead", peer.userId, ago(8))
    ).id

    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: pendingDecisionsBatchMax,
      examined: pendingDecisionsBatchMax,
    })
    expect(await rowsOfType(db, owner.userId)).toBe(0)
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    expect(
      await eventsForTarget(db, "project.update_overdue", newer),
    ).toHaveLength(1)
  })

  test.each(["total", "actionable"] as const)(
    "one free slot at the %s ceiling re-offers the oldest debt and announces a newer project on the same tick",
    async (ceiling) => {
      // Review F1: the owed wall of a jammed link may only enter the batch
      // window up to that link's free budget (the smaller of the two
      // quotas), oldest occurrence first. A flood of owed reminders on one
      // link must not spend the whole page: the same tick that re-offers
      // the debt must also carry the second link's owed re-offer and the
      // first announcement of a newer project.
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const peer = await seedMember(db, {
        role: "member",
        workspaceId: owner.workspaceId,
      })
      const { confirmed, linkRow } = await linkTelegram(db, owner)
      const peerLink = await linkTelegram(db, {
        ...peer,
        workspaceId: owner.workspaceId,
      })
      for (const actor of [owner.actor, peer.actor]) {
        await setTelegramNotificationPreference(db, actor, {
          enabled: true,
          event: "project_update_overdue",
          now: NOW,
        })
      }
      const fillOwnerWall =
        ceiling === "total" ? fillParkedQuota : fillActionableQuota
      await fillOwnerWall(
        db,
        owner,
        confirmed.connectionId,
        linkRow,
        "owner-wall",
      )
      await fillParkedQuota(
        db,
        { userId: peer.userId, workspaceId: owner.workspaceId },
        peerLink.confirmed.connectionId,
        peerLink.linkRow,
        "peer-wall",
      )
      let floodOldestId = ""
      for (let index = 0; index < pendingDecisionsBatchMax + 10; index += 1) {
        const seeded = await seedOverdueProject(
          db,
          owner,
          `Flood ${index}`,
          owner.userId,
          ago(30 - index / 10),
        )
        if (index === 0) floodOldestId = seeded.id
      }
      const owed = await seedOverdueProject(
        db,
        owner,
        "Peer owed",
        peer.userId,
        ago(9),
      )

      // Two passes announce all 61 occurrences (the page bound splits them
      // 50 + 11); both walls refuse every Telegram row, so every one of
      // them is now an owed debt on its link.
      expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
        emitted: pendingDecisionsBatchMax,
        examined: pendingDecisionsBatchMax,
      })
      expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
        emitted: 11,
        examined: 11,
      })
      expect(await rowsOfType(db, owner.userId)).toBe(0)
      expect(await rowsOfType(db, peer.userId)).toBe(0)

      // The owner link gets one free slot, the peer link two. A project a
      // third pass could announce for the peer is created now, unannounced.
      await closeParked(db, "owner-wall-0")
      await closeParked(db, "peer-wall-0")
      await closeParked(db, "peer-wall-1")
      const newer = (
        await seedOverdueProject(
          db,
          owner,
          "Newer eligible",
          peer.userId,
          ago(8),
        )
      ).id

      // The discriminating tick: the flood's 60 owed rows would fill the
      // page, but the owner link has budget for exactly its oldest debt,
      // so the window holds three rows and all three admissions land on
      // this single tick.
      expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
        emitted: 1,
        examined: 3,
      })
      expect(await rowsOfType(db, owner.userId)).toBe(1)
      expect(await rowsOfType(db, peer.userId)).toBe(2)
      // The owner row answers the OLDEST owed flood occurrence, the peer
      // rows answer its owed debt and the new announcement — each on
      // exactly one event (the re-offer never repeats the event).
      const floodEvents = await eventsForTarget(
        db,
        "project.update_overdue",
        floodOldestId,
      )
      expect(floodEvents).toHaveLength(1)
      expect(await rowsOf(db, floodEvents[0]?.id as string)).toBe(1)
      const owedEvents = await eventsForTarget(
        db,
        "project.update_overdue",
        owed.id,
      )
      expect(owedEvents).toHaveLength(1)
      expect(await rowsOf(db, owedEvents[0]?.id as string)).toBe(1)
      const newerEvents = await eventsForTarget(
        db,
        "project.update_overdue",
        newer,
      )
      expect(newerEvents).toHaveLength(1)
      expect(await rowsOf(db, newerEvents[0]?.id as string)).toBe(1)
      expect(
        await noticesFor(db, peer.userId, "project.update_overdue"),
      ).toHaveLength(2)

      // Both links are back at their ceiling: the remaining flood debts
      // left the window (no budget), so the next pass examines nothing.
      expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
        emitted: 0,
        examined: 0,
      })
    },
  )

  test("the per-link budget admits the oldest owed occurrences first, with ties ordered by project id", async () => {
    // Several free slots, more owed rows than slots, and a tied instant:
    // the budget cuts at the rank, the per-link order is (lastUpdateAt,
    // id), so the admitted set is deterministic even when two occurrences
    // carry the same instant.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { confirmed, linkRow } = await linkTelegram(db, owner)
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: NOW,
    })
    await fillParkedQuota(
      db,
      owner,
      confirmed.connectionId,
      linkRow,
      "tie-wall",
    )
    const oldest = await seedOverdueProject(
      db,
      owner,
      "Tie oldest",
      owner.userId,
      ago(20),
    )
    const tieA = await seedOverdueProject(
      db,
      owner,
      "Tie A",
      owner.userId,
      ago(15),
    )
    // Force the tied pair's id order to DISAGREE with the insertion
    // order: A is inserted first but B carries a fixed id that sorts
    // before A's ("!" precedes every id charset byte), so without the id
    // tie-break the pass falls back to row order (A first) while with it
    // the winner is B on every read. The id is set before the update row
    // exists, so no FK child needs repointing.
    const tieBId = "!tie-b"
    const createdB = await createProject(db, {
      actor: owner.actor,
      leadUserId: owner.userId,
      name: "Tie B",
      now: ago(15),
    })
    await db
      .update(project)
      .set({ id: tieBId })
      .where(eq(project.id, createdB.id))
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Kickoff is done.",
      health: "on_track",
      now: ago(15),
      projectId: tieBId,
    })
    const newest = await seedOverdueProject(
      db,
      owner,
      "Tie newest",
      owner.userId,
      ago(10),
    )
    // The page bound cuts four live projects whose instants partially
    // tie: the global order is (lastUpdateAt, id), so a page of two
    // announces the oldest and the smaller id of the tied pair — the
    // page is deterministic even when the timestamps tie.
    const firstTie = { id: tieBId }
    const secondTie = tieA
    expect(tieBId < tieA.id).toBe(true)
    const announcedFor = async (projectId: string) =>
      (await eventsForTarget(db, "project.update_overdue", projectId)).length
    expect(
      await emitOverdueUpdateReminders(db, { limit: 2, now: NOW }),
    ).toEqual({ emitted: 2, examined: 2 })
    expect(await announcedFor(oldest.id)).toBe(1)
    expect(await announcedFor(firstTie.id)).toBe(1)
    expect(await announcedFor(secondTie.id)).toBe(0)
    expect(await announcedFor(newest.id)).toBe(0)
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 2,
      examined: 2,
    })

    // Two slots free: exactly the two first-ranked debts stay in the
    // window — the oldest, then the tied pair's smaller project id. The
    // two other owed rows (the second tie and the newest) leave the set.
    await closeParked(db, "tie-wall-0")
    await closeParked(db, "tie-wall-1")
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 2,
    })
    const rowFor = async (projectId: string) => {
      const events = await eventsForTarget(
        db,
        "project.update_overdue",
        projectId,
      )
      expect(events).toHaveLength(1)
      return rowsOf(db, events[0]?.id as string)
    }
    expect(await rowFor(oldest.id)).toBe(1)
    expect(await rowFor(firstTie.id)).toBe(1)
    expect(await rowFor(secondTie.id)).toBe(0)
    expect(await rowFor(newest.id)).toBe(0)
    expect(await rowsOfType(db, owner.userId)).toBe(2)

    // Both slots are spent and the wall is whole again: the two remaining
    // debts have no budget and are not candidates at all.
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 0,
    })
  })
})

/** Links the owner to Telegram (no preference set) and reads the link row. */
async function linkTelegram(
  db: ReturnType<typeof createMemoryDb>,
  owner: { actor: WorkspaceActor; userId: string; workspaceId: string },
) {
  const { code } = await startTelegramConnection(db, owner.actor, { now: NOW })
  const confirmed = await confirmTelegramConnection(db, {
    authSecret,
    chatId: "6123456789",
    code,
    now: NOW,
  })
  const [linkRow] = await db
    .select({ authVersion: telegramConnection.authVersion })
    .from(telegramConnection)
    .where(eq(telegramConnection.id, confirmed.connectionId))
  return {
    confirmed,
    linkRow: { authVersion: linkRow?.authVersion ?? "" },
  }
}

/**
 * Fills the link's TOTAL ceiling (twice the per-kind cap) with `wall-<i>`
 * parked rows on hand-written events of another category: parks never hold
 * the actionable quota, so the overdue fan-out below is refused by the
 * total ceiling alone — the only refusal that opens the durable re-offer.
 */
async function fillParkedQuota(
  db: ReturnType<typeof createMemoryDb>,
  owner: { userId: string; workspaceId: string },
  connectionId: string,
  linkRow: { authVersion: string },
  prefix = "requeue-wall",
) {
  const wall = Array.from(
    { length: telegramPendingCap * 2 },
    (_, index) => `${prefix}-${index}`,
  )
  await db.insert(activityEvent).values(
    wall.map((id) => ({
      createdAt: ago(1),
      id,
      issueId: null,
      payload: "{}",
      targetId: owner.workspaceId,
      targetType: "workspace",
      type: "issue.commented",
      workspaceId: owner.workspaceId,
    })),
  )
  await db.insert(telegramDelivery).values(
    wall.map((eventId) => ({
      authVersion: linkRow.authVersion,
      connectionId,
      createdAt: ago(1),
      eventId,
      id: generateId(),
      lastError: telegramDecisionSuspended,
      nextAttemptAt: NOW,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })),
  )
}

/**
 * Fills the link's ACTIONABLE quota (rows the due scan can act on) at the
 * per-kind cap, with no parks: the total sits at the cap, below the total
 * ceiling, and only the actionable quota refuses admissions.
 */
async function fillActionableQuota(
  db: ReturnType<typeof createMemoryDb>,
  owner: { userId: string; workspaceId: string },
  connectionId: string,
  linkRow: { authVersion: string },
  prefix = "act-wall",
) {
  const wall = Array.from(
    { length: telegramPendingCap },
    (_, index) => `${prefix}-${index}`,
  )
  await db.insert(activityEvent).values(
    wall.map((id) => ({
      createdAt: ago(1),
      id,
      issueId: null,
      payload: "{}",
      targetId: owner.workspaceId,
      targetType: "workspace",
      type: "issue.commented",
      workspaceId: owner.workspaceId,
    })),
  )
  await db.insert(telegramDelivery).values(
    wall.map((eventId) => ({
      authVersion: linkRow.authVersion,
      connectionId,
      createdAt: ago(1),
      eventId,
      id: generateId(),
      lastError: null,
      nextAttemptAt: NOW,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })),
  )
}

/** One parked row closes: its quota slot is free again. */
async function closeParked(
  db: ReturnType<typeof createMemoryDb>,
  eventId: string,
) {
  await db
    .update(telegramDelivery)
    .set({ lastError: "link_ineligible", status: "failed" })
    .where(eq(telegramDelivery.eventId, eventId))
}

async function rowsOf(
  db: ReturnType<typeof createMemoryDb>,
  eventId: string,
): Promise<number> {
  return (
    await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.eventId, eventId))
  ).length
}

/** Queue rows this recipient holds for an overdue event of any project. */
async function rowsOfType(
  db: ReturnType<typeof createMemoryDb>,
  userId: string,
): Promise<number> {
  return (
    await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .innerJoin(activityEvent, eq(activityEvent.id, telegramDelivery.eventId))
      .where(
        sql`${telegramDelivery.userId} = ${userId} and ${activityEvent.type} = 'project.update_overdue'`,
      )
  ).length
}

async function eventsForTarget(
  db: ReturnType<typeof createMemoryDb>,
  type: string,
  targetId: string,
) {
  return db
    .select({ id: activityEvent.id, payload: activityEvent.payload })
    .from(activityEvent)
    .where(
      sql`${activityEvent.type} = ${type} and ${activityEvent.targetId} = ${targetId}`,
    )
}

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
    const stillThere = await queueOf(db, owner.actor, { now: NOW })
    expect(stillThere).toHaveLength(1)

    await deleteNotifications(db, {
      actor: owner.actor,
      ids: [notice?.id ?? ""],
    })
    expect(await queueOf(db, owner.actor, { now: NOW })).toHaveLength(1)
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
    expect(await queueOf(db, owner.actor, { now: NOW })).toHaveLength(1)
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
    const row = await queueOf(db, peer.actor, { now: NOW })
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

    const rows = await queueOf(db, owner.actor, { now: NOW })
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

    const rows = await queueOf(db, owner.actor, { now: NOW })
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
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
    const peerRows = await queueOf(db, peer.actor, { now: NOW })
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
    const peerRows = await queueOf(db, peer.actor, { now: NOW })
    expect(peerRows.map((row) => row.id)).toEqual([created.id])
    expect(await queueOf(db, owner.actor, { now: NOW })).toEqual([])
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
      queue: null,
      recipientUserId: peer.userId,
    })
  })
})

/**
 * CIN-136: the queue ships as pages. Oldest wait first with a total order
 * the opaque cursor can name (createdAt, kind, id — kinds separate sources
 * whose ids may coincide), one page plus the continuation proof per source,
 * and a resolved item that never comes back on a later page.
 */
describe("listPendingDecisions pagination", () => {
  /** A needs-info intake waiting on its creator at a chosen instant. */
  async function seedClarification(
    db: ReturnType<typeof createMemoryDb>,
    input: {
      creator: WorkspaceActor
      id: string
      teamId: string
      title: string
      updatedAt: Date
      workspaceId: string
    },
  ) {
    await db.insert(intake).values({
      context: "",
      createdAt: input.updatedAt,
      createdByUserId: input.creator.userId,
      expectedOutcome: "",
      id: input.id,
      origin: "human",
      status: "needs_info",
      teamId: input.teamId,
      title: input.title,
      updatedAt: input.updatedAt,
      workspaceId: input.workspaceId,
    })
  }

  /** A live overdue project led at a chosen instant, inserted directly. */
  async function seedOverdueRow(
    db: ReturnType<typeof createMemoryDb>,
    input: {
      id: string
      lastUpdateAt: Date
      leadUserId: string
      name: string
      workspaceId: string
    },
  ) {
    await db.insert(project).values({
      createdAt: input.lastUpdateAt,
      id: input.id,
      lastUpdateAt: input.lastUpdateAt,
      leadUserId: input.leadUserId,
      name: input.name,
      status: "in_progress",
      updatedAt: input.lastUpdateAt,
      workspaceId: input.workspaceId,
    })
  }

  /** A pending draft re-stamped to the instant the scenario needs. */
  async function reStampDraft(
    db: ReturnType<typeof createMemoryDb>,
    draftId: string,
    createdAt: Date,
  ) {
    await db
      .update(agentDraft)
      .set({ createdAt })
      .where(eq(agentDraft.id, draftId))
  }

  /** Weekly-report draft at a chosen instant (recommendation row). */
  async function seedWeeklyDraftAt(
    db: ReturnType<typeof createMemoryDb>,
    input: {
      createdAt: Date
      health: string
      owner: Awaited<ReturnType<typeof seedOwner>>
      projectId: string
    },
  ) {
    const run = await startAgentRun(db, input.owner.actor, {
      contextId: input.projectId,
      contextType: "project",
      model: "test-model",
      prompt: "Weekly report",
      provider: "fake",
    })
    await db.insert(agentDraft).values({
      appliedPayload: null,
      appliedRecordId: null,
      appliedRecordType: null,
      baseVersion: null,
      createdAt: input.createdAt,
      decidedAt: null,
      decidedByUserId: null,
      edited: false,
      id: generateId(),
      kind: "project.update",
      payload: JSON.stringify({
        body: "Weekly body.",
        health: input.health,
        sources: [],
      }),
      rejectReason: null,
      runId: run.id,
      status: "pending",
      targetId: input.projectId,
      targetType: "project",
      workspaceId: input.owner.workspaceId,
    })
  }

  /** Reads every page through the cursor, like the UI does. */
  async function readAllPages(
    db: ReturnType<typeof createMemoryDb>,
    actor: WorkspaceActor,
    input: { limit: number; now: Date },
  ) {
    const pages: Awaited<ReturnType<typeof listPendingDecisions>>[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 40; guard += 1) {
      const page = await listPendingDecisions(db, actor, { ...input, cursor })
      pages.push(page)
      if (!page.nextCursor) return pages
      cursor = page.nextCursor
    }
    throw new Error("the cursor never reached the end")
  }

  const identity = (page: { items: PendingDecision[] }) =>
    page.items.map((row) => `${row.kind}:${row.id}`)

  test("pages keep the oldest-first order and reach every row once", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const draftA = await seedPendingDraft(db, owner, owner.teamId, "Draft A")
    await reStampDraft(db, draftA.id, ago(25))
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-oldest",
      teamId: owner.teamId,
      title: "Question",
      updatedAt: ago(24),
      workspaceId: owner.workspaceId,
    })
    await seedOverdueRow(db, {
      id: "p-mid",
      lastUpdateAt: ago(23),
      leadUserId: owner.userId,
      name: "Overdue",
      workspaceId: owner.workspaceId,
    })
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-new",
      teamId: owner.teamId,
      title: "Newer question",
      updatedAt: ago(2),
      workspaceId: owner.workspaceId,
    })
    const draftB = await seedPendingDraft(db, owner, owner.teamId, "Draft B")
    await reStampDraft(db, draftB.id, ago(1))

    const pages = await readAllPages(db, owner.actor, { limit: 2, now: NOW })
    expect(pages.flatMap((page) => page.items).map((row) => row.id)).toEqual([
      draftA.id,
      "q-oldest",
      "p-mid",
      "q-new",
      draftB.id,
    ])
    expect(pages.map((page) => identity(page))).toEqual([
      [`agent_draft:${draftA.id}`, "intake_clarification:q-oldest"],
      ["project_update:p-mid", "intake_clarification:q-new"],
      [`agent_draft:${draftB.id}`],
    ])
    // Only the pages that have a next one carry a cursor.
    expect(pages.slice(0, -1).every((page) => page.nextCursor !== null)).toBe(
      true,
    )
    expect(pages.at(-1)?.nextCursor).toBeNull()
  })

  test("a full page without a left-over row closes the queue", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-1",
      teamId: owner.teamId,
      title: "One",
      updatedAt: ago(4),
      workspaceId: owner.workspaceId,
    })
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-2",
      teamId: owner.teamId,
      title: "Two",
      updatedAt: ago(3),
      workspaceId: owner.workspaceId,
    })
    // Exactly one page: the per-source probe finds nothing after it.
    const page = await listPendingDecisions(db, owner.actor, {
      limit: 2,
      now: NOW,
    })
    expect(page.nextCursor).toBeNull()

    await seedClarification(db, {
      creator: owner.actor,
      id: "q-3",
      teamId: owner.teamId,
      title: "Three",
      updatedAt: ago(2),
      workspaceId: owner.workspaceId,
    })
    const more = await listPendingDecisions(db, owner.actor, {
      limit: 2,
      now: NOW,
    })
    expect(more.nextCursor).not.toBeNull()
    const rest = await listPendingDecisions(db, owner.actor, {
      cursor: more.nextCursor ?? undefined,
      limit: 2,
      now: NOW,
    })
    expect(identity(rest)).toEqual(["intake_clarification:q-3"])
  })

  test("same-instant rows from different sources keep their slots, even with equal ids", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // The tie sits past the cadence: all three sources can stand there.
    const draft = await seedPendingDraft(db, owner, owner.teamId, "Tied draft")
    await reStampDraft(db, draft.id, ago(9))
    // The draft id is pushed past the shared id: only the kind can keep the
    // draft first (the id alone would order the tie the other way).
    await db
      .update(agentDraft)
      .set({ id: "zz-shared" })
      .where(eq(agentDraft.id, draft.id))
    await seedClarification(db, {
      creator: owner.actor,
      id: "shared-id",
      teamId: owner.teamId,
      title: "Tied question",
      updatedAt: ago(9),
      workspaceId: owner.workspaceId,
    })
    await seedOverdueRow(db, {
      id: "shared-id",
      lastUpdateAt: ago(9),
      leadUserId: owner.userId,
      name: "Tied project",
      workspaceId: owner.workspaceId,
    })

    // One row per page: the walk crosses the tie boundary twice and lands
    // on each of the three rows exactly once. Same id, different sources:
    // only the kind can tell them apart.
    const pages = await readAllPages(db, owner.actor, { limit: 1, now: NOW })
    expect(pages.map((page) => identity(page))).toEqual([
      ["agent_draft:zz-shared"],
      ["intake_clarification:shared-id"],
      ["project_update:shared-id"],
    ])
  })

  test("same-instant rows from one source order by id across the cursor", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (const id of ["tie-bbb", "tie-aaa", "tie-ccc"]) {
      await seedClarification(db, {
        creator: owner.actor,
        id,
        teamId: owner.teamId,
        title: `Tie ${id}`,
        updatedAt: ago(4),
        workspaceId: owner.workspaceId,
      })
    }
    const pages = await readAllPages(db, owner.actor, { limit: 1, now: NOW })
    expect(pages.map((page) => page.items[0]?.id)).toEqual([
      "tie-aaa",
      "tie-bbb",
      "tie-ccc",
    ])
  })

  test("an item resolved between pages stays out and shifts nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (const [id, when] of [
      ["q-1", ago(5)],
      ["q-2", ago(4)],
      ["q-3", ago(3)],
      ["q-4", ago(2)],
    ] as const) {
      await seedClarification(db, {
        creator: owner.actor,
        id,
        teamId: owner.teamId,
        title: `Q ${id}`,
        updatedAt: when,
        workspaceId: owner.workspaceId,
      })
    }
    const first = await listPendingDecisions(db, owner.actor, {
      limit: 2,
      now: NOW,
    })
    expect(identity(first)).toEqual([
      "intake_clarification:q-1",
      "intake_clarification:q-2",
    ])

    // The third wait is answered; the second (already shown) is answered
    // too: neither may return, and the unseen fourth must still be reached.
    await db.update(intake).set({ status: "open" }).where(eq(intake.id, "q-3"))
    await db.update(intake).set({ status: "open" }).where(eq(intake.id, "q-2"))
    const second = await listPendingDecisions(db, owner.actor, {
      cursor: first.nextCursor ?? undefined,
      limit: 2,
      now: NOW,
    })
    expect(identity(second)).toEqual(["intake_clarification:q-4"])
  })

  test("a foreign or malformed cursor never widens the scope", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const peer = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-own",
      teamId: owner.teamId,
      title: "Owned",
      updatedAt: ago(4),
      workspaceId: owner.workspaceId,
    })
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-later",
      teamId: owner.teamId,
      title: "Later",
      updatedAt: ago(3),
      workspaceId: owner.workspaceId,
    })
    const page = await listPendingDecisions(db, owner.actor, {
      limit: 1,
      now: NOW,
    })
    const cursor = page.nextCursor ?? ""
    expect(cursor).not.toBe("")
    // The owner's own cursor pages on for the owner…
    expect(
      identity(
        await listPendingDecisions(db, owner.actor, {
          cursor,
          limit: 1,
          now: NOW,
        }),
      ),
    ).toEqual(["intake_clarification:q-later"])
    // …and reads empty for a member: the cursor is a position, not a key.
    expect(
      await listPendingDecisions(db, peer.actor, {
        cursor,
        limit: 1,
        now: NOW,
      }),
    ).toEqual({ items: [], nextCursor: null })
  })

  test("a malformed cursor is refused, never ignored", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (const cursor of [
      "x",
      "not-a-cursor",
      "1.agent_draft",
      "1.nope_kind.abc",
      "abc.agent_draft.id",
      "1.agent_draft.a.b",
      `1.agent_draft.${"x".repeat(65)}`,
      "-5.agent_draft.a",
      "1.agent_draft.a extra",
      // Past 2^53 the timestamp is no longer an exact integer position.
      "9007199254740993.agent_draft.a",
      "99999999999999999.agent_draft.a",
    ]) {
      await expect(
        listPendingDecisions(db, owner.actor, { cursor, now: NOW }),
      ).rejects.toThrow("errors.pendingDecision.cursorInvalid")
    }
  })

  test("every emitted cursor comes back accepted, exact on the extremes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // Epoch zero and the maximum representable instant: positions outside
    // any human date, with valid non-uuid ids (older data shapes).
    for (const [id, updatedAt] of [
      ["q-zero", new Date(0)],
      ["q-now", new Date(NOW.getTime())],
      ["q-max", new Date(8_640_000_000_000_000)],
    ] as const) {
      await seedClarification(db, {
        creator: owner.actor,
        id,
        teamId: owner.teamId,
        title: `Extremes ${id}`,
        updatedAt,
        workspaceId: owner.workspaceId,
      })
    }
    const first = await listPendingDecisions(db, owner.actor, {
      limit: 1,
      now: NOW,
    })
    expect(identity(first)).toEqual(["intake_clarification:q-zero"])
    expect(first.nextCursor).toBe("0.intake_clarification.q-zero")
    const second = await listPendingDecisions(db, owner.actor, {
      cursor: first.nextCursor ?? undefined,
      limit: 1,
      now: NOW,
    })
    expect(identity(second)).toEqual(["intake_clarification:q-now"])
    expect(second.nextCursor).toBe(
      `${NOW.getTime()}.intake_clarification.q-now`,
    )
    const third = await listPendingDecisions(db, owner.actor, {
      cursor: second.nextCursor ?? undefined,
      limit: 1,
      now: NOW,
    })
    expect(identity(third)).toEqual(["intake_clarification:q-max"])
    expect(third.nextCursor).toBeNull()
  })

  test("the limit clamps to the inbox list's bounds", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 5; index += 1) {
      await seedClarification(db, {
        creator: owner.actor,
        id: `q-${index}`,
        teamId: owner.teamId,
        title: `Q ${index}`,
        updatedAt: ago(6 - index),
        workspaceId: owner.workspaceId,
      })
    }
    for (const limit of [0, -3, 2.9]) {
      const page = await listPendingDecisions(db, owner.actor, {
        limit,
        now: NOW,
      })
      // At least one row, and a fractional limit floors down.
      expect(page.items.length).toBe(limit === 2.9 ? 2 : 1)
    }
    const huge = await listPendingDecisions(db, owner.actor, {
      limit: 10_000,
      now: NOW,
    })
    expect(huge.items).toHaveLength(5)
    expect(huge.nextCursor).toBeNull()
  })

  test("recommendations and links survive into the later pages", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Reported project",
      now: ago(3),
    })
    await seedWeeklyDraftAt(db, {
      createdAt: ago(1),
      health: "at_risk",
      owner,
      projectId: created.id,
    })
    await seedClarification(db, {
      creator: owner.actor,
      id: "q-first",
      teamId: owner.teamId,
      title: "First",
      updatedAt: ago(4),
      workspaceId: owner.workspaceId,
    })

    const first = await listPendingDecisions(db, owner.actor, {
      limit: 1,
      now: NOW,
    })
    expect(identity(first)).toEqual(["intake_clarification:q-first"])
    const second = await listPendingDecisions(db, owner.actor, {
      cursor: first.nextCursor ?? undefined,
      limit: 1,
      now: NOW,
    })
    expect(second.items).toHaveLength(1)
    expect(second.items[0]).toMatchObject({
      kind: "agent_draft",
      recommendation: "at_risk",
      targetTitle: "Reported project",
    })
  })
})
