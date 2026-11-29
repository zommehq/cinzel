import { and, lt, lte, ne, or, sql } from "drizzle-orm"
import { z } from "zod"
import type { AppDatabase } from "@/server/commands/types"
import { otpSendThrottle } from "@/server/db/schema"
import { canReceiveAuthEmail } from "./agent-auth"

/**
 * Cooldown between two OTP sends to the same e-mail: cheap against mail
 * bombing through the sessionless reset and verification resend endpoints.
 */
export const OTP_SEND_COOLDOWN_MS = 60_000

/** …and at most this many sends per e-mail per UTC day. */
export const OTP_SEND_DAILY_MAX = 10

/**
 * Throttle rows older than this are pruned on the write path, so distinct
 * e-mail floods cannot grow the table without bound.
 */
const THROTTLE_ROW_TTL_MS = 2 * 24 * 60 * 60 * 1000

/** Public e-mail input on the sessionless auth fns (RFC 5321 caps at 254). */
export const authEmailSchema = z.string().email().max(254)

export function normalizeThrottleEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * The namespaced throttle key of an invite e-mail in `otpSendThrottle`: it
 * shares the table and the cooldown/daily-cap semantics with the OTP sends
 * but never collides with the bare-address rows (`invite:a@b.com` vs
 * `a@b.com`), so a revoked-and-resent invite cannot flood the address and an
 * OTP resend cannot eat the invite budget.
 */
export function inviteSendKey(email: string): string {
  return `invite:${normalizeThrottleEmail(email)}`
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

export type OtpSendClaim = { allowed: boolean }

/**
 * Claims one OTP send for `email`. Returns `{ allowed: false }` when the
 * e-mail was sent to less than `OTP_SEND_COOLDOWN_MS` ago or already
 * hit `OTP_SEND_DAILY_MAX` today — the caller answers `{ ok: true }`
 * either way so the throttle never reveals whether the account exists.
 *
 * The decision and the reservation are ONE conditional upsert
 * (`INSERT … ON CONFLICT DO UPDATE … WHERE`): the cooldown and the daily
 * budget are re-checked against the row as the statement runs, and only a
 * granted claim writes (and returns) a row. Two processes claiming the
 * same e-mail at the same instant therefore cannot both pass the check —
 * whichever statement runs second sees the row the first one reserved and
 * the `WHERE` rejects it. The daily counter advances from the state in the
 * database (`dayCount + 1`, or a reset to `1` when the UTC day rolls over)
 * inside the same expression, so no count is lost to a read-then-write
 * window.
 *
 * The claim lives in its own table (not `verification`): the OTP plugin
 * deletes the verification row for unknown e-mails, so that table can
 * neither throttle them nor hold a daily count. The claim is recorded even
 * for unknown e-mails, keeping the answer identical for both.
 */
export async function claimOtpSend(
  db: AppDatabase,
  email: string,
  now: number = Date.now(),
): Promise<OtpSendClaim> {
  const normalized = normalizeThrottleEmail(email)
  await db
    .delete(otpSendThrottle)
    .where(lt(otpSendThrottle.lastSentAt, now - THROTTLE_ROW_TTL_MS))
  const day = utcDay(now)
  const [claim] = await db
    .insert(otpSendThrottle)
    .values({ day, dayCount: 1, email: normalized, lastSentAt: now })
    .onConflictDoUpdate({
      target: otpSendThrottle.email,
      where: and(
        lte(otpSendThrottle.lastSentAt, now - OTP_SEND_COOLDOWN_MS),
        or(
          ne(otpSendThrottle.day, day),
          lt(otpSendThrottle.dayCount, OTP_SEND_DAILY_MAX),
        ),
      ),
      set: {
        day,
        dayCount: sql`CASE WHEN ${otpSendThrottle.day} = ${day} THEN ${otpSendThrottle.dayCount} + 1 ELSE 1 END`,
        lastSentAt: now,
      },
    })
    .returning({ lastSentAt: otpSendThrottle.lastSentAt })
  return { allowed: claim !== undefined }
}

/**
 * Minimum time a public OTP server function takes to answer. A known
 * e-mail waits on the e-mail API and an unknown one does not; padding every
 * answer to this floor keeps the two indistinguishable by timing.
 */
export const OTP_SEND_RESPONSE_FLOOR_MS = 1_500

export type OtpSendClock = {
  now: () => number
  sleep: (ms: number) => Promise<void>
}

const realClock: OtpSendClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * The one path for every public OTP send: claims the per-e-mail budget,
 * runs `send` only when allowed and answers `{ ok: true }` after the
 * response floor, so throttled, unknown, delivered and failed sends all
 * look the same from outside.
 */
export async function sendThrottledOtp(
  db: AppDatabase,
  email: string,
  send: (normalizedEmail: string) => Promise<unknown>,
  clock: OtpSendClock = realClock,
): Promise<{ ok: true }> {
  const startedAt = clock.now()
  const normalized = normalizeThrottleEmail(email)
  try {
    const claim = await claimOtpSend(db, normalized, startedAt)
    if (claim.allowed && (await canReceiveAuthEmail(db, normalized))) {
      await send(normalized)
    }
  } catch {
    // Non-enumeration above all: a delivery failure looks like success.
  }
  const remaining = OTP_SEND_RESPONSE_FLOOR_MS - (clock.now() - startedAt)
  if (remaining > 0) await clock.sleep(remaining)
  return { ok: true }
}
