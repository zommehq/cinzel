import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import { activityEvent } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { createCycle, setIssueCycle } from "./cycle"
import {
  addComment,
  assignIssue,
  createIssue,
  deleteComment,
  editComment,
  listIssues,
  updateIssueDueDate,
  updateIssueStatus,
} from "./issue"
import { unwatchIssue, watchIssue } from "./issue-subscription"
import { removeMember } from "./membership"
import { listMyActivity } from "./my-issues"
import { createProject, setIssueProject } from "./project"
import { addIssueRelation } from "./relation"
import type { AppDatabase } from "./types"

const today = "2026-09-21"

async function workspace(db: AppDatabase) {
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    name: "Member",
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const lead = await seedMember(db, {
    name: "Lead",
    role: "member",
    workspaceId: owner.workspaceId,
  })
  return { lead, member, owner }
}

describe("my issues", () => {
  test("createdBy is the creator column and stays inside the workspace", async () => {
    const db = createMemoryDb()
    const { member, owner } = await workspace(db)
    const mine = await createIssue(db, {
      actor: member.actor,
      teamId: owner.teamId,
      title: "By member",
    })
    const owned = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "By owner",
    })
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Elsewhere",
    })

    const created = await listIssues(db, owner.actor, {
      createdBy: ["me", member.userId],
    })
    expect(created.map((row) => row.id).sort()).toEqual(
      [mine.id, owned.id].sort(),
    )
    expect(
      (await listIssues(db, member.actor, { createdBy: ["me"] })).map(
        (row) => row.id,
      ),
    ).toEqual([mine.id])
    expect(
      await listIssues(db, other.actor, { createdBy: [member.userId] }),
    ).toEqual([])
    // Leaving the workspace does not erase authorship.
    await removeMember(db, { actor: owner.actor, userId: member.userId })
    expect(
      (await listIssues(db, owner.actor, { createdBy: [member.userId] })).map(
        (row) => row.id,
      ),
    ).toEqual([mine.id])
  })

  test("subscribed is the S11 audience, and only while they are members", async () => {
    const db = createMemoryDb()
    const { lead, member, owner } = await workspace(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Shared",
    })
    const ids = async (userId: string) =>
      (await listIssues(db, owner.actor, { subscribed: [userId] })).map(
        (row) => row.id,
      )

    // Creator is in the audience; the other two are not yet.
    expect(await ids(owner.userId)).toEqual([created.id])
    expect(await ids(member.userId)).toEqual([])
    expect(await ids(lead.userId)).toEqual([])
    expect(
      (await listIssues(db, member.actor, { subscribed: ["me"] })).map(
        (row) => row.id,
      ),
    ).toEqual([])

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: created.id,
    })
    expect(await ids(member.userId)).toEqual([created.id])
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: null,
      issueId: created.id,
    })
    // The assignment made them watch it (DJA-442): unassigned, still subscribed.
    expect(await ids(member.userId)).toEqual([created.id])
    await unwatchIssue(db, member.actor, { issueId: created.id })
    expect(await ids(member.userId)).toEqual([])
    await watchIssue(db, member.actor, { issueId: created.id })

    await addComment(db, {
      actor: member.actor,
      body: "I follow this",
      issueId: created.id,
    })
    expect(await ids(member.userId)).toEqual([created.id])

    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: lead.userId,
      name: "Core",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })
    expect(await ids(lead.userId)).toEqual([created.id])

    await removeMember(db, { actor: owner.actor, userId: member.userId })
    // The comment row is still there; the membership is not.
    expect(await ids(member.userId)).toEqual([])
    expect(await ids(lead.userId)).toEqual([created.id])
    expect(await ids(owner.userId)).toEqual([created.id])
  })

  test("blocking is an open outgoing blocks relation and inCurrentCycle is the team's open cycle", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const blocker = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Blocker",
    })
    const blocked = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Blocked",
    })
    const later = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Later",
    })
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: blocker.id,
      relatedIssueId: blocked.id,
      type: "blocks",
    })
    const current = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-09-27",
      name: "Now",
      startDate: today,
      teamId: owner.teamId,
    })
    const upcoming = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-10-04",
      name: "Next",
      startDate: "2026-09-28",
      teamId: owner.teamId,
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: current.id,
      issueId: blocker.id,
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: upcoming.id,
      issueId: later.id,
    })

    const flags = async () =>
      new Map(
        (await listIssues(db, owner.actor, {}, { today })).map((row) => [
          row.id,
          {
            blockedByCount: row.blockedByCount,
            blocking: row.blocking,
            inCurrentCycle: row.inCurrentCycle,
          },
        ]),
      )
    let rows = await flags()
    expect(rows.get(blocker.id)).toEqual({
      blockedByCount: 0,
      blocking: true,
      inCurrentCycle: true,
    })
    expect(rows.get(blocked.id)).toEqual({
      blockedByCount: 1,
      blocking: false,
      inCurrentCycle: false,
    })
    expect(rows.get(later.id)).toMatchObject({
      blocking: false,
      inCurrentCycle: false,
    })

    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: blocked.id,
      status: "done",
    })
    rows = await flags()
    // The target closed, so this issue is no longer blocking anyone open.
    // `blockedByCount` still sees the blocker, which is open.
    expect(rows.get(blocker.id)?.blocking).toBe(false)
    expect(rows.get(blocked.id)?.blockedByCount).toBe(1)

    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: blocked.id,
      status: "todo",
    })
    expect((await flags()).get(blocker.id)?.blocking).toBe(true)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: blocked.id,
      status: "canceled",
    })
    expect((await flags()).get(blocker.id)?.blocking).toBe(false)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: blocker.id,
      status: "done",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: blocked.id,
      status: "todo",
    })
    expect((await flags()).get(blocked.id)?.blockedByCount).toBe(0)
  })

  test("subscribed and createdBy filters stay on the two list statements", async () => {
    const statements: string[] = []
    const db = createMemoryDb({ onQuery: (query) => statements.push(query) })
    const owner = await seedOwner(db)
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Mine",
    })
    statements.length = 0
    const rows = await listIssues(db, owner.actor, {
      createdBy: ["me"],
      subscribed: ["me"],
    })
    expect(rows).toHaveLength(1)
    expect(statements).toHaveLength(2)
  })

  test("lists the actor's issue events by date and drops the rest", async () => {
    const db = createMemoryDb()
    const { member, owner } = await workspace(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: new Date("2026-09-21T10:00:00Z"),
      teamId: owner.teamId,
      title: "Feed",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: new Date("2026-09-21T11:00:00Z"),
      status: "in_progress",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: created.id,
      now: new Date("2026-09-21T12:00:00Z"),
    })
    await updateIssueDueDate(db, {
      actor: owner.actor,
      dueDate: "2026-09-30",
      issueId: created.id,
      now: new Date("2026-09-22T09:00:00Z"),
    })
    const otherIssue = await createIssue(db, {
      actor: owner.actor,
      now: new Date("2026-09-21T10:30:00Z"),
      teamId: owner.teamId,
      title: "Other",
    })
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: created.id,
      now: new Date("2026-09-22T10:00:00Z"),
      relatedIssueId: otherIssue.id,
      type: "related",
    })
    await addComment(db, {
      actor: member.actor,
      body: "Noted",
      issueId: created.id,
      now: new Date("2026-09-22T11:00:00Z"),
    })
    const foreign = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Hidden",
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: new Date("2026-09-23T00:00:00Z"),
      id: generateId(),
      issueId: created.id,
      payload: "{}",
      targetId: created.id,
      targetType: "issue",
      type: "issue.status_changed",
      workspaceId: other.workspaceId,
    })

    const feed = await listMyActivity(db, owner.actor)
    expect(feed.map((row) => row.event.type)).toEqual([
      "issue.due_date_changed",
      "issue.assigned",
      "issue.status_changed",
      "issue.created",
      "issue.created",
    ])
    expect(feed[0]).toMatchObject({
      date: "2026-09-22",
      issue: { id: created.id, title: "Feed" },
    })
    expect(feed.map((row) => row.event.type)).not.toContain("issue.commented")
    expect(feed.map((row) => row.event.type)).not.toContain(
      "issue.relation_added",
    )
    expect(feed.map((row) => row.issue.id)).not.toContain(foreign.id)
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.workspaceId, other.workspaceId)),
    ).toHaveLength(3)
    expect(
      (await listMyActivity(db, owner.actor, { limit: 2 })).map(
        (row) => row.event.type,
      ),
    ).toEqual(["issue.due_date_changed", "issue.assigned"])
    expect(
      (await listMyActivity(db, member.actor)).map((row) => row.event.type),
    ).toEqual(["issue.commented"])
    expect(await listMyActivity(db, other.actor)).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ type: "issue.created" }),
        issue: expect.objectContaining({ id: foreign.id }),
      }),
    ])
  })

  test("the actor's own comment edit and delete appear in the activity feed", async () => {
    const db = createMemoryDb()
    const { member, owner } = await workspace(db)
    const thread = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Thread",
    })
    const said = await addComment(db, {
      actor: member.actor,
      body: "primeiro",
      issueId: thread.id,
      now: new Date("2026-09-22T08:00:00Z"),
    })
    await editComment(db, {
      actor: member.actor,
      body: "segundo",
      commentId: said.id,
      now: new Date("2026-09-22T09:00:00Z"),
    })
    await deleteComment(db, {
      actor: member.actor,
      commentId: said.id,
      now: new Date("2026-09-22T10:00:00Z"),
    })
    expect(
      (await listMyActivity(db, member.actor)).map((row) => row.event.type),
    ).toEqual(["comment.deleted", "comment.updated", "issue.commented"])
    expect(await listMyActivity(db, owner.actor)).toEqual([
      expect.objectContaining({
        event: expect.objectContaining({ type: "issue.created" }),
        issue: expect.objectContaining({ id: thread.id }),
      }),
    ])
  })

  test("projects legacy payloads before returning My issues activity", async () => {
    // Mutation captured: returning a legacy event string unchanged leaks unknown properties through My activity.
    const db = createMemoryDb()
    const { owner } = await workspace(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Legacy event",
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: new Date("2026-09-22T12:00:00Z"),
      id: "legacy-my-activity-event",
      issueId: created.id,
      payload: JSON.stringify({
        From: "secret-case-variant",
        from: "todo",
        nested: { marker: "secret-nested" },
        to: "in_progress",
        url: "https://example.invalid/path?token=secret-query",
      }),
      targetId: created.id,
      targetType: "issue",
      type: "issue.status_changed",
      workspaceId: owner.workspaceId,
    })

    const rows = await listMyActivity(db, owner.actor)
    const row = rows.find(
      (item) => item.event.id === "legacy-my-activity-event",
    )
    expect(JSON.stringify(row)).not.toMatch(
      /secret-case-variant|secret-nested|secret-query/,
    )
    expect(JSON.parse(row?.event.payload ?? "{}")).toEqual({
      from: "todo",
      to: "in_progress",
    })
    expect(row?.issue.id).toBe(created.id)
  })

  test("listMyActivity seeks activity_event_workspace_actor_created_idx", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Indexed",
    })
    queries.length = 0
    await listMyActivity(db, owner.actor)
    expect(queries).toHaveLength(1)
    const literal = (queries[0] ?? "").replaceAll("?", "'x'")
    const rows = await db.all<{ detail: string }>(
      sql.raw(`EXPLAIN QUERY PLAN ${literal}`),
    )
    const plan = rows.map((row) => row.detail).join("\n")
    expect(plan).toContain("activity_event_workspace_actor_created_idx")
  })
})
