import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { NotificationEvent } from "@/lib/notification-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import { proposeDraft, rejectDraft } from "@/server/commands/agent-draft"
import { startAgentRun } from "@/server/commands/agent-run"
import {
  createIntake,
  requestIntakeClarification,
  respondToIntakeClarification,
} from "@/server/commands/intake"
import { removeMember } from "@/server/commands/membership"
import { telegramPendingCap } from "@/server/commands/notification"
import { setTelegramNotificationPreference } from "@/server/commands/notification-preference"
import { emitOverdueUpdateReminders } from "@/server/commands/pending-decisions"
import { createProject, updateProject } from "@/server/commands/project"
import {
  archiveProject,
  restoreProject,
  trashProject,
  unarchiveProject,
} from "@/server/commands/project-lifecycle"
import { postProjectUpdate } from "@/server/commands/project-update"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  startTelegramConnection,
} from "@/server/commands/telegram-connection"
import { telegramDecisionSuspended } from "@/server/commands/telegram-delivery"
import type { AppDatabase } from "@/server/commands/types"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  project as projectTable,
  telegramConnection,
  telegramDelivery,
  telegramDeliveryGate,
} from "@/server/db/schema"
import {
  createFileDb,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  createTelegramBotApi,
  type TelegramBotApi,
  TelegramInputError,
  TelegramRejectedError,
  TelegramRetryableError,
  TelegramTransportError,
} from "./bot-api"
import {
  deliverDueTelegram,
  type TelegramPrepareMessage,
  telegramDeliveryBatch,
  telegramMaxAttempts,
} from "./deliver"
import { prepareTelegramMessage } from "./message"

/**
 * The delivery worker over a synthetic SQLite and a fake Bot API: what a
 * batch sends, what it refuses to send, how it settles and pauses the queue,
 * and what it says about itself (counts only). The projection is injected —
 * the real one is a parallel slice — but eligibility runs through the real
 * `resolveTelegramDelivery` against the real fixture link.
 */

const NOW = new Date("2026-12-02T12:00:00Z")
const authSecret = "test-server-secret-0123456789abcdef-32"
const BOT_ID = "7123456789"
const APP_URL = "https://cinzel.example"
const CHAT_A = "6123456789"
const CHAT_B = "9876543210"

interface Link {
  actor: WorkspaceActor
  authVersion: string
  connectionId: string
  userId: string
  workspaceId: string
}

/** A member of `workspaceId` with the commented switch on and a live link. */
async function seedLinked(
  db: AppDatabase,
  input: { chatId: string; name: string; workspaceId: string },
): Promise<Link> {
  const member = await seedMember(db, {
    name: input.name,
    now: NOW,
    role: "member",
    workspaceId: input.workspaceId,
  })
  await setTelegramNotificationPreference(db, member.actor, {
    enabled: true,
    event: "commented",
    now: NOW,
  })
  const { code } = await startTelegramConnection(db, member.actor, { now: NOW })
  await confirmTelegramConnection(db, {
    authSecret,
    chatId: input.chatId,
    code,
    now: NOW,
  })
  const [row] = await db
    .select({
      authVersion: telegramConnection.authVersion,
      connectionId: telegramConnection.id,
    })
    .from(telegramConnection)
    .where(eq(telegramConnection.userId, member.userId))
  return {
    actor: member.actor,
    authVersion: row?.authVersion ?? "",
    connectionId: row?.connectionId ?? "",
    userId: member.userId,
    workspaceId: input.workspaceId,
  }
}

let eventSeq = 0

/** One due queue row for the link, pinned to a hand-written event. */
async function queue(
  db: AppDatabase,
  link: Link,
  options?: { nextAttemptAt?: Date },
): Promise<string> {
  eventSeq += 1
  const eventId = `ev-${eventSeq}`
  await db.insert(activityEvent).values({
    createdAt: NOW,
    id: eventId,
    payload: "{}",
    targetId: link.workspaceId,
    targetType: "workspace",
    type: "issue.commented",
    workspaceId: link.workspaceId,
  })
  const deliveryId = generateId()
  await db.insert(telegramDelivery).values({
    authVersion: link.authVersion,
    connectionId: link.connectionId,
    createdAt: NOW,
    eventId,
    id: deliveryId,
    nextAttemptAt: options?.nextAttemptAt ?? NOW,
    userId: link.userId,
    workspaceId: link.workspaceId,
  })
  return deliveryId
}

type SendBehavior = (chatId: string, index: number) => void | Promise<void>

function makeBot(behavior?: SendBehavior): {
  bot: Pick<TelegramBotApi, "sendMessage">
  calls: { chatId: string; text: string }[]
} {
  const calls: { chatId: string; text: string }[] = []
  return {
    bot: {
      async sendMessage(input) {
        const index = calls.length
        calls.push({ ...input })
        await behavior?.(input.chatId, index)
      },
    },
    calls,
  }
}

const project: TelegramPrepareMessage = async (_db, context) => ({
  text: `msg ${context.deliveryId}`,
})

/**
 * Wraps `db` so the Nth resolver SELECT — the one whose field list carries
 * `cipher`, what `resolveTelegramDelivery` really issues — rejects once with
 * a synthetic outage before reading anything. Every other call, writes
 * included, runs on the real database; `seen` counts resolver reads so a
 * test proves which of the two lookups failed.
 */
function failResolverSelect(
  db: AppDatabase,
  failOn: number,
): { db: AppDatabase; seen: () => number } {
  let seenCount = 0
  let armed = true
  const proxy = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== "select" || typeof value !== "function") {
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value
      }
      return (spec?: Record<string, unknown>) => {
        if (spec !== undefined && "cipher" in spec) {
          seenCount += 1
          if (armed && seenCount === failOn) {
            armed = false
            throw new Error("synthetic read outage")
          }
        }
        return (value as (s?: unknown) => unknown).call(target, spec)
      }
    },
  })
  return { db: proxy, seen: () => seenCount }
}

type UpdateChain = {
  set: (patch: Record<string, unknown>) => UpdateChain
  where: (...args: unknown[]) => UpdateChain
  returning: (...args: unknown[]) => UpdateChain
} & PromiseLike<unknown>

/**
 * Wraps `db` so the first `failures` writes of `nextBatchAt` to the gate
 * that carry no `returning` — the 429 deferral and the release, exactly —
 * reject with a synthetic outage instead of touching the database. The
 * lease-taking gate claim (`returning`) and every row write run normally.
 */
function failGateFloorWrites(db: AppDatabase, failures: number): AppDatabase {
  let armed = failures
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== "update" || typeof value !== "function") {
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value
      }
      const update = (value as (table: unknown) => UpdateChain).bind(target)
      return (table: unknown) => {
        let chain = update(table)
        if (table !== telegramDeliveryGate) return chain
        let setsFloor = false
        let returns = false
        const wrapped = {
          set: (patch: Record<string, unknown>) => {
            if ("nextBatchAt" in patch) setsFloor = true
            chain = chain.set(patch)
            return wrapped
          },
          where: (...args: unknown[]) => {
            chain = chain.where(...args)
            return wrapped
          },
          returning: (...args: unknown[]) => {
            returns = true
            chain = chain.returning(...args)
            return wrapped
          },
          // biome-ignore lint/suspicious/noThenProperty: intentional thenable, this wrapper must await like the drizzle builder it stands in for
          then: (
            onOk?: (value: unknown) => unknown,
            onErr?: (error: unknown) => unknown,
          ) => {
            if (armed > 0 && setsFloor && !returns) {
              armed -= 1
              return Promise.reject(
                new Error("synthetic gate write outage"),
              ).then(onOk, onErr)
            }
            return (chain as PromiseLike<unknown>).then(onOk, onErr)
          },
          catch: (onErr?: (error: unknown) => unknown) =>
            (
              wrapped.then as (
                onOk?: (value: unknown) => unknown,
                onErr?: (error: unknown) => unknown,
              ) => Promise<unknown>
            )(undefined, onErr),
        } as unknown as UpdateChain
        return wrapped
      }
    },
  }) as unknown as AppDatabase
}

/**
 * Wraps `db` so the first settle that parks a claimed row under
 * `decision_suspended` rejects once instead of touching the database.
 * Only the second-look park settle carries the code together with the
 * lease release, so the unclaimed candidate-arm park (`suspendUnsent`,
 * which holds no claim to clear) and the sweep writes run untouched.
 */
function failSuspensionParkWrite(db: AppDatabase): AppDatabase {
  let armed = true
  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop !== "update" || typeof value !== "function") {
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value
      }
      const update = (value as (table: unknown) => UpdateChain).bind(target)
      return (table: unknown) => {
        let chain = update(table)
        if (table !== telegramDelivery) return chain
        let parks = false
        const wrapped = {
          set: (patch: Record<string, unknown>) => {
            parks =
              patch.lastError === telegramDecisionSuspended &&
              "leaseUntil" in patch
            chain = chain.set(patch)
            return wrapped
          },
          where: (...args: unknown[]) => {
            chain = chain.where(...args)
            return wrapped
          },
          returning: (...args: unknown[]) => {
            chain = chain.returning(...args)
            return wrapped
          },
          // biome-ignore lint/suspicious/noThenProperty: intentional thenable, this wrapper must await like the drizzle builder it stands in for
          then: (
            onOk?: (value: unknown) => unknown,
            onErr?: (error: unknown) => unknown,
          ) => {
            if (armed && parks) {
              armed = false
              return Promise.reject(
                new Error("synthetic park write outage"),
              ).then(onOk, onErr)
            }
            return (chain as PromiseLike<unknown>).then(onOk, onErr)
          },
          catch: (onErr?: (error: unknown) => unknown) =>
            (
              wrapped.then as (
                onOk?: (value: unknown) => unknown,
                onErr?: (error: unknown) => unknown,
              ) => Promise<unknown>
            )(undefined, onErr),
        } as unknown as UpdateChain
        return wrapped
      }
    },
  }) as unknown as AppDatabase
}

/**
 * Sends `count` batches where the transport always fails, each at the
 * instant the row becomes due, and returns the instant the row is next
 * due. The row lands on `attempts = count`, one short of the limit when
 * `count` is `telegramMaxAttempts - 1`.
 */
async function burnAttempts(
  db: AppDatabase,
  deliveryId: string,
  count: number,
): Promise<Date> {
  const { bot } = makeBot(() => {
    throw new TelegramTransportError()
  })
  let now = NOW
  for (let index = 0; index < count; index += 1) {
    const result = await deliver(db, bot, { now })
    expect(result.retried).toBe(1)
    const row = await rowState(db, deliveryId)
    now = row?.nextAttemptAt as Date
  }
  return now
}

function deliver(
  db: AppDatabase,
  bot: Pick<TelegramBotApi, "sendMessage">,
  options?: {
    clock?: () => number
    now?: Date
    prepareMessage?: TelegramPrepareMessage
  },
) {
  return deliverDueTelegram(db, {
    appUrl: APP_URL,
    authSecret,
    bot,
    botId: BOT_ID,
    prepareMessage: options?.prepareMessage ?? project,
    now: options?.now ?? NOW,
    // A fixed frozen clock by default: elapsed time only moves in the tests
    // that script it, so anchoring and deadlines stay deterministic.
    clock: options?.clock ?? (() => 0),
  })
}

async function rowState(db: AppDatabase, deliveryId: string) {
  const [row] = await db
    .select({
      attempts: telegramDelivery.attempts,
      deliveredAt: telegramDelivery.deliveredAt,
      lastAttemptAt: telegramDelivery.lastAttemptAt,
      lastError: telegramDelivery.lastError,
      leaseUntil: telegramDelivery.leaseUntil,
      nextAttemptAt: telegramDelivery.nextAttemptAt,
      status: telegramDelivery.status,
    })
    .from(telegramDelivery)
    .where(eq(telegramDelivery.id, deliveryId))
  return row
}

async function gateState(db: AppDatabase) {
  const [row] = await db
    .select({
      botId: telegramDeliveryGate.botId,
      leaseOwner: telegramDeliveryGate.leaseOwner,
      leaseUntil: telegramDeliveryGate.leaseUntil,
      nextBatchAt: telegramDeliveryGate.nextBatchAt,
    })
    .from(telegramDeliveryGate)
  return row
}

/** A workspace with one linked member; returns the owner and the link. */
async function seedWorld(db: AppDatabase, chatId = CHAT_A) {
  const owner = await seedOwner(db, { now: NOW })
  const link = await seedLinked(db, {
    chatId,
    name: "Bruno",
    workspaceId: owner.workspaceId,
  })
  return { link, owner }
}

describe("telegram delivery worker", () => {
  test("a due row goes out once and settles as succeeded, counts only", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const seen: { appUrl: string; deliveryId: string }[] = []
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot, {
      prepareMessage: async (dbArg, context) => {
        seen.push(context)
        return project(dbArg, context)
      },
    })

    expect(result).toEqual({
      claimed: 1,
      deferred: 0,
      discarded: 0,
      failed: 0,
      outcome: "ran",
      retried: 0,
      suspended: 0,
      succeeded: 1,
    })
    expect(Object.keys(result).sort()).toEqual([
      "claimed",
      "deferred",
      "discarded",
      "failed",
      "outcome",
      "retried",
      "succeeded",
      "suspended",
    ])
    expect(calls).toEqual([{ chatId: CHAT_A, text: `msg ${deliveryId}` }])
    // The projection gets the app url and the delivery id, nothing else.
    expect(seen).toEqual([{ appUrl: APP_URL, deliveryId }])
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("succeeded")
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toBeNull()
    expect(row?.deliveredAt).toEqual(NOW)
    expect(row?.lastAttemptAt).toEqual(NOW)
    expect(row?.leaseUntil).toBeNull()
    // The gate came back released, with the cooldown after the last attempt.
    const gate = await gateState(db)
    expect(gate?.leaseOwner).toBeNull()
    expect(gate?.leaseUntil).toBeNull()
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 1_000))
  })

  test("a later tick finds nothing due and never re-sends a recorded success", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    await queue(db, link)
    const { bot, calls } = makeBot()
    await deliver(db, bot)
    expect(calls).toHaveLength(1)

    const again = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(again.outcome).toBe("idle")
    expect(again.succeeded).toBe(0)
    expect(calls).toHaveLength(1)
  })

  test("cooldown: a call right after a sending batch is busy, one second later it runs", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    await queue(db, link)
    const { bot } = makeBot()
    await deliver(db, bot)

    const rightAway = await deliver(db, bot)
    expect(rightAway.outcome).toBe("busy")
    // The busy answer is the cooldown itself, not a held lease.
    const gate = await gateState(db)
    expect(gate?.leaseUntil).toBeNull()
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 1_000))
  })

  test("a transport failure consumes an attempt and comes back on the ladder", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot((_chat, index) => {
      if (index === 0) throw new TelegramTransportError()
    })

    const first = await deliver(db, bot)
    expect(first).toMatchObject({ failed: 0, retried: 1, succeeded: 0 })
    let row = await rowState(db, deliveryId)
    expect(row?.status).toBe("pending")
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toBe("telegram_unavailable")
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 30_000))
    expect(row?.leaseUntil).toBeNull()

    // Not due yet inside the backoff window.
    const tooSoon = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(tooSoon.outcome).toBe("idle")

    const second = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 30_000),
    })
    expect(second.succeeded).toBe(1)
    expect(calls).toHaveLength(2)
    row = await rowState(db, deliveryId)
    expect(row?.status).toBe("succeeded")
    expect(row?.attempts).toBe(2)
  })

  test("a 429 waits out retry_after for the row and durably for every instance", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot } = makeBot((_chat, index) => {
      if (index === 0) throw new TelegramRetryableError("limited", 90)
    })

    const first = await deliver(db, bot)
    expect(first.retried).toBe(1)
    const row = await rowState(db, deliveryId)
    // 90 s past, not the 30 s ladder: Telegram's own floor wins.
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 90_000))
    expect(row?.lastError).toBe("telegram_limited")
    expect(row?.attempts).toBe(1)
    // Durable: a different instance starting later still sees the pause.
    const gate = await gateState(db)
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 90_000))
    const other = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 5_000),
    })
    expect(other.outcome).toBe("busy")

    const later = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 90_000),
    })
    expect(later.succeeded).toBe(1)
  })

  test("a 429 with an unreadable body stops the batch through the real adapter", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const alternate = await seedLinked(db, {
      chatId: CHAT_B,
      name: "Other receiver",
      workspaceId: link.workspaceId,
    })
    const first = await queue(db, link, {
      nextAttemptAt: new Date(NOW.getTime() - 1),
    })
    await queue(db, alternate)
    // A confirmed 429 whose body is plain text: no envelope, no hint.
    const transport = (async () =>
      new Response("Too Many Requests", {
        status: 429,
      })) as unknown as typeof fetch
    const fetchCalls: string[] = []
    const countingFetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      fetchCalls.push(String(input))
      return transport(input, init)
    }) as unknown as typeof fetch
    const bot = createTelegramBotApi({
      token: "7123456:AAAAbbbbCCCCddddEEEEffff00001111abcd",
      fetchImpl: countingFetch,
      longPollTimeoutSeconds: 1,
      deadlineMs: 3_000,
    })

    const result = await deliver(db, bot)
    // One request, never a second: the batch stopped at the flood limit
    // even though the body could not be parsed.
    expect(fetchCalls).toHaveLength(1)
    expect(result).toMatchObject({ deferred: 1, retried: 1, succeeded: 0 })
    const row = await rowState(db, first)
    expect.soft(row).toMatchObject({
      attempts: 1,
      lastError: "telegram_limited",
      status: "pending",
    })
    // No usable envelope means no hint: the row takes the ladder's 30 s.
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 30_000))
    // The bot still rests the batch cooldown, and the deferred row waits.
    const gate = await gateState(db)
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 1_000))
    const resumed = await deliver(
      db,
      createTelegramBotApi({
        token: "7123456:AAAAbbbbCCCCddddEEEEffff00001111abcd",
        fetchImpl: (async () =>
          new Response('{"ok":true,"result":{"message_id":42}}', {
            status: 200,
          })) as unknown as typeof fetch,
        longPollTimeoutSeconds: 1,
        deadlineMs: 3_000,
      }),
      { now: new Date(NOW.getTime() + 30_000) },
    )
    expect(resumed.succeeded).toBe(2)
  })

  test("a 429 with a usable envelope still extracts its hint through the real adapter", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const bot = createTelegramBotApi({
      token: "7123456:AAAAbbbbCCCCddddEEEEffff00001111abcd",
      fetchImpl: (async () =>
        new Response(
          '{"ok":false,"error_code":429,"description":"flood https://leak.example","parameters":{"retry_after":90}}',
          { status: 429 },
        )) as unknown as typeof fetch,
      longPollTimeoutSeconds: 1,
      deadlineMs: 3_000,
    })

    await deliver(db, bot)
    const row = await rowState(db, deliveryId)
    expect(row?.lastError).toBe("telegram_limited")
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 90_000))
    const gate = await gateState(db)
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 90_000))
  })

  test("a definitive refusal closes the row with a constant code and no retries", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot(() => {
      throw new TelegramRejectedError(403, undefined)
    })

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ failed: 1, retried: 0, succeeded: 0 })
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toBe("telegram_rejected")
    // Not rescheduled: the row is final, the next tick has nothing to do.
    expect(row?.nextAttemptAt).toEqual(NOW)
    const again = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(again.outcome).toBe("idle")
    expect(calls).toHaveLength(1)
  })

  test("execution failures stop at the attempt limit instead of retrying forever", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot(() => {
      throw new TelegramTransportError()
    })

    let now = NOW
    let last = await deliver(db, bot, { now })
    for (let attempt = 2; attempt <= 8; attempt += 1) {
      expect(last).toMatchObject({ retried: 1 })
      const row = await rowState(db, deliveryId)
      now = (row?.nextAttemptAt as Date) ?? now
      last = await deliver(db, bot, { now })
    }
    expect(last).toMatchObject({ failed: 1, retried: 0 })
    expect(calls).toHaveLength(8)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.attempts).toBe(8)

    const after = await deliver(db, bot, {
      now: new Date(now.getTime() + 3_600_000),
    })
    expect(after.outcome).toBe("idle")
    expect(calls).toHaveLength(8)
  })

  test("a revocation between the projection and the send stops the send", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot, {
      prepareMessage: async (dbArg) => {
        // Re-confirming to another chat rotates the authorization version:
        // the row's pinned version is stale before the send is attempted.
        const { code } = await startTelegramConnection(dbArg, link.actor, {
          now: NOW,
        })
        await confirmTelegramConnection(dbArg, {
          authSecret,
          chatId: CHAT_B,
          code,
          now: NOW,
        })
        return { text: "stale by now" }
      },
    })

    expect(result).toMatchObject({ discarded: 1, failed: 0, succeeded: 0 })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("link_stale")
    // No attempt consumed: nothing was ever sent.
    expect(row?.attempts).toBe(0)
  })

  test("an opt-off between the projection and the send also stops the send", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot()

    await deliver(db, bot, {
      prepareMessage: async (dbArg, context) => {
        await setTelegramNotificationPreference(dbArg, link.actor, {
          enabled: false,
          event: "commented",
          now: NOW,
        })
        return project(dbArg, context)
      },
    })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("link_stale")
  })

  test("a row ineligible before the claim is discarded without a send or an attempt", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    await setTelegramNotificationPreference(db, link.actor, {
      enabled: false,
      event: "commented",
      now: NOW,
    })
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ claimed: 0, discarded: 1 })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("link_ineligible")
    expect(row?.attempts).toBe(0)
  })

  test("a cipher that will not open closes as its own constant code", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    await db
      .update(telegramConnection)
      .set({ chatIdCipher: "v1.zz.zz" })
      .where(eq(telegramConnection.id, link.connectionId))
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot)
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.lastError).toBe("cipher_unavailable")
    expect(row?.status).toBe("failed")
  })

  test("a one-off read failure on the first lookup retries instead of closing", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { db: flaky, seen } = failResolverSelect(db, 1)
    const { bot, calls } = makeBot()

    const first = await deliver(flaky, bot)
    // Nothing went out and nothing closed: a rejected SELECT is not a
    // revocation, so the row goes back scheduled under its claim. No
    // attempt is consumed — the outage never reached the transport.
    expect(first).toMatchObject({ claimed: 1, discarded: 0, retried: 1 })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect.soft(row).toMatchObject({
      attempts: 0,
      lastError: "lookup_unavailable",
      leaseUntil: null,
      nextAttemptAt: new Date(NOW.getTime() + 30_000),
      status: "pending",
    })
    // The failed read was the first one; the bot never saw the row.
    expect(seen()).toBe(1)

    // A later batch, with the read healthy, sends it — once.
    const second = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 30_000),
    })
    expect(second.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
  })

  test("a one-off read failure on the final revalidation retries; the next batch sends once", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { db: flaky, seen } = failResolverSelect(db, 2)
    const { bot, calls } = makeBot()

    const first = await deliver(flaky, bot)
    // The projection ran; the read in front of the send failed, so the
    // send never started and the row goes back scheduled, attempt count
    // intact: a failed read never spends a transport try.
    expect(first).toMatchObject({ claimed: 1, discarded: 0, retried: 1 })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect.soft(row).toMatchObject({
      attempts: 0,
      lastError: "lookup_unavailable",
      status: "pending",
    })
    // Both required reads happened: the first passed, the second failed.
    expect(seen()).toBe(2)

    const second = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 30_000),
    })
    expect(second.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
  })

  test("a cipher broken between the projection and the send closes as cipher_unavailable", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot()

    await deliver(db, bot, {
      prepareMessage: async (dbArg, context) => {
        // The first lookup opened the chat; by the final revalidation the
        // sealed chat will not open — a cipher failure, not an outage.
        await dbArg
          .update(telegramConnection)
          .set({ chatIdCipher: "v1.zz.zz" })
          .where(eq(telegramConnection.id, link.connectionId))
        return project(dbArg, context)
      },
    })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("cipher_unavailable")
    expect(row?.attempts).toBe(0)
  })

  test.each([
    ["the first lookup", 1],
    ["the final revalidation", 2],
  ] as const)(
    "a lone read outage at %s does not spend the final transport attempt",
    async (_label, failOn) => {
      const db = createMemoryDb()
      const { link } = await seedWorld(db)
      const deliveryId = await queue(db, link)
      // Seven real transport failures leave the row one try from the limit.
      const dueAt = await burnAttempts(db, deliveryId, 7)
      expect((await rowState(db, deliveryId))?.attempts).toBe(7)

      const { db: flaky, seen } = failResolverSelect(db, failOn)
      const { bot, calls } = makeBot()
      const outage = await deliver(flaky, bot, { now: dueAt })
      // The outage batch claimed the row under its lease, never reached
      // the transport, and left it pending with the ladder's capped pause.
      expect(outage).toMatchObject({ claimed: 1, failed: 0, retried: 1 })
      expect(calls).toHaveLength(0)
      let row = await rowState(db, deliveryId)
      expect.soft(row).toMatchObject({
        attempts: 7,
        lastError: "lookup_unavailable",
        leaseUntil: null,
        status: "pending",
      })
      expect(seen()).toBe(failOn)
      // Bounded backoff: the wait is the ladder's longest delay, not
      // forever, and the eighth slot is untouched.
      expect(row?.nextAttemptAt).toEqual(
        new Date(dueAt.getTime() + 12 * 3_600_000),
      )

      // Inside that wait the queue is due nowhere, so nothing starts.
      const midWait = await deliver(db, bot, {
        now: new Date(dueAt.getTime() + 3_600_000),
      })
      expect(midWait.outcome).toBe("idle")

      // Read recovered: the eighth admission really sends, and the limit
      // still closes the row on a real eighth transport failure.
      const { bot: transportFails, calls: sent } = makeBot(() => {
        throw new TelegramTransportError()
      })
      row = (await rowState(db, deliveryId)) ?? row
      const last = await deliver(db, transportFails, {
        now: row?.nextAttemptAt as Date,
      })
      expect(sent).toHaveLength(1)
      expect(last).toMatchObject({ failed: 1, retried: 0 })
      const final = await rowState(db, deliveryId)
      expect(final).toMatchObject({
        attempts: 8,
        lastError: "telegram_unavailable",
        status: "failed",
      })
    },
  )

  test("the eighth admission sends once when the read recovers", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const dueAt = await burnAttempts(db, deliveryId, 7)
    const { db: flaky } = failResolverSelect(db, 2)
    const { bot, calls } = makeBot()
    await deliver(flaky, bot, { now: dueAt })
    expect(calls).toHaveLength(0)
    const paused = await rowState(db, deliveryId)
    expect(paused?.attempts).toBe(7)

    const { bot: healthy, calls: sent } = makeBot()
    const recovered = await deliver(db, healthy, {
      now: paused?.nextAttemptAt as Date,
    })
    expect(recovered.succeeded).toBe(1)
    expect(sent).toHaveLength(1)
    const row = await rowState(db, deliveryId)
    expect(row).toMatchObject({ attempts: 8, status: "succeeded" })
  })

  test("an empty projection closes the row without a send or an attempt", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot, {
      prepareMessage: async () => null,
    })
    expect(result).toMatchObject({ claimed: 1, discarded: 1 })
    expect(calls).toHaveLength(0)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("projection_empty")
    expect(row?.attempts).toBe(0)
  })

  test("a deterministic input refusal of the text closes the row without an attempt", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot } = makeBot(() => {
      throw new TelegramInputError("text length")
    })

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ discarded: 1, failed: 0 })
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("failed")
    expect(row?.lastError).toBe("telegram_input")
    expect(row?.attempts).toBe(0)
  })

  test("one private chat gets one send per batch across two workspaces", async () => {
    const db = createMemoryDb()
    const first = await seedOwner(db, { now: NOW })
    const linkA = await seedLinked(db, {
      chatId: CHAT_A,
      name: "Bruno",
      workspaceId: first.workspaceId,
    })
    const second = await seedOwner(db, {
      email: "two@cinzel.local",
      name: "Acme Two",
      now: NOW,
    })
    const linkB = await seedLinked(db, {
      chatId: CHAT_A,
      name: "Ana",
      workspaceId: second.workspaceId,
    })
    const kept = await queue(db, linkA)
    const deferred = await queue(db, linkB)
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ deferred: 1, succeeded: 1 })
    expect(calls).toHaveLength(1)
    // Which of the two wins the slot is the row id's tie-break; what the
    // contract says is: one out, the other untouched, not even an attempt.
    const states = [await rowState(db, kept), await rowState(db, deferred)]
    expect(states.filter((row) => row?.status === "succeeded")).toHaveLength(1)
    for (const row of states) {
      if (row?.status === "pending") {
        expect(row.attempts).toBe(0)
        expect(row.nextAttemptAt).toEqual(NOW)
        expect(row.leaseUntil).toBeNull()
      }
    }

    const next = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(next.succeeded).toBe(1)
    expect(calls).toHaveLength(2)
    const after = [await rowState(db, kept), await rowState(db, deferred)]
    expect(after.every((row) => row?.status === "succeeded")).toBe(true)
  })

  test("two events to the same link share the batch's one chat slot", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    await queue(db, link)
    await queue(db, link)
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ deferred: 1, succeeded: 1 })
    expect(calls).toHaveLength(1)
    const next = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(next.succeeded).toBe(1)
    expect(calls).toHaveLength(2)
  })

  test("a batch starts at most ten sends and the rest wait for the next one", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now: NOW })
    const links: Link[] = []
    for (let index = 0; index < 12; index += 1) {
      links.push(
        await seedLinked(db, {
          chatId: String(2_000_000_000 + index),
          name: `Member ${index}`,
          workspaceId: owner.workspaceId,
        }),
      )
    }
    for (const link of links) await queue(db, link)
    const { bot, calls } = makeBot()

    const result = await deliver(db, bot)
    expect(result).toMatchObject({ claimed: 10, succeeded: 10 })
    expect(calls).toHaveLength(10)
    const stillPending = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.status, "pending"))
    expect(stillPending).toHaveLength(2)

    const next = await deliver(db, bot, {
      now: new Date(NOW.getTime() + 1_000),
    })
    expect(next.succeeded).toBe(2)
    expect(calls).toHaveLength(12)
  })

  test("the batch deadline stops the rest of the batch without attempts", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const first = await queue(db, link)
    const second = await queue(db, link)
    const third = await queue(db, link)
    let late = false
    // One send goes out on budget; the answer itself marks the clock over
    // the deadline, so every later look at it — loop head or the pre-send
    // re-check — is late.
    const { bot, calls } = makeBot(() => {
      late = true
    })
    const clock = () => (late ? NOW.getTime() + 30_000 : NOW.getTime())

    const result = await deliver(db, bot, { clock })
    expect(result).toMatchObject({
      claimed: 1,
      deferred: 2,
      discarded: 0,
      succeeded: 1,
    })
    expect(calls).toHaveLength(1)
    // Which row got the one slot is the id tie-break; what matters is that
    // the two left behind are untouched, exactly as due.
    const states = [
      await rowState(db, first),
      await rowState(db, second),
      await rowState(db, third),
    ]
    expect(states.filter((row) => row?.status === "succeeded")).toHaveLength(1)
    for (const row of states) {
      if (row?.status === "pending") {
        expect(row.attempts).toBe(0)
        expect(row.nextAttemptAt).toEqual(NOW)
        expect(row.leaseUntil).toBeNull()
      }
    }
  })

  test("a second instance inside the batch finds it busy and never double-sends", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    await queue(db, link)
    const { bot, calls } = makeBot()
    let interleaved = false
    let concurrent: Awaited<ReturnType<typeof deliver>> | undefined

    const result = await deliver(db, bot, {
      prepareMessage: async (dbArg, context) => {
        if (!interleaved) {
          interleaved = true
          concurrent = await deliver(dbArg, bot)
        }
        return project(dbArg, context)
      },
    })

    expect(concurrent?.outcome).toBe("busy")
    expect(result.outcome).toBe("ran")
    expect(calls).toHaveLength(1)
  })

  test("an expired gate lease is taken over; a live one is not", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot } = makeBot()
    await db.insert(telegramDeliveryGate).values({
      botId: BOT_ID,
      leaseOwner: "ghost",
      leaseUntil: new Date(NOW.getTime() + 60_000),
      nextBatchAt: new Date(0),
    })

    const held = await deliver(db, bot)
    expect(held.outcome).toBe("busy")
    expect((await rowState(db, deliveryId))?.status).toBe("pending")

    await db
      .update(telegramDeliveryGate)
      .set({ leaseUntil: new Date(NOW.getTime() - 1_000) })
      .where(eq(telegramDeliveryGate.botId, BOT_ID))
    const resumed = await deliver(db, bot)
    expect(resumed.succeeded).toBe(1)
    const gate = await gateState(db)
    expect(gate?.leaseOwner).toBeNull()
  })

  test("a batch whose gate lease was stolen leaves the new owner alone", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot, calls } = makeBot(async () => {
      // Another instance's batch took the gate over while this one sent.
      await db
        .update(telegramDeliveryGate)
        .set({
          leaseOwner: "thief",
          leaseUntil: new Date(NOW.getTime() + 60_000),
          nextBatchAt: new Date(NOW.getTime() + 45_000),
        })
        .where(eq(telegramDeliveryGate.botId, BOT_ID))
    })

    const result = await deliver(db, bot)
    // The send itself settled: the row lease is per row, not per gate.
    expect(result.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    expect((await rowState(db, deliveryId))?.status).toBe("succeeded")
    const gate = await gateState(db)
    expect(gate?.leaseOwner).toBe("thief")
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 45_000))
  })

  test("a 429 from a stolen gate does not move the new owner's pause", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const { bot } = makeBot(async () => {
      await db
        .update(telegramDeliveryGate)
        .set({
          leaseOwner: "thief",
          leaseUntil: new Date(NOW.getTime() + 60_000),
          nextBatchAt: new Date(NOW.getTime() + 5_000),
        })
        .where(eq(telegramDeliveryGate.botId, BOT_ID))
      throw new TelegramRetryableError("limited", 30)
    })

    const result = await deliver(db, bot)
    expect(result.retried).toBe(1)
    const row = await rowState(db, deliveryId)
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 30_000))
    expect(row?.lastError).toBe("telegram_limited")
    // The row waits the 30 s, but the gate keeps the thief's 5 s.
    const gate = await gateState(db)
    expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 5_000))
  })

  test("a failed gate deferral write still holds the 429 floor for the next instance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cin76-gate-floor-"))
    const file = join(dir, "deliver.db")
    try {
      const writer = createFileDb(file)
      const reader = createFileDb(file, { skipMigrations: true })
      try {
        const { link } = await seedWorld(writer.db)
        const alternate = await seedLinked(writer.db, {
          chatId: CHAT_B,
          name: "Other receiver",
          workspaceId: link.workspaceId,
        })
        const first = await queue(writer.db, link, {
          nextAttemptAt: new Date(NOW.getTime() - 1),
        })
        await queue(writer.db, alternate)
        // The deferral write after the 429 fails once; everything else,
        // including the release write, runs on the real database.
        const flaky = failGateFloorWrites(writer.db, 1)
        const { bot, calls } = makeBot(() => {
          throw new TelegramRetryableError("limited", 90)
        })

        const result = await deliver(flaky, bot)
        // The attempt keeps its own classification and floor: a failed
        // gate write is not a worker_error and not the 30 s ladder.
        expect(result).toMatchObject({ failed: 0, retried: 1 })
        const row = await rowState(writer.db, first)
        expect.soft(row).toMatchObject({
          attempts: 1,
          lastError: "telegram_limited",
          status: "pending",
        })
        expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 90_000))
        // The release (a healthy write, under this batch's own lease)
        // re-applied the received floor: the gate pauses 90 s, not the
        // 1 s cooldown the failed deferral alone would leave.
        const gate = await gateState(reader.db)
        expect.soft(gate?.leaseOwner).toBeNull()
        expect(gate?.nextBatchAt).toEqual(new Date(NOW.getTime() + 90_000))

        // The second consumer, on its own handle, cannot slip in during
        // the pause the deferral write failed to record.
        calls.splice(0, calls.length)
        const tooSoon = await deliver(reader.db, bot, {
          now: new Date(NOW.getTime() + 1_000),
        })
        expect(tooSoon.outcome).toBe("busy")
        expect(calls).toHaveLength(0)

        // Past the floor the queue resumes and writes normally.
        const resumed = await deliver(reader.db, makeBot().bot, {
          now: new Date(NOW.getTime() + 90_000),
        })
        expect(resumed.succeeded).toBe(2)
      } finally {
        writer.close()
        reader.close()
      }
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  test("when both gate writes are down the row still keeps its floor and code", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    // Deferral and release both reject; the row write is healthy.
    const flaky = failGateFloorWrites(db, 2)
    const { bot } = makeBot(() => {
      throw new TelegramRetryableError("limited", 90)
    })

    const result = await deliver(flaky, bot)
    expect(result.retried).toBe(1)
    const row = await rowState(db, deliveryId)
    expect.soft(row).toMatchObject({
      attempts: 1,
      lastError: "telegram_limited",
      status: "pending",
    })
    expect(row?.nextAttemptAt).toEqual(new Date(NOW.getTime() + 90_000))
    // Known limit of the double outage: the gate only shows the dead
    // batch's lease, so another instance is held out until the lease
    // expires, not by a recorded pause.
    const gate = await gateState(db)
    expect(gate?.leaseUntil).toEqual(new Date(NOW.getTime() + 60_000))
  })

  test("a send confirmed after the row lease was re-taken does not overwrite the new claim", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const deliveryId = await queue(db, link)
    const thiefLease = new Date(NOW.getTime() + 120_000)
    const { bot, calls } = makeBot(async () => {
      // Another run took the row back after this lease aged out mid-send.
      await db
        .update(telegramDelivery)
        .set({ leaseUntil: thiefLease })
        .where(eq(telegramDelivery.id, deliveryId))
    })

    const result = await deliver(db, bot)
    expect(calls).toHaveLength(1)
    const row = await rowState(db, deliveryId)
    expect(row?.status).toBe("pending")
    expect(row?.attempts).toBe(0)
    expect(row?.leaseUntil).toEqual(thiefLease)
    // The aggregate still reports what the adapter answered for this run.
    expect(result.succeeded).toBe(1)
  })

  test("a bot id that is not a decimal identity is refused before any write", async () => {
    const db = createMemoryDb()
    const { bot } = makeBot()
    await expect(
      deliverDueTelegram(db, {
        appUrl: APP_URL,
        authSecret,
        bot,
        botId: "bot-one",
        prepareMessage: project,
      }),
    ).rejects.toThrow("telegram input rejected")
    const gate = await gateState(db)
    expect(gate).toBeUndefined()
  })
})

/**
 * Timing regressions reproduced from snapshot `9b83df4`: a 429 stops the
 * batch and the durable floor counts from the response, the cooldown counts
 * from the last attempt, and a projection that runs past the batch budget
 * cannot start a send.
 */
describe("integration delivery timing", () => {
  test("a delayed 429 pauses the rest of the batch and preserves the full pause", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const alternate = await seedLinked(db, {
      chatId: CHAT_B,
      name: "Other receiver",
      workspaceId: link.workspaceId,
    })
    const first = await queue(db, link, {
      nextAttemptAt: new Date(NOW.getTime() - 1),
    })
    const second = await queue(db, alternate)
    let elapsed = 0
    const { bot, calls } = makeBot((_chat, index) => {
      if (index === 0) {
        elapsed = 5_000
        throw new TelegramRetryableError("limited", 90)
      }
    })
    await deliver(db, bot, { clock: () => elapsed })
    // The batch stops at the 429: the other chat never gets a send and
    // waits, untouched, exactly as due.
    expect.soft(calls).toHaveLength(1)
    // 90 s counted from the late response, not from the batch start.
    expect
      .soft((await gateState(db))?.nextBatchAt)
      .toEqual(new Date(NOW.getTime() + 95_000))
    expect
      .soft((await rowState(db, first))?.nextAttemptAt)
      .toEqual(new Date(NOW.getTime() + 95_000))
    expect.soft(await rowState(db, second)).toMatchObject({
      attempts: 0,
      status: "pending",
    })
  })

  test("cooldown survives a delayed projection before the last send", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    await queue(db, link)
    let elapsed = 0
    const { bot } = makeBot()
    await deliver(db, bot, {
      clock: () => elapsed,
      prepareMessage: async (db, context) => {
        elapsed = 4_000
        return project(db, context)
      },
    })
    // The second of cooldown counts from the attempt, which started four
    // seconds into the batch — not from the batch start.
    expect((await gateState(db))?.nextBatchAt).toEqual(
      new Date(NOW.getTime() + 5_000),
    )
  })

  test("a projection ending after the batch deadline cannot start a send", async () => {
    const db = createMemoryDb()
    const { link } = await seedWorld(db)
    const delivery = await queue(db, link)
    let elapsed = 0
    const { bot, calls } = makeBot()
    await deliver(db, bot, {
      clock: () => elapsed,
      prepareMessage: async (db, context) => {
        elapsed = 31_000
        return project(db, context)
      },
    })
    // Past the budget the row goes back exactly as found: pending, its own
    // claim released, no attempt consumed by the late projection.
    expect.soft(calls).toHaveLength(0)
    expect.soft(await rowState(db, delivery)).toMatchObject({
      attempts: 0,
      leaseUntil: null,
      status: "pending",
    })
  })
})

/**
 * CIN-140: the three pending-decision notices go through this worker with
 * the real projection, the real fan-out of the writing commands and the
 * real resolver, whose decision arms re-check the pinned occurrence at
 * every look — before the claim and immediately before `sendMessage`. The
 * transport is the same synthetic bot: what it observes (zero sends for a
 * resolved or superseded occurrence, the canonical link for an eligible
 * one) is the contract asserted here. Row-closing codes are the worker's
 * existing ones: `link_ineligible` when the first lookup already refuses,
 * `link_stale` when the decision moves while the projection is in flight.
 */
describe("decision notices through the real resolver (CIN-140)", () => {
  const DAY = 86_400_000
  const NOW2 = new Date(NOW.getTime() + 60_000)
  const WORKSPACE_SLUG = "acme-engineering"

  interface DecisionBase {
    bruno: Link
    owner: { actor: WorkspaceActor; teamId: string; workspaceId: string }
  }

  /** A member linked to Telegram with one decision switch on. */
  async function seedDecisionBase(
    db: AppDatabase,
    event: NotificationEvent,
  ): Promise<DecisionBase> {
    const owner = await seedOwner(db, { now: NOW })
    const member = await seedMember(db, {
      name: "Bruno",
      now: NOW,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await setTelegramNotificationPreference(db, member.actor, {
      enabled: true,
      event,
      now: NOW,
    })
    const { code } = await startTelegramConnection(db, member.actor, {
      now: NOW,
    })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_A,
      code,
      now: NOW,
    })
    const [row] = await db
      .select({
        authVersion: telegramConnection.authVersion,
        connectionId: telegramConnection.id,
      })
      .from(telegramConnection)
      .where(eq(telegramConnection.userId, member.userId))
    return {
      bruno: {
        actor: member.actor,
        authVersion: row?.authVersion ?? "",
        connectionId: row?.connectionId ?? "",
        userId: member.userId,
        workspaceId: owner.workspaceId,
      },
      owner: {
        actor: owner.actor,
        teamId: owner.teamId,
        workspaceId: owner.workspaceId,
      },
    }
  }

  /** Proposes a draft through the real command; its fan-out queues Bruno. */
  async function queueDraftNotice(
    db: AppDatabase,
    base: DecisionBase,
  ): Promise<{ draftId: string; runId: string }> {
    const run = await startAgentRun(db, base.bruno.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Draft",
      provider: "fake",
    })
    const draft = await proposeDraft(db, {
      kind: "intake.create",
      payload: {
        context: "contexto privado",
        expectedOutcome: "resultado",
        teamId: base.owner.teamId,
        title: "intake do rascunho",
      },
      run,
    })
    return { draftId: draft.id, runId: run.id }
  }

  /** Queues the overdue reminder for a project led by Bruno (cron path). */
  async function queueOverdueNotice(
    db: AppDatabase,
    base: DecisionBase,
    name = "Rota semanal",
  ): Promise<string> {
    const created = await createProject(db, {
      actor: base.owner.actor,
      leadUserId: base.bruno.userId,
      name,
      now: new Date(NOW.getTime() - 8 * DAY),
    })
    await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "Ciclo aberto.",
      health: "on_track",
      now: new Date(NOW.getTime() - 8 * DAY),
      projectId: created.id,
    })
    const emitted = await emitOverdueUpdateReminders(db, { now: NOW })
    expect(emitted.emitted).toBe(1)
    return created.id
  }

  async function rowFor(db: AppDatabase, userId: string) {
    const [row] = await db
      .select({
        id: telegramDelivery.id,
        lastError: telegramDelivery.lastError,
        status: telegramDelivery.status,
      })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, userId))
    return row
  }

  /**
   * The real projection, and optionally a side effect taken while it runs:
   * the seam that proves the resolver's second look sees a decision taken
   * mid-projection ([shared]).
   */
  function realProjection(then?: (db: AppDatabase) => Promise<void>) {
    const prepare: TelegramPrepareMessage = async (db, context) => {
      const prepared = await prepareTelegramMessage(db, context)
      await then?.(db)
      return prepared
    }
    return prepare
  }

  function runDeliver(
    db: AppDatabase,
    bot: ReturnType<typeof makeBot>["bot"],
    options: { now?: Date; prepareMessage?: TelegramPrepareMessage } = {},
  ) {
    return deliverDueTelegram(db, {
      appUrl: APP_URL,
      authSecret,
      bot,
      botId: BOT_ID,
      now: options.now ?? new Date(),
      prepareMessage: options.prepareMessage ?? realProjection(),
    })
  }

  test("a real draft proposal goes out once carrying the run's canonical link", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    const { runId } = await queueDraftNotice(db, base)
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot)
    expect(result.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    // AC2: the payload that reaches the synthetic transport carries the
    // supported in-app route for this decision kind.
    expect(calls[0]?.text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/assistant/runs/${runId})`,
    )
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({ lastError: null, status: "succeeded" })
  })

  test("a draft decided before the batch closes the row without a send", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    const { draftId } = await queueDraftNotice(db, base)
    await rejectDraft(db, base.bruno.actor, { draftId })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot)
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
  })

  test("a decision taken while the projection runs stops the second look", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    const { draftId } = await queueDraftNotice(db, base)
    const { bot, calls } = makeBot()

    // The human rejects the draft after the projection read, before the
    // worker's final `resolveTelegramDelivery`. The synthetic bot must see
    // zero sends: the resolver's last read carries the decision arms too.
    const result = await runDeliver(db, bot, {
      prepareMessage: realProjection(async (dbArg) => {
        await rejectDraft(dbArg, base.bruno.actor, { draftId })
      }),
    })
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({ lastError: "link_stale", status: "failed" })
  })

  test("a clarification notice goes out carrying the creator's intake link", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "intake_clarification")
    const created = await createIntake(db, {
      actor: base.bruno.actor,
      now: NOW,
      teamId: base.owner.teamId,
      title: "intake privada",
    })
    await requestIntakeClarification(db, {
      actor: base.owner.actor,
      intakeId: created.id,
      now: NOW,
      question: "Qual escopo?",
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, { now: NOW })
    expect(result.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/intakes/${created.id})`,
    )
    // Private surface: the transport sees the link, never intake text.
    expect(calls[0]?.text).not.toContain("intake privada")
    expect(calls[0]?.text).not.toContain("Qual escopo")
  })

  test("a clarification answered before the batch closes the row without a send", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "intake_clarification")
    const created = await createIntake(db, {
      actor: base.bruno.actor,
      now: NOW,
      teamId: base.owner.teamId,
      title: "intake privada",
    })
    const asked = await requestIntakeClarification(db, {
      actor: base.owner.actor,
      intakeId: created.id,
      now: NOW,
      question: "Qual escopo?",
    })
    await respondToIntakeClarification(db, {
      actor: base.bruno.actor,
      clarificationId: asked.clarifications[0]?.id ?? "",
      intakeId: created.id,
      now: NOW2,
      response: "O escopo é a fila.",
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, { now: NOW })
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
  })

  test("two clarifications of one intake coexist: the answered row dies, the live one goes", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "intake_clarification")
    const created = await createIntake(db, {
      actor: base.bruno.actor,
      now: NOW,
      teamId: base.owner.teamId,
      title: "intake privada",
    })
    const first = await requestIntakeClarification(db, {
      actor: base.owner.actor,
      intakeId: created.id,
      now: NOW,
      question: "Qual escopo?",
    })
    await respondToIntakeClarification(db, {
      actor: base.bruno.actor,
      clarificationId: first.clarifications[0]?.id ?? "",
      intakeId: created.id,
      now: new Date(NOW.getTime() + 1_000),
      response: "O escopo é a fila.",
    })
    const second = await requestIntakeClarification(db, {
      actor: base.owner.actor,
      intakeId: created.id,
      now: new Date(NOW.getTime() + 2_000),
      question: "E as janelas?",
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 2_000),
    })
    // One send: only the second question's row is still eligible.
    expect(result).toMatchObject({ discarded: 1, succeeded: 1 })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/intakes/${created.id})`,
    )
    expect(second.clarifications[1]).toBeDefined()
    const rows = await db
      .select({
        lastError: telegramDelivery.lastError,
        status: telegramDelivery.status,
      })
      .from(telegramDelivery)
      .where(eq(telegramDelivery.userId, base.bruno.userId))
    expect(rows).toHaveLength(2)
    expect(
      rows.some(
        (r) => r.status === "failed" && r.lastError === "link_ineligible",
      ),
    ).toBe(true)
    expect(rows.some((r) => r.status === "succeeded")).toBe(true)
  })

  test("an overdue reminder goes out carrying the project's canonical link", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, { now: NOW })
    expect(result.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/projects/${projectId})`,
    )
  })

  test("a cycle superseded while the row waits sends nothing, and a moved clock does not reopen it", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    // The cycle the event pinned is replaced by a newer update.
    await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "Ciclo novo.",
      health: "on_track",
      now: NOW2,
      projectId,
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, { now: NOW })
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    // Clock jump: past the cadence again at a far instant, the closed row
    // stays closed — the resolver compares the pinned cycle instant with
    // the stored `lastUpdateAt`, never a clock.
    const second = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 30 * DAY),
    })
    expect(second.succeeded).toBe(0)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
  })

  /**
   * F1: the reversible interruptions. Every one hides the pinned cycle from
   * the waiting rule without closing it — complete/reopen, archive/unarchive,
   * trash/restore, hand the lead away and back. The queue must suspend the
   * row (a code of its own in `lastError`, still `pending`, attempts and
   * identity untouched), never send during the absence, and the tick after
   * the return must deliver the same delivery id to the same chat, once.
   */
  const SUSPENDED = "decision_suspended"
  type Interruption = "archive" | "complete" | "reassign" | "trash"

  async function interruptProject(
    db: AppDatabase,
    base: DecisionBase,
    projectId: string,
    how: Interruption,
    at: Date,
  ) {
    const args = { actor: base.owner.actor, projectId, now: at }
    if (how === "complete")
      await updateProject(db, { ...args, status: "completed" })
    if (how === "archive") await archiveProject(db, args)
    if (how === "trash") {
      // The domain trashes an archived project: the interruption is the pair.
      await archiveProject(db, args)
      await trashProject(db, { ...args, expectedIssueCount: 0 })
    }
    if (how === "reassign")
      await updateProject(db, { ...args, leadUserId: base.owner.actor.userId })
  }

  async function restoreProjectState(
    db: AppDatabase,
    base: DecisionBase,
    projectId: string,
    how: Interruption,
    at: Date,
  ) {
    const args = { actor: base.owner.actor, projectId, now: at }
    if (how === "complete")
      await updateProject(db, { ...args, status: "in_progress" })
    if (how === "archive") await unarchiveProject(db, args)
    if (how === "trash") {
      await restoreProject(db, args)
      await unarchiveProject(db, args)
    }
    if (how === "reassign")
      await updateProject(db, { ...args, leadUserId: base.bruno.userId })
  }

  for (const how of ["complete", "archive", "trash", "reassign"] as const) {
    test(`a ${how} interruption suspends the cycle notice and the return sends it once`, async () => {
      const db = createMemoryDb()
      const base = await seedDecisionBase(db, "project_update_overdue")
      const projectId = await queueOverdueNotice(db, base)
      await interruptProject(db, base, projectId, how, NOW)

      const { bot, calls } = makeBot()
      const first = await runDeliver(db, bot, { now: NOW })
      // Not a discard: the row waits, unsendable, with the code of its own.
      expect(first).toMatchObject({ discarded: 0, succeeded: 0, suspended: 1 })
      expect(calls).toHaveLength(0)
      const suspended = await rowFor(db, base.bruno.userId)
      expect(suspended).toMatchObject({
        lastError: SUSPENDED,
        status: "pending",
      })

      // [crash] the next execution is a fresh batch like any other: it finds
      // the row eligible again and takes it from the suspension as is.
      await restoreProjectState(db, base, projectId, how, NOW2)
      const second = await runDeliver(db, bot, { now: NOW2 })
      expect(second.succeeded).toBe(1)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.chatId).toBe(CHAT_A)
      const settled = await rowFor(db, base.bruno.userId)
      // Same delivery id, same destination, now settled as any send.
      expect(settled).toMatchObject({
        id: suspended?.id,
        lastError: null,
        status: "succeeded",
      })

      // Two ticks after the send: the settled row never re-sends.
      const third = await runDeliver(db, bot, {
        now: new Date(NOW.getTime() + 120_000),
      })
      expect(third.succeeded).toBe(0)
      expect(calls).toHaveLength(1)
    })
  }

  test("a suspension taken while the projection runs stops the send and keeps the row", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    const { bot, calls } = makeBot()
    // The interruption lands between the projection and the second look.
    const result = await runDeliver(db, bot, {
      now: NOW,
      prepareMessage: realProjection((dbArg) =>
        interruptProject(dbArg, base, projectId, "complete", NOW),
      ),
    })
    expect(calls).toHaveLength(0)
    expect(result).toMatchObject({ discarded: 0, suspended: 1 })
    const suspended = await rowFor(db, base.bruno.userId)
    expect(suspended).toMatchObject({ lastError: SUSPENDED, status: "pending" })

    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.chatId).toBe(CHAT_A)
  })

  test("an update published while suspended closes the occurrence forever", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    await interruptProject(db, base, projectId, "archive", NOW)
    const { bot, calls } = makeBot()
    expect((await runDeliver(db, bot, { now: NOW })).suspended).toBe(1)

    // A posted update replaces the cycle: the old occurrence never reactivates,
    // even after the project reopens — the sweep closes it instead of parking
    // it forever.
    await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "Ciclo novo.",
      health: "on_track",
      now: NOW2,
      projectId,
    })
    await restoreProjectState(db, base, projectId, "archive", NOW2)
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second).toMatchObject({ discarded: 1, suspended: 0, succeeded: 0 })
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })

    // [clock] a far jump cannot reopen a closed cycle: no clock is read.
    const third = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 30 * DAY),
    })
    expect(third.succeeded).toBe(0)
    expect(calls).toHaveLength(0)
  })

  test("an opt-out while suspended closes the row outside the rule", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    await interruptProject(db, base, projectId, "complete", NOW)
    const { bot, calls } = makeBot()
    expect((await runDeliver(db, bot, { now: NOW })).suspended).toBe(1)

    await setTelegramNotificationPreference(db, base.bruno.actor, {
      enabled: false,
      event: "project_update_overdue",
      now: NOW2,
    })
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second.discarded).toBe(1)
    expect(calls).toHaveLength(0)

    // Reopening afterwards sends nothing: the opt-out closed it for good,
    // exactly as it closes a live row.
    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const third = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 120_000),
    })
    expect(third.succeeded).toBe(0)
    expect(calls).toHaveLength(0)
  })

  test("disconnecting while suspended takes the row out with the link", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    await interruptProject(db, base, projectId, "complete", NOW)
    const { bot, calls } = makeBot()
    expect((await runDeliver(db, bot, { now: NOW })).suspended).toBe(1)

    await disconnectTelegramConnection(db, base.bruno.actor)
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second.outcome).toBe("idle")
    expect(calls).toHaveLength(0)
    expect(await rowFor(db, base.bruno.userId)).toBeUndefined()
  })

  test("the suspension preserves the attempt already spent on the row", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    let boom = true
    const { bot, calls } = makeBot(() => {
      if (boom) {
        boom = false
        throw new TelegramTransportError()
      }
    })

    // [retry] the ladder owns the first failed send; the interruption then
    // parks the row with the attempt it already spent.
    const first = await runDeliver(db, bot, { now: NOW })
    expect(first.retried).toBe(1)
    await interruptProject(db, base, projectId, "complete", NOW)
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second.suspended).toBe(1)
    const suspended = await rowFor(db, base.bruno.userId)
    expect(suspended).toMatchObject({ lastError: SUSPENDED, status: "pending" })
    const [attemptsRow] = await db
      .select({ attempts: telegramDelivery.attempts })
      .from(telegramDelivery)
    expect(attemptsRow?.attempts).toBe(1)

    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const third = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 120_000),
    })
    expect(third.succeeded).toBe(1)
    expect(calls).toHaveLength(2)
    const settled = await rowFor(db, base.bruno.userId)
    expect(settled).toMatchObject({ lastError: null, status: "succeeded" })
    const [finalRow] = await db
      .select({ attempts: telegramDelivery.attempts })
      .from(telegramDelivery)
    expect(finalRow?.attempts).toBe(2)
  })

  test("a reopened cycle gets its turn behind a full batch still suspended", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const { bot, calls } = makeBot()
    for (let index = 0; index < telegramDeliveryBatch; index++) {
      const parked = await queueOverdueNotice(
        db,
        base,
        `Parked project ${index}`,
      )
      await interruptProject(db, base, parked, "complete", NOW)
    }
    const originalBatch = await runDeliver(db, bot, { now: NOW })
    expect(originalBatch.suspended).toBe(telegramDeliveryBatch)

    const reopened = await queueOverdueNotice(db, base, "Reopened project")
    await interruptProject(db, base, reopened, "complete", NOW)
    const [reopenedRow] = await db
      .select({ id: telegramDelivery.id })
      .from(telegramDelivery)
      .innerJoin(activityEvent, eq(activityEvent.id, telegramDelivery.eventId))
      .where(eq(activityEvent.targetId, reopened))
    if (!reopenedRow) throw new Error("Missing queued reminder")
    const next = new Date(NOW.getTime() + 1)
    await db
      .update(telegramDelivery)
      .set({ nextAttemptAt: next })
      .where(eq(telegramDelivery.id, reopenedRow.id))
    expect((await runDeliver(db, bot, { now: next })).suspended).toBe(1)
    expect(calls).toHaveLength(0)

    await restoreProjectState(db, base, reopened, "complete", NOW2)
    const resumed = await runDeliver(db, bot, { now: NOW2 })
    expect(resumed).toMatchObject({ discarded: 0, succeeded: 1, suspended: 0 })
    expect(calls).toHaveLength(1)
    expect(await rowState(db, reopenedRow.id)).toMatchObject({
      status: "succeeded",
    })
    const stillSuspended = await db
      .select()
      .from(telegramDelivery)
      .where(eq(telegramDelivery.lastError, SUSPENDED))
    expect(stillSuspended).toHaveLength(telegramDeliveryBatch)
  })

  test("the sweep leaves other occurrences exactly as they were", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base, "Rota A")
    const otherId = await queueOverdueNotice(db, base, "Rota B")
    await interruptProject(db, base, projectId, "complete", NOW)
    const { bot, calls } = makeBot()

    // One tick, two rows for the same chat: the interrupted one suspends,
    // the live one sends once — the suspension never borrows from it.
    const first = await runDeliver(db, bot, { now: NOW })
    expect(first).toMatchObject({ discarded: 0, succeeded: 1, suspended: 1 })
    expect(calls).toHaveLength(1)

    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const second = await runDeliver(db, bot, { now: NOW2 })
    expect(second.succeeded).toBe(1)
    expect(calls).toHaveLength(2)
    const rows = await db
      .select({
        deliveredCount: sql<number>`(case when ${telegramDelivery.deliveredAt} is not null then 1 else 0 end)`,
        eventId: telegramDelivery.eventId,
        status: telegramDelivery.status,
        targetId: activityEvent.targetId,
      })
      .from(telegramDelivery)
      .innerJoin(activityEvent, eq(activityEvent.id, telegramDelivery.eventId))
      .orderBy(activityEvent.targetId)
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.status === "succeeded")).toBe(true)
    expect(new Set(rows.map((row) => row.eventId)).size).toBe(2)
    expect(rows.find((row) => row.targetId === otherId)).toBeDefined()
  })

  test("a retried attempt rechecks the decision: resolved ends it, waiting sends", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    const first = await queueDraftNotice(db, base)
    const second = await queueDraftNotice(db, base)
    const { bot, calls } = makeBot(() => {
      throw new TelegramTransportError()
    })

    const result = await runDeliver(db, bot)
    expect(result.retried).toBe(1)
    expect(calls).toHaveLength(1)

    // Between attempts the first draft is decided; the second still waits.
    // The retried batch re-reads both: the rejected one closes with no
    // send, the waiting one goes out.
    await rejectDraft(db, base.bruno.actor, { draftId: first.draftId })
    const { bot: bot2, calls: calls2 } = makeBot()
    const retry = await runDeliver(db, bot2, {
      now: new Date(Date.now() + 31_000),
    })
    expect(retry).toMatchObject({ discarded: 1, succeeded: 1 })
    expect(calls2).toHaveLength(1)
    expect(calls2[0]?.text).toContain(
      `(${APP_URL}/${WORKSPACE_SLUG}/assistant/runs/${second.runId})`,
    )
  })

  test("a killed run's expired lease resumes into a discard for the resolved decision", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    const { draftId } = await queueDraftNotice(db, base)
    // Simulate the killed worker: the row was claimed, the lease never
    // released, the send never recorded.
    await db
      .update(telegramDelivery)
      .set({ leaseUntil: new Date(Date.now() + 10_000) })
      .where(eq(telegramDelivery.userId, base.bruno.userId))
    await rejectDraft(db, base.bruno.actor, { draftId })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot, {
      now: new Date(Date.now() + 61_000),
    })
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
  })

  test("a revoked link takes the queued decision notice out with the link", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    await queueDraftNotice(db, base)
    await disconnectTelegramConnection(db, base.bruno.actor)
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot)
    // The link's cascade already took the row; nothing is due, nothing goes.
    expect(result.outcome).toBe("idle")
    expect(calls).toHaveLength(0)
    expect(await rowFor(db, base.bruno.userId)).toBeUndefined()
  })

  test("a withdrawn decision opt-in closes the notice without a send", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    await queueDraftNotice(db, base)
    await setTelegramNotificationPreference(db, base.bruno.actor, {
      enabled: false,
      event: "agent_draft_review",
      now: new Date(),
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot)
    expect(result.discarded).toBe(1)
    expect(calls).toHaveLength(0)
    const row = await rowFor(db, base.bruno.userId)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
  })

  test("a lost membership takes the queued decision notice out", async () => {
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "agent_draft_review")
    await queueDraftNotice(db, base)
    await removeMember(db, {
      actor: base.owner.actor,
      now: new Date(),
      userId: base.bruno.userId,
    })
    const { bot, calls } = makeBot()

    const result = await runDeliver(db, bot)
    expect(result.outcome).toBe("idle")
    expect(calls).toHaveLength(0)
    expect(await rowFor(db, base.bruno.userId)).toBeUndefined()
  })

  /** The `project.update_overdue` event of one target project. */
  async function overdueEventFor(db: AppDatabase, projectId: string) {
    const rows = await db
      .select({ id: activityEvent.id, payload: activityEvent.payload })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "project.update_overdue"),
          eq(activityEvent.targetId, projectId),
        ),
      )
    return rows
  }

  test("a parked wall at the cap refuses a new alert, and the owed event returns when a slot opens", async () => {
    // F1 through the real composition (emit command → queue → tick): a
    // link whose parked quota is full keeps the new cycle's event and
    // inbox row without a queue row; the sweep draining suspensions frees
    // actionable room; the next emit pass re-offers the admission against
    // the same event; the tick sends it exactly once.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const { bot, calls } = makeBot()
    const wallProject = await queueOverdueNotice(db, base, "Parked wall")
    await interruptProject(db, base, wallProject, "complete", NOW)
    expect((await runDeliver(db, bot, { now: NOW })).suspended).toBe(1)

    // The wall: the same pinned cycle parked once per (link, event),
    // filling the link's TOTAL ceiling (twice the per-kind cap, parks
    // included — the actionable quota is wide open under this wall, which
    // is exactly why the alert owes). Hand-written events carry exactly
    // the payload the cron writes, so the sweep sees them as real
    // suspensions of the same interrupted project. The send below matters
    // for the re-admission: a row leaving `pending` frees one total slot,
    // and only that lets the owed alert in (F1's whole point).
    const [wallRow] = await db
      .select({ lastUpdateAt: projectTable.lastUpdateAt })
      .from(projectTable)
      .where(eq(projectTable.id, wallProject))
    const wallCycleKey = String(wallRow?.lastUpdateAt?.getTime())
    const wall = Array.from(
      { length: telegramPendingCap * 2 - 1 },
      (_, index) => `wall-${index}`,
    )
    await db.insert(activityEvent).values(
      wall.map((id) => ({
        createdAt: NOW,
        id,
        issueId: null,
        payload: JSON.stringify({
          cycleKey: wallCycleKey,
          recipientUserId: base.bruno.userId,
        }),
        targetId: wallProject,
        targetType: "project",
        type: "project.update_overdue",
        workspaceId: base.owner.workspaceId,
      })),
    )
    await db.insert(telegramDelivery).values(
      wall.map((eventId) => ({
        authVersion: base.bruno.authVersion,
        connectionId: base.bruno.connectionId,
        createdAt: NOW,
        eventId,
        id: generateId(),
        lastError: telegramDecisionSuspended,
        nextAttemptAt: NOW,
        userId: base.bruno.userId,
        workspaceId: base.owner.workspaceId,
      })),
    )
    const parkedCount = async () =>
      (
        await db
          .select({ id: telegramDelivery.id })
          .from(telegramDelivery)
          .where(eq(telegramDelivery.lastError, telegramDecisionSuspended))
      ).length
    expect(await parkedCount()).toBe(telegramPendingCap * 2)

    // A new project past the cadence: the event (and its inbox row)
    // stands, the queue admits nothing — the actionable quota is wide
    // open under this wall, the total ceiling is what refuses.
    const owed = (
      await createProject(db, {
        actor: base.owner.actor,
        leadUserId: base.bruno.userId,
        name: "Owed alert",
        now: new Date(NOW.getTime() - 8 * DAY),
      })
    ).id
    await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "Ciclo antigo.",
      health: "on_track",
      now: new Date(NOW.getTime() - 8 * DAY),
      projectId: owed,
    })
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 1,
      examined: 1,
    })
    const owedEvents = await overdueEventFor(db, owed)
    expect(owedEvents).toHaveLength(1)
    const owedEventId = owedEvents[0]?.id as string
    const owedRows = async () =>
      (
        await db
          .select({ id: telegramDelivery.id })
          .from(telegramDelivery)
          .where(eq(telegramDelivery.eventId, owedEventId))
      ).length
    expect(await owedRows()).toBe(0)

    // The wall drains: the sweep frees its ten oldest rows and reports the
    // work; one goes out (the batch's single slot for the chat) and nine
    // wait for later batches, actionable again.
    await restoreProjectState(db, base, wallProject, "complete", NOW2)
    const drained = await runDeliver(db, bot, { now: NOW2 })
    expect(drained).toMatchObject({
      outcome: "ran",
      deferred: telegramDeliveryBatch - 1,
      discarded: 0,
      succeeded: 1,
      suspended: 0,
    })

    // The next cron pass re-offers the owed admission against the SAME
    // event: no second event, no second notice, one queue row.
    expect(await emitOverdueUpdateReminders(db, { now: NOW2 })).toEqual({
      emitted: 0,
      examined: 1,
    })
    expect(await overdueEventFor(db, owed)).toHaveLength(1)
    expect(await owedRows()).toBe(1)

    // Clear the rest of the wall (a sweep or claim verdict on each row —
    // still parked, or drained-but-deferred), leaving only the owed alert
    // in the queue: it goes out once, then stays out.
    await db
      .update(telegramDelivery)
      .set({ lastError: "link_ineligible", status: "failed" })
      .where(
        sql`${telegramDelivery.status} = 'pending' and ${telegramDelivery.eventId} != ${owedEventId}`,
      )
    const sent = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 130_000),
    })
    expect(sent.succeeded).toBe(1)
    const owedLink = `(${APP_URL}/${WORKSPACE_SLUG}/projects/${owed})`
    expect(calls.filter((call) => call.text.includes(owedLink))).toHaveLength(1)
    const quiet = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 140_000),
    })
    expect(quiet).toMatchObject({ outcome: "idle", succeeded: 0 })
    expect(calls.filter((call) => call.text.includes(owedLink))).toHaveLength(1)
  })

  test("a sent occurrence does not come back on a new authorization after a reconnect", async () => {
    // Reproduction (real commands end to end): announce, deliver once,
    // disconnect (the cascade deletes every queue row, sent included),
    // confirm a fresh link, run the cron on the same cycle. The event
    // stands and its delivery happened; the new authorization is a new
    // generation and must not inherit the old occurrence — no second row,
    // no second send.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    await queueOverdueNotice(db, base, "Delivered once")
    const { bot, calls } = makeBot()
    const sent = await runDeliver(db, bot, { now: NOW })
    expect(sent.succeeded).toBe(1)
    const rowsForBruno = async () =>
      (
        await db
          .select({ id: telegramDelivery.id })
          .from(telegramDelivery)
          .where(eq(telegramDelivery.userId, base.bruno.userId))
      ).length
    expect(await rowsForBruno()).toBe(1)

    await disconnectTelegramConnection(db, base.bruno.actor)
    const { code } = await startTelegramConnection(db, base.bruno.actor, {
      now: NOW2,
    })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_A,
      code,
      now: NOW2,
    })
    expect(await rowsForBruno()).toBe(0)

    expect(await emitOverdueUpdateReminders(db, { now: NOW2 })).toEqual({
      emitted: 0,
      examined: 0,
    })
    expect(await rowsForBruno()).toBe(0)
    const tick = await runDeliver(db, bot, { now: NOW2 })
    expect(tick.outcome).toBe("idle")
    expect(calls).toHaveLength(1)
  })

  test("the cap boundary holds on the full path: admitted up to the total, owed at it", async () => {
    // One real park plus a hand-written suspension wall stops one row
    // short of the TOTAL ceiling (twice the per-kind cap): a new alert is
    // admitted there and goes out, landing the total exactly on the
    // ceiling. The next occurrence is owed even though the actionable
    // quota is barely touched — the total is the gate: event stands, no
    // row, marker names the current generation; one closed park re-admits
    // it and the notice goes out exactly once.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const { bot, calls } = makeBot()
    const wallProject = await queueOverdueNotice(db, base, "Boundary wall")
    await interruptProject(db, base, wallProject, "complete", NOW)
    expect((await runDeliver(db, bot, { now: NOW })).suspended).toBe(1)

    const [wallRow] = await db
      .select({ lastUpdateAt: projectTable.lastUpdateAt })
      .from(projectTable)
      .where(eq(projectTable.id, wallProject))
    const wallCycleKey = String(wallRow?.lastUpdateAt?.getTime())
    const writeParked = async (count: number, prefix: string) => {
      const ids = Array.from({ length: count }, (_, i) => `${prefix}-${i}`)
      await db.insert(activityEvent).values(
        ids.map((id) => ({
          createdAt: NOW,
          id,
          issueId: null,
          payload: JSON.stringify({
            cycleKey: wallCycleKey,
            recipientUserId: base.bruno.userId,
          }),
          targetId: wallProject,
          targetType: "project",
          type: "project.update_overdue",
          workspaceId: base.owner.workspaceId,
        })),
      )
      await db.insert(telegramDelivery).values(
        ids.map((eventId) => ({
          authVersion: base.bruno.authVersion,
          connectionId: base.bruno.connectionId,
          createdAt: NOW,
          eventId,
          id: generateId(),
          lastError: telegramDecisionSuspended,
          nextAttemptAt: NOW,
          userId: base.bruno.userId,
          workspaceId: base.owner.workspaceId,
        })),
      )
    }
    const parkedCount = async () =>
      (
        await db
          .select({ id: telegramDelivery.id })
          .from(telegramDelivery)
          .where(eq(telegramDelivery.lastError, telegramDecisionSuspended))
      ).length
    await writeParked(telegramPendingCap * 2 - 2, "bound")
    expect(await parkedCount()).toBe(telegramPendingCap * 2 - 1)

    // One row short of the total: the new alert is admitted by the emit
    // itself, landing the pending total exactly on the ceiling.
    const first = await queueOverdueNotice(db, base, "Admitted at minus one")
    const firstEvent = (await overdueEventFor(db, first))[0] as {
      id: string
    }
    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.eventId, firstEvent.id)),
    ).toHaveLength(1)

    // The total sits exactly on the ceiling (parks plus the one admitted
    // row); the next occurrence is owed, not refused silently, even with
    // the actionable quota barely touched.
    expect(await parkedCount()).toBe(telegramPendingCap * 2 - 1)
    const second = await queueOverdueNotice(db, base, "Owed at the cap")
    const secondEvent = (await overdueEventFor(db, second))[0] as {
      id: string
      payload: string
    }
    expect(
      await db
        .select({ id: telegramDelivery.id })
        .from(telegramDelivery)
        .where(eq(telegramDelivery.eventId, secondEvent.id)),
    ).toHaveLength(0)
    expect(JSON.parse(secondEvent.payload)).toMatchObject({
      queue: { authVersion: base.bruno.authVersion },
    })

    // One slot opens: the same event gets its row, and both notices go
    // out exactly once (the chat's single slot defers one to the next
    // tick).
    await db
      .update(telegramDelivery)
      .set({ lastError: "link_ineligible", status: "failed" })
      .where(eq(telegramDelivery.eventId, "bound-0"))
    expect(await emitOverdueUpdateReminders(db, { now: NOW })).toEqual({
      emitted: 0,
      examined: 1,
    })
    const secondLink = `(${APP_URL}/${WORKSPACE_SLUG}/projects/${second})`
    const firstLink = `(${APP_URL}/${WORKSPACE_SLUG}/projects/${first})`
    const firstTick = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 130_000),
    })
    expect(firstTick.succeeded).toBe(1)
    expect(firstTick.deferred).toBeGreaterThanOrEqual(1)
    const laterTick = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 200_000),
    })
    expect(laterTick.succeeded).toBeGreaterThanOrEqual(1)
    expect(calls.filter((call) => call.text.includes(firstLink))).toHaveLength(
      1,
    )
    expect(calls.filter((call) => call.text.includes(secondLink))).toHaveLength(
      1,
    )
  })

  test("a sweep that only closes reports ran, not idle", async () => {
    // F2: closing a suspension a newer cycle sealed is work even when no
    // send candidate exists on the same tick; the control batch with
    // nothing changed stays idle.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    await interruptProject(db, base, projectId, "archive", NOW)
    const { bot, calls } = makeBot()
    await runDeliver(db, bot, { now: NOW })

    await postProjectUpdate(db, {
      actor: base.owner.actor,
      body: "Ciclo novo.",
      health: "on_track",
      now: NOW2,
      projectId,
    })
    const swept = await runDeliver(db, bot, { now: NOW2 })
    expect(swept).toMatchObject({
      discarded: 1,
      outcome: "ran",
      succeeded: 0,
      suspended: 0,
    })
    expect(calls).toHaveLength(0)

    const quiet = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 120_000),
    })
    expect(quiet).toMatchObject({ discarded: 0, outcome: "idle" })
  })

  test("a sweep reactivation due only on a later tick counts as ran", async () => {
    // F2, second subcase: the sweep clears the mark, but the row is not
    // due yet on this tick. No send follows, nothing closes — and the
    // queue still changed here, so the outcome is `ran`.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    await interruptProject(db, base, projectId, "complete", NOW)
    const { bot, calls } = makeBot()
    await runDeliver(db, bot, { now: NOW })
    const parked = await rowFor(db, base.bruno.userId)
    if (!parked) throw new Error("Missing suspended row")
    await db
      .update(telegramDelivery)
      .set({ nextAttemptAt: new Date(NOW.getTime() + 30 * 60_000) })
      .where(eq(telegramDelivery.id, parked.id))

    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const swept = await runDeliver(db, bot, { now: NOW2 })
    expect(swept).toMatchObject({
      discarded: 0,
      outcome: "ran",
      succeeded: 0,
      suspended: 0,
    })
    expect(calls).toHaveLength(0)
    const freed = await rowFor(db, base.bruno.userId)
    expect(freed).toMatchObject({ lastError: null, status: "pending" })

    const due = await runDeliver(db, bot, {
      now: new Date(NOW.getTime() + 31 * 60_000),
    })
    expect(due.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
  })

  test("a failing park write on the last free attempt keeps the attempt and resumes", async () => {
    // F4: the suspension's own persistence at the second look is
    // pre-transport. The row starts at `attempts = telegramMaxAttempts - 1`
    // (its final transport try): a consumed attempt here would close a
    // row that never saw the wire. The write fails once, the batch
    // defers, and later runs park and send the same row.
    const db = createMemoryDb()
    const base = await seedDecisionBase(db, "project_update_overdue")
    const projectId = await queueOverdueNotice(db, base)
    const parked = await rowFor(db, base.bruno.userId)
    if (!parked) throw new Error("Missing queued reminder")
    const nextDue = await burnAttempts(db, parked.id, telegramMaxAttempts - 1)

    const { bot, calls } = makeBot()
    // The interruption lands between the projection and the second look:
    // the scan saw a waiting cycle, the second look parks — and that park
    // write is the one that fails.
    const failed = await runDeliver(failSuspensionParkWrite(db), bot, {
      now: nextDue,
      prepareMessage: realProjection((dbArg) =>
        interruptProject(dbArg, base, projectId, "complete", nextDue),
      ),
    })
    // The park write failed before the wire: no attempt, no close, no
    // send — the batch hands the row back through lease recovery.
    expect(failed).toMatchObject({
      claimed: 0,
      deferred: 1,
      discarded: 0,
      failed: 0,
      retried: 0,
      suspended: 0,
    })
    expect(calls).toHaveLength(0)
    const held = await rowState(db, parked.id)
    expect(held).toMatchObject({
      attempts: telegramMaxAttempts - 1,
      status: "pending",
    })
    expect(held?.lastError).not.toBe(telegramDecisionSuspended)

    // The lease expiry hands it back; with writes healthy the park lands
    // at the next batch, on the same attempt count.
    const parkedAgain = await runDeliver(db, bot, {
      now: new Date(nextDue.getTime() + 61_000),
    })
    expect(parkedAgain).toMatchObject({ deferred: 0, suspended: 1 })
    expect((await rowState(db, parked.id))?.attempts).toBe(
      telegramMaxAttempts - 1,
    )

    await restoreProjectState(db, base, projectId, "complete", NOW2)
    const sent = await runDeliver(db, bot, {
      now: new Date(nextDue.getTime() + 122_000),
    })
    expect(sent.succeeded).toBe(1)
    expect(calls).toHaveLength(1)
    const settled = await rowState(db, parked.id)
    expect(settled).toMatchObject({
      attempts: telegramMaxAttempts,
      status: "succeeded",
    })
  })
})
