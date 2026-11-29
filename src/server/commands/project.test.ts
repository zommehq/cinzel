import { asc, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { activityKey } from "@/lib/issue-fields"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  initiativeProject,
  notification,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { createInitiative, linkInitiativeProject } from "./initiative"
import { createIssue, getIssue, listActivity, updateIssueStatus } from "./issue"
import { listNotifications } from "./notification"
import {
  createProject,
  getProject,
  listProjectIssues,
  listProjects,
  setIssueProject,
  updateProject,
} from "./project"
import { postProjectUpdate } from "./project-update"
import type { AppDatabase } from "./types"
import { listWorkspaceActivity } from "./workspace-activity"

const day = 86_400_000

async function eventsOf(db: AppDatabase, type: string) {
  return db
    .select({
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(eq(activityEvent.type, type))
    .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
}

describe("project commands", () => {
  test("creates a workspace project with explicit defaults", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    const created = await createProject(db, {
      actor: owner.actor,
      name: "  Core Project Management  ",
      now: new Date("2026-08-30T10:00:00Z"),
    })

    expect(created).toMatchObject({
      description: "",
      health: "none",
      healthState: "none",
      lastUpdateAt: null,
      latestUpdate: null,
      leadUserId: null,
      name: "Core Project Management",
      primaryTeamId: null,
      priority: "none",
      startDate: null,
      status: "planned",
      targetDate: null,
      workspaceId: owner.workspaceId,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      id: created.id,
      latestUpdate: null,
      totalIssues: 0,
    })
    await expect(listProjects(db, owner.actor)).resolves.toHaveLength(1)
  })

  test("records project.created for an api key and rolls back if the event fails", async () => {
    // Mutation captured: inserting the project before the batch would keep
    // the row when the audit event aborts, with no credential on the trail.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const agent = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent" as const,
    }
    await db.run(sql`
      create trigger fail_project_created before insert on activity_event
      when new.type = 'project.created'
      begin select raise(abort, 'injected'); end
    `)
    await expect(
      createProject(db, { actor: agent, name: "Doomed" }),
    ).rejects.toThrow(/injected/)
    await expect(listProjects(db, owner.actor)).resolves.toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "project.created")),
    ).toEqual([])

    await db.run(sql`drop trigger fail_project_created`)
    const created = await createProject(db, {
      actor: agent,
      name: "Via key",
      now: new Date("2026-09-22T03:00:00Z"),
    })
    expect(activityKey("project.created")).toBe("activity.projectCreated")
    const events = await db
      .select({
        actorCredentialId: activityEvent.actorCredentialId,
        actorKind: activityEvent.actorKind,
        actorUserId: activityEvent.actorUserId,
        issueId: activityEvent.issueId,
        targetId: activityEvent.targetId,
        targetType: activityEvent.targetType,
        type: activityEvent.type,
        workspaceId: activityEvent.workspaceId,
      })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(events).toEqual([
      {
        actorCredentialId: "key_1",
        actorKind: "ai_agent",
        actorUserId: owner.userId,
        issueId: null,
        targetId: created.id,
        targetType: "project",
        type: "project.created",
        workspaceId: owner.workspaceId,
      },
    ])
  })

  test("members update project delivery fields with workspace members and teams", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const memberActor = { ...owner.actor, role: "member" as const }
    const created = await createProject(db, {
      actor: memberActor,
      name: "Design System",
    })

    const updated = await updateProject(db, {
      actor: memberActor,
      description: "  Tokens and primitives  ",
      leadUserId: owner.userId,
      name: "  Design System Core  ",
      primaryTeamId: owner.teamId,
      projectId: created.id,
      status: "in_progress",
      targetDate: "2026-12-31",
    })

    expect(updated).toMatchObject({
      description: "Tokens and primitives",
      leadName: "Owner",
      leadUserId: owner.userId,
      name: "Design System Core",
      primaryTeamId: owner.teamId,
      primaryTeamKey: "PLA",
      primaryTeamName: "Platform",
      status: "in_progress",
      targetDate: "2026-12-31",
    })
  })

  test("preserves concurrent partial updates to different fields", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Concurrent delivery",
    })

    await Promise.all([
      updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        status: "in_progress",
      }),
      updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        targetDate: "2026-12-31",
      }),
    ])

    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      status: "in_progress",
      targetDate: "2026-12-31",
    })
  })

  test("health is read-only: it only moves through project updates", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Derived health",
    })

    const refused = updateProject(db, {
      actor: owner.actor,
      health: "on_track",
      name: "Renamed anyway?",
      projectId: created.id,
    })
    await expect(refused).rejects.toBeInstanceOf(ValidationError)
    await expect(refused).rejects.toMatchObject({
      key: "errors.project.healthReadOnly",
    })
    // Refused as a whole: the rename beside it did not land either.
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ health: "none", name: "Derived health" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        health: "on_track",
        name: "Born healthy",
      }),
    ).rejects.toMatchObject({ key: "errors.project.healthReadOnly" })
    await expect(listProjects(db, owner.actor)).resolves.toHaveLength(1)

    const posted = await postProjectUpdate(db, {
      actor: owner.actor,
      body: "On it",
      health: "on_track",
      projectId: created.id,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      health: "on_track",
      healthState: "on_track",
      lastUpdateAt: posted.createdAt,
      latestUpdate: { id: posted.id },
    })
  })

  test("derives the health state from the update age and the status", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const stale = await createProject(db, {
      actor: owner.actor,
      name: "Stale",
      status: "in_progress",
    })
    const fresh = await createProject(db, {
      actor: owner.actor,
      name: "Fresh",
      status: "in_progress",
    })
    const done = await createProject(db, {
      actor: owner.actor,
      name: "Done",
      status: "in_progress",
    })
    await createProject(db, { actor: owner.actor, name: "Never" })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Eight days ago",
      health: "on_track",
      now: new Date(Date.now() - 8 * day),
      projectId: stale.id,
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Six days ago",
      health: "at_risk",
      now: new Date(Date.now() - 6 * day),
      projectId: fresh.id,
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Yesterday",
      health: "off_track",
      now: new Date(Date.now() - 1 * day),
      projectId: done.id,
    })
    await updateProject(db, {
      actor: owner.actor,
      projectId: done.id,
      status: "completed",
    })

    const states = new Map(
      (await listProjects(db, owner.actor)).map((row) => [
        row.name,
        { health: row.health, healthState: row.healthState },
      ]),
    )
    expect(states.get("Stale")).toEqual({
      health: "on_track",
      healthState: "missing_update",
    })
    expect(states.get("Fresh")).toEqual({
      health: "at_risk",
      healthState: "at_risk",
    })
    expect(states.get("Done")).toEqual({
      health: "off_track",
      healthState: "not_expected",
    })
    expect(states.get("Never")).toEqual({ health: "none", healthState: "none" })
    await expect(
      getProject(db, { actor: owner.actor, projectId: stale.id }),
    ).resolves.toMatchObject({
      healthState: "missing_update",
      latestUpdate: { body: "Eight days ago", health: "on_track" },
    })
  })

  test("rejects invalid project fields before persistence", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)

    await expect(
      createProject(db, { actor: owner.actor, name: "   " }),
    ).rejects.toMatchObject({ key: "errors.project.nameRequired" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Invalid status",
        status: "started",
      }),
    ).rejects.toMatchObject({ key: "errors.project.statusInvalid" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Invalid date",
        targetDate: "2026-02-31",
      }),
    ).rejects.toMatchObject({ key: "errors.project.targetDateInvalid" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        description: "x".repeat(20_001),
        name: "Too long",
      }),
    ).rejects.toMatchObject({ key: "errors.project.descriptionTooLong" })
    await expect(listProjects(db, owner.actor)).resolves.toEqual([])
  })

  test("rejects project dates before 2000 or more than twenty years ahead", async () => {
    // Mutation captured: 0100-01-01 is a real civil date and used to persist,
    // then a progress series walked every day from there to today.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-09-22T15:00:00Z")
    const base = { actor: owner.actor, name: "Window", now }
    await expect(
      createProject(db, { ...base, startDate: "1999-12-31" }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      createProject(db, { ...base, startDate: "0100-01-01" }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      createProject(db, { ...base, targetDate: "1999-12-31" }),
    ).rejects.toMatchObject({ key: "errors.project.targetDateInvalid" })
    await expect(
      createProject(db, { ...base, startDate: "2046-09-23" }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      createProject(db, { ...base, targetDate: "2046-09-23" }),
    ).rejects.toMatchObject({ key: "errors.project.targetDateInvalid" })
    await expect(listProjects(db, owner.actor)).resolves.toEqual([])
    const created = await createProject(db, {
      ...base,
      startDate: "2000-01-01",
      targetDate: "2046-09-22",
    })
    expect(created).toMatchObject({
      startDate: "2000-01-01",
      targetDate: "2046-09-22",
    })
    await expect(
      updateProject(db, {
        actor: owner.actor,
        now,
        projectId: created.id,
        startDate: "0100-01-01",
      }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      updateProject(db, {
        actor: owner.actor,
        now,
        projectId: created.id,
        targetDate: "2046-09-23",
      }),
    ).rejects.toMatchObject({ key: "errors.project.targetDateInvalid" })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      startDate: "2000-01-01",
      targetDate: "2046-09-22",
    })
    // 2080-02-29 plus 20 years is 2100, which has no 29 Feb.
    const leapNow = new Date("2080-02-29T12:00:00Z")
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Leap ceiling",
        now: leapNow,
        startDate: "2100-03-01",
      }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Leap ceiling",
        now: leapNow,
        targetDate: "2100-02-28",
      }),
    ).resolves.toMatchObject({ targetDate: "2100-02-28" })
  })

  test("rejects leads and primary teams from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "project-outsider@cinzel.local",
      name: "Project Outsider",
    })

    await expect(
      createProject(db, {
        actor: owner.actor,
        leadUserId: outsider.userId,
        name: "Foreign lead",
      }),
    ).rejects.toMatchObject({ key: "errors.project.leadNotMember" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Foreign team",
        primaryTeamId: outsider.teamId,
      }),
    ).rejects.toMatchObject({ key: "errors.team.notFound" })
  })

  test("hides and rejects projects outside the actor workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "project-reader@cinzel.local",
      name: "Project Reader",
    })
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Private delivery",
    })

    await expect(listProjects(db, outsider.actor)).resolves.toEqual([])
    await expect(
      getProject(db, { actor: outsider.actor, projectId: created.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      listProjectIssues(db, { actor: outsider.actor, projectId: created.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      updateProject(db, {
        actor: outsider.actor,
        name: "Stolen",
        projectId: created.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("records project link and unlink activity", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Audited delivery",
    })
    const createdIssue = await createIssue(db, {
      actor: owner.actor,
      now: new Date("2026-08-30T14:00:00Z"),
      teamId: owner.teamId,
      title: "Audited issue",
    })
    const linkNow = new Date("2026-08-30T15:00:00Z")
    const unlinkNow = new Date("2026-08-30T16:00:00Z")

    await setIssueProject(db, {
      actor: owner.actor,
      issueId: createdIssue.id,
      now: linkNow,
      projectId: created.id,
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: createdIssue.id,
      now: unlinkNow,
      projectId: null,
    })

    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: createdIssue.id,
    })
    expect(
      activity
        .filter((event) => event.type === "issue.project_changed")
        .map(({ actorName, createdAt, payload, type }) => ({
          actorName,
          createdAt,
          payload,
          type,
        })),
    ).toEqual([
      {
        actorName: "Owner",
        createdAt: linkNow,
        payload: JSON.stringify({ from: "", to: created.id }),
        type: "issue.project_changed",
      },
      {
        actorName: "Owner",
        createdAt: unlinkNow,
        payload: JSON.stringify({ from: created.id, to: "" }),
        type: "issue.project_changed",
      },
    ])
  })

  test("links and unlinks only issues from the same workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "project-linker@cinzel.local",
      name: "Project Linker",
    })
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Linked delivery",
    })
    const ownerIssue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      now: new Date("2026-08-30T14:00:00Z"),
      title: "Linked issue",
    })
    const openIssue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Open linked issue",
    })
    const outsiderIssue = await createIssue(db, {
      actor: outsider.actor,
      teamId: outsider.teamId,
      title: "Foreign issue",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: ownerIssue.id,
      now: new Date("2026-08-30T15:00:00Z"),
      projectId: created.id,
    })
    const afterLink = await getIssue(db, {
      actor: owner.actor,
      issueId: ownerIssue.id,
    })
    expect(afterLink.updatedAt).toEqual(new Date("2026-08-30T15:00:00Z"))
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: openIssue.id,
      projectId: created.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: ownerIssue.id,
      status: "done",
    })
    const linked = await listProjectIssues(db, {
      actor: owner.actor,
      projectId: created.id,
    })
    expect(linked.map((row) => row.id).sort()).toEqual(
      [openIssue.id, ownerIssue.id].sort(),
    )
    expect(linked.every((row) => row.projectId === created.id)).toBe(true)
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ completedIssues: 1, totalIssues: 2 })

    await expect(
      setIssueProject(db, {
        actor: owner.actor,
        issueId: outsiderIssue.id,
        projectId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      setIssueProject(db, {
        actor: owner.actor,
        issueId: ownerIssue.id,
        projectId: outsider.workspaceId,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })

    await setIssueProject(db, {
      actor: owner.actor,
      issueId: ownerIssue.id,
      projectId: null,
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: openIssue.id,
      projectId: null,
    })
    await expect(
      listProjectIssues(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toEqual([])
  })

  test("orders priority after updatedAt and keeps the issue priority enum", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date("2026-09-01T00:00:00Z")
    const low = await createProject(db, {
      actor: owner.actor,
      name: "Low",
      now,
      priority: "low",
    })
    const urgent = await createProject(db, {
      actor: owner.actor,
      name: "Urgent",
      now,
      priority: "urgent",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    await createProject(db, {
      actor: owner.actor,
      name: "Bravo",
      now,
      priority: "none",
    })
    await createProject(db, {
      actor: owner.actor,
      name: "Alpha",
      now,
    })
    expect(urgent).toMatchObject({
      priority: "urgent",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    expect(low.priority).toBe("low")
    expect(activityKey("project.priority_changed")).toBe(
      "activity.projectPriorityChanged",
    )
    expect(activityKey("project.start_date_changed")).toBe(
      "activity.projectStartDateChanged",
    )
    expect(
      (await listProjects(db, owner.actor)).map((row) => row.name),
    ).toEqual(["Urgent", "Low", "Alpha", "Bravo"])
    await updateProject(db, {
      actor: owner.actor,
      description: "bumped",
      now: new Date("2026-09-02T00:00:00Z"),
      projectId: low.id,
    })
    expect(
      (await listProjects(db, owner.actor)).map((row) => row.name)[0],
    ).toBe("Low")
  })

  test("records priority and start-date changes and refuses an inverted range", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Dated",
      targetDate: "2026-10-01",
    })
    const updated = await updateProject(db, {
      actor: owner.actor,
      now: new Date("2026-09-02T00:00:00Z"),
      priority: "high",
      projectId: created.id,
      startDate: "2026-09-01",
    })
    expect(updated).toMatchObject({
      priority: "high",
      startDate: "2026-09-01",
      targetDate: "2026-10-01",
    })
    const eventsOf = async (type: string) =>
      db
        .select({
          payload: activityEvent.payload,
          targetId: activityEvent.targetId,
          targetType: activityEvent.targetType,
          type: activityEvent.type,
        })
        .from(activityEvent)
        .where(eq(activityEvent.type, type))
        .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
    expect(await eventsOf("project.priority_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "none", to: "high" }),
        targetId: created.id,
        targetType: "project",
        type: "project.priority_changed",
      },
    ])
    expect(await eventsOf("project.start_date_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "", to: "2026-09-01" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
    ])
    await updateProject(db, {
      actor: owner.actor,
      priority: "high",
      projectId: created.id,
    })
    expect(await eventsOf("project.priority_changed")).toHaveLength(1)

    const inverted = updateProject(db, {
      actor: owner.actor,
      projectId: created.id,
      targetDate: "2026-08-01",
    })
    await expect(inverted).rejects.toMatchObject({
      key: "errors.project.startDateAfterTarget",
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      startDate: "2026-09-01",
      targetDate: "2026-10-01",
    })
    const sameDay = await updateProject(db, {
      actor: owner.actor,
      projectId: created.id,
      startDate: "2026-10-01",
    })
    expect(sameDay.startDate).toBe("2026-10-01")
    const cleared = await updateProject(db, {
      actor: owner.actor,
      projectId: created.id,
      startDate: null,
    })
    expect(cleared.startDate).toBeNull()
    expect(await eventsOf("project.start_date_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "", to: "2026-09-01" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
      {
        payload: JSON.stringify({ from: "2026-09-01", to: "2026-10-01" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
      {
        payload: JSON.stringify({ from: "2026-10-01", to: "" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
    ])

    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Backwards",
        startDate: "2026-12-31",
        targetDate: "2026-01-01",
      }),
    ).rejects.toMatchObject({ key: "errors.project.startDateAfterTarget" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Bad priority",
        priority: "asap",
      }),
    ).rejects.toMatchObject({ key: "errors.project.priorityInvalid" })
    await expect(
      createProject(db, {
        actor: owner.actor,
        name: "Bad start",
        startDate: "2026-02-31",
      }),
    ).rejects.toMatchObject({ key: "errors.project.startDateInvalid" })
    await expect(
      updateProject(db, {
        actor: owner.actor,
        priority: "asap",
        projectId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.priorityInvalid" })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ priority: "high", startDate: null })
  })

  test("records changed project fields without values and preserves field events", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "other-project@cinzel.local",
    })
    const lead = await seedMember(db, {
      name: "Project lead",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createProject(db, {
      actor: owner.actor,
      description: "Baseline description",
      name: "Baseline name",
      now: new Date("2026-09-01T00:00:00Z"),
      targetDate: "2026-12-31",
    })

    const updated = await updateProject(db, {
      actor: owner.actor,
      description: "Private description marker",
      leadUserId: lead.userId,
      name: "Private project name marker",
      now: new Date("2026-09-02T00:00:00Z"),
      primaryTeamId: owner.teamId,
      priority: "high",
      projectId: created.id,
      startDate: "2026-09-10",
      status: "in_progress",
      targetDate: "2026-11-30",
    })

    expect(updated).toMatchObject({
      description: "Private description marker",
      leadUserId: lead.userId,
      name: "Private project name marker",
      primaryTeamId: owner.teamId,
      priority: "high",
      startDate: "2026-09-10",
      status: "in_progress",
      targetDate: "2026-11-30",
    })
    expect(await eventsOf(db, "project.updated")).toEqual([
      {
        payload: JSON.stringify({
          fields: "name,description,status,targetDate,leadUserId,primaryTeamId",
        }),
        targetId: created.id,
        targetType: "project",
        type: "project.updated",
      },
    ])
    const payload = (await eventsOf(db, "project.updated"))[0]?.payload ?? ""
    expect(payload).not.toContain("Private")
    expect(await eventsOf(db, "project.priority_changed")).toHaveLength(1)
    expect(await eventsOf(db, "project.start_date_changed")).toHaveLength(1)
    expect(activityKey("project.updated")).toBe("activity.projectUpdated")

    const ownerActivity = await listWorkspaceActivity(db, owner.actor, {})
    expect(
      ownerActivity.items.some(
        (item) =>
          item.targetId === created.id && item.type === "project.updated",
      ),
    ).toBe(true)
    const outsiderActivity = await listWorkspaceActivity(db, outsider.actor, {})
    expect(
      outsiderActivity.items.some(
        (item) =>
          item.targetId === created.id && item.type === "project.updated",
      ),
    ).toBe(false)
  })

  test("does not record project.updated for no-op, validation, failed batch, or lost claim", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Baseline",
      now: new Date("2026-09-01T00:00:00Z"),
    })

    await updateProject(db, {
      actor: owner.actor,
      name: "Baseline",
      projectId: created.id,
    })
    await expect(
      updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        status: "not-a-status",
      }),
    ).rejects.toMatchObject({ key: "errors.project.statusInvalid" })
    expect(await eventsOf(db, "project.updated")).toEqual([])

    await db.run(sql`
      create trigger fail_project_updated before insert on activity_event
      when new.type = 'project.updated'
      begin select raise(abort, 'injected'); end
    `)
    await expect(
      updateProject(db, {
        actor: owner.actor,
        description: "Must roll back",
        projectId: created.id,
      }),
    ).rejects.toThrow(/injected/)
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ description: "" })
    expect(await eventsOf(db, "project.updated")).toEqual([])
    await db.run(sql`drop trigger fail_project_updated`)

    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        name: "Concurrent winner",
        projectId: created.id,
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        name: "Stale loser",
        projectId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ name: "Concurrent winner" })
    expect(await eventsOf(db, "project.updated")).toEqual([
      {
        payload: JSON.stringify({ fields: "name" }),
        targetId: created.id,
        targetType: "project",
        type: "project.updated",
      },
    ])
  })

  test("project.updated stays out of the leader inbox while specific events notify", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const lead = await seedMember(db, {
      name: "Project lead",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createProject(db, {
      actor: owner.actor,
      leadUserId: lead.userId,
      name: "Baseline",
      now: new Date("2026-09-01T00:00:00Z"),
      targetDate: "2026-12-31",
    })
    expect(lead.userId).not.toBe(owner.userId)

    await updateProject(db, {
      actor: owner.actor,
      description: "Changed description",
      projectId: created.id,
    })
    expect(await eventsOf(db, "project.updated")).toHaveLength(1)
    expect((await listNotifications(db, lead.actor)).items).toEqual([])

    await updateProject(db, {
      actor: owner.actor,
      name: "Renamed",
      now: new Date("2026-09-02T00:00:00Z"),
      priority: "high",
      projectId: created.id,
      startDate: "2026-09-10",
    })
    expect(await eventsOf(db, "project.updated")).toHaveLength(2)
    expect(await eventsOf(db, "project.priority_changed")).toHaveLength(1)
    expect(await eventsOf(db, "project.start_date_changed")).toHaveLength(1)
    expect(
      (await listNotifications(db, lead.actor)).items
        .map((item) => item.event.type)
        .sort(),
    ).toEqual(["project.priority_changed", "project.start_date_changed"])
  })

  test("rejects a project description save based on stale content", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const lead = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createProject(db, {
      actor: owner.actor,
      description: "base",
      leadUserId: lead.userId,
      name: "Stale base",
    })
    const expectedDescriptionHash = await contentHash("base")
    await updateProject(db, {
      actor: owner.actor,
      description: "winner",
      expectedDescriptionHash,
      projectId: created.id,
    })
    const beforeEvents = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    const beforeNotifications = await db.select().from(notification)
    await expect(
      updateProject(db, {
        actor: owner.actor,
        priority: "high",
        description: "stale overwrite",
        expectedDescriptionHash,
        projectId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ description: "winner" })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.targetId, created.id)),
    ).toEqual(beforeEvents)
    expect(await db.select().from(notification)).toEqual(beforeNotifications)
  })

  test("rejects a stale project description after a concurrent write wins the CAS", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      description: "base",
      name: "Racing base",
    })
    const expectedDescriptionHash = await contentHash("base")
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        description: "winner",
        projectId: created.id,
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        description: "stale overwrite",
        expectedDescriptionHash,
        projectId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ description: "winner" })
    expect(await eventsOf(db, "project.updated")).toHaveLength(1)
  })

  test.each([
    { field: "name", value: "Renamed" },
    { field: "priority", value: "high" },
  ] as const)(
    "refuses an unchanged project description with a stale base while $field changes",
    async ({ field, value }) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      const created = await createProject(db, {
        actor: owner.actor,
        description: "base",
        name: "Original",
      })
      const raced = beforeFirstBatch(db, async () => {
        await updateProject(db, {
          actor: owner.actor,
          description: "winner",
          projectId: created.id,
        })
      })
      await expect(
        updateProject(raced, {
          actor: owner.actor,
          description: "base",
          expectedDescriptionHash: await contentHash("base"),
          [field]: value,
          projectId: created.id,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        key: "errors.common.staleContent",
        status: 409,
      })
      await expect(
        getProject(db, { actor: owner.actor, projectId: created.id }),
      ).resolves.toMatchObject({
        description: "winner",
        name: "Original",
        priority: "none",
      })
      expect(await eventsOf(db, "project.updated")).toHaveLength(1)
      expect(await eventsOf(db, "project.priority_changed")).toEqual([])
    },
  )

  test("ignores a stale project description hash when no description is supplied", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      description: "current",
      name: "Original",
    })
    await updateProject(db, {
      actor: owner.actor,
      description: "newer",
      projectId: created.id,
    })
    await updateProject(db, {
      actor: owner.actor,
      expectedDescriptionHash: await contentHash("current"),
      name: "Renamed",
      projectId: created.id,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ description: "newer", name: "Renamed" })
  })

  test("a start date landing first drops a combined priority and date claim", async () => {
    // Mutation captured: the priority claim watched only priority, so a
    // concurrent start-date write committed `project.priority_changed`
    // (and its inbox row) while the update matched nothing.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const lead = await seedMember(db, {
      name: "Lead",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createProject(db, {
      actor: owner.actor,
      leadUserId: lead.userId,
      name: "Dated",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        startDate: "2026-09-20",
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        priority: "high",
        projectId: created.id,
        startDate: "2026-09-15",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect(await eventsOf(db, "project.priority_changed")).toEqual([])
    expect(await eventsOf(db, "project.start_date_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "2026-09-01", to: "2026-09-20" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
    ])
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      priority: "none",
      startDate: "2026-09-20",
    })
    const leadInbox = await listNotifications(db, lead.actor)
    expect(
      leadInbox.items.filter(
        (row) => row.event.type === "project.priority_changed",
      ),
    ).toEqual([])
  })

  test("a priority landing first still lets a start-date-only update through", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Dated",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        priority: "urgent",
        projectId: created.id,
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        projectId: created.id,
        startDate: "2026-09-15",
      }),
    ).resolves.toMatchObject({
      priority: "urgent",
      startDate: "2026-09-15",
    })
    expect(await eventsOf(db, "project.priority_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "none", to: "urgent" }),
        targetId: created.id,
        targetType: "project",
        type: "project.priority_changed",
      },
    ])
    expect(await eventsOf(db, "project.start_date_changed")).toEqual([
      {
        payload: JSON.stringify({ from: "2026-09-01", to: "2026-09-15" }),
        targetId: created.id,
        targetType: "project",
        type: "project.start_date_changed",
      },
    ])
  })

  test("a later start date landing first blocks a target that would trail it", async () => {
    // Mutation captured: targetDate was checked on the snapshot, so a
    // concurrent start date could leave start after target.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Dated",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        startDate: "2026-10-01",
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        projectId: created.id,
        targetDate: "2026-09-15",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      startDate: "2026-10-01",
      targetDate: "2026-12-31",
    })
  })

  test("an earlier target landing first blocks a start that would pass it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Dated",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        targetDate: "2026-09-15",
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        projectId: created.id,
        startDate: "2026-10-01",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect(await eventsOf(db, "project.start_date_changed")).toEqual([])
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      startDate: "2026-09-01",
      targetDate: "2026-09-15",
    })
  })

  test("a later start date landing first drops a target change that also moves priority", async () => {
    // Mutation captured: the date-order check on the update alone would
    // still commit `project.priority_changed` when that claim matched.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Dated",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        startDate: "2026-10-01",
      })
    })
    await expect(
      updateProject(raced, {
        actor: owner.actor,
        priority: "high",
        projectId: created.id,
        targetDate: "2026-09-15",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect(await eventsOf(db, "project.priority_changed")).toEqual([])
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      priority: "none",
      startDate: "2026-10-01",
      targetDate: "2026-12-31",
    })
  })

  test("get and list include the initiative on the project query", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const linked = await createProject(db, { actor: owner.actor, name: "Core" })
    const bare = await createProject(db, { actor: owner.actor, name: "Bare" })
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
    })
    await linkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiative.id,
      projectId: linked.id,
    })
    queries.length = 0
    const listed = await listProjects(db, owner.actor)
    expect(queries).toHaveLength(2)
    expect(
      queries.filter((query) => query.includes("initiative_project")),
    ).toHaveLength(1)
    const byId = new Map(listed.map((row) => [row.id, row]))
    expect(byId.get(linked.id)).toMatchObject({
      initiativeId: initiative.id,
      initiativeName: "MVP",
    })
    expect(byId.get(bare.id)).toMatchObject({
      initiativeId: null,
      initiativeName: null,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: linked.id }),
    ).resolves.toMatchObject({
      initiativeId: initiative.id,
      initiativeName: "MVP",
    })
  })

  test("a cross-workspace initiative link does not name the project", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "initiative-other@cinzel.local",
    })
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const foreign = await createInitiative(db, {
      actor: outsider.actor,
      name: "Elsewhere",
    })
    await db.insert(initiativeProject).values({
      initiativeId: foreign.id,
      projectId: created.id,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      id: created.id,
      initiativeId: null,
      initiativeName: null,
    })
    expect(
      (await listProjects(db, owner.actor)).map((row) => row.initiativeName),
    ).toEqual([null])
  })
})
