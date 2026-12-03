import { and, asc, eq, isNull, lt, lte, ne, or, sql } from "drizzle-orm"
import {
  reactivateSuspendedTelegramDeliveries,
  resolveTelegramDelivery,
  type TelegramDeliveryRead,
  telegramDecisionSuspended,
} from "@/server/commands/telegram-delivery"
import type { AppDatabase } from "@/server/commands/types"
import { telegramDelivery, telegramDeliveryGate } from "@/server/db/schema"
import {
  type TelegramBotApi,
  TelegramInputError,
  TelegramRejectedError,
  TelegramRetryableError,
  TelegramTransportError,
} from "./bot-api"

/**
 * The Telegram delivery worker (CIN-76): it drains `telegram_delivery` for
 * one bot through the Bot API adapter. Durability comes from the database:
 * a run claims due rows with a row lease, sends each one once and records
 * the outcome; a run killed mid-send leaves the leases to expire and a later
 * run takes the rows again — at least once, always the same delivery id.
 *
 * Per-bot serialization lives in `telegram_delivery_gate` (0047): one run
 * at a time holds the batch lease (opaque owner, `leaseUntil` recovery), and
 * every gate write re-checks the owner, so a worker whose lease was taken
 * over cannot stamp a cooldown or a 429 deferral afterwards. `nextBatchAt`
 * carries the cooldown (at least `telegramBatchCooldownMs` after the batch's
 * last send attempt) and any 429 `retry_after`, so the pause survives the
 * process and holds for every instance. The pause a 429 asked for is also
 * held in memory for the whole batch: the release write sets the gate to the
 * larger of that floor and the cooldown under the batch's own lease, so a
 * one-off failure of the deferral write cannot erase the pause. If both
 * gate writes fail, the gate retains its prior floor and lease. Other rows
 * may run after the lease expires. The attempted row keeps its new floor
 * and error code when the row write succeeds.
 *
 * One batch starts at most `telegramDeliveryBatch` sends and at most one per
 * private chat — the dedup is in-memory, so two links of different
 * workspaces pointing at the same chat share the one slot; the excess stays
 * pending, rescheduled by the next batch, with no attempt consumed. The
 * per-chat and global pacing follows the Bot API limits (the FAQ's "My bot
 * is hitting limits": ~1 message/second to one group/chat and the global
 * per-second ceilings), so the minimum gap between batches is one second.
 * A batch also stops claiming once `telegramBatchDeadlineMs` has passed, and
 * re-checks that budget immediately before each send: a projection or
 * revalidation that ran late hands its row back pending, without consuming
 * an attempt, releasing only this run's own claim. The deadline gates the
 * admission of a call, never a call in flight: once `sendMessage` starts,
 * the adapter's own `deadlineMs` bounds it. A 429 stops the batch the same
 * way — the whole bot must back off — and the durable floor is anchored at
 * the response, so a late answer still preserves all of `retry_after`. The
 * scheduler must run the call inside the batch deadline and, on 429, may
 * come back only after the gate's `nextBatchAt`.
 *
 * Eligibility is never assumed from the queue alone: the worker calls
 * `resolveTelegramDelivery` per row and then again immediately before the
 * `sendMessage` call — the last snapshot of link version, membership,
 * opt-in and (CIN-140) the occurrence's own state. A row that stopped being
 * eligible for good is closed without a send; the chat is opened only
 * through the resolver, never by `connectionId`. A reversibly interrupted
 * decision (a pinned cycle whose project is closed, archived, trashed or
 * handed to another lead) is not closed: the row is parked under
 * `decision_suspended`, skipped by the due scan, with its attempts and
 * identity untouched, and the next batch under the gate sweeps those rows
 * first — clearing the mark when the same cycle waits again (same
 * recipient, same workspace, live link and opt-in) and closing for good
 * what a newer cycle or a revoked grant has sealed. A suspension never
 * sends, never counts an attempt, and never re-sends a settled delivery. A
 * resolver rejection that is not the cipher's constant refusal is a
 * transient read failure, not a revocation: it never reaches the transport,
 * and the row — claimed under the same guard a send uses — is rescheduled
 * under `lookup_unavailable` with the ladder pause its attempt count
 * already earns, consuming no attempt: a read outage never spends a send
 * try, so the final transport attempt stays reserved for an actual send
 * (the pause itself is capped at the ladder's longest delay). A later batch
 * with a healthy read still sends it. The cipher's own refusal is permanent
 * and closes the row as `cipher_unavailable` at either lookup. The
 * text comes from the injected projection (`prepareMessage`), which carries
 * no token and no destination. The result is counts only: no chat id, no
 * text, no identifier of any row.
 *
 * Outcomes at the queue: the adapter's confirmation settles `succeeded` —
 * and only then. `TelegramRetryableError` (429 or 5xx) and
 * `TelegramTransportError` consume an attempt and reschedule on the same
 * backoff ladder webhooks use (`TELEGRAM_RETRY_DELAYS_MS`), final at
 * `telegramMaxAttempts` so a permanent execution failure stops the row
 * instead of retrying forever; a 429 with `retry_after` waits at least that
 * long, for every instance. `TelegramRejectedError` is definitive: the row
 * closes now, with the constant code. A transport timeout cannot prove
 * whether Telegram received the send: the retry window is the whole backoff
 * delay, during which the message may exist on Telegram's side unsent by
 * anyone else — a duplicate is possible across that window, and a confirmed
 * success is never sent again (the settle flips the row out of `pending`,
 * and only `pending` rows are ever claimed). Anything the worker itself
 * throws is `worker_error` and follows the same retryable path. `lastError`
 * only ever holds one of the constant codes below.
 */

/** Waits after failed attempts 1..7; the 8th failure is final. Same ladder as webhooks. */
export const TELEGRAM_RETRY_DELAYS_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
] as const
export const telegramMaxAttempts = 8
/** Row and gate lease; recovery after a killed run. Must outlast a whole batch. */
export const telegramLeaseMs = 60_000
/** A batch starts at most this many sends, one per private chat. */
export const telegramDeliveryBatch = 10
/** Minimum gap, per bot, between a batch's last send attempt and the next batch. */
export const telegramBatchCooldownMs = 1_000
/**
 * The default admission budget for one call: past it the batch stops
 * claiming, and a row whose projection finished late is handed back
 * unclaimed. It gates the start of a `sendMessage`, never a call in flight —
 * once issued, the adapter's own `deadlineMs` (fetch plus full response
 * read) bounds it. The scheduler must budget the batch deadline plus the
 * adapter deadline (the gate lease outlasts both), and the next call must
 * wait for the gate's `nextBatchAt`. A caller running under a smaller
 * external ceiling passes a smaller `batchDeadlineMs` through
 * `DeliverDueTelegramOptions` (the EdgeR cron does, counting from the tick's
 * start); callers that pass nothing keep this default.
 */
export const telegramBatchDeadlineMs = 30_000

/** The public decimal bot id, as the Bot API token carries it. */
const BOT_ID_PATTERN = /^[1-9][0-9]{0,19}$/

/** Constant queue `lastError` codes; never prose, never a destination. */
type TelegramDeliveryError =
  | "cipher_unavailable"
  | "decision_suspended"
  | "link_ineligible"
  | "link_stale"
  | "lookup_unavailable"
  | "projection_empty"
  | "telegram_input"
  | "telegram_limited"
  | "telegram_rejected"
  | "telegram_temporary"
  | "telegram_unavailable"
  | "worker_error"

/** The projection of one queued delivery: text only, no token, no chat. */
export type TelegramPrepareMessage = (
  db: AppDatabase,
  context: { appUrl: string; deliveryId: string },
) => Promise<{ text: string } | null>

export interface DeliverDueTelegramOptions {
  /** Passed through to the projection for deep links; never sent to Telegram. */
  appUrl: string
  /** The secret that opens the chat cipher, through the resolver. */
  authSecret: string
  /** The Bot API transport, injected; only `sendMessage` is used here. */
  bot: Pick<TelegramBotApi, "sendMessage">
  /** The public decimal bot id; keys the gate and must match the bot token. */
  botId: string
  /**
   * Admission budget for this batch, in ms, replacing
   * `telegramBatchDeadlineMs` when the caller runs under a smaller external
   * ceiling than the default (the EdgeR cron counts its whole tick from the
   * tick's start and passes what the route budget still allows). It only
   * moves the admission cutoff: the default applies when absent, the lease
   * and cooldown behavior are unchanged, and a row the tighter budget turns
   * away still stays pending with no attempt consumed.
   */
  batchDeadlineMs?: number
  prepareMessage: TelegramPrepareMessage
  /**
   * The wall clock in ms that times the batch deadline. `now` stays fixed
   * for the whole run; this one moves. Injected by the tests; default
   * `Date.now`.
   */
  clock?: () => number
  now?: Date
}

/**
 * How the call ended for this process: gate held by another batch, nothing
 * changed anywhere in the queue, or the batch did work. `idle` covers only
 * a tick with no due candidate and no sweep verdict written: a suspension
 * the sweep closed or freed counts as `ran` even when no send followed,
 * because the queue it reports on really changed (F2).
 */
export type TelegramBatchOutcome = "busy" | "idle" | "ran"

/**
 * The aggregate result: counts, never an identifier, a chat or a text.
 * `claimed` rows were attempted by this batch (a row handed back when the
 * deadline passed before its send is not counted as claimed); `discarded`
 * closed without a send (ineligible, stale after the projection, empty or
 * rejected text, or a suspension the sweep found sealed by a newer cycle,
 * a revoked grant or an opt-out); `deferred` due rows were left pending
 * unclaimed (the batch's chat was already served, the batch deadline
 * passed, a 429 stopped the batch, another instance took the row first, or
 * the write parking a mid-projection suspension itself failed — a
 * pre-transport hold that consumes no attempt and leaves the row to lease
 * recovery); `suspended` due rows were parked by a reversible interruption
 * (claimed or not, no attempt consumed, sendable again only through the
 * sweep). No path to `deferred` consumes an attempt.
 */
export interface TelegramDeliverResult {
  claimed: number
  deferred: number
  discarded: number
  failed: number
  outcome: TelegramBatchOutcome
  retried: number
  /** (CIN-140) due rows parked by a reversible interruption this batch. */
  suspended: number
  succeeded: number
}

type Outcome =
  | "deferred"
  | "discarded"
  | "failed"
  | "retried"
  | "succeeded"
  | "suspended"

/**
 * The resolver's cipher refusal, told apart from a failing read by the
 * contract of `resolveTelegramDelivery`: the only rejection that means the
 * sealed chat itself will not open is `decryptTelegramChatId`'s constant
 * message. Anything else — a libSQL rejection of the SELECT — says nothing
 * about the link: the row keeps its slot in the ladder (`lookup_unavailable`)
 * instead of closing, and a read outage never reaches the transport.
 */
function isCipherFailure(error: unknown): boolean {
  return error instanceof Error && error.message === "telegram chat unavailable"
}

/** 32 hex chars; the opaque owner of the gate lease, never a destination. */
function opaqueOwner(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}

function retryAt(now: Date, attempts: number): Date | null {
  if (attempts >= telegramMaxAttempts) return null
  const delay =
    TELEGRAM_RETRY_DELAYS_MS[attempts - 1] ??
    TELEGRAM_RETRY_DELAYS_MS[TELEGRAM_RETRY_DELAYS_MS.length - 1]
  return new Date(now.getTime() + delay)
}

/**
 * Drains one bot's queue: gate lease in, due rows claimed one by one,
 * outcomes settled while the lease holds. See the module comment for the
 * contract the scheduler must keep.
 */
export async function deliverDueTelegram(
  db: AppDatabase,
  options: DeliverDueTelegramOptions,
): Promise<TelegramDeliverResult> {
  if (!BOT_ID_PATTERN.test(options.botId)) {
    throw new TelegramInputError("bot id")
  }
  const { appUrl, authSecret, bot, botId, prepareMessage } = options
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  // Taken with `now`, before any await: the leases and the retry windows
  // count from the same instant; only the deadline clock moves.
  const clock = options.clock ?? Date.now
  const startedAt = clock()
  // The admission cutoff: the caller's budget when it passed one (the cron
  // runs under the route ceiling), the default otherwise.
  const batchDeadlineMs = options.batchDeadlineMs ?? telegramBatchDeadlineMs
  const owner = opaqueOwner()
  const leaseUntil = new Date(nowMs + telegramLeaseMs)
  const empty: TelegramDeliverResult = {
    claimed: 0,
    deferred: 0,
    discarded: 0,
    failed: 0,
    outcome: "busy",
    retried: 0,
    suspended: 0,
    succeeded: 0,
  }

  // The gate always exists for a bot that delivers; a fresh row starts due.
  await db
    .insert(telegramDeliveryGate)
    .values({ botId, nextBatchAt: new Date(0) })
    .onConflictDoNothing()
  const held = await db
    .update(telegramDeliveryGate)
    .set({ leaseOwner: owner, leaseUntil })
    .where(
      and(
        eq(telegramDeliveryGate.botId, botId),
        lte(telegramDeliveryGate.nextBatchAt, now),
        or(
          isNull(telegramDeliveryGate.leaseUntil),
          lt(telegramDeliveryGate.leaseUntil, now),
        ),
      ),
    )
    .returning({ botId: telegramDeliveryGate.botId })
  if (held.length === 0) return empty

  let anySendAttempt = false
  // Elapsed, at batch start, of the batch's last completed send attempt;
  // the release cooldown counts a full second from here, not from t0.
  let lastAttemptElapsed = 0
  // Set by the first 429: the API told this bot to stop, so nothing else
  // is attempted for the rest of the batch.
  let limitedPause = false
  // The furthest 429 floor the batch was told to honor, absolute ms. Kept
  // here as well as in the gate: if the deferral write fails, the release
  // re-applies it under this run's own lease, so a one-off write outage
  // never erases a pause Telegram asked for.
  let receivedFloorMs = nowMs
  const result: TelegramDeliverResult = { ...empty, outcome: "ran" }
  try {
    // The due claim follows the queue's `(status, nextAttemptAt)` index; the
    // expired-lease arm of the guard is the recovery after a killed run.
    const dueRow = and(
      eq(telegramDelivery.status, "pending"),
      lte(telegramDelivery.nextAttemptAt, now),
      or(
        isNull(telegramDelivery.leaseUntil),
        lt(telegramDelivery.leaseUntil, now),
      ),
      // A parked suspension is unsendable, not due: only the sweep under
      // the gate can take it out of that state (never a claim).
      or(
        isNull(telegramDelivery.lastError),
        ne(telegramDelivery.lastError, telegramDecisionSuspended),
      ),
    )
    /** Parks a due row under the reversible-interruption code. */
    const suspendUnsent = async (deliveryId: string): Promise<boolean> => {
      const parked = await db
        .update(telegramDelivery)
        .set({ lastError: telegramDecisionSuspended })
        .where(and(eq(telegramDelivery.id, deliveryId), dueRow))
        .returning({ id: telegramDelivery.id })
      return parked.length > 0
    }
    /** Closes a row without a send, unless another instance holds its lease. */
    const closeUnsent = async (
      deliveryId: string,
      code: TelegramDeliveryError,
    ): Promise<boolean> => {
      const closed = await db
        .update(telegramDelivery)
        .set({ lastError: code, leaseUntil: null, status: "failed" })
        .where(
          and(
            eq(telegramDelivery.id, deliveryId),
            eq(telegramDelivery.status, "pending"),
            lte(telegramDelivery.nextAttemptAt, now),
            or(
              isNull(telegramDelivery.leaseUntil),
              lt(telegramDelivery.leaseUntil, now),
            ),
          ),
        )
        .returning({ id: telegramDelivery.id })
      return closed.length > 0
    }
    /** Records an outcome only while this run still holds the row lease. */
    const settle = async (
      deliveryId: string,
      patch: Partial<typeof telegramDelivery.$inferInsert>,
    ): Promise<void> => {
      await db
        .update(telegramDelivery)
        .set({ ...patch, leaseUntil: null })
        .where(
          and(
            eq(telegramDelivery.id, deliveryId),
            eq(telegramDelivery.status, "pending"),
            eq(telegramDelivery.leaseUntil, leaseUntil),
          ),
        )
    }
    /** Posts a retryable failure, final at the attempt limit. */
    const failAttempt = async (
      deliveryId: string,
      attempts: number,
      code: TelegramDeliveryError,
      notBefore?: Date,
    ): Promise<Outcome> => {
      const next = retryAt(now, attempts + 1)
      if (next === null) {
        await settle(deliveryId, {
          attempts: attempts + 1,
          lastAttemptAt: now,
          lastError: code,
          status: "failed",
        })
        return "failed"
      }
      await settle(deliveryId, {
        attempts: attempts + 1,
        lastAttemptAt: now,
        lastError: code,
        nextAttemptAt:
          notBefore !== undefined && notBefore > next ? notBefore : next,
      })
      return "retried"
    }
    /**
     * Reschedules a row the read outage stopped, under this run's lease.
     * The wait is the ladder pause the row's attempt count already earns
     * (capped at the ladder's longest delay), but no attempt is consumed:
     * a rejected SELECT says nothing about the send, and the final attempt
     * stays reserved for an actual transport try. The row leaves `pending`,
     * due again at the pause, with `lookup_unavailable` as its last error.
     */
    const deferLookup = async (
      deliveryId: string,
      attempts: number,
    ): Promise<Outcome> => {
      const delay =
        TELEGRAM_RETRY_DELAYS_MS[
          Math.min(attempts, TELEGRAM_RETRY_DELAYS_MS.length - 1)
        ]
      await settle(deliveryId, {
        lastError: "lookup_unavailable",
        nextAttemptAt: new Date(nowMs + delay),
      })
      return "retried"
    }
    /** Pushes the gate past a 429 `retry_after`, while this run owns it. */
    const deferGate = async (floorMs: number): Promise<void> => {
      await db
        .update(telegramDeliveryGate)
        .set({
          nextBatchAt: sql`case when ${telegramDeliveryGate.nextBatchAt} < ${floorMs} then ${floorMs} else ${telegramDeliveryGate.nextBatchAt} end`,
        })
        .where(
          and(
            eq(telegramDeliveryGate.botId, botId),
            eq(telegramDeliveryGate.leaseOwner, owner),
          ),
        )
    }
    /**
     * One claimed row: projection, the resolver's second look immediately
     * before the send, the send, the settled outcome. Anything it throws
     * outside the settles counts as one retryable attempt.
     */
    const deliverOne = async (
      deliveryId: string,
      attempts: number,
      chatId: string,
    ): Promise<Outcome> => {
      let prepared: { text: string } | null
      try {
        prepared = await prepareMessage(db, { appUrl, deliveryId })
      } catch {
        return failAttempt(deliveryId, attempts, "worker_error")
      }
      if (prepared === null) {
        await settle(deliveryId, {
          lastError: "projection_empty",
          status: "failed",
        })
        return "discarded"
      }
      // The last snapshot before the wire: a revocation, a lost membership,
      // an opt-in switched off or a re-confirmed link (new version, possibly
      // another chat) between the projection and here stops the send.
      let fresh: TelegramDeliveryRead | null
      let freshFailure: "cipher" | "query" | undefined
      try {
        fresh = await resolveTelegramDelivery(db, { authSecret, deliveryId })
      } catch (error) {
        fresh = null
        freshFailure = isCipherFailure(error) ? "cipher" : "query"
      }
      if (fresh !== null && "decision" in fresh) {
        // The interruption landed while the projection was in flight: the
        // row goes back pending and parked, not failed — the send simply
        // does not happen, and the sweep owns the row from here. A failure
        // of the park write itself is pre-transport like the suspension it
        // records: no attempt is consumed (the row never reached the wire
        // and may sit on its final try), and no retry is forced either —
        // the row keeps its due instant and this run's lease, and the lease
        // expiry hands it back to a later batch, which parks it or sends it
        // as the state now proves.
        try {
          await settle(deliveryId, { lastError: telegramDecisionSuspended })
          return "suspended"
        } catch {
          return "deferred"
        }
      }
      if (freshFailure === "query") {
        // A read outage at the last gate is not a revocation: the row is
        // claimed, so it goes back scheduled rather than closing, and the
        // send is never attempted on an unproven destination. No attempt is
        // consumed — the ladder's final slot stays reserved for a send
        // that actually reached the transport.
        return deferLookup(deliveryId, attempts)
      }
      if (fresh === null || fresh.chatId !== chatId) {
        await settle(deliveryId, {
          lastError:
            freshFailure === "cipher" ? "cipher_unavailable" : "link_stale",
          status: "failed",
        })
        return "discarded"
      }
      if (clock() - startedAt >= batchDeadlineMs) {
        // The budget is gone before the call could start: hand the row back
        // exactly as found — pending, no attempt consumed — releasing only
        // this run's own claim (`settle` re-checks it). The next admission
        // takes it again.
        await settle(deliveryId, {})
        return "deferred"
      }
      anySendAttempt = true
      try {
        await bot.sendMessage({ chatId, text: prepared.text })
      } catch (error) {
        // Timing anchors count from the response, not from the batch start:
        // a 429 that arrives late still preserves its whole `retry_after`.
        const elapsed = clock() - startedAt
        lastAttemptElapsed = elapsed
        if (error instanceof TelegramRetryableError) {
          const code: TelegramDeliveryError =
            error.mode === "limited" ? "telegram_limited" : "telegram_temporary"
          if (error.mode === "limited") limitedPause = true
          let notBefore: Date | undefined
          if (
            error.mode === "limited" &&
            error.retryAfterSeconds !== undefined
          ) {
            const floorMs = nowMs + elapsed + error.retryAfterSeconds * 1_000
            notBefore = new Date(floorMs)
            if (floorMs > receivedFloorMs) receivedFloorMs = floorMs
            // Durable for every instance, not just this row's schedule. A
            // one-off failure of this write must not reclassify the attempt
            // nor lose the pause: the floor stays in the row's schedule and
            // in `receivedFloorMs`, which the release re-applies.
            await deferGate(floorMs).catch(() => undefined)
          }
          return failAttempt(deliveryId, attempts, code, notBefore)
        }
        if (error instanceof TelegramTransportError) {
          return failAttempt(deliveryId, attempts, "telegram_unavailable")
        }
        if (error instanceof TelegramRejectedError) {
          await settle(deliveryId, {
            attempts: attempts + 1,
            lastAttemptAt: now,
            lastError: "telegram_rejected",
            status: "failed",
          })
          return "failed"
        }
        if (error instanceof TelegramInputError) {
          // Nothing went out and nothing will: a deterministic refusal of
          // the text or chat shape closes the row without an attempt.
          await settle(deliveryId, {
            lastError: "telegram_input",
            status: "failed",
          })
          return "discarded"
        }
        return failAttempt(deliveryId, attempts, "worker_error")
      }
      lastAttemptElapsed = clock() - startedAt
      await settle(deliveryId, {
        attempts: attempts + 1,
        deliveredAt: now,
        lastAttemptAt: now,
        lastError: null,
        status: "succeeded",
      })
      return "succeeded"
    }
    const deliverOneSafely = async (
      deliveryId: string,
      attempts: number,
      chatId: string,
    ): Promise<Outcome> => {
      try {
        return await deliverOne(deliveryId, attempts, chatId)
      } catch {
        // A settle or read threw outside the send; the lease still holds, so
        // the row goes through the normal backoff like any other failure.
        try {
          return await failAttempt(deliveryId, attempts, "worker_error")
        } catch {
          return "retried"
        }
      }
    }

    // Reversible suspensions end first, inside this same gate hold and
    // before any due work is chosen: a cycle that came back sends on this
    // tick, one a newer cycle sealed closes now instead of parking forever.
    // Best-effort — a failed sweep costs only this round, never an attempt.
    // Any verdict the sweep actually wrote is real work for this batch
    // (F2): a reactivation whose row only becomes due on a later tick
    // changed the queue here even though no send followed.
    let sweepWorked = false
    try {
      const swept = await reactivateSuspendedTelegramDeliveries(db, {
        limit: telegramDeliveryBatch,
      })
      result.discarded += swept.closed
      sweepWorked = swept.closed + swept.reactivated > 0
    } catch {
      // The next batch retries; suspended rows are inert meanwhile.
    }
    const candidates = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(dueRow)
      .orderBy(asc(telegramDelivery.nextAttemptAt), asc(telegramDelivery.id))
      .limit(telegramDeliveryBatch)
    // Chat dedup lives here, in memory: two links of different workspaces
    // that point at the same private chat share the batch's one slot.
    const servedChats = new Set<string>()
    for (let index = 0; index < candidates.length; index += 1) {
      if (clock() - startedAt >= batchDeadlineMs) {
        // The batch is over budget: everything left stays pending, exactly
        // as due, for the next batch. No attempt is consumed by this.
        result.deferred += candidates.length - index
        break
      }
      const candidate = candidates[index]
      if (candidate === undefined) continue
      let destination: TelegramDeliveryRead | null
      let readFailure: "cipher" | "query" | undefined
      try {
        destination = await resolveTelegramDelivery(db, {
          authSecret,
          deliveryId: candidate.id,
        })
      } catch (error) {
        destination = null
        readFailure = isCipherFailure(error) ? "cipher" : "query"
      }
      if (destination !== null && "decision" in destination) {
        // Reversibly interrupted: park it, no attempt, no close; a raced
        // row is another instance's business.
        if (await suspendUnsent(candidate.id)) result.suspended += 1
        else result.deferred += 1
        continue
      }
      if (readFailure === "query") {
        // The read itself was rejected once (a transient libSQL failure):
        // the link may be perfectly fine. Take the claim the same guarded
        // way a send would and reschedule it under the outage code, so the
        // delivery stays queued instead of closing; the outage consumes no
        // attempt (the row may already sit on its final transport try) and
        // never reaches the transport. A lost claim is another instance's
        // business.
        const [held] = await db
          .update(telegramDelivery)
          .set({ leaseUntil })
          .where(and(eq(telegramDelivery.id, candidate.id), dueRow))
          .returning({ attempts: telegramDelivery.attempts })
        if (held === undefined) {
          result.deferred += 1
          continue
        }
        result.claimed += 1
        await deferLookup(candidate.id, held.attempts)
        result.retried += 1
        continue
      }
      if (destination === null) {
        // Not eligible anymore (or unopenable): close it without a send and
        // without an attempt; a raced row is another instance's business.
        if (
          await closeUnsent(
            candidate.id,
            readFailure === "cipher" ? "cipher_unavailable" : "link_ineligible",
          )
        ) {
          result.discarded += 1
        }
        continue
      }
      if (servedChats.has(destination.chatId)) {
        // The chat's slot is taken this batch; the row waits, untouched.
        result.deferred += 1
        continue
      }
      servedChats.add(destination.chatId)
      const [claimed] = await db
        .update(telegramDelivery)
        .set({ leaseUntil })
        .where(and(eq(telegramDelivery.id, candidate.id), dueRow))
        .returning({ attempts: telegramDelivery.attempts })
      if (claimed === undefined) {
        // Another instance took the row between the look and the claim.
        result.deferred += 1
        continue
      }
      result.claimed += 1
      const outcome = await deliverOneSafely(
        candidate.id,
        claimed.attempts,
        destination.chatId,
      )
      if (outcome === "deferred") {
        // Handed back before the send: it was never really claimed, and the
        // row waits for the next admission with its attempt count intact.
        result.claimed -= 1
        result.deferred += 1
      } else if (outcome === "discarded") result.discarded += 1
      else if (outcome === "failed") result.failed += 1
      else if (outcome === "retried") result.retried += 1
      else if (outcome === "suspended") result.suspended += 1
      else result.succeeded += 1
      if (limitedPause) {
        // Telegram told this bot to stop: nothing else goes out this batch.
        // The rows left behind stay pending, exactly as due, no attempt
        // consumed, past the floor the 429 wrote durably.
        result.deferred += candidates.length - index - 1
        break
      }
    }
    // No due candidate and the sweep changed nothing: only that is an idle
    // batch. Sweep verdicts (a closed suspension, a reactivation due only
    // later) are work and keep the outcome `ran` (F2).
    if (candidates.length === 0 && !sweepWorked) result.outcome = "idle"
    return result
  } finally {
    // A full second after the attempt that actually closed the batch,
    // however late into the batch it ran; a larger 429 floor wins the max.
    // The floor is the one kept in memory, not only what the gate holds:
    // if the deferral write failed mid-batch, this write restores it.
    const cooldownUntil = anySendAttempt
      ? nowMs + lastAttemptElapsed + telegramBatchCooldownMs
      : nowMs
    const releaseFloorMs =
      receivedFloorMs > cooldownUntil ? receivedFloorMs : cooldownUntil
    // The release re-checks the owner: a batch whose lease was taken over
    // leaves the new owner's pause alone, and an error here only costs the
    // lease until it expires.
    await db
      .update(telegramDeliveryGate)
      .set({
        leaseOwner: null,
        leaseUntil: null,
        nextBatchAt: sql`case when ${telegramDeliveryGate.nextBatchAt} < ${releaseFloorMs} then ${releaseFloorMs} else ${telegramDeliveryGate.nextBatchAt} end`,
      })
      .where(
        and(
          eq(telegramDeliveryGate.botId, botId),
          eq(telegramDeliveryGate.leaseOwner, owner),
        ),
      )
      .catch(() => undefined)
  }
}
