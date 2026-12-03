import { and, eq, inArray } from "drizzle-orm"
import {
  channelNotificationPreferenceKey,
  defaultNotificationPreferences,
  defaultTelegramNotificationPreferences,
  isNotificationEvent,
  type NotificationEvent,
  type NotificationPreferences,
  notificationEvents,
  notificationPreferenceKey,
  notificationPreferenceOff,
  notificationPreferenceOn,
  type TelegramNotificationPreferences,
} from "@/lib/notification-fields"
import { userPreference } from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

/**
 * Which inbox events the actor wants. Every member reads and writes only
 * their own rows in the active workspace. Nothing here is an activity
 * event: it changes how one person is reached, not the workspace.
 *
 * Absent keys are on. Only the stored value `"off"` turns an event off;
 * anything else (including `"on"`) stays on.
 */

export async function getNotificationPreferences(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<NotificationPreferences> {
  const keys = notificationEvents.map((event) =>
    notificationPreferenceKey(event),
  )
  const rows = await db
    .select({ key: userPreference.key, value: userPreference.value })
    .from(userPreference)
    .where(
      and(
        eq(userPreference.userId, actor.userId),
        eq(userPreference.workspaceId, actor.workspaceId),
        inArray(userPreference.key, keys),
      ),
    )
  const preferences = defaultNotificationPreferences()
  for (const row of rows) {
    const event = row.key.slice("notification.".length)
    if (!isNotificationEvent(event)) continue
    preferences[event] = row.value !== notificationPreferenceOff
  }
  return preferences
}

export async function setNotificationPreference(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { enabled: boolean; event: string; now?: Date },
): Promise<{ enabled: boolean; event: NotificationEvent }> {
  if (!isNotificationEvent(input.event)) {
    throw new ValidationError("errors.notificationPreference.eventInvalid")
  }
  if (typeof input.enabled !== "boolean") {
    throw new ValidationError("errors.notificationPreference.valueInvalid")
  }
  const event: NotificationEvent = input.event
  const now = input.now ?? new Date()
  const value = input.enabled
    ? notificationPreferenceOn
    : notificationPreferenceOff
  await db
    .insert(userPreference)
    .values({
      key: notificationPreferenceKey(event),
      updatedAt: now,
      userId: actor.userId,
      value,
      workspaceId: actor.workspaceId,
    })
    .onConflictDoUpdate({
      set: { updatedAt: now, value },
      target: [
        userPreference.userId,
        userPreference.workspaceId,
        userPreference.key,
      ],
    })
  return { enabled: input.enabled, event }
}

const telegramKeyPrefix = "telegram."

/**
 * Telegram-side choices (CIN-76): the same rows, the same actor-only reach
 * and the same commands' permissions as the inbox, under the channel's own
 * keys. Always opt-in: an absent row — and any unknown stored value — is
 * off. Readable even with no chat linked, so the choices persist for the UI
 * and MCP; sending eligibility additionally needs the confirmed link
 * (`telegram-connection.ts`).
 */
export async function getTelegramNotificationPreferences(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<TelegramNotificationPreferences> {
  const keys = notificationEvents.map((event) =>
    channelNotificationPreferenceKey("telegram", event),
  )
  const rows = await db
    .select({ key: userPreference.key, value: userPreference.value })
    .from(userPreference)
    .where(
      and(
        eq(userPreference.userId, actor.userId),
        eq(userPreference.workspaceId, actor.workspaceId),
        inArray(userPreference.key, keys),
      ),
    )
  const preferences = defaultTelegramNotificationPreferences()
  for (const row of rows) {
    const event = row.key.slice(telegramKeyPrefix.length)
    if (!isNotificationEvent(event)) continue
    preferences[event] = row.value === notificationPreferenceOn
  }
  return preferences
}

export async function setTelegramNotificationPreference(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { enabled: boolean; event: string; now?: Date },
): Promise<{ enabled: boolean; event: NotificationEvent }> {
  if (!isNotificationEvent(input.event)) {
    throw new ValidationError("errors.notificationPreference.eventInvalid")
  }
  if (typeof input.enabled !== "boolean") {
    throw new ValidationError("errors.notificationPreference.valueInvalid")
  }
  const event: NotificationEvent = input.event
  const now = input.now ?? new Date()
  const value = input.enabled
    ? notificationPreferenceOn
    : notificationPreferenceOff
  await db
    .insert(userPreference)
    .values({
      key: channelNotificationPreferenceKey("telegram", event),
      updatedAt: now,
      userId: actor.userId,
      value,
      workspaceId: actor.workspaceId,
    })
    .onConflictDoUpdate({
      set: { updatedAt: now, value },
      target: [
        userPreference.userId,
        userPreference.workspaceId,
        userPreference.key,
      ],
    })
  return { enabled: input.enabled, event }
}
