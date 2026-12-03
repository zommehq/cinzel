import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { notificationIdsMax } from "@/server/commands/notification"
import { createProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import type { AppDatabase } from "@/server/commands/types"
import { notification, userPreference } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { PERSONAL_TOOLS } from "./personal"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return {
    actor,
    db,
    teamId: seeded.teamId,
    userId: seeded.userId,
    workspaceId: seeded.workspaceId,
  }
}

function byId(id: string) {
  const item = PERSONAL_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function notNull<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what} to exist`)
  return value
}

/**
 * The MCP owner leads the project; the human member posts the update, so the
 * fan-out lands a `project.update_posted` notification in the owner's inbox.
 */
async function inboxFixture(
  db: AppDatabase,
  owner: { actor: WorkspaceActor; userId: string; workspaceId: string },
) {
  const project = await createProject(db, {
    actor: owner.actor,
    leadUserId: owner.userId,
    name: "Alpha",
  })
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  await postProjectUpdate(db, {
    actor: member.actor,
    body: "Weekly update",
    health: "on_track",
    projectId: project.id,
  })
  return { member, project }
}

describe("personal tools: notifications", () => {
  test("mark_notifications_read marks only the caller's rows and returns the ids", async () => {
    const { actor, db, userId } = await seedAgent(["inbox:write"])
    await inboxFixture(db, {
      actor,
      userId,
      workspaceId: actor.workspaceId,
    })
    const own = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.userId, userId),
      }),
      "own notification",
    )
    const result = parseText(
      await runTool(
        byId("mark_notifications_read"),
        { actor, db },
        {
          ids: [own.id],
        },
      ),
    )
    expect(result).toEqual({ ids: [own.id] })
    const after = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.id, own.id),
      }),
      "notification row",
    )
    expect(after.readAt).not.toBeNull()
  })

  test("mark_notifications_read refuses foreign rows and out-of-limit lists", async () => {
    const { actor, db, userId, workspaceId } = await seedAgent(["inbox:write"])
    await inboxFixture(db, { actor, userId, workspaceId })
    const foreign = await seedOwner(db)
    await inboxFixture(db, {
      actor: foreign.actor,
      userId: foreign.userId,
      workspaceId: foreign.workspaceId,
    })
    const foreignRow = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.userId, foreign.userId),
      }),
      "foreign notification",
    )
    const refused = await runTool(
      byId("mark_notifications_read"),
      { actor, db },
      {
        ids: [foreignRow.id],
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      key: "errors.notification.notFound",
    })
    const untouched = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.id, foreignRow.id),
      }),
      "foreign row",
    )
    expect(untouched.readAt).toBeNull()
    // The schema mirrors the fn validator: non-empty, at most notificationIdsMax.
    expect(
      byId("mark_notifications_read").input.safeParse({ ids: [] }).success,
    ).toBe(false)
    const over = Array.from(
      { length: notificationIdsMax + 1 },
      (_, index) => `id-${index}`,
    )
    expect(
      byId("mark_notifications_read").input.safeParse({ ids: over }).success,
    ).toBe(false)
  })

  test("mark_notifications_unread moves a read notification back to unread", async () => {
    const { actor, db, userId } = await seedAgent(["inbox:write"])
    await inboxFixture(db, {
      actor,
      userId,
      workspaceId: actor.workspaceId,
    })
    const own = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.userId, userId),
      }),
      "own notification",
    )
    await runTool(
      byId("mark_notifications_read"),
      { actor, db },
      { ids: [own.id] },
    )
    const result = parseText(
      await runTool(
        byId("mark_notifications_unread"),
        { actor, db },
        {
          ids: [own.id],
        },
      ),
    )
    expect(result).toEqual({ ids: [own.id] })
    const after = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.id, own.id),
      }),
      "notification row",
    )
    expect(after.readAt).toBeNull()
  })

  test("mark_all_notifications_read marks every unread row and returns the count", async () => {
    const { actor, db, userId, workspaceId } = await seedAgent(["inbox:write"])
    const { member, project } = await inboxFixture(db, {
      actor,
      userId,
      workspaceId,
    })
    // A second update: two unread rows.
    await postProjectUpdate(db, {
      actor: member.actor,
      body: "Second update",
      health: "on_track",
      projectId: project.id,
    })
    const first = parseText(
      await runTool(byId("mark_all_notifications_read"), { actor, db }, {}),
    )
    expect(first).toEqual({ count: 2 })
    const second = parseText(
      await runTool(byId("mark_all_notifications_read"), { actor, db }, {}),
    )
    expect(second).toEqual({ count: 0 })
  })

  test("delete_notifications removes only the caller's rows", async () => {
    const { actor, db, userId, workspaceId } = await seedAgent(["inbox:write"])
    await inboxFixture(db, { actor, userId, workspaceId })
    const own = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.userId, userId),
      }),
      "own notification",
    )
    const result = parseText(
      await runTool(
        byId("delete_notifications"),
        { actor, db },
        {
          ids: [own.id],
        },
      ),
    )
    expect(result).toEqual({ ids: [own.id] })
    expect(
      await db.query.notification.findFirst({
        where: eq(notification.id, own.id),
      }),
    ).toBeUndefined()
    const again = await runTool(
      byId("delete_notifications"),
      { actor, db },
      {
        ids: [own.id],
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({
      key: "errors.notification.notFound",
    })
    // A foreign row stays untouched.
    const foreign = await seedOwner(db)
    await inboxFixture(db, {
      actor: foreign.actor,
      userId: foreign.userId,
      workspaceId: foreign.workspaceId,
    })
    const foreignRow = notNull(
      await db.query.notification.findFirst({
        where: eq(notification.userId, foreign.userId),
      }),
      "foreign notification",
    )
    const refused = await runTool(
      byId("delete_notifications"),
      { actor, db },
      {
        ids: [foreignRow.id],
      },
    )
    expect(refused.isError).toBe(true)
    expect(
      notNull(
        await db.query.notification.findFirst({
          where: eq(notification.id, foreignRow.id),
        }),
        "foreign row",
      ),
    ).toBeDefined()
  })
})

describe("personal tools: preferences", () => {
  test("set_preference upserts a catalog key and refuses the rest", async () => {
    const { actor, db } = await seedAgent(["preferences:write"])
    const result = parseText(
      await runTool(
        byId("set_preference"),
        { actor, db },
        {
          key: "myIssues.tab",
          value: "created",
        },
      ),
    )
    expect(result).toEqual({ key: "myIssues.tab", value: "created" })
    const row = notNull(
      await db.query.userPreference.findFirst({
        where: and(
          eq(userPreference.userId, actor.userId),
          eq(userPreference.key, "myIssues.tab"),
        ),
      }),
      "preference row",
    )
    expect(row.value).toBe("created")
    // Upsert: the same key lands once.
    await runTool(
      byId("set_preference"),
      { actor, db },
      {
        key: "myIssues.tab",
        value: "activity",
      },
    )
    expect(
      await db.query.userPreference.findMany({
        where: and(
          eq(userPreference.userId, actor.userId),
          eq(userPreference.key, "myIssues.tab"),
        ),
      }),
    ).toHaveLength(1)
    const wrongType = await runTool(
      byId("set_preference"),
      { actor, db },
      {
        key: "myIssues.tab",
        value: true,
      },
    )
    expect(wrongType.isError).toBe(true)
    expect(parseText(wrongType)).toMatchObject({
      key: "errors.preference.valueInvalid",
    })
    const unknownKey = await runTool(
      byId("set_preference"),
      { actor, db },
      {
        key: "bogus.key",
        value: true,
      },
    )
    expect(unknownKey.isError).toBe(true)
    expect(parseText(unknownKey)).toMatchObject({
      key: "errors.preference.keyInvalid",
    })
    // Self-only: a member of the same workspace has none of this row.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    expect(
      await db.query.userPreference.findMany({
        where: eq(userPreference.userId, member.userId),
      }),
    ).toEqual([])
  })

  test("set_notification_preference toggles a closed event and refuses unknown ones", async () => {
    const { actor, db } = await seedAgent(["preferences:write"])
    const result = parseText(
      await runTool(
        byId("set_notification_preference"),
        { actor, db },
        {
          enabled: false,
          event: "assigned",
        },
      ),
    )
    expect(result).toEqual({ enabled: false, event: "assigned" })
    const row = notNull(
      await db.query.userPreference.findFirst({
        where: eq(userPreference.key, "notification.assigned"),
      }),
      "notification preference row",
    )
    expect(row.value).toBe("off")
    expect(
      byId("set_notification_preference").input.safeParse({
        enabled: true,
        event: "bogus",
      }).success,
    ).toBe(false)
  })

  test("set_notification_preference channel telegram writes only the channel key, opt-in", async () => {
    const { actor, db } = await seedAgent(["preferences:write"])
    const result = parseText(
      await runTool(
        byId("set_notification_preference"),
        { actor, db },
        {
          channel: "telegram",
          enabled: true,
          event: "assigned",
        },
      ),
    )
    expect(result).toEqual({ enabled: true, event: "assigned" })
    const row = notNull(
      await db.query.userPreference.findFirst({
        where: eq(userPreference.key, "telegram.assigned"),
      }),
      "telegram preference row",
    )
    expect(row.value).toBe("on")
    // Key ownership: the row belongs to the key's user and workspace.
    expect(row.userId).toBe(actor.userId)
    expect(row.workspaceId).toBe(actor.workspaceId)
    // Independent channels: the same event on the inbox has no row, so the
    // inbox keeps its historical on-by-default answer.
    expect(
      await db.query.userPreference.findFirst({
        where: eq(userPreference.key, "notification.assigned"),
      }),
    ).toBeUndefined()
    // Self-only: another member of the same workspace has none of these rows.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    expect(
      await db.query.userPreference.findMany({
        where: eq(userPreference.userId, member.userId),
      }),
    ).toEqual([])
  })

  test("set_notification_preference channel inbox keeps the historical key and shape", async () => {
    const { actor, db } = await seedAgent(["preferences:write"])
    const result = parseText(
      await runTool(
        byId("set_notification_preference"),
        { actor, db },
        {
          channel: "inbox",
          enabled: false,
          event: "commented",
        },
      ),
    )
    expect(result).toEqual({ enabled: false, event: "commented" })
    const row = notNull(
      await db.query.userPreference.findFirst({
        where: eq(userPreference.key, "notification.commented"),
      }),
      "inbox preference row",
    )
    expect(row.value).toBe("off")
    // The telegram side stays untouched by an inbox write.
    expect(
      await db.query.userPreference.findFirst({
        where: eq(userPreference.key, "telegram.commented"),
      }),
    ).toBeUndefined()
  })

  test("set_notification_preference refuses a channel outside the closed enum", async () => {
    const input = byId("set_notification_preference").input
    for (const channel of ["sms", "Telegram", " telegram", "", "EMAIL"]) {
      expect(
        input.safeParse({
          channel,
          enabled: true,
          event: "assigned",
        }).success,
      ).toBe(false)
    }
    for (const channel of ["inbox", "telegram"]) {
      expect(
        input.safeParse({
          channel,
          enabled: true,
          event: "assigned",
        }).success,
      ).toBe(true)
    }
    // Omitted channel stays the historical inbox call (back-compat).
    expect(input.safeParse({ enabled: true, event: "assigned" }).success).toBe(
      true,
    )
    // The object stays strict: no chat id, link code or connection field.
    expect(
      input.safeParse({
        chatId: "1",
        channel: "telegram",
        enabled: true,
        event: "assigned",
      }).success,
    ).toBe(false)
  })
})

describe("personal tools: scope gates", () => {
  const bare = (scopes: ApiScope[]): McpActor => ({
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent",
    role: "member",
    scopes,
    userId: "u_1",
    workspaceId: "w_1",
  })
  const inboxTools = [
    "mark_notifications_read",
    "mark_notifications_unread",
    "mark_all_notifications_read",
    "delete_notifications",
  ]
  const preferenceTools = ["set_preference", "set_notification_preference"]

  test("each tool stays behind its own scope", () => {
    const names = toolNamesForActor(bare(["inbox:write"]))
    for (const id of inboxTools) expect(names).toContain(id)
    for (const id of preferenceTools) expect(names).not.toContain(id)
    const otherNames = toolNamesForActor(bare(["preferences:write"]))
    for (const id of preferenceTools) expect(otherNames).toContain(id)
    for (const id of inboxTools) expect(otherNames).not.toContain(id)
    const noneNames = toolNamesForActor(bare([]))
    for (const id of [...inboxTools, ...preferenceTools]) {
      expect(noneNames).not.toContain(id)
    }
  })
})
