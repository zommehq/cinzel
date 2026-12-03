import {
  and,
  eq,
  isNotNull,
  notInArray,
  type SQLWrapper,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { notificationPreferenceOn } from "@/lib/notification-fields"
import { closedProjectStatuses } from "@/lib/project-fields"
import {
  activityEvent,
  agentDraft,
  agentRun,
  intake,
  intakeClarification,
  intakeClarificationResponse,
  project,
  telegramConnection,
  telegramDelivery,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { preferenceKeyCaseSql } from "./notification"
import { pendingDraftTargetGuard } from "./pending-decisions"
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
 * of the delivery's workspace, the member still has that event's Telegram
 * switch explicitly on (an event with no channel category never resolves),
 * and — for the pending-decision notices (CIN-140) — the occurrence the
 * event announced is still the one that waits. Only then the cipher is
 * opened. The result is internal: the chat id it carries must never enter
 * an API response, a log or an activity row, and the queue holds no
 * personal data to leak on its own.
 *
 * The decision arms pin the exact occurrence the event names, never the
 * kind's live state alone: a draft decided (or whose target left the
 * queue's reach), a clarification answered or displaced by a newer
 * question, and an overdue cycle superseded, replaced in its lead or
 * closed all take their row out while a newer draft/question/cycle waits
 * on a row of its own. The pin is the stable id the writing command put in
 * the event payload (`draftId`, `clarificationId`, `cycleKey` +
 * `recipientUserId`); a legacy clarification event without the pin matches
 * only an unambiguous question at the event's own instant and author, and
 * an ambiguous or unreadable payload resolves to nothing. Because the
 * consumer calls the resolver again immediately before `sendMessage`, a
 * decision taken while the projection was in flight still stops the send,
 * and a row resumed after a retry or a killed run is re-read the same way.
 */

/**
 * The CIN-140 reading of one decision event's payload, fail-closed: an
 * unreadable payload is `0` (no delivery, and no SQL abort of the batch —
 * the `json_*` calls sit behind a sequential `case`), a readable one is
 * read by the arm that owns the event type. The decision gate passes every
 * other event untouched, so a legacy or unrelated event's payload shape
 * cannot change an ordinary notification's eligibility.
 */
const readablePayload = (body: SQLWrapper) =>
  sql`(case when json_valid(${activityEvent.payload}) = 0 then 0 else ${body} end)`

/**
 * A queued `agent_draft.proposed` notice still waits when the draft the
 * event pinned is pending, in this workspace, on the event's run, audited
 * to this recipient, and its target still stands — the same terms the
 * decision queue itself uses (`pendingDraftTargetGuard`). A missing, null
 * or ill-shaped pin matches no draft id and never falls back to a looser
 * check: another pending draft under the same run keeps its own row and
 * does not revive this one.
 */
const draftNoticeStillPending = readablePayload(sql`exists (
  select 1 from ${agentDraft}
  join ${agentRun} on ${agentRun.id} = ${agentDraft.runId}
    and ${agentRun.workspaceId} = ${telegramDelivery.workspaceId}
  where ${agentDraft.id} = json_extract(${activityEvent.payload}, '$.draftId')
    and ${agentDraft.workspaceId} = ${telegramDelivery.workspaceId}
    and ${agentDraft.status} = 'pending'
    and ${agentRun.id} = ${activityEvent.targetId}
    and ${agentRun.actorUserId} = ${telegramDelivery.userId}
    and ${pendingDraftTargetGuard(telegramDelivery.workspaceId)})`)

/** Newer question of the same intake, ordered like the respond command. */
const newerClarification = alias(intakeClarification, "newer_q")

/** The pinned (or legacy-matched) question still has no response… */
const questionUnanswered = sql`not exists (
  select 1 from ${intakeClarificationResponse}
  where ${intakeClarificationResponse.clarificationId} =
    ${intakeClarification.id})`

/** …and no newer question of the intake exists (ordering as the respond
 * command's own latest guard: `createdAt` then `id`, so two writes in the
 * same millisecond still have one winner). */
const questionStillLatest = sql`not exists (
  select 1 from ${intakeClarification} as ${newerClarification}
  where ${newerClarification.intakeId} = ${intakeClarification.intakeId}
    and ${newerClarification.workspaceId} = ${intakeClarification.workspaceId}
    and (${newerClarification.createdAt} > ${intakeClarification.createdAt}
      or (${newerClarification.createdAt} = ${intakeClarification.createdAt}
        and ${newerClarification.id} > ${intakeClarification.id})))`

/**
 * A queued `intake.clarification_requested` notice still waits when the
 * intake is still `needs_info` and still this recipient's to answer, and
 * the event's question is still the intake's latest one and still
 * unanswered — answering it, or asking again on top of it, ends the old
 * row, and a new question notifies through its own event and row. The two
 * readings are exclusive (second amendment):
 * - the payload carries `clarificationId` as JSON text: only the pinned
 *   occurrence counts; a pin of any other JSON type (an explicit `null`,
 *   a number) is a present-but-invalid pin and matches nothing here, and
 *   never falls back to the legacy path;
 * - the payload has no such key: only the legacy pairing counts — the
 *   question at the event's own instant and author, still unanswered,
 *   still latest, and unambiguous (exactly one question matches the
 *   pair; two of them are a coin flip and resolve to nothing).
 */
const clarificationNoticeStillWaiting = sql`exists (
  select 1 from ${intake}
  where ${intake.id} = ${activityEvent.targetId}
    and ${intake.workspaceId} = ${telegramDelivery.workspaceId}
    and ${intake.createdByUserId} = ${telegramDelivery.userId}
    and ${intake.status} = 'needs_info'
    and ${readablePayload(sql`(
      case
        when json_type(${activityEvent.payload}, '$.clarificationId') = 'text'
          then exists (
            select 1 from ${intakeClarification}
            where ${intakeClarification.id} =
              json_extract(${activityEvent.payload}, '$.clarificationId')
              and ${intakeClarification.intakeId} = ${intake.id}
              and ${intakeClarification.workspaceId} = ${intake.workspaceId}
              and ${questionUnanswered}
              and ${questionStillLatest})
        when json_type(${activityEvent.payload}, '$.clarificationId') is null
          then exists (
            select 1 from ${intakeClarification}
            where ${intakeClarification.intakeId} = ${intake.id}
              and ${intakeClarification.workspaceId} = ${intake.workspaceId}
              and ${intakeClarification.createdAt} = ${activityEvent.createdAt}
              and ${intakeClarification.createdByUserId} = ${activityEvent.actorUserId}
              and ${questionUnanswered}
              and ${questionStillLatest})
            and (select count(*) from ${intakeClarification}
              where ${intakeClarification.intakeId} = ${intake.id}
                and ${intakeClarification.workspaceId} = ${intake.workspaceId}
                and ${intakeClarification.createdAt} = ${activityEvent.createdAt}
                and ${intakeClarification.createdByUserId} = ${activityEvent.actorUserId}) = 1
        else 0
      end)`)})`

/**
 * A queued `project.update_overdue` notice still waits when the cycle the
 * event pinned is still the project's open wait for this recipient: same
 * `cycleKey` against the stored `lastUpdateAt` (no clock is read here, so
 * a window that closed never reopens on a clock shift), still led by the
 * notified lead, in this workspace, and the project still open. Posting an
 * update, reassigning the lead, or closing/trashing/archiving the project
 * ends the row; a future cycle announces itself through a new event.
 */
const overdueNoticeStillWaiting = readablePayload(sql`exists (
  select 1 from ${project}
  where ${project.id} = ${activityEvent.targetId}
    and ${project.workspaceId} = ${telegramDelivery.workspaceId}
    and ${project.leadUserId} = ${telegramDelivery.userId}
    and ${project.deletedAt} is null
    and ${project.archivedAt} is null
    and ${notInArray(project.status, [...closedProjectStatuses])}
    and json_extract(${activityEvent.payload}, '$.recipientUserId') = ${telegramDelivery.userId}
    and json_extract(${activityEvent.payload}, '$.cycleKey') = cast(${project.lastUpdateAt} as text))`)

/**
 * The CIN-140 gate: every non-decision event passes untouched; a decision
 * notice passes only while its own occurrence still waits (arms above).
 */
const decisionNoticeStillWaiting = sql`(${activityEvent.type} not in (
    'agent_draft.proposed', 'intake.clarification_requested', 'project.update_overdue')
  or (${activityEvent.type} = 'agent_draft.proposed' and ${draftNoticeStillPending})
  or (${activityEvent.type} = 'intake.clarification_requested' and ${clarificationNoticeStillWaiting})
  or (${activityEvent.type} = 'project.update_overdue' and ${overdueNoticeStillWaiting}))`

export interface TelegramDeliveryDestination {
  /** The link the row is pinned to (identity, not destination). */
  connectionId: string
  /** The decrypted chat id: internal to the delivery path. */
  chatId: string
}

/**
 * The current destination of one queued delivery, or null when it is no
 * longer eligible (stale authorization version, withdrawn link or
 * membership, opt-in off, category-less event, decision occurrence already
 * resolved or superseded (`decisionNoticeStillWaiting`), unknown id). Reads
 * the whole decision in one statement — the only snapshot that may mix the
 * queue and the link — and decrypts afterwards, so a row that fails any
 * check never reaches the cipher. Membership is checked against the row's own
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
        decisionNoticeStillWaiting,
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
