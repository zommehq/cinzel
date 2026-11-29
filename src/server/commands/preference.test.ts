import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_WIDTH_KEY,
  sidebarSectionKey,
  teamSectionKey,
} from "@/lib/preference-fields"
import { activityEvent, userPreference } from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { getPreferences, setPreference } from "./preference"

describe("preference commands", () => {
  test("stores a preference for the actor and reads it back typed", async () => {
    // Mutation captured: returning the stored string would hand the sidebar
    // "true" (truthy) for a section the user expanded ("false").
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    expect(await getPreferences(db, actor)).toEqual({})

    await setPreference(db, {
      actor,
      key: sidebarSectionKey("teams"),
      value: true,
    })
    await setPreference(db, { actor, key: "views.tab", value: "projects" })
    expect(await getPreferences(db, actor)).toEqual({
      "sidebar.collapsed.teams": true,
      "views.tab": "projects",
    })

    await setPreference(db, {
      actor,
      key: sidebarSectionKey("teams"),
      value: false,
    })
    expect(await getPreferences(db, actor)).toEqual({
      "sidebar.collapsed.teams": false,
      "views.tab": "projects",
    })
    // An upsert: one row per (user, workspace, key), never a history.
    const rows = await db.select().from(userPreference)
    expect(rows).toHaveLength(2)
  })

  test("stores collapsed state and an integer sidebar width", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    await setPreference(db, {
      actor,
      key: SIDEBAR_COLLAPSED_KEY,
      value: true,
    })
    await setPreference(db, {
      actor,
      key: SIDEBAR_WIDTH_KEY,
      value: 287,
    })

    expect(await getPreferences(db, actor)).toEqual({
      [SIDEBAR_COLLAPSED_KEY]: true,
      [SIDEBAR_WIDTH_KEY]: 287,
    })
  })

  test("is scoped to the actor: another member or workspace never sees it", async () => {
    // Mutation captured: filtering by workspace alone would leak one user's
    // sidebar state into every member's shell.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const other = await seedOwner(db, {
      email: "other@cinzel.local",
      name: "Other",
    })

    await setPreference(db, {
      actor: owner.actor,
      key: "myIssues.tab",
      value: "created",
    })
    await setPreference(db, {
      actor: member.actor,
      key: "myIssues.tab",
      value: "activity",
    })
    expect(await getPreferences(db, owner.actor)).toEqual({
      "myIssues.tab": "created",
    })
    expect(await getPreferences(db, member.actor)).toEqual({
      "myIssues.tab": "activity",
    })
    expect(await getPreferences(db, other.actor)).toEqual({})
    // The same user in another workspace starts clean.
    expect(
      await getPreferences(db, {
        ...owner.actor,
        role: "member",
        workspaceId: other.workspaceId,
      }),
    ).toEqual({})
  })

  test("the sidebar width and rail follow the user across workspaces", async () => {
    // Mutation captured: reading only the actor's workspace row resized the
    // sidebar on every workspace switch (operator report, 2026-10-13:
    // 262 px in one workspace, 212 px in the other).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, {
      email: "other@cinzel.local",
      name: "Other",
    })
    // The same user acting in a second workspace.
    const elsewhere = {
      actor: {
        ...owner.actor,
        role: "member" as const,
        workspaceId: other.workspaceId,
      },
    }
    await setPreference(db, {
      actor: owner.actor,
      key: SIDEBAR_WIDTH_KEY,
      now: new Date("2026-10-13T10:00:00Z"),
      value: 262,
    })
    await setPreference(db, {
      actor: elsewhere.actor,
      key: SIDEBAR_WIDTH_KEY,
      now: new Date("2026-10-13T10:05:00Z"),
      value: 212,
    })
    await setPreference(db, {
      actor: elsewhere.actor,
      key: SIDEBAR_COLLAPSED_KEY,
      now: new Date("2026-10-13T10:06:00Z"),
      value: true,
    })
    await setPreference(db, {
      actor: owner.actor,
      key: sidebarSectionKey("teams"),
      value: true,
    })
    // The newest width and rail win in both workspaces; section folds stay
    // per workspace.
    expect(await getPreferences(db, owner.actor)).toEqual({
      [SIDEBAR_COLLAPSED_KEY]: true,
      [SIDEBAR_WIDTH_KEY]: 212,
      "sidebar.collapsed.teams": true,
    })
    expect(await getPreferences(db, elsewhere.actor)).toEqual({
      [SIDEBAR_COLLAPSED_KEY]: true,
      [SIDEBAR_WIDTH_KEY]: 212,
    })
    // Another user's width never leaks in.
    await setPreference(db, {
      actor: other.actor,
      key: SIDEBAR_WIDTH_KEY,
      now: new Date("2026-10-13T11:00:00Z"),
      value: 400,
    })
    expect((await getPreferences(db, owner.actor))[SIDEBAR_WIDTH_KEY]).toBe(212)
  })

  test("rejects keys outside the catalog and values that do not fit the key", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db)
    await expect(
      setPreference(db, { actor, key: "theme", value: "dark" }),
    ).rejects.toMatchObject({ key: "errors.preference.keyInvalid" })
    await expect(
      setPreference(db, { actor, key: "sidebar.collapsed.", value: true }),
    ).rejects.toMatchObject({ key: "errors.preference.keyInvalid" })
    await expect(
      setPreference(db, { actor, key: "views.tab", value: "initiatives" }),
    ).rejects.toMatchObject({ key: "errors.preference.valueInvalid" })
    await expect(
      setPreference(db, { actor, key: "views.tab", value: true }),
    ).rejects.toMatchObject({ key: "errors.preference.valueInvalid" })
    await expect(
      setPreference(db, {
        actor,
        key: sidebarSectionKey("favorites"),
        value: "yes",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    // Mutation captured: removing the integer bounds lets invalid widths persist to SSR.
    for (const value of [199, 401, 220.5]) {
      await expect(
        setPreference(db, { actor, key: SIDEBAR_WIDTH_KEY, value }),
      ).rejects.toMatchObject({ key: "errors.preference.valueInvalid" })
    }
    await expect(
      setPreference(db, {
        actor,
        key: SIDEBAR_COLLAPSED_KEY,
        value: "true",
      }),
    ).rejects.toMatchObject({ key: "errors.preference.valueInvalid" })
    expect(await db.select().from(userPreference)).toHaveLength(0)
  })

  test("a team section only collapses for a team of the actor workspace", async () => {
    // Mutation captured: accepting any id would let a member store rows for
    // foreign team ids (and enumerate them through the key).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, {
      email: "other@cinzel.local",
      name: "Other",
    })
    await setPreference(db, {
      actor: owner.actor,
      key: teamSectionKey(owner.teamId),
      value: true,
    })
    expect(await getPreferences(db, owner.actor)).toEqual({
      [teamSectionKey(owner.teamId)]: true,
    })
    await expect(
      setPreference(db, {
        actor: owner.actor,
        key: teamSectionKey(other.teamId),
        value: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("members can set preferences and no activity event is written", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const eventsBefore = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))
    const stored = await setPreference(db, {
      actor: member.actor,
      key: "views.tab",
      value: "issues",
    })
    expect(stored).toEqual({ key: "views.tab", value: "issues" })
    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))
    expect(events).toHaveLength(eventsBefore.length)
    expect(events.map(({ id }) => id)).toEqual(eventsBefore.map(({ id }) => id))
  })
})
