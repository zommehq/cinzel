import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  archiveIssue,
  createIssue,
  deleteIssue,
  restoreIssue,
} from "@/server/commands/issue"
import {
  archiveProject,
  createProject,
  getProject,
  listProjects,
  restoreProject,
  trashProject,
  unarchiveProject,
} from "@/server/commands/project"
import {
  activityEvent,
  issue,
  project,
  workspaceMembership,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const p = await createProject(db, { actor: owner.actor, name: "Lifecycle" })
  return { db, ...owner, projectId: p.id }
}
const actions = [archiveProject, unarchiveProject, trashProject, restoreProject]

describe("project lifecycle", () => {
  test("persisted member and agent/key member cannot run any action, even with a forged owner role", async () => {
    const f = await fixture()
    const member = await seedMember(f.db, {
      workspaceId: f.workspaceId,
      role: "member",
    })
    for (const kind of ["human", "ai_agent"] as const) {
      for (const action of actions) {
        await expect(
          action(f.db, {
            ...f,
            actor: {
              ...member.actor,
              role: "owner",
              kind,
              credentialId: kind === "ai_agent" ? "key" : undefined,
            },
            expectedIssueCount: 0,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" })
      }
    }
  })
  test.each(actions)(
    "demotion inside batch refuses %s without an event",
    async (action) => {
      const f = await fixture()
      await archiveProject(f.db, f)
      if (action === restoreProject)
        await trashProject(f.db, { ...f, expectedIssueCount: 0 })
      if (action === archiveProject) await unarchiveProject(f.db, f)
      const before = await f.db.select().from(activityEvent)
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .update(workspaceMembership)
          .set({ role: "member" })
          .where(
            and(
              eq(workspaceMembership.workspaceId, f.workspaceId),
              eq(workspaceMembership.userId, f.userId),
            ),
          )
      })
      await expect(
        action(raced, { ...f, expectedIssueCount: 0 }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" })
      expect(await f.db.select().from(activityEvent)).toEqual(before)
    },
  )
  test("trash requires archive and exact live issue count without any writes", async () => {
    const f = await fixture()
    await createIssue(f.db, { ...f, title: "Alive" })
    const before = await f.db.select().from(activityEvent)
    await expect(
      trashProject(f.db, { ...f, expectedIssueCount: 1 }),
    ).rejects.toThrow("errors.project.notArchived")
    expect(await f.db.select().from(activityEvent)).toEqual(before)
    await archiveProject(f.db, f)
    const archived = await f.db.select().from(activityEvent)
    await expect(
      trashProject(f.db, { ...f, expectedIssueCount: 0 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "errors.project.issueCountChanged",
    })
    expect(await f.db.select().from(activityEvent)).toEqual(archived)
  })
  test("trash and restore include archived issues, preserve earlier trash, refuse independent restore", async () => {
    const f = await fixture()
    const live = await createIssue(f.db, { ...f, title: "Live" })
    const archived = await createIssue(f.db, { ...f, title: "Archived" })
    const prior = await createIssue(f.db, { ...f, title: "Earlier trash" })
    await archiveIssue(f.db, { ...f, issueId: archived.id })
    const priorActor = await seedMember(f.db, {
      workspaceId: f.workspaceId,
      role: "member",
    })
    await deleteIssue(f.db, {
      ...f,
      actor: priorActor.actor,
      issueId: prior.id,
      now: new Date(1000),
    })
    await archiveProject(f.db, f)
    expect((await getProject(f.db, f)).liveIssueCount).toBe(2)
    await trashProject(f.db, {
      ...f,
      expectedIssueCount: 2,
      now: new Date(2000),
    })
    await expect(
      restoreIssue(f.db, { ...f, issueId: live.id }),
    ).rejects.toThrow("errors.issue.projectDeleted")
    const rows = await f.db.select().from(issue)
    expect(rows.find((r) => r.id === prior.id)?.deletedByUserId).toBe(
      priorActor.userId,
    )
    expect(rows.find((r) => r.id === prior.id)?.deletedAt).toEqual(
      new Date(1000),
    )
    expect(rows.find((r) => r.id === archived.id)?.deletedAt).toEqual(
      new Date(2000),
    )
    await restoreProject(f.db, f)
    expect((await getProject(f.db, f)).archivedAt).not.toBeNull()
    const after = await f.db.select().from(issue)
    expect(after.find((r) => r.id === prior.id)?.deletedByUserId).toBe(
      priorActor.userId,
    )
    expect(after.find((r) => r.id === prior.id)?.deletedAt).toEqual(
      new Date(1000),
    )
    expect(after.find((r) => r.id === archived.id)).toMatchObject({
      deletedAt: null,
    })
    expect(after.find((r) => r.id === archived.id)?.archivedAt).not.toBeNull()
    await expect(
      restoreIssue(f.db, { ...f, issueId: live.id }),
    ).resolves.toEqual({ id: live.id })
    expect(
      await f.db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.restored")),
    ).toHaveLength(2)
  })
  test.each(actions)(
    "concurrent attempts and double click leave one event for %s",
    async (action) => {
      const f = await fixture()
      if (action !== archiveProject) await archiveProject(f.db, f)
      if (action === restoreProject)
        await trashProject(f.db, { ...f, expectedIssueCount: 0 })
      const input = { ...f, expectedIssueCount: 0 }
      const raced = beforeFirstBatch(f.db, async () => {
        await action(f.db, input)
      })
      await action(raced, input)
      await action(f.db, input)
      const type =
        action === archiveProject
          ? "project.archived"
          : action === unarchiveProject
            ? "project.unarchived"
            : action === trashProject
              ? "project.deleted"
              : "project.restored"
      expect(
        await f.db
          .select()
          .from(activityEvent)
          .where(eq(activityEvent.type, type)),
      ).toHaveLength(1)
    },
  )
  test.each(actions)(
    "foreign workspace matches missing project for %s",
    async (action) => {
      const f = await fixture()
      const other = await seedOwner(f.db)
      for (const projectId of [f.projectId, "missing"])
        await expect(
          action(f.db, {
            actor: other.actor,
            projectId,
            expectedIssueCount: 0,
          }),
        ).rejects.toThrow("errors.project.notFound")
    },
  )
  test("lists default, archived and trash separately; direct detail stays available", async () => {
    const f = await fixture()
    await archiveProject(f.db, f)
    expect(await listProjects(f.db, f.actor)).toHaveLength(0)
    expect(
      await listProjects(f.db, f.actor, { includeArchived: true }),
    ).toHaveLength(1)
    await trashProject(f.db, { ...f, expectedIssueCount: 0 })
    expect(
      await listProjects(f.db, f.actor, { includeArchived: true }),
    ).toHaveLength(0)
    expect(await listProjects(f.db, f.actor, { deleted: true })).toHaveLength(1)
    expect((await getProject(f.db, f)).deletedAt).not.toBeNull()
    expect(await f.db.select().from(project)).toHaveLength(1)
  })
})

test("owner/admin can run all four actions with persisted roles", async () => {
  const f = await fixture()
  const admin = await seedMember(f.db, {
    workspaceId: f.workspaceId,
    role: "admin",
  })
  for (const actor of [f.actor, admin.actor]) {
    await archiveProject(f.db, { ...f, actor })
    await unarchiveProject(f.db, { ...f, actor })
    await archiveProject(f.db, { ...f, actor })
    await trashProject(f.db, { ...f, actor, expectedIssueCount: 0 })
    await restoreProject(f.db, { ...f, actor })
  }
})

test("create winning the read/batch window invalidates the confirmed count without a trash event", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  const raced = beforeFirstBatch(f.db, async () => {
    await createIssue(f.db, { ...f, title: "Concurrent" })
  })
  await expect(
    trashProject(raced, { ...f, expectedIssueCount: 0 }),
  ).rejects.toThrow("errors.project.issueCountChanged")
  expect(
    await f.db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "project.deleted")),
  ).toHaveLength(0)
  expect((await getProject(f.db, f)).deletedAt).toBeNull()
})

test("trash winning the create read/batch window leaves no live issue and consumes no team number", async () => {
  const f = await fixture()
  await archiveProject(f.db, f)
  const raced = beforeFirstBatch(f.db, async () => {
    await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  })
  await expect(
    createIssue(raced, { ...f, title: "Concurrent" }),
  ).rejects.toThrow("errors.project.deleted")
  expect(await f.db.select().from(issue)).toHaveLength(0)
})

test("restoring an old issue loses atomically when its project is concurrently trashed", async () => {
  const f = await fixture()
  const i = await createIssue(f.db, { ...f, title: "Old trash" })
  await deleteIssue(f.db, { ...f, issueId: i.id })
  await archiveProject(f.db, f)
  const raced = beforeFirstBatch(f.db, async () => {
    await trashProject(f.db, { ...f, expectedIssueCount: 0 })
  })
  await expect(restoreIssue(raced, { ...f, issueId: i.id })).rejects.toThrow(
    "errors.issue.projectDeleted",
  )
  expect((await f.db.select().from(issue))[0].deletedAt).not.toBeNull()
})

test("whole trash path has constant SQL statement count for 2 and 1000 issues", async () => {
  const counts: number[] = []
  for (const size of [2, 1000]) {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (q) => queries.push(q) })
    const owner = await seedOwner(db)
    const p = await createProject(db, { actor: owner.actor, name: "Batch" })
    const input = { ...owner, projectId: p.id }
    const sample = await createIssue(db, { ...input, title: "First" })
    const [row] = await db.select().from(issue).where(eq(issue.id, sample.id))
    for (let start = 1; start < size; start += 100)
      await db.insert(issue).values(
        Array.from({ length: Math.min(100, size - start) }, (_, index) => ({
          ...row,
          id: crypto.randomUUID(),
          key: `PLA-${start + index + 1}`,
          number: start + index + 1,
        })),
      )
    await archiveProject(db, input)
    queries.length = 0
    const start = performance.now()
    await trashProject(db, { ...input, expectedIssueCount: size })
    const elapsed = performance.now() - start
    counts.push(queries.length)
    console.info(
      `project lifecycle size=${size} statements=${queries.length} elapsedMs=${elapsed.toFixed(2)}`,
    )
    const deletedAt = (await getProject(db, input)).deletedAt
    if (deletedAt === null) throw new Error("project was not trashed")
    expect(
      await db.select().from(issue).where(eq(issue.deletedAt, deletedAt)),
    ).toHaveLength(size)
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.deleted")),
    ).toHaveLength(size)
  }
  expect(counts[0]).toBe(counts[1])
})
