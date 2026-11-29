import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { activityEvent, project, projectUpdate } from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  loadMigrationSql,
  loadMigrationSqlSince,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { listNotifications } from "./notification"
import { createProject, getProject, updateProject } from "./project"
import { listProjectUpdates, postProjectUpdate } from "./project-update"
import type { AppDatabase } from "./types"

const day = 86_400_000
const now = new Date("2026-09-21T12:00:00Z")

/** The items of one inbox page (the tests below paginate explicitly). */
const inbox = async (...args: Parameters<typeof listNotifications>) =>
  (await listNotifications(...args)).items

async function seedProject(db: AppDatabase, status = "in_progress") {
  const owner = await seedOwner(db, { now })
  const created = await createProject(db, {
    actor: owner.actor,
    name: "Core Project Management",
    now,
    status,
  })
  return { owner, project: created }
}

/**
 * Fails the transaction at `commit`: the in-memory `runAtomic` opens with
 * `begin` and closes with `commit`, both through `db.run`, so the second
 * `run` is the commit. Every statement in between executes and must then
 * be rolled back.
 */
function failAtCommit(db: AppDatabase): AppDatabase {
  let runs = 0
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        runs += 1
        if (runs === 2) throw new Error("injected commit failure")
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

describe("project updates", () => {
  test("posts an update and copies health and time onto the project with its event", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const member = await seedMember(db, {
      name: "Reporter",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const postedAt = new Date("2026-09-22T09:00:00Z")

    const posted = await postProjectUpdate(db, {
      actor: member.actor,
      body: "  Shipped the list and the detail. Next: updates.  ",
      health: "at_risk",
      now: postedAt,
      projectId: created.id,
    })

    expect(posted).toMatchObject({
      author: { id: member.userId, name: "Reporter" },
      body: "Shipped the list and the detail. Next: updates.",
      createdAt: postedAt,
      health: "at_risk",
      projectId: created.id,
    })
    const row = await db.query.project.findFirst({
      where: eq(project.id, created.id),
    })
    expect(row).toMatchObject({
      health: "at_risk",
      lastUpdateAt: postedAt,
      updatedAt: postedAt,
    })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "project.update_posted"))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "human",
      actorUserId: member.userId,
      createdAt: postedAt,
      issueId: null,
      payload: JSON.stringify({ health: "at_risk", updateId: posted.id }),
      targetId: created.id,
      targetType: "project",
      workspaceId: owner.workspaceId,
    })

    const detail = await getProject(db, {
      actor: owner.actor,
      projectId: created.id,
    })
    expect(detail).toMatchObject({
      health: "at_risk",
      lastUpdateAt: postedAt,
      latestUpdate: {
        author: { id: member.userId, name: "Reporter" },
        body: "Shipped the list and the detail. Next: updates.",
        createdAt: postedAt,
        health: "at_risk",
        id: posted.id,
      },
    })
  })

  test("an injected failure after the statements leaves nothing behind", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const before = await db.query.project.findFirst({
      where: eq(project.id, created.id),
    })

    await expect(
      postProjectUpdate(failAtCommit(db), {
        actor: owner.actor,
        body: "Lost update",
        health: "on_track",
        projectId: created.id,
      }),
    ).rejects.toThrow("injected commit failure")

    // Mutation captured: writing the project outside the batch would leave
    // `health`/`lastUpdateAt` pointing at an update that does not exist.
    const after = await db.query.project.findFirst({
      where: eq(project.id, created.id),
    })
    expect(after).toEqual(before)
    expect(after).toMatchObject({ health: "none", lastUpdateAt: null })
    await expect(
      db
        .select()
        .from(projectUpdate)
        .where(eq(projectUpdate.projectId, created.id)),
    ).resolves.toEqual([])
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "project.update_posted")),
    ).resolves.toEqual([])
  })

  test("a project closed between the read and the batch takes no update", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        projectId: created.id,
        status: "completed",
      })
    })

    await expect(
      postProjectUpdate(raced, {
        actor: owner.actor,
        body: "Too late",
        health: "on_track",
        projectId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.projectClosed" })

    await expect(
      listProjectUpdates(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toEqual([])
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "project.update_posted")),
    ).resolves.toEqual([])
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ health: "none", lastUpdateAt: null })
  })

  // Mutation captured: treating a stale closed-project write as validation
  // keeps the retryable 409 at HTTP 400 after the record is reopened.
  test("a project closed and reopened around the batch reports a conflict", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    let runs = 0
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "run") {
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        }
        return async (...args: Parameters<typeof db.run>) => {
          runs += 1
          if (runs === 1) {
            await updateProject(db, {
              actor: owner.actor,
              now: new Date(now.getTime() + 1000),
              projectId: created.id,
              status: "completed",
            })
          }
          const result = await db.run(...args)
          if (runs === 2) {
            await db
              .update(project)
              .set({ status: created.status, updatedAt: created.updatedAt })
              .where(eq(project.id, created.id))
          }
          return result
        }
      },
    }) as AppDatabase

    await expect(
      postProjectUpdate(raced, {
        actor: owner.actor,
        body: "Lost claim",
        health: "on_track",
        projectId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ status: created.status })
    await expect(
      listProjectUpdates(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toEqual([])
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "project.update_posted")),
    ).resolves.toEqual([])
  })

  test("an older update that commits last does not overwrite the project copy", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const earlier = new Date("2026-09-21T10:00:00Z")
    const later = new Date("2026-09-21T10:00:05Z")
    const base = { actor: owner.actor, projectId: created.id }

    // Two posts stamped before their batches, reaching the database in the
    // reverse order: the later-stamped one commits first.
    const newest = await postProjectUpdate(db, {
      ...base,
      body: "Stamped later, landed first",
      health: "off_track",
      now: later,
    })
    const straggler = await postProjectUpdate(db, {
      ...base,
      body: "Stamped earlier, landed last",
      health: "on_track",
      now: earlier,
    })

    // Mutation captured: an unconditional copy would show `on_track` next to
    // a `latestUpdate` that says `off_track`.
    expect(straggler).toMatchObject({ createdAt: earlier, health: "on_track" })
    const row = await db.query.project.findFirst({
      where: eq(project.id, created.id),
    })
    expect(row).toMatchObject({ health: "off_track", lastUpdateAt: later })
    const detail = await getProject(db, {
      actor: owner.actor,
      projectId: created.id,
    })
    expect(detail).toMatchObject({
      health: "off_track",
      latestUpdate: { health: "off_track", id: newest.id },
    })
    const listed = await listProjectUpdates(db, base)
    expect(listed.map((row) => row.id)).toEqual([newest.id, straggler.id])
    // Both updates were recorded: append-only, whatever the order.
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "project.update_posted")),
    ).resolves.toHaveLength(2)
  })

  test("a concurrent edit stamped later keeps its updatedAt under the post", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const postStamp = new Date("2026-09-21T10:00:00Z")
    const editStamp = new Date("2026-09-21T10:00:05Z")
    // The rename commits between the post's read and its batch, stamped
    // after the post: the copy must land, but `updatedAt` must not go back.
    const raced = beforeFirstBatch(db, async () => {
      await updateProject(db, {
        actor: owner.actor,
        name: "Renamed meanwhile",
        now: editStamp,
        projectId: created.id,
      })
    })

    await postProjectUpdate(raced, {
      actor: owner.actor,
      body: "Stamped before the rename",
      health: "on_track",
      now: postStamp,
      projectId: created.id,
    })

    // Mutation captured: `updatedAt = now` would drop the project below
    // untouched ones in `listProjects` (ordered by `updatedAt desc`).
    const row = await db.query.project.findFirst({
      where: eq(project.id, created.id),
    })
    expect(row).toMatchObject({
      health: "on_track",
      lastUpdateAt: postStamp,
      name: "Renamed meanwhile",
      updatedAt: editStamp,
    })

    // The ordinary case still moves `updatedAt` forward with the post.
    const nextStamp = new Date("2026-09-21T10:00:10Z")
    await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Later post",
      health: "at_risk",
      now: nextStamp,
      projectId: created.id,
    })
    await expect(
      db.query.project.findFirst({ where: eq(project.id, created.id) }),
    ).resolves.toMatchObject({
      health: "at_risk",
      lastUpdateAt: nextStamp,
      updatedAt: nextStamp,
    })
  })

  test("refuses updates on completed and canceled projects", async () => {
    const db = createMemoryDb()
    const { owner, project: completed } = await seedProject(db, "completed")
    const canceled = await createProject(db, {
      actor: owner.actor,
      name: "Canceled",
      now,
      status: "canceled",
    })
    for (const projectId of [completed.id, canceled.id]) {
      await expect(
        postProjectUpdate(db, {
          actor: owner.actor,
          body: "Still going?",
          health: "on_track",
          projectId,
        }),
      ).rejects.toMatchObject({ key: "errors.projectUpdate.projectClosed" })
    }
    await expect(
      listProjectUpdates(db, { actor: owner.actor, projectId: completed.id }),
    ).resolves.toEqual([])
  })

  test("validates health and body before touching the project", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const base = { actor: owner.actor, projectId: created.id }

    await expect(
      postProjectUpdate(db, { ...base, body: "x", health: "green" }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.healthInvalid" })
    // `none` is derived, never posted.
    await expect(
      postProjectUpdate(db, { ...base, body: "x", health: "none" }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.healthInvalid" })
    await expect(
      postProjectUpdate(db, { ...base, body: "   ", health: "on_track" }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.bodyRequired" })
    await expect(
      postProjectUpdate(db, {
        ...base,
        body: "x".repeat(20_001),
        health: "on_track",
      }),
    ).rejects.toMatchObject({ key: "errors.projectUpdate.bodyTooLong" })
    for (const error of [
      postProjectUpdate(db, { ...base, body: "x", health: "green" }),
    ]) {
      await expect(error).rejects.toBeInstanceOf(ValidationError)
    }
    // Twenty thousand exactly is fine.
    await expect(
      postProjectUpdate(db, {
        ...base,
        body: "x".repeat(20_000),
        health: "on_track",
      }),
    ).resolves.toMatchObject({ health: "on_track" })
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({ health: "on_track" })
  })

  test("hides projects of another workspace", async () => {
    const db = createMemoryDb()
    const { project: created } = await seedProject(db)
    const outsider = await seedOwner(db, {
      email: "update-outsider@cinzel.local",
      name: "Outsider",
      now,
    })

    await expect(
      postProjectUpdate(db, {
        actor: outsider.actor,
        body: "Not mine",
        health: "on_track",
        projectId: created.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // One statement, scoped by workspace: a foreign project simply has no
    // updates from where the outsider stands.
    await expect(
      listProjectUpdates(db, {
        actor: outsider.actor,
        projectId: created.id,
      }),
    ).resolves.toEqual([])
    await expect(
      db
        .select()
        .from(projectUpdate)
        .where(eq(projectUpdate.projectId, created.id)),
    ).resolves.toEqual([])
  })

  test("lists updates newest first with their author, in one statement", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const { owner, project: created } = await seedProject(db)
    const member = await seedMember(db, {
      name: "Second",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const first = await postProjectUpdate(db, {
      actor: owner.actor,
      body: "First",
      health: "on_track",
      now: new Date(now.getTime() - 2 * day),
      projectId: created.id,
    })
    const second = await postProjectUpdate(db, {
      actor: member.actor,
      body: "Second",
      health: "off_track",
      now: new Date(now.getTime() - 1 * day),
      projectId: created.id,
    })
    // Same millisecond as `second`: insertion order breaks the tie.
    const third = await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Third",
      health: "at_risk",
      now: new Date(now.getTime() - 1 * day),
      projectId: created.id,
    })

    queries.length = 0
    const listed = await listProjectUpdates(db, {
      actor: owner.actor,
      projectId: created.id,
    })
    expect(queries).toHaveLength(1)
    expect(listed.map((row) => row.id)).toEqual([third.id, second.id, first.id])
    expect(listed[1]).toMatchObject({
      author: { id: member.userId, name: "Second" },
      body: "Second",
      health: "off_track",
    })
    // The project follows the latest one, not the last posted health.
    await expect(
      getProject(db, { actor: owner.actor, projectId: created.id }),
    ).resolves.toMatchObject({
      health: "at_risk",
      latestUpdate: { id: third.id },
    })

    await expect(
      listProjectUpdates(db, {
        actor: owner.actor,
        limit: 2,
        projectId: created.id,
      }),
    ).resolves.toHaveLength(2)
    // Out-of-range limits clamp to [1, 100] instead of failing.
    await expect(
      listProjectUpdates(db, {
        actor: owner.actor,
        limit: 0,
        projectId: created.id,
      }),
    ).resolves.toHaveLength(1)
    await expect(
      listProjectUpdates(db, {
        actor: owner.actor,
        limit: 1000,
        projectId: created.id,
      }),
    ).resolves.toHaveLength(3)
  })

  test("keeps the update after its author is gone", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const posted = await postProjectUpdate(db, {
      actor: member.actor,
      body: "Before leaving",
      health: "on_track",
      projectId: created.id,
    })
    await db.run(sql`delete from user where id = ${member.userId}`)
    const [listed] = await listProjectUpdates(db, {
      actor: owner.actor,
      projectId: created.id,
    })
    expect(listed).toMatchObject({ author: null, id: posted.id })
  })

  test("notifies the project lead, never the author, in the same batch", async () => {
    const db = createMemoryDb()
    const { owner, project: created } = await seedProject(db)
    const lead = await seedMember(db, {
      name: "Lead",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await updateProject(db, {
      actor: owner.actor,
      leadUserId: lead.userId,
      now,
      projectId: created.id,
    })

    const posted = await postProjectUpdate(db, {
      actor: owner.actor,
      body: "Week 1 done",
      health: "on_track",
      now,
      projectId: created.id,
    })
    // The lead posting their own update hears nothing.
    await postProjectUpdate(db, {
      actor: lead.actor,
      body: "Week 2 done",
      health: "on_track",
      now,
      projectId: created.id,
    })

    const leadInbox = await inbox(db, lead.actor)
    expect(leadInbox).toHaveLength(1)
    expect(leadInbox[0]).toMatchObject({
      actor: { id: owner.userId },
      event: { type: "project.update_posted" },
      issue: null,
      project: { id: created.id, name: "Core Project Management" },
    })
    expect(JSON.parse(leadInbox[0]?.event.payload ?? "{}")).toMatchObject({
      updateId: posted.id,
    })
    expect(await inbox(db, owner.actor)).toEqual([])
  })

  test("0008 resets a hand-edited health that has no update behind it", () => {
    // A project whose health was edited by hand before `0008`, with no
    // update behind it: the backfill must reset it to `none`.
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql("0007"))
    try {
      const suffix = crypto.randomUUID()
      const now = Date.now()
      sqlite
        .prepare(
          "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        )
        .run(`ws-${suffix}`, "Pre-update workspace", now, now)
      sqlite
        .prepare(
          "INSERT INTO project (id, workspaceId, name, health, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          `project-${suffix}`,
          `ws-${suffix}`,
          "Hand-edited",
          "on_track",
          now,
          now,
        )
      sqlite.exec(loadMigrationSqlSince("0008"))
      expect(
        sqlite
          .prepare("SELECT health, lastUpdateAt FROM project WHERE id = ?")
          .get(`project-${suffix}`),
      ).toEqual({ health: "none", lastUpdateAt: null })
    } finally {
      sqlite.close()
    }
  })
})
