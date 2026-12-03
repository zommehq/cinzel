import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  telegramConnection,
  telegramDelivery,
} from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { addComment, createIssue } from "./issue"
import { removeMember } from "./membership"
import { setTelegramNotificationPreference } from "./notification-preference"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  startTelegramConnection,
} from "./telegram-connection"
import { resolveTelegramDelivery } from "./telegram-delivery"
import type { AppDatabase } from "./types"

const now = new Date("2026-12-02T12:00:00Z")
const authSecret = "test-server-secret-0123456789abcdef-32"
const CHAT_ID = "6123456789"

/**
 * Delivery eligibility (CIN-76): a queue row resolves to a destination only
 * while, in one snapshot, the pinned link still carries the pinned
 * authorization version, the member is still a member, and the event's own
 * channel switch is still explicitly on. Each test below takes one of those
 * away and expects null — and none of them ever reads a chat back.
 */
describe("telegram delivery eligibility", () => {
  /** A queued comment notice for Bruno; returns the queue row id. */
  async function seedQueued(db: AppDatabase): Promise<{
    bruno: { actor: WorkspaceActor; userId: string }
    connectionId: string
    deliveryId: string
    issueId: string
    owner: { actor: WorkspaceActor; workspaceId: string }
    teamId: string
  }> {
    const owner = await seedOwner(db, { now })
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { code } = await startTelegramConnection(db, bruno.actor, { now })
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code,
      now,
    })
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Eligible",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "queue me",
      issueId: issue.id,
      now,
    })
    const [row] = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, bruno.userId))
    expect(row).toBeDefined()
    return {
      bruno: { actor: bruno.actor, userId: bruno.userId },
      connectionId: confirmed.connectionId,
      deliveryId: row?.id ?? "",
      issueId: issue.id,
      owner: { actor: owner.actor, workspaceId: owner.workspaceId },
      teamId: owner.teamId,
    }
  }

  /** Re-confirms the link through the human-issued code path. */
  async function reconfirm(
    db: AppDatabase,
    actor: WorkspaceActor,
    chatId: string,
  ) {
    const { code } = await startTelegramConnection(db, actor, { now })
    return confirmTelegramConnection(db, {
      authSecret,
      chatId,
      code,
      now,
    })
  }

  test("an eligible row resolves to the decrypted chat of the pinned link", async () => {
    const db = createMemoryDb()
    const { connectionId, deliveryId } = await seedQueued(db)

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toEqual({ chatId: CHAT_ID, connectionId })
  })

  test("re-confirming the link to another chat makes queued rows ineligible", async () => {
    const db = createMemoryDb()
    const { bruno, connectionId, deliveryId, issueId, owner } =
      await seedQueued(db)

    const again = await reconfirm(db, bruno.actor, "9876543210")
    expect(again.connectionId).toBe(connectionId) // same link, new chat
    expect(again.replacedChat).toBe(true)

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    // The row stays as history of the stale authorization, still holding
    // no destination: the queue itself never carries a chat.
    const [row] = await db
      .select()
      .from(telegramDelivery)
      .where(eq(telegramDelivery.id, deliveryId))
    expect(row?.connectionId).toBe(connectionId)

    // A fresh event under the new version resolves to the new chat: the
    // destination follows the link's life, not its id alone.
    await addComment(db, {
      actor: owner.actor,
      body: "after the swap",
      issueId,
      now,
    })
    const [fresh] = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(sql`${telegramDelivery.id} <> ${deliveryId}`)
    expect(fresh).toBeDefined()
    await expect(
      resolveTelegramDelivery(db, {
        authSecret,
        deliveryId: fresh?.id ?? "",
      }),
    ).resolves.toEqual({ chatId: "9876543210", connectionId })
  })

  test("rotating a still-pending code keeps the active chat's version live", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    // Start again while connected: only the pending code rotates.
    const started = await startTelegramConnection(db, bruno.actor, { now })
    expect(started.code).toBeTruthy()

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toMatchObject({ chatId: CHAT_ID })
  })

  test("disconnecting drops the link and the queue rows with it", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    await disconnectTelegramConnection(db, bruno.actor)

    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.id, deliveryId)),
    ).toEqual([])
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
  })

  test("losing the membership takes the queue; a later re-inherit nothing", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId, owner } = await seedQueued(db)

    await removeMember(db, {
      actor: owner.actor,
      now,
      userId: bruno.userId,
    })
    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.id, deliveryId)),
    ).toEqual([])
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()

    // Re-invited: the fresh membership inherits no link, so the old row
    // stays gone and the person starts from disconnected again.
    const again = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    expect(again.userId).not.toBe(bruno.userId)
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    const [links] = await db
      .select({ id: telegramConnection.id })
      .from(telegramConnection)
    expect(links).toBeUndefined()
  })

  test("turning the event's switch off after queueing stops the delivery", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)

    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
    // Turning it back on resumes it: the row was always there, only the
    // opt-in made it eligible again.
    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: true,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toMatchObject({ chatId: CHAT_ID })
  })

  test("a category-less event never resolves, and unknown ids are null", async () => {
    const db = createMemoryDb()
    const { bruno, connectionId, owner } = await seedQueued(db)
    const [linkRow] = await db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, connectionId))
    // An event type outside every channel switch (workspace-level here).
    await db.insert(activityEvent).values({
      createdAt: now,
      id: "ev-no-category",
      payload: "{}",
      targetId: owner.workspaceId,
      targetType: "workspace",
      type: "issue.created",
      workspaceId: owner.workspaceId,
    })
    const rowId = generateId()
    await db.insert(telegramDelivery).values({
      authVersion: linkRow?.authVersion ?? "",
      connectionId,
      createdAt: now,
      eventId: "ev-no-category",
      id: rowId,
      nextAttemptAt: now,
      userId: bruno.userId,
      workspaceId: owner.workspaceId,
    })

    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId: rowId }),
    ).resolves.toBeNull()
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId: "ghost" }),
    ).resolves.toBeNull()
  })

  test("every check runs before the cipher is opened", async () => {
    const db = createMemoryDb()
    const { bruno, deliveryId } = await seedQueued(db)
    // Break the seal: an eligible row surfaces the constant decryption
    // failure, while an ineligible one stays null without touching it.
    await db
      .update(telegramConnection)
      .set({ chatIdCipher: "v1.zz.zz" })
      .where(eq(telegramConnection.userId, bruno.userId))
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).rejects.toThrow("telegram chat unavailable")

    await setTelegramNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    await expect(
      resolveTelegramDelivery(db, { authSecret, deliveryId }),
    ).resolves.toBeNull()
  })
})
