import { sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import { activityEvent } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { createArtifact } from "./artifact"
import { createIssue, setIssueMilestone, updateIssueStatus } from "./issue"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  reopenMilestone,
} from "./milestone"
import { createProject, setIssueProject } from "./project"
import { listProjectActivity } from "./project-activity"
import { postProjectUpdate } from "./project-update"
import type { AppDatabase } from "./types"

const day = (hour: number) =>
  new Date(`2026-09-21T${String(hour).padStart(2, "0")}:00:00Z`)

async function queryPlan(db: AppDatabase, query: string) {
  const literal = query.replaceAll("?", "'x'")
  const rows = await db.all<{ detail: string }>(
    sql.raw(`EXPLAIN QUERY PLAN ${literal}`),
  )
  return rows.map((row) => row.detail).join("\n")
}

describe("project activity", () => {
  test("lists project and current-issue events, newest first, in one statement", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other-feed@cinzel.local" })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now: day(7),
    })
    const elsewhere = await createProject(db, {
      actor: owner.actor,
      name: "Elsewhere",
    })
    const linked = await createIssue(db, {
      actor: owner.actor,
      now: day(8),
      teamId: owner.teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linked.id,
      now: day(9),
      projectId: project.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: linked.id,
      now: day(10),
      status: "in_progress",
    })
    const parked = await createIssue(db, {
      actor: owner.actor,
      now: day(8),
      teamId: owner.teamId,
      title: "Parked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: parked.id,
      now: day(11),
      projectId: elsewhere.id,
    })
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Shipped the list.",
      health: "on_track",
      now: day(12),
      projectId: project.id,
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: day(13),
      id: generateId(),
      payload: "{}",
      targetId: project.id,
      targetType: "project",
      type: "project_update.note",
      workspaceId: owner.workspaceId,
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: day(14),
      id: generateId(),
      payload: "{}",
      targetId: project.id,
      targetType: "project",
      type: "member.joined",
      workspaceId: owner.workspaceId,
    })

    queries.length = 0
    const feed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    expect(queries).toHaveLength(1)
    expect(queries[0]).toMatch(/union all/i)
    const plan = await queryPlan(db, queries[0] ?? "")
    expect(plan).toContain("activity_event_target_idx")
    expect(plan).toContain("activity_event_issue_id_idx")

    expect(feed.map((row) => row.type)).toEqual([
      "project_update.note",
      "project.update_posted",
      "issue.status_changed",
      "issue.project_changed",
      "issue.created",
      "project.created",
    ])
    expect(feed[0]).toMatchObject({
      actor: { id: owner.userId, name: "Owner" },
      issue: null,
    })
    expect(feed[2]).toMatchObject({
      issue: { id: linked.id, title: "Linked" },
    })
    expect(feed.map((row) => row.type)).not.toContain("member.joined")
    await expect(
      listProjectActivity(db, other.actor, { projectId: project.id }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })

    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linked.id,
      now: day(15),
      projectId: elsewhere.id,
    })
    const afterMove = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    expect(afterMove.map((row) => row.type)).toEqual([
      "project_update.note",
      "project.update_posted",
      "project.created",
    ])
    expect(
      (
        await listProjectActivity(db, owner.actor, {
          limit: 1,
          projectId: project.id,
        })
      ).map((row) => row.type),
    ).toEqual(["project_update.note"])
  })

  // Mutation captured: dropping issue or artifact-link project scoping exposes other-project runs.
  test("includes project, issue, and linked-document draft decisions by run id", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other-drafts@cinzel.local" })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "AI project",
    })
    const elsewhere = await createProject(db, {
      actor: owner.actor,
      name: "Other project",
    })
    const linkedIssue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "AI issue",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linkedIssue.id,
      projectId: project.id,
    })
    const parkedIssue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Other issue",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: parkedIssue.id,
      projectId: elsewhere.id,
    })
    const linkedArtifact = await createArtifact(db, owner.actor, {
      kind: "spec",
      links: [{ target: { id: project.id, type: "project" } }],
      title: "Linked AI document",
    })
    const unlinkedArtifact = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Unlinked AI document",
    })
    const artifactLinkedElsewhere = await createArtifact(db, owner.actor, {
      kind: "spec",
      links: [{ target: { id: elsewhere.id, type: "project" } }],
      title: "Other project's AI document",
    })
    const insertDraftEvent = async (input: {
      createdAt: Date
      id: string
      issueId?: string
      payload: string
      targetId: string
      targetType: string
      type?: "agent_draft.applied" | "agent_draft.rejected"
      workspaceId: string
    }) => {
      await db.insert(activityEvent).values({
        actorKind: "human",
        actorUserId: owner.userId,
        createdAt: input.createdAt,
        id: input.id,
        issueId: input.issueId ?? null,
        payload: input.payload,
        targetId: input.targetId,
        targetType: input.targetType,
        type: input.type ?? "agent_draft.applied",
        workspaceId: input.workspaceId,
      })
    }
    const draftTime = (minute: number) =>
      new Date(Date.UTC(2026, 8, 21, 20, minute))
    await insertDraftEvent({
      createdAt: draftTime(0),
      id: "draft-project-event",
      payload: JSON.stringify({
        draftId: "hidden-project",
        runId: "550e8400-e29b-41d4-a716-446655440001",
      }),
      targetId: project.id,
      targetType: "project",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(1),
      id: "draft-issue-event",
      issueId: linkedIssue.id,
      payload: JSON.stringify({
        draftId: "hidden-issue",
        runId: "550e8400-e29b-41d4-a716-446655440002",
      }),
      targetId: linkedIssue.id,
      targetType: "issue",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(2),
      id: "draft-artifact-event",
      payload: JSON.stringify({
        draftId: "hidden-artifact",
        runId: "550e8400-e29b-41d4-a716-446655440003",
      }),
      targetId: linkedArtifact.id,
      targetType: "artifact",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(3),
      id: "draft-unlinked-artifact-event",
      payload: JSON.stringify({
        runId: "550e8400-e29b-41d4-a716-446655440004",
      }),
      targetId: unlinkedArtifact.id,
      targetType: "artifact",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(4),
      id: "draft-other-issue-event",
      issueId: parkedIssue.id,
      payload: JSON.stringify({
        runId: "550e8400-e29b-41d4-a716-446655440005",
      }),
      targetId: parkedIssue.id,
      targetType: "issue",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(7),
      id: "draft-other-project-artifact-event",
      payload: JSON.stringify({
        runId: "550e8400-e29b-41d4-a716-446655440006",
      }),
      targetId: artifactLinkedElsewhere.id,
      targetType: "artifact",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: new Date(Date.UTC(2026, 8, 21, 20, 6)),
      id: "draft-rejected-event",
      payload: JSON.stringify({
        draftId: "hidden-rejected",
        runId: "550e8400-e29b-41d4-a716-446655440007",
      }),
      targetId: project.id,
      targetType: "project",
      type: "agent_draft.rejected",
      workspaceId: owner.workspaceId,
    })
    await insertDraftEvent({
      createdAt: draftTime(5),
      id: "draft-foreign-workspace-event",
      payload: JSON.stringify({
        runId: "550e8400-e29b-41d4-a716-446655440008",
      }),
      targetId: project.id,
      targetType: "project",
      workspaceId: other.workspaceId,
    })

    const feed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    const drafts = feed.filter((row) => row.type.startsWith("agent_draft."))
    expect(drafts.map((row) => [row.id, row.runId])).toEqual([
      ["draft-rejected-event", "550e8400-e29b-41d4-a716-446655440007"],
      ["draft-artifact-event", "550e8400-e29b-41d4-a716-446655440003"],
      ["draft-issue-event", "550e8400-e29b-41d4-a716-446655440002"],
      ["draft-project-event", "550e8400-e29b-41d4-a716-446655440001"],
    ])
    // The draft body never leaves the server: decisions expose only runId.
    expect(drafts.every((row) => row.payload === null)).toBe(true)
  })

  test("projects legacy issue payloads before returning project activity", async () => {
    // Mutation captured: returning the database string unchanged exposes extra legacy properties.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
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
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: day(20),
      id: "legacy-project-event",
      issueId: linked.id,
      payload: JSON.stringify({
        From: "secret-case-variant",
        from: "todo",
        nested: { marker: "secret-nested" },
        to: "in_progress",
        url: "https://example.invalid/path?token=secret-query",
      }),
      targetId: linked.id,
      targetType: "issue",
      type: "issue.status_changed",
      workspaceId: owner.workspaceId,
    })

    const rows = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    const row = rows.find((item) => item.id === "legacy-project-event")
    expect(JSON.stringify(row)).not.toMatch(
      /secret-case-variant|secret-nested|secret-query/,
    )
    expect(JSON.parse(row?.payload ?? "{}")).toEqual({
      from: "todo",
      to: "in_progress",
    })
  })

  test("keeps at most 100 rows", async () => {
    const base = Date.parse("2026-10-01T00:00:00Z")
    const db = createMemoryDb()
    // Every fixture timestamp is pinned to the same base (rev-c6 on A5):
    // seedOwner and createProject would otherwise stamp the real clock, and
    // once the wall clock passes base + 100s the project.created event
    // outranks the whole synthetic series and the exact list below breaks.
    const owner = await seedOwner(db, { now: new Date(base - 120_000) })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now: new Date(base - 120_000),
    })
    // The setup's own issue events sit before the synthetic series so the
    // cap is measured on the series alone (rev-c6 on A5).
    const linked = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base - 60_000),
      teamId: owner.teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linked.id,
      now: new Date(base - 30_000),
      projectId: project.id,
    })
    await db.insert(activityEvent).values(
      Array.from({ length: 101 }, (_, index) => ({
        actorKind: "human" as const,
        actorUserId: owner.userId,
        createdAt: new Date(base + index * 1000),
        id: `evt-${index}`,
        issueId: linked.id,
        payload: "{}",
        targetId: linked.id,
        targetType: "issue",
        type: "issue.created",
        workspaceId: owner.workspaceId,
      })),
    )
    const feed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    expect(feed).toHaveLength(100)
    // Exact expected list: the 100 newest series events in (createdAt desc,
    // id desc) order — a leaked setup event, a dropped evt-1, or any
    // reordering fails this equality.
    expect(feed.map((row) => row.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => `evt-${100 - index}`),
    )
    expect(feed.map((row) => row.id)).not.toContain("evt-0")
    // Named separately: no setup event (workspace, project, and the linked
    // issue's own events — all uuid ids) may reach the capped feed.
    const setupEventIds = new Set(
      (
        await db
          .select({ id: activityEvent.id })
          .from(activityEvent)
          .where(
            sql`${activityEvent.workspaceId} = ${owner.workspaceId} and ${activityEvent.id} not like 'evt-%'`,
          )
      ).map((row) => row.id),
    )
    expect(setupEventIds.size).toBeGreaterThan(0)
    expect(
      feed.map((row) => row.id).filter((id) => setupEventIds.has(id)),
    ).toEqual([])
  })

  test("milestone reopen and the delete clear show up on the project feed", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      now: day(8),
      projectId: project.id,
    })
    const linked = await createIssue(db, {
      actor: owner.actor,
      now: day(8),
      teamId: owner.teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: linked.id,
      now: day(9),
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: linked.id,
      milestoneId: milestone.id,
      now: day(10),
    })
    await completeMilestone(db, {
      actor: owner.actor,
      milestoneId: milestone.id,
      now: day(11),
    })
    await reopenMilestone(db, {
      actor: owner.actor,
      milestoneId: milestone.id,
      now: day(12),
    })

    queries.length = 0
    const reopened = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    expect(queries).toHaveLength(1)
    expect(queries[0]).toContain("milestone.")
    const reopen = reopened.find((row) => row.type === "milestone.reopened")
    expect(reopen).toMatchObject({
      actor: { id: owner.userId, name: "Owner" },
      issue: null,
    })

    await deleteMilestone(db, {
      actor: owner.actor,
      milestoneId: milestone.id,
      now: day(13),
    })
    const cleared = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    const clear = cleared.find((row) => row.type === "issue.milestone_changed")
    expect(clear).toMatchObject({
      issue: { id: linked.id, title: "Linked" },
    })
  })
})
