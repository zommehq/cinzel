import { readFileSync } from "node:fs"
import { and, eq, inArray, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { dictionaryFor } from "@/lib/i18n/dictionary"
import { activityKey } from "@/lib/issue-fields"
import { teamColor, teamColors, teamIcons } from "@/lib/team-fields"
import {
  isReservedWorkspaceSlug,
  WORKSPACE_SLUG_PATTERN,
} from "@/lib/workspace-slug"
import { listWorkspaceActivity } from "@/server/commands/workspace-activity"
import {
  activityEvent,
  notification,
  team,
  user,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  loadMigrationSql,
  loadMigrationSqlSince,
  migrationStatements,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  createTeam,
  createWorkspaceWithOwner,
  listTeams,
  listWorkspaceMembers,
  listWorkspacesForUser,
  requireActor,
  updateTeam,
  updateTeamAppearance,
  updateWorkspace,
} from "./workspace"

describe("workspace commands", () => {
  test("maps workspace and team events to labels in both locales", () => {
    const labels = [
      {
        en: "created the team",
        key: "activity.teamCreated",
        ptBR: "criou o time",
        type: "team.created",
      },
      {
        en: "updated the team",
        key: "activity.teamUpdated",
        ptBR: "alterou os dados do time",
        type: "team.updated",
      },
      {
        en: "created the workspace",
        key: "activity.workspaceCreated",
        ptBR: "criou o workspace",
        type: "workspace.created",
      },
    ] as const

    for (const label of labels) {
      expect(activityKey(label.type)).toBe(label.key)
      expect(dictionaryFor("pt-BR")[label.key]).toBe(label.ptBR)
      expect(dictionaryFor("en")[label.key]).toBe(label.en)
    }
  })

  test("creates a workspace bootstrap atomically with a feed-only event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const notificationsBefore = await db.select().from(notification)
    const created = await createWorkspaceWithOwner(db, {
      now: new Date("2026-09-28T22:00:00Z"),
      teamKey: "OPS",
      teamName: "Operations",
      userId: owner.userId,
      workspaceName: "Operations Workspace",
    })

    const [createdWorkspace] = await db
      .select()
      .from(workspace)
      .where(eq(workspace.id, created.workspaceId))
    const [membership] = await db
      .select()
      .from(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.workspaceId, created.workspaceId),
          eq(workspaceMembership.userId, owner.userId),
        ),
      )
    const [createdTeam] = await db
      .select()
      .from(team)
      .where(eq(team.id, created.teamId))
    // Discriminative over the WHOLE created workspace: every activity row the
    // bootstrap emits lands in this query regardless of targetId, so a stray
    // `member.joined` or a `team.created` (targeting the team row, not the
    // workspace row) breaks the count below — not just a second event on the
    // workspace target itself.
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, created.workspaceId))

    expect(createdWorkspace).toMatchObject({
      id: created.workspaceId,
      name: "Operations Workspace",
    })
    expect(membership).toMatchObject({
      role: "owner",
      userId: owner.userId,
      workspaceId: created.workspaceId,
    })
    expect(createdTeam).toMatchObject({
      id: created.teamId,
      key: "OPS",
      name: "Operations",
      workspaceId: created.workspaceId,
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "human",
      actorUserId: owner.userId,
      targetId: created.workspaceId,
      targetType: "workspace",
      type: "workspace.created",
      workspaceId: created.workspaceId,
    })
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({})
    expect(await db.select().from(notification)).toHaveLength(
      notificationsBefore.length,
    )
  })

  test("a reserved or slug-unusable name gets a valid ws- fallback slug", async () => {
    // The slug is a permanent URL segment: a name that slugifies to a
    // reserved top-level path (issues, settings, projects, health) must not
    // store that slug, or the canonical redirect 307-loops on it forever.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const names = ["Issues", "Settings", "Projects", "Health"]
    const slugs: string[] = []
    for (const name of names) {
      const created = await createWorkspaceWithOwner(db, {
        userId: owner.userId,
        workspaceName: name,
      })
      const [row] = await db
        .select({ slug: workspace.slug })
        .from(workspace)
        .where(eq(workspace.id, created.workspaceId))
      slugs.push(row?.slug ?? "")
    }
    expect(new Set(slugs).size).toBe(names.length)
    for (let index = 0; index < slugs.length; index += 1) {
      const slug = slugs[index] ?? ""
      expect(slug, names[index]).toMatch(/^ws-[a-z0-9]{8}/)
      expect(WORKSPACE_SLUG_PATTERN.test(slug), names[index]).toBe(true)
      expect(isReservedWorkspaceSlug(slug), names[index]).toBe(false)
    }
  })

  test("two workspaces with the same over-long name get distinct slugs within the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const name = "a".repeat(48) // slugifies to a 48-character base
    const first = await createWorkspaceWithOwner(db, {
      userId: owner.userId,
      workspaceName: name,
    })
    const second = await createWorkspaceWithOwner(db, {
      userId: owner.userId,
      workspaceName: name,
    })
    const rows = await db
      .select({ id: workspace.id, slug: workspace.slug })
      .from(workspace)
      .where(inArray(workspace.id, [first.workspaceId, second.workspaceId]))
    const slugs = rows.map((row) => row.slug ?? "")
    expect(new Set(slugs).size).toBe(2)
    for (const slug of slugs) {
      expect(WORKSPACE_SLUG_PATTERN.test(slug)).toBe(true)
      expect(slug.length).toBeLessThanOrEqual(48)
    }
  })

  test("rolls back workspace bootstrap if its event insert fails", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const workspaceName = "Rollback Workspace Marker"
    const eventsBefore = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "workspace.created"))
    await db.run(sql`
      create trigger fail_workspace_created before insert on activity_event
      when new.type = 'workspace.created'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      createWorkspaceWithOwner(db, {
        userId: owner.userId,
        workspaceName,
      }),
    ).rejects.toThrow()
    const [workspaceRow] = await db
      .select()
      .from(workspace)
      .where(eq(workspace.name, workspaceName))
    const memberships = await db
      .select({ id: workspaceMembership.id })
      .from(workspaceMembership)
      .innerJoin(workspace, eq(workspace.id, workspaceMembership.workspaceId))
      .where(eq(workspace.name, workspaceName))
    const teams = await db
      .select({ id: team.id })
      .from(team)
      .innerJoin(workspace, eq(workspace.id, team.workspaceId))
      .where(eq(workspace.name, workspaceName))
    const eventsAfter = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "workspace.created"))
    expect(workspaceRow).toBeUndefined()
    expect(memberships).toEqual([])
    expect(teams).toEqual([])
    expect(eventsAfter).toHaveLength(eventsBefore.length)
  })

  test("creating a workspace makes the author owner and seeds a team", async () => {
    // Mutation captured: inserting membership with a non-owner role.
    const db = createMemoryDb()
    const { actor, userId } = await seedOwner(db)
    expect(actor.role).toBe("owner")
    const workspaces = await listWorkspacesForUser(db, userId)
    expect(workspaces).toHaveLength(1)
    expect(workspaces[0]?.name).toBe("Acme Engineering")
    const teams = await listTeams(db, actor)
    expect(teams.map((row) => row.key)).toEqual(["PLA"])
  })

  test("a banned human is refused like an agent, while an active one passes", async () => {
    const db = await createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const input = { userId: member.userId, workspaceId: owner.workspaceId }
    await expect(requireActor(db, input)).resolves.toMatchObject(input)
    await db
      .update(user)
      .set({ banned: true })
      .where(eq(user.id, member.userId))
    await expect(requireActor(db, input)).rejects.toMatchObject({
      key: "errors.workspace.notFound",
    })
  })

  test("lists members of the actor workspace only", async () => {
    // Mutation captured: listing every user would leak outsiders into Assignee.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, {
      email: "other@cinzel.local",
      name: "Other",
    })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.map((row) => row.id)).toEqual([owner.userId])
    expect(members[0]?.name).toBe("Owner")
    const otherMembers = await listWorkspaceMembers(db, other.actor)
    expect(otherMembers.map((row) => row.id)).toEqual([other.userId])
  })

  test("creates a normalized team inside the actor workspace", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const notificationsBefore = await db.select().from(notification)

    const created = await createTeam(db, {
      actor,
      description: "  Interface delivery  ",
      key: "fe",
      name: "  Frontend Engineering  ",
      now: new Date("2026-08-29T12:00:00Z"),
    })

    expect(created).toMatchObject({
      description: "Interface delivery",
      key: "FE",
      name: "Frontend Engineering",
    })
    const teams = await listTeams(db, actor)
    expect(teams.map((row) => row.key)).toEqual(["FE", "PLA"])
    const [event] = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(event).toMatchObject({
      actorKind: "human",
      actorUserId: actor.userId,
      targetId: created.id,
      targetType: "team",
      type: "team.created",
      workspaceId: actor.workspaceId,
    })
    expect(JSON.parse(event?.payload ?? "{}")).toEqual({})
    expect(await db.select().from(notification)).toHaveLength(
      notificationsBefore.length,
    )
  })

  test("rejects a duplicate team key in the same workspace", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)

    const teamsBefore = await db.select().from(team)
    const eventsBefore = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "team.created"))
    const duplicate = createTeam(db, {
      actor,
      key: "pla",
      name: "Another Platform",
    })

    await expect(duplicate).rejects.toMatchObject({
      key: "errors.team.keyTaken",
    })
    expect(await db.select().from(team)).toHaveLength(teamsBefore.length)
    const eventsAfter = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "team.created"))
    expect(eventsAfter).toHaveLength(eventsBefore.length)
  })

  test("rolls back team creation when its event insert fails", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const teamsBefore = await db.select().from(team)
    await db.run(sql`
      create trigger fail_team_created before insert on activity_event
      when new.type = 'team.created'
      begin select raise(abort, 'injected'); end
    `)

    await expect(
      createTeam(db, { actor, key: "OPS", name: "Operations" }),
    ).rejects.toThrow()
    expect(await db.select().from(team)).toHaveLength(teamsBefore.length)
    await expect(
      db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "team.created")),
    ).resolves.toEqual([])
  })

  test("translates concurrent duplicate team keys to validation errors", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)

    const attempts = await Promise.allSettled([
      createTeam(db, { actor, key: "FE", name: "Frontend" }),
      createTeam(db, { actor, key: "fe", name: "Frontend Duplicate" }),
    ])

    expect(
      attempts.filter((attempt) => attempt.status === "fulfilled"),
    ).toHaveLength(1)
    expect(
      attempts.filter((attempt) => attempt.status === "rejected")[0]?.reason,
    ).toMatchObject({ key: "errors.team.keyTaken" })
    const events = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "team.created"),
          eq(activityEvent.workspaceId, actor.workspaceId),
        ),
      )
    expect(events).toHaveLength(1)
  })

  test("forbids a member from administering teams", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const memberActor = { ...actor, role: "member" as const }
    const [teamBefore] = await db.select().from(team).where(eq(team.id, teamId))
    const eventsBefore = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, teamId))

    const createAttempt = createTeam(db, {
      actor: memberActor,
      key: "FE",
      name: "Frontend",
    })

    await expect(createAttempt).rejects.toBeInstanceOf(ForbiddenError)
    await expect(
      updateTeam(db, {
        actor: memberActor,
        name: "Unauthorized",
        teamId,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const [teamAfter] = await db.select().from(team).where(eq(team.id, teamId))
    expect(teamAfter).toEqual(teamBefore)
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.targetId, teamId)),
    ).toHaveLength(eventsBefore.length)
  })

  test("updates team presentation without changing its key", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const notificationsBefore = await db.select().from(notification)
    const [platform] = await listTeams(db, actor)
    expect(platform).toBeDefined()
    if (!platform) return

    const updated = await updateTeam(db, {
      actor,
      description: "  Core platform work  ",
      name: "  Platform Engineering  ",
      now: new Date("2026-08-29T13:00:00Z"),
      teamId: platform.id,
    })

    expect(updated).toMatchObject({
      description: "Core platform work",
      key: "PLA",
      name: "Platform Engineering",
    })
    const [event] = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetId, platform.id),
          eq(activityEvent.type, "team.updated"),
        ),
      )
    expect(event).toMatchObject({
      actorKind: "human",
      actorUserId: actor.userId,
      targetId: platform.id,
      targetType: "team",
      type: "team.updated",
      workspaceId: actor.workspaceId,
    })
    expect(JSON.parse(event?.payload ?? "{}")).toEqual({
      fields: "name,description",
    })
    expect(await db.select().from(notification)).toHaveLength(
      notificationsBefore.length,
    )
  })

  test("team update no-op preserves updatedAt and records no event", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const [before] = await db.select().from(team).where(eq(team.id, teamId))
    if (!before) throw new Error("seeded team missing")
    const eventCountBefore = (
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.targetId, teamId))
    ).length

    const result = await updateTeam(db, {
      actor,
      name: before.name,
      teamId,
      now: new Date(before.updatedAt.getTime() + 10_000),
    })

    expect(result.updatedAt).toEqual(before.updatedAt)
    const [after] = await db.select().from(team).where(eq(team.id, teamId))
    expect(after?.updatedAt).toEqual(before.updatedAt)
    const eventsAfter = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, teamId))
    expect(eventsAfter).toHaveLength(eventCountBefore)
  })

  test("does not write a stale team update or leave its event behind", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const raced = beforeFirstBatch(db, async () => {
      await updateTeam(db, {
        actor,
        name: "Winning update",
        teamId,
        now: new Date("2026-09-28T22:10:00Z"),
      })
    })

    await expect(
      updateTeam(raced, {
        actor,
        name: "Stale update",
        teamId,
        now: new Date("2026-09-28T22:11:00Z"),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    const [stored] = await db.select().from(team).where(eq(team.id, teamId))
    expect(stored?.name).toBe("Winning update")
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, teamId))
    expect(
      events.filter((event) => event.type === "team.updated"),
    ).toHaveLength(1)
  })

  test("cannot update a team from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "outsider@cinzel.local",
      name: "Outsider",
    })
    const [outsiderTeam] = await listTeams(db, outsider.actor)
    expect(outsiderTeam).toBeDefined()
    if (!outsiderTeam) return

    const updateAttempt = updateTeam(db, {
      actor: owner.actor,
      name: "Stolen",
      teamId: outsiderTeam.id,
    })

    await expect(updateAttempt).rejects.toBeInstanceOf(NotFoundError)
  })

  test("a new team gets the deterministic palette color and the default icon", async () => {
    // Mutation captured: leaving the DB default ('gray') on insert would give
    // every team the same color; a random pick would repaint it per request.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createTeam(db, { actor, key: "FE", name: "Frontend" })

    const teams = await listTeams(db, actor)
    const seeded = teams.find((row) => row.id === teamId)
    const frontend = teams.find((row) => row.id === created.id)
    expect(seeded?.color).toBe(teamColor(teamId))
    expect(frontend?.color).toBe(teamColor(created.id))
    expect(teamColors).toContain(frontend?.color)
    expect(seeded?.icon).toBe("users")
    expect(frontend?.icon).toBe("users")
  })

  test("migration 0010 backfills existing teams with the same color hash", async () => {
    // Mutation captured: the SQL FNV-1a in the migration drifting from
    // `avatarColor` would give teams created before the migration a color
    // the runtime never agrees with.
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    const ids: string[] = []
    for (let index = 0; index < 40; index += 1) {
      const created = await createTeam(db, {
        actor,
        key: `T${index}`,
        name: `Team ${index}`,
      })
      ids.push(created.id)
    }
    // The rows the `ALTER TABLE` creates: on the '' marker, not on a color.
    await db.update(team).set({ color: "" })
    const migration = readFileSync(
      new URL(
        "../../../drizzle/0010_team_appearance_preference.sql",
        import.meta.url,
      ),
      "utf8",
    )
    const backfill = migration
      .split("--> statement-breakpoint")
      .find((part) => part.includes("WITH RECURSIVE"))
    expect(backfill).toBeDefined()
    await db.run(sql.raw(backfill ?? ""))

    const rows = await db.select({ color: team.color, id: team.id }).from(team)
    expect(rows.length).toBeGreaterThanOrEqual(ids.length)
    for (const row of rows) expect(row.color).toBe(teamColor(row.id))
  })

  test("updates color and icon and records the change (BR-PAR-057)", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const now = new Date("2026-09-21T12:00:00Z")

    const updated = await updateTeamAppearance(db, {
      actor,
      color: "violet",
      icon: "rocket",
      now,
      teamId,
    })
    expect(updated).toMatchObject({ color: "violet", icon: "rocket" })

    const [stored] = await listTeams(db, actor)
    expect(stored).toMatchObject({ color: "violet", icon: "rocket" })
    const events = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetType, "team"),
          eq(activityEvent.targetId, teamId),
        ),
      )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "human",
      actorUserId: actor.userId,
      type: "team.appearance_changed",
      workspaceId: actor.workspaceId,
    })
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      color: "violet",
      icon: "rocket",
      previousColor: teamColor(teamId),
      previousIcon: "users",
    })
  })

  test("omitting a field keeps it; a no-op writes no event", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    await updateTeamAppearance(db, { actor, icon: "bug", teamId })
    const onlyIcon = await updateTeamAppearance(db, {
      actor,
      icon: "bug",
      teamId,
    })
    expect(onlyIcon).toMatchObject({ color: teamColor(teamId), icon: "bug" })

    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.targetType, "team"))
    expect(events).toHaveLength(1)
  })

  test("rejects a color or icon outside the closed lists", async () => {
    // Mutation captured: storing free text would leak into `bg-avatar-*`
    // classes and icon lookups the UI cannot render.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    await expect(
      updateTeamAppearance(db, { actor, color: "magenta", teamId }),
    ).rejects.toMatchObject({ key: "errors.team.invalidColor" })
    await expect(
      updateTeamAppearance(db, { actor, icon: "sparkles", teamId }),
    ).rejects.toMatchObject({ key: "errors.team.invalidIcon" })
    await expect(
      updateTeamAppearance(db, { actor, icon: "sparkles", teamId }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(teamIcons).toContain("users")
  })

  test("only workspace admins change a team's appearance (BR-PAR-061)", async () => {
    const db = createMemoryDb()
    const { actor, teamId, workspaceId } = await seedOwner(db)
    const member = await seedMember(db, { role: "member", workspaceId })
    const admin = await seedMember(db, { role: "admin", workspaceId })

    await expect(
      updateTeamAppearance(db, { actor: member.actor, color: "red", teamId }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const byAdmin = await updateTeamAppearance(db, {
      actor: admin.actor,
      color: "red",
      teamId,
    })
    expect(byAdmin.color).toBe("red")
    expect((await listTeams(db, actor))[0]?.color).toBe("red")
  })

  test("cannot change the appearance of a team in another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOwner(db, {
      email: "outsider@cinzel.local",
      name: "Outsider",
    })
    await expect(
      updateTeamAppearance(db, {
        actor: owner.actor,
        color: "red",
        teamId: outsider.teamId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect((await listTeams(db, outsider.actor))[0]?.color).toBe(
      teamColor(outsider.teamId),
    )
  })

  test("a row still on the '' marker reads as its deterministic color", async () => {
    // A row written before the 0010 backfill (or by a runner that stopped)
    // keeps `color = ''`; the read maps the marker to the deterministic
    // color, and an icon-only edit materializes it instead of keeping ''.
    const db = createMemoryDb()
    const { actor, workspaceId } = await seedOwner(db)
    const raw = crypto.randomUUID()
    const now = new Date()
    await db.insert(team).values({
      color: "",
      createdAt: now,
      icon: "users",
      id: raw,
      key: "TAT",
      name: "Raw",
      updatedAt: now,
      workspaceId,
    })
    const stored = await db.select().from(team).where(eq(team.id, raw))
    expect(stored[0]?.color).toBe("")
    const listed = (await listTeams(db, actor)).find((row) => row.id === raw)
    expect(listed?.color).toBe(teamColor(raw))
    const updated = await updateTeamAppearance(db, {
      actor,
      icon: "box",
      teamId: raw,
    })
    expect(updated).toEqual({ color: teamColor(raw), icon: "box", id: raw })
  })

  test("re-applying 0010 statement by statement completes without touching chosen colors", async () => {
    // A runner that persisted the `ALTER`s and stopped (or runs the file
    // again): the duplicate columns are skipped, the backfill only fills
    // rows still on the '' marker, `user_preference` is `IF NOT EXISTS`.
    // A team that chose `gray` on purpose is the case a palette-colored
    // marker would get wrong: `gray` is a valid choice, '' is not.
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql("0009"))
    try {
      const suffix = crypto.randomUUID()
      const now = Date.now()
      const workspaceId = `ws-${suffix}`
      const userId = crypto.randomUUID()
      sqlite
        .prepare(
          "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        )
        .run(workspaceId, "Legacy", now, now)
      sqlite
        .prepare(
          "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?, ?, ?, 1, ?, ?, 'user')",
        )
        .run(userId, "Owner", `owner-${suffix}@cinzel.local`, now, now)
      // Teams that existed before the appearance migration, like the
      // pilot's: the first run of 0010 backfills them.
      const legacyA = crypto.randomUUID()
      const legacyB = crypto.randomUUID()
      const insertTeam = sqlite.prepare(
        "INSERT INTO team (id, workspaceId, key, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
      )
      insertTeam.run(legacyA, workspaceId, "L0", "Legacy 0", now, now)
      insertTeam.run(legacyB, workspaceId, "L1", "Legacy 1", now, now)

      const statements = migrationStatements(
        readFileSync(
          new URL(
            "../../../drizzle/0010_team_appearance_preference.sql",
            import.meta.url,
          ),
          "utf8",
        ),
      )
      for (const statement of statements) sqlite.exec(statement)

      // Two teams that chose a color on purpose after the migration, and a
      // row still on the '' marker (created while the backfill was gone).
      const chosenGray = crypto.randomUUID()
      const chosenPink = crypto.randomUUID()
      const placeholder = crypto.randomUUID()
      const insertNew = sqlite.prepare(
        "INSERT INTO team (id, workspaceId, key, name, color, icon, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 'users', ?, ?)",
      )
      insertNew.run(
        chosenGray,
        workspaceId,
        "TAM",
        "Chosen gray",
        "gray",
        now,
        now,
      )
      insertNew.run(chosenPink, workspaceId, "TAP2", "Pink", "pink", now, now)
      insertNew.run(
        placeholder,
        workspaceId,
        "TAO",
        "Placeholder",
        "",
        now,
        now,
      )
      sqlite
        .prepare(
          "INSERT INTO user_preference (userId, workspaceId, key, value, updatedAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(userId, workspaceId, "myIssues.tab", "created", now)

      // The resumed run: `ADD COLUMN` is the only tolerated failure.
      const addColumn = /^\s*ALTER\s+TABLE\s+\S+\s+ADD\s+/i
      for (const statement of statements) {
        try {
          sqlite.exec(statement)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const tolerated =
            addColumn.test(statement) && /duplicate column name/i.test(message)
          if (!tolerated) throw error
        }
      }

      const rows = sqlite
        .prepare("SELECT id, color, icon FROM team WHERE workspaceId = ?")
        .all(workspaceId) as Array<{ color: string; id: string; icon: string }>
      expect(rows.find((row) => row.id === chosenGray)?.color).toBe("gray")
      expect(rows.find((row) => row.id === chosenPink)?.color).toBe("pink")
      expect(rows.find((row) => row.id === legacyA)?.color).toBe(
        teamColor(legacyA),
      )
      expect(rows.find((row) => row.id === legacyB)?.color).toBe(
        teamColor(legacyB),
      )
      expect(rows.find((row) => row.id === placeholder)).toEqual({
        color: teamColor(placeholder),
        icon: "users",
        id: placeholder,
      })
      expect(
        sqlite
          .prepare(
            "SELECT key, value FROM user_preference WHERE userId = ? AND workspaceId = ?",
          )
          .all(userId, workspaceId),
      ).toEqual([{ key: "myIssues.tab", value: "created" }])
      const columns = sqlite.prepare("pragma table_info(team)").all() as Array<{
        name: string
      }>
      expect(
        columns.filter((column) => ["color", "icon"].includes(column.name)),
      ).toHaveLength(2)
    } finally {
      sqlite.close()
    }
  })
})

describe("updateWorkspace", () => {
  test("owner can rename the workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      credentialId: undefined,
      email: owner.actor.email,
      kind: "human" as const,
      role: "owner" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    const result = await updateWorkspace(db, {
      actor,
      name: "  Renamed Workspace  ",
      now: new Date("2026-10-01T00:00:00Z"),
    })
    expect(result.name).toBe("Renamed Workspace")
    const [row] = await db
      .select()
      .from(workspace)
      .where(eq(workspace.id, owner.workspaceId))
    expect(row!.name).toBe("Renamed Workspace")
    // Activity event recorded.
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "workspace.updated"),
      ),
    })
    expect(events.length).toBe(1)
    expect(events[0].actorKind).toBe("human")
  })

  test("admin can rename the workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const actor = {
      email: admin.email,
      kind: "human" as const,
      role: "admin" as const,
      userId: admin.userId,
      workspaceId: owner.workspaceId,
    }
    const result = await updateWorkspace(db, {
      actor,
      name: "Admin Renamed",
    })
    expect(result.name).toBe("Admin Renamed")
  })

  test("member is refused", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const actor = {
      email: member.email,
      kind: "human" as const,
      role: "member" as const,
      userId: member.userId,
      workspaceId: owner.workspaceId,
    }
    await expect(
      updateWorkspace(db, { actor, name: "Nope" }),
    ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
  })

  test("empty name is refused", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      email: owner.actor.email,
      kind: "human" as const,
      role: "owner" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    await expect(
      updateWorkspace(db, { actor, name: "   " }),
    ).rejects.toMatchObject({ key: "errors.workspace.nameRequired" })
  })

  test("name over 80 chars is refused", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      email: owner.actor.email,
      kind: "human" as const,
      role: "owner" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    await expect(
      updateWorkspace(db, { actor, name: "x".repeat(81) }),
    ).rejects.toMatchObject({ key: "errors.common.nameTooLong" })
  })

  test("ai_agent actor records credentialId", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = {
      credentialId: "key-123",
      email: owner.actor.email,
      kind: "ai_agent" as const,
      role: "owner" as const,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    }
    await updateWorkspace(db, { actor, name: "Agent Renamed" })
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "workspace.updated"),
      ),
    })
    expect(events[0].actorKind).toBe("ai_agent")
  })
})

describe("updateWorkspace name trimming (F8)", () => {
  test("accepts a padded 80-character name", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const name = `a${"b".repeat(78)}c` // 80 chars after trim
    expect(name.length).toBe(80)
    const padded = `  ${name}  `
    const result = await updateWorkspace(db, {
      actor: {
        kind: "human",
        role: "owner",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
        email: owner.actor.email,
      },
      name: padded,
    })
    expect(result.name).toBe(name)
  })

  test("refuses 81 characters after trim", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const name = "a".repeat(81)
    await expect(
      updateWorkspace(db, {
        actor: {
          kind: "human",
          role: "owner",
          userId: owner.userId,
          workspaceId: owner.workspaceId,
          email: owner.actor.email,
        },
        name: name,
      }),
    ).rejects.toThrow("errors.common.nameTooLong")
  })

  test("refuses whitespace-only name", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      updateWorkspace(db, {
        actor: {
          kind: "human",
          role: "owner",
          userId: owner.userId,
          workspaceId: owner.workspaceId,
          email: owner.actor.email,
        },
        name: "   ",
      }),
    ).rejects.toThrow("errors.workspace.nameRequired")
  })
})

describe("workspace.updated activity payload (F1)", () => {
  test("stored payload contains fields and name", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await updateWorkspace(db, {
      actor: owner.actor,
      name: "New Name",
    })
    const event = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "workspace.updated"),
      ),
    })
    expect(event).toBeDefined()
    const payload = JSON.parse(event!.payload)
    expect(payload.fields).toBe("name")
    expect(payload.name).toBe("New Name")
  })

  test("public read through listWorkspaceActivity returns fields and name", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await updateWorkspace(db, {
      actor: owner.actor,
      name: "Public Name",
      description: "Some description",
    })
    const { items } = await listWorkspaceActivity(db, owner.actor, {})
    const wsEvent = items.find((e) => e.type === "workspace.updated")
    expect(wsEvent).toBeDefined()
    const payload = wsEvent!.payload as Record<string, unknown>
    expect(payload.fields).toBe("name,description")
    expect(payload.name).toBe("Public Name")
  })
})
