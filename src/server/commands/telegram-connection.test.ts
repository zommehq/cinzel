import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { and, eq, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { afterEach, describe, expect, test, vi } from "vitest"
import { notificationPreferenceKey } from "@/lib/notification-fields"
import * as schema from "@/server/db/schema"
import {
  activityEvent,
  telegramConnection,
  telegramPollCursor,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { ForbiddenError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createFileDb,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"
import type { WorkspaceActor } from "./actor"
import { setNotificationPreference } from "./notification-preference"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  getTelegramConnectionStatus,
  resolveTelegramChatId,
  startTelegramConnection,
  TelegramLeaseLostError,
  telegramStartCodeTtlMs,
} from "./telegram-connection"
import { encryptWebhookSecret } from "./webhook-secret"
import { createWorkspaceWithOwner } from "./workspace"

const now = new Date("2026-12-02T12:00:00Z")
const authSecret = "test-server-secret-0123456789abcdef-32"
const CHAT_ID = "6123456789"

function agentActor(actor: WorkspaceActor): WorkspaceActor {
  return { ...actor, credentialId: "key-1", kind: "ai_agent" }
}

describe("telegram connection", () => {
  test("start holds pending state, returns the code once, confirm connects", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })

    const started = await startTelegramConnection(db, actor, { now })
    expect(started.code).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(started.expiresAt.getTime()).toBe(
      now.getTime() + telegramStartCodeTtlMs,
    )
    expect(telegramStartCodeTtlMs).toBeLessThanOrEqual(600_000)

    expect(await getTelegramConnectionStatus(db, actor)).toEqual({
      connectionId: started.connectionId,
      expiresAt: started.expiresAt,
      generation: started.generation,
      state: "pending",
    })
    await expect(
      resolveTelegramChatId(db, {
        authSecret,
        connectionId: started.connectionId,
      }),
    ).resolves.toBeNull()

    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })
    expect(confirmed).toEqual({
      connectionId: started.connectionId,
      replacedChat: false,
    })
    expect(await getTelegramConnectionStatus(db, actor)).toEqual({
      connectionId: started.connectionId,
      expiresAt: null,
      generation: null,
      state: "connected",
    })
    expect(
      await resolveTelegramChatId(db, {
        authSecret,
        connectionId: confirmed.connectionId,
      }),
    ).toBe(CHAT_ID)
  })

  test("codes are random per start and the stored row keeps only the digest", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const first = await startTelegramConnection(db, actor, { now })
    const second = await startTelegramConnection(db, actor, { now })
    expect(second.code).not.toBe(first.code)
    expect(second.connectionId).toBe(first.connectionId)

    const [row] = await db.select().from(telegramConnection)
    expect(row.startCodeDigest).toBeDefined()
    expect(row.startCodeDigest).not.toContain(first.code)
    expect(row.startCodeDigest).not.toContain(second.code)
    // The old deep link is dead: rotation replaced its digest.
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: first.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })
    // Only the newest code consumes, and it keeps the link identity (CIN-76
    // stable identity while the link lives).
    const confirmed = await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: second.code,
      now,
    })
    expect(confirmed.connectionId).toBe(first.connectionId)
  })

  test("the pending generation names the challenge, not the clock", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const first = await startTelegramConnection(db, actor, { now })
    // Control: reads of the same generation keep answering the same value.
    const firstRead = await getTelegramConnectionStatus(db, actor)
    expect(firstRead.generation).toBe(first.generation)
    expect((await getTelegramConnectionStatus(db, actor)).generation).toBe(
      first.generation,
    )

    // The invariant: a rotation inside the same instant (same expiry, same
    // clock — the discriminator that rules out any time-derived reference)
    // yields a different generation on the same connection, so a client can
    // tell the two challenges apart with no date to compare.
    const second = await startTelegramConnection(db, actor, { now })
    expect(second.generation).not.toBe(first.generation)
    expect(second.expiresAt).toEqual(first.expiresAt)
    const rotated = await getTelegramConnectionStatus(db, actor)
    expect(rotated.generation).toBe(second.generation)
    expect(rotated.connectionId).toBe(first.connectionId)

    // Terminal states retire the reference: after the newest code confirms,
    // no generation crosses, and the superseded code confirms nothing.
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: second.code,
      now,
    })
    expect((await getTelegramConnectionStatus(db, actor)).generation).toBeNull()
  })

  test("an expired code is refused and changes nothing", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        now: new Date(now.getTime() + telegramStartCodeTtlMs),
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })
    expect(await getTelegramConnectionStatus(db, actor)).toEqual({
      connectionId: started.connectionId,
      expiresAt: started.expiresAt,
      generation: started.generation,
      state: "pending",
    })
  })

  test("unknown, malformed or oversized codes are refused without a write", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    for (const code of [
      "",
      "not-base64url+plus",
      "x".repeat(65),
      "zzzzzzzzzzzzzzzzzzzzzz",
    ]) {
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId: CHAT_ID,
          code,
          now,
        }),
      ).rejects.toBeInstanceOf(ValidationError)
    }
    expect(await getTelegramConnectionStatus(db, actor)).toEqual({
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    })
  })

  test("a hostile chat id is refused and never echoed", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    for (const chatId of ["", "0", "-7", "12a", "9007199254740992", "1_2"]) {
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId,
          code: started.code,
          now,
        }),
      ).rejects.toBeInstanceOf(ValidationError)
    }
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "1_2",
        code: started.code,
        now,
      }),
    ).rejects.toMatchObject({
      key: "errors.telegramConnection.chatIdInvalid",
      message: "errors.telegramConnection.chatIdInvalid",
    })
    // The supported precision's top value is accepted.
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "9007199254740991",
        code: started.code,
        now,
      }),
    ).resolves.toMatchObject({ connectionId: started.connectionId })
  })

  test("consumed once: a second confirm of the same code changes nothing", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "7000000000",
        code: started.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })
    expect(
      await resolveTelegramChatId(db, {
        authSecret,
        connectionId: started.connectionId,
      }),
    ).toBe(CHAT_ID)
  })

  test("a code rotated while its confirm runs is refused", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    // The rotation lands between the confirm's digest read and its guarded
    // update: the consume must not write on a rotated code.
    const raced = beforeFirstBatch(db, async () => {
      await startTelegramConnection(db, actor, {
        now: new Date(now.getTime() + 1_000),
      })
    })
    await expect(
      confirmTelegramConnection(raced, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })
    // The link is untouched: still pending on the fresh code.
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      connectionId: started.connectionId,
      state: "pending",
    })
  })

  test("two concurrent confirms of one code have a single winner", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    const results = await Promise.allSettled([
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "7000000001",
        code: started.code,
        now,
      }),
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "7000000002",
        code: started.code,
        now,
      }),
    ])
    const winners = results.filter((r) => r.status === "fulfilled")
    expect(winners).toHaveLength(1)
    const loser = results.find((r) => r.status === "rejected")
    expect((loser as PromiseRejectedResult).reason).toMatchObject({
      key: "errors.telegramConnection.codeInvalid",
    })
    const winnerChat = (
      winners[0] as PromiseFulfilledResult<{ connectionId: string }>
    ).value.connectionId
    expect(
      await resolveTelegramChatId(db, { authSecret, connectionId: winnerChat }),
    ).toMatch(/^700000000[12]$/)
  })

  test("confirming again while connected replaces the chat and reports it", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const first = await startTelegramConnection(db, actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: first.code,
      now,
    })
    const second = await startTelegramConnection(db, actor, { now })
    const replaced = await confirmTelegramConnection(db, {
      authSecret,
      chatId: "7000000003",
      code: second.code,
      now,
    })
    expect(replaced).toEqual({
      connectionId: first.connectionId,
      replacedChat: true,
    })
    expect(
      await resolveTelegramChatId(db, {
        authSecret,
        connectionId: first.connectionId,
      }),
    ).toBe("7000000003")
  })

  test("disconnect kills the link and the pending code, and relinking is a new identity", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })

    expect(await disconnectTelegramConnection(db, actor)).toEqual({
      state: "disconnected",
    })
    await expect(
      resolveTelegramChatId(db, {
        authSecret,
        connectionId: started.connectionId,
      }),
    ).resolves.toBeNull()
    expect(await getTelegramConnectionStatus(db, actor)).toEqual({
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    })
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })

    // A pending code dies with the row too.
    const pending = await startTelegramConnection(db, actor, { now })
    await disconnectTelegramConnection(db, actor)
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: pending.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })

    // Idempotent.
    expect(await disconnectTelegramConnection(db, actor)).toEqual({
      state: "disconnected",
    })

    const again = await startTelegramConnection(db, actor, { now })
    expect(again.connectionId).not.toBe(pending.connectionId)
  })

  test("removing the membership cascades the link; a later re-entry inherits nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const started = await startTelegramConnection(db, member.actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })

    await db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, member.userId),
          eq(workspaceMembership.workspaceId, owner.workspaceId),
        ),
      )
    expect(await getTelegramConnectionStatus(db, member.actor)).toEqual({
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    })
    expect(await db.select().from(telegramConnection)).toHaveLength(0)
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.telegramConnection.codeInvalid" })

    // A fresh membership (re-invite path) starts from disconnected and the
    // link gets a new identity.
    await db.insert(workspaceMembership).values({
      createdAt: now,
      email: member.email,
      id: "membership-again",
      role: "member",
      updatedAt: now,
      userId: member.userId,
      workspaceId: owner.workspaceId,
    })
    expect(await getTelegramConnectionStatus(db, member.actor)).toEqual({
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    })
    const after = await startTelegramConnection(db, member.actor, { now })
    expect(after.connectionId).not.toBe(started.connectionId)
  })

  test("a membership withdrawn between the read and the guarded write leaves no link", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .delete(workspaceMembership)
        .where(
          and(
            eq(workspaceMembership.userId, member.userId),
            eq(workspaceMembership.workspaceId, owner.workspaceId),
          ),
        )
    })
    await expect(
      startTelegramConnection(raced, member.actor, { now }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.select().from(telegramConnection)).toHaveLength(0)
  })

  test("starts racing for one membership land on a single row", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const [a, b] = await Promise.all([
      startTelegramConnection(db, member.actor, { now }),
      startTelegramConnection(db, member.actor, { now }),
    ])
    expect(a.connectionId).toBe(b.connectionId)
    expect(await db.select().from(telegramConnection)).toHaveLength(1)
    // Both codes are live-capable: whichever was written last is the
    // pending one, and the link has exactly one origin either way.
    const confirmed = await Promise.allSettled([
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "7100000001",
        code: a.code,
        now,
      }),
      confirmTelegramConnection(db, {
        authSecret,
        chatId: "7100000002",
        code: b.code,
        now,
      }),
    ])
    const winners = confirmed.filter((r) => r.status === "fulfilled")
    expect(winners.length).toBeGreaterThanOrEqual(1)
    expect(
      await resolveTelegramChatId(db, {
        authSecret,
        connectionId: a.connectionId,
      }),
    ).toMatch(/^710000000[12]$/)
  })

  test("two workspaces of one person and two people in one workspace stay apart", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: member.userId,
      workspaceName: "Other Co",
    })
    const memberThere = { ...member.actor, workspaceId: second.workspaceId }

    const started = await startTelegramConnection(db, member.actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })
    expect(await getTelegramConnectionStatus(db, memberThere)).toEqual({
      connectionId: null,
      expiresAt: null,
      generation: null,
      state: "disconnected",
    })

    const other = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        now,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    await disconnectTelegramConnection(db, member.actor)
    await disconnectTelegramConnection(db, other.actor)
  })

  test("link and unlink refuse an agent actor", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const agent = agentActor(actor)
    await expect(
      startTelegramConnection(db, agent, { now }),
    ).rejects.toMatchObject({
      key: "errors.telegramConnection.humanOnly",
    })
    await expect(disconnectTelegramConnection(db, agent)).rejects.toMatchObject(
      {
        key: "errors.telegramConnection.humanOnly",
      },
    )
    expect(await db.select().from(telegramConnection)).toHaveLength(0)
  })

  test("a stale actor (no membership) cannot start", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const stale = { ...owner.actor, workspaceId: "workspace-gone" }
    await expect(
      startTelegramConnection(db, stale, { now }),
    ).rejects.toMatchObject({
      key: "errors.telegramConnection.membershipRequired",
    })
  })

  test("the cipher is bound to its link and its domain", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    const a = await startTelegramConnection(db, owner.actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: a.code,
      now,
    })
    const member = await seedMember(db, {
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const b = await startTelegramConnection(db, member.actor, { now })
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: "7200000001",
      code: b.code,
      now,
    })

    const [rowA] = await db
      .select()
      .from(telegramConnection)
      .where(eq(telegramConnection.id, a.connectionId))

    // Copy A's ciphertext onto B: the AAD names A, so B cannot open it.
    await db
      .update(telegramConnection)
      .set({ chatIdCipher: rowA.chatIdCipher as string })
      .where(eq(telegramConnection.id, b.connectionId))
    await expect(
      resolveTelegramChatId(db, { authSecret, connectionId: b.connectionId }),
    ).rejects.toThrow(/telegram chat unavailable/)

    // A webhook-domain ciphertext never opens here either.
    const webhookCipher = await encryptWebhookSecret({
      authSecret,
      secret: CHAT_ID,
      webhookId: a.connectionId,
    })
    await db
      .update(telegramConnection)
      .set({ chatIdCipher: webhookCipher })
      .where(eq(telegramConnection.id, a.connectionId))
    await expect(
      resolveTelegramChatId(db, { authSecret, connectionId: a.connectionId }),
    ).rejects.toThrow(/telegram chat unavailable/)
  })

  test("no read carries the code, the chat id or the cipher, and nothing writes activity", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const activitiesBefore = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, actor.workspaceId))
    const started = await startTelegramConnection(db, actor, { now })
    const [stored] = await db
      .select({ digest: telegramConnection.startCodeDigest })
      .from(telegramConnection)
      .where(eq(telegramConnection.id, started.connectionId))
    const pendingStatus = JSON.stringify(
      await getTelegramConnectionStatus(db, actor),
    )
    expect(pendingStatus).not.toContain(started.code)
    expect(pendingStatus).not.toContain("Cipher")
    // The opaque generation is not the stored digest, nor a prefix of it,
    // nor the code: the public reference reveals no challenge material.
    const digest = stored?.digest ?? "digest-absent"
    expect(digest).not.toBe("digest-absent")
    expect(pendingStatus).not.toContain(digest)
    expect(digest.startsWith(started.generation)).toBe(false)
    expect(started.generation).toMatch(/^[A-Za-z0-9_-]{16}$/)
    expect(started.code.startsWith(started.generation)).toBe(false)

    await confirmTelegramConnection(db, {
      authSecret,
      chatId: CHAT_ID,
      code: started.code,
      now,
    })
    const connectedStatus = JSON.stringify(
      await getTelegramConnectionStatus(db, actor),
    )
    expect(connectedStatus).not.toContain(CHAT_ID)
    expect(connectedStatus).not.toContain("Cipher")

    // Preferences read the same rows the inbox uses but expose no PII keys.
    const rows = await db.select().from(userPreference)
    expect(rows.filter((r) => r.key.includes("Cipher"))).toHaveLength(0)

    const activitiesAfter = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.workspaceId, actor.workspaceId))
    expect(activitiesAfter).toEqual(activitiesBefore)
  })
})

describe("migration 0044", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("0043 + synthetic data upgrades to 0044, keeps the data, repeats silently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-0044-"))
    dirs.push(dir)
    const dbPath = join(dir, "cinzel.db")
    const fixtureDir = join(dir, "drizzle-0043")

    // A fixture migrations folder: the real files through 0043 only.
    const realDir = join(process.cwd(), "drizzle")
    mkdirSync(join(fixtureDir, "meta"), { recursive: true })
    const journal = JSON.parse(
      readFileSync(join(realDir, "meta", "_journal.json"), "utf8"),
    ) as { entries: { tag: string }[] }
    writeFileSync(
      join(fixtureDir, "meta", "_journal.json"),
      JSON.stringify({
        ...journal,
        entries: journal.entries.filter((entry) => tagThrough0043(entry.tag)),
      }),
    )
    for (const name of readdirSync(realDir)) {
      if (name.endsWith(".sql") && tagThrough0043(name.replace(".sql", ""))) {
        writeFileSync(
          join(fixtureDir, name),
          readFileSync(join(realDir, name), "utf8"),
        )
      }
    }

    const client = createClient({ url: `file:${dbPath}` })
    expect(format(await applyMigrations(client, fixtureDir))).toMatch(
      /^applied=43/,
    )
    client.close()

    // Synthetic member and preference at 0043.
    const handle = createFileDb(dbPath, { skipMigrations: true })
    const seeded = await seedOwner(handle.db, { now })
    const member = await seedMember(handle.db, {
      now,
      role: "member",
      workspaceId: seeded.workspaceId,
    })
    await setNotificationPreference(handle.db, member.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    const before = await handle.db
      .select()
      .from(userPreference)
      .where(eq(userPreference.key, notificationPreferenceKey("commented")))
    expect(before).toHaveLength(1)
    handle.close()

    const after = createClient({ url: `file:${dbPath}` })
    // Apply the full journal from the 0043 fixture, including the link migration.
    expect(await applyMigrations(after, defaultMigrationsDir())).toEqual({
      applied: journal.entries.length - 43,
      skipped: 43,
    })
    const tables = await after.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'telegram_connection'",
    )
    expect(tables.rows).toHaveLength(1)
    const kept = await after.execute({
      args: [notificationPreferenceKey("commented"), member.userId],
      sql: "SELECT value FROM user_preference WHERE key = ? AND userId = ?",
    })
    expect(kept.rows).toEqual([{ value: "off" }])
    const integrity = await after.execute("PRAGMA integrity_check")
    expect(integrity.rows).toEqual([{ integrity_check: "ok" }])
    const fk = await after.execute("PRAGMA foreign_key_check")
    expect(fk.rows).toHaveLength(0)

    expect(await applyMigrations(after, defaultMigrationsDir())).toEqual({
      applied: 0,
      skipped: journal.entries.length,
    })
    after.close()
  })

  test("0045 on a 0044 link backfills the version, registers an empty queue and replays silently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-0045-"))
    dirs.push(dir)
    const dbPath = join(dir, "cinzel.db")
    const fixtureDir = join(dir, "drizzle-0044")

    // A fixture migrations folder: the real files through 0044 only, so the
    // confirmed link below exists without an authorization version.
    const realDir = join(process.cwd(), "drizzle")
    mkdirSync(join(fixtureDir, "meta"), { recursive: true })
    const journal = JSON.parse(
      readFileSync(join(realDir, "meta", "_journal.json"), "utf8"),
    ) as { entries: { tag: string }[] }
    const through = (tag: string) => tag.slice(0, 4) <= "0044"
    writeFileSync(
      join(fixtureDir, "meta", "_journal.json"),
      JSON.stringify({
        ...journal,
        entries: journal.entries.filter((entry) => through(entry.tag)),
      }),
    )
    for (const name of readdirSync(realDir)) {
      if (name.endsWith(".sql") && through(name.replace(".sql", ""))) {
        writeFileSync(
          join(fixtureDir, name),
          readFileSync(join(realDir, name), "utf8"),
        )
      }
    }
    const client = createClient({ url: `file:${dbPath}` })
    expect(format(await applyMigrations(client, fixtureDir))).toMatch(
      /^applied=44/,
    )

    // A confirmed link and a preference as they stood at 0044.
    const handle = createFileDb(dbPath, { skipMigrations: true })
    const seeded = await seedOwner(handle.db, { now })
    const member = await seedMember(handle.db, {
      now,
      role: "member",
      workspaceId: seeded.workspaceId,
    })
    await setNotificationPreference(handle.db, member.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    const [membership] = await handle.db
      .select({ id: workspaceMembership.id })
      .from(workspaceMembership)
      .where(eq(workspaceMembership.userId, member.userId))
    // Raw statement, not the Drizzle table: at 0044 the column list of
    // this row did not include `authVersion` yet.
    await handle.db.run(sql`insert into telegram_connection (
      chatIdCipher, createdAt, id, membershipId, startCodeDigest,
      startCodeExpiresAt, updatedAt, userId, workspaceId
    ) values (
      'v1.iv.sealed', ${now.getTime()}, 'tc-backfill',
      ${membership?.id ?? ""}, null, null, ${now.getTime()},
      ${member.userId}, ${seeded.workspaceId}
    )`)
    handle.close()
    client.close()

    const after = createClient({ url: `file:${dbPath}` })
    expect(await applyMigrations(after, defaultMigrationsDir())).toEqual({
      applied: journal.entries.length - 44,
      skipped: 44,
    })
    const link = await after.execute(
      "SELECT chatIdCipher, authVersion FROM telegram_connection WHERE id = 'tc-backfill'",
    )
    // The link survives, its cipher untouched, and gains exactly one
    // opaque version (0045's backfill for links 0044 confirmed).
    expect(link.rows).toHaveLength(1)
    expect(String(link.rows[0]?.chatIdCipher)).toBe("v1.iv.sealed")
    expect(String(link.rows[0]?.authVersion)).toMatch(/^[0-9a-f]{32}$/)
    const kept = await after.execute({
      args: [notificationPreferenceKey("commented"), member.userId],
      sql: "SELECT value FROM user_preference WHERE key = ? AND userId = ?",
    })
    expect(kept.rows).toEqual([{ value: "off" }])
    const queue = await after.execute(
      "SELECT count(*) AS n FROM telegram_delivery",
    )
    expect(queue.rows).toEqual([{ n: 0 }])
    const queueIndexes = await after.execute(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'telegram_delivery' ORDER BY name",
    )
    expect(queueIndexes.rows.map((row) => String(row.name))).toEqual([
      "sqlite_autoindex_telegram_delivery_1",
      "telegram_delivery_connection_event_uq",
      "telegram_delivery_due_idx",
      "telegram_delivery_pending_head_idx",
    ])
    expect((await after.execute("PRAGMA integrity_check")).rows).toEqual([
      { integrity_check: "ok" },
    ])
    expect((await after.execute("PRAGMA foreign_key_check")).rows).toEqual([])

    // One time per database: the replay applies nothing.
    expect(await applyMigrations(after, defaultMigrationsDir())).toEqual({
      applied: 0,
      skipped: journal.entries.length,
    })
    after.close()
  })
})

function format(counts: { applied: number; skipped: number }): string {
  return `applied=${counts.applied} skipped=${counts.skipped}`
}

function tagThrough0043(tag: string): boolean {
  return tag.slice(0, 4) <= "0043"
}

describe("confirm lease guard (poll fencing)", () => {
  const POLL_BOT_ID = "7721345678"

  async function seedLease(
    db: ReturnType<typeof createMemoryDb>,
    input: { botId: string; owner: string; leaseUntil: Date },
  ) {
    await db.insert(telegramPollCursor).values({
      botId: input.botId,
      lastProgressAt: now,
      lastUpdateId: 0,
      leaseOwner: input.owner,
      leaseUntil: input.leaseUntil,
    })
  }

  async function leaseUntil(
    db: ReturnType<typeof createMemoryDb>,
    botId: string,
  ): Promise<Date | null | undefined> {
    const [row] = await db
      .select({ leaseUntil: telegramPollCursor.leaseUntil })
      .from(telegramPollCursor)
      .where(eq(telegramPollCursor.botId, botId))
    return row?.leaseUntil
  }

  test("a replaced or expired lease refuses the guarded consume outright", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await seedLease(db, {
      botId: POLL_BOT_ID,
      owner: "op-1",
      leaseUntil: new Date(now.getTime() + 60_000),
    })
    const lease = {
      botId: POLL_BOT_ID,
      owner: "op-1",
      renewMs: 120_000,
    }

    // A different owner took the row: internal fencing signal, no write,
    // no lease touch (the re-arm rides the same guard).
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        lease: { ...lease, owner: "op-ghost" },
        now,
      }),
    ).rejects.toBeInstanceOf(TelegramLeaseLostError)
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "pending",
    })
    expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
      new Date(now.getTime() + 60_000),
    )

    // Strict expiry: the lease's own last instant is already lost, even
    // though the code still has minutes to live.
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        lease,
        now: new Date(now.getTime() + 60_000),
      }),
    ).rejects.toBeInstanceOf(TelegramLeaseLostError)
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "pending",
    })
  })

  test("an expired code under a live lease stays a plain refusal", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await seedLease(db, {
      botId: POLL_BOT_ID,
      owner: "op-1",
      leaseUntil: new Date(now.getTime() + telegramStartCodeTtlMs + 1000),
    })

    // Confirmation attempted exactly at the code's expiry instant, inside a
    // lease alive well past it: the strict expiry answers, not the fencing.
    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        lease: {
          botId: POLL_BOT_ID,
          owner: "op-1",
          renewMs: telegramStartCodeTtlMs,
        },
        now: started.expiresAt,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "pending",
    })
  })

  test("a live lease lets the consume through and re-arms the lease", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await seedLease(db, {
      botId: POLL_BOT_ID,
      owner: "op-1",
      leaseUntil: new Date(now.getTime() + 60_000),
    })

    await expect(
      confirmTelegramConnection(db, {
        authSecret,
        chatId: CHAT_ID,
        code: started.code,
        lease: { botId: POLL_BOT_ID, owner: "op-1", renewMs: 120_000 },
        now,
      }),
    ).resolves.toEqual({
      connectionId: started.connectionId,
      replacedChat: false,
    })
    expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
      state: "connected",
    })
    // The re-arm rode the same atomic batch as the claim.
    expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
      new Date(now.getTime() + 120_000),
    )
  })

  test("a prep delay crossing the expiry is judged at the write, not at entry", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await seedLease(db, {
      botId: POLL_BOT_ID,
      owner: "op-1",
      leaseUntil: new Date(started.expiresAt.getTime() + 60_000),
    })
    // An ordinary preparation delay: the digest round trip takes wall-clock
    // time, and while it waits the clock walks past the code's expiry. The
    // call hands a clock function, not a pre-baked instant, so the guarded
    // write judges the current instant, after the preparation I/O.
    let current = new Date(started.expiresAt.getTime() - 5_000)
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
      const answer = await digest(...args)
      current = new Date(started.expiresAt.getTime() + 1)
      return answer
    })
    try {
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId: CHAT_ID,
          code: started.code,
          lease: { botId: POLL_BOT_ID, owner: "op-1", renewMs: 120_000 },
          now: () => current,
        }),
      ).rejects.toBeInstanceOf(ValidationError)
      // The row is untouched and stays pending for a fresh start.
      expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
        state: "pending",
      })
      // The lease was alive at the write instant, so this refusal names the
      // code, not the fencing — and the batch's re-arm derives from the same
      // post-preparation sample the claim was judged against: expiry + 1 ms,
      // not the pre-delay instant of the call.
      expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
        new Date(started.expiresAt.getTime() + 1 + 120_000),
      )
    } finally {
      vi.restoreAllMocks()
    }
  })

  test("a caller-pinned instant confirms unchanged across the same delay", async () => {
    const db = createMemoryDb()
    const { actor } = await seedOwner(db, { now })
    const started = await startTelegramConnection(db, actor, { now })
    await seedLease(db, {
      botId: POLL_BOT_ID,
      owner: "op-1",
      leaseUntil: new Date(started.expiresAt.getTime() + 60_000),
    })
    // The preparation is just as slow and the clock just as eager to walk
    // past the expiry — but this caller pinned its own instant, so that
    // instant is exactly what the write judges, before and after every step:
    // no re-sampling, no wall clock, the fixed-date API unchanged.
    const pinned = new Date(started.expiresAt.getTime() - 5_000)
    let current = pinned
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...args) => {
      const answer = await digest(...args)
      current = new Date(started.expiresAt.getTime() + 1)
      return answer
    })
    try {
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId: CHAT_ID,
          code: started.code,
          lease: { botId: POLL_BOT_ID, owner: "op-1", renewMs: 120_000 },
          now: pinned,
        }),
      ).resolves.toEqual({
        connectionId: started.connectionId,
        replacedChat: false,
      })
      // The preparation did walk past the expiry — and the link still
      // connected: the pinned instant, not the clock, governed the write.
      expect(current.getTime()).toBeGreaterThan(started.expiresAt.getTime())
      expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
        state: "connected",
      })
      expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
        new Date(pinned.getTime() + 120_000),
      )
    } finally {
      vi.restoreAllMocks()
    }
  })

  test("a renewal fault rolls the claim back on libSQL, and the retry confirms once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-0046-batch-"))
    const client = createClient({ url: `file:${join(dir, "cinzel.db")}` })
    try {
      const journal = JSON.parse(
        readFileSync(
          join(process.cwd(), "drizzle", "meta", "_journal.json"),
          "utf8",
        ),
      ) as { entries: { tag: string }[] }
      expect(await applyMigrations(client, defaultMigrationsDir())).toEqual({
        applied: journal.entries.length,
        skipped: 0,
      })
      // The provider shape the product runs on: an async libSQL client over
      // a file, so runAtomic goes through the driver's one-transaction batch.
      const db = drizzle(client, { schema })
      const { actor } = await seedOwner(db, { now })
      const started = await startTelegramConnection(db, actor, { now })
      await seedLease(db, {
        botId: POLL_BOT_ID,
        owner: "op-1",
        leaseUntil: new Date(now.getTime() + 60_000),
      })
      // The batch's second statement faults on this fixture database: the
      // claim it races with is the first write, and the batch must take it
      // back with the fault.
      await db.run(
        sql`CREATE TRIGGER fail_renewal BEFORE UPDATE OF leaseUntil ON telegram_poll_cursor BEGIN SELECT RAISE(ABORT, 'forced renewal fault'); END`,
      )
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId: CHAT_ID,
          code: started.code,
          lease: { botId: POLL_BOT_ID, owner: "op-1", renewMs: 120_000 },
          now,
        }),
      ).rejects.toThrow()
      // The link stayed exactly as it was: pending, without a cipher, the
      // digest and expiry in place, no authorization version issued…
      expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
        state: "pending",
      })
      const [link] = await db.select().from(telegramConnection)
      expect(link.chatIdCipher).toBeNull()
      expect(link.authVersion).toBeNull()
      expect(link.startCodeDigest).not.toBeNull()
      expect(link.startCodeExpiresAt).toEqual(started.expiresAt)
      // …and the cursor kept its position and its un-renewed lease.
      expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
        new Date(now.getTime() + 60_000),
      )
      const [cursor] = await db
        .select({ lastUpdateId: telegramPollCursor.lastUpdateId })
        .from(telegramPollCursor)
      expect(cursor).toEqual({ lastUpdateId: 0 })

      // The retry converges once: one confirmation, one re-arm.
      await db.run(sql`DROP TRIGGER fail_renewal`)
      await expect(
        confirmTelegramConnection(db, {
          authSecret,
          chatId: CHAT_ID,
          code: started.code,
          lease: { botId: POLL_BOT_ID, owner: "op-1", renewMs: 120_000 },
          now,
        }),
      ).resolves.toEqual({
        connectionId: started.connectionId,
        replacedChat: false,
      })
      expect(await getTelegramConnectionStatus(db, actor)).toMatchObject({
        state: "connected",
      })
      const [after] = await db
        .select({
          authVersion: telegramConnection.authVersion,
          chatIdCipher: telegramConnection.chatIdCipher,
        })
        .from(telegramConnection)
      expect(after.chatIdCipher).not.toBeNull()
      expect(String(after.authVersion)).toMatch(/^[0-9a-f]{32}$/)
      expect(await leaseUntil(db, POLL_BOT_ID)).toEqual(
        new Date(now.getTime() + 120_000),
      )
    } finally {
      client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
