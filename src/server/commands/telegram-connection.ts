import { and, eq, gt, isNotNull, sql } from "drizzle-orm"
import { generateId } from "@/server/db/id"
import {
  telegramConnection,
  telegramPollCursor,
  workspaceMembership,
} from "@/server/db/schema"
import type { AtomicStatement } from "@/server/db/transaction"
import {
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import { ForbiddenError, ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import {
  decryptTelegramChatId,
  encryptTelegramChatId,
} from "./telegram-chat-secret"
import type { AppDatabase } from "./types"

/**
 * The private-chat link of one human membership (CIN-76). One bot per
 * instance; the link belongs to the membership, so removing the member takes
 * it (schema cascade) and a later invite inherits nothing.
 *
 * Link and unlink are human-session actions. The `/start` code is random,
 * single-use and short-lived; only its digest and expiry are stored, and
 * `startTelegramConnection` hands the plaintext back once so the caller can
 * build the deep link. Confirming runs as one guarded update: the code, its
 * expiry and the row must all still match, so an invalid, expired, rotated,
 * consumed or raced code changes nothing and two consumers have one winner.
 * Each effective confirmation also re-issues `authVersion`, the opaque
 * version queued deliveries pin to: after it, deliveries authorized under
 * the previous chat or link state stop resolving, and a pending-code
 * rotation never touches it.
 *
 * No read here carries the chat id, the ciphertext or the code: status
 * returns state plus the opaque generation reference of a pending challenge
 * (see `challengeGeneration`), and `resolveTelegramChatId` is the dedicated
 * internal
 * path that opens the cipher for delivery. Refusals are i18n keys and never
 * quote input.
 */

/** The start code dies with it: 10 minutes, the brief's ceiling. */
export const telegramStartCodeTtlMs = 10 * 60_000

const CODE_MAX_LENGTH = 64
const CODE_ALPHABET = /^[A-Za-z0-9_-]+$/
const CHAT_ID_FORMAT = /^[1-9][0-9]*$/

export type TelegramConnectionState = "connected" | "disconnected" | "pending"

export interface TelegramConnectionStatus {
  /** The live link's stable identity; null when there is no row at all. */
  connectionId: string | null
  /** Set only while a code is pending (may already be past). */
  expiresAt: Date | null
  /**
   * The public, opaque reference of the pending challenge (see
   * `challengeGeneration`): set only while a code is pending, null in every
   * other state. Rotation (including a rotation made by another tab of the
   * same session) changes it even within the same instant.
   */
  generation: string | null
  state: TelegramConnectionState
}

function assertHumanSession(actor: WorkspaceActor): void {
  if (actor.kind !== "human") {
    throw new ForbiddenError("errors.telegramConnection.humanOnly")
  }
}

function sha256Base64Url(value: string): Promise<string> {
  return crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(value))
    .then((digest) => {
      const bytes = new Uint8Array(digest)
      let binary = ""
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")
    })
}

/**
 * The public reference of a pending challenge: one more one-way SHA-256 over
 * the stored digest, base64url, truncated to 16 characters (96 bits, so a
 * rotation inside one second still yields a distinct value). It lets a client
 * tie a one-shot deep link to the generation it was minted for without
 * learning the code, the stored digest, the connection id or any chat
 * material: the digest is already a digest of 128 bits of fresh randomness,
 * and this second, salted hash is truncated on top of it.
 */
async function challengeGeneration(digest: string): Promise<string> {
  return (await sha256Base64Url(`cinzel-telegram-gen:${digest}`)).slice(0, 16)
}

function newStartCode(): string {
  // 16 random bytes in base64url: 22 characters, inside the 64 a Telegram
  // `/start` deep link admits.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/**
 * The opaque version of the delivery authorization (CIN-76): 16 random
 * bytes in hex, the same width the 0045 backfill mints for links 0044
 * already confirmed. One is issued per effective confirmation, so a queued
 * delivery pinned to the previous version stops resolving whatever the new
 * chat is; rotating a still-pending code never issues one (the active
 * chat's version survives), and null means no chat is active. The value is
 * internal: it never reaches an API response, a log or an activity row.
 */
function newAuthVersion(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return hex
}

/** The actor's membership of their workspace, or null (stale actor). */
async function currentMembershipId(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<string | null> {
  const [row] = await db
    .select({ id: workspaceMembership.id })
    .from(workspaceMembership)
    .where(
      and(
        eq(workspaceMembership.userId, actor.userId),
        eq(workspaceMembership.workspaceId, actor.workspaceId),
      ),
    )
  return row?.id ?? null
}

export async function getTelegramConnectionStatus(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<TelegramConnectionStatus> {
  const [row] = await db
    .select({
      chatIdCipher: telegramConnection.chatIdCipher,
      connectionId: telegramConnection.id,
      expiresAt: telegramConnection.startCodeExpiresAt,
      startCodeDigest: telegramConnection.startCodeDigest,
    })
    .from(telegramConnection)
    .where(
      and(
        eq(telegramConnection.userId, actor.userId),
        eq(telegramConnection.workspaceId, actor.workspaceId),
      ),
    )
  if (!row) {
    return {
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    }
  }
  if (row.chatIdCipher) {
    return {
      connectionId: row.connectionId,
      expiresAt: null,
      generation: null,
      state: "connected",
    }
  }
  return {
    connectionId: row.connectionId,
    expiresAt: row.expiresAt,
    generation: row.startCodeDigest
      ? await challengeGeneration(row.startCodeDigest)
      : null,
    state: "pending",
  }
}

async function rotateStartCode(
  db: AppDatabase,
  connectionId: string,
  digest: string,
  expiresAt: Date,
  now: Date,
): Promise<boolean> {
  const [claimed] = await runAtomic(db, [
    db
      .update(telegramConnection)
      .set({
        startCodeDigest: digest,
        startCodeExpiresAt: expiresAt,
        updatedAt: now,
      })
      .where(eq(telegramConnection.id, connectionId))
      .returning({ id: telegramConnection.id }),
  ])
  return Boolean(claimed?.[0])
}

/**
 * Begins (or re-codes) the link of the actor's membership and returns the
 * code once. A live link keeps its identity, cipher and delivery
 * authorization version; only the pending code rotates, so the old deep
 * link stops working. The insert runs guarded
 * by the membership row, so a membership withdrawn between the read and the
 * write leaves no link behind.
 */
export async function startTelegramConnection(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { now?: Date },
): Promise<{
  code: string
  connectionId: string
  /** The opaque reference of the challenge this code belongs to. */
  generation: string
  expiresAt: Date
}> {
  assertHumanSession(actor)
  const now = input.now ?? new Date()
  const code = newStartCode()
  const digest = await sha256Base64Url(code)
  const generation = await challengeGeneration(digest)
  const expiresAt = new Date(now.getTime() + telegramStartCodeTtlMs)

  const membershipId = await currentMembershipId(db, actor)
  if (!membershipId) {
    throw new ForbiddenError("errors.telegramConnection.membershipRequired")
  }
  const [existing] = await db
    .select({ connectionId: telegramConnection.id })
    .from(telegramConnection)
    .where(
      and(
        eq(telegramConnection.userId, actor.userId),
        eq(telegramConnection.workspaceId, actor.workspaceId),
      ),
    )
  if (existing) {
    if (
      !(await rotateStartCode(
        db,
        existing.connectionId,
        digest,
        expiresAt,
        now,
      ))
    ) {
      throw new ForbiddenError("errors.telegramConnection.membershipRequired")
    }
    return { code, connectionId: existing.connectionId, expiresAt, generation }
  }

  // Column order follows the table's physical order (`insertWhen` maps
  // positionally); `authVersion` arrives last, as 0045 added it, and stays
  // null while no chat is active.
  const row = {
    chatIdCipher: null,
    createdAt: now,
    id: generateId(),
    membershipId,
    startCodeDigest: digest,
    startCodeExpiresAt: expiresAt,
    updatedAt: now,
    userId: actor.userId,
    workspaceId: actor.workspaceId,
    authVersion: null,
  }
  try {
    await runAtomic(db, [
      insertWhen(
        db,
        telegramConnection,
        row,
        workspaceMembership,
        eq(workspaceMembership.id, membershipId),
      ),
    ])
  } catch (error) {
    // A concurrent start won the unique slot first: rotate its row instead.
    if (!isUniqueViolation(error, "telegram_connection_user_workspace_uq")) {
      throw error
    }
  }
  const [created] = await db
    .select({ connectionId: telegramConnection.id })
    .from(telegramConnection)
    .where(
      and(
        eq(telegramConnection.userId, actor.userId),
        eq(telegramConnection.workspaceId, actor.workspaceId),
      ),
    )
  if (!created) {
    // The membership guard held the insert back: withdrawn between read and
    // write, exactly the race the brief names.
    throw new ForbiddenError("errors.telegramConnection.membershipRequired")
  }
  if (created.connectionId !== row.id) {
    if (
      !(await rotateStartCode(db, created.connectionId, digest, expiresAt, now))
    ) {
      throw new ForbiddenError("errors.telegramConnection.membershipRequired")
    }
    return { code, connectionId: created.connectionId, expiresAt, generation }
  }
  return { code, connectionId: row.id, expiresAt, generation }
}

/**
 * Internal fencing signal of a lease-guarded confirmation (poll consumer
 * only): at the instant the guarded write ran, the named poll lease was no
 * longer this consumer's alive claim, so the consume applied nothing. It is
 * not a user-facing refusal and carries no input: the consumer maps it to its
 * own fixed `lease` failure and leaves the update for the row's current owner.
 */
export class TelegramLeaseLostError extends Error {
  constructor() {
    super("telegram confirmation lease lost")
    this.name = "TelegramLeaseLostError"
  }
}

/**
 * Consumes one `/start` code for the internal update consumer (no actor: the
 * Telegram update carries the code and the chat, not a session). The code
 * format and the chat id format are checked first; the chat id stays a
 * positive integer within the supported precision and never appears in an
 * error. The update is the single winner check: it claims the row only while
 * the same digest is still pending and unexpired **at the instant that write
 * runs**, so a second, racing or replayed consume changes nothing and a code
 * that expired after the caller read its inputs is a definite refusal here.
 *
 * The optional `lease` is the poll consumer's internal fencing, never a
 * public input: the claim's WHERE then also requires the named
 * `telegram_poll_cursor` row to still carry this owner token with an alive
 * lease at the write's instant, and the same atomic batch re-arms that lease
 * to the write's instant plus `renewMs`. A confirmation made without the
 * lease is unaffected.
 *
 * The judgment instant is sampled when the atomic batch is assembled —
 * after every async preparation step (the code digest, the pending lookup,
 * the chat cipher), never at entry. A caller may pin the instant with a
 * fixed `now` (the instant is then exactly what it handed in); otherwise the
 * injected clock function or the wall clock is read at that assembly. The
 * batch's expiry and lease comparisons all derive from that one sample and
 * are evaluated when the driver executes the statements: the only span
 * between sampling and SQL is the dispatch of the single atomic batch, with
 * no async preparation inside it.
 */
export async function confirmTelegramConnection(
  db: AppDatabase,
  input: {
    authSecret: string
    chatId: string
    code: string
    /**
     * Internal poll fencing: confirm and re-arm only inside this live lease,
     * whose re-arm length (`renewMs`) is derived into an instant at the
     * write's assembly, from the same sample that guards the claim.
     */
    lease?: { botId: string; owner: string; renewMs: number }
    /** Fixed instant, or a clock read at the write's assembly; default wall clock. */
    now?: Date | (() => Date)
  },
): Promise<{ connectionId: string; replacedChat: boolean }> {
  if (
    typeof input.code !== "string" ||
    input.code.length < 1 ||
    input.code.length > CODE_MAX_LENGTH ||
    !CODE_ALPHABET.test(input.code)
  ) {
    throw new ValidationError("errors.telegramConnection.codeInvalid")
  }
  if (
    typeof input.chatId !== "string" ||
    !CHAT_ID_FORMAT.test(input.chatId) ||
    Number(input.chatId) > Number.MAX_SAFE_INTEGER
  ) {
    throw new ValidationError("errors.telegramConnection.chatIdInvalid")
  }
  const digest = await sha256Base64Url(input.code)
  const [pending] = await db
    .select({
      connectionId: telegramConnection.id,
      hadChat: sql<number>`(${isNotNull(telegramConnection.chatIdCipher)})`.as(
        "hadChat",
      ),
    })
    .from(telegramConnection)
    .where(eq(telegramConnection.startCodeDigest, digest))
  if (!pending) {
    throw new ValidationError("errors.telegramConnection.codeInvalid")
  }
  const chatIdCipher = await encryptTelegramChatId({
    authSecret: input.authSecret,
    chatId: input.chatId,
    connectionId: pending.connectionId,
  })
  // The judgment instant, taken now — after the digest, the pending lookup
  // and the cipher: a code that expired during the async preparation dies
  // here instead of linking late. A fixed caller date passes through
  // untouched; the clock alternatives (caller function, wall clock) are read
  // at this assembly. The claim's expiry test, the lease fence, the batch's
  // re-arm and the refusal classification below all derive from this one
  // sample, so inspection and assembly never straddle two instants.
  const now =
    typeof input.now === "function" ? input.now() : (input.now ?? new Date())
  // The lease fence rides the claim itself: the subquery is evaluated by the
  // same UPDATE that consumes the code, at that write's instant, so a SELECT
  // made before the consume can never authorize it. The batch's second
  // statement re-arms the same lease under the same guard, to this instant
  // plus the lease's own renewal window.
  const claim = db
    .update(telegramConnection)
    .set({
      authVersion: newAuthVersion(),
      chatIdCipher,
      startCodeDigest: null,
      startCodeExpiresAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(telegramConnection.id, pending.connectionId),
        eq(telegramConnection.startCodeDigest, digest),
        gt(telegramConnection.startCodeExpiresAt, now),
        input.lease
          ? sql`exists (select 1 from ${telegramPollCursor} where ${telegramPollCursor.botId} = ${input.lease.botId} and ${telegramPollCursor.leaseOwner} = ${input.lease.owner} and ${telegramPollCursor.leaseUntil} > ${now.getTime()})`
          : undefined,
      ),
    )
    .returning({ id: telegramConnection.id })
  const statements: AtomicStatement[] = input.lease
    ? [
        claim,
        db
          .update(telegramPollCursor)
          .set({
            leaseUntil: new Date(now.getTime() + input.lease.renewMs),
          })
          .where(
            and(
              eq(telegramPollCursor.botId, input.lease.botId),
              eq(telegramPollCursor.leaseOwner, input.lease.owner),
              gt(telegramPollCursor.leaseUntil, now),
            ),
          )
          .returning({ botId: telegramPollCursor.botId }),
      ]
    : [claim]
  const batchResults = await runAtomic(db, statements)
  const claimed = batchResults[0] as { id: string }[] | undefined
  if (!claimed?.[0]) {
    if (input.lease) {
      // The fenced consume applied nothing; name the real cause. The claim
      // above was already guarded atomically, so this read only classifies:
      // without a live lease the update stays for the row's current owner.
      const [alive] = await db
        .select({ botId: telegramPollCursor.botId })
        .from(telegramPollCursor)
        .where(
          and(
            eq(telegramPollCursor.botId, input.lease.botId),
            eq(telegramPollCursor.leaseOwner, input.lease.owner),
            gt(telegramPollCursor.leaseUntil, now),
          ),
        )
      if (!alive) throw new TelegramLeaseLostError()
    }
    throw new ValidationError("errors.telegramConnection.codeInvalid")
  }
  return {
    connectionId: pending.connectionId,
    replacedChat: Boolean(pending.hadChat),
  }
}

/**
 * Drops the link and its pending code (one delete, so both go together).
 * Idempotent: an actor with no link reads the same disconnected state.
 */
export async function disconnectTelegramConnection(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<{ state: "disconnected" }> {
  assertHumanSession(actor)
  await db
    .delete(telegramConnection)
    .where(
      and(
        eq(telegramConnection.userId, actor.userId),
        eq(telegramConnection.workspaceId, actor.workspaceId),
      ),
    )
  return { state: "disconnected" }
}

/**
 * The delivery path's read of the chat id (CIN-76's next slice): the one
 * caller allowed to open the cipher, by connection id. Null when the link is
 * absent or never confirmed; the decryption failure is a constant message.
 */
export async function resolveTelegramChatId(
  db: AppDatabase,
  input: { authSecret: string; connectionId: string },
): Promise<string | null> {
  const [row] = await db
    .select({ chatIdCipher: telegramConnection.chatIdCipher })
    .from(telegramConnection)
    .where(eq(telegramConnection.id, input.connectionId))
  if (!row?.chatIdCipher) return null
  return decryptTelegramChatId({
    authSecret: input.authSecret,
    ciphertext: row.chatIdCipher,
    connectionId: input.connectionId,
  })
}
