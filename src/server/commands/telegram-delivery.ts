import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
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
 * A queued `project.update_overdue` notice still names the same wait: the
 * cycle the event pinned (`cycleKey` against the stored `lastUpdateAt` — no
 * clock is read here, so a window that closed never reopens on a clock
 * shift) for this same recipient in this workspace. Posting a new update
 * replaces the cycle, and the old occurrence is then dead for good — it
 * never reactivates, whatever the project looks like afterwards.
 */
const overdueCyclePinned = readablePayload(sql`exists (
  select 1 from ${project}
  where ${project.id} = ${activityEvent.targetId}
    and ${project.workspaceId} = ${telegramDelivery.workspaceId}
    and json_extract(${activityEvent.payload}, '$.recipientUserId') = ${telegramDelivery.userId}
    and json_extract(${activityEvent.payload}, '$.cycleKey') = cast(${project.lastUpdateAt} as text))`)

/** The pinned cycle is live for this recipient: led by them, still open. */
const overdueProjectStillWaiting = sql`exists (
  select 1 from ${project}
  where ${project.id} = ${activityEvent.targetId}
    and ${project.workspaceId} = ${telegramDelivery.workspaceId}
    and ${project.leadUserId} = ${telegramDelivery.userId}
    and ${project.deletedAt} is null
    and ${project.archivedAt} is null
    and ${notInArray(project.status, [...closedProjectStatuses])})`

const overdueNoticeStillWaiting = sql`(${overdueCyclePinned} and ${overdueProjectStillWaiting})`

/**
 * The reversible interruption (F1): the pinned cycle is still the wait, but
 * the project is temporarily out of the queue's reach — completed, archived,
 * trashed, or handed to another lead. Every one of those states can return,
 * and the same cycle may wait again for the same recipient; discarding the
 * row then would leave a decision the sweep considers announced forever.
 * Such a row is not eligible to send, but it is not closed either: the
 * resolver defers it (`{ decision: "suspended" }`), and
 * `reactivateSuspendedTelegramDeliveries` ends the suspension when the wait
 * is live again and closes it for good when the cycle dies.
 */
const decisionNoticeSuspended = sql`(${activityEvent.type} = 'project.update_overdue'
  and ${overdueCyclePinned} and not ${overdueProjectStillWaiting})`

/**
 * The CIN-140 gate: every non-decision event passes untouched; a decision
 * notice sends only while its own occurrence still waits (arms above). A
 * reversibly interrupted cycle fails the gate too, but as a suspension,
 * not a refusal (arm above) — the caller decides what a refusal closes.
 */
const decisionNoticeStillWaiting = sql`(${activityEvent.type} not in (
    'agent_draft.proposed', 'intake.clarification_requested', 'project.update_overdue')
  or (${activityEvent.type} = 'agent_draft.proposed' and ${draftNoticeStillPending})
  or (${activityEvent.type} = 'intake.clarification_requested' and ${clarificationNoticeStillWaiting})
  or (${activityEvent.type} = 'project.update_overdue' and ${overdueNoticeStillWaiting}))`

/**
 * The queue `lastError` code of a reversible suspension: the row stays
 * `pending` with its attempts untouched, and the worker's due scan skips
 * exactly this code (the row is unsendable, not gone). Only the overdue arm
 * ever suspends: a decided draft and an answered question are decisions
 * taken, never interruptions.
 */
export const telegramDecisionSuspended = "decision_suspended"

/** The channel opt-in of the row's own event type, correlated form. */
const channelOptInStillOn = sql`exists (
  select 1 from ${userPreference}
  where ${userPreference.userId} = ${telegramDelivery.userId}
    and ${userPreference.workspaceId} = ${telegramDelivery.workspaceId}
    and ${userPreference.value} = ${notificationPreferenceOn}
    and ${userPreference.key} = ${preferenceKeyCaseSql(activityEvent.type, "telegram")}
)`

export interface TelegramDeliveryDestination {
  /** The link the row is pinned to (identity, not destination). */
  connectionId: string
  /** The decrypted chat id: internal to the delivery path. */
  chatId: string
}

/**
 * The read of a row whose occurrence waits behind a reversible interruption:
 * nothing to send now, nothing to close. The cipher is not even opened for
 * it — a suspension is not a destination.
 */
export interface TelegramDeliverySuspension {
  decision: "suspended"
}

export type TelegramDeliveryRead =
  | TelegramDeliveryDestination
  | TelegramDeliverySuspension

/**
 * The current state of one queued delivery: its destination, a suspension
 * (`{ decision: "suspended" }` — the pinned cycle waits again later, see
 * `decisionNoticeSuspended`), or null when it is no longer eligible (stale
 * authorization version, withdrawn link or membership, opt-in off,
 * category-less event, decision occurrence already resolved or superseded
 * (`decisionNoticeStillWaiting`), unknown id). Reads the whole decision in
 * one statement — the only snapshot that may mix the queue and the link —
 * and decrypts afterwards, so a row that fails any check, and a suspended
 * row, never reaches the cipher. Membership is checked against the row's own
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
): Promise<TelegramDeliveryRead | null> {
  const [row] = await db
    .select({
      cipher: telegramConnection.chatIdCipher,
      connectionId: telegramConnection.id,
      suspended: sql<number>`(${decisionNoticeSuspended})`,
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
        channelOptInStillOn,
        sql`(${decisionNoticeStillWaiting} or ${decisionNoticeSuspended})`,
      ),
    )
    .limit(1)
  if (row === undefined) return null
  if (row.suspended) return { decision: "suspended" }
  if (!row.cipher) return null
  return {
    chatId: await decryptTelegramChatId({
      authSecret: input.authSecret,
      ciphertext: row.cipher,
      connectionId: row.connectionId,
    }),
    connectionId: row.connectionId,
  }
}

/**
 * End the reversible suspensions (F1), bounded and guarded, to run inside
 * the batch's gate hold before due work is chosen. Only suspensions ready
 * to change state can occupy a slot in the sweep. The link, the
 * membership and the channel opt-in must still stand and the pinned cycle
 * must still exist (else the row is closed like any pre-claim refusal —
 * `link_ineligible`, and a replaced cycle never reactivates); the project
 * must be waiting for this recipient again to clear the mark; anything in
 * between stays parked, unsendable, for a later sweep. The writes re-check
 * the persisted identity (still suspended, still pending) and — for the
 * reactivation — the occurrence's own state, so a racing change only ever
 * costs one round-trip: a reactivated row that went bad again is closed or
 * re-suspended by the resolver on claim, and a duplicate sweep is a no-op
 * against `lastError`. The counts separate the two verdicts (F2): the
 * caller reports a closed row as discarded work and needs the reactivation
 * count too, because a row freed for a later tick is still real sweep work
 * even when nothing goes out this batch.
 */
export async function reactivateSuspendedTelegramDeliveries(
  db: AppDatabase,
  input: { limit: number },
): Promise<{ closed: number; reactivated: number }> {
  const shouldClose = or(
    isNull(telegramConnection.id),
    isNull(workspaceMembership.userId),
    sql`coalesce(${channelOptInStillOn}, 0) = 0`,
    sql`coalesce(${overdueCyclePinned}, 0) = 0`,
  )
  const verdicts = await db
    .select({
      id: telegramDelivery.id,
      verdict: sql<string>`case
        when ${shouldClose} then 'close'
        else 'reactivate'
      end`,
    })
    .from(telegramDelivery)
    .leftJoin(
      activityEvent,
      and(
        eq(activityEvent.id, telegramDelivery.eventId),
        eq(activityEvent.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .leftJoin(
      telegramConnection,
      and(
        eq(telegramConnection.id, telegramDelivery.connectionId),
        eq(telegramConnection.authVersion, telegramDelivery.authVersion),
        isNotNull(telegramConnection.chatIdCipher),
      ),
    )
    .leftJoin(
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, telegramDelivery.userId),
        eq(workspaceMembership.workspaceId, telegramDelivery.workspaceId),
      ),
    )
    .where(
      and(
        eq(telegramDelivery.lastError, telegramDecisionSuspended),
        eq(telegramDelivery.status, "pending"),
        or(shouldClose, overdueProjectStillWaiting),
      ),
    )
    .orderBy(telegramDelivery.nextAttemptAt, telegramDelivery.id)
    .limit(input.limit)
  const reactivate = verdicts
    .filter((row) => row.verdict === "reactivate")
    .map((row) => row.id)
  const close = verdicts
    .filter((row) => row.verdict === "close")
    .map((row) => row.id)
  let reactivated = 0
  if (reactivate.length > 0) {
    // `returning` counts only the rows whose mark actually cleared: the
    // write-time re-check can lose a race, and a lost race is not sweep
    // work (F2 feeds this count into the batch outcome).
    const cleared = await db
      .update(telegramDelivery)
      .set({ lastError: null })
      .where(
        and(
          inArray(telegramDelivery.id, reactivate),
          eq(telegramDelivery.lastError, telegramDecisionSuspended),
          eq(telegramDelivery.status, "pending"),
          // The occurrence's own state, re-read at write time: only an
          // event whose pinned cycle is live for this recipient clears the
          // mark. Link and opt-in changes in the window are caught by the
          // resolver on claim (close, or suspend again).
          sql`exists (
            select 1 from ${activityEvent}
            where ${activityEvent.id} = ${telegramDelivery.eventId}
              and ${activityEvent.workspaceId} = ${telegramDelivery.workspaceId}
              and ${overdueCyclePinned}
              and ${overdueProjectStillWaiting}
          )`,
        ),
      )
      .returning({ id: telegramDelivery.id })
    reactivated = cleared.length
  }
  if (close.length === 0) return { closed: 0, reactivated }
  const closed = await db
    .update(telegramDelivery)
    .set({ lastError: "link_ineligible", status: "failed" })
    .where(
      and(
        inArray(telegramDelivery.id, close),
        eq(telegramDelivery.lastError, telegramDecisionSuspended),
        eq(telegramDelivery.status, "pending"),
      ),
    )
    .returning({ id: telegramDelivery.id })
  return { closed: closed.length, reactivated }
}
