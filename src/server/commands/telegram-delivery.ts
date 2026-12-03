import { and, eq, isNotNull, sql } from "drizzle-orm"
import { notificationPreferenceOn } from "@/lib/notification-fields"
import {
  activityEvent,
  telegramConnection,
  telegramDelivery,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { preferenceKeyCaseSql } from "./notification"
import { decryptTelegramChatId } from "./telegram-chat-secret"
import type { AppDatabase } from "./types"

/**
 * Reading a queued Telegram delivery (CIN-76). The queue row names the link
 * that authorized it and the authorization version current when it was
 * written — never the chat. `resolveTelegramDelivery` is the delivery
 * path's re-validation: one statement reads the row, the link, the live
 * membership and the channel opt-in together, so a destination only comes
 * back when, in this same snapshot, the link still carries that exact
 * version (rotating the chat, disconnecting or losing the membership makes
 * the row stale or takes it out by cascade), the member is still a member
 * of the delivery's workspace, and the member still has that event's
 * Telegram switch explicitly on (an event with no channel category never
 * resolves). Only then the cipher is opened. The result is internal: the
 * chat id it carries must never enter an API response, a log or an activity
 * row, and the queue holds no personal data to leak on its own.
 */

export interface TelegramDeliveryDestination {
  /** The link the row is pinned to (identity, not destination). */
  connectionId: string
  /** The decrypted chat id: internal to the delivery path. */
  chatId: string
}

/**
 * The current destination of one queued delivery, or null when it is no
 * longer eligible (stale authorization version, withdrawn link or
 * membership, opt-in off, category-less event, unknown id). Reads the whole
 * decision in one statement — the only snapshot that may mix the queue and
 * the link — and decrypts afterwards, so a row that fails any check never
 * reaches the cipher. Membership is checked against the row's own
 * (userId, workspaceId), which is what the membership join verifies: no
 * caller-side identity is trusted, keeping this a plain internal read like
 * `resolveTelegramChatId` that a future worker can run for any recipient.
 */
export async function resolveTelegramDelivery(
  db: AppDatabase,
  input: {
    authSecret: string
    deliveryId: string
  },
): Promise<TelegramDeliveryDestination | null> {
  const [row] = await db
    .select({
      cipher: telegramConnection.chatIdCipher,
      connectionId: telegramConnection.id,
      userId: telegramDelivery.userId,
      workspaceId: telegramDelivery.workspaceId,
    })
    .from(telegramDelivery)
    .innerJoin(
      telegramConnection,
      and(
        // The link must still carry the very version the row captured: a
        // re-confirmation rotates it even under the same connection id.
        eq(telegramConnection.id, telegramDelivery.connectionId),
        eq(telegramConnection.authVersion, telegramDelivery.authVersion),
        isNotNull(telegramConnection.chatIdCipher),
      ),
    )
    .innerJoin(
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, telegramDelivery.userId),
        eq(workspaceMembership.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .innerJoin(
      activityEvent,
      and(
        eq(activityEvent.id, telegramDelivery.eventId),
        eq(activityEvent.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .where(
      and(
        eq(telegramDelivery.id, input.deliveryId),
        sql`exists (
          select 1 from ${userPreference}
          where ${userPreference.userId} = ${telegramDelivery.userId}
            and ${userPreference.workspaceId} = ${telegramDelivery.workspaceId}
            and ${userPreference.value} = ${notificationPreferenceOn}
            and ${userPreference.key} = ${preferenceKeyCaseSql(activityEvent.type, "telegram")}
        )`,
      ),
    )
    .limit(1)
  if (!row?.cipher) return null
  return {
    chatId: await decryptTelegramChatId({
      authSecret: input.authSecret,
      ciphertext: row.cipher,
      connectionId: row.connectionId,
    }),
    connectionId: row.connectionId,
  }
}
