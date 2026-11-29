import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { and, eq } from "drizzle-orm"
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql"
import { describe, expect, test } from "vitest"
import { userViewsMax, workspaceViewsMax } from "@/lib/issue-query"
import * as schema from "@/server/db/schema"
import {
  activityEvent,
  favorite,
  team,
  view,
  workspaceMembership,
} from "@/server/db/schema"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import {
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"
import { listFavorites, removeFavorite } from "./favorite"
import type { AppDatabase } from "./types"
import {
  createView,
  deleteView,
  favoriteView,
  getView,
  listViews,
  unfavoriteView,
  updateView,
} from "./view"
import { createWorkspaceWithOwner, requireActor } from "./workspace"

const now = new Date("2026-09-21T12:00:00Z")

async function seed(db: AppDatabase) {
  const owner = await seedOwner(db, { name: "Ana", now })
  const member = await seedMember(db, {
    name: "Bruno",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const other = await seedMember(db, {
    name: "Carla",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  return { member, other, owner }
}

function failAtCommit(db: AppDatabase): AppDatabase {
  let runs = 0
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== "run") {
        const value = Reflect.get(target, property, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<AppDatabase["run"]>) => {
        runs += 1
        if (runs === 2) throw new Error("injected commit failure")
        return db.run(...args)
      }
    },
  })
}

describe("saved views", () => {
  // Mutation captured: publishing personal state, omitting a shared lifecycle event, or emitting on no-op/update loss changes these observable audit results.
  test("records shared view lifecycle only and keeps personal state out of activity", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const personal = await createView(db, {
      actor: owner.actor,
      description: "private description",
      name: "Private view",
      now,
      query: { status: ["todo"] },
      visibility: "personal",
    })
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetType, "view"),
      }),
    ).toEqual([])

    const shared = await createView(db, {
      actor: member.actor,
      description: "shared description",
      name: "Shared view",
      now,
      query: { status: ["in_progress"] },
      visibility: "workspace",
    })
    const created = await db.query.activityEvent.findFirst({
      where: eq(activityEvent.targetId, shared.id),
    })
    expect(created).toMatchObject({
      actorCredentialId: member.actor.credentialId ?? null,
      actorKind: member.actor.kind,
      actorUserId: member.userId,
      targetId: shared.id,
      targetType: "view",
      type: "view.created",
      workspaceId: owner.workspaceId,
    })
    expect(created?.payload).toBe('{"visibility":"workspace"}')
    expect(created?.payload).not.toContain("private")
    expect(created?.payload).not.toContain("shared description")

    await favoriteView(db, { actor: owner.actor, viewId: shared.id, now })
    await unfavoriteView(db, { actor: owner.actor, viewId: shared.id })
    await updateView(db, {
      actor: member.actor,
      description: "new description",
      name: "Renamed shared view",
      now: new Date(now.getTime() + 1),
      query: { status: ["done"] },
      viewId: shared.id,
    })
    await updateView(db, {
      actor: member.actor,
      description: "new description",
      name: "Renamed shared view",
      query: { status: ["done"] },
      viewId: shared.id,
    })
    await updateView(db, {
      actor: member.actor,
      now: new Date(now.getTime() + 2),
      viewId: shared.id,
      visibility: "personal",
    })
    await updateView(db, {
      actor: member.actor,
      name: "Private again",
      viewId: shared.id,
    })

    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, shared.id),
    })
    expect(events.map((event) => event.type).sort()).toEqual([
      "view.created",
      "view.updated",
      "view.updated",
    ])
    expect(events[1]?.payload).toBe('{"fields":"name,description,query"}')
    expect(events[2]?.payload).toBe(
      '{"fields":"visibility","visibility":"personal"}',
    )

    await deleteView(db, { actor: owner.actor, viewId: personal.id })
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, personal.id),
      }),
    ).toEqual([])
    const secondShared = await createView(db, {
      actor: owner.actor,
      name: "Delete me",
      now: new Date(now.getTime() + 3),
      query: {},
      visibility: "team",
      teamId: owner.teamId,
    })
    await deleteView(db, { actor: owner.actor, viewId: secondShared.id })
    expect(
      (
        await db.query.activityEvent.findMany({
          where: eq(activityEvent.targetId, secondShared.id),
        })
      )
        .map((event) => event.type)
        .sort(),
    ).toEqual(["view.created", "view.deleted"])
    expect(
      await db.query.view.findFirst({ where: eq(view.id, secondShared.id) }),
    ).toBeUndefined()
  })

  test("stores the normalized query and validates name, visibility and query", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)

    const created = await createView(db, {
      actor: member.actor,
      description: "  Bugs first  ",
      name: "  Urgent bugs ",
      now,
      query: {
        assignee: ["me", "me"],
        label: [],
        order: "priority",
        priority: ["urgent", "high", "urgent"],
        status: ["todo"],
      },
      visibility: "workspace",
    })

    expect(created).toMatchObject({
      description: "Bugs first",
      favorite: false,
      name: "Urgent bugs",
      owner: { id: member.userId, name: "Bruno" },
      query: {
        assignee: ["me"],
        order: "priority",
        priority: ["urgent", "high"],
        status: ["todo"],
      },
      teamId: null,
      visibility: "workspace",
    })
    const row = await db.query.view.findFirst({
      where: eq(view.id, created.id),
    })
    // Deduplicated, empty lists dropped: exactly what the schema accepted.
    expect(JSON.parse(row?.query ?? "")).toEqual(created.query)

    await expect(
      createView(db, {
        actor: owner.actor,
        name: "   ",
        query: {},
        visibility: "personal",
      }),
    ).rejects.toMatchObject({ key: "errors.view.nameRequired" })
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "x".repeat(61),
        query: {},
        visibility: "personal",
      }),
    ).rejects.toMatchObject({ key: "errors.view.nameTooLong" })
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Public",
        query: {},
        visibility: "public",
      }),
    ).rejects.toMatchObject({ key: "errors.view.visibilityInvalid" })
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Bad",
        query: { order: "title" },
        visibility: "personal",
      }),
    ).rejects.toMatchObject({ key: "errors.view.queryInvalid" })
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Bad",
        query: { status: ["todo"], team: "t" },
        visibility: "personal",
      }),
    ).resolves.toMatchObject({ query: { status: ["todo"], team: "t" } })
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetType, "view"),
      }),
    ).toHaveLength(1)
  })

  test("a team view needs a team of the workspace; other visibilities drop it", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)

    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Team",
        query: {},
        visibility: "team",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Team",
        query: {},
        teamId: "not-a-team",
        visibility: "team",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const teamView = await createView(db, {
      actor: owner.actor,
      name: "Platform board",
      query: { layout: "board" },
      teamId: owner.teamId,
      visibility: "team",
    })
    expect(teamView.teamId).toBe(owner.teamId)
    const personal = await createView(db, {
      actor: owner.actor,
      name: "Mine",
      query: {},
      teamId: owner.teamId,
      visibility: "personal",
    })
    expect(personal.teamId).toBeNull()
  })

  test("a personal view of another user is not listed nor found by id; team and workspace views are", async () => {
    const db = createMemoryDb()
    const { member, other, owner } = await seed(db)
    const personal = await createView(db, {
      actor: member.actor,
      name: "Bruno only",
      query: {},
      visibility: "personal",
    })
    const teamView = await createView(db, {
      actor: member.actor,
      name: "Platform",
      query: {},
      teamId: owner.teamId,
      visibility: "team",
    })
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Everyone",
      query: {},
      visibility: "workspace",
    })

    const seenByCarla = await listViews(db, other.actor)
    expect(seenByCarla.map((row) => row.id)).toEqual([shared.id, teamView.id])
    await expect(
      getView(db, { actor: other.actor, viewId: personal.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // Even an admin does not see it.
    await expect(
      getView(db, { actor: owner.actor, viewId: personal.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const seenByBruno = await listViews(db, member.actor)
    expect(seenByBruno.map((row) => row.name)).toEqual([
      "Bruno only",
      "Everyone",
      "Platform",
    ])
  })

  test("views never cross workspaces", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const outsider = await seedOutsider(db, { now })
    const elsewhere = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: outsider.userId,
      workspaceName: "Other Co",
    })
    const foreignActor = await requireActor(db, {
      userId: outsider.userId,
      workspaceId: elsewhere.workspaceId,
    })
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Everyone",
      query: {},
      visibility: "workspace",
    })

    expect(await listViews(db, foreignActor)).toEqual([])
    await expect(
      getView(db, { actor: foreignActor, viewId: shared.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      favoriteView(db, { actor: foreignActor, viewId: shared.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      updateView(db, { actor: foreignActor, name: "Mine", viewId: shared.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // A team of another workspace never backs a team view here.
    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Cross",
        query: {},
        teamId: elsewhere.teamId,
        visibility: "team",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("owner or admin update and delete; another member is refused", async () => {
    const db = createMemoryDb()
    const { member, other, owner } = await seed(db)
    const shared = await createView(db, {
      actor: member.actor,
      name: "Bruno's shared",
      query: { status: ["todo"] },
      visibility: "workspace",
    })

    await expect(
      updateView(db, { actor: other.actor, name: "Hijack", viewId: shared.id }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    await expect(
      deleteView(db, { actor: other.actor, viewId: shared.id }),
    ).rejects.toBeInstanceOf(ForbiddenError)

    const later = new Date(now.getTime() + 1000)
    const renamed = await updateView(db, {
      actor: owner.actor,
      name: "Admin renamed",
      now: later,
      query: { status: ["in_progress"], team: owner.teamId },
      viewId: shared.id,
    })
    expect(renamed).toMatchObject({
      name: "Admin renamed",
      query: { status: ["in_progress"], team: owner.teamId },
      updatedAt: later,
    })
    // Unchanged input is a no-op: updatedAt stays.
    const same = await updateView(db, {
      actor: member.actor,
      name: "Admin renamed",
      now: new Date(later.getTime() + 1000),
      viewId: shared.id,
    })
    expect(same.updatedAt).toEqual(later)
    // Moving to `team` needs the team; back to `personal` drops it.
    await expect(
      updateView(db, {
        actor: member.actor,
        viewId: shared.id,
        visibility: "team",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const teamed = await updateView(db, {
      actor: member.actor,
      teamId: owner.teamId,
      viewId: shared.id,
      visibility: "team",
    })
    expect(teamed).toMatchObject({ teamId: owner.teamId, visibility: "team" })
    const personal = await updateView(db, {
      actor: member.actor,
      viewId: shared.id,
      visibility: "personal",
    })
    expect(personal).toMatchObject({ teamId: null, visibility: "personal" })
    // Now personal to Bruno: the admin cannot even see it.
    await expect(
      deleteView(db, { actor: owner.actor, viewId: shared.id }),
    ).rejects.toBeInstanceOf(NotFoundError)

    await favoriteView(db, { actor: member.actor, viewId: shared.id })
    expect(
      await deleteView(db, { actor: member.actor, viewId: shared.id }),
    ).toEqual({
      id: shared.id,
    })
    expect(
      await db.query.view.findFirst({ where: eq(view.id, shared.id) }),
    ).toBeUndefined()
    expect(await listFavorites(db, member.actor)).toEqual([])
  })

  test("favorites are per user and idempotent under concurrent toggles", async () => {
    const db = createMemoryDb()
    const { member, other, owner } = await seed(db)
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Everyone",
      query: {},
      visibility: "workspace",
    })

    await Promise.all([
      favoriteView(db, { actor: member.actor, viewId: shared.id }),
      favoriteView(db, { actor: member.actor, viewId: shared.id }),
      favoriteView(db, { actor: member.actor, viewId: shared.id }),
    ])
    const favorites = await db.query.favorite.findMany({
      where: and(eq(favorite.kind, "view"), eq(favorite.targetId, shared.id)),
    })
    expect(favorites).toHaveLength(1)
    expect(
      (await getView(db, { actor: member.actor, viewId: shared.id })).favorite,
    ).toBe(true)
    expect(
      (await getView(db, { actor: other.actor, viewId: shared.id })).favorite,
    ).toBe(false)
    expect(
      (await listViews(db, member.actor)).map((row) => row.favorite),
    ).toEqual([true])

    await Promise.all([
      unfavoriteView(db, { actor: member.actor, viewId: shared.id }),
      unfavoriteView(db, { actor: member.actor, viewId: shared.id }),
    ])
    expect(
      (await getView(db, { actor: member.actor, viewId: shared.id })).favorite,
    ).toBe(false)
    await expect(
      unfavoriteView(db, { actor: member.actor, viewId: shared.id }),
    ).resolves.toEqual({ favorite: false, id: shared.id })
  })

  test("favoriting writes the footer favorite of kind view and never view_favorite", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Everyone",
      query: {},
      visibility: "workspace",
    })
    await favoriteView(db, { actor: member.actor, viewId: shared.id })
    expect(
      (await listFavorites(db, member.actor)).map((row) => [
        row.kind,
        row.targetId,
      ]),
    ).toEqual([["view", shared.id]])
    expect(await db.query.viewFavorite.findMany()).toEqual([])

    // The bar's own remove is the same toggle the view list reads back.
    await removeFavorite(db, member.actor, {
      kind: "view",
      targetId: shared.id,
    })
    expect(
      (await getView(db, { actor: member.actor, viewId: shared.id })).favorite,
    ).toBe(false)
  })

  test("each user owns at most userViewsMax views per workspace; another member is not blocked", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    await Promise.all(
      Array.from({ length: userViewsMax - 1 }, (_, index) =>
        createView(db, {
          actor: owner.actor,
          name: `View ${index}`,
          query: {},
          visibility: "personal",
        }),
      ),
    )

    const results = await Promise.allSettled([
      createView(db, {
        actor: owner.actor,
        name: "Last one",
        query: {},
        visibility: "workspace",
      }),
      createView(db, {
        actor: owner.actor,
        name: "One too many",
        query: {},
        visibility: "personal",
      }),
      createView(db, {
        actor: member.actor,
        name: "Someone else's",
        query: {},
        visibility: "personal",
      }),
    ])

    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toBeInstanceOf(ValidationError)
    expect(rejected[0]?.reason).toMatchObject({ key: "errors.view.tooMany" })
    expect(results[2]?.status).toBe("fulfilled")
    const mine = await db.query.view.findMany({
      where: eq(view.ownerUserId, owner.userId),
    })
    expect(mine).toHaveLength(userViewsMax)
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetType, "view"),
      }),
    ).toHaveLength(results[0]?.status === "fulfilled" ? 1 : 0)
  })

  test("the workspace ceiling holds above the per-user quota", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const members = await Promise.all(
      Array.from({ length: workspaceViewsMax / userViewsMax }, () =>
        seedMember(db, { now, role: "member", workspaceId: owner.workspaceId }),
      ),
    )
    for (const person of members) {
      await Promise.all(
        Array.from({ length: userViewsMax }, (_, index) =>
          createView(db, {
            actor: person.actor,
            name: `V${index}`,
            query: {},
            visibility: "personal",
          }),
        ),
      )
    }

    await expect(
      createView(db, {
        actor: owner.actor,
        name: "Over the top",
        query: {},
        visibility: "workspace",
      }),
    ).rejects.toMatchObject({ key: "errors.view.tooManyWorkspace" })
    const all = await db.query.view.findMany({
      where: eq(view.workspaceId, owner.workspaceId),
    })
    expect(all).toHaveLength(workspaceViewsMax)
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetType, "view"),
      }),
    ).toEqual([])
  })

  test("rolls back the shared view when its activity insert cannot commit", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)

    await expect(
      createView(failAtCommit(db), {
        actor: owner.actor,
        name: "Atomic view",
        now,
        query: {},
        visibility: "workspace",
      }),
    ).rejects.toThrow("injected commit failure")
    expect(
      await db.query.view.findMany({
        where: eq(view.workspaceId, owner.workspaceId),
      }),
    ).toEqual([])
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.type, "view.created"),
      }),
    ).toEqual([])
  })

  test("concurrent shared edits claim at most one event", async () => {
    const db = createMemoryDb()
    const { member } = await seed(db)
    const shared = await createView(db, {
      actor: member.actor,
      name: "Shared",
      now,
      query: {},
      visibility: "workspace",
    })

    const attempts = await Promise.allSettled([
      updateView(db, {
        actor: member.actor,
        name: "First edit",
        now: new Date(now.getTime() + 1),
        viewId: shared.id,
      }),
      updateView(db, {
        actor: member.actor,
        description: "Second edit",
        now: new Date(now.getTime() + 2),
        viewId: shared.id,
      }),
    ])
    expect(
      attempts.filter((attempt) => attempt.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      attempts.filter((attempt) => attempt.status === "rejected"),
    ).toHaveLength(1)
    expect(
      await db.query.activityEvent.findMany({
        where: eq(activityEvent.targetId, shared.id),
      }),
    ).toHaveLength(2)
    expect(
      (
        await db.query.activityEvent.findMany({
          where: eq(activityEvent.targetId, shared.id),
        })
      )
        .map((event) => event.type)
        .sort(),
    ).toEqual(["view.created", "view.updated"])
  })

  test.each(["sqlite", "libsql"] as const)(
    "%s only records a team-scoped update when its destination still belongs to the workspace",
    async (driver) => {
      const local =
        driver === "libsql" ? await createLocalLibsqlDb() : undefined
      const db = local?.db ?? createMemoryDb()
      try {
        const { owner } = await seed(db)
        const second = await seedMember(db, {
          now,
          role: "member",
          workspaceId: owner.workspaceId,
        })
        const targetTeamId = `target-${second.userId}`
        await db.insert(team).values({
          createdAt: now,
          id: targetTeamId,
          key: `T${second.userId.slice(0, 6)}`,
          name: "Target",
          updatedAt: now,
          workspaceId: owner.workspaceId,
        })
        const otherWorkspace = await createWorkspaceWithOwner(db, {
          now,
          teamKey: "OTH",
          teamName: "Other",
          userId: second.userId,
          workspaceName: "Other workspace",
        })

        const workspaceView = await createView(db, {
          actor: owner.actor,
          name: "Workspace view",
          now,
          query: {},
          visibility: "workspace",
        })
        const beforeSuccess = await countViewEvents(db, workspaceView.id)
        const succeeded = await updateView(
          beforeFirstAtomicWrite(db, async () => undefined),
          {
            actor: owner.actor,
            teamId: owner.teamId,
            viewId: workspaceView.id,
            visibility: "team",
          },
        )
        expect(succeeded).toMatchObject({
          teamId: owner.teamId,
          visibility: "team",
        })
        expect(await countViewEvents(db, workspaceView.id)).toBe(
          beforeSuccess + 1,
        )

        const lostVisibilityView = await createView(db, {
          actor: owner.actor,
          name: "Lost visibility view",
          now,
          query: {},
          visibility: "workspace",
        })
        const visibilityBefore = await countViewEvents(
          db,
          lostVisibilityView.id,
        )
        await expect(
          updateView(
            beforeFirstAtomicWrite(db, async () => {
              await db
                .update(team)
                .set({ workspaceId: otherWorkspace.workspaceId })
                .where(eq(team.id, owner.teamId))
            }),
            {
              actor: owner.actor,
              teamId: owner.teamId,
              viewId: lostVisibilityView.id,
              visibility: "team",
            },
          ),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          key: "errors.common.conflict",
          status: 409,
        })
        expect(
          await getView(db, {
            actor: owner.actor,
            viewId: lostVisibilityView.id,
          }),
        ).toMatchObject({
          teamId: null,
          visibility: "workspace",
        })
        expect(await countViewEvents(db, lostVisibilityView.id)).toBe(
          visibilityBefore,
        )

        await db
          .update(team)
          .set({ workspaceId: owner.workspaceId })
          .where(eq(team.id, owner.teamId))
        const teamView = await createView(db, {
          actor: owner.actor,
          name: "Team view",
          now,
          query: {},
          teamId: owner.teamId,
          visibility: "team",
        })
        const reassignmentBefore = await countViewEvents(db, teamView.id)
        await expect(
          updateView(
            beforeFirstAtomicWrite(db, async () => {
              await db
                .update(team)
                .set({ workspaceId: otherWorkspace.workspaceId })
                .where(eq(team.id, targetTeamId))
            }),
            {
              actor: owner.actor,
              teamId: targetTeamId,
              viewId: teamView.id,
            },
          ),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          key: "errors.common.conflict",
          status: 409,
        })
        expect(
          await getView(db, { actor: owner.actor, viewId: teamView.id }),
        ).toMatchObject({
          teamId: owner.teamId,
          visibility: "team",
        })
        expect(await countViewEvents(db, teamView.id)).toBe(reassignmentBefore)

        const deletedTeamView = await createView(db, {
          actor: owner.actor,
          name: "Deleted destination view",
          now,
          query: {},
          visibility: "workspace",
        })
        await db
          .update(team)
          .set({ workspaceId: owner.workspaceId })
          .where(eq(team.id, targetTeamId))
        const deletionBefore = await countViewEvents(db, deletedTeamView.id)
        await expect(
          updateView(
            beforeFirstAtomicWrite(db, async () => {
              await db.delete(team).where(eq(team.id, targetTeamId))
            }),
            {
              actor: owner.actor,
              teamId: targetTeamId,
              viewId: deletedTeamView.id,
              visibility: "team",
            },
          ),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          key: "errors.common.conflict",
          status: 409,
        })
        expect(
          await getView(db, { actor: owner.actor, viewId: deletedTeamView.id }),
        ).toMatchObject({
          teamId: null,
          visibility: "workspace",
        })
        expect(await countViewEvents(db, deletedTeamView.id)).toBe(
          deletionBefore,
        )
      } finally {
        local?.close()
      }
    },
  )

  test("an admin cannot turn someone else's shared view personal", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const shared = await createView(db, {
      actor: member.actor,
      name: "Shared",
      query: {},
      visibility: "workspace",
    })

    await expect(
      updateView(db, {
        actor: owner.actor,
        viewId: shared.id,
        visibility: "personal",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(
      (
        await db.query.activityEvent.findMany({
          where: eq(activityEvent.targetId, shared.id),
        })
      ).map((event) => event.type),
    ).toEqual(["view.created"])
    // Other edits by the admin still work and the view stays visible.
    await expect(
      updateView(db, {
        actor: owner.actor,
        name: "Renamed",
        viewId: shared.id,
      }),
    ).resolves.toMatchObject({ name: "Renamed", visibility: "workspace" })
  })

  test("an admin demoted between the read and the write changes nothing", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const admin = await seedMember(db, {
      now,
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const shared = await createView(db, {
      actor: member.actor,
      name: "Shared",
      query: {},
      visibility: "workspace",
    })
    const demoteFirst = beforeFirstWrite(db, async () => {
      await db
        .update(workspaceMembership)
        .set({ role: "member" })
        .where(eq(workspaceMembership.userId, admin.userId))
    })

    await expect(
      updateView(demoteFirst, {
        actor: admin.actor,
        name: "Hijacked",
        viewId: shared.id,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(
      (await getView(db, { actor: member.actor, viewId: shared.id })).name,
    ).toBe("Shared")
    await expect(
      deleteView(
        beforeFirstWrite(db, async () => {
          await db
            .delete(workspaceMembership)
            .where(eq(workspaceMembership.userId, admin.userId))
        }),
        { actor: { ...admin.actor, role: "admin" }, viewId: shared.id },
      ),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(
      await db.query.view.findFirst({ where: eq(view.id, shared.id) }),
    ).toBeDefined()
    expect(
      (
        await db.query.activityEvent.findMany({
          where: eq(activityEvent.targetId, shared.id),
        })
      ).map((event) => event.type),
    ).toEqual(["view.created"])
  })

  test("a view made personal by its owner between an admin's read and write is not found", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const shared = await createView(db, {
      actor: member.actor,
      name: "Shared",
      query: {},
      visibility: "workspace",
    })
    const hideFirst = beforeFirstWrite(db, async () => {
      await db
        .update(view)
        .set({ visibility: "personal" })
        .where(eq(view.id, shared.id))
    })

    await expect(
      updateView(hideFirst, {
        actor: owner.actor,
        name: "Too late",
        viewId: shared.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      deleteView(
        beforeFirstWrite(db, async () => undefined),
        { actor: owner.actor, viewId: shared.id },
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(
      await getView(db, { actor: member.actor, viewId: shared.id }),
    ).toMatchObject({ name: "Shared", visibility: "personal" })
    expect(
      (
        await db.query.activityEvent.findMany({
          where: eq(activityEvent.targetId, shared.id),
        })
      ).map((event) => event.type),
    ).toEqual(["view.created"])
  })
})

async function countViewEvents(db: AppDatabase, viewId: string) {
  return (
    await db.query.activityEvent.findMany({
      where: eq(activityEvent.targetId, viewId),
    })
  ).length
}

async function createLocalLibsqlDb() {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-view-libsql-"))
  const client = createClient({ url: `file:${join(directory, "test.db")}` })
  try {
    await applyMigrations(client, defaultMigrationsDir())
    return {
      close() {
        client.close()
        rmSync(directory, { force: true, recursive: true })
      },
      db: drizzleLibsql(client, { schema }),
    }
  } catch (error) {
    client.close()
    rmSync(directory, { force: true, recursive: true })
    throw error
  }
}

/**
 * Runs `interleave` before an atomic batch starts, or before a direct
 * update/delete statement, so a test can slip a concurrent change between the
 * read and write. The builder chain is wrapped until it is awaited.
 */
function beforeFirstWrite(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  let pending: Promise<void> | null = null
  const delay = (query: object): unknown =>
    new Proxy(query, {
      get(target, key, receiver) {
        const inner = Reflect.get(target, key, receiver)
        if (key === "then") {
          return (
            resolve: (value: unknown) => unknown,
            reject: (error: unknown) => unknown,
          ) =>
            (pending as Promise<void>)
              .then(() => target as Promise<unknown>)
              .then(resolve, reject)
        }
        if (typeof inner !== "function") return inner
        return (...args: unknown[]) => {
          const result = inner.apply(target, args)
          return result && typeof result === "object" ? delay(result) : result
        }
      },
    })
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === "run") {
        return (...args: unknown[]) => {
          if (pending === null) {
            pending = interleave()
            return pending.then(() =>
              (value as (...a: unknown[]) => unknown).apply(target, args),
            )
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args)
        }
      }
      if ((prop === "update" || prop === "delete") && pending === null) {
        return (...args: unknown[]) => {
          pending = interleave()
          const builder = (value as (...a: unknown[]) => object).apply(
            target,
            args,
          )
          return delay(builder)
        }
      }
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as AppDatabase
}

function beforeFirstAtomicWrite(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  let interleaved = false
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop === "batch" && typeof value === "function") {
        return (...args: unknown[]) => {
          if (interleaved) return value.apply(target, args)
          interleaved = true
          return interleave().then(() => value.apply(target, args))
        }
      }
      if (prop === "run" && typeof value === "function") {
        return (...args: unknown[]) => {
          if (interleaved) return value.apply(target, args)
          interleaved = true
          return interleave().then(() => value.apply(target, args))
        }
      }
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as AppDatabase
}
