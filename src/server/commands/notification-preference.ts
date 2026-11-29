import { and, eq, inArray } from "drizzle-orm"
import {
  defaultNotificationPreferences,
  isNotificationEvent,
  type NotificationEvent,
  type NotificationPreferences,
  notificationEvents,
  notificationPreferenceKey,
  notificationPreferenceOff,
  notificationPreferenceOn,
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
