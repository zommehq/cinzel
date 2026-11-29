import { readFileSync } from "node:fs"
import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { activityKey } from "@/lib/issue-fields"
import { statusKey, withMilestoneState } from "@/lib/milestone-fields"
import {
  activityEvent,
  issue as issueTable,
  milestone as milestoneTable,
  notification,
  project as projectTable,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  migrationStatements,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  assignIssue,
  createIssue,
  getIssue,
  setIssueMilestone,
  updateIssueStatus,
} from "./issue"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  listMilestones,
  recordProjectMilestoneClears,
  reopenMilestone,
  reorderMilestones,
  updateMilestone,
} from "./milestone"
import { createProject, setIssueProject } from "./project"

describe("milestone commands", () => {
  test("records each real milestone write once with project scope and safe payloads", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      name: "Private Actor Name",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const alpha = await createMilestone(db, {
      actor: member.actor,
      description: "Private description",
      name: "Alpha",
      projectId: project.id,
    })
    const beta = await createMilestone(db, {
      actor: member.actor,
      name: "Beta",
      projectId: project.id,
    })
    const changedAt = new Date("2026-09-10T12:00:00Z")
    await updateMilestone(db, {
      actor: member.actor,
      description: "Changed private description",
      milestoneId: alpha.id,
      name: "Alpha 2",
      now: changedAt,
      targetDate: "2026-10-15",
    })
    const eventCountBeforeNoop = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "milestone.updated"))
    const noOp = await updateMilestone(db, {
      actor: member.actor,
      description: "Changed private description",
      milestoneId: alpha.id,
      name: "Alpha 2",
      now: new Date("2026-09-11T12:00:00Z"),
      targetDate: "2026-10-15",
    })
    expect(noOp.updatedAt).toEqual(changedAt)
    await reorderMilestones(db, {
      actor: member.actor,
      milestoneIds: [beta.id, alpha.id],
      now: new Date("2026-09-12T12:00:00Z"),
      projectId: project.id,
    })
    await completeMilestone(db, {
      actor: member.actor,
      milestoneId: alpha.id,
      now: new Date("2026-09-13T12:00:00Z"),
    })
    await completeMilestone(db, {
      actor: member.actor,
      milestoneId: alpha.id,
      now: new Date("2026-09-14T12:00:00Z"),
    })
    await reopenMilestone(db, {
      actor: member.actor,
      milestoneId: alpha.id,
      now: new Date("2026-09-15T12:00:00Z"),
    })
    await deleteMilestone(db, {
      actor: member.actor,
      milestoneId: beta.id,
      now: new Date("2026-09-16T12:00:00Z"),
    })

    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))
    const milestoneEvents = events.filter((event) =>
      event.type.startsWith("milestone."),
    )
    expect(milestoneEvents.map((event) => event.type).sort()).toEqual(
      [
        "milestone.created",
        "milestone.created",
        "milestone.updated",
        "milestone.reordered",
        "milestone.completed",
        "milestone.reopened",
        "milestone.deleted",
      ].sort(),
    )
    expect(eventCountBeforeNoop).toHaveLength(1)
    expect(
      milestoneEvents.every(
        (event) =>
          event.actorUserId === member.userId &&
          event.issueId === null &&
          event.targetId === project.id &&
          event.targetType === "project" &&
          event.workspaceId === owner.workspaceId,
      ),
    ).toBe(true)
    const allowedPayloads: Record<string, string[]> = {
      "milestone.completed": [JSON.stringify({ milestoneId: alpha.id })],
      "milestone.created": [
        JSON.stringify({ milestoneId: alpha.id }),
        JSON.stringify({ milestoneId: beta.id }),
      ],
      "milestone.deleted": [JSON.stringify({ milestoneId: beta.id })],
      "milestone.reordered": ["{}"],
      "milestone.reopened": [JSON.stringify({ milestoneId: alpha.id })],
      "milestone.updated": [
        JSON.stringify({ fields: "name,description,targetDate" }),
      ],
    }
    expect(
      milestoneEvents.every((event) =>
        allowedPayloads[event.type]?.includes(event.payload),
      ),
    ).toBe(true)
    expect(
      events.filter((event) => event.type === "milestone.reordered"),
    ).toHaveLength(1)
    expect(events.some((event) => event.payload.includes("Private"))).toBe(
      false,
    )
  })

  test("event failure rolls back milestone deletion and linked issue clears", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const created = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const linked = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linked.id,
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: linked.id,
      milestoneId: created.id,
    })
    await db.run(sql`create trigger fail_milestone_deleted before insert on activity_event
      when new.type = 'milestone.deleted'
      begin select raise(abort, 'injected milestone event failure'); end`)

    await expect(
      deleteMilestone(db, {
        actor: owner.actor,
        milestoneId: created.id,
      }),
    ).rejects.toThrow("injected milestone event failure")
    await expect(
      getIssue(db, { actor: owner.actor, issueId: linked.id }),
    ).resolves.toMatchObject({ milestoneId: created.id })
    await expect(
      listMilestones(db, { actor: owner.actor, projectId: project.id }),
    ).resolves.toHaveLength(1)
    const events = await db.select().from(activityEvent)
    expect(events.some((event) => event.type === "milestone.deleted")).toBe(
      false,
    )
    expect(
      events.some(
        (event) =>
          event.type === "issue.milestone_changed" &&
          event.payload === JSON.stringify({ from: created.id, to: "" }),
      ),
    ).toBe(false)
  })

  test("concurrent completion claims append one completion event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const created = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const completionTimes = [
      new Date("2026-09-20T12:00:00Z"),
      new Date("2026-09-21T12:00:00Z"),
    ]
    const results = await Promise.all(
      completionTimes.map((now) =>
        completeMilestone(db, {
          actor: owner.actor,
          milestoneId: created.id,
          now,
        }),
      ),
    )
    expect(results.every((row) => row.completedAt !== null)).toBe(true)
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "milestone.completed")),
    ).toHaveLength(1)
  })

  test("new milestone events are feed-only while issue clear still notifies its assignee", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const lead = await seedMember(db, {
      name: "Project Lead",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: lead.userId,
      name: "Core",
    })
    const alpha = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const beta = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      projectId: project.id,
    })
    await updateMilestone(db, {
      actor: owner.actor,
      milestoneId: beta.id,
      name: "Beta 2",
    })
    await reorderMilestones(db, {
      actor: owner.actor,
      milestoneIds: [beta.id, alpha.id],
      projectId: project.id,
    })
    await completeMilestone(db, {
      actor: owner.actor,
      milestoneId: beta.id,
    })
    await reopenMilestone(db, {
      actor: owner.actor,
      milestoneId: beta.id,
    })

    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Linked issue",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issue.id,
      projectId: project.id,
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: lead.userId,
      issueId: issue.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: issue.id,
      milestoneId: alpha.id,
    })
    await deleteMilestone(db, {
      actor: owner.actor,
      milestoneId: alpha.id,
    })

    const milestoneEvents = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))
    const newMilestoneEvents = milestoneEvents.filter((event) =>
      [
        "milestone.created",
        "milestone.updated",
        "milestone.reordered",
        "milestone.completed",
        "milestone.deleted",
      ].includes(event.type),
    )
    expect(newMilestoneEvents).toHaveLength(6)
    const milestoneEventIds = newMilestoneEvents.map((event) => event.id)
    const notifications = await db
      .select()
      .from(notification)
      .where(eq(notification.userId, lead.userId))
    expect(
      notifications.some((row) =>
        milestoneEventIds.includes(row.activityEventId),
      ),
    ).toBe(false)

    const clearEvent = milestoneEvents.find(
      (event) =>
        event.type === "issue.milestone_changed" &&
        event.issueId === issue.id &&
        event.payload === JSON.stringify({ from: alpha.id, to: "" }),
    )
    expect(clearEvent).toBeDefined()
    expect(
      notifications.some((row) => row.activityEventId === clearEvent?.id),
    ).toBe(true)
    const reopenedEvent = milestoneEvents.find(
      (event) => event.type === "milestone.reopened",
    )
    expect(
      notifications.some((row) => row.activityEventId === reopenedEvent?.id),
    ).toBe(true)
  })

  test("derives current from position and completion, not from the date", () => {
    const rows = withMilestoneState([
      { completedAt: new Date("2026-01-01T00:00:00Z"), id: "a" },
      { completedAt: null, id: "b" },
      { completedAt: null, id: "c" },
    ])
    expect(rows.map((row) => [row.id, row.status, row.current])).toEqual([
      ["a", "completed", false],
      ["b", "current", true],
      ["c", "upcoming", false],
    ])
    expect(statusKey("current")).toBe("milestoneStatus.current")
  })

  test("appends milestones in call order and edits fields without moving them", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const alpha = await createMilestone(db, {
      actor: member.actor,
      description: "  first phase ",
      name: " Alpha ",
      projectId: project.id,
      targetDate: "2026-10-01",
    })
    const beta = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      projectId: project.id,
    })
    expect(alpha).toMatchObject({
      current: true,
      description: "first phase",
      doneCount: 0,
      name: "Alpha",
      position: 0,
      projectId: project.id,
      status: "current",
      targetDate: "2026-10-01",
      totalCount: 0,
    })
    expect(beta).toMatchObject({
      current: false,
      position: 1,
      status: "upcoming",
      targetDate: null,
    })

    const renamed = await updateMilestone(db, {
      actor: owner.actor,
      description: "",
      milestoneId: alpha.id,
      name: "Alpha 2",
      targetDate: null,
    })
    expect(renamed).toMatchObject({
      description: "",
      name: "Alpha 2",
      position: 0,
      targetDate: null,
    })
    await expect(
      createMilestone(db, {
        actor: owner.actor,
        name: "   ",
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.nameRequired" })
    await expect(
      createMilestone(db, {
        actor: owner.actor,
        name: "x".repeat(81),
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.common.nameTooLong" })
    await expect(
      updateMilestone(db, {
        actor: owner.actor,
        milestoneId: alpha.id,
        targetDate: "2026-02-31",
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.targetDateInvalid" })
  })

  test("progress ignores canceled issues and completion keeps the open ones", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const alpha = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const beta = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      projectId: project.id,
    })
    const link = async (title: string, status?: string) => {
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title,
      })
      await setIssueProject(db, {
        actor: owner.actor,
        issueId: created.id,
        projectId: project.id,
      })
      await setIssueMilestone(db, {
        actor: owner.actor,
        issueId: created.id,
        milestoneId: alpha.id,
      })
      if (status) {
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          status,
        })
      }
      return created
    }
    await link("Done", "done")
    await link("Canceled", "canceled")
    const open = await link("Open")

    const [row] = await listMilestones(db, {
      actor: owner.actor,
      projectId: project.id,
    })
    expect(row).toMatchObject({
      doneCount: 1,
      id: alpha.id,
      totalCount: 2,
    })

    const completed = await completeMilestone(db, {
      actor: owner.actor,
      milestoneId: alpha.id,
      now: new Date("2026-09-01T12:00:00Z"),
    })
    expect(completed.completedAt).toEqual(new Date("2026-09-01T12:00:00Z"))
    expect(completed.status).toBe("completed")
    const again = await completeMilestone(db, {
      actor: owner.actor,
      milestoneId: alpha.id,
      now: new Date("2026-10-01T12:00:00Z"),
    })
    expect(again.completedAt).toEqual(completed.completedAt)
    await expect(
      getIssue(db, { actor: owner.actor, issueId: open.id }),
    ).resolves.toMatchObject({
      milestoneId: alpha.id,
      milestoneName: "Alpha",
      projectId: project.id,
    })

    const reordered = await reorderMilestones(db, {
      actor: owner.actor,
      milestoneIds: [beta.id, alpha.id],
      projectId: project.id,
    })
    expect(
      reordered.map((item) => [item.name, item.status, item.position]),
    ).toEqual([
      ["Beta", "current", 0],
      ["Alpha", "completed", 1],
    ])
    await expect(
      reorderMilestones(db, {
        actor: owner.actor,
        milestoneIds: [beta.id],
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.orderInvalid" })
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "milestone.reordered")),
    ).resolves.toHaveLength(1)
  })

  test("a stale milestone update reports a conflict", async () => {
    // Mutation captured: a lost guarded milestone write reported VALIDATION
    // instead of telling the caller that another writer won the race.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
      targetDate: "2026-10-01",
    })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(milestoneTable)
        .set({ targetDate: "2026-11-01" })
        .where(eq(milestoneTable.id, milestone.id))
    })

    await expect(
      updateMilestone(raced, {
        actor: owner.actor,
        milestoneId: milestone.id,
        targetDate: "2026-12-01",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
  })

  test("stays inside the workspace and dies with its project", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other-ms@cinzel.local" })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const created = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issue.id,
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: issue.id,
      milestoneId: created.id,
    })

    await expect(
      listMilestones(db, { actor: other.actor, projectId: project.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      updateMilestone(db, {
        actor: other.actor,
        milestoneId: created.id,
        name: "Stolen",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      createMilestone(db, {
        actor: owner.actor,
        name: "Nope",
        projectId: "missing",
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })

    const removedAt = new Date("2026-09-04T12:00:00Z")
    await deleteMilestone(db, {
      actor: owner.actor,
      milestoneId: created.id,
      now: removedAt,
    })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: issue.id }),
    ).resolves.toMatchObject({
      milestoneId: null,
      milestoneName: null,
      projectId: project.id,
    })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, issue.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          createdAt: removedAt,
          payload: JSON.stringify({ from: created.id, to: "" }),
          type: "issue.milestone_changed",
        }),
      ]),
    )

    const replacement = await createMilestone(db, {
      actor: owner.actor,
      name: "Gamma",
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: issue.id,
      milestoneId: replacement.id,
    })
    const cascadeAt = new Date("2026-09-05T12:00:00Z")
    await recordProjectMilestoneClears(db, {
      actor: owner.actor,
      now: cascadeAt,
      projectId: project.id,
    })
    await db.delete(projectTable).where(eq(projectTable.id, project.id))
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.milestone_changed")),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          createdAt: cascadeAt,
          payload: JSON.stringify({ from: replacement.id, to: "" }),
        }),
      ]),
    )
    await expect(
      listMilestones(db, { actor: owner.actor, projectId: project.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const stored = await db.query.issue.findFirst({
      where: eq(issueTable.id, issue.id),
    })
    expect(stored).toMatchObject({ milestoneId: null, projectId: null })
    expect(
      await db.query.milestone.findFirst({
        where: eq(milestoneTable.id, replacement.id),
      }),
    ).toBeUndefined()
  })

  test("rejects a description past the ceiling", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    await expect(
      createMilestone(db, {
        actor: owner.actor,
        description: "x".repeat(20_001),
        name: "Alpha",
        projectId: project.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "milestone.created")),
    ).resolves.toHaveLength(0)
  })

  test("reopen clears completedAt once and records milestone.reopened", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      name: "Member",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const other = await seedOwner(db, { email: "other-reopen@cinzel.local" })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const created = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    expect(activityKey("milestone.reopened")).toBe("activity.milestoneReopened")
    const stillOpen = await reopenMilestone(db, {
      actor: owner.actor,
      milestoneId: created.id,
      now: new Date("2026-09-02T12:00:00Z"),
    })
    expect(stillOpen.completedAt).toBeNull()
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "milestone.reopened")),
    ).toHaveLength(0)

    await completeMilestone(db, {
      actor: owner.actor,
      milestoneId: created.id,
      now: new Date("2026-09-03T12:00:00Z"),
    })
    const reopenedAt = new Date("2026-09-04T12:00:00Z")
    const reopened = await reopenMilestone(db, {
      actor: member.actor,
      milestoneId: created.id,
      now: reopenedAt,
    })
    expect(reopened).toMatchObject({
      completedAt: null,
      status: "current",
    })
    const again = await reopenMilestone(db, {
      actor: member.actor,
      milestoneId: created.id,
      now: new Date("2026-09-05T12:00:00Z"),
    })
    expect(again.completedAt).toBeNull()
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "milestone.reopened"))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorUserId: member.userId,
      createdAt: reopenedAt,
      issueId: null,
      payload: JSON.stringify({ milestoneId: created.id }),
      targetId: project.id,
      targetType: "project",
      workspaceId: owner.workspaceId,
    })
    await expect(
      reopenMilestone(db, {
        actor: other.actor,
        milestoneId: created.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("delete records a clear only for issues linked to that milestone", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const alpha = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const beta = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      projectId: project.id,
    })
    const linked = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Linked",
    })
    const other = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Other",
    })
    const loose = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Loose",
    })
    for (const row of [linked, other, loose]) {
      await setIssueProject(db, {
        actor: owner.actor,
        issueId: row.id,
        projectId: project.id,
      })
    }
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: linked.id,
      milestoneId: alpha.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: other.id,
      milestoneId: beta.id,
    })
    const removedAt = new Date("2026-09-06T12:00:00Z")
    await deleteMilestone(db, {
      actor: owner.actor,
      milestoneId: alpha.id,
      now: removedAt,
    })
    const clears = (
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.milestone_changed"))
    ).filter((event) => event.payload.includes('"to":""'))
    expect(clears).toEqual([
      expect.objectContaining({
        createdAt: removedAt,
        issueId: linked.id,
        payload: JSON.stringify({ from: alpha.id, to: "" }),
      }),
    ])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: other.id }),
    ).resolves.toMatchObject({ milestoneId: beta.id })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: loose.id }),
    ).resolves.toMatchObject({ milestoneId: null })
  })

  test("re-applying 0012 statement by statement keeps the table, the column and existing rows", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const project = await createProject(db, { actor, name: "Core" })
    const created = await createMilestone(db, {
      actor,
      name: "Alpha",
      projectId: project.id,
    })
    const issue = await createIssue(db, { actor, teamId, title: "Linked" })
    await setIssueProject(db, {
      actor,
      issueId: issue.id,
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor,
      issueId: issue.id,
      milestoneId: created.id,
    })

    // A runner that runs the file again: the guarded statements are a
    // no-op and the `ALTER … ADD` is refused as `duplicate column name`,
    // which a resumed run skips (SQLite has no `ADD COLUMN IF NOT EXISTS`).
    const statements = migrationStatements(
      readFileSync(
        new URL("../../../drizzle/0012_milestone.sql", import.meta.url),
        "utf8",
      ),
    )
    const addColumn = /^\s*ALTER\s+TABLE\s+\S+\s+ADD\s+/i
    for (const statement of statements) {
      try {
        await db.run(sql.raw(statement))
      } catch (error) {
        const messages = [
          error,
          error instanceof Error ? error.cause : undefined,
        ]
          .filter((value): value is Error => value instanceof Error)
          .map((value) => value.message)
        const tolerated =
          addColumn.test(statement) &&
          messages.some((message) => /duplicate column name/i.test(message))
        if (!tolerated) throw error
      }
    }

    const stored = await db.query.issue.findFirst({
      where: eq(issueTable.id, issue.id),
    })
    expect(stored?.milestoneId).toBe(created.id)
    await expect(
      listMilestones(db, { actor, projectId: project.id }),
    ).resolves.toMatchObject([{ id: created.id, name: "Alpha" }])
  })
})
