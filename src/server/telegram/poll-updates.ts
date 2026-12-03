/**
 * The persistent `getUpdates` consumer for CIN-76: one call reads one small
 * page through the injected Bot API, processes private `/start` links with
 * the existing `confirmTelegramConnection` command, and persists the offset
 * that is already safe to confirm to Telegram. It is the contract the future
 * scheduler calls; delivery, scheduling and the real environment are other
 * slices.
 *
 * Invariants:
 * - One row per bot in `telegram_poll_cursor`, keyed by the bot's public
 *   numeric identity (`botId`, the token's decimal prefix — passed in by the
 *   scheduler, never derived from a token here). The token itself never
 *   enters this module.
 * - Lease: acquisition, confirmation and every position write are guarded in
 *   SQLite by the opaque owner token and a strict `leaseUntil` comparison
 *   against the current instant, read again when each operation runs. A page
 *   that outlives its lease confirms nothing and advances nothing; the
 *   confirmation guard rides the same SQL write that consumes the `/start`
 *   code, so a holder that lost the row never links a connection; the
 *   position write re-arms the lease, so one live lease covers the page; a
 *   holder of a different token releases nothing; and a crash is retaken
 *   once the lease expires.
 * - The idle-reset decision is computed by the acquiring update itself, over
 *   the row it acquires, so another poll advancing inside the window between
 *   one poll's read and its acquisition cannot make the reset stale.
 * - Offset: an update id is processed in ascending order and the persisted
 *   position moves only after the update's effect applied or it was finally
 *   discarded (an irrelevant update, or a `/start` refusal the command names
 *   as invalid, expired or consumed). A transient read, persistence or
 *   confirmation failure pins the position at that update and ends the page;
 *   confirmations already applied survive the replay, because the command's
 *   guarded consume only answers for the same still-pending code.
 * - A sequence that cannot advance (the position stopped advancing for
 *   48 hours — the remote queue itself keeps updates for about 24 h and may
 *   pick a new id range after a quiet week) resets the position to 0, so the
 *   next read goes without an offset and accepts ids below the old ones.
 * - A release that faults is never the outcome: the page's counts, its status
 *   and any earlier failure stand, and the stranded lease recovers by
 *   expiring. No raw driver chain escapes the call.
 * - Output is aggregate only: counts, one status, one fixed failure code.
 *   Bot input, link data, update ids and any third-party error text never
 *   appear in a result or in a thrown error.
 *
 * Refusals and misuse throw fixed, sanitized messages: `botId`, `authSecret`
 * and the clock are format-checked before any write.
 */

import { and, eq, gt, isNull, lte, or, sql } from "drizzle-orm"
import {
  confirmTelegramConnection,
  TelegramLeaseLostError,
} from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import { telegramPollCursor } from "@/server/db/schema"
import { AppError } from "@/server/errors"
import type { TelegramBotApi, TelegramUpdateReceipt } from "./bot-api"

/** One call reads at most this many updates; a small page, per the brief. */
export const TELEGRAM_POLL_PAGE_LIMIT = 20

/** One poll's claim, re-armed at every persisted position. */
const LEASE_MS = 60_000

/** 48 h without a moved position: the next read goes without an offset. */
const IDLE_RESET_MS = 48 * 60 * 60_000

/** The bot's public identity: the token prefix shape, 1–20 digits. */
const BOT_ID_PATTERN = /^[1-9][0-9]{0,19}$/

/**
 * The known `ValidationError` keys of `confirmTelegramConnection`: a code
 * that is invalid, expired or already consumed. Such an update is finally
 * discarded — its id may advance — while any other refusal stops the page
 * with its position held.
 */
const DISCARDABLE_CONFIRMATION_KEYS: ReadonlySet<string> = new Set([
  "errors.telegramConnection.chatIdInvalid",
  "errors.telegramConnection.codeInvalid",
])

export type TelegramPollFailure = "confirm" | "lease" | "persist" | "read"

export type TelegramPollStatus = "busy" | "empty" | "failed" | "processed"

/**
 * The aggregate answer of one poll: how many updates reached their effect or
 * final discard, how many link confirmations applied, and how the page ended
 * (`failure` is a fixed code, set only when the status is `failed`).
 */
export interface TelegramPollOutcome {
  confirmed: number
  failure: TelegramPollFailure | null
  processed: number
  status: TelegramPollStatus
}

/** Misuse of this module (input or clock): thrown before any write stands. */
export class TelegramPollInputError extends Error {
  constructor(reason: string) {
    super(`telegram poll input rejected: ${reason}`)
    this.name = "TelegramPollInputError"
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Trusted-shape check of one page element a fake transport may hand back. */
function asReceipt(value: unknown): TelegramUpdateReceipt | undefined {
  if (!isPlainObject(value)) return undefined
  const updateId = value.updateId
  if (
    typeof updateId !== "number" ||
    !Number.isSafeInteger(updateId) ||
    updateId < 1
  ) {
    return undefined
  }
  const start = value.start
  if (start === undefined) return { updateId }
  if (!isPlainObject(start)) return undefined
  return {
    start: { chatId: start.chatId, code: start.code } as {
      chatId: string
      code: string
    },
    updateId,
  }
}

/** The opaque lease token: 16 random bytes in hex, meaningless at rest. */
function newLeaseToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/**
 * Reads and processes one `getUpdates` page for `botId`. `bot` is only the
 * transport (`getUpdates`); the page comes back normalized by the adapter.
 * `now` is the injectable clock for deterministic proofs: the call reads it
 * again at every guarded operation, so lease and code validity are judged at
 * the instant each write runs, never at the instant the poll started.
 *
 * The call ends as `busy` (another poll holds the lease), `empty` (the page
 * moved nothing), `processed` (at least one update reached its effect or
 * final discard) or `failed` (a sanitized read, confirmation, persistence or
 * lease fault; everything before the fault is kept). A lease fault confirms
 * and recognizes nothing: the update stays for the current holder. No
 * outcome names an update id, a chat, a code or third-party prose.
 */
export async function pollTelegramUpdates(
  db: AppDatabase,
  input: {
    /** The server secret the link command seals chat ids with. */
    authSecret: string
    /** The injected Bot API transport, read side only. */
    bot: Pick<TelegramBotApi, "getUpdates">
    /** This bot's stable public decimal identity, validated by the caller. */
    botId: string
    /** Injectable clock; defaults to the wall clock, re-read at each step. */
    now?: () => Date
  },
): Promise<TelegramPollOutcome> {
  const { authSecret, bot, botId } = input
  if (typeof botId !== "string" || !BOT_ID_PATTERN.test(botId)) {
    throw new TelegramPollInputError("bot id")
  }
  if (typeof authSecret !== "string" || authSecret.length === 0) {
    throw new TelegramPollInputError("auth secret")
  }
  if (!isPlainObject(bot) || typeof bot.getUpdates !== "function") {
    throw new TelegramPollInputError("bot")
  }
  const clock = input.now ?? (() => new Date())
  const started = clock()
  if (!(started instanceof Date) || !Number.isFinite(started.getTime())) {
    throw new TelegramPollInputError("clock")
  }
  const outcome = (
    status: TelegramPollStatus,
    processed: number,
    confirmed: number,
    failure: TelegramPollFailure | null = null,
  ): TelegramPollOutcome => ({ confirmed, failure, processed, status })

  // Every guarded step judges validity at its own instant, not at the
  // instant the poll started: a slow page must not extend the lease.
  const instant = (): number => {
    const at = clock()
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
      throw new TelegramPollInputError("clock")
    }
    return at.getTime()
  }

  const nowMs = started.getTime()
  const owner = newLeaseToken()

  // The row seeds free at position 0; an existing row is never disturbed here.
  try {
    await db
      .insert(telegramPollCursor)
      .values({
        botId,
        lastProgressAt: started,
        lastUpdateId: 0,
        leaseOwner: null,
        leaseUntil: null,
      })
      .onConflictDoNothing()
  } catch {
    return outcome("failed", 0, 0, "persist")
  }

  // The row is acquired and its idle-reset decided by the same conditional
  // update: the CASE expressions read the row being acquired, so progress a
  // concurrent poll wrote between this poll's start and its acquisition is
  // never reset by a stale decision. The acquired position comes back through
  // RETURNING, so nothing is read before the decision.
  const idle = sql`${telegramPollCursor.lastUpdateId} > 0 and ${nowMs} - ${telegramPollCursor.lastProgressAt} >= ${IDLE_RESET_MS}`
  let position: number
  try {
    const [acquired] = await db
      .update(telegramPollCursor)
      .set({
        leaseOwner: owner,
        leaseUntil: new Date(nowMs + LEASE_MS),
        lastProgressAt: sql`case when ${idle} then ${nowMs} else ${telegramPollCursor.lastProgressAt} end`,
        lastUpdateId: sql`case when ${idle} then 0 else ${telegramPollCursor.lastUpdateId} end`,
      })
      .where(
        and(
          eq(telegramPollCursor.botId, botId),
          or(
            isNull(telegramPollCursor.leaseUntil),
            lte(telegramPollCursor.leaseUntil, started),
          ),
        ),
      )
      .returning({ lastUpdateId: telegramPollCursor.lastUpdateId })
    if (!acquired) {
      return outcome("busy", 0, 0)
    }
    position = acquired.lastUpdateId
  } catch {
    return outcome("failed", 0, 0, "persist")
  }

  // One guarded, fault-swallowing release: the page's outcome never depends
  // on it, the raw driver chain never escapes, and the owner-token guard
  // means an old holder can never clear a lease somebody else took over. If
  // the release faults the row keeps this poll's (expiring) lease, which is
  // exactly the crash path the lease contract already recovers from.
  const release = async (): Promise<void> => {
    try {
      await db
        .update(telegramPollCursor)
        .set({ leaseOwner: null, leaseUntil: null })
        .where(
          and(
            eq(telegramPollCursor.botId, botId),
            eq(telegramPollCursor.leaseOwner, owner),
          ),
        )
    } catch {
      // Recovery by expiry; the outcome is already decided.
    }
  }

  if (position > 0 && position >= Number.MAX_SAFE_INTEGER) {
    // The next offset is not representable: the sequence cannot advance.
    await release()
    return outcome("failed", 0, 0, "read")
  }

  let page: unknown
  try {
    page = await bot.getUpdates(
      position > 0
        ? { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: position + 1 }
        : { limit: TELEGRAM_POLL_PAGE_LIMIT },
    )
  } catch {
    // Every adapter failure is already sanitized; nothing further is kept.
    await release()
    return outcome("failed", 0, 0, "read")
  }
  if (!Array.isArray(page)) {
    await release()
    return outcome("failed", 0, 0, "read")
  }
  const receipts: TelegramUpdateReceipt[] = []
  for (const value of page) {
    const receipt = asReceipt(value)
    if (!receipt) {
      // One untrusted element poisons the page: a half page could skip an
      // id this consumer never really saw.
      await release()
      return outcome("failed", 0, 0, "read")
    }
    receipts.push(receipt)
  }
  receipts.sort((a, b) => a.updateId - b.updateId)

  // The page read is the slow step (the adapter may wait tens of seconds for
  // it): the lease only covers the effects after it if it is renewed here,
  // under the strict instant check. A page that came back after the lease
  // died confirms and recognizes nothing — the row's current owner will.
  const heldMs = instant()
  try {
    const [renewed] = await db
      .update(telegramPollCursor)
      .set({ leaseUntil: new Date(heldMs + LEASE_MS) })
      .where(
        and(
          eq(telegramPollCursor.botId, botId),
          eq(telegramPollCursor.leaseOwner, owner),
          gt(telegramPollCursor.leaseUntil, new Date(heldMs)),
        ),
      )
      .returning({ id: telegramPollCursor.botId })
    if (!renewed) {
      await release()
      return outcome("failed", 0, 0, "lease")
    }
  } catch {
    await release()
    return outcome("failed", 0, 0, "persist")
  }

  let processed = 0
  let confirmed = 0
  let failure: TelegramPollFailure | null = null
  for (const receipt of receipts) {
    if (receipt.updateId <= position) {
      // A lower id than the requested offset: the queue replayed what the
      // cursor already covers. Recognized, and not progress.
      continue
    }
    if (receipt.start) {
      // Fenced confirmation: the command re-checks the lease inside its own
      // guarded consume, at the instant it assembles that write, so losing
      // the row between here and there leaves the code pending for the
      // current holder. The clock is handed over as a function: the command
      // reads it after its own async preparation, at the assembly of the
      // batch, and derives the code's expiry and the lease re-arm from that
      // single sample. A lost lease is never a discard: nothing is acked.
      try {
        await confirmTelegramConnection(db, {
          authSecret,
          chatId: receipt.start.chatId,
          code: receipt.start.code,
          lease: { botId, owner, renewMs: LEASE_MS },
          now: () => new Date(instant()),
        })
        confirmed += 1
      } catch (error) {
        if (error instanceof TelegramLeaseLostError) {
          failure = "lease"
          break
        }
        if (
          error instanceof AppError &&
          DISCARDABLE_CONFIRMATION_KEYS.has(error.key)
        ) {
          // Invalid, expired or already consumed: a final discard, so the
          // id may advance. Any other refusal holds the position.
        } else {
          failure = "confirm"
          break
        }
      }
    }
    // The effect (or the final discard) is settled: move the position under
    // the ownership guard, at this instant, re-arming the lease with it.
    const writeMs = instant()
    try {
      const [advanced] = await db
        .update(telegramPollCursor)
        .set({
          lastProgressAt: new Date(writeMs),
          lastUpdateId: receipt.updateId,
          leaseUntil: new Date(writeMs + LEASE_MS),
        })
        .where(
          and(
            eq(telegramPollCursor.botId, botId),
            eq(telegramPollCursor.leaseOwner, owner),
            gt(telegramPollCursor.leaseUntil, new Date(writeMs)),
          ),
        )
        .returning({ id: telegramPollCursor.botId })
      if (!advanced) {
        failure = "lease"
        break
      }
    } catch {
      failure = "persist"
      break
    }
    position = receipt.updateId
    processed += 1
  }

  await release()
  if (failure) return outcome("failed", processed, confirmed, failure)
  return outcome(processed > 0 ? "processed" : "empty", processed, confirmed)
}
