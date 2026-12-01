import { Buffer } from "node:buffer"
import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  collabDocument,
  initiative,
  project,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { createLocalLibsqlDb } from "@/server/test/local-libsql-db"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import {
  checkpointDescriptionCollab,
  type DescriptionTarget,
  type DescriptionTargetType,
  descriptionTargetWorkspace,
  finalizeDescriptionCollab,
  listDescriptionCollabDescriptions,
  listPendingDescriptionCollab,
  openDescriptionCollab,
} from "./collab-description-target"
import { createInitiative, getInitiative } from "./initiative"
import { createIssue } from "./issue"
import { createProject, getProject, updateProject } from "./project"
import type { AppDatabase } from "./types"

const NOW = new Date("2026-12-01T12:00:00Z")
const LATER = new Date(NOW.getTime() + 1000)
const TYPES: DescriptionTargetType[] = ["project", "initiative"]
/** The cleared shape of `collab_document.pending`, as the sweep compares it. */
const EMPTY_PENDING = '{"contributors":[],"mentions":[]}'
const tableName = (type: DescriptionTargetType) =>
  type === "project" ? "project" : "initiative"
const trail = (type: DescriptionTargetType) =>
  type === "project" ? "project.updated" : "initiative.updated"
const targetOf = (
  id: string,
  type: DescriptionTargetType,
): DescriptionTarget => ({
  id,
  type,
})

interface Fixture {
  checkpoint: (
    target: DescriptionTarget,
    description: string,
    observedDescription?: string,
    actor?: WorkspaceActor,
    extra?: Record<string, unknown>,
  ) => ReturnType<typeof checkpointDescriptionCollab>
  db: AppDatabase
  owner: Awaited<ReturnType<typeof seedOwner>>
  other: { actor: WorkspaceActor; email: string; userId: string }
  target: (type: DescriptionTargetType) => DescriptionTarget
}

async function fixture(
  descriptions: { initiative?: string; project?: string } = {},
): Promise<Fixture> {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const other = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const projectView = await createProject(db, {
    actor: owner.actor,
    description: descriptions.project ?? "base",
    name: "Collab project",
    now: NOW,
  })
  const initiativeView = await createInitiative(db, {
    actor: owner.actor,
    description: descriptions.initiative ?? "base",
    name: "Collab initiative",
    now: NOW,
  })
  return {
    checkpoint: (
      target,
      description,
      observedDescription = "base",
      actor,
      extra,
    ) =>
      checkpointDescriptionCollab(db, actor ?? owner.actor, {
        contributorUserIds: [actor?.userId ?? owner.userId],
        description,
        generation: "generation-1",
        now: LATER,
        observedDescription,
        state: Buffer.from([1, 2]),
        target,
        ...extra,
      }),
    db,
    owner,
    other,
    target: (type) =>
      targetOf(type === "project" ? projectView.id : initiativeView.id, type),
  }
}

/** Every row of every table: any write to the database changes it. */
async function dump(db: AppDatabase) {
  const tables = await db.all<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`,
  )
  const result: Record<string, unknown> = {}
  for (const { name } of tables)
    result[name] = await db.all(
      sql.raw(`select * from "${name}" order by rowid`),
    )
  return result
}
async function rowsOf(db: AppDatabase, name: string) {
  return (await dump(db))[name] as unknown[]
}
async function descriptionOf(db: AppDatabase, target: DescriptionTarget) {
  const table = target.type === "project" ? project : initiative
  const [row] = await db
    .select({ description: table.description })
    .from(table)
    .where(eq(table.id, target.id))
  return row.description
}
async function eventsOf(db: AppDatabase, type: string) {
  return db
    .select()
    .from(activityEvent)
    .where(eq(activityEvent.type, type))
    .orderBy(activityEvent.createdAt, activityEvent.actorUserId)
}
async function setCollabPending(
  db: AppDatabase,
  target: DescriptionTarget,
  pending: string,
) {
  await db
    .update(collabDocument)
    .set({ pending })
    .where(
      sql`${eq(collabDocument.targetType, target.type)} and ${eq(collabDocument.targetId, target.id)}`,
    )
}
async function pendingOf(db: AppDatabase, target: DescriptionTarget) {
  const row = await db.query.collabDocument.findFirst({
    where: sql`${eq(collabDocument.targetType, target.type)} and ${eq(collabDocument.targetId, target.id)}`,
  })
  return row?.pending as string | undefined
}
async function insertInitiative(
  db: AppDatabase,
  input: { description: string; id: string; name: string; workspaceId: string },
) {
  await db.insert(initiative).values({
    createdAt: NOW,
    description: input.description,
    health: "none",
    id: input.id,
    name: input.name,
    ownerUserId: null,
    priority: "none",
    status: "planned",
    targetDate: null,
    updatedAt: NOW,
    workspaceId: input.workspaceId,
  })
}
async function seedUser(
  db: AppDatabase,
  input?: { banned?: boolean; kind?: "agent" | "human" },
) {
  const id = generateId()
  await db.insert(user).values({
    banned: input?.banned ?? false,
    createdAt: NOW,
    email: `u-${id.slice(0, 8)}@cinzel.local`,
    emailVerified: true,
    id,
    kind: input?.kind ?? "human",
    name: "Seed",
    role: "user",
    updatedAt: NOW,
  })
  return id
}
/** A user whose membership row carries `role`, bypassing the role type. */
async function seedMemberWithRole(
  db: AppDatabase,
  input: { role: string; userId: string; workspaceId: string },
) {
  await db.insert(workspaceMembership).values({
    createdAt: NOW,
    email: `raw-${input.userId.slice(0, 8)}@cinzel.local`,
    id: generateId(),
    role: input.role,
    updatedAt: NOW,
    userId: input.userId,
    workspaceId: input.workspaceId,
  })
}

describe("descriptionTargetWorkspace", () => {
  for (const type of TYPES) {
    test(`resolves the workspace of a ${type}`, async () => {
      const f = await fixture()
      expect(await descriptionTargetWorkspace(f.db, f.target(type))).toEqual({
        targetId: f.target(type).id,
        targetType: type,
        workspaceId: f.owner.workspaceId,
      })
    })
  }
  test("answers not found for a missing id and for the wrong type of an existing id", async () => {
    const f = await fixture()
    await expect(
      descriptionTargetWorkspace(
        f.db,
        targetOf(f.target("project").id, "initiative"),
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.initiative.notFound",
    })
    await expect(
      descriptionTargetWorkspace(
        f.db,
        targetOf(f.target("initiative").id, "project"),
      ),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
    await expect(
      descriptionTargetWorkspace(f.db, targetOf("missing", "project")),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
  })
  test("writes nothing", async () => {
    const f = await fixture()
    const before = await dump(f.db)
    await descriptionTargetWorkspace(f.db, f.target("project"))
    expect(await dump(f.db)).toEqual(before)
  })
})

describe("openDescriptionCollab", () => {
  for (const type of TYPES) {
    test(`reads absent, matching and stale caches of a ${type} without writing any table`, async () => {
      const f = await fixture()
      const target = f.target(type)
      let before = await dump(f.db)
      expect(
        await openDescriptionCollab(f.db, f.owner.actor, { target }),
      ).toEqual({
        cache: null,
        description: "base",
        descriptionHash: await contentHash("base"),
        pendingFinalize: false,
        readOnly: false,
        targetId: target.id,
        targetType: type,
        workspaceId: f.owner.workspaceId,
      })
      expect(await dump(f.db)).toEqual(before)
      await f.checkpoint(target, "next")
      before = await dump(f.db)
      const opened = await openDescriptionCollab(f.db, f.owner.actor, {
        target,
      })
      expect(opened.cache).toEqual({
        generation: "generation-1",
        state: Buffer.from([1, 2]),
      })
      expect(opened.description).toBe("next")
      expect(opened.pendingFinalize).toBe(true)
      expect(await dump(f.db)).toEqual(before)
      const table = type === "project" ? project : initiative
      await f.db
        .update(table)
        .set({ description: "external" })
        .where(eq(table.id, target.id))
      before = await dump(f.db)
      expect(
        (await openDescriptionCollab(f.db, f.owner.actor, { target })).cache,
      ).toBeNull()
      expect(await dump(f.db)).toEqual(before)
    })
    test(`refuses a foreign workspace and a missing ${type} the same way`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const other = await seedOwner(f.db)
      await expect(
        openDescriptionCollab(
          f.db,
          { ...f.owner.actor, workspaceId: other.workspaceId },
          { target },
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" })
      await expect(
        openDescriptionCollab(f.db, f.owner.actor, {
          target: targetOf("missing", type),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" })
    })
  }

  test("reports readOnly for a trashed or archived project; an initiative has no such state", async () => {
    const f = await fixture()
    for (const field of ["deletedAt", "archivedAt"] as const) {
      await f.db
        .update(project)
        .set({ archivedAt: null, deletedAt: null, [field]: NOW })
        .where(eq(project.id, f.target("project").id))
      const before = await dump(f.db)
      const opened = await openDescriptionCollab(f.db, f.owner.actor, {
        target: f.target("project"),
      })
      expect(opened.readOnly).toBe(true)
      expect(opened.description).toBe("base")
      expect(await dump(f.db)).toEqual(before)
      void field
    }
    await f.db
      .update(project)
      .set({ archivedAt: null, deletedAt: null })
      .where(eq(project.id, f.target("project").id))
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: f.target("project"),
        })
      ).readOnly,
    ).toBe(false)
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: f.target("initiative"),
        })
      ).readOnly,
    ).toBe(false)
  })

  test("keeps one cache per target type when a project and an initiative share one id", async () => {
    const f = await fixture({ initiative: "other-base", project: "base" })
    const shared = f.target("project").id
    await f.db
      .delete(initiative)
      .where(eq(initiative.id, f.target("initiative").id))
    await insertInitiative(f.db, {
      description: "other-base",
      id: shared,
      name: "Shared id",
      workspaceId: f.owner.workspaceId,
    })
    const projectTarget = targetOf(shared, "project")
    const initiativeTarget = targetOf(shared, "initiative")
    await f.checkpoint(projectTarget, "text", "base", undefined, {
      generation: "gen-project",
      state: Buffer.from([1]),
    })
    await f.checkpoint(
      initiativeTarget,
      "text initiative",
      "other-base",
      undefined,
      {
        generation: "gen-initiative",
        state: Buffer.from([2]),
      },
    )
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: projectTarget,
        })
      ).cache,
    ).toEqual({ generation: "gen-project", state: Buffer.from([1]) })
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: initiativeTarget,
        })
      ).cache,
    ).toEqual({ generation: "gen-initiative", state: Buffer.from([2]) })
    expect(await f.db.select().from(collabDocument)).toHaveLength(2)
    await f.db
      .delete(collabDocument)
      .where(
        sql`${eq(collabDocument.targetType, "project")} and ${eq(collabDocument.targetId, shared)}`,
      )
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: projectTarget,
        })
      ).cache,
    ).toBeNull()
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: initiativeTarget,
        })
      ).cache,
    ).not.toBeNull()
  })

  test("keeps one cache per workspace when the same target id exists in two workspaces", async () => {
    const f = await fixture()
    const second = await seedOwner(f.db)
    const shared = f.target("project").id
    await insertInitiative(f.db, {
      description: "second",
      id: shared,
      name: "Same id, other workspace",
      workspaceId: second.workspaceId,
    })
    const inFirst = targetOf(shared, "project")
    const inSecond = targetOf(shared, "initiative")
    await f.checkpoint(inFirst, "text", "base", undefined, {
      generation: "gen-first",
      state: Buffer.from([1]),
    })
    await checkpointDescriptionCollab(f.db, second.actor, {
      contributorUserIds: [second.userId],
      description: "second text",
      generation: "gen-second",
      now: LATER,
      observedDescription: "second",
      state: Buffer.from([2]),
      target: inSecond,
    })
    expect(
      (await openDescriptionCollab(f.db, f.owner.actor, { target: inFirst }))
        .cache,
    ).toEqual({ generation: "gen-first", state: Buffer.from([1]) })
    expect(
      await openDescriptionCollab(f.db, second.actor, { target: inSecond }),
    ).toMatchObject({
      cache: { generation: "gen-second", state: Buffer.from([2]) },
      workspaceId: second.workspaceId,
    })
  })

  test("treats a pending row of an unreadable shape as empty and still opens", async () => {
    const f = await fixture()
    const projectTarget = f.target("project")
    await f.checkpoint(projectTarget, "next")
    await setCollabPending(f.db, projectTarget, '{"contributors":"broken"}')
    const before = await dump(f.db)
    expect(
      (
        await openDescriptionCollab(f.db, f.owner.actor, {
          target: projectTarget,
        })
      ).pendingFinalize,
    ).toBe(false)
    expect(await dump(f.db)).toEqual(before)
  })
})

describe("checkpointDescriptionCollab", () => {
  for (const type of TYPES) {
    test(`writes trimmed text and the cache of a ${type}, silently`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const before = await dump(f.db)
      expect(await f.checkpoint(target, "  next  ")).toEqual({
        changed: true,
        descriptionHash: await contentHash("next"),
      })
      expect(await descriptionOf(f.db, target)).toBe("next")
      const after = await dump(f.db)
      for (const table of Object.keys(before).filter(
        (name) => ![tableName(type), "collab_document"].includes(name),
      ))
        expect(after[table], table).toEqual(before[table])
      const [stored] = await f.db
        .select()
        .from(type === "project" ? project : initiative)
        .where(eq((type === "project" ? project : initiative).id, target.id))
      expect(stored.updatedAt).toEqual(LATER)
      const cache = await f.db.query.collabDocument.findFirst()
      expect(cache).toMatchObject({
        baseMarkdownHash: await contentHash("next"),
        generation: "generation-1",
        pending: JSON.stringify({
          contributors: [f.owner.userId],
          mentions: [],
        }),
        pendingVersion: 1,
        targetType: type,
        workspaceId: f.owner.workspaceId,
      })
      // The cache always describes the stored Markdown.
      expect(cache?.baseMarkdownHash).toBe(
        await contentHash(await descriptionOf(f.db, target)),
      )
      // Silent: no trail, no inbox row.
      expect(after.activity_event).toEqual(before.activity_event)
      expect(after.notification).toEqual(before.notification)
      expect(await eventsOf(f.db, trail(type))).toHaveLength(0)
    })
    test(`a ${type} checkpoint of unchanged text refreshes the cache only`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const before = await dump(f.db)
      expect(await f.checkpoint(target, "base")).toEqual({
        changed: false,
        descriptionHash: await contentHash("base"),
      })
      const after = await dump(f.db)
      expect(after[tableName(type)]).toEqual(before[tableName(type)])
      expect(after.activity_event).toEqual(before.activity_event)
      expect(
        (await f.db.query.collabDocument.findFirst())?.baseMarkdownHash,
      ).toBe(await contentHash("base"))
    })
    test(`a ${type} checkpoint is visible through the domain read`, async () => {
      const f = await fixture()
      const target = f.target(type)
      await f.checkpoint(target, "written by the hub")
      const view =
        type === "project"
          ? await getProject(f.db, {
              actor: f.owner.actor,
              projectId: target.id,
            })
          : await getInitiative(f.db, {
              actor: f.owner.actor,
              initiativeId: target.id,
            })
      expect(view.description).toBe("written by the hub")
    })
    test(`an overlong ${type} description is refused by the domain policy without writes`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const before = await dump(f.db)
      await expect(
        f.checkpoint(target, "x".repeat(20_001)),
      ).rejects.toMatchObject({
        code: "VALIDATION",
        key:
          type === "project"
            ? "errors.project.descriptionTooLong"
            : "errors.initiative.descriptionTooLong",
      })
      expect(await dump(f.db)).toEqual(before)
      expect(await f.checkpoint(target, "x".repeat(20_000))).toEqual({
        changed: true,
        descriptionHash: await contentHash("x".repeat(20_000)),
      })
    })
    test(`a ${type} checkpoint stores the domain's own normalized text`, async () => {
      const f = await fixture()
      const target = f.target(type)
      expect(await f.checkpoint(target, "  paced  \n")).toEqual({
        changed: true,
        descriptionHash: await contentHash("paced"),
      })
      const table = type === "project" ? project : initiative
      const [stored] = await f.db
        .select()
        .from(table)
        .where(eq(table.id, target.id))
      expect(stored.description).toBe("paced")
      const cached = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, target.id),
      })
      // The cache points at the stored text, not at what the room sent.
      expect(cached?.baseMarkdownHash).toBe(await contentHash("paced"))
    })
    test(`a stale observed ${type} description conflicts without writes`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const before = await dump(f.db)
      await expect(f.checkpoint(target, "next", "stale")).rejects.toMatchObject(
        {
          code: "CONFLICT",
          key: "errors.common.staleContent",
        },
      )
      expect(await dump(f.db)).toEqual(before)
    })
    test(`refuses a ${type} already in a state that blocks the write, without writes`, async () => {
      const f = await fixture()
      const target = f.target(type)
      if (type === "initiative") {
        // An initiative has no archive and no trash: the same checkpoint that
        // is refused for an archived project is written here.
        await f.db
          .update(initiative)
          .set({ status: "inProgress" })
          .where(eq(initiative.id, target.id))
        expect(await f.checkpoint(target, "next")).toEqual({
          changed: true,
          descriptionHash: await contentHash("next"),
        })
        return
      }
      await f.db
        .update(project)
        .set({ archivedAt: NOW })
        .where(eq(project.id, target.id))
      let before = await dump(f.db)
      await expect(f.checkpoint(target, "next")).rejects.toMatchObject({
        code: "CONFLICT",
        key: "errors.common.staleContent",
      })
      expect(await dump(f.db)).toEqual(before)
      await f.db
        .update(project)
        .set({ archivedAt: null, deletedAt: NOW })
        .where(eq(project.id, target.id))
      before = await dump(f.db)
      await expect(f.checkpoint(target, "next")).rejects.toMatchObject({
        code: "VALIDATION",
        key: "errors.project.deleted",
      })
      expect(await dump(f.db)).toEqual(before)
    })
    test(`a ${type} checkpoint refuses an actor whose membership row is not writable`, async () => {
      const f = await fixture()
      const target = f.target(type)
      const outsider = await seedUser(f.db)
      await seedMemberWithRole(f.db, {
        role: "viewer",
        userId: outsider,
        workspaceId: f.owner.workspaceId,
      })
      const before = await dump(f.db)
      await expect(
        checkpointDescriptionCollab(
          f.db,
          {
            email: "outsider@cinzel.local",
            kind: "human",
            role: "member",
            userId: outsider,
            workspaceId: f.owner.workspaceId,
          },
          {
            contributorUserIds: [outsider],
            description: "mine",
            generation: "generation-1",
            now: LATER,
            observedDescription: "base",
            state: Buffer.from([1]),
            target,
          },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(await dump(f.db)).toEqual(before)
    })
  }

  test("refuses a project checkpoint that raced an external write, keeping the stored text", async () => {
    const f = await fixture()
    const target = f.target("project")
    let concurrent: unknown
    const raced = beforeFirstBatch(f.db, async () => {
      await updateProject(f.db, {
        actor: f.other.actor,
        description: "written outside the session",
        projectId: target.id,
      })
      concurrent = await dump(f.db)
    })
    await expect(
      checkpointDescriptionCollab(raced, f.owner.actor, {
        contributorUserIds: [f.owner.userId],
        description: "mine",
        generation: "generation-1",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([9]),
        target,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
    })
    expect(await dump(f.db)).toEqual(concurrent)
    expect(await descriptionOf(f.db, target)).toBe(
      "written outside the session",
    )
    expect(await f.db.query.collabDocument.findFirst()).toBeUndefined()
  })

  test("refuses a project checkpoint that raced the trash with the domain's own key", async () => {
    const f = await fixture()
    const target = f.target("project")
    let concurrent: unknown
    const raced = beforeFirstBatch(f.db, async () => {
      await f.db
        .update(project)
        .set({ archivedAt: NOW, deletedAt: NOW })
        .where(eq(project.id, target.id))
      concurrent = await dump(f.db)
    })
    await expect(
      checkpointDescriptionCollab(raced, f.owner.actor, {
        contributorUserIds: [f.owner.userId],
        description: "mine",
        generation: "generation-1",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([9]),
        target,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.project.deleted",
    })
    expect(await dump(f.db)).toEqual(concurrent)
    expect(await descriptionOf(f.db, target)).toBe("base")
  })

  test("refuses a project checkpoint that raced the archive, as a conflict the hub can revalidate", async () => {
    const f = await fixture()
    const target = f.target("project")
    let concurrent: unknown
    const raced = beforeFirstBatch(f.db, async () => {
      await f.db
        .update(project)
        .set({ archivedAt: NOW })
        .where(eq(project.id, target.id))
      concurrent = await dump(f.db)
    })
    await expect(
      checkpointDescriptionCollab(raced, f.owner.actor, {
        contributorUserIds: [f.owner.userId],
        description: "mine",
        generation: "generation-1",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([9]),
        target,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
    })
    expect(await dump(f.db)).toEqual(concurrent)
    expect(await descriptionOf(f.db, target)).toBe("base")
  })

  test("refuses a checkpoint whose member lost the workspace inside the window", async () => {
    for (const type of TYPES) {
      const f = await fixture()
      const target = f.target(type)
      let concurrent: unknown
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db.delete(workspaceMembership)
        concurrent = await dump(f.db)
      })
      await expect(
        checkpointDescriptionCollab(raced, f.owner.actor, {
          contributorUserIds: [f.owner.userId],
          description: "mine",
          generation: "generation-1",
          now: LATER,
          observedDescription: "base",
          state: Buffer.from([9]),
          target,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(await dump(f.db)).toEqual(concurrent)
      expect(await descriptionOf(f.db, target)).toBe("base")
      expect(await f.db.query.collabDocument.findFirst()).toBeUndefined()
    }
  })

  test("two rooms started together keep both contributors and one cache version each", async () => {
    const f = await fixture()
    const target = f.target("project")
    const room = (actor: WorkspaceActor, generation: string) =>
      checkpointDescriptionCollab(f.db, actor, {
        contributorUserIds: [actor.userId],
        description: "base",
        generation,
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([1, 2]),
        target,
      })
    // Two callers, neither of which has written yet when it read the cache:
    // whoever loses the batch must merge the winner's contributor, not
    // overwrite it.
    const both = await Promise.all([
      room(f.owner.actor, "gen-a"),
      room(f.other.actor, "gen-b"),
    ])
    expect(both).toEqual([
      { changed: false, descriptionHash: await contentHash("base") },
      { changed: false, descriptionHash: await contentHash("base") },
    ])
    const cache = await f.db.query.collabDocument.findFirst({
      where: eq(collabDocument.targetId, target.id),
    })
    expect(
      JSON.parse((cache?.pending ?? EMPTY_PENDING) as string).contributors,
    ).toEqual(expect.arrayContaining([f.owner.userId, f.other.userId]))
    expect(cache?.pendingVersion).toBe(2)
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 2,
    })
  })

  test("ignores a cache row that names another workspace, and re-scopes it on the next write", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    const foreign = await seedOwner(f.db)
    await f.db
      .update(collabDocument)
      .set({ workspaceId: foreign.workspaceId })
      .where(eq(collabDocument.targetId, target.id))
    const opened = await openDescriptionCollab(f.db, f.owner.actor, { target })
    // A row of another workspace is not this room's cache, and holds no
    // pending effect for this workspace's session.
    expect(opened.cache).toBeNull()
    expect(opened.pendingFinalize).toBe(false)
    expect(opened.description).toBe("next")
    await f.checkpoint(target, "nexted", "next")
    const after = await f.db.query.collabDocument.findFirst({
      where: eq(collabDocument.targetId, target.id),
    })
    expect(after?.workspaceId).toBe(f.owner.workspaceId)
    const reopened = await openDescriptionCollab(f.db, f.owner.actor, {
      target,
    })
    expect(reopened.cache).not.toBeNull()
  })

  test("keeps both contributors when two rooms checkpoint the same project at once", async () => {
    const f = await fixture()
    const target = f.target("project")
    const raced = beforeFirstBatch(f.db, async () => {
      await checkpointDescriptionCollab(f.db, f.other.actor, {
        contributorUserIds: [f.other.userId],
        description: "base",
        generation: "gen-b",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([3]),
        target,
      })
    })
    expect(
      await checkpointDescriptionCollab(raced, f.owner.actor, {
        contributorUserIds: [f.owner.userId],
        description: "base",
        generation: "gen-a",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([4]),
        target,
      }),
    ).toEqual({ changed: false, descriptionHash: await contentHash("base") })
    expect(
      JSON.parse((await pendingOf(f.db, target)) as string).contributors,
    ).toEqual(expect.arrayContaining([f.owner.userId, f.other.userId]))
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 2,
    })
    expect(
      (await eventsOf(f.db, "project.updated")).map((row) => row.actorUserId),
    ).toEqual(expect.arrayContaining([f.owner.userId, f.other.userId]))
  })

  test("rewrites a pending row of an unreadable shape and reports it", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    await setCollabPending(f.db, target, "not json")
    expect(await f.checkpoint(target, "nexter", "next")).toEqual({
      changed: true,
      descriptionHash: await contentHash("nexter"),
      discardedPending: true,
    })
    expect(JSON.parse((await pendingOf(f.db, target)) as string)).toEqual({
      contributors: [f.owner.userId],
      mentions: [],
    })
  })
})

describe("finalizeDescriptionCollab", () => {
  for (const type of TYPES) {
    test(`records one ${trail(type)} per authorized human contributor, attributed to each`, async () => {
      const f = await fixture()
      const target = f.target(type)
      await checkpointDescriptionCollab(f.db, f.owner.actor, {
        contributorUserIds: [f.owner.userId, f.other.userId],
        description: "co-authored",
        generation: "generation-1",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([1, 2]),
        target,
      })
      expect(
        await finalizeDescriptionCollab(f.db, { now: LATER, target }),
      ).toEqual({
        events: 2,
      })
      const events = await eventsOf(f.db, trail(type))
      expect(events.map((row) => row.actorUserId)).toEqual(
        expect.arrayContaining([f.owner.userId, f.other.userId]),
      )
      for (const row of events) {
        expect(row).toMatchObject({
          actorKind: "human",
          payload: JSON.stringify({ fields: "description" }),
          targetId: target.id,
          targetType: type,
          type: trail(type),
          workspaceId: f.owner.workspaceId,
        })
      }
      // Feed-only, like the domain's own write of the same event.
      expect(await rowsOf(f.db, "notification")).toHaveLength(0)
      expect(
        JSON.parse((await pendingOf(f.db, target)) as string).contributors,
      ).toEqual([])
    })
    test(`a second finalize of a ${type} session records nothing twice`, async () => {
      const f = await fixture()
      const target = f.target(type)
      await f.checkpoint(target, "next")
      expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
        events: 1,
      })
      const before = await dump(f.db)
      expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
        events: 0,
      })
      const after = await dump(f.db)
      for (const table of Object.keys(before))
        expect(after[table], table).toEqual(before[table])
      expect(await eventsOf(f.db, trail(type))).toHaveLength(1)
    })
    test(`two finalizers of a ${type} racing inside the window emit only once`, async () => {
      const f = await fixture()
      const target = f.target(type)
      await f.checkpoint(target, "next")
      const raced = beforeFirstBatch(f.db, async () => {
        expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
          events: 1,
        })
      })
      expect(await finalizeDescriptionCollab(raced, { target })).toEqual({
        events: 0,
      })
      expect(await eventsOf(f.db, trail(type))).toHaveLength(1)
      const cache = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, target.id),
      })
      expect(cache?.pendingVersion).toBe(2)
    })
    test(`an empty pending session of a ${type} changes no table`, async () => {
      const f = await fixture()
      const before = await dump(f.db)
      expect(
        await finalizeDescriptionCollab(f.db, { target: f.target(type) }),
      ).toEqual({ events: 0 })
      expect(await dump(f.db)).toEqual(before)
    })
  }

  test("matches the domain write: a normal project edit also leaves no inbox row", async () => {
    const f = await fixture()
    await updateProject(f.db, {
      actor: f.owner.actor,
      description: "single author",
      projectId: f.target("project").id,
    })
    expect(await eventsOf(f.db, "project.updated")).toHaveLength(1)
    expect(await rowsOf(f.db, "notification")).toHaveLength(0)
  })

  test("gives no event to a contributor who is an agent, banned, no longer a member or unknown", async () => {
    const f = await fixture()
    const target = f.target("project")
    const agent = await seedUser(f.db, { kind: "agent" })
    const banned = await seedUser(f.db, { banned: true })
    const exMember = await seedUser(f.db)
    await f.db.insert(workspaceMembership).values({
      createdAt: NOW,
      email: "ex@cinzel.local",
      id: generateId(),
      role: "member",
      updatedAt: NOW,
      userId: exMember,
      workspaceId: f.owner.workspaceId,
    })
    await checkpointDescriptionCollab(f.db, f.owner.actor, {
      contributorUserIds: [f.owner.userId, agent, banned, exMember, "unknown"],
      description: "next",
      generation: "generation-1",
      now: LATER,
      observedDescription: "base",
      state: Buffer.from([1, 2]),
      target,
    })
    await f.db
      .delete(workspaceMembership)
      .where(eq(workspaceMembership.userId, exMember))
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 1,
    })
    const events = await eventsOf(f.db, "project.updated")
    expect(events).toHaveLength(1)
    expect(events[0]?.actorUserId).toBe(f.owner.userId)
    expect(
      JSON.parse((await pendingOf(f.db, target)) as string).contributors,
    ).toEqual([])
  })

  test("records no project event once the project is in the trash, and clears the pending", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    await f.db
      .update(project)
      .set({ deletedAt: NOW })
      .where(eq(project.id, target.id))
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 0,
    })
    expect(await eventsOf(f.db, "project.updated")).toHaveLength(0)
    expect(
      JSON.parse((await pendingOf(f.db, target)) as string).contributors,
    ).toEqual([])
    const before = await dump(f.db)
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 0,
    })
    expect(await dump(f.db)).toEqual(before)
  })

  test("still records the trail of a project archived after its last checkpoint", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    await f.db
      .update(project)
      .set({ archivedAt: NOW })
      .where(eq(project.id, target.id))
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 1,
    })
    expect(await eventsOf(f.db, "project.updated")).toHaveLength(1)
  })

  test("gives no event to a member revoked inside the finalize window", async () => {
    for (const type of TYPES) {
      const f = await fixture()
      const target = f.target(type)
      await checkpointDescriptionCollab(f.db, f.owner.actor, {
        contributorUserIds: [f.owner.userId, f.other.userId],
        description: "co-authored",
        generation: "generation-1",
        now: LATER,
        observedDescription: "base",
        state: Buffer.from([1, 2]),
        target,
      })
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .delete(workspaceMembership)
          .where(eq(workspaceMembership.userId, f.other.userId))
      })
      expect(await finalizeDescriptionCollab(raced, { target })).toEqual({
        events: 1,
      })
      const events = await eventsOf(f.db, trail(type))
      expect(events).toHaveLength(1)
      expect(events[0]?.actorUserId).toBe(f.owner.userId)
    }
  })

  test("still records the trail and clears the pending of a session whose text was overwritten outside", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    await f.db
      .update(project)
      .set({ description: "written outside" })
      .where(eq(project.id, target.id))
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 1,
    })
    expect(await eventsOf(f.db, "project.updated")).toHaveLength(1)
    expect(
      JSON.parse((await pendingOf(f.db, target)) as string).contributors,
    ).toEqual([])
    const before = await dump(f.db)
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      events: 0,
    })
    expect(await dump(f.db)).toEqual(before)
  })

  test("a finalize whose text moved inside the window converges without a second event", async () => {
    for (const type of TYPES) {
      const f = await fixture()
      const target = f.target(type)
      await f.checkpoint(target, "next")
      const table = type === "project" ? project : initiative
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .update(table)
          .set({ description: "written outside" })
          .where(eq(table.id, target.id))
      })
      expect(await finalizeDescriptionCollab(raced, { target })).toEqual({
        events: 1,
      })
      expect(await eventsOf(f.db, trail(type))).toHaveLength(1)
      expect(
        JSON.parse((await pendingOf(f.db, target)) as string).contributors,
      ).toEqual([])
    }
  })

  test("a finalize whose cache moved inside the window converges without a second event", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    const raced = beforeFirstBatch(f.db, async () => {
      await f.checkpoint(target, "nexted", "next")
    })
    expect(await finalizeDescriptionCollab(raced, { target })).toEqual({
      events: 1,
    })
    expect(await eventsOf(f.db, "project.updated")).toHaveLength(1)
    expect(
      JSON.parse((await pendingOf(f.db, target)) as string).contributors,
    ).toEqual([])
  })
})

describe("listPendingDescriptionCollab", () => {
  test("lists pending project and initiative targets with their type, and no issues or cleared rows", async () => {
    const f = await fixture()
    const issueRow = await createIssue(f.db, {
      actor: f.owner.actor,
      description: "base",
      teamId: f.owner.teamId,
      title: "Issue in the same workspace",
      now: NOW,
    })
    const projectTarget = f.target("project")
    const initiativeTarget = f.target("initiative")
    await f.checkpoint(projectTarget, "next")
    expect(await listPendingDescriptionCollab(f.db)).toEqual([
      { id: projectTarget.id, type: "project" },
    ])
    await f.checkpoint(initiativeTarget, "next")
    expect(await listPendingDescriptionCollab(f.db)).toEqual(
      expect.arrayContaining([
        { id: projectTarget.id, type: "project" },
        { id: initiativeTarget.id, type: "initiative" },
      ]),
    )
    await f.db.insert(collabDocument).values({
      baseMarkdownHash: "hash",
      generation: "g",
      pending: EMPTY_PENDING,
      pendingVersion: 0,
      state: Buffer.from([0]),
      targetId: issueRow.id,
      targetType: "issue",
      updatedAt: NOW,
      workspaceId: f.owner.workspaceId,
    })
    expect(await listPendingDescriptionCollab(f.db)).toHaveLength(2)
    // An issue cache is the issue session's own to finalize; this module
    // answers that it holds no description target of that id.
    await expect(
      finalizeDescriptionCollab(f.db, {
        target: { id: issueRow.id, type: "issue" as never },
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.initiative.notFound",
    })
    await finalizeDescriptionCollab(f.db, { target: projectTarget })
    await finalizeDescriptionCollab(f.db, { target: initiativeTarget })
    expect(await listPendingDescriptionCollab(f.db)).toEqual([])
  })

  test("reports a project and an initiative that share one id as two pendings", async () => {
    const f = await fixture({ initiative: "other-base", project: "base" })
    const shared = f.target("project").id
    await f.db
      .delete(initiative)
      .where(eq(initiative.id, f.target("initiative").id))
    await insertInitiative(f.db, {
      description: "other-base",
      id: shared,
      name: "Shared id",
      workspaceId: f.owner.workspaceId,
    })
    const projectTarget = targetOf(shared, "project")
    const initiativeTarget = targetOf(shared, "initiative")
    await f.checkpoint(projectTarget, "text", "base")
    await f.checkpoint(initiativeTarget, "text initiative", "other-base")
    expect(await listPendingDescriptionCollab(f.db)).toEqual(
      expect.arrayContaining([
        { id: shared, type: "project" },
        { id: shared, type: "initiative" },
      ]),
    )
    await finalizeDescriptionCollab(f.db, { target: projectTarget })
    expect(await listPendingDescriptionCollab(f.db)).toEqual([
      { id: shared, type: "initiative" },
    ])
  })
  test("carries a pending row of an unreadable shape to the sweep, which clears it", async () => {
    const f = await fixture()
    const target = f.target("project")
    await f.checkpoint(target, "next")
    await setCollabPending(f.db, target, '{"contributors":"broken"}')
    expect(await listPendingDescriptionCollab(f.db)).toEqual([
      { id: target.id, type: "project" },
    ])
    expect(await finalizeDescriptionCollab(f.db, { target })).toEqual({
      discardedPending: true,
      events: 0,
    })
    expect(await pendingOf(f.db, target)).toEqual(EMPTY_PENDING)
    expect(await listPendingDescriptionCollab(f.db)).toEqual([])
  })
})

describe("listDescriptionCollabDescriptions", () => {
  test("reads both types with their hash, ignores unknown ids and duplicates", async () => {
    const f = await fixture()
    const projectTarget = f.target("project")
    const initiativeTarget = f.target("initiative")
    await f.checkpoint(projectTarget, "next")
    const found = await listDescriptionCollabDescriptions(f.db, [
      projectTarget,
      projectTarget,
      initiativeTarget,
      targetOf("missing", "project"),
    ])
    expect(found).toEqual(
      expect.arrayContaining([
        {
          description: "next",
          descriptionHash: await contentHash("next"),
          targetId: projectTarget.id,
          targetType: "project",
        },
        {
          description: "base",
          descriptionHash: await contentHash("base"),
          targetId: initiativeTarget.id,
          targetType: "initiative",
        },
      ]),
    )
    expect(found).toHaveLength(2)
    expect(await listDescriptionCollabDescriptions(f.db, [])).toEqual([])
  })

  test("keeps the two types apart when a project and an initiative share one id", async () => {
    const f = await fixture({ initiative: "other-base" })
    const shared = f.target("project").id
    await f.db
      .delete(initiative)
      .where(eq(initiative.id, f.target("initiative").id))
    await insertInitiative(f.db, {
      description: "other-base",
      id: shared,
      name: "Shared id",
      workspaceId: f.owner.workspaceId,
    })
    expect(
      await listDescriptionCollabDescriptions(f.db, [
        targetOf(shared, "project"),
        targetOf(shared, "initiative"),
      ]),
    ).toEqual(
      expect.arrayContaining([
        {
          description: "base",
          descriptionHash: await contentHash("base"),
          targetId: shared,
          targetType: "project",
        },
        {
          description: "other-base",
          descriptionHash: await contentHash("other-base"),
          targetId: shared,
          targetType: "initiative",
        },
      ]),
    )
  })
})

describe("the real libSQL driver", () => {
  for (const type of TYPES) {
    test(`opens, checkpoints and finalizes a ${type} through batch`, async () => {
      const local = await createLocalLibsqlDb()
      try {
        const db = local.db as unknown as AppDatabase
        const owner = await seedOwner(db)
        const member = await seedMember(db, {
          role: "member",
          workspaceId: owner.workspaceId,
        })
        const target =
          type === "project"
            ? targetOf(
                (
                  await createProject(db, {
                    actor: owner.actor,
                    description: "base",
                    name: "P",
                    now: NOW,
                  })
                ).id,
                "project",
              )
            : targetOf(
                (
                  await createInitiative(db, {
                    actor: owner.actor,
                    description: "base",
                    name: "I",
                    now: NOW,
                  })
                ).id,
                "initiative",
              )
        expect(
          await openDescriptionCollab(db, owner.actor, { target }),
        ).toMatchObject({ pendingFinalize: false, readOnly: false })
        expect(
          await checkpointDescriptionCollab(db, owner.actor, {
            contributorUserIds: [owner.userId, member.userId],
            description: "libsql text",
            generation: "gen",
            now: LATER,
            observedDescription: "base",
            state: Buffer.from([7, 8]),
            target,
          }),
        ).toEqual({
          changed: true,
          descriptionHash: await contentHash("libsql text"),
        })
        expect(
          await openDescriptionCollab(db, owner.actor, { target }),
        ).toMatchObject({ description: "libsql text", pendingFinalize: true })
        expect(
          await finalizeDescriptionCollab(db, { now: LATER, target }),
        ).toEqual({
          events: 2,
        })
        const stored = await db
          .select()
          .from(activityEvent)
          .where(eq(activityEvent.type, trail(type)))
        expect(stored).toHaveLength(2)
        expect(
          (await db.query.collabDocument.findFirst())?.baseMarkdownHash,
        ).toBe(await contentHash("libsql text"))
      } finally {
        local.close()
      }
    })
  }
})
