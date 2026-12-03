import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq, sql } from "drizzle-orm"
import { afterEach, describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  getTelegramConnectionStatus,
  startTelegramConnection,
  telegramStartCodeTtlMs,
} from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import { telegramConnection, telegramPollCursor } from "@/server/db/schema"
import {
  beforeFirstBatch,
  createFileDb,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import type { TelegramBotApi, TelegramUpdateReceipt } from "./bot-api"
import {
  pollTelegramUpdates,
  TELEGRAM_POLL_PAGE_LIMIT,
  TelegramPollInputError,
  type TelegramPollOutcome,
} from "./poll-updates"

const BOT_ID = "7721345678"
const AUTH_SECRET = "test-auth-secret"
const T0 = new Date("2026-12-02T12:00:00.000Z")
const HOUR = 60 * 60_000

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-poll-"))
  dirs.push(dir)
  return join(dir, "db.sqlite")
}

type PageResponse =
  | Error
  | TelegramUpdateReceipt[]
  | (() => Promise<unknown>)
  | unknown

/** A fake transport: fixed responses in order, every call recorded. */
function fakeBot(responses: PageResponse[] = []) {
  const calls: Array<{ limit: number; offset?: number }> = []
  let index = 0
  const bot = {
    async getUpdates(input: { limit: number; offset?: number }) {
      calls.push(input)
      const response = index < responses.length ? responses[index] : []
      index += 1
      if (response instanceof Error) throw response
      if (typeof response === "function") return await response()
      return response
    },
  } as unknown as Pick<TelegramBotApi, "getUpdates">
  return { bot, calls }
}

function clockAt(date: Date): () => Date {
  return () => date
}

/** A clock that walks through fixed instants and sticks at the last. */
function clockSteps(instants: Date[]): () => Date {
  let index = 0
  const last = instants[instants.length - 1] as Date
  return () => instants[index++] ?? last
}

interface CursorRow {
  lastProgressAt: Date
  lastUpdateId: number
  leaseOwner: string | null
  leaseUntil: Date | null
}

async function readCursor(db: AppDatabase, botId = BOT_ID): Promise<CursorRow> {
  const [row] = await db
    .select({
      lastProgressAt: telegramPollCursor.lastProgressAt,
      lastUpdateId: telegramPollCursor.lastUpdateId,
      leaseOwner: telegramPollCursor.leaseOwner,
      leaseUntil: telegramPollCursor.leaseUntil,
    })
    .from(telegramPollCursor)
    .where(eq(telegramPollCursor.botId, botId))
  if (!row) throw new Error("cursor row missing")
  return row
}

async function seedLink(
  db: AppDatabase,
  now = T0,
): Promise<{ actor: WorkspaceActor; code: string }> {
  const { actor } = await seedOwner(db, { now })
  const started = await startTelegramConnection(db, actor, { now })
  return { actor, code: started.code }
}

function startReceipt(
  updateId: number,
  code: string,
  chatId = "7012345678",
): TelegramUpdateReceipt {
  return { start: { chatId, code }, updateId }
}

async function poll(
  db: AppDatabase,
  bot: Pick<TelegramBotApi, "getUpdates">,
  now: Date = T0,
): Promise<TelegramPollOutcome> {
  return await pollTelegramUpdates(db, {
    authSecret: AUTH_SECRET,
    bot,
    botId: BOT_ID,
    now: clockAt(now),
  })
}

async function linkSnapshot(db: AppDatabase): Promise<unknown> {
  return await db
    .select({
      authVersion: telegramConnection.authVersion,
      chatIdCipher: telegramConnection.chatIdCipher,
      id: telegramConnection.id,
    })
    .from(telegramConnection)
}

describe("pollTelegramUpdates", () => {
  test("reads one page through the real link command and releases the row", async () => {
    const db = createMemoryDb()
    const { code } = await seedLink(db)
    const { bot, calls } = fakeBot([[{ updateId: 3 }, startReceipt(7, code)]])

    const first = await poll(db, bot)
    expect(first).toEqual({
      confirmed: 1,
      failure: null,
      processed: 2,
      status: "processed",
    })
    // Nothing consumed yet: the read goes without an offset, on a small page.
    expect(calls).toEqual([{ limit: TELEGRAM_POLL_PAGE_LIMIT }])
    expect(await readCursor(db)).toEqual({
      lastProgressAt: T0,
      lastUpdateId: 7,
      leaseOwner: null,
      leaseUntil: null,
    })

    // The next read asks strictly past the persisted position.
    const after = fakeBot([[]])
    const second = await poll(db, after.bot)
    expect(second).toEqual({
      confirmed: 0,
      failure: null,
      processed: 0,
      status: "empty",
    })
    expect(after.calls).toEqual([
      { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: 8 },
    ])
  })

  test("the link lands connected through the command's own status read", async () => {
    const db = createMemoryDb()
    const { actor, code } = await seedLink(db)
    const { bot } = fakeBot([[startReceipt(9, code)]])
    await poll(db, bot)
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      expiresAt: null,
      state: "connected",
    })
  })

  test("recognizes lower ids and does not count them as progress", async () => {
    const db = createMemoryDb()
    const seeded = fakeBot([[{ updateId: 100 }]])
    expect((await poll(db, seeded.bot)).status).toBe("processed")
    const progressAt = (await readCursor(db)).lastProgressAt

    // The requested offset is 101; ids at or below the position are the
    // queue replaying what the cursor already covers.
    const replay = fakeBot([[{ updateId: 97 }, { updateId: 97 }]])
    const onlyReplay = await poll(db, replay.bot, new Date(T0.getTime() + 1000))
    expect(onlyReplay).toEqual({
      confirmed: 0,
      failure: null,
      processed: 0,
      status: "empty",
    })
    expect(replay.calls).toEqual([
      { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: 101 },
    ])
    // Recognizing a duplicate is not progress: the idle clock keeps running.
    expect(await readCursor(db)).toEqual({
      lastProgressAt: progressAt,
      lastUpdateId: 100,
      leaseOwner: null,
      leaseUntil: null,
    })

    const mixed = fakeBot([[{ updateId: 97 }, { updateId: 105 }]])
    const advanced = await poll(db, mixed.bot, new Date(T0.getTime() + 2000))
    expect(advanced.status).toBe("processed")
    expect(advanced.processed).toBe(1)
    expect((await readCursor(db)).lastUpdateId).toBe(105)
  })

  test("discards unknown and expired codes, holding each link as it was", async () => {
    const db = createMemoryDb()
    const first = await seedLink(db)
    const before = await linkSnapshot(db)

    const { bot } = fakeBot([
      [
        { updateId: 10 },
        startReceipt(11, "no-such-code-anywhere"),
        startReceipt(12, first.code),
      ],
    ])
    const outcome = await poll(db, bot)
    expect(outcome).toEqual({
      confirmed: 1,
      failure: null,
      processed: 3,
      status: "processed",
    })
    expect(await linkSnapshot(db)).not.toEqual(before)

    // A code whose window passed is the same final discard, and the link
    // keeps its pending state: the command changed nothing.
    const second = await seedLink(db)
    const expired = fakeBot([[startReceipt(20, second.code)]])
    const replay = await poll(
      db,
      expired.bot,
      new Date(T0.getTime() + 11 * 60_000),
    )
    expect(replay).toEqual({
      confirmed: 0,
      failure: null,
      processed: 1,
      status: "processed",
    })
    expect(await getTelegramConnectionStatus(db, second.actor)).toMatchObject({
      state: "pending",
    })
  })

  test("a lost lease fences the confirmation itself; the code stays pending", async () => {
    const db = createMemoryDb()
    const { actor, code } = await seedLink(db)
    const stolen = new Date(T0.getTime() + 10 * 60_000).getTime()

    // The moment the confirmation opens its batch, another holder takes the
    // row. The lease guard rides the claim's own write, so the consume
    // applies nothing: no confirmation, no ack, and no release of the
    // thief's lease.
    const stealing = beforeFirstBatch(db, async () => {
      await db.run(
        sql`UPDATE telegram_poll_cursor SET leaseOwner = 'thief', leaseUntil = ${stolen}, lastUpdateId = 999 WHERE botId = ${BOT_ID}`,
      )
    })
    const late = fakeBot([[startReceipt(1001, code)]])
    const first = await poll(stealing, late.bot)
    expect(first).toEqual({
      confirmed: 0,
      failure: "lease",
      processed: 0,
      status: "failed",
    })
    const held = await readCursor(db)
    expect(held.lastUpdateId).toBe(999)
    expect(held.leaseOwner).toBe("thief")
    expect(held.leaseUntil).toEqual(new Date(stolen))
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "pending",
    })

    // Replay once the row is free again: the same update is processed
    // exactly once by whoever holds the lease at the write's instant.
    await db.run(
      sql`UPDATE telegram_poll_cursor SET leaseOwner = NULL, leaseUntil = NULL WHERE botId = ${BOT_ID}`,
    )
    const replay = fakeBot([[startReceipt(1001, code)]])
    const second = await poll(db, replay.bot)
    expect(second).toEqual({
      confirmed: 1,
      failure: null,
      processed: 1,
      status: "processed",
    })
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "connected",
    })
    expect((await readCursor(db)).lastUpdateId).toBe(1001)
  })

  test("confirmation applied, write finds the lease gone: replay does not rotate it", async () => {
    const db = createMemoryDb()
    const { actor, code } = await seedLink(db)

    // Clock instants this poll reads: start, renewal, confirmation, position
    // write. The write happens 1 ms after the lease died: the confirmation
    // (inside the lease) applied, the advance is refused, nothing is acked.
    const bot = fakeBot([[startReceipt(30, code)]])
    const first = await pollTelegramUpdates(db, {
      authSecret: AUTH_SECRET,
      bot: bot.bot,
      botId: BOT_ID,
      now: clockSteps([T0, T0, T0, new Date(T0.getTime() + 60_001)]),
    })
    expect(first).toEqual({
      confirmed: 1,
      failure: "lease",
      processed: 0,
      status: "failed",
    })
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "connected",
    })
    const confirmedOnce = await linkSnapshot(db)
    expect(await readCursor(db)).toMatchObject({ lastUpdateId: 0 })

    // Replay: the consumed code is the known final discard, the id advances,
    // and the link is exactly what the first pass made it — no second
    // authorization version.
    await db.run(
      sql`UPDATE telegram_poll_cursor SET leaseOwner = NULL, leaseUntil = NULL WHERE botId = ${BOT_ID}`,
    )
    const replay = fakeBot([[startReceipt(30, code)]])
    const second = await poll(db, replay.bot, new Date(T0.getTime() + 1000))
    expect(second).toEqual({
      confirmed: 0,
      failure: null,
      processed: 1,
      status: "processed",
    })
    expect(await linkSnapshot(db)).toEqual(confirmedOnce)
    expect((await readCursor(db)).lastUpdateId).toBe(30)
  })

  test("a page back after its lease died confirms and recognizes nothing", async () => {
    const db = createMemoryDb()
    const { actor, code } = await seedLink(db)
    // Acquisition at T0; the page comes back 1 ms past the lease. Even with
    // no contender, the expired holder renews nothing, confirms nothing,
    // acks nothing, and frees only its own stranded claim.
    const bot = fakeBot([[startReceipt(13, code)]])
    const outcome = await pollTelegramUpdates(db, {
      authSecret: AUTH_SECRET,
      bot: bot.bot,
      botId: BOT_ID,
      now: clockSteps([T0, new Date(T0.getTime() + 60_001)]),
    })
    expect(outcome).toEqual({
      confirmed: 0,
      failure: "lease",
      processed: 0,
      status: "failed",
    })
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "pending",
    })
    expect(await readCursor(db)).toEqual({
      lastProgressAt: T0,
      lastUpdateId: 0,
      leaseOwner: null,
      leaseUntil: null,
    })
  })

  test("a code expiring at the confirmation instant is judged there", async () => {
    for (const drift of [-1, 0, 1]) {
      const db = createMemoryDb()
      // Seeded so the code dies exactly at `expiry`; the poll runs while its
      // lease is alive, and the confirmation attempt lands at expiry+drift.
      const seededAt = new Date(T0.getTime() - 10 * 60_000 + 1000)
      const expiry = new Date(seededAt.getTime() + telegramStartCodeTtlMs)
      const { actor, code } = await seedLink(db, seededAt)
      const attempt = new Date(expiry.getTime() + drift)
      const bot = fakeBot([[startReceipt(30, code)]])
      const outcome = await pollTelegramUpdates(db, {
        authSecret: AUTH_SECRET,
        bot: bot.bot,
        botId: BOT_ID,
        now: clockSteps([expiry, expiry, attempt, attempt]),
      })
      expect(outcome).toEqual({
        confirmed: drift < 0 ? 1 : 0,
        failure: null,
        processed: 1,
        status: "processed",
      })
      // The strict condition holds at the write: at the instant and past it
      // the code is a final discard — the cursor advances without linking.
      expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
        state: drift < 0 ? "connected" : "pending",
      })
      expect(await readCursor(db)).toEqual({
        lastProgressAt: attempt,
        lastUpdateId: 30,
        leaseOwner: null,
        leaseUntil: null,
      })
    }
  })

  test("a faulting release keeps the outcome, the counters and the recovery", async () => {
    const db = createMemoryDb()
    await db.run(
      sql`CREATE TRIGGER fail_release BEFORE UPDATE OF leaseOwner ON telegram_poll_cursor WHEN NEW.leaseOwner IS NULL BEGIN SELECT RAISE(ABORT, 'forced release fault'); END`,
    )

    // The page's outcome survives a release whose UPDATE faults: no throw,
    // no raw driver chain, counters intact; the lease stays and expires.
    const processed = fakeBot([[{ updateId: 8 }]])
    expect(await poll(db, processed.bot)).toEqual({
      confirmed: 0,
      failure: null,
      processed: 1,
      status: "processed",
    })
    const stranded = await readCursor(db)
    expect(stranded.leaseOwner).toMatch(/^[0-9a-f]{32}$/)
    expect(stranded.leaseUntil).toEqual(new Date(T0.getTime() + 60_000))

    // A prior failure is preserved with the faulting release, too.
    const readFault = fakeBot([new Error("forced transport fault")])
    expect(
      await poll(db, readFault.bot, new Date(T0.getTime() + 61_000)),
    ).toEqual({ confirmed: 0, failure: "read", processed: 0, status: "failed" })

    // Recovery by expiry: the stranded claim is retaken once past, the
    // position kept, and a healthy release frees the row again.
    const after = fakeBot([[]])
    expect(
      (await poll(db, after.bot, new Date(T0.getTime() + 122_001))).status,
    ).toBe("empty")
    expect(after.calls).toEqual([
      { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: 9 },
    ])
    // With the trigger gone, the poll after that claim's expiry frees the row.
    await db.run(sql`DROP TRIGGER fail_release`)
    expect(
      (await poll(db, fakeBot([[]]).bot, new Date(T0.getTime() + 182_002)))
        .status,
    ).toBe("empty")
    expect((await readCursor(db)).leaseOwner).toBeNull()
  })

  test("a handover at the lease boundary fences the late holder (two clients)", async () => {
    const path = tempFile()
    const handleA = createFileDb(path)
    const handleB = createFileDb(path, { skipMigrations: true })
    try {
      const { actor, code } = await seedLink(handleA.db)
      let settleA: (() => void) | undefined
      const botA = {
        getUpdates: () =>
          new Promise<unknown>((resolve) => {
            settleA = () => resolve([startReceipt(20, code)])
          }),
      } as unknown as Pick<TelegramBotApi, "getUpdates">
      let settleB: (() => void) | undefined
      const botB = {
        getUpdates: () =>
          new Promise<unknown>((resolve) => {
            settleB = () => resolve([startReceipt(20, code)])
          }),
      } as unknown as Pick<TelegramBotApi, "getUpdates">

      // A holds the lease from T0 and waits inside its page read.
      const running = poll(handleA.db, botA)
      await new Promise((resolve) => setTimeout(resolve, 10))

      // Exactly at the expiry instant B takes the row and starts its own read.
      const boundary = new Date(T0.getTime() + 60_000)
      const pollB = pollTelegramUpdates(handleB.db, {
        authSecret: AUTH_SECRET,
        bot: botB,
        botId: BOT_ID,
        now: clockAt(boundary),
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(
        await getTelegramConnectionStatus(handleB.db, actor),
      ).toMatchObject({ state: "pending" })
      const holderBefore = (await readCursor(handleB.db)).leaseOwner
      expect(holderBefore).not.toBeNull()

      // A's page arrives after the handover: the fenced renewal stops it
      // before any effect — no confirmation, no ack, no release of B's lease.
      settleA?.()
      expect(await running).toEqual({
        confirmed: 0,
        failure: "lease",
        processed: 0,
        status: "failed",
      })
      expect(
        await getTelegramConnectionStatus(handleB.db, actor),
      ).toMatchObject({ state: "pending" })
      const afterLate = await readCursor(handleB.db)
      expect(afterLate.leaseOwner).toBe(holderBefore)
      expect(afterLate.lastUpdateId).toBe(0)

      // The current holder confirms the same code, once.
      settleB?.()
      const current = await pollB
      expect(current).toEqual({
        confirmed: 1,
        failure: null,
        processed: 1,
        status: "processed",
      })
      expect(
        await getTelegramConnectionStatus(handleB.db, actor),
      ).toMatchObject({ state: "connected" })
      const done = await readCursor(handleB.db)
      expect(done.lastUpdateId).toBe(20)
      expect(done.leaseOwner).toBeNull()
    } finally {
      handleA.close()
      handleB.close()
    }
  })

  test("a transient confirmation or read failure ends the page holding the position", async () => {
    const db = createMemoryDb()
    const { code } = await seedLink(db)

    const first = fakeBot([[{ updateId: 4 }]])
    expect((await poll(db, first.bot)).status).toBe("processed")

    // Confirmation fault: the command's first batch statement blows up
    // mid-page. The update before it keeps its position; this one does not
    // move, and the code stays pending for a later page.
    let failedOnce = false
    const exploding = new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (property !== "run") {
          return typeof value === "function" ? value.bind(target) : value
        }
        return async (...args: Parameters<AppDatabase["run"]>) => {
          if (!failedOnce) {
            failedOnce = true
            throw new Error("forced persistence fault")
          }
          return await (value as AppDatabase["run"])(...args)
        }
      },
    }) as AppDatabase
    const second = fakeBot([[{ updateId: 5 }, startReceipt(6, code)]])
    const midConfirm = await poll(exploding, second.bot)
    expect(midConfirm).toEqual({
      confirmed: 0,
      failure: "confirm",
      processed: 1,
      status: "failed",
    })
    expect(await readCursor(db)).toMatchObject({ lastUpdateId: 5 })

    // Read fault: the position survives and the lease comes back free.
    const third = fakeBot([new Error("forced transport fault")])
    const onRead = await poll(db, third.bot)
    expect(onRead).toEqual({
      confirmed: 0,
      failure: "read",
      processed: 0,
      status: "failed",
    })
    expect(await readCursor(db)).toMatchObject({
      lastUpdateId: 5,
      leaseOwner: null,
    })

    // The retry completes the page held back, once, on the same link.
    const fourth = fakeBot([[startReceipt(6, code)]])
    expect((await poll(db, fourth.bot)).status).toBe("processed")
    expect((await readCursor(db)).lastUpdateId).toBe(6)
  })

  test("a persistence failure pins the position of that update and resumes after", async () => {
    const db = createMemoryDb()
    const first = fakeBot([[{ updateId: 49 }]])
    expect((await poll(db, first.bot)).status).toBe("processed")
    // The write itself fails on this database for exactly this position.
    await db.run(
      sql`CREATE TRIGGER forced_write_fault BEFORE UPDATE OF lastUpdateId ON telegram_poll_cursor WHEN NEW.lastUpdateId = 50 BEGIN SELECT RAISE(ABORT, 'forced persistence fault'); END`,
    )
    const blocked = fakeBot([[{ updateId: 50 }]])
    const faulted = await poll(db, blocked.bot)
    expect(faulted).toEqual({
      confirmed: 0,
      failure: "persist",
      processed: 0,
      status: "failed",
    })
    expect(await readCursor(db)).toMatchObject({
      lastUpdateId: 49,
      leaseOwner: null,
    })
    await db.run(sql`DROP TRIGGER forced_write_fault`)
    const resumed = fakeBot([[{ updateId: 50 }]])
    expect((await poll(db, resumed.bot)).status).toBe("processed")
    expect((await readCursor(db)).lastUpdateId).toBe(50)
  })

  test("processes ids in ascending order, one persisted step at a time", async () => {
    const db = createMemoryDb()
    // Any jump of more than five positions aborts the write: an unsorted or
    // all-at-once advance fails here instead of in a comment.
    await db.run(
      sql`CREATE TRIGGER no_jumps BEFORE UPDATE OF lastUpdateId ON telegram_poll_cursor WHEN NEW.lastUpdateId > OLD.lastUpdateId + 5 BEGIN SELECT RAISE(ABORT, 'unsorted jump'); END`,
    )
    const { bot } = fakeBot([[{ updateId: 9 }, { updateId: 4 }]])
    const outcome = await poll(db, bot)
    expect(outcome).toEqual({
      confirmed: 0,
      failure: null,
      processed: 2,
      status: "processed",
    })
    expect((await readCursor(db)).lastUpdateId).toBe(9)
  })

  test("two instances dispute the lease on one row, on real SQLite", async () => {
    const path = tempFile()
    const handleA = createFileDb(path)
    const handleB = createFileDb(path, { skipMigrations: true })
    try {
      let settlePage: ((value: unknown) => void) | undefined
      const botA = fakeBot([
        async () =>
          await new Promise<unknown>((resolve) => {
            settlePage = () => resolve([])
          }),
      ])
      const botB = fakeBot([[]])
      const running = poll(handleA.db, botA.bot)
      // The holder is inside its page read before the contender starts.
      await new Promise((resolve) => setTimeout(resolve, 10))
      const contender = await poll(handleB.db, botB.bot)
      expect(contender).toEqual({
        confirmed: 0,
        failure: null,
        processed: 0,
        status: "busy",
      })
      // The loser never read the page: the lease decided before the network.
      expect(botB.calls).toEqual([])
      settlePage?.([])
      expect((await running).status).toBe("empty")
      expect(botA.calls).toEqual([{ limit: TELEGRAM_POLL_PAGE_LIMIT }])
      // The winner released the row for the next poll.
      expect(await readCursor(handleA.db)).toMatchObject({
        leaseOwner: null,
      })
    } finally {
      handleA.close()
      handleB.close()
    }
  })

  test("a crashed holder is retaken only after the lease expires", async () => {
    const db = createMemoryDb()
    const first = fakeBot([[{ updateId: 5 }]])
    await poll(db, first.bot)
    // The crash left the dead holder's claim on the row.
    await db.run(
      sql`UPDATE telegram_poll_cursor SET leaseOwner = 'crashed', leaseUntil = ${T0.getTime() + 30_000} WHERE botId = ${BOT_ID}`,
    )
    const tooEarly = fakeBot([[]])
    expect(
      await poll(db, tooEarly.bot, new Date(T0.getTime() + 10_000)),
    ).toEqual({ confirmed: 0, failure: null, processed: 0, status: "busy" })
    expect(tooEarly.calls).toEqual([])
    const afterExpiry = fakeBot([[]])
    expect(
      (await poll(db, afterExpiry.bot, new Date(T0.getTime() + 31_000))).status,
    ).toBe("empty")
    expect(await readCursor(db)).toMatchObject({ leaseOwner: null })
  })

  test("48 hours without progress re-reads without an offset; the control does not", async () => {
    const db = createMemoryDb()
    const seeded = fakeBot([[{ updateId: 500 }]])
    await poll(db, seeded.bot)

    // Control: one minute inside the window still reads past the position.
    const control = fakeBot([[]])
    await poll(db, control.bot, new Date(T0.getTime() + 47 * HOUR))
    expect(control.calls).toEqual([
      { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: 501 },
    ])

    // At the window the stale sequence is dropped: no offset, and a fresh
    // range starting below the old position is accepted again.
    const fresh = fakeBot([[{ updateId: 12 }]])
    const resetNow = new Date(T0.getTime() + 48 * HOUR)
    const outcome = await poll(db, fresh.bot, resetNow)
    expect(outcome.status).toBe("processed")
    expect(fresh.calls).toEqual([{ limit: TELEGRAM_POLL_PAGE_LIMIT }])
    expect(await readCursor(db)).toEqual({
      lastProgressAt: resetNow,
      lastUpdateId: 12,
      leaseOwner: null,
      leaseUntil: null,
    })
  })

  test("refuses out-of-contract pages and unadvanceable positions, sanitized", async () => {
    const db = createMemoryDb()
    const badPages: unknown[] = [
      "ok",
      null,
      [null],
      [{}],
      [{ updateId: 0 }],
      [{ updateId: 1.5 }],
      [{ updateId: 2 ** 53 }],
      [{ start: "x", updateId: 3 }],
    ]
    for (const page of badPages) {
      const { bot, calls } = fakeBot([page])
      const outcome = await poll(db, bot)
      expect(outcome).toEqual({
        confirmed: 0,
        failure: "read",
        processed: 0,
        status: "failed",
      })
      expect(calls).toHaveLength(1)
      // The row is left free and the (never moved) position intact.
      expect(await readCursor(db)).toMatchObject({
        lastUpdateId: 0,
        leaseOwner: null,
      })
    }

    // A position at the precision limit has no next offset to ask for.
    await db.run(
      sql`UPDATE telegram_poll_cursor SET lastUpdateId = ${Number.MAX_SAFE_INTEGER} WHERE botId = ${BOT_ID}`,
    )
    const overflow = fakeBot([[]])
    const blocked = await poll(db, overflow.bot)
    expect(blocked).toEqual({
      confirmed: 0,
      failure: "read",
      processed: 0,
      status: "failed",
    })
    expect(overflow.calls).toEqual([])
    expect((await readCursor(db)).leaseOwner).toBeNull()
  })

  test("results and thrown inputs carry no bot input, link data or update ids", async () => {
    const db = createMemoryDb()
    const { code } = await seedLink(db)
    const chatId = "901234567890"
    const { bot } = fakeBot([[startReceipt(77, code, chatId)]])
    const outcome = await poll(db, bot)
    const text = JSON.stringify(outcome)
    expect(text).not.toContain(code)
    expect(text).not.toContain(chatId)
    expect(Object.keys(outcome).sort()).toEqual([
      "confirmed",
      "failure",
      "processed",
      "status",
    ])

    // A transport error that does carry prose is never echoed.
    const leaking = fakeBot([new Error(`chat ${chatId} refused: ${code}`)])
    const failed = await poll(db, leaking.bot, new Date(T0.getTime() + 1000))
    expect(JSON.stringify(failed)).not.toContain(chatId)

    // Misuse throws fixed reasons that quote no input value.
    await expect(
      pollTelegramUpdates(db, {
        authSecret: AUTH_SECRET,
        bot,
        botId: "bot-name-77",
      }),
    ).rejects.toThrow("telegram poll input rejected: bot id")
    await expect(
      pollTelegramUpdates(db, { authSecret: "", bot, botId: BOT_ID }),
    ).rejects.toThrow("telegram poll input rejected: auth secret")
  })

  test("the boundary is strict: busy at 59 999 ms, replacement at 60 000 ms", async () => {
    const path = tempFile()
    const handleA = createFileDb(path)
    const handleB = createFileDb(path, { skipMigrations: true })
    try {
      let settleA: (() => void) | undefined
      const botA = {
        getUpdates: () =>
          new Promise<unknown>((resolve) => {
            settleA = () => resolve([])
          }),
      } as unknown as Pick<TelegramBotApi, "getUpdates">
      const running = poll(handleA.db, botA)
      await new Promise((resolve) => setTimeout(resolve, 10))

      const almost = fakeBot([[]])
      expect(
        await poll(handleB.db, almost.bot, new Date(T0.getTime() + 59_999)),
      ).toEqual({
        confirmed: 0,
        failure: null,
        processed: 0,
        status: "busy",
      })
      expect(almost.calls).toEqual([])
      const atBoundary = fakeBot([[]])
      expect(
        (
          await poll(
            handleB.db,
            atBoundary.bot,
            new Date(T0.getTime() + 60_000),
          )
        ).status,
      ).toBe("empty")
      expect(atBoundary.calls).toEqual([{ limit: TELEGRAM_POLL_PAGE_LIMIT }])

      // B released the row; A's late renewal finds no claim of its own.
      settleA?.()
      expect(await running).toEqual({
        confirmed: 0,
        failure: "lease",
        processed: 0,
        status: "failed",
      })
      expect(await readCursor(handleA.db)).toMatchObject({
        lastUpdateId: 0,
        leaseOwner: null,
      })
    } finally {
      handleA.close()
      handleB.close()
    }
  })

  test("the idle reset is decided on the row the acquisition update acquires", async () => {
    const path = tempFile()
    const handleA = createFileDb(path)
    const handleB = createFileDb(path, { skipMigrations: true })
    try {
      const boundary = new Date(T0.getTime() + 48 * HOUR)
      // A stale sequence: the idle window opened exactly at `boundary`.
      await handleA.db.run(
        sql`INSERT INTO telegram_poll_cursor (botId, lastProgressAt, lastUpdateId, leaseOwner, leaseUntil) VALUES (${BOT_ID}, ${T0.getTime()}, 500, NULL, NULL)`,
      )

      // Poll B advances the sequence inside the window between poll A's
      // start and its acquiring update — the gap the pre-fix advisory read
      // decided across, resetting the freshened row back to 0.
      const peer = fakeBot([[{ updateId: 12 }]])
      let interleaved = false
      const hooked = new Proxy(handleA.db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver)
          if (property === "update" && !interleaved) {
            return () => ({
              set: (values: object) => ({
                where: (predicate: object) => ({
                  returning: (columns: object) =>
                    (async () => {
                      interleaved = true
                      expect(
                        (await poll(handleB.db, peer.bot, boundary)).status,
                      ).toBe("processed")
                      return await handleA.db
                        .update(telegramPollCursor)
                        .set(values as never)
                        .where(predicate as never)
                        .returning(columns as never)
                    })(),
                }),
              }),
            })
          }
          return typeof value === "function" ? value.bind(target) : value
        },
      }) as AppDatabase

      const mine = fakeBot([[]])
      expect((await poll(hooked, mine.bot, boundary)).status).toBe("empty")
      // The acquired row was fresh: no reset, and the read asks strictly
      // past the position B left (a stale decision rewrote the cursor to 0
      // and read without an offset).
      expect(mine.calls).toEqual([
        { limit: TELEGRAM_POLL_PAGE_LIMIT, offset: 13 },
      ])
      expect(await readCursor(handleA.db)).toEqual({
        lastProgressAt: boundary,
        lastUpdateId: 12,
        leaseOwner: null,
        leaseUntil: null,
      })
    } finally {
      handleA.close()
      handleB.close()
    }
  })

  test("rejects hostile bot ids before touching the database", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const { bot } = fakeBot()
    for (const botId of ["", "0", "01", "abc", "1".repeat(21), "-1", "7;--"]) {
      await expect(
        pollTelegramUpdates(db, { authSecret: AUTH_SECRET, bot, botId }),
      ).rejects.toBeInstanceOf(TelegramPollInputError)
    }
    expect(queries).toEqual([])
  })
})
