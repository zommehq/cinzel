import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { todayIsoDate } from "@/lib/cycle-fields"
import { loadRunContext } from "@/server/ai/context"
import {
  activityEvent,
  agentRun,
  agentRunSkill,
  issueLabel,
  issueRelation,
  issue as issueTable,
  skillVersion,
} from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { startAgentRun } from "./agent-run"
import { createArtifact, getArtifact } from "./artifact"
import { completeCycle, createCycle, listCycles, setIssueCycle } from "./cycle"
import {
  addComment,
  archiveIssue,
  assignIssue,
  createIssue,
  deleteComment,
  deleteIssue,
  editComment,
  getIssue,
  listComments,
  listInbox,
  listIssues,
  loadRelationsForIssue,
  restoreIssue,
  searchIssues,
  setIssueMilestone,
  setIssueParent,
  unarchiveIssue,
  updateIssueContent,
  updateIssueStatus,
} from "./issue"
import { createLabel, setIssueLabels } from "./label"
import { removeMember } from "./membership"
import { createMilestone, listMilestones } from "./milestone"
import { listMyActivity } from "./my-issues"
import { listNotifications } from "./notification"
import { cycleBurnup, projectProgressSeries } from "./progress"
import { createProject, listProjects, setIssueProject } from "./project"
import { addIssueRelation, removeIssueRelation } from "./relation"
import { createSkill } from "./skill"
import type { AppDatabase } from "./types"
import { listWorkspaceActivity } from "./workspace-activity"

// Embeddings on through the fake provider, so the trash and archive rules
// are proven against the blended keyword + semantic search too.
const searchEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

async function eventsOf(
  db: AppDatabase,
  issueId: string,
  type: string,
): Promise<{ createdAt: Date; id: string; payload: string }[]> {
  const rows = await db
    .select({
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      payload: activityEvent.payload,
    })
    .from(activityEvent)
    .where(
      and(eq(activityEvent.issueId, issueId), eq(activityEvent.type, type)),
    )
  return rows
}

async function issueRow(
  db: AppDatabase,
  issueId: string,
): Promise<{
  archivedAt: Date | null
  deletedAt: Date | null
  deletedByUserId: string | null
}> {
  const [row] = await db
    .select({
      archivedAt: issueTable.archivedAt,
      deletedAt: issueTable.deletedAt,
      deletedByUserId: issueTable.deletedByUserId,
    })
    .from(issueTable)
    .where(eq(issueTable.id, issueId))
  return row
}

async function freshWorkspace() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  return { db, ...owner }
}

describe("deleteIssue / restoreIssue", () => {
  test("trash hides the issue from the reads and records one event", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Lixeira" })
    await deleteIssue(db, { actor, issueId: created.id })

    const row = await issueRow(db, created.id)
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(row.deletedByUserId).toBe(actor.userId)

    // Default list, search and explicit `deleted: false` are empty.
    expect(await listIssues(db, actor)).toEqual([])
    expect(await listIssues(db, actor, { deleted: false })).toEqual([])
    expect(await searchIssues(db, searchEnv, actor, "Lixeira")).toEqual([])
    // The trash lists it.
    const trashed = await listIssues(db, actor, { deleted: true })
    expect(trashed.map((item) => item.id)).toEqual([created.id])

    // The own page still loads.
    const detail = await getIssue(db, { actor, issueId: created.id })
    expect(detail.deletedAt).toBeInstanceOf(Date)

    const deleted = await eventsOf(db, created.id, "issue.deleted")
    expect(deleted).toHaveLength(1)
    // The payload carries no title.
    expect(JSON.parse(deleted[0].payload)).toEqual({})
  })

  test("a double call is a no-op and leaves exactly one event", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Dois cliques",
    })
    const first = await deleteIssue(db, { actor, issueId: created.id })
    const second = await deleteIssue(db, { actor, issueId: created.id })
    expect(first.id).toBe(created.id)
    expect(second.id).toBe(created.id)
    const after = await issueRow(db, created.id)
    const deleted = await eventsOf(db, created.id, "issue.deleted")
    expect(deleted).toHaveLength(1)
    expect(after.deletedAt?.getTime()).toBe(deleted[0].createdAt.getTime())
  })

  test("concurrent deletes race the claim and record one event", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Corrida" })
    const results = await Promise.allSettled([
      deleteIssue(db, { actor, issueId: created.id }),
      deleteIssue(db, { actor, issueId: created.id }),
    ])
    expect(results.every((entry) => entry.status === "fulfilled")).toBe(true)
    const after = await issueRow(db, created.id)
    expect(after.deletedAt).toBeInstanceOf(Date)
    expect(await eventsOf(db, created.id, "issue.deleted")).toHaveLength(1)
  })

  test("restore brings the issue back and a double restore is a no-op", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Restaurar" })
    await deleteIssue(db, { actor, issueId: created.id })
    await restoreIssue(db, { actor, issueId: created.id })

    const row = await issueRow(db, created.id)
    expect(row.deletedAt).toBeNull()
    expect(row.deletedByUserId).toBeNull()
    expect((await listIssues(db, actor)).map((item) => item.id)).toEqual([
      created.id,
    ])
    expect(await eventsOf(db, created.id, "issue.restored")).toHaveLength(1)

    // Restoring again writes nothing.
    await restoreIssue(db, { actor, issueId: created.id })
    expect(await eventsOf(db, created.id, "issue.restored")).toHaveLength(1)
    expect(await eventsOf(db, created.id, "issue.deleted")).toHaveLength(1)
  })

  test("a member of another workspace cannot trash", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Outro ws" })
    const other = await seedOwner(db)
    await expect(
      deleteIssue(db, { actor: other.actor, issueId: created.id }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    expect((await issueRow(db, created.id)).deletedAt).toBeNull()
  })
})

describe("writes on a trashed issue", () => {
  const KEY = "errors.issue.deleted"

  async function seeded() {
    const { db, actor, teamId, ...rest } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Alvo" })
    const second = await createIssue(db, { actor, teamId, title: "Parceira" })
    await deleteIssue(db, { actor, issueId: created.id })
    return { ...rest, created, db, second, teamId, actor }
  }

  test("property writes are refused with errors.issue.deleted", async () => {
    const { actor, created, db } = await seeded()
    const refused = async (write: Promise<unknown>) =>
      expect(write).rejects.toMatchObject({ key: KEY })
    await refused(
      updateIssueStatus(db, {
        actor,
        issueId: created.id,
        status: "done",
      }),
    )
    await refused(
      updateIssueContent(db, {
        actor,
        issueId: created.id,
        title: "Novo título",
      }),
    )
    await refused(
      assignIssue(db, {
        actor,
        assigneeUserId: actor.userId,
        issueId: created.id,
      }),
    )
    // The row is untouched by the refusals.
    expect((await issueRow(db, created.id)).deletedAt).toBeInstanceOf(Date)
  })

  test("comments, relations, cycle, labels, project and parent are refused", async () => {
    const { actor, created, db, second, teamId } = await seeded()
    const label = await createLabel(db, { actor, name: "Tag" })
    const project = await createProject(db, {
      actor,
      name: "Projeto da lixeira",
      primaryTeamId: teamId,
    })
    const milestone = await createMilestone(db, {
      actor,
      name: "Fase",
      projectId: project.id,
    })
    const cycle = await createCycle(db, { actor, teamId })
    const refused = async (write: Promise<unknown>) =>
      expect(write).rejects.toMatchObject({ key: KEY })

    await refused(addComment(db, { actor, body: "Oi", issueId: created.id }))
    await refused(
      addIssueRelation(db, {
        actor,
        issueId: created.id,
        relatedIssueId: second.id,
        type: "related",
      }),
    )
    await refused(
      addIssueRelation(db, {
        actor,
        issueId: second.id,
        relatedIssueId: created.id,
        type: "related",
      }),
    )
    await refused(
      setIssueCycle(db, { actor, cycleId: cycle.id, issueId: created.id }),
    )
    await refused(
      setIssueLabels(db, {
        actor,
        issueId: created.id,
        labelIds: [label.id],
      }),
    )
    await refused(
      setIssueProject(db, {
        actor,
        issueId: created.id,
        projectId: project.id,
      }),
    )
    await refused(
      setIssueMilestone(db, {
        actor,
        issueId: created.id,
        milestoneId: milestone.id,
      }),
    )
    await refused(
      setIssueParent(db, {
        actor,
        issueId: created.id,
        parentId: second.id,
      }),
    )
  })

  test("removing a relation that touches a trashed issue is refused and the row stays", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const first = await createIssue(db, { actor, teamId, title: "Uma" })
    const other = await createIssue(db, { actor, teamId, title: "Duas" })
    // A relation created before the trash must survive it untouched.
    const related = await addIssueRelation(db, {
      actor,
      issueId: first.id,
      relatedIssueId: other.id,
      type: "related",
    })
    await deleteIssue(db, { actor, issueId: other.id })
    await expect(
      removeIssueRelation(db, { actor, relationId: related.id }),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    // The read drops the trashed end; the row itself stays, and comes back
    // with the restore.
    expect(
      (await loadRelationsForIssue(db, actor.workspaceId, first.id)).length,
    ).toBe(0)
    const [row] = await db
      .select({ id: issueRelation.id })
      .from(issueRelation)
      .where(eq(issueRelation.id, related.id))
    expect(row).toMatchObject({ id: related.id })
  })

  test("a trashed issue cannot be the parent of a new or existing issue", async () => {
    const { actor, created, db, teamId } = await seeded()
    await expect(
      createIssue(db, {
        actor,
        parentId: created.id,
        teamId,
        title: "Sub na lixeira",
      }),
    ).rejects.toMatchObject({ key: KEY })
    const child = await createIssue(db, { actor, teamId, title: "Filha" })
    await expect(
      setIssueParent(db, {
        actor,
        issueId: child.id,
        parentId: created.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
  })

  test("an archived issue keeps accepting writes", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Arq" })
    await archiveIssue(db, { actor, issueId: created.id })
    await expect(
      updateIssueStatus(db, {
        actor,
        issueId: created.id,
        status: "done",
      }),
    ).resolves.toMatchObject({ status: "done" })
  })
})

describe("trashed issues absent from reads", () => {
  test("project counts, milestone counts and cycle aggregates drop the issue", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const project = await createProject(db, {
      actor,
      name: "Projeto",
      primaryTeamId: teamId,
    })
    const milestone = await createMilestone(db, {
      actor,
      name: "Fase",
      projectId: project.id,
    })
    const cycle = await createCycle(db, { actor, teamId })
    const created = await createIssue(db, { actor, teamId, title: "Contada" })
    await setIssueProject(db, {
      actor,
      issueId: created.id,
      projectId: project.id,
    })
    await setIssueMilestone(db, {
      actor,
      issueId: created.id,
      milestoneId: milestone.id,
    })
    await setIssueCycle(db, {
      actor,
      cycleId: cycle.id,
      issueId: created.id,
    })
    await updateIssueStatus(db, {
      actor,
      issueId: created.id,
      status: "done",
    })

    const before = await listProjects(db, actor)
    expect(before.find((row) => row.id === project.id)).toMatchObject({
      completedIssues: 1,
      totalIssues: 1,
    })
    expect(
      (await listMilestones(db, { actor, projectId: project.id }))[0],
    ).toMatchObject({ doneCount: 1, totalCount: 1 })
    expect(await listCycles(db, { actor, teamId })).toMatchObject([
      { done: 1, scope: 1, totalIssues: 1 },
    ])

    await deleteIssue(db, { actor, issueId: created.id })

    const after = await listProjects(db, actor)
    expect(after.find((row) => row.id === project.id)).toMatchObject({
      completedIssues: 0,
      totalIssues: 0,
    })
    expect(
      (await listMilestones(db, { actor, projectId: project.id }))[0],
    ).toMatchObject({ doneCount: 0, totalCount: 0 })
    expect(await listCycles(db, { actor, teamId })).toMatchObject([
      { done: 0, scope: 0, totalIssues: 0 },
    ])
  })

  test("progress series and cycle burn-up stop counting the trashed issue", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const today = todayIsoDate()
    const project = await createProject(db, {
      actor,
      name: "Projeto série",
      startDate: today,
      primaryTeamId: teamId,
    })
    const cycle = await createCycle(db, {
      actor,
      endDate: today,
      startDate: today,
      teamId,
    })
    const created = await createIssue(db, { actor, teamId, title: "Série" })
    await setIssueProject(db, {
      actor,
      issueId: created.id,
      projectId: project.id,
    })
    await setIssueCycle(db, {
      actor,
      cycleId: cycle.id,
      issueId: created.id,
    })
    await updateIssueStatus(db, {
      actor,
      issueId: created.id,
      status: "done",
    })

    const lastOf = (
      points: { completed: number | null; scope: number | null }[],
    ) => {
      for (let index = points.length - 1; index >= 0; index -= 1) {
        const point = points[index]
        if (point.scope !== null) return point
      }
      throw new Error("no elapsed point")
    }
    const projectSeries = await projectProgressSeries(db, actor, {
      projectId: project.id,
      today,
    })
    expect(lastOf(projectSeries.points)).toMatchObject({
      completed: 1,
      scope: 1,
    })
    const burnup = await cycleBurnup(db, actor, {
      cycleId: cycle.id,
      today,
    })
    expect(lastOf(burnup.points)).toMatchObject({ completed: 1, scope: 1 })

    await deleteIssue(db, { actor, issueId: created.id })

    const afterProject = await projectProgressSeries(db, actor, {
      projectId: project.id,
      today,
    })
    expect(lastOf(afterProject.points)).toMatchObject({
      completed: 0,
      scope: 0,
    })
    const afterBurnup = await cycleBurnup(db, actor, {
      cycleId: cycle.id,
      today,
    })
    expect(lastOf(afterBurnup.points)).toMatchObject({ completed: 0, scope: 0 })
  })

  test("cycle rollover does not move a trashed issue", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const cycle = await createCycle(db, { actor, teamId })
    const next = await createCycle(db, {
      actor,
      endDate: "2030-01-14",
      startDate: "2030-01-07",
      teamId,
    })
    const created = await createIssue(db, { actor, teamId, title: "Rolagem" })
    await setIssueCycle(db, {
      actor,
      cycleId: cycle.id,
      issueId: created.id,
    })
    await deleteIssue(db, { actor, issueId: created.id })

    const result = await completeCycle(db, {
      actor,
      cycleId: cycle.id,
      rollover: next.id,
    })
    expect(result.rolledOver).toBe(0)
    const [row] = await db
      .select({ cycleId: issueTable.cycleId })
      .from(issueTable)
      .where(eq(issueTable.id, created.id))
    expect(row.cycleId).toBe(cycle.id)
  })

  test("sub-issue counts, open blockers and the relations list drop the trashed issue", async () => {
    const { actor, db, teamId } = await freshWorkspace()
    const parent = await createIssue(db, {
      actor,
      teamId,
      title: "Pai",
    })
    const child = await createIssue(db, {
      actor,
      parentId: parent.id,
      teamId,
      title: "Filha",
    })
    const blocker = await createIssue(db, {
      actor,
      teamId,
      title: "Bloqueia",
    })
    const blocked = await createIssue(db, {
      actor,
      teamId,
      title: "Bloqueada",
    })
    await addIssueRelation(db, {
      actor,
      issueId: blocker.id,
      relatedIssueId: blocked.id,
      type: "blocks",
    })

    const before = (await listIssues(db, actor)).find(
      (row) => row.id === parent.id,
    )
    expect(before).toMatchObject({
      blockedByCount: 0,
      subIssueCount: 1,
    })
    const blockedBefore = (await listIssues(db, actor)).find(
      (row) => row.id === blocked.id,
    )
    expect(blockedBefore).toMatchObject({ blockedByCount: 1, blocking: false })
    expect(
      await loadRelationsForIssue(db, actor.workspaceId, blocker.id),
    ).toMatchObject([{ issue: { id: blocked.id } }])

    await deleteIssue(db, { actor, issueId: child.id })
    await deleteIssue(db, { actor, issueId: blocker.id })

    const after = (await listIssues(db, actor)).find(
      (row) => row.id === parent.id,
    )
    expect(after).toMatchObject({ subIssueCount: 0, subIssueDoneCount: 0 })
    const blockedAfter = (await listIssues(db, actor)).find(
      (row) => row.id === blocked.id,
    )
    expect(blockedAfter).toMatchObject({ blockedByCount: 0 })
    const parentDetail = await getIssue(db, { actor, issueId: parent.id })
    expect(parentDetail.subIssues).toEqual([])
    expect(
      await loadRelationsForIssue(db, actor.workspaceId, blocked.id),
    ).toEqual([])
  })

  test("the inbox, notifications and my activity hide the trashed issue", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    const created = await createIssue(db, {
      actor,
      assigneeUserId: member.userId,
      teamId,
      title: "Secreta",
    })

    // The inbox names the issue while it is alive.
    const inboxBefore = await listInbox(db, actor)
    expect(
      inboxBefore.find((row) => row.issueId === created.id)?.issueTitle,
    ).toBe("Secreta")
    const notificationsBefore = await listNotifications(db, member.actor)
    expect(
      notificationsBefore.items.some((row) => row.issue?.title === "Secreta"),
    ).toBe(true)
    const activityBefore = await listMyActivity(db, actor)
    expect(activityBefore.some((row) => row.issue.id === created.id)).toBe(true)

    await deleteIssue(db, { actor, issueId: created.id })

    // The inbox keeps the event but hides the title.
    const inboxAfter = await listInbox(db, actor)
    const inboxRow = inboxAfter.find((row) => row.issueId === created.id)
    expect(inboxRow?.issueTitle).toBeNull()
    // The notification keeps the event but the issue reference is gone.
    const notificationsAfter = await listNotifications(db, member.actor)
    expect(notificationsAfter.items.every((row) => row.issue === null)).toBe(
      true,
    )
    // My activity drops the issue entirely.
    expect(await listMyActivity(db, actor)).toEqual([])
  })
})

describe("archiveIssue / unarchiveIssue", () => {
  test("archiving hides the issue by default and `archived: true` brings it back", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Arquivo" })
    await archiveIssue(db, { actor, issueId: created.id })

    const row = await issueRow(db, created.id)
    expect(row.archivedAt).toBeInstanceOf(Date)
    expect(await listIssues(db, actor)).toEqual([])
    expect(await listIssues(db, actor, { archived: true })).toMatchObject([
      { id: created.id },
    ])
    expect(await searchIssues(db, searchEnv, actor, "Arquivo")).toEqual([])
    expect(await eventsOf(db, created.id, "issue.archived")).toHaveLength(1)
    expect(
      JSON.parse((await eventsOf(db, created.id, "issue.archived"))[0].payload),
    ).toEqual({})

    // Archived work still counts: the project keeps the issue.
    const project = await createProject(db, {
      actor,
      name: "Projeto arquivo",
      primaryTeamId: teamId,
    })
    await setIssueProject(db, {
      actor,
      issueId: created.id,
      projectId: project.id,
    })
    const projects = await listProjects(db, actor)
    expect(projects.find((item) => item.id === project.id)).toMatchObject({
      totalIssues: 1,
    })
  })

  test("archiving a trashed issue is refused and the trash wins", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Ambas" })
    await archiveIssue(db, { actor, issueId: created.id })
    await deleteIssue(db, { actor, issueId: created.id })

    // Only the trash sees it; `archived: true` (without the trash) does not.
    expect(
      (await listIssues(db, actor, { deleted: true })).map((row) => row.id),
    ).toEqual([created.id])
    expect(await listIssues(db, actor, { archived: true })).toEqual([])
    // Archiving the trashed row is a write and is refused.
    const archivedEvent = await eventsOf(db, created.id, "issue.archived")
    expect(archivedEvent).toHaveLength(1)
    await expect(
      archiveIssue(db, { actor, issueId: created.id }),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    expect(await eventsOf(db, created.id, "issue.archived")).toHaveLength(1)

    // Restore lands it back in the archive pool, hidden by default.
    await restoreIssue(db, { actor, issueId: created.id })
    expect(await listIssues(db, actor)).toEqual([])
    expect(
      (await listIssues(db, actor, { archived: true })).map((row) => row.id),
    ).toEqual([created.id])
  })

  test("unarchive is a no-op twice and restores the default visibility", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Desarq" })
    await archiveIssue(db, { actor, issueId: created.id })
    await unarchiveIssue(db, { actor, issueId: created.id })
    await unarchiveIssue(db, { actor, issueId: created.id })

    expect((await issueRow(db, created.id)).archivedAt).toBeNull()
    expect((await listIssues(db, actor)).map((row) => row.id)).toEqual([
      created.id,
    ])
    expect(await eventsOf(db, created.id, "issue.unarchived")).toHaveLength(1)
  })

  test("a double archive is a no-op and leaves exactly one event", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Uma vez" })
    await archiveIssue(db, { actor, issueId: created.id })
    await archiveIssue(db, { actor, issueId: created.id })
    expect(await eventsOf(db, created.id, "issue.archived")).toHaveLength(1)
  })

  test("removing a member does not unassign a trashed issue", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    const created = await createIssue(db, {
      actor,
      assigneeUserId: member.userId,
      teamId,
      title: "Sem dono",
    })
    await deleteIssue(db, { actor, issueId: created.id })
    await removeMember(db, {
      actor,
      userId: member.userId,
    })
    const detail = await getIssue(db, { actor, issueId: created.id })
    expect(detail.assigneeUserId).toBe(member.userId)
  })
})

describe("write races: the trash lands between the read and the batch", () => {
  const KEY = "errors.issue.deleted"
  const trashBetween = (
    db: AppDatabase,
    actor: Parameters<typeof deleteIssue>[1]["actor"],
    issueId: string,
  ) => beforeFirstBatch(db, () => deleteIssue(db, { actor, issueId }).then())

  test("F1: archive and unarchive refuse a concurrent trash and write nothing", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Corrida" })
    await expect(
      archiveIssue(trashBetween(db, actor, created.id), {
        actor,
        issueId: created.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    const afterArchive = await issueRow(db, created.id)
    expect(afterArchive.deletedAt).toBeInstanceOf(Date)
    expect(afterArchive.archivedAt).toBeNull()
    expect(await eventsOf(db, created.id, "issue.archived")).toHaveLength(0)

    // Same race on the unarchive direction of an archived row.
    const second = await createIssue(db, { actor, teamId, title: "Corrida 2" })
    await archiveIssue(db, { actor, issueId: second.id })
    await expect(
      unarchiveIssue(trashBetween(db, actor, second.id), {
        actor,
        issueId: second.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    const afterUnarchive = await issueRow(db, second.id)
    expect(afterUnarchive.deletedAt).toBeInstanceOf(Date)
    expect(afterUnarchive.archivedAt).toBeInstanceOf(Date)
    expect(await eventsOf(db, second.id, "issue.unarchived")).toHaveLength(0)
  })

  test("F2: a concurrent trash refuses the comment before any insert", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Comentada" })
    await expect(
      addComment(trashBetween(db, actor, created.id), {
        actor,
        body: "depois da lixeira",
        issueId: created.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    expect(await listComments(db, { actor, issueId: created.id })).toEqual([])
    expect(await eventsOf(db, created.id, "issue.commented")).toHaveLength(0)
  })

  test("comment edit and delete are refused on a trashed issue, also mid-write", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, { actor, teamId, title: "Fio" })
    const first = await addComment(db, {
      actor,
      body: "primeiro",
      issueId: created.id,
    })
    const second = await addComment(db, {
      actor,
      body: "segundo",
      issueId: created.id,
    })
    // Trashed between the checks and the batch: nothing lands.
    await expect(
      editComment(trashBetween(db, actor, created.id), {
        actor,
        body: "editado depois da lixeira",
        commentId: first.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    await restoreIssue(db, { actor, issueId: created.id })
    await expect(
      deleteComment(trashBetween(db, actor, created.id), {
        actor,
        commentId: second.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    // Already trashed: refused up front.
    await expect(
      editComment(db, { actor, body: "outra", commentId: first.id }),
    ).rejects.toMatchObject({ key: KEY })
    await expect(
      deleteComment(db, { actor, commentId: first.id }),
    ).rejects.toMatchObject({ key: KEY })
    await restoreIssue(db, { actor, issueId: created.id })
    const bodies = (await listComments(db, { actor, issueId: created.id })).map(
      (row) => [row.body, row.deletedAt, row.updatedAt],
    )
    expect(bodies).toEqual([
      ["primeiro", null, null],
      ["segundo", null, null],
    ])
    expect(await eventsOf(db, created.id, "comment.updated")).toHaveLength(0)
    expect(await eventsOf(db, created.id, "comment.deleted")).toHaveLength(0)
  })

  test("F3: a concurrent trash refuses the label replace and writes nothing", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Etiquetada",
    })
    const label = await createLabel(db, { actor, name: "Nova tag" })
    await expect(
      setIssueLabels(trashBetween(db, actor, created.id), {
        actor,
        issueId: created.id,
        labelIds: [label.id],
      }),
    ).rejects.toMatchObject({ key: KEY })
    const rows = await db
      .select({ labelId: issueLabel.labelId })
      .from(issueLabel)
      .where(eq(issueLabel.issueId, created.id))
    expect(rows).toHaveLength(0)
    expect(await eventsOf(db, created.id, "issue.labels_changed")).toHaveLength(
      0,
    )
  })

  test("F4: a concurrent trash refuses the relation add, the row and the duplicate cancel", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const target = await createIssue(db, { actor, teamId, title: "Alvo" })
    const other = await createIssue(db, { actor, teamId, title: "Outra" })
    await expect(
      addIssueRelation(trashBetween(db, actor, target.id), {
        actor,
        issueId: target.id,
        relatedIssueId: other.id,
        type: "duplicate",
      }),
    ).rejects.toMatchObject({ key: KEY })
    const relations = await db
      .select({ id: issueRelation.id })
      .from(issueRelation)
      .where(
        and(
          eq(issueRelation.workspaceId, actor.workspaceId),
          eq(issueRelation.relatedIssueId, other.id),
        ),
      )
    expect(relations).toHaveLength(0)
    const row = (
      await db.select().from(issueTable).where(eq(issueTable.id, target.id))
    )[0]
    expect(row.status).toBe("todo")
    expect(await eventsOf(db, target.id, "issue.relation_added")).toHaveLength(
      0,
    )
    expect(await eventsOf(db, target.id, "issue.status_changed")).toHaveLength(
      0,
    )
  })

  test("F4: a concurrent trash keeps the relation row (remove refused)", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const first = await createIssue(db, { actor, teamId, title: "Uma" })
    const other = await createIssue(db, { actor, teamId, title: "Duas" })
    const relation = await addIssueRelation(db, {
      actor,
      issueId: first.id,
      relatedIssueId: other.id,
      type: "related",
    })
    await expect(
      removeIssueRelation(trashBetween(db, actor, first.id), {
        actor,
        relationId: relation.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
    const rows = await db
      .select({ id: issueRelation.id })
      .from(issueRelation)
      .where(eq(issueRelation.id, relation.id))
    expect(rows).toHaveLength(1)
  })

  test("F9: a concurrent trash refuses the child create with the fresh key", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const parent = await createIssue(db, { actor, teamId, title: "Pai" })
    await expect(
      createIssue(trashBetween(db, actor, parent.id), {
        actor,
        parentId: parent.id,
        teamId,
        title: "Filha corrida",
      }),
    ).rejects.toMatchObject({ key: KEY })
    const children = await db
      .select({ id: issueTable.id })
      .from(issueTable)
      .where(eq(issueTable.parentId, parent.id))
    expect(children).toHaveLength(0)
  })

  test("F10: a concurrent trash names errors.issue.deleted in the cycle and milestone retries", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const cycle = await createCycle(db, {
      actor,
      startDate: "2026-10-03",
      endDate: "2026-10-10",
      teamId,
    })
    const cycled = await createIssue(db, { actor, teamId, title: "No ciclo" })
    await expect(
      setIssueCycle(trashBetween(db, actor, cycled.id), {
        actor,
        cycleId: cycle.id,
        issueId: cycled.id,
      }),
    ).rejects.toMatchObject({ key: KEY })

    const project = await createProject(db, {
      actor,
      name: "p",
      primaryTeamId: teamId,
    })
    const milestoned = await createIssue(db, {
      actor,
      projectId: project.id,
      teamId,
      title: "Na fase",
    })
    const milestone = await createMilestone(db, {
      actor,
      name: "m",
      projectId: project.id,
    })
    await expect(
      setIssueMilestone(trashBetween(db, actor, milestoned.id), {
        actor,
        issueId: milestoned.id,
        milestoneId: milestone.id,
      }),
    ).rejects.toMatchObject({ key: KEY })
  })
})

describe("trashed issue reads stay hidden", () => {
  const TITLE = "private trashed title"

  test("F5: a trashed parent is absent from the child detail and the list", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const parent = await createIssue(db, { actor, teamId, title: TITLE })
    const child = await createIssue(db, {
      actor,
      parentId: parent.id,
      teamId,
      title: "Filha viva",
    })
    await deleteIssue(db, { actor, issueId: parent.id })

    const detail = await getIssue(db, { actor, issueId: child.id })
    expect(detail.parent).toBeNull()
    const rows = await listIssues(db, actor, { showSubIssues: true })
    expect(rows.find((row) => row.id === child.id)?.parentKey).toBeNull()
  })

  test("F6: artifact links resolve a trashed issue as the missing target", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const target = await createIssue(db, { actor, teamId, title: TITLE })
    const doc = await createArtifact(db, actor, {
      bodyMarkdown: "body",
      kind: "spec",
      links: [{ target: { id: target.id, type: "issue" } }],
      title: "doc",
    })
    await deleteIssue(db, { actor, issueId: target.id })

    const detail = await getArtifact(db, actor, doc.id)
    const link = detail.links.find((item) => item.targetId === target.id)
    expect(link).toMatchObject({ missing: true, title: "" })
    expect(JSON.stringify(detail.links)).not.toContain(TITLE)
  })

  test("F7: /activity keeps the events and actors but hides the trashed title", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const target = await createIssue(db, { actor, teamId, title: TITLE })
    await deleteIssue(db, { actor, issueId: target.id })

    const { items } = await listWorkspaceActivity(db, actor, {})
    const event = items.find(
      (item) => item.type === "issue.deleted" && item.targetId === target.id,
    )
    expect(event).toMatchObject({
      actor: { id: actor.userId, kind: "human" },
      issueId: target.id,
      targetTitle: null,
    })
    expect(JSON.stringify(items)).not.toContain(TITLE)
  })

  test("F8: the AI context refuses a trashed issue in the builder and the new-run ingress", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const target = await createIssue(db, { actor, teamId, title: TITLE })
    await deleteIssue(db, { actor, issueId: target.id })

    await expect(
      loadRunContext(
        db,
        actor,
        { contextId: target.id, contextType: "issue" },
        searchEnv,
      ),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    await expect(
      startAgentRun(db, actor, {
        contextId: target.id,
        contextType: "issue",
        model: "m",
        prompt: "x",
        provider: "p",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    const runs = await db
      .select({ id: agentRun.id })
      .from(agentRun)
      .where(eq(agentRun.workspaceId, actor.workspaceId))
    expect(runs).toHaveLength(0)
  })
})

describe("agent-run ingress against a trashed or absent context", () => {
  const KEY = "errors.issue.deleted"
  const NOT_FOUND = "errors.agentRun.contextNotFound"
  const trashBetween = (
    db: AppDatabase,
    actor: Parameters<typeof deleteIssue>[1]["actor"],
    issueId: string,
  ) => beforeFirstBatch(db, () => deleteIssue(db, { actor, issueId }).then())

  async function runFixture(): Promise<{
    db: AppDatabase
    actor: Parameters<typeof deleteIssue>[1]["actor"]
    target: { id: string }
    versionId: string
  }> {
    const { db, actor, teamId } = await freshWorkspace()
    const target = await createIssue(db, {
      actor,
      teamId,
      title: "Run context",
    })
    const skill = await createSkill(db, actor, {
      bodyMarkdown: "body",
      description: "",
      name: "S1",
      scope: "personal",
    })
    const [version] = await db
      .select({ id: skillVersion.id })
      .from(skillVersion)
      .where(eq(skillVersion.skillId, skill.id))
    return {
      actor,
      db,
      target: { id: target.id },
      versionId: version.id,
    }
  }

  test("R1: a concurrent trash refuses the run and the skill rows without a limit", async () => {
    const { db, actor, target, versionId } = await runFixture()
    await expect(
      startAgentRun(trashBetween(db, actor, target.id), actor, {
        contextId: target.id,
        contextType: "issue",
        model: "m",
        prompt: "x",
        provider: "p",
        skillVersionIds: [versionId],
      }),
    ).rejects.toMatchObject({ key: KEY })
    expect(
      await db.select({ runId: agentRunSkill.runId }).from(agentRunSkill),
    ).toEqual([])
    expect(await db.select({ id: agentRun.id }).from(agentRun)).toEqual([])
  })

  test("R1: a concurrent trash refuses the run and the skill rows with the hourly limit", async () => {
    const { db, actor, target, versionId } = await runFixture()
    await expect(
      startAgentRun(trashBetween(db, actor, target.id), actor, {
        contextId: target.id,
        contextType: "issue",
        maxRunsPerHour: 10,
        model: "m",
        prompt: "x",
        provider: "p",
        skillVersionIds: [versionId],
      }),
    ).rejects.toMatchObject({ key: KEY })
    expect(
      await db.select({ runId: agentRunSkill.runId }).from(agentRunSkill),
    ).toEqual([])
    expect(await db.select({ id: agentRun.id }).from(agentRun)).toEqual([])
  })

  test("R2: a missing or foreign issue context keeps the contextNotFound key, trashed keeps errors.issue.deleted", async () => {
    const { db, actor, teamId } = await freshWorkspace()
    const other = await seedOwner(db)
    const foreign = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "foreign",
    })
    await expect(
      startAgentRun(db, actor, {
        contextId: "missing",
        contextType: "issue",
        model: "m",
        prompt: "x",
        provider: "p",
      }),
    ).rejects.toMatchObject({ key: NOT_FOUND })
    await expect(
      startAgentRun(db, actor, {
        contextId: foreign.id,
        contextType: "issue",
        model: "m",
        prompt: "x",
        provider: "p",
      }),
    ).rejects.toMatchObject({ key: NOT_FOUND })
    const target = await createIssue(db, {
      actor,
      teamId,
      title: "trashed ctx",
    })
    await deleteIssue(db, { actor, issueId: target.id })
    await expect(
      startAgentRun(db, actor, {
        contextId: target.id,
        contextType: "issue",
        model: "m",
        prompt: "x",
        provider: "p",
      }),
    ).rejects.toMatchObject({ key: KEY })
    expect(await db.select({ id: agentRun.id }).from(agentRun)).toEqual([])
  })
})
