import { eq, inArray } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import {
  notificationEvents,
  notificationPreferenceKey,
} from "@/lib/notification-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentRun,
  issueSubscription,
  notification,
  telegramConnection,
  telegramDelivery,
  user,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import { NotFoundError } from "@/server/errors"
import {
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { proposeDraft } from "./agent-draft"
import { startAgentRun } from "./agent-run"
import { completeCycle, createCycle, setIssueCycle } from "./cycle"
import { createInitiative, postInitiativeUpdate } from "./initiative"
import { createIntake, requestIntakeClarification } from "./intake"
import {
  addComment,
  assignIssue,
  createIssue,
  updateIssueDueDate,
  updateIssuePriority,
  updateIssueStatus,
} from "./issue"
import { unwatchIssue } from "./issue-subscription"
import { createLabel, setIssueLabels } from "./label"
import { removeMember } from "./membership"
import {
  countUnread,
  deleteNotifications,
  fanOutEvent,
  getNotification,
  listNotifications,
  markAllRead,
  markNotificationsRead,
  markNotificationsUnread,
  type NotificationCursor,
  notificationFanOut,
  notificationFanOutForEvent,
  notificationIdsMax,
  notificationsPerUserMax,
  telegramPendingCap,
} from "./notification"
import {
  getNotificationPreferences,
  setNotificationPreference,
  setTelegramNotificationPreference,
} from "./notification-preference"
import { emitOverdueUpdateReminders } from "./pending-decisions"
import { createProject, setIssueProject, updateProject } from "./project"
import { postProjectUpdate } from "./project-update"
import { addIssueRelation, removeIssueRelation } from "./relation"
import {
  confirmTelegramConnection,
  startTelegramConnection,
} from "./telegram-connection"
import { telegramDecisionSuspended } from "./telegram-delivery"
import type { AppDatabase } from "./types"
import { createWorkspaceWithOwner, requireActor } from "./workspace"

const now = new Date("2026-09-21T12:00:00Z")

/** The items of one inbox page (the tests below paginate explicitly). */
const inbox = async (...args: Parameters<typeof listNotifications>) =>
  (await listNotifications(...args)).items

async function seed(db: AppDatabase) {
  const owner = await seedOwner(db, { name: "Ana", now })
  const bruno = await seedMember(db, {
    name: "Bruno",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const carla = await seedMember(db, {
    name: "Carla",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  return { bruno, carla, owner }
}

async function rowsFor(db: AppDatabase, userId: string) {
  return db.query.notification.findMany({
    where: eq(notification.userId, userId),
  })
}

describe("notification fan-out", () => {
  test("a comment by A on B's issue notifies B, never A", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Bruno's issue",
    })

    await addComment(db, {
      actor: owner.actor,
      body: "Looks good",
      issueId: issue.id,
      now,
    })

    const forBruno = await inbox(db, bruno.actor)
    expect(forBruno).toHaveLength(1)
    expect(forBruno[0]).toMatchObject({
      actor: { id: owner.userId, name: "Ana" },
      event: { type: "issue.commented" },
      issue: { id: issue.id, key: issue.key, title: "Bruno's issue" },
      project: null,
      readAt: null,
    })
    expect(await inbox(db, owner.actor)).toEqual([])
    // Creating the issue notified nobody: the creator is the actor.
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)
  })

  test("recipients are the assignee, the creator and earlier commenters, deduplicated", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Shared issue",
    })
    // Bruno is creator, assignee and a commenter: one row per event for him.
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: bruno.userId,
      issueId: issue.id,
      now,
    })
    await addComment(db, {
      actor: bruno.actor,
      body: "on it",
      issueId: issue.id,
      now,
    })
    await addComment(db, {
      actor: carla.actor,
      body: "watching",
      issueId: issue.id,
      now,
    })

    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })

    const brunoRows = await rowsFor(db, bruno.userId)
    // assigned (by Ana), Carla's comment, status change: never twice per event.
    expect(brunoRows).toHaveLength(3)
    expect(new Set(brunoRows.map((row) => row.activityEventId)).size).toBe(3)
    // Carla commented, so she hears about the status change too.
    const carlaRows = await rowsFor(db, carla.userId)
    expect(carlaRows.map((row) => row.issueId)).toEqual([issue.id])
    // Ana acted every time: nothing for her.
    expect(await rowsFor(db, owner.userId)).toEqual([])
  })

  test("a member removed from the workspace receives nothing new", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Left behind",
    })
    await addComment(db, {
      actor: carla.actor,
      body: "first",
      issueId: issue.id,
      now,
    })
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)

    await removeMember(db, { actor: owner.actor, now, userId: bruno.userId })
    await addComment(db, {
      actor: carla.actor,
      body: "second",
      issueId: issue.id,
      now,
    })

    // Still the one row from before the removal; the creator link alone
    // does not make a non-member a recipient.
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)
  })

  test("nothing is written for an event that did not land", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Ghost",
    })

    const fanOut = notificationFanOutForEvent(db, {
      actor: owner.actor,
      eventId: "event-that-never-landed",
      now,
    })
    await runAtomic(db, [fanOut.insert, fanOut.prune])

    expect(await rowsFor(db, bruno.userId)).toEqual([])
    expect(issue.id).toBeTruthy()
  })

  test("concurrent events on one issue notify once per event", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Raced",
    })

    await Promise.all([
      updateIssueDueDate(db, {
        actor: owner.actor,
        dueDate: "2026-10-01",
        issueId: issue.id,
      }),
      updateIssueDueDate(db, {
        actor: owner.actor,
        dueDate: "2026-10-02",
        issueId: issue.id,
      }),
    ])

    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "issue.due_date_changed"),
    })
    const rows = await rowsFor(db, bruno.userId)
    expect(events).toHaveLength(2)
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map((row) => row.activityEventId))).toEqual(
      new Set(events.map((event) => event.id)),
    )
  })

  test("another workspace's activity never reaches this inbox", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const outsider = await seedOutsider(db, { now })
    const other = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: outsider.userId,
      workspaceName: "Other Co",
    })
    const otherActor = await requireActor(db, {
      userId: outsider.userId,
      workspaceId: other.workspaceId,
    })
    const foreign = await createIssue(db, {
      actor: otherActor,
      now,
      teamId: other.teamId,
      title: "Foreign",
    })
    await addComment(db, {
      actor: otherActor,
      body: "hi",
      issueId: foreign.id,
      now,
    })

    expect(await inbox(db, bruno.actor)).toEqual([])
    expect(await inbox(db, owner.actor)).toEqual([])
  })
})

describe("inbox commands", () => {
  async function seedInbox(db: AppDatabase) {
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Inbox issue",
    })
    for (const body of ["one", "two", "three"]) {
      await addComment(db, { actor: owner.actor, body, issueId: issue.id })
    }
    const rows = await inbox(db, bruno.actor)
    return { bruno, carla, ids: rows.map((row) => row.id), issue, owner }
  }

  test("lists newest first, filters unread and counts the badge", async () => {
    const db = createMemoryDb()
    const { bruno, ids } = await seedInbox(db)
    expect(ids).toHaveLength(3)
    expect(await countUnread(db, bruno.actor)).toBe(3)

    const first = ids[0] as string
    await markNotificationsRead(db, { actor: bruno.actor, ids: [first], now })

    expect(await countUnread(db, bruno.actor)).toBe(2)
    const unread = await inbox(db, bruno.actor, {
      unreadOnly: true,
    })
    expect(unread.map((row) => row.id)).toEqual(ids.slice(1))
    const all = await inbox(db, bruno.actor, { limit: 2 })
    expect(all.map((row) => row.id)).toEqual(ids.slice(0, 2))
    expect(all[0]?.readAt).toEqual(now)
  })

  test("a page that ends exactly at the last row has no next cursor", async () => {
    // Mutation captured: answering a cursor whenever the page is full sends
    // the caller to one more, empty page.
    const db = createMemoryDb()
    const { bruno, ids } = await seedInbox(db)
    const exact = await listNotifications(db, bruno.actor, { limit: 3 })
    expect(exact.items.map((row) => row.id)).toEqual(ids)
    expect(exact.nextCursor).toBeNull()

    const first = await listNotifications(db, bruno.actor, { limit: 2 })
    expect(first.items.map((row) => row.id)).toEqual(ids.slice(0, 2))
    expect(first.nextCursor).not.toBeNull()
    const rest = await listNotifications(db, bruno.actor, {
      before: first.nextCursor ?? undefined,
      limit: 1,
    })
    expect(rest.items.map((row) => row.id)).toEqual(ids.slice(2))
    expect(rest.nextCursor).toBeNull()
  })

  test("projects legacy notification payloads and preserves assignment meaning", async () => {
    // Mutation captured: returning a legacy notification string unchanged leaks private keys and breaks assignee-specific wording.
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Assignment payload",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: carla.userId,
      issueId: issue.id,
      now,
    })
    const eventId = generateId()
    const notificationId = generateId()
    await db.insert(activityEvent).values({
      actorCredentialId: null,
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: now,
      id: eventId,
      issueId: issue.id,
      payload: JSON.stringify({
        AssigneeUserId: "secret-case-variant",
        assigneeUserId: carla.userId,
        nested: { marker: "secret-nested" },
        url: "https://example.invalid/path?token=secret-query",
      }),
      targetId: issue.id,
      targetType: "issue",
      type: "issue.assigned",
      workspaceId: owner.workspaceId,
    })
    await db.insert(notification).values({
      activityEventId: eventId,
      createdAt: now,
      id: notificationId,
      issueId: issue.id,
      readAt: null,
      userId: bruno.userId,
      workspaceId: owner.workspaceId,
    })

    const rows = await inbox(db, bruno.actor)
    const row = rows.find((item) => item.id === notificationId)
    expect(JSON.stringify(row)).not.toMatch(
      /secret-case-variant|secret-nested|secret-query/,
    )
    expect(row?.event.type).toBe("issue.assigned")
    expect(JSON.parse(row?.event.payload ?? "{}")).toEqual({
      assigneeUserId: carla.userId,
    })
    expect(row?.issue?.key).toBe(issue.key)
  })

  test("marking read keeps the first readAt; unread clears it; all read empties the badge", async () => {
    const db = createMemoryDb()
    const { bruno, ids } = await seedInbox(db)
    const later = new Date(now.getTime() + 60_000)
    const target = ids[1] as string

    await markNotificationsRead(db, { actor: bruno.actor, ids: [target], now })
    await markNotificationsRead(db, {
      actor: bruno.actor,
      ids: [target],
      now: later,
    })
    let row = await db.query.notification.findFirst({
      where: eq(notification.id, target),
    })
    expect(row?.readAt).toEqual(now)

    await markNotificationsUnread(db, { actor: bruno.actor, ids: [target] })
    row = await db.query.notification.findFirst({
      where: eq(notification.id, target),
    })
    expect(row?.readAt).toBeNull()

    expect(await markAllRead(db, { actor: bruno.actor, now })).toEqual({
      count: 3,
    })
    expect(await countUnread(db, bruno.actor)).toBe(0)
    expect(await markAllRead(db, { actor: bruno.actor, now })).toEqual({
      count: 0,
    })
  })

  test("another user's notification is not found, and nothing else moves", async () => {
    const db = createMemoryDb()
    const { bruno, carla, ids, owner } = await seedInbox(db)
    const own = ids[0] as string
    const foreign = ids[1] as string

    await expect(
      markNotificationsRead(db, { actor: carla.actor, ids: [foreign], now }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      markNotificationsUnread(db, { actor: owner.actor, ids: [foreign] }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      deleteNotifications(db, { actor: carla.actor, ids: [foreign] }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // A mixed list fails as a whole: the own id stays unread.
    await expect(
      markNotificationsRead(db, {
        actor: bruno.actor,
        ids: [own, "missing"],
        now,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await countUnread(db, bruno.actor)).toBe(3)
  })

  test("getNotification resolves the owner's row by id and nothing else", async () => {
    const db = createMemoryDb()
    const { bruno, carla, ids, owner } = await seedInbox(db)
    const id = ids[0] as string
    const listed = (await inbox(db, bruno.actor))[0]

    // Same shape as the list row, including the read state after a mark.
    expect(await getNotification(db, bruno.actor, { id })).toEqual(listed)
    await markNotificationsRead(db, { actor: bruno.actor, ids: [id], now })
    expect((await getNotification(db, bruno.actor, { id })).readAt).toEqual(now)

    // Another user of the same workspace, another workspace, unknown id.
    await expect(
      getNotification(db, carla.actor, { id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      getNotification(db, owner.actor, { id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      getNotification(
        db,
        { ...bruno.actor, workspaceId: "another-workspace" },
        { id },
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      getNotification(db, bruno.actor, { id: "missing" }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("delete removes the row and the event stays as the audit record", async () => {
    const db = createMemoryDb()
    const { bruno, ids } = await seedInbox(db)
    const target = ids[2] as string
    const before = await db.query.notification.findFirst({
      where: eq(notification.id, target),
    })

    expect(
      await deleteNotifications(db, { actor: bruno.actor, ids: [target] }),
    ).toEqual({ ids: [target] })

    expect(await countUnread(db, bruno.actor)).toBe(2)
    expect(
      await db.query.notification.findFirst({
        where: eq(notification.id, target),
      }),
    ).toBeUndefined()
    expect(
      await db.query.activityEvent.findFirst({
        where: eq(activityEvent.id, before?.activityEventId ?? ""),
      }),
    ).toBeDefined()
    await expect(
      deleteNotifications(db, { actor: bruno.actor, ids: [target] }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("the inbox is per workspace: the same user sees only the active one", async () => {
    const db = createMemoryDb()
    const { bruno, ids, owner } = await seedInbox(db)
    const elsewhere: WorkspaceActor = {
      ...bruno.actor,
      workspaceId: "another-workspace",
    }
    expect(await inbox(db, elsewhere)).toEqual([])
    expect(await countUnread(db, elsewhere)).toBe(0)
    await expect(
      markNotificationsRead(db, { actor: elsewhere, ids: [ids[0] as string] }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await countUnread(db, { ...bruno.actor })).toBe(3)
    expect(owner.workspaceId).not.toBe("another-workspace")
  })

  test("refuses more than notificationIdsMax ids instead of trimming the batch", async () => {
    const db = createMemoryDb()
    const { bruno, ids } = await seedInbox(db)
    const tooMany = [
      ...ids,
      ...Array.from({ length: notificationIdsMax }, (_, i) => `extra-${i}`),
    ]
    for (const call of [
      () => markNotificationsRead(db, { actor: bruno.actor, ids: tooMany }),
      () => markNotificationsUnread(db, { actor: bruno.actor, ids: tooMany }),
      () => deleteNotifications(db, { actor: bruno.actor, ids: tooMany }),
    ]) {
      await expect(call()).rejects.toMatchObject({
        key: "errors.notification.tooManyIds",
      })
    }
    // Duplicates collapse before the count, so a repeated list still fits.
    const repeated = Array.from(
      { length: notificationIdsMax * 2 },
      (_, i) => ids[i % ids.length] as string,
    )
    await markNotificationsRead(db, { actor: bruno.actor, ids: repeated })
    expect(await countUnread(db, bruno.actor)).toBe(0)
    await expect(
      markNotificationsRead(db, { actor: bruno.actor, ids: [] }),
    ).resolves.toEqual({ ids: [] })
  })
})

describe("every issue event producer fans out", () => {
  async function seedIssue(db: AppDatabase) {
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Producer",
    })
    return { bruno, carla, issue, owner }
  }

  async function typesFor(db: AppDatabase, actor: WorkspaceActor) {
    return (await inbox(db, actor)).map((row) => row.event.type)
  }

  test("labels, relations and project link notify the creator", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seedIssue(db)
    const other = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Blocker",
    })
    const label = await createLabel(db, { actor: owner.actor, name: "bug" })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now,
    })

    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [label.id],
    })
    const relation = await addIssueRelation(db, {
      actor: owner.actor,
      issueId: issue.id,
      relatedIssueId: other.id,
      type: "blocks",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issue.id,
      projectId: project.id,
    })
    await removeIssueRelation(db, {
      actor: owner.actor,
      relationId: relation.id,
    })

    expect((await typesFor(db, bruno.actor)).sort()).toEqual([
      "issue.labels_changed",
      "issue.project_changed",
      "issue.relation_added",
      "issue.relation_removed",
    ])
    expect(await typesFor(db, owner.actor)).toEqual([])
  })

  test("a duplicate relation notifies the canceled issue's creator of both events", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seedIssue(db)
    const original = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Original",
    })

    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: issue.id,
      relatedIssueId: original.id,
      type: "duplicate",
    })

    expect((await typesFor(db, bruno.actor)).sort()).toEqual([
      "issue.relation_added",
      "issue.status_changed",
    ])
  })

  test("entering a cycle notifies the cycle change and the backlog promotion", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seedIssue(db)
    await updateIssueStatus(db, {
      actor: bruno.actor,
      issueId: issue.id,
      status: "backlog",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })

    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: issue.id,
    })

    expect((await typesFor(db, bruno.actor)).sort()).toEqual([
      "issue.cycle_changed",
      "issue.status_changed",
    ])
  })

  test("a rollover notifies each moved issue's people once, in the same batch", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const ids: string[] = []
    for (let index = 0; index < 6; index += 1) {
      const created = await createIssue(db, {
        actor: bruno.actor,
        now,
        teamId: owner.teamId,
        title: `Sprint ${index}`,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: created.id,
      })
      if (index % 2 === 0) {
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: carla.userId,
          issueId: created.id,
        })
      }
      ids.push(created.id)
    }
    const before = {
      bruno: await countUnread(db, bruno.actor),
      carla: await countUnread(db, carla.actor),
    }

    const result = await completeCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      now: new Date("2026-09-28T12:00:00Z"),
      rollover: "next",
    })

    expect(result.rolledOver).toBe(6)
    // The rollover rows: `issue.cycle_changed` leaving the completed cycle
    // (the entries into it notified Bruno earlier, one per `setIssueCycle`).
    const rolled = (row: { event: { payload: string; type: string } }) =>
      row.event.type === "issue.cycle_changed" &&
      JSON.parse(row.event.payload).from === active.id
    const brunoRows = (await inbox(db, bruno.actor)).filter(rolled)
    expect(brunoRows).toHaveLength(6)
    expect(new Set(brunoRows.map((row) => row.issue?.id))).toEqual(new Set(ids))
    const carlaRows = (await inbox(db, carla.actor)).filter(rolled)
    expect(carlaRows).toHaveLength(3)
    expect(await countUnread(db, bruno.actor)).toBe(before.bruno + 6)
    expect(await countUnread(db, carla.actor)).toBe(before.carla + 3)
    expect(await typesFor(db, owner.actor)).toEqual([])
  })

  test("removing a member notifies the creators of the issues handed back, never the leaver", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const ids: string[] = []
    for (let index = 0; index < 3; index += 1) {
      const created = await createIssue(db, {
        actor: bruno.actor,
        now,
        teamId: owner.teamId,
        title: `Held ${index}`,
      })
      await assignIssue(db, {
        actor: owner.actor,
        assigneeUserId: carla.userId,
        issueId: created.id,
      })
      ids.push(created.id)
    }
    const carlaBefore = await rowsFor(db, carla.userId)

    await removeMember(db, { actor: owner.actor, now, userId: carla.userId })

    const handedBack = (await inbox(db, bruno.actor)).filter(
      (row) =>
        row.event.type === "issue.assigned" &&
        JSON.parse(row.event.payload).assigneeUserId === "",
    )
    expect(handedBack).toHaveLength(3)
    expect(new Set(handedBack.map((row) => row.issue?.id))).toEqual(
      new Set(ids),
    )
    // The leaver's inbox did not grow (and is unreachable anyway).
    expect(await rowsFor(db, carla.userId)).toHaveLength(carlaBefore.length)
  })
})

describe("pagination", () => {
  test("pages by (createdAt, id) until every retained row is reached, stable across deletes", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Paged",
    })
    // 23 rows over 5 distinct stamps: several rows share a millisecond, so
    // the cursor's id tie-break is exercised on every page boundary.
    const total = 23
    for (let index = 0; index < total; index += 1) {
      await addComment(db, {
        actor: owner.actor,
        body: `c${index}`,
        issueId: issue.id,
        now: new Date(now.getTime() + Math.floor(index / 5) * 1000),
      })
    }
    expect(await countUnread(db, bruno.actor)).toBe(total)

    const seen: string[] = []
    let cursor: NotificationCursor | undefined
    let pages = 0
    do {
      const page = await listNotifications(db, bruno.actor, {
        before: cursor,
        limit: 5,
      })
      pages += 1
      for (const row of page.items) seen.push(row.id)
      // Deleting a row already paged (even the cursor row itself) does not
      // shift what comes next.
      if (pages === 2) {
        await deleteNotifications(db, {
          actor: bruno.actor,
          ids: [seen[seen.length - 1] as string, seen[0] as string],
        })
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(pages).toBe(5)
    expect(new Set(seen).size).toBe(total)
    const all = await db.query.notification.findMany({
      where: eq(notification.userId, bruno.userId),
    })
    expect(all).toHaveLength(total - 2)
    expect(all.every((row) => seen.includes(row.id))).toBe(true)

    // Unread-only pages paginate the same way and stop at the last row.
    await markNotificationsRead(db, {
      actor: bruno.actor,
      ids: seen.slice(2, 7),
    })
    const unread: string[] = []
    cursor = undefined
    do {
      const page = await listNotifications(db, bruno.actor, {
        before: cursor,
        limit: 4,
        unreadOnly: true,
      })
      unread.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(unread).toHaveLength(await countUnread(db, bruno.actor))
    expect(unread).toHaveLength(total - 2 - 5)
  })
})

describe("retention", () => {
  test("a mass event keeps at most notificationsPerUserMax rows per recipient", {
    timeout: 30_000,
  }, async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const active = await createCycle(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
    })
    const total = notificationsPerUserMax + 20
    for (let index = 0; index < total; index += 1) {
      const created = await createIssue(db, {
        actor: bruno.actor,
        now,
        teamId: owner.teamId,
        title: `Bulk ${index}`,
      })
      await setIssueCycle(db, {
        actor: owner.actor,
        cycleId: active.id,
        issueId: created.id,
        now,
      })
      await assignIssue(db, {
        actor: owner.actor,
        assigneeUserId: carla.userId,
        issueId: created.id,
        now,
      })
    }
    // Every assign already notified Bruno (creator) and Carla (assignee):
    // the per-event prune held both at the cap along the way.
    expect(await rowsFor(db, bruno.userId)).toHaveLength(
      notificationsPerUserMax,
    )
    expect(await rowsFor(db, carla.userId)).toHaveLength(
      notificationsPerUserMax,
    )
    const oldest = (await inbox(db, bruno.actor, { limit: 100 })).at(-1)

    const result = await completeCycle(db, {
      actor: owner.actor,
      cycleId: active.id,
      now: new Date("2026-09-28T12:00:00Z"),
      rollover: "next",
    })

    expect(result.rolledOver).toBe(total)
    for (const person of [bruno, carla]) {
      const rows = await rowsFor(db, person.userId)
      expect(rows).toHaveLength(notificationsPerUserMax)
      // Every retained row is reachable through the pages, and the badge
      // agrees with what they add up to.
      const paged: string[] = []
      let cursor: NotificationCursor | undefined
      do {
        const page = await listNotifications(db, person.actor, {
          before: cursor,
        })
        paged.push(...page.items.map((row) => row.id))
        cursor = page.nextCursor ?? undefined
      } while (cursor)
      expect(paged.sort()).toEqual(rows.map((row) => row.id).sort())
      expect(await countUnread(db, person.actor)).toBe(paged.length)
      // Only the newest survive: the rollover rows replaced the older assigns.
      const events = await db.query.activityEvent.findMany({
        columns: { id: true, type: true },
        where: eq(activityEvent.type, "issue.cycle_changed"),
      })
      const rolled = new Set(events.map((event) => event.id))
      expect(
        rows.filter((row) => rolled.has(row.activityEventId)),
      ).toHaveLength(notificationsPerUserMax)
    }
    expect(oldest).toBeDefined()
    expect(await countUnread(db, owner.actor)).toBe(0)
  })
})

describe("notification preferences gate the fan-out", () => {
  test("a missing preference stays on, and only an explicit off is skipped", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Preferences",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: carla.userId,
      issueId: issue.id,
      now,
    })
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })

    queries.length = 0
    await addComment(db, {
      actor: owner.actor,
      body: "quiet for Bruno",
      issueId: issue.id,
      now,
    })

    const preferenceStatements = queries.filter((query) =>
      query.toLowerCase().includes("user_preference"),
    )
    // Two statements read preferences, one per channel (CIN-76): the inbox
    // insert and the Telegram queue insert. Still one per fan-out side.
    expect(preferenceStatements).toHaveLength(2)
    const lower = preferenceStatements.map((query) => query.toLowerCase())
    expect(lower.every((query) => query.includes("insert"))).toBe(true)
    expect(
      lower.some((query) => query.includes('insert into "notification"')),
    ).toBe(true)
    expect(
      lower.some((query) => query.includes('insert into "telegram_delivery"')),
    ).toBe(true)
    expect(
      (await inbox(db, bruno.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toEqual([])
    expect(
      (await inbox(db, carla.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toHaveLength(1)

    await db.insert(userPreference).values({
      key: notificationPreferenceKey("status_changed"),
      updatedAt: now,
      userId: carla.userId,
      value: "maybe",
      workspaceId: owner.workspaceId,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })
    expect(
      (await inbox(db, carla.actor)).filter(
        (row) => row.event.type === "issue.status_changed",
      ),
    ).toHaveLength(1)
  })

  test("the preference checks stay inside the fan-out statements", () => {
    const db = createMemoryDb()
    const fanOut = notificationFanOutForEvent(db, {
      actor: { userId: "user", workspaceId: "workspace" },
      eventId: "event",
      now,
    })
    // The inbox pair plus the webhook outbox (DJA-383) and the Telegram
    // queue (CIN-76), spread in that order.
    expect(Object.keys(fanOut)).toEqual([
      "insert",
      "prune",
      "statements",
      "telegram",
      "webhooks",
    ])
    expect(fanOut.statements).toEqual([
      fanOut.insert,
      fanOut.prune,
      fanOut.webhooks,
      fanOut.telegram,
    ])
    expect(fanOut.webhooks.toSQL().sql.toLowerCase()).not.toContain(
      "user_preference",
    )
    const telegramSql = fanOut.telegram.toSQL()
    expect(telegramSql.sql.toLowerCase()).toContain("user_preference")
    expect(telegramSql.sql.toLowerCase()).toContain(
      'insert into "telegram_delivery"',
    )
    expect(telegramSql.params).toEqual(
      expect.arrayContaining(["telegram.commented", "on"]),
    )
    const compiled = fanOut.insert.toSQL()
    const sqlText = compiled.sql.toLowerCase()
    expect(sqlText).toContain("not exists")
    expect(sqlText).toContain("user_preference")
    expect(compiled.params).toEqual(
      expect.arrayContaining([
        "issue.assigned",
        "notification.assigned",
        "issue.commented",
        "notification.commented",
        "issue.status_changed",
        "notification.status_changed",
        "project.update_posted",
        "notification.project_update",
        "initiative.update_posted",
        "notification.initiative_update",
        "off",
      ]),
    )
    expect(fanOut.prune.toSQL().sql.toLowerCase()).not.toContain(
      "user_preference",
    )
  })

  test("assigned off skips that recipient and leaves the new assignee on", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Hand off",
    })
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "assigned",
      now,
    })

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: carla.userId,
      issueId: issue.id,
      now,
    })

    expect(await rowsFor(db, bruno.userId)).toEqual([])
    expect(await rowsFor(db, carla.userId)).toHaveLength(1)
    expect((await inbox(db, carla.actor))[0]?.event.type).toBe("issue.assigned")
  })

  test("status off does not silence comments, and turning it back on resumes them", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Status",
    })
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "status_changed",
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: "still on",
      issueId: issue.id,
      now,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })
    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["issue.commented"],
    )

    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: "muted",
      issueId: issue.id,
      now,
    })
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)

    await setNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: "back",
      issueId: issue.id,
      now,
    })
    expect(
      (await inbox(db, bruno.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toHaveLength(2)
  })

  test("events outside the catalog still notify when every preference is off", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    for (const event of notificationEvents) {
      await setNotificationPreference(db, bruno.actor, {
        enabled: false,
        event,
        now,
      })
    }

    // A project change reaches its lead and has no switch of its own.
    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: bruno.userId,
      name: "Led",
      now,
    })
    await updateProject(db, {
      actor: owner.actor,
      now,
      priority: "high",
      projectId: project.id,
    })

    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["project.priority_changed"],
    )
    expect(await getNotificationPreferences(db, bruno.actor)).toEqual({
      agent_draft_review: false,
      assigned: false,
      commented: false,
      initiative_update: false,
      intake_clarification: false,
      issue_updates: false,
      mentioned: false,
      project_update: false,
      project_update_overdue: false,
      status_changed: false,
    })
  })

  test("issue_updates off cuts the smaller changes and nothing else", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Due",
    })
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "issue_updates",
      now,
    })

    await updateIssueDueDate(db, {
      actor: owner.actor,
      dueDate: "2026-10-01",
      issueId: issue.id,
      now,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })

    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["issue.status_changed"],
    )
  })

  test("a project update skips a lead who turned project updates off", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: bruno.userId,
      name: "Notify",
      now,
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "First",
      health: "on_track",
      now,
      projectId: project.id,
    })
    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["project.update_posted"],
    )

    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "project_update",
      now,
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Second",
      health: "at_risk",
      now: new Date(now.getTime() + 60_000),
      projectId: project.id,
    })
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)
    expect(await rowsFor(db, owner.userId)).toEqual([])
  })

  test("an initiative update skips an owner who turned initiative updates off", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "North star",
      now,
      ownerUserId: bruno.userId,
    })
    await postInitiativeUpdate(db, {
      actor: bruno.actor,
      body: "First",
      health: "on_track",
      initiativeId: initiative.id,
      now,
    })
    expect(await rowsFor(db, bruno.userId)).toEqual([])

    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Second",
      health: "at_risk",
      initiativeId: initiative.id,
      now: new Date(now.getTime() + 60_000),
    })
    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["initiative.update_posted"],
    )

    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "initiative_update",
      now,
    })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Third",
      health: "off_track",
      initiativeId: initiative.id,
      now: new Date(now.getTime() + 120_000),
    })
    expect(await rowsFor(db, bruno.userId)).toHaveLength(1)
  })

  test("an off preference in one workspace still notifies in another", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    const here = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Here",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "muted here",
      issueId: here.id,
      now,
    })
    expect(await rowsFor(db, bruno.userId)).toEqual([])

    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: bruno.userId,
      workspaceName: "Bruno Co",
    })
    const brunoThere: WorkspaceActor = {
      ...bruno.actor,
      role: "owner",
      workspaceId: second.workspaceId,
    }
    const guest = await seedMember(db, {
      name: "Guest",
      now,
      role: "member",
      workspaceId: second.workspaceId,
    })
    const there = await createIssue(db, {
      actor: brunoThere,
      now,
      teamId: second.teamId,
      title: "There",
    })
    await addComment(db, {
      actor: guest.actor,
      body: "heard there",
      issueId: there.id,
      now,
    })

    const rows = await rowsFor(db, bruno.userId)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.workspaceId).toBe(second.workspaceId)
    expect(await getNotificationPreferences(db, bruno.actor)).toMatchObject({
      commented: false,
    })
    expect(await getNotificationPreferences(db, brunoThere)).toMatchObject({
      commented: true,
    })
  })
})

describe("fan-out cost", () => {
  // DJA-442: the silenced set used to be a `not in` correlated with every
  // audience row, so the work grew with watchers² (1024 watchers took ~1 s,
  // 4096 ~9 s). The set difference now runs once per event; the ceiling
  // below is ~50× what that takes and well under the quadratic cost.
  test("an update to an issue with 5000 watchers fans out in linear time", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      assigneeUserId: bruno.userId,
      now,
      teamId: owner.teamId,
      title: "Crowded",
    })
    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })
    const watchers = Array.from({ length: 5000 }, (_, index) => ({
      email: `watcher-${index}@cinzel.local`,
      id: generateId(),
    }))
    for (let start = 0; start < watchers.length; start += 200) {
      const chunk = watchers.slice(start, start + 200)
      await db.insert(user).values(
        chunk.map((watcher) => ({
          createdAt: now,
          email: watcher.email,
          emailVerified: true,
          id: watcher.id,
          name: watcher.email,
          role: "user",
          updatedAt: now,
        })),
      )
      await db.insert(workspaceMembership).values(
        chunk.map((watcher) => ({
          createdAt: now,
          email: watcher.email,
          id: generateId(),
          role: "member" as const,
          updatedAt: now,
          userId: watcher.id,
          workspaceId: owner.workspaceId,
        })),
      )
      await db.insert(issueSubscription).values(
        chunk.map((watcher) => ({
          createdAt: now,
          issueId: issue.id,
          state: "watching" as const,
          updatedAt: now,
          userId: watcher.id,
          workspaceId: owner.workspaceId,
        })),
      )
    }

    // Only the rows of the update below are counted.
    await db.delete(notification)
    const started = performance.now()
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })
    const elapsed = performance.now() - started

    const rows = await db.query.notification.findMany({
      columns: { userId: true },
    })
    const recipients = new Set(rows.map((row) => row.userId))
    expect(rows).toHaveLength(watchers.length)
    expect(recipients.size).toBe(watchers.length)
    // The silenced assignee and the author stay out at this size too.
    expect(recipients.has(bruno.userId)).toBe(false)
    expect(recipients.has(owner.userId)).toBe(false)
    expect(elapsed).toBeLessThan(1000)
  }, 30_000)
})

describe("decision link targets (CIN-133)", () => {
  /** Propose a draft through the real path; returns the run it was audited to. */
  async function seedDraftNotice(
    db: AppDatabase,
    actor: WorkspaceActor,
    teamId: string,
    title: string,
  ) {
    const run = await startAgentRun(db, actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft a triage intake",
      provider: "fake",
    })
    await proposeDraft(db, {
      kind: "intake.create",
      payload: { teamId, title },
      run,
    })
    return run
  }

  /** A hand-written inbox row for `userId` on an existing event. */
  async function crossNotice(
    db: AppDatabase,
    eventId: string,
    userId: string,
    workspaceId: string,
  ) {
    await db.insert(notification).values({
      activityEventId: eventId,
      createdAt: now,
      id: generateId(),
      issueId: null,
      readAt: null,
      userId,
      workspaceId,
    })
  }

  test("a draft-review notice links to the run audited to its recipient", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { name: "Ana", now })
    const run = await seedDraftNotice(
      db,
      owner.actor,
      owner.teamId,
      "Triage draft",
    )

    const [row] = await inbox(db, owner.actor)
    // The run page is the decision surface; the target names it, server-
    // confirmed (workspace + run audited to this recipient), nothing else.
    expect(row?.decisionTarget).toEqual({ id: run.id, kind: "run" })
  })

  test("a clarification notice links to the creator's intake", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const intake = await createIntake(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Weekly export",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: intake.id,
      now,
      question: "Which metrics?",
    })

    const [row] = await inbox(db, bruno.actor)
    expect(row?.event.type).toBe("intake.clarification_requested")
    expect(row?.decisionTarget).toEqual({ id: intake.id, kind: "intake" })
    // The asker's own row (a human actor is excluded) is not here at all.
    expect(await inbox(db, owner.actor)).toEqual([])
  })

  test("a foreign inbox row on a draft event gets no run target", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await seedDraftNotice(db, owner.actor, owner.teamId, "Ana's draft")
    const [event] = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "agent_draft.proposed"),
    })
    if (!event) throw new Error("the draft proposal event is missing")
    // The hostile row: a notification pointing at someone else's run event.
    // Reading the inbox must not hand Ana's run to Bruno.
    await crossNotice(db, event.id, bruno.userId, owner.workspaceId)

    const [row] = await inbox(db, bruno.actor)
    expect(row?.event.type).toBe("agent_draft.proposed")
    expect(row?.decisionTarget).toBeNull()
  })

  test("a removed run leaves the draft notice without a target", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { name: "Ana", now })
    const run = await seedDraftNotice(
      db,
      owner.actor,
      owner.teamId,
      "Gone draft",
    )
    await db.delete(agentRun).where(eq(agentRun.id, run.id))

    const [row] = await inbox(db, owner.actor)
    // The notice and its wording stay; the target only exists with the run.
    expect(row?.event.type).toBe("agent_draft.proposed")
    expect(row?.decisionTarget).toBeNull()
  })

  test("a foreign inbox row on a clarification event gets no intake target", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const intake = await createIntake(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Bruno's intake",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: intake.id,
      now,
      question: "What scope?",
    })
    const [event] = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "intake.clarification_requested"),
    })
    if (!event) throw new Error("the clarification event is missing")
    await crossNotice(db, event.id, carla.userId, owner.workspaceId)

    const [row] = await inbox(db, carla.actor)
    expect(row?.event.type).toBe("intake.clarification_requested")
    // The intake lives in this workspace, but it is not Carla's: no target.
    expect(row?.decisionTarget).toBeNull()
  })
})

describe("Telegram fan-out (CIN-76)", () => {
  const authSecret = "test-server-secret-0123456789abcdef-32"

  /** Confirms the actor's link once, the human path; returns the link id. */
  async function link(db: AppDatabase, actor: WorkspaceActor, chatId: string) {
    const { code } = await startTelegramConnection(db, actor, { now })
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId,
      code,
      now,
    })
    return confirmed.connectionId
  }

  /** The recipient's queued deliveries with their event type. */
  async function queued(
    db: AppDatabase,
    userId: string,
  ): Promise<{ connectionId: string; eventId: string; type: string }[]> {
    return db
      .select({
        connectionId: telegramDelivery.connectionId,
        eventId: telegramDelivery.eventId,
        type: activityEvent.type,
      })
      .from(telegramDelivery)
      .innerJoin(activityEvent, eq(activityEvent.id, telegramDelivery.eventId))
      .where(eq(telegramDelivery.userId, userId))
      .orderBy(activityEvent.id)
  }

  test("a comment queues Telegram for a linked member who opted into that event", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const connectionId = await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    await link(db, carla.actor, "6123456790")
    await setTelegramNotificationPreference(db, carla.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Queued",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "you chose this channel",
      issueId: issue.id,
      now,
    })

    expect(await queued(db, bruno.userId)).toEqual([
      { connectionId, eventId: expect.any(String), type: "issue.commented" },
    ])
    // Carla opted in and is linked, but has no tie to the issue: the
    // audience is the inbox's rule and the channel keeps it.
    expect(await queued(db, carla.userId)).toEqual([])
    // The actor's own write never queues their own notice.
    expect(await queued(db, owner.userId)).toEqual([])
  })

  test("in the audience, one member can be inbox-only and another Telegram-only", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "One channel each",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: carla.userId,
      issueId: issue.id,
      now,
    })
    // Bruno: inbox off, Telegram on, linked.
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    // Carla: inbox on, Telegram on, but never linked.
    await setTelegramNotificationPreference(db, carla.actor, {
      enabled: true,
      event: "commented",
      now,
    })

    await addComment(db, {
      actor: owner.actor,
      body: "two recipients, two channels",
      issueId: issue.id,
      now,
    })

    expect(
      (await inbox(db, bruno.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toEqual([])
    expect((await queued(db, bruno.userId)).map((row) => row.type)).toEqual([
      "issue.commented",
    ])
    expect(
      (await inbox(db, carla.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toHaveLength(1)
    expect(await queued(db, carla.userId)).toEqual([])
  })

  test("a linked member without the event opt-in, and an explicit off, queue nothing", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Opted out",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "off means off",
      issueId: issue.id,
      now,
    })
    expect(await queued(db, bruno.userId)).toEqual([])
    // The inbox, independent of the channel choice, still notifies.
    expect(
      (await inbox(db, bruno.actor)).filter(
        (row) => row.event.type === "issue.commented",
      ),
    ).toHaveLength(1)
  })

  test("a mention queued on Telegram replaces the plain event on that channel", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    for (const event of ["commented", "mentioned"] as const) {
      await setTelegramNotificationPreference(db, bruno.actor, {
        enabled: true,
        event,
        now,
      })
    }
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Mentioned",
    })
    await addComment(db, {
      actor: owner.actor,
      body: `ping ${formatMention({ name: "Bruno", userId: bruno.userId })}`,
      issueId: issue.id,
      now,
    })

    // One notice per person and per action, on this channel: the mention.
    expect((await queued(db, bruno.userId)).map((row) => row.type)).toEqual([
      "issue.mentioned",
    ])
  })

  test("a mention kept off Telegram leaves the plain comment queued", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "mentioned",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "No mention channel",
    })
    await addComment(db, {
      actor: owner.actor,
      body: `ping ${formatMention({ name: "Bruno", userId: bruno.userId })}`,
      issueId: issue.id,
      now,
    })

    // The mention lands no queue row (opt-in off), so the comment's own
    // notice proceeds: the same per-action dedup as the inbox.
    expect((await queued(db, bruno.userId)).map((row) => row.type)).toEqual([
      "issue.commented",
    ])
  })

  test("an event with no channel category is never queued", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    for (const event of notificationEvents) {
      await setTelegramNotificationPreference(db, bruno.actor, {
        enabled: true,
        event,
        now,
      })
    }
    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: bruno.userId,
      name: "Led",
      now,
    })
    await updateProject(db, {
      actor: owner.actor,
      now,
      priority: "high",
      projectId: project.id,
    })

    // The inbox keeps the category-less event; the channel has no switch to
    // have opted into, so the queue stays empty.
    expect((await inbox(db, bruno.actor)).map((row) => row.event.type)).toEqual(
      ["project.priority_changed"],
    )
    expect(await queued(db, bruno.userId)).toEqual([])
  })

  test("a directed notice is queued on its own switch, and the human actor is not", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "intake_clarification",
      now,
    })
    const intake = await createIntake(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Weekly export",
    })
    await requestIntakeClarification(db, {
      actor: owner.actor,
      intakeId: intake.id,
      now,
      question: "Which metrics?",
    })

    expect((await queued(db, bruno.userId)).map((row) => row.type)).toEqual([
      "intake.clarification_requested",
    ])
    expect(await queued(db, owner.userId)).toEqual([])
  })

  test("the row pins the link and the current authorization version, and holds no personal data", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const connectionId = await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Pinned",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "pin the authorization",
      issueId: issue.id,
      now,
    })

    const [row] = await db
      .select()
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, bruno.userId))
    expect(row).toBeDefined()
    const [linkRow] = await db
      .select()
      .from(telegramConnection)
      .where(eq(telegramConnection.id, connectionId))
    expect(row?.authVersion).toBe(linkRow?.authVersion)
    expect(row?.authVersion).toMatch(/^[0-9a-f]{32}$/)
    expect(row?.connectionId).toBe(connectionId)
    expect(row?.status).toBe("pending")
    expect(row?.attempts).toBe(0)
    expect(row?.nextAttemptAt).toEqual(now)
    // The queue holds claim/retry bookkeeping and ids, nothing else: no
    // chat id, no ciphertext, no payload, no message text.
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "attempts",
      "authVersion",
      "connectionId",
      "createdAt",
      "deliveredAt",
      "eventId",
      "id",
      "lastAttemptAt",
      "lastError",
      "leaseUntil",
      "nextAttemptAt",
      "status",
      "userId",
      "workspaceId",
    ])
    const serialized = JSON.stringify(row)
    expect(serialized).not.toContain("6123456789")
    expect(serialized).not.toContain(linkRow?.chatIdCipher ?? "__never__")
  })

  test("each workspace queues only its own events through its own link", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const hereLink = await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: bruno.userId,
      workspaceName: "Bruno Co",
    })
    const brunoThere: WorkspaceActor = {
      ...bruno.actor,
      role: "owner",
      workspaceId: second.workspaceId,
    }
    await link(db, brunoThere, "6123456790")
    await setTelegramNotificationPreference(db, brunoThere, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Here",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "only here",
      issueId: issue.id,
      now,
    })

    const rows = await db
      .select()
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, bruno.userId))
    expect(rows).toHaveLength(1)
    expect(rows[0]?.workspaceId).toBe(owner.workspaceId)
    expect(rows[0]?.connectionId).toBe(hereLink)
  })

  test("the backlog cap fits only what remains, in batch, and a replay takes no room", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const connectionId = await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Deep backlog",
    })
    const [linkRow] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, connectionId))
    const backfill = Array.from(
      { length: telegramPendingCap - 1 },
      (_, index) => `cap-${index}`,
    )
    await db.insert(activityEvent).values(
      backfill.map((id) => ({
        createdAt: now,
        id,
        issueId: issue.id,
        payload: "{}",
        targetId: issue.id,
        targetType: "issue",
        type: "issue.commented",
        workspaceId: owner.workspaceId,
      })),
    )
    await db.insert(telegramDelivery).values(
      backfill.map((eventId) => ({
        authVersion: linkRow?.authVersion ?? "",
        connectionId,
        createdAt: now,
        eventId,
        id: generateId(),
        nextAttemptAt: now,
        userId: bruno.userId,
        workspaceId: owner.workspaceId,
      })),
    )

    // Two fresh events in one batch: only the 1000th row fits.
    await db.insert(activityEvent).values(
      ["cap-a", "cap-b"].map((id) => ({
        createdAt: now,
        id,
        issueId: issue.id,
        payload: "{}",
        targetId: issue.id,
        targetType: "issue",
        type: "issue.commented",
        workspaceId: owner.workspaceId,
      })),
    )
    const fanOut = notificationFanOut(db, {
      actor: { userId: owner.userId, workspaceId: owner.workspaceId },
      events: inArray(fanOutEvent.id, ["cap-a", "cap-b"]),
      now,
    })
    await runAtomic(db, [fanOut.telegram])

    const rows = await queued(db, bruno.userId)
    expect(rows).toHaveLength(telegramPendingCap)
    expect(rows.some((row) => row.eventId === "cap-a")).toBe(true)
    expect(rows.some((row) => row.eventId === "cap-b")).toBe(false)

    // Replaying the batch adds no row and takes no room under the cap.
    await runAtomic(db, [fanOut.telegram])
    expect(await queued(db, bruno.userId)).toHaveLength(telegramPendingCap)
  })

  test("parks count toward the total ceiling only: the old cap admits, the real cap defers, a freed slot re-admits", async () => {
    // F1 across categories: rows parked under `decision_suspended` wait
    // for the sweep, not the consumer, so they never hold the actionable
    // quota — a wall of parks exactly at the per-kind cap still admits a
    // fresh alert of any category. What refuses is the total ceiling
    // (twice the cap, parks included), and one closed park frees one slot
    // the owed event takes through the same fan-out, never a duplicate.
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const connectionId = await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Parked wall",
    })
    const [linkRow] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, connectionId))
    const parkedRow = (eventId: string) => ({
      authVersion: linkRow?.authVersion ?? "",
      connectionId,
      createdAt: now,
      eventId,
      id: generateId(),
      lastError: telegramDecisionSuspended,
      nextAttemptAt: now,
      userId: bruno.userId,
      workspaceId: owner.workspaceId,
    })
    const parkedEvent = (id: string) => ({
      createdAt: now,
      id,
      issueId: issue.id,
      payload: "{}",
      targetId: issue.id,
      targetType: "issue",
      type: "issue.commented",
      workspaceId: owner.workspaceId,
    })
    // The original wall: parks exactly at the per-kind cap, nothing
    // actionable — under the old rule this starved every later alert.
    const wall = Array.from(
      { length: telegramPendingCap },
      (_, index) => `parked-${index}`,
    )
    await db.insert(activityEvent).values(wall.map(parkedEvent))
    await db.insert(telegramDelivery).values(wall.map(parkedRow))

    // Past the park wall there is room up to the total: both fresh events
    // are admitted through the fan-out (cross-category: the wall is parks,
    // the alerts are comments).
    await db
      .insert(activityEvent)
      .values(["owed-a", "owed-b", "owed-c"].map((id) => parkedEvent(id)))
    const abFanOut = notificationFanOut(db, {
      actor: { userId: owner.userId, workspaceId: owner.workspaceId },
      events: inArray(fanOutEvent.id, ["owed-a", "owed-b"]),
      now,
    })
    await runAtomic(db, [abFanOut.telegram])
    let rows = await queued(db, bruno.userId)
    expect(rows.filter((row) => row.eventId === "owed-a")).toHaveLength(1)
    expect(rows.filter((row) => row.eventId === "owed-b")).toHaveLength(1)

    // Two admitted rows took two total slots: bring the total exactly to
    // the ceiling with fresh parks, then ask for the third event.
    const wall2 = Array.from(
      { length: telegramPendingCap - 2 },
      (_, index) => `parked2-${index}`,
    )
    await db.insert(activityEvent).values(wall2.map(parkedEvent))
    await db.insert(telegramDelivery).values(wall2.map(parkedRow))
    const fanOut = notificationFanOut(db, {
      actor: { userId: owner.userId, workspaceId: owner.workspaceId },
      events: eq(fanOutEvent.id, "owed-c"),
      now,
    })
    await runAtomic(db, [fanOut.telegram])
    rows = await queued(db, bruno.userId)
    expect(rows.filter((row) => row.eventId === "owed-c")).toHaveLength(0)

    // The sweep closes one parked row (the sealed-cycle verdict): the
    // space it frees is a total slot, and the owed event comes in through
    // the same fan-out without duplicating anything.
    await db
      .update(telegramDelivery)
      .set({ lastError: "link_ineligible", status: "failed" })
      .where(eq(telegramDelivery.eventId, "parked-0"))
    await runAtomic(db, [fanOut.telegram])
    rows = await queued(db, bruno.userId)
    expect(rows.filter((row) => row.eventId === "owed-c")).toHaveLength(1)
    // Replay no-ops: one row per event, and no admission beyond the total.
    await runAtomic(db, [fanOut.telegram])
    rows = await queued(db, bruno.userId)
    expect(rows.filter((row) => row.eventId === "owed-c")).toHaveLength(1)
    const stillParked = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.lastError, telegramDecisionSuspended))
    expect(stillParked).toHaveLength(telegramPendingCap * 2 - 3)
  })

  test("a lost claim queues nothing", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor, "6123456789")
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const fanOut = notificationFanOutForEvent(db, {
      actor: { userId: owner.userId, workspaceId: owner.workspaceId },
      eventId: "never-written",
      now,
    })
    await runAtomic(db, [fanOut.telegram])
    expect(await queued(db, bruno.userId)).toEqual([])
  })
})

const DAY_MS = 86_400_000

/**
 * CIN-140, AC1: the three decision switches queue through the same normal
 * fan-out as everything else. The tests here prove the queue-side promises
 * the consumer cannot show on its own — the channel opt-ins are
 * independent of the Inbox, one event lands at most one row per link, and
 * the reminder re-run dedups per occurrence. Delivery itself is proven
 * against the real worker in `telegram/deliver.test.ts`.
 */
describe("decision notices queue through the normal fan-out (CIN-140)", () => {
  async function link(db: AppDatabase, actor: WorkspaceActor) {
    const { code } = await startTelegramConnection(db, actor, { now })
    const { connectionId } = await confirmTelegramConnection(db, {
      authSecret: "test-server-secret-0123456789abcdef-32",
      chatId: "6123456789",
      code,
      now,
    })
    return connectionId
  }

  async function queued(
    db: AppDatabase,
    userId: string,
  ): Promise<{ eventId: string }[]> {
    return db
      .select({ eventId: telegramDelivery.eventId })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, userId))
  }

  test("a Telegram-only member queues the draft review with no Inbox item", async () => {
    const db = createMemoryDb()
    const { bruno } = await seed(db)
    await link(db, bruno.actor)
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "agent_draft_review",
      now,
    })
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "agent_draft_review",
      now,
    })
    const run = await startAgentRun(db, bruno.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft a spec",
      provider: "fake",
    })
    await proposeDraft(db, {
      kind: "artifact.create",
      payload: { bodyMarkdown: "# x", kind: "spec", title: "x" },
      run,
    })

    expect(await queued(db, bruno.userId)).toHaveLength(1)
    expect(await rowsFor(db, bruno.userId)).toEqual([])
    // The reverse preference set proves the other direction: Inbox on,
    // Telegram off queues nothing.
    const db2 = createMemoryDb()
    const base2 = await seed(db2)
    await link(db2, base2.bruno.actor)
    await setTelegramNotificationPreference(db2, base2.bruno.actor, {
      enabled: false,
      event: "intake_clarification",
      now,
    })
    const created = await createIntake(db2, {
      actor: base2.bruno.actor,
      teamId: base2.owner.teamId,
      title: "Inbox only",
    })
    await requestIntakeClarification(db2, {
      actor: base2.owner.actor,
      intakeId: created.id,
      question: "Qual prazo?",
    })
    expect(await rowsFor(db2, base2.bruno.userId)).toHaveLength(1)
    expect(await queued(db2, base2.bruno.userId)).toEqual([])
  })

  test("re-running the reminder sweep does not duplicate the row of an open cycle", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor)
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "project_update_overdue",
      now,
    })
    const created = await createProject(db, {
      actor: owner.actor,
      leadUserId: bruno.userId,
      name: "Rota semanal",
      now: new Date(now.getTime() - 8 * DAY_MS),
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Ciclo aberto.",
      health: "on_track",
      now: new Date(now.getTime() - 8 * DAY_MS),
      projectId: created.id,
    })

    const first = await emitOverdueUpdateReminders(db, { now })
    expect(first.emitted).toBe(1)
    expect(await queued(db, bruno.userId)).toHaveLength(1)
    // The sweep runs again (cron re-entry): the event and the row dedup —
    // the same occurrence never queues twice on the same link.
    const second = await emitOverdueUpdateReminders(db, { now })
    expect(second.emitted).toBe(0)
    expect(await queued(db, bruno.userId)).toHaveLength(1)
  })

  test("two eligible projects get one row each, never one shared row", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    await link(db, bruno.actor)
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "project_update_overdue",
      now,
    })
    for (const name of ["Rota A", "Rota B"]) {
      const created = await createProject(db, {
        actor: owner.actor,
        leadUserId: bruno.userId,
        name,
        now: new Date(now.getTime() - 8 * DAY_MS),
      })
      await postProjectUpdate(db, {
        actor: owner.actor,
        body: "Ciclo aberto.",
        health: "on_track",
        now: new Date(now.getTime() - 8 * DAY_MS),
        projectId: created.id,
      })
    }
    const emitted = await emitOverdueUpdateReminders(db, { now })
    expect(emitted.emitted).toBe(2)
    const rows = await queued(db, bruno.userId)
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map((row) => row.eventId)).size).toBe(2)
  })
})
