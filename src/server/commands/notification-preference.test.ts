import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { notificationPreferenceKey } from "@/lib/notification-fields"
import { activityEvent, userPreference } from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  getNotificationPreferences,
  getTelegramNotificationPreferences,
  setNotificationPreference,
  setTelegramNotificationPreference,
} from "./notification-preference"
import { getPreferences, setPreference } from "./preference"
import { createWorkspaceWithOwner } from "./workspace"

const now = new Date("2026-09-21T12:00:00Z")

const allOn = {
  agent_draft_review: true,
  assigned: true,
  commented: true,
  initiative_update: true,
  intake_clarification: true,
  issue_updates: true,
  mentioned: true,
  project_update: true,
  project_update_overdue: true,
  status_changed: true,
}

describe("notification preferences", () => {
  test("defaults every event to on and stores on or off for the actor", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    expect(await getNotificationPreferences(db, actor)).toEqual(allOn)

    const stored = await setNotificationPreference(db, actor, {
      enabled: false,
      event: "commented",
      now,
    })
    expect(stored).toEqual({ enabled: false, event: "commented" })
    expect(await getNotificationPreferences(db, actor)).toEqual({
      ...allOn,
      commented: false,
    })

    await setNotificationPreference(db, actor, {
      enabled: true,
      event: "commented",
      now,
    })
    expect(await getNotificationPreferences(db, actor)).toEqual(allOn)
    const rows = await db.select().from(userPreference)
    expect(rows).toEqual([
      expect.objectContaining({
        key: "notification.commented",
        userId: actor.userId,
        value: "on",
        workspaceId: actor.workspaceId,
      }),
    ])
  })

  test("is scoped to the actor and the workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: owner.userId,
      workspaceName: "Other Co",
    })
    const ownerThere = {
      ...owner.actor,
      role: "owner" as const,
      workspaceId: second.workspaceId,
    }

    await setNotificationPreference(db, owner.actor, {
      enabled: false,
      event: "assigned",
      now,
    })
    await setNotificationPreference(db, member.actor, {
      enabled: false,
      event: "status_changed",
      now,
    })

    expect(await getNotificationPreferences(db, owner.actor)).toEqual({
      ...allOn,
      assigned: false,
    })
    expect(await getNotificationPreferences(db, member.actor)).toEqual({
      ...allOn,
      status_changed: false,
    })
    expect(await getNotificationPreferences(db, ownerThere)).toEqual(allOn)
  })

  test("rejects an unknown event or a non-boolean and writes nothing", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await expect(
      setNotificationPreference(db, actor, {
        enabled: true,
        event: "mention",
      }),
    ).rejects.toMatchObject({
      key: "errors.notificationPreference.eventInvalid",
    })
    await expect(
      setNotificationPreference(db, actor, {
        enabled: "off" as unknown as boolean,
        event: "assigned",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    await expect(
      setNotificationPreference(db, actor, {
        enabled: "off" as unknown as boolean,
        event: "assigned",
      }),
    ).rejects.toMatchObject({
      key: "errors.notificationPreference.valueInvalid",
    })
    expect(await db.select().from(userPreference)).toHaveLength(0)
  })

  test("a member can set a preference and no activity event is written", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const before = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))

    await setNotificationPreference(db, member.actor, {
      enabled: false,
      event: "project_update",
      now,
    })

    const after = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, owner.workspaceId))
    expect(after).toEqual(before)
    expect(await getNotificationPreferences(db, member.actor)).toMatchObject({
      project_update: false,
    })
  })

  test("stays out of the UI preference catalog", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await setNotificationPreference(db, actor, {
      enabled: false,
      event: "initiative_update",
      now,
    })
    expect(await getPreferences(db, actor)).toEqual({})
    await expect(
      setPreference(db, {
        actor,
        key: notificationPreferenceKey("assigned"),
        value: "off",
      }),
    ).rejects.toMatchObject({ key: "errors.preference.keyInvalid" })
  })

  test("a stored value other than off still reads as on", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await db.insert(userPreference).values({
      key: notificationPreferenceKey("assigned"),
      updatedAt: now,
      userId: actor.userId,
      value: "maybe",
      workspaceId: actor.workspaceId,
    })
    expect(await getNotificationPreferences(db, actor)).toEqual(allOn)
  })
})

const allTelegramOff = {
  agent_draft_review: false,
  assigned: false,
  commented: false,
  initiative_update: false,
  intake_clarification: false,
  issue_updates: false,
  mentioned: false,
  project_update: false,
  project_update_overdue: false,
  status_changed: false,
}

describe("telegram notification preferences", () => {
  test('are opt-in: absent is off, only "on" turns on', async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    expect(await getTelegramNotificationPreferences(db, actor)).toEqual(
      allTelegramOff,
    )

    const stored = await setTelegramNotificationPreference(db, actor, {
      enabled: true,
      event: "commented",
      now,
    })
    expect(stored).toEqual({ enabled: true, event: "commented" })
    expect(await getTelegramNotificationPreferences(db, actor)).toEqual({
      ...allTelegramOff,
      commented: true,
    })
    const rows = await db.select().from(userPreference)
    expect(rows).toEqual([
      expect.objectContaining({
        key: "telegram.commented",
        userId: actor.userId,
        value: "on",
        workspaceId: actor.workspaceId,
      }),
    ])

    await setTelegramNotificationPreference(db, actor, {
      enabled: false,
      event: "commented",
      now,
    })
    expect(await getTelegramNotificationPreferences(db, actor)).toEqual(
      allTelegramOff,
    )
  })

  test("an unknown stored value reads as off (legacy or garbage)", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await db.insert(userPreference).values({
      key: "telegram.assigned",
      updatedAt: now,
      userId: actor.userId,
      value: "maybe",
      workspaceId: actor.workspaceId,
    })
    expect(await getTelegramNotificationPreferences(db, actor)).toEqual(
      allTelegramOff,
    )
  })

  test("the channels keep separate keys and do not leak into each other", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await setNotificationPreference(db, actor, {
      enabled: false,
      event: "assigned",
      now,
    })
    await setTelegramNotificationPreference(db, actor, {
      enabled: true,
      event: "commented",
      now,
    })
    // The inbox keeps its meaning (absent on, stored off) and a telegram
    // row is not an inbox key.
    expect(await getNotificationPreferences(db, actor)).toEqual({
      ...allOn,
      assigned: false,
    })
    expect(await getTelegramNotificationPreferences(db, actor)).toEqual({
      ...allTelegramOff,
      commented: true,
    })
    // The telegram choice persists for a member with no link at all.
    expect(await getTelegramNotificationPreferences(db, actor)).toMatchObject({
      commented: true,
    })
  })

  test("is scoped to the actor and the workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: owner.userId,
      workspaceName: "Other Co",
    })
    const ownerThere = {
      ...owner.actor,
      role: "owner" as const,
      workspaceId: second.workspaceId,
    }
    await setTelegramNotificationPreference(db, owner.actor, {
      enabled: true,
      event: "mentioned",
      now,
    })
    expect(await getTelegramNotificationPreferences(db, ownerThere)).toEqual(
      allTelegramOff,
    )
  })

  test("rejects an unknown event or a non-boolean and writes nothing", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    await expect(
      setTelegramNotificationPreference(db, actor, {
        enabled: true,
        event: "mention",
      }),
    ).rejects.toMatchObject({
      key: "errors.notificationPreference.eventInvalid",
    })
    await expect(
      setTelegramNotificationPreference(db, actor, {
        enabled: "on" as unknown as boolean,
        event: "assigned",
      }),
    ).rejects.toMatchObject({
      key: "errors.notificationPreference.valueInvalid",
    })
    expect(await db.select().from(userPreference)).toHaveLength(0)
  })
})
