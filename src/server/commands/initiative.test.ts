import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { statusKey } from "@/lib/initiative-fields"
import { activityKey } from "@/lib/issue-fields"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  initiative,
  initiativeUpdate,
  notification,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import {
  createInitiative,
  getInitiative,
  linkInitiativeProject,
  listInitiatives,
  listInitiativeUpdates,
  postInitiativeUpdate,
  unlinkInitiativeProject,
  updateInitiative,
} from "./initiative"
import { listNotifications } from "./notification"
import { createProject } from "./project"
import type { AppDatabase } from "./types"
import { listWorkspaceActivity } from "./workspace-activity"

const day = 86_400_000
const now = new Date("2026-09-21T12:00:00Z")

const inbox = async (...args: Parameters<typeof listNotifications>) =>
  (await listNotifications(...args)).items

async function eventsOf(db: AppDatabase, type: string) {
  return db
    .select({
      actorUserId: activityEvent.actorUserId,
      createdAt: activityEvent.createdAt,
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
      workspaceId: activityEvent.workspaceId,
    })
    .from(activityEvent)
    .where(eq(activityEvent.type, type))
    .orderBy(sql`${activityEvent}.rowid`)
}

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

async function seedWorkspace(db: AppDatabase) {
  return seedOwner(db, { now })
}

describe("initiatives", () => {
  test("creates with the creator as owner and derived health none", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      description: "  Strategic objective.  ",
      name: "  Cinzel Local-first MVP  ",
      now,
      targetDate: "2026-12-01",
    })
    expect(created).toMatchObject({
      activeProjectCount: 0,
      description: "Strategic objective.",
      health: "none",
      healthState: "none",
      lastUpdateAt: null,
      latestUpdate: null,
      name: "Cinzel Local-first MVP",
      ownerEmail: owner.actor.email,
      ownerName: "Owner",
      ownerUserId: owner.userId,
      projects: [],
      priority: "none",
      status: "planned",
      targetDate: "2026-12-01",
      totalProjectCount: 0,
      workspaceId: owner.workspaceId,
    })
    expect(await eventsOf(db, "initiative.created")).toEqual([
      {
        actorUserId: owner.userId,
        createdAt: now,
        payload: "{}",
        targetId: created.id,
        targetType: "initiative",
        type: "initiative.created",
        workspaceId: owner.workspaceId,
      },
    ])
    expect(activityKey("initiative.created")).toBe("activity.initiativeCreated")
    expect(activityKey("initiative.updated")).toBe("activity.initiativeUpdated")
    expect(activityKey("initiative.priority_changed")).toBe(
      "activity.initiativePriorityChanged",
    )
    expect(statusKey("planned")).toBe("initiativeStatus.planned")
    expect(statusKey("active")).toBe("initiativeStatus.active")
    expect(statusKey("completed")).toBe("initiativeStatus.completed")
    expect(activityKey("initiative.update_posted")).toBe(
      "activity.initiativeUpdatePosted",
    )
  })

  test("rolls back initiative creation when its activity insert fails", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    await db.run(sql`
      create trigger fail_initiative_created before insert on activity_event
      when new.type = 'initiative.created'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      createInitiative(db, { actor: owner.actor, name: "Atomic", now }),
    ).rejects.toThrow(/injected/)
    expect(await db.select({ id: initiative.id }).from(initiative)).toEqual([])
    expect(await eventsOf(db, "initiative.created")).toEqual([])
  })

  test("records fixed initiative metadata fields and keeps workspace activity isolated", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const editor = await seedMember(db, {
      name: "Editor",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const nextOwner = await seedMember(db, {
      name: "Initiative owner",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "Baseline",
      now,
    })
    const secondWorkspace = await seedOwner(db, { now })
    const updatedAt = new Date("2026-09-22T12:00:00Z")
    await updateInitiative(db, {
      actor: editor.actor,
      description: "Simple metadata update",
      initiativeId: created.id,
      now: updatedAt,
    })
    expect(await eventsOf(db, "initiative.updated")).toMatchObject([
      { payload: JSON.stringify({ fields: "description" }) },
    ])
    expect(await inbox(db, owner.actor)).toHaveLength(0)

    const updated = await updateInitiative(db, {
      actor: editor.actor,
      description: "Updated description marker",
      initiativeId: created.id,
      name: "Updated name marker",
      now: updatedAt,
      ownerUserId: nextOwner.userId,
      priority: "high",
      status: "active",
      targetDate: "2026-12-31",
    })
    expect(updated).toMatchObject({
      description: "Updated description marker",
      name: "Updated name marker",
      ownerUserId: nextOwner.userId,
      priority: "high",
      status: "active",
      targetDate: "2026-12-31",
    })
    expect((await eventsOf(db, "initiative.updated"))[1]).toMatchObject({
      payload: JSON.stringify({
        fields: "name,description,status,targetDate,ownerUserId",
      }),
    })
    expect(
      (await eventsOf(db, "initiative.updated"))[0]?.payload,
    ).not.toContain("Updated")
    expect(await eventsOf(db, "initiative.priority_changed")).toHaveLength(1)
    expect(await inbox(db, nextOwner.actor)).toHaveLength(1)
    const ownFeed = await listWorkspaceActivity(db, owner.actor, {})
    const otherFeed = await listWorkspaceActivity(db, secondWorkspace.actor, {})
    expect(
      ownFeed.items.some(
        (item) =>
          item.targetId === created.id && item.type === "initiative.updated",
      ),
    ).toBe(true)
    expect(
      otherFeed.items.some(
        (item) =>
          item.targetId === created.id && item.type === "initiative.updated",
      ),
    ).toBe(false)
  })

  test("rejects an initiative description save based on stale content", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      description: "base",
      name: "Stale base",
    })
    const expectedDescriptionHash = await contentHash("base")
    await updateInitiative(db, {
      actor: owner.actor,
      description: "winner",
      expectedDescriptionHash,
      initiativeId: created.id,
    })
    const beforeEvents = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    const beforeNotifications = await db.select().from(notification)
    await expect(
      updateInitiative(db, {
        actor: owner.actor,
        priority: "high",
        description: "stale overwrite",
        expectedDescriptionHash,
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({ description: "winner" })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.targetId, created.id)),
    ).toEqual(beforeEvents)
    expect(await db.select().from(notification)).toEqual(beforeNotifications)
  })

  test("rejects a stale initiative description after a concurrent write wins the CAS", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      description: "base",
      name: "Racing base",
    })
    const expectedDescriptionHash = await contentHash("base")
    const raced = beforeFirstBatch(db, async () => {
      await updateInitiative(db, {
        actor: owner.actor,
        description: "winner",
        initiativeId: created.id,
      })
    })
    await expect(
      updateInitiative(raced, {
        actor: owner.actor,
        description: "stale overwrite",
        expectedDescriptionHash,
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({ description: "winner" })
    expect(await eventsOf(db, "initiative.updated")).toHaveLength(1)
  })

  test.each([
    { field: "name", value: "Renamed" },
    { field: "priority", value: "high" },
  ] as const)(
    "refuses an unchanged initiative description with a stale base while $field changes",
    async ({ field, value }) => {
      const db = createMemoryDb()
      const owner = await seedWorkspace(db)
      const created = await createInitiative(db, {
        actor: owner.actor,
        description: "base",
        name: "Original",
      })
      const raced = beforeFirstBatch(db, async () => {
        await updateInitiative(db, {
          actor: owner.actor,
          description: "winner",
          initiativeId: created.id,
        })
      })
      await expect(
        updateInitiative(raced, {
          actor: owner.actor,
          description: "base",
          expectedDescriptionHash: await contentHash("base"),
          [field]: value,
          initiativeId: created.id,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        key: "errors.common.staleContent",
        status: 409,
      })
      await expect(
        getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
      ).resolves.toMatchObject({
        description: "winner",
        name: "Original",
        priority: "none",
      })
      expect(await eventsOf(db, "initiative.updated")).toHaveLength(1)
      expect(await eventsOf(db, "initiative.priority_changed")).toEqual([])
    },
  )

  test("ignores a stale initiative description hash when no description is supplied", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      description: "current",
      name: "Original",
    })
    await updateInitiative(db, {
      actor: owner.actor,
      description: "newer",
      initiativeId: created.id,
    })
    await updateInitiative(db, {
      actor: owner.actor,
      expectedDescriptionHash: await contentHash("current"),
      initiativeId: created.id,
      name: "Renamed",
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({ description: "newer", name: "Renamed" })
  })

  test("does not record initiative.updated for no-op, validation failure, or a lost snapshot", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "Baseline",
      now,
    })
    await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: created.id,
      name: "Baseline",
    })
    await expect(
      updateInitiative(db, {
        actor: owner.actor,
        initiativeId: created.id,
        status: "invalid",
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.statusInvalid" })
    expect(await eventsOf(db, "initiative.updated")).toEqual([])

    const raced = beforeFirstBatch(db, async () => {
      await updateInitiative(db, {
        actor: owner.actor,
        initiativeId: created.id,
        name: "Concurrent winner",
      })
    })
    await expect(
      updateInitiative(raced, {
        actor: owner.actor,
        initiativeId: created.id,
        name: "Stale loser",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({ name: "Concurrent winner" })
    expect(await eventsOf(db, "initiative.updated")).toMatchObject([
      {
        payload: JSON.stringify({ fields: "name" }),
        targetId: created.id,
        type: "initiative.updated",
      },
    ])
  })

  test("rolls back initiative metadata when the generic event insert fails", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "Baseline",
      now,
    })
    await db.run(sql`
      create trigger fail_initiative_updated before insert on activity_event
      when new.type = 'initiative.updated'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      updateInitiative(db, {
        actor: owner.actor,
        description: "Must roll back",
        initiativeId: created.id,
      }),
    ).rejects.toThrow(/injected/)
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({ description: "" })
    expect(await eventsOf(db, "initiative.updated")).toEqual([])
  })

  test("any writer can create and a forged role cannot", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const member = await seedMember(db, {
      name: "Member",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const admin = await seedMember(db, {
      name: "Admin",
      now,
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const byMember = await createInitiative(db, {
      actor: member.actor,
      name: "From a member",
      now,
    })
    const byAdmin = await createInitiative(db, {
      actor: admin.actor,
      name: "From an admin",
      now,
    })
    expect(byMember.ownerUserId).toBe(member.userId)
    expect(byAdmin.ownerUserId).toBe(admin.userId)
    const forged: WorkspaceActor = { ...owner.actor, role: "guest" as "member" }
    await expect(
      createInitiative(db, { actor: forged, name: "Nope", now }),
    ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
  })

  test("rejects invalid fields and a direct health write", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const outsider = await seedOwner(db, { email: "out@cinzel.local", now })
    await expect(
      createInitiative(db, { actor: owner.actor, name: "   ", now }),
    ).rejects.toMatchObject({ key: "errors.initiative.nameRequired" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        name: "x".repeat(81),
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.common.nameTooLong" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        name: "Bad status",
        now,
        status: "canceled",
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.statusInvalid" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        name: "Bad date",
        now,
        targetDate: "2026-02-31",
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.targetDateInvalid" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        health: "on_track",
        name: "Hand health",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.healthReadOnly" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        description: "x".repeat(20_001),
        name: "Long",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.descriptionTooLong" })
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        name: "Foreign owner",
        now,
        ownerUserId: outsider.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.ownerNotMember" })
    await expect(listInitiatives(db, owner.actor)).resolves.toEqual([])
  })

  test("updates fields and hides initiatives from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const member = await seedMember(db, {
      name: "Lead",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const other = await seedOwner(db, { email: "other@cinzel.local", now })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "planned",
    })
    const updated = await updateInitiative(db, {
      actor: member.actor,
      description: "Grouped by hand",
      initiativeId: created.id,
      name: "MVP renamed",
      now: new Date("2026-09-21T13:00:00Z"),
      ownerUserId: member.userId,
      status: "active",
      targetDate: "2026-10-01",
    })
    expect(updated).toMatchObject({
      description: "Grouped by hand",
      name: "MVP renamed",
      ownerUserId: member.userId,
      status: "active",
      targetDate: "2026-10-01",
    })
    const cleared = await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: created.id,
      ownerUserId: null,
      targetDate: null,
    })
    expect(cleared).toMatchObject({ ownerUserId: null, targetDate: null })
    await expect(
      getInitiative(db, { actor: other.actor, initiativeId: created.id }),
    ).rejects.toMatchObject({ key: "errors.initiative.notFound" })
    await expect(listInitiatives(db, other.actor)).resolves.toEqual([])
    await expect(
      updateInitiative(db, {
        actor: owner.actor,
        health: "at_risk",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.healthReadOnly" })
  })

  test("links a project to at most one initiative and counts open versus total", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const initiativeA = await createInitiative(db, {
      actor: owner.actor,
      name: "A",
      now,
    })
    const initiativeB = await createInitiative(db, {
      actor: owner.actor,
      name: "B",
      now,
    })
    const open = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now,
      status: "in_progress",
    })
    const done = await createProject(db, {
      actor: owner.actor,
      name: "Done",
      now,
      status: "completed",
    })
    const canceled = await createProject(db, {
      actor: owner.actor,
      name: "Dropped",
      now,
      status: "canceled",
    })
    const linked = await linkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiativeA.id,
      now,
      projectId: open.id,
    })
    expect(linked.projects.map((row) => row.id)).toEqual([open.id])
    expect(linked).toMatchObject({
      activeProjectCount: 1,
      totalProjectCount: 1,
    })
    const again = await linkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiativeA.id,
      now,
      projectId: open.id,
    })
    expect(again.projects).toHaveLength(1)
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "initiative.project_linked"))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      targetId: initiativeA.id,
      targetType: "initiative",
      workspaceId: owner.workspaceId,
    })

    await linkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiativeA.id,
      projectId: done.id,
    })
    await linkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiativeA.id,
      projectId: canceled.id,
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: initiativeA.id }),
    ).resolves.toMatchObject({
      activeProjectCount: 1,
      totalProjectCount: 3,
    })
    await expect(
      linkInitiativeProject(db, {
        actor: owner.actor,
        initiativeId: initiativeB.id,
        projectId: open.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.projectAlreadyLinked" })

    const other = await seedOwner(db, { email: "other@cinzel.local", now })
    const foreign = await createProject(db, {
      actor: other.actor,
      name: "Foreign",
      now,
    })
    await expect(
      linkInitiativeProject(db, {
        actor: owner.actor,
        initiativeId: initiativeA.id,
        projectId: foreign.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })

    const unlinked = await unlinkInitiativeProject(db, {
      actor: owner.actor,
      initiativeId: initiativeA.id,
      projectId: open.id,
    })
    expect(unlinked.projects.map((row) => row.name)).toEqual([
      "Done",
      "Dropped",
    ])
    expect(unlinked).toMatchObject({
      activeProjectCount: 0,
      totalProjectCount: 2,
    })
    await expect(
      unlinkInitiativeProject(db, {
        actor: owner.actor,
        initiativeId: initiativeA.id,
        projectId: open.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.projectNotLinked" })
    expect(activityKey("initiative.project_unlinked")).toBe(
      "activity.initiativeProjectUnlinked",
    )
  })

  test("a project linked elsewhere between the read and the batch is refused", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const first = await createInitiative(db, {
      actor: owner.actor,
      name: "First",
      now,
    })
    const second = await createInitiative(db, {
      actor: owner.actor,
      name: "Second",
      now,
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
      now,
    })
    const raced = beforeFirstBatch(db, async () => {
      await linkInitiativeProject(db, {
        actor: owner.actor,
        initiativeId: second.id,
        projectId: project.id,
      })
    })
    await expect(
      linkInitiativeProject(raced, {
        actor: owner.actor,
        initiativeId: first.id,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.projectAlreadyLinked" })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: first.id }),
    ).resolves.toMatchObject({ totalProjectCount: 0 })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: second.id }),
    ).resolves.toMatchObject({ totalProjectCount: 1 })
  })

  test("derives health from the update age and refuses a direct edit", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const stale = await createInitiative(db, {
      actor: owner.actor,
      name: "Stale",
      now,
      status: "active",
    })
    const fresh = await createInitiative(db, {
      actor: owner.actor,
      name: "Fresh",
      now,
      status: "active",
    })
    const done = await createInitiative(db, {
      actor: owner.actor,
      name: "Done",
      now,
      status: "active",
    })
    await createInitiative(db, { actor: owner.actor, name: "Never", now })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Eight days ago",
      health: "on_track",
      initiativeId: stale.id,
      now: new Date(Date.now() - 8 * day),
    })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Six days ago",
      health: "at_risk",
      initiativeId: fresh.id,
      now: new Date(Date.now() - 6 * day),
    })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Yesterday",
      health: "off_track",
      initiativeId: done.id,
      now: new Date(Date.now() - day),
    })
    await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: done.id,
      status: "completed",
    })
    const states = new Map(
      (await listInitiatives(db, owner.actor)).map((row) => [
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
      postInitiativeUpdate(db, {
        actor: owner.actor,
        body: "After the end",
        health: "on_track",
        initiativeId: done.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.closed" })
  })

  test("the first update belongs to the owner and later ones to any writer", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const lead = await seedMember(db, {
      name: "Lead",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const member = await seedMember(db, {
      name: "Reporter",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: created.id,
      ownerUserId: lead.userId,
    })
    await expect(
      postInitiativeUpdate(db, {
        actor: owner.actor,
        body: "Creator, not owner",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.ownerFirst" })
    await expect(
      postInitiativeUpdate(db, {
        actor: member.actor,
        body: "Too soon",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.ownerFirst" })

    const first = await postInitiativeUpdate(db, {
      actor: lead.actor,
      body: "  Week 1 shipped.  ",
      health: "on_track",
      initiativeId: created.id,
      now: new Date(Date.now() - 2 * day),
    })
    expect(first).toMatchObject({
      author: { id: lead.userId, name: "Lead" },
      body: "Week 1 shipped.",
      health: "on_track",
    })
    const second = await postInitiativeUpdate(db, {
      actor: member.actor,
      body: "Week 2",
      health: "at_risk",
      initiativeId: created.id,
      now: new Date(Date.now() - day),
    })
    const detail = await getInitiative(db, {
      actor: owner.actor,
      initiativeId: created.id,
    })
    expect(detail).toMatchObject({
      health: "at_risk",
      healthState: "at_risk",
      latestUpdate: { id: second.id },
    })
    const listed = await listInitiativeUpdates(db, {
      actor: owner.actor,
      initiativeId: created.id,
    })
    expect(listed.map((row) => row.id)).toEqual([second.id, first.id])
    await expect(
      listInitiativeUpdates(db, {
        actor: (await seedOwner(db, { email: "other@cinzel.local", now }))
          .actor,
        initiativeId: created.id,
      }),
    ).resolves.toEqual([])

    await expect(
      postInitiativeUpdate(db, {
        actor: member.actor,
        body: "   ",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.bodyRequired" })
    await expect(
      postInitiativeUpdate(db, {
        actor: member.actor,
        body: "x",
        health: "none",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.healthInvalid" })
    await expect(
      postInitiativeUpdate(db, {
        actor: member.actor,
        body: "x".repeat(20_001),
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.bodyTooLong" })

    // Each post lands one `initiative.update_posted` row with the health and
    // update it wrote; the copy above and the owner notification ride the
    // same batch.
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "initiative.update_posted"))
    expect(events).toEqual([
      expect.objectContaining({
        issueId: null,
        payload: JSON.stringify({ health: "on_track", updateId: first.id }),
        targetId: created.id,
        targetType: "initiative",
      }),
      expect.objectContaining({
        issueId: null,
        payload: JSON.stringify({ health: "at_risk", updateId: second.id }),
        targetId: created.id,
        targetType: "initiative",
      }),
    ])
  })

  test("notifies the current owner, never the author", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const lead = await seedMember(db, {
      name: "Lead",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const member = await seedMember(db, {
      name: "Reporter",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: created.id,
      ownerUserId: lead.userId,
    })
    const posted = await postInitiativeUpdate(db, {
      actor: lead.actor,
      body: "Week 1",
      health: "on_track",
      initiativeId: created.id,
      now,
    })
    await postInitiativeUpdate(db, {
      actor: member.actor,
      body: "Week 2",
      health: "at_risk",
      initiativeId: created.id,
      now: new Date("2026-09-22T09:00:00Z"),
    })
    const leadInbox = await inbox(db, lead.actor)
    expect(leadInbox).toHaveLength(1)
    expect(leadInbox[0]).toMatchObject({
      actor: { id: member.userId },
      event: { type: "initiative.update_posted" },
      issue: null,
      project: null,
    })
    expect(JSON.parse(leadInbox[0]?.event.payload ?? "{}")).toMatchObject({
      updateId: expect.any(String),
    })
    expect(JSON.parse(leadInbox[0]?.event.payload ?? "{}").updateId).not.toBe(
      posted.id,
    )
    expect(await inbox(db, member.actor)).toEqual([])
    expect(await inbox(db, owner.actor)).toEqual([])
  })

  test("an owner removed before the first post writes nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const lead = await seedMember(db, {
      name: "Lead",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateInitiative(db, {
        actor: owner.actor,
        initiativeId: created.id,
        ownerUserId: lead.userId,
      })
    })
    await expect(
      postInitiativeUpdate(raced, {
        actor: owner.actor,
        body: "Too late",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.ownerFirst" })
    await expect(
      listInitiativeUpdates(db, {
        actor: owner.actor,
        initiativeId: created.id,
      }),
    ).resolves.toEqual([])
  })

  test("a completion landing between the read and the batch takes no update", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateInitiative(db, {
        actor: owner.actor,
        initiativeId: created.id,
        status: "completed",
      })
    })
    await expect(
      postInitiativeUpdate(raced, {
        actor: owner.actor,
        body: "Too late",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.initiativeUpdate.closed" })
    const row = await db.query.initiative.findFirst({
      where: eq(initiative.id, created.id),
    })
    expect(row).toMatchObject({ health: "none", lastUpdateAt: null })
  })

  test("an older update that commits last does not overwrite the copy", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    const earlier = new Date("2026-09-21T10:00:00Z")
    const later = new Date("2026-09-21T10:00:05Z")
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Stamped later, landed first",
      health: "off_track",
      initiativeId: created.id,
      now: later,
    })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "Stamped earlier, landed last",
      health: "on_track",
      initiativeId: created.id,
      now: earlier,
    })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: created.id }),
    ).resolves.toMatchObject({
      health: "off_track",
      lastUpdateAt: later,
      latestUpdate: {
        body: "Stamped later, landed first",
        health: "off_track",
      },
    })
  })

  test("an injected failure after the statements leaves nothing behind", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    const before = await db.query.initiative.findFirst({
      where: eq(initiative.id, created.id),
    })
    await expect(
      postInitiativeUpdate(failAtCommit(db), {
        actor: owner.actor,
        body: "Lost update",
        health: "on_track",
        initiativeId: created.id,
      }),
    ).rejects.toThrow("injected commit failure")
    const after = await db.query.initiative.findFirst({
      where: eq(initiative.id, created.id),
    })
    expect(after).toEqual(before)
    expect(
      await db
        .select()
        .from(initiativeUpdate)
        .where(eq(initiativeUpdate.initiativeId, created.id)),
    ).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "initiative.update_posted")),
    ).toEqual([])
  })

  test("a deleted author leaves the update with no name", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const member = await seedMember(db, {
      name: "Reporter",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createInitiative(db, {
      actor: owner.actor,
      name: "MVP",
      now,
      status: "active",
    })
    await postInitiativeUpdate(db, {
      actor: owner.actor,
      body: "First",
      health: "on_track",
      initiativeId: created.id,
      now,
    })
    const posted = await postInitiativeUpdate(db, {
      actor: member.actor,
      body: "Before leaving",
      health: "on_track",
      initiativeId: created.id,
    })
    await db.run(sql`delete from user where id = ${member.userId}`)
    const [listed] = await listInitiativeUpdates(db, {
      actor: owner.actor,
      initiativeId: created.id,
    })
    expect(listed).toMatchObject({ author: null, id: posted.id })
  })

  test("stores priority, orders it after updatedAt, and records a change", async () => {
    const db = createMemoryDb()
    const owner = await seedWorkspace(db)
    const urgent = await createInitiative(db, {
      actor: owner.actor,
      name: "Urgent",
      now,
      priority: "urgent",
    })
    const low = await createInitiative(db, {
      actor: owner.actor,
      name: "Low",
      now,
      priority: "low",
    })
    await createInitiative(db, {
      actor: owner.actor,
      name: "Bravo",
      now,
    })
    await createInitiative(db, {
      actor: owner.actor,
      name: "Alpha",
      now,
    })
    expect(urgent.priority).toBe("urgent")
    expect(
      (await listInitiatives(db, owner.actor)).map((row) => row.name),
    ).toEqual(["Urgent", "Low", "Alpha", "Bravo"])
    await updateInitiative(db, {
      actor: owner.actor,
      description: "bumped",
      initiativeId: low.id,
      now: new Date("2026-09-22T00:00:00Z"),
    })
    expect(
      (await listInitiatives(db, owner.actor)).map((row) => row.name)[0],
    ).toBe("Low")

    const changed = await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: urgent.id,
      now: new Date("2026-09-22T01:00:00Z"),
      priority: "high",
    })
    expect(changed.priority).toBe("high")
    const events = await db
      .select({
        payload: activityEvent.payload,
        targetId: activityEvent.targetId,
        targetType: activityEvent.targetType,
        type: activityEvent.type,
      })
      .from(activityEvent)
      .where(eq(activityEvent.type, "initiative.priority_changed"))
    expect(events).toEqual([
      {
        payload: JSON.stringify({ from: "urgent", to: "high" }),
        targetId: urgent.id,
        targetType: "initiative",
        type: "initiative.priority_changed",
      },
    ])
    await updateInitiative(db, {
      actor: owner.actor,
      initiativeId: urgent.id,
      priority: "high",
    })
    expect(
      await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.type, "initiative.priority_changed")),
    ).toHaveLength(1)
    await expect(
      createInitiative(db, {
        actor: owner.actor,
        name: "Bad",
        now,
        priority: "asap",
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.priorityInvalid" })
    await expect(
      updateInitiative(db, {
        actor: owner.actor,
        initiativeId: urgent.id,
        priority: "asap",
      }),
    ).rejects.toMatchObject({ key: "errors.initiative.priorityInvalid" })
    await expect(
      getInitiative(db, { actor: owner.actor, initiativeId: urgent.id }),
    ).resolves.toMatchObject({ priority: "high" })
    expect(await listInitiatives(db, owner.actor)).toHaveLength(4)
  })
})
