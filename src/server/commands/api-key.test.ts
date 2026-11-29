import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  AGENT_API_KEY_CONFIG_ID,
  AGENT_API_KEY_PREFIX,
} from "@/server/auth/api-key-config"
import { generateId } from "@/server/db/id"
import {
  apiKeyAuditEvent,
  apikey,
  workspaceMembership,
} from "@/server/db/schema"
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@/server/errors"
import {
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import {
  type ApiKeyIssuer,
  createApiKeyFor,
  issueApiKeyFromKey,
  listApiKeyAuditEventsFor,
  listApiKeysFor,
  revokeApiKeyFor,
} from "./api-key"
import type { AppDatabase } from "./types"
import { createWorkspaceWithOwner } from "./workspace"

const NOW = new Date("2026-09-21T12:00:00.000Z")

/**
 * Stand-in for `createAuth(env).api` that persists what the plugin would:
 * the row keeps a hash, the starting characters and JSON metadata; the clear
 * key only travels in the return value. The workers suite exercises the real
 * plugin against D1.
 */
function fakeIssuer(
  db: AppDatabase,
  now = NOW,
  /** Runs inside the issuer seam, right before the key row is inserted. */
  before?: () => Promise<void>,
  /**
   * Runs inside the issuer seam, right after the key row is inserted and
   * before the issuer returns: the window between the child's persistence
   * and the command's post-create checks.
   */
  after?: (rowId: string) => Promise<void>,
) {
  const calls: Array<
    Parameters<ApiKeyIssuer["api"]["createApiKey"]>[0]["body"]
  > = []
  const issuer: ApiKeyIssuer = {
    api: {
      async createApiKey({ body }) {
        if (before) await before()
        calls.push(body)
        const id = generateId()
        const key = `${AGENT_API_KEY_PREFIX}${id}${generateId()}`
        const expiresAt = new Date(now.getTime() + body.expiresIn * 1000)
        await db.insert(apikey).values({
          configId: body.configId,
          createdAt: now,
          enabled: true,
          expiresAt,
          id,
          key: `hash:${id}`,
          metadata: JSON.stringify(body.metadata),
          name: body.name,
          permissions: JSON.stringify(body.permissions),
          prefix: AGENT_API_KEY_PREFIX,
          referenceId: body.userId,
          requestCount: 0,
          start: key.slice(0, 14),
          updatedAt: now,
        })
        if (after) await after(id)
        return {
          createdAt: now,
          expiresAt,
          id,
          key,
          name: body.name,
          start: key.slice(0, 14),
        }
      },
    },
  }
  return { calls, issuer }
}

describe("api key commands", () => {
  test("issues a workspace-bound key with normalized name, scopes and expiry", async () => {
    const db = createMemoryDb()
    const { userId, workspaceId } = await seedOwner(db)
    const { calls, issuer } = fakeIssuer(db)

    const created = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "  Claude Code  ",
      scopes: ["issues:write", "issues:read", "issues:write"],
      userId,
      workspaceId,
    })

    expect(created.key.startsWith(AGENT_API_KEY_PREFIX)).toBe(true)
    expect(created.scopes).toEqual(["issues:read", "issues:write"])
    expect(created.workspaceId).toBe(workspaceId)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      configId: "agent",
      expiresIn: 30 * 24 * 60 * 60,
      metadata: { workspaceId },
      name: "Claude Code",
      permissions: { issues: ["read", "write"] },
      userId,
    })
  })

  test.each([
    ["empty name", { name: "   " }, "errors.apiKey.nameRequired"],
    ["long name", { name: "x".repeat(81) }, "errors.apiKey.nameTooLong"],
    ["zero days", { expiresInDays: 0 }, "errors.apiKey.expiryInvalid"],
    ["366 days", { expiresInDays: 366 }, "errors.apiKey.expiryInvalid"],
    ["fraction", { expiresInDays: 1.5 }, "errors.apiKey.expiryInvalid"],
    ["no scopes", { scopes: [] }, "errors.apiKey.scopesRequired"],
    [
      "unknown scopes only",
      { scopes: ["issues:delete", "workspace:admin"] },
      "errors.apiKey.scopesRequired",
    ],
    ["no workspace", { workspaceId: "" }, "errors.apiKey.workspaceRequired"],
  ])("rejects %s before touching the issuer", async (_, override, key) => {
    const db = createMemoryDb()
    const { userId, workspaceId } = await seedOwner(db)
    const { calls, issuer } = fakeIssuer(db)

    await expect(
      createApiKeyFor(db, issuer, {
        expiresInDays: 30,
        name: "Agent",
        scopes: ["issues:read"],
        userId,
        workspaceId,
        ...override,
      }),
    ).rejects.toMatchObject({ key })
    expect(calls).toHaveLength(0)
    await expect(
      createApiKeyFor(db, issuer, {
        expiresInDays: 30,
        name: "Agent",
        scopes: ["issues:read"],
        userId,
        workspaceId,
        ...override,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("refuses to bind a key to a workspace the issuer is not a member of", async () => {
    // Mutation captured: dropping `requireActor` would let any user mint a
    // key for any workspace id they can guess.
    const db = createMemoryDb()
    const { workspaceId } = await seedOwner(db)
    const outsider = await seedOutsider(db)
    const { calls, issuer } = fakeIssuer(db)

    await expect(
      createApiKeyFor(db, issuer, {
        expiresInDays: 30,
        name: "Agent",
        scopes: ["issues:read"],
        userId: outsider.userId,
        workspaceId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(calls).toHaveLength(0)
  })

  test("lists only the owner's enabled keys, newest first, without the key", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const { issuer } = fakeIssuer(db)

    const first = await createApiKeyFor(db, fakeIssuer(db, NOW).issuer, {
      expiresInDays: 30,
      name: "First",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    const later = new Date(NOW.getTime() + 60_000)
    const second = await createApiKeyFor(db, fakeIssuer(db, later).issuer, {
      expiresInDays: 1,
      name: "Second",
      scopes: ["workspace:read", "issues:write"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Foreign",
      scopes: ["issues:read"],
      userId: other.userId,
      workspaceId: other.workspaceId,
    })
    await revokeApiKeyFor(db, { keyId: first.id, userId: owner.userId })

    const listed = await listApiKeysFor(db, owner.userId, later)
    expect(listed.map((row) => row.id)).toEqual([second.id])
    expect(listed[0]).toMatchObject({
      name: "Second",
      scopes: ["workspace:read", "issues:write"],
      start: second.start,
      status: "active",
      workspaceId: owner.workspaceId,
    })
    expect(listed[0]).not.toHaveProperty("key")

    const afterExpiry = new Date(later.getTime() + 2 * 24 * 60 * 60 * 1000)
    const expired = await listApiKeysFor(db, owner.userId, afterExpiry)
    expect(expired[0]?.status).toBe("expired")
  })

  test("stores projects:write only when the key is issued with it", async () => {
    // Mutation captured: copying every catalog scope onto an existing
    // `{ issues: ["write"] }` row would let old issue keys create projects.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { calls, issuer } = fakeIssuer(db)

    const created = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Projects",
      scopes: ["projects:write", "issues:write"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    expect(created.scopes).toEqual(["issues:write", "projects:write"])
    expect(calls[0]?.permissions).toEqual({
      issues: ["write"],
      projects: ["write"],
    })

    const legacyId = generateId()
    await db.insert(apikey).values({
      configId: AGENT_API_KEY_CONFIG_ID,
      createdAt: NOW,
      enabled: true,
      expiresAt: new Date(NOW.getTime() + 86_400_000),
      id: legacyId,
      key: `hash:${legacyId}`,
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      name: "Legacy issues",
      permissions: JSON.stringify({ issues: ["write"] }),
      prefix: AGENT_API_KEY_PREFIX,
      referenceId: owner.userId,
      requestCount: 0,
      start: "tsk_agent_old",
      updatedAt: NOW,
    })
    const listed = await listApiKeysFor(db, owner.userId, NOW)
    expect(listed.find((row) => row.id === legacyId)?.scopes).toEqual([
      "issues:write",
    ])
  })

  test("revokes only the caller's key and keeps the row for history", async () => {
    // Mutation captured: removing `referenceId` from the WHERE lets a user
    // revoke someone else's key by id.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOutsider(db)
    const { issuer } = fakeIssuer(db)
    const created = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Agent",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    expect(
      await db
        .select()
        .from(apiKeyAuditEvent)
        .where(eq(apiKeyAuditEvent.keyId, created.id)),
    ).toMatchObject([
      {
        action: "created",
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      },
    ])
    await expect(
      revokeApiKeyFor(db, { keyId: created.id, userId: outsider.userId }),
    ).rejects.toBeInstanceOf(NotFoundError)

    await expect(
      revokeApiKeyFor(db, { keyId: created.id, userId: owner.userId }),
    ).resolves.toEqual({ id: created.id })
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, created.id),
    })
    expect(row?.enabled).toBe(false)
    expect(
      await db
        .select()
        .from(apiKeyAuditEvent)
        .where(eq(apiKeyAuditEvent.keyId, created.id))
        .orderBy(apiKeyAuditEvent.action),
    ).toMatchObject([
      {
        action: "created",
        keyId: created.id,
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      },
      {
        action: "revoked",
        keyId: created.id,
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      },
    ])
    const audit = await listApiKeyAuditEventsFor(db, owner.actor)
    expect(audit.items).toHaveLength(2)
    expect(audit.items.map(({ action, keyId }) => ({ action, keyId }))).toEqual(
      expect.arrayContaining([
        { action: "created", keyId: created.id },
        { action: "revoked", keyId: created.id },
      ]),
    )
    expect(audit.items[0]).not.toHaveProperty("key")
    expect(audit.items[0]).not.toHaveProperty("hash")
    expect(audit.items[0]).not.toHaveProperty("prefix")
    expect(audit.items[0]).not.toHaveProperty("name")
    expect(audit.items[0]).not.toHaveProperty("scopes")
    expect(audit.items[0]).not.toHaveProperty("metadata")

    // Revoking again answers the same `{ id }`: idempotent, no second write.
    await expect(
      revokeApiKeyFor(db, { keyId: created.id, userId: owner.userId }),
    ).resolves.toEqual({ id: created.id })
  })

  test("revoking an already revoked key succeeds without a second write", async () => {
    // Mutation captured: dropping the owner or config filter from the
    // already-revoked lookup answers `{ id }` for a foreign key; re-running
    // the update on a revoked row moves `updatedAt`.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOutsider(db)
    const { issuer } = fakeIssuer(db)
    const created = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Agent",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    const revokedAt = new Date(NOW.getTime() + 1_000)
    await revokeApiKeyFor(db, {
      keyId: created.id,
      now: revokedAt,
      userId: owner.userId,
    })

    await expect(
      revokeApiKeyFor(db, {
        keyId: created.id,
        now: new Date(NOW.getTime() + 2_000),
        userId: owner.userId,
      }),
    ).resolves.toEqual({ id: created.id })
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, created.id),
    })
    expect(row?.enabled).toBe(false)
    expect(row?.updatedAt).toEqual(revokedAt)
    expect(
      (
        await db
          .select({ action: apiKeyAuditEvent.action })
          .from(apiKeyAuditEvent)
          .where(eq(apiKeyAuditEvent.keyId, created.id))
      )
        .map((event) => event.action)
        .sort(),
    ).toEqual(["created", "revoked"])

    // A revoked key of another user, or under another config, stays unknown.
    await expect(
      revokeApiKeyFor(db, { keyId: created.id, userId: outsider.userId }),
    ).rejects.toMatchObject({ key: "errors.apiKey.notFound" })
    const otherConfigId = generateId()
    await db.insert(apikey).values({
      configId: "default",
      createdAt: NOW,
      enabled: false,
      id: otherConfigId,
      key: `hash:${otherConfigId}`,
      referenceId: owner.userId,
      updatedAt: NOW,
    })
    await expect(
      revokeApiKeyFor(db, { keyId: otherConfigId, userId: owner.userId }),
    ).rejects.toMatchObject({ key: "errors.apiKey.notFound" })
    await expect(
      revokeApiKeyFor(db, { keyId: generateId(), userId: owner.userId }),
    ).rejects.toMatchObject({ key: "errors.apiKey.notFound" })
  })

  test("lists only this owner's events inside the active workspace", async () => {
    // Mutation captured: removing either owner/workspace scope or current membership exposes private audit rows.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const otherWorkspace = await seedOwner(db)
    const createdAt = new Date("2026-09-28T10:00:00.000Z")
    await db.insert(apiKeyAuditEvent).values([
      {
        action: "created",
        createdAt,
        id: "private-owner-event",
        keyId: "private-key",
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      },
      {
        action: "revoked",
        createdAt,
        id: "cross-workspace-event",
        keyId: "private-key",
        ownerUserId: owner.userId,
        workspaceId: otherWorkspace.workspaceId,
      },
    ])

    const own = await listApiKeyAuditEventsFor(db, owner.actor)
    expect(own.items).toEqual([
      {
        action: "created",
        createdAt,
        id: "private-owner-event",
        keyId: "private-key",
      },
    ])
    expect(own.nextCursor).toBeNull()
    expect(await listApiKeyAuditEventsFor(db, admin.actor)).toEqual({
      items: [],
      nextCursor: null,
    })
    expect(
      await listApiKeyAuditEventsFor(db, {
        ...owner.actor,
        workspaceId: otherWorkspace.workspaceId,
      }),
    ).toEqual({ items: [], nextCursor: null })

    await db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, owner.userId),
          eq(workspaceMembership.workspaceId, owner.workspaceId),
        ),
      )
    expect(await listApiKeyAuditEventsFor(db, owner.actor)).toEqual({
      items: [],
      nextCursor: null,
    })
  })

  test("uses a stable descending keyset cursor when timestamps tie", async () => {
    // Mutation captured: removing the id tie-breaker repeats or skips rows between pages sharing one timestamp.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const createdAt = new Date("2026-09-28T10:00:00.000Z")
    await db.insert(apiKeyAuditEvent).values(
      ["event-c", "event-b", "event-a"].map((id) => ({
        action: "created" as const,
        createdAt,
        id,
        keyId: `key-${id}`,
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      })),
    )

    const first = await listApiKeyAuditEventsFor(db, owner.actor, { limit: 2 })
    expect(first.items.map((item) => item.id)).toEqual(["event-c", "event-b"])
    expect(first.nextCursor).not.toBeNull()
    const second = await listApiKeyAuditEventsFor(db, owner.actor, {
      cursor: first.nextCursor,
      limit: 2,
    })
    expect(second.items.map((item) => item.id)).toEqual(["event-a"])
    expect(second.nextCursor).toBeNull()
  })

  test("keeps the next page stable when a newer audit event arrives", async () => {
    // Mutation captured: offset pagination would shift page two after a newer event is appended.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const createdAt = new Date("2026-09-28T10:00:00.000Z")
    await db.insert(apiKeyAuditEvent).values(
      ["event-c", "event-b", "event-a"].map((id) => ({
        action: "created" as const,
        createdAt,
        id,
        keyId: `key-${id}`,
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      })),
    )

    const first = await listApiKeyAuditEventsFor(db, owner.actor, { limit: 2 })
    await db.insert(apiKeyAuditEvent).values({
      action: "revoked",
      createdAt: new Date(createdAt.getTime() + 1),
      id: "event-newer",
      keyId: "key-newer",
      ownerUserId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    const second = await listApiKeyAuditEventsFor(db, owner.actor, {
      cursor: first.nextCursor,
      limit: 2,
    })
    expect(second.items.map((item) => item.id)).toEqual(["event-a"])
    expect(second.items.some((item) => item.id === "event-newer")).toBe(false)
  })

  test("defaults to 50 events and caps the requested page at 100", async () => {
    // Mutation captured: changing either default or maximum page size violates the observable page lengths.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const createdAt = new Date("2026-09-28T10:00:00.000Z")
    await db.insert(apiKeyAuditEvent).values(
      Array.from({ length: 101 }, (_, index) => ({
        action: "created" as const,
        createdAt,
        id: `event-${String(index).padStart(3, "0")}`,
        keyId: `key-${index}`,
        ownerUserId: owner.userId,
        workspaceId: owner.workspaceId,
      })),
    )

    expect(
      (await listApiKeyAuditEventsFor(db, owner.actor)).items,
    ).toHaveLength(50)
    expect(
      (await listApiKeyAuditEventsFor(db, owner.actor, { limit: 500 })).items,
    ).toHaveLength(100)
  })

  test.each(["not-base64", "", "MA==", "MTIzOg", "bm90LWEtdGltZXN0YW1w"])(
    "rejects malformed audit cursor %j",
    async (cursor) => {
      const db = createMemoryDb()
      const owner = await seedOwner(db)
      await expect(
        listApiKeyAuditEventsFor(db, owner.actor, { cursor }),
      ).rejects.toMatchObject({ key: "errors.common.unknown" })
    },
  )
})

/**
 * `issueApiKeyFromKey`: the accountable-agent path (M7). The caller is the
 * key that makes the call, so the child can never hold more power than the
 * caller, never hold the minting scopes, and never outlive the caller.
 */
describe("issueApiKeyFromKey", () => {
  const DAY = 24 * 60 * 60 * 1000

  async function callerKey(
    db: AppDatabase,
    owner: Awaited<ReturnType<typeof seedOwner>>,
    scopes: string[] = ["issues:read", "issues:write"],
    expiresInDays = 30,
  ) {
    const { issuer } = fakeIssuer(db)
    return createApiKeyFor(db, issuer, {
      expiresInDays,
      name: "Caller",
      scopes,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
  }

  test("refuses scopes the caller key lacks and the protected minting scopes", async () => {
    // Mutation captured: dropping the caller-scopes check or the protected
    // list lets a child mint keys or create workspaces.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const caller = await callerKey(db, owner)

    await expect(
      issueApiKeyFromKey(db, fakeIssuer(db).issuer, {
        callerKeyId: caller.id,
        callerScopes: ["issues:read", "issues:write"],
        expiresInDays: 10,
        name: "Child",
        now: NOW,
        scopes: ["issues:read", "projects:write"],
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      key: "errors.apiKey.scopeEscalation",
    })

    const minting = await callerKey(db, owner, [
      "issues:read",
      "api_keys:read",
      "api_keys:write",
      "workspaces:write",
    ])
    for (const scope of ["api_keys:write", "workspaces:write"]) {
      await expect(
        issueApiKeyFromKey(db, fakeIssuer(db).issuer, {
          callerKeyId: minting.id,
          callerScopes: [
            "issues:read",
            "api_keys:read",
            "api_keys:write",
            "workspaces:write",
          ],
          expiresInDays: 10,
          name: "Child",
          now: NOW,
          scopes: [scope],
          userId: owner.userId,
        }),
      ).rejects.toMatchObject({ key: "errors.apiKey.scopeEscalation" })
    }

    // A non-protected scope the caller holds passes the gate.
    const child = await issueApiKeyFromKey(db, fakeIssuer(db).issuer, {
      callerKeyId: minting.id,
      callerScopes: [
        "issues:read",
        "api_keys:read",
        "api_keys:write",
        "workspaces:write",
      ],
      expiresInDays: 10,
      name: "Child",
      now: NOW,
      scopes: ["api_keys:read"],
      userId: owner.userId,
    })
    expect(child.scopes).toEqual(["api_keys:read"])
    // The refusals created nothing: caller + minting + child.
    expect(await db.select().from(apikey)).toHaveLength(3)
  })

  test("refuses expiry beyond the caller key's remaining validity, capped at 365 without expiry", async () => {
    // Mutation captured: rounding up, or measuring against createdAt instead
    // of expiresAt, lets the child outlive the caller.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const caller = await callerKey(db, owner, ["issues:read"], 30)
    const issuer = fakeIssuer(db).issuer

    const allowed = await issueApiKeyFromKey(db, issuer, {
      callerKeyId: caller.id,
      callerScopes: ["issues:read"],
      expiresInDays: 30,
      name: "Child",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
    })
    expect(allowed.expiresAt).toEqual(new Date(NOW.getTime() + 30 * DAY))

    await expect(
      issueApiKeyFromKey(db, issuer, {
        callerKeyId: caller.id,
        callerScopes: ["issues:read"],
        expiresInDays: 31,
        name: "Child",
        now: NOW,
        scopes: ["issues:read"],
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION",
      key: "errors.apiKey.expiryBeyondIssuer",
    })

    // A caller key without expiry caps the child at the 365-day maximum:
    // 366 is refused here (beyond issuer), before expiryInvalid would hit.
    const openId = generateId()
    await db.insert(apikey).values({
      configId: AGENT_API_KEY_CONFIG_ID,
      createdAt: NOW,
      enabled: true,
      expiresAt: null,
      id: openId,
      key: `hash:${openId}`,
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      name: "Open",
      permissions: JSON.stringify({ issues: ["read"] }),
      prefix: AGENT_API_KEY_PREFIX,
      referenceId: owner.userId,
      requestCount: 0,
      start: `tsk_agent_${openId.slice(0, 6)}`,
      updatedAt: NOW,
    })
    expect(
      issueApiKeyFromKey(db, issuer, {
        callerKeyId: openId,
        callerScopes: ["issues:read"],
        expiresInDays: 365,
        name: "Child",
        now: NOW,
        scopes: ["issues:read"],
        userId: owner.userId,
      }),
    ).resolves.toBeDefined()
    await expect(
      issueApiKeyFromKey(db, issuer, {
        callerKeyId: openId,
        callerScopes: ["issues:read"],
        expiresInDays: 366,
        name: "Child",
        now: NOW,
        scopes: ["issues:read"],
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.apiKey.expiryBeyondIssuer" })
  })

  test("refuses a revoked, expired, unknown or foreign caller key with 401", async () => {
    // Mutation captured: trusting `callerScopes` alone (no row check) lets a
    // dead key keep minting.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOutsider(db)
    const issuer = fakeIssuer(db).issuer
    const caller = await callerKey(db, owner, ["issues:read"])

    const base = {
      callerScopes: ["issues:read"],
      expiresInDays: 5,
      name: "Child",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
    }
    // Revoked mid-flight.
    await revokeApiKeyFor(db, {
      keyId: caller.id,
      now: NOW,
      userId: owner.userId,
    })
    await expect(
      issueApiKeyFromKey(db, issuer, { callerKeyId: caller.id, ...base }),
    ).rejects.toBeInstanceOf(UnauthorizedError)
    await expect(
      issueApiKeyFromKey(db, issuer, { callerKeyId: caller.id, ...base }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
    // Expired (the row exists and is enabled).
    const expiredId = generateId()
    await db.insert(apikey).values({
      configId: AGENT_API_KEY_CONFIG_ID,
      createdAt: new Date(NOW.getTime() - 61 * DAY),
      enabled: true,
      expiresAt: new Date(NOW.getTime() - DAY),
      id: expiredId,
      key: `hash:${expiredId}`,
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      name: "Expired",
      permissions: JSON.stringify({ issues: ["read"] }),
      prefix: AGENT_API_KEY_PREFIX,
      referenceId: owner.userId,
      requestCount: 0,
      start: `tsk_agent_${expiredId.slice(0, 6)}`,
      updatedAt: NOW,
    })
    await expect(
      issueApiKeyFromKey(db, issuer, { callerKeyId: expiredId, ...base }),
    ).rejects.toMatchObject({ key: "errors.common.unauthorized" })
    // Unknown id.
    await expect(
      issueApiKeyFromKey(db, issuer, { callerKeyId: "missing-key", ...base }),
    ).rejects.toMatchObject({ key: "errors.common.unauthorized" })
    // Foreign id: the row exists but belongs to another user.
    const home = await createWorkspaceWithOwner(db, {
      userId: outsider.userId,
      workspaceName: "Home",
    })
    const foreign = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Foreign",
      scopes: ["issues:read"],
      userId: outsider.userId,
      workspaceId: home.workspaceId,
    })
    await expect(
      issueApiKeyFromKey(db, issuer, { callerKeyId: foreign.id, ...base }),
    ).rejects.toMatchObject({ key: "errors.common.unauthorized" })
  })

  test("refuses the issuance when the parent is revoked while the issuer persists the child", async () => {
    // Mutation captured: dropping the post-insert parent re-check leaves the
    // escaped child enabled with its secret returned (review F1).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const caller = await createApiKeyFor(db, fakeIssuer(db).issuer, {
      expiresInDays: 30,
      name: "Caller",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })

    const input = {
      callerKeyId: caller.id,
      callerScopes: ["issues:read"],
      expiresInDays: 5,
      name: "Child",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
    }
    let release!: () => void
    const waiting = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const enteredSignal = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = fakeIssuer(db, NOW, async () => {
      entered()
      await waiting
    }).issuer

    const pending = issueApiKeyFromKey(db, barrier, input)
    await enteredSignal
    await revokeApiKeyFor(db, {
      keyId: caller.id,
      now: NOW,
      userId: owner.userId,
    })
    release()

    await expect(pending).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
    // The child row exists but is disabled: it never became usable, and the
    // secret never left the server (the promise rejected, not resolved).
    const rows = await db.select().from(apikey)
    const child = rows.find((row) => row.name === "Child")
    expect(child).toBeDefined()
    if (child === undefined) {
      throw new Error("test fixture: the child row is missing")
    }
    expect(child.enabled).toBe(false)
    // The disable left the audit trail the revoke path records.
    const audit = await db
      .select()
      .from(apiKeyAuditEvent)
      .where(eq(apiKeyAuditEvent.keyId, child.id))
    expect(audit.map((row) => row.action).sort()).toEqual([
      "created",
      "revoked",
    ])

    // Control: with a parent that stays valid the same issuance succeeds
    // and the child is usable (a fresh parent key; the first one was
    // revoked mid-flight).
    const validParent = await createApiKeyFor(db, fakeIssuer(db).issuer, {
      expiresInDays: 30,
      name: "Caller2",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    const ok = await issueApiKeyFromKey(db, fakeIssuer(db).issuer, {
      ...input,
      callerKeyId: validParent.id,
      name: "Child2",
    })
    expect(typeof ok.key).toBe("string")
    const okRow = await db.query.apikey.findFirst({
      where: eq(apikey.id, ok.id),
    })
    expect(okRow?.enabled).toBe(true)
  })

  test("clamps the child's persisted expiry to the parent's absolute deadline", async () => {
    // Mutation captured: forwarding the duration without clamping to
    // parent.expiresAt lets the child outlive the parent by the clock skew
    // between the check and the insert (review F2).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const caller = await createApiKeyFor(db, fakeIssuer(db).issuer, {
      expiresInDays: 30,
      name: "Caller",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    expect(caller.expiresAt).toEqual(new Date(NOW.getTime() + 30 * DAY))

    const input = {
      callerKeyId: caller.id,
      callerScopes: ["issues:read"],
      name: "Child",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
    }
    // The issuer's clock is 1s ahead of the command's `now`: at the exact
    // 30-day boundary the unclamped child would expire 1s after the parent.
    const skewed = await issueApiKeyFromKey(
      db,
      fakeIssuer(db, new Date(NOW.getTime() + 1000)).issuer,
      { ...input, expiresInDays: 30 },
    )
    expect(skewed.expiresAt).toEqual(caller.expiresAt)
    const skewedRow = await db.query.apikey.findFirst({
      where: eq(apikey.id, skewed.id),
    })
    expect(skewedRow?.expiresAt).toEqual(caller.expiresAt)

    // Control: a shorter request stays exactly where the issuer put it.
    const within = await issueApiKeyFromKey(db, fakeIssuer(db).issuer, {
      ...input,
      expiresInDays: 29,
    })
    expect(within.expiresAt).toEqual(new Date(NOW.getTime() + 29 * DAY))
  })

  test("revokes the child and refuses with 401 when the clamp matches no row", async () => {
    // Hardening captured: returning `clamped?.expiresAt ?? caller.expiresAt`
    // would claim the parent's deadline even though the persisted row keeps
    // a different expiry (re-review P3, finding 1).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const caller = await createApiKeyFor(db, fakeIssuer(db).issuer, {
      expiresInDays: 30,
      name: "Caller",
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    // Drift the child's persisted expiry through the test seam right after
    // the insert, so the conditional clamp matches no row. The issuer's
    // clock is 1s ahead of the command's `now`, which is what sends the
    // command into the clamp branch at all (child above the parent's
    // deadline).
    const drifted = new Date(NOW.getTime() + 40 * DAY)
    const { issuer } = fakeIssuer(
      db,
      new Date(NOW.getTime() + 1000),
      undefined,
      async (rowId) => {
        await db
          .update(apikey)
          .set({ expiresAt: drifted })
          .where(eq(apikey.id, rowId))
      },
    )

    const pending = issueApiKeyFromKey(db, issuer, {
      callerKeyId: caller.id,
      callerScopes: ["issues:read"],
      expiresInDays: 30,
      name: "Child",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
    })
    // The promise rejects, so the secret never leaves the server.
    await expect(pending).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
    const rows = await db.select().from(apikey)
    const child = rows.find((row) => row.name === "Child")
    expect(child).toBeDefined()
    if (child === undefined) {
      throw new Error("test fixture: the child row is missing")
    }
    expect(child.enabled).toBe(false)
    const audit = await db
      .select()
      .from(apiKeyAuditEvent)
      .where(eq(apiKeyAuditEvent.keyId, child.id))
    expect(audit.map((row) => row.action).sort()).toEqual([
      "created",
      "revoked",
    ])
  })

  test("issues through createApiKeyFor with the caller's workspace by default and another workspace the user belongs to", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issuer = fakeIssuer(db).issuer
    const caller = await callerKey(db, owner, ["issues:read", "issues:write"])

    // Default workspace is the caller key's workspace; the child gets
    // exactly the requested scopes, catalog-ordered.
    const child = await issueApiKeyFromKey(db, issuer, {
      callerKeyId: caller.id,
      callerScopes: ["issues:read", "issues:write"],
      expiresInDays: 10,
      name: "Child",
      now: NOW,
      scopes: ["issues:write", "issues:read"],
      userId: owner.userId,
    })
    expect(child.workspaceId).toBe(owner.workspaceId)
    expect(child.scopes).toEqual(["issues:read", "issues:write"])
    expect(child.expiresAt).toEqual(new Date(NOW.getTime() + 10 * DAY))
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, child.id),
    })
    expect(row?.permissions).toBe(JSON.stringify({ issues: ["read", "write"] }))

    // Another workspace the user belongs to (owner there).
    const second = await createWorkspaceWithOwner(db, {
      userId: owner.userId,
      workspaceName: "Second",
    })
    const child2 = await issueApiKeyFromKey(db, issuer, {
      callerKeyId: caller.id,
      callerScopes: ["issues:read", "issues:write"],
      expiresInDays: 5,
      name: "Child2",
      now: NOW,
      scopes: ["issues:read"],
      userId: owner.userId,
      workspaceId: second.workspaceId,
    })
    expect(child2.workspaceId).toBe(second.workspaceId)

    // A workspace the user is not a member of: requireActor's NOT_FOUND,
    // nothing created.
    const outside = await seedOwner(db)
    await expect(
      issueApiKeyFromKey(db, issuer, {
        callerKeyId: caller.id,
        callerScopes: ["issues:read", "issues:write"],
        expiresInDays: 5,
        name: "Child3",
        now: NOW,
        scopes: ["issues:read"],
        userId: owner.userId,
        workspaceId: outside.workspaceId,
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.workspace.notFound",
    })
    const owned = await db
      .select()
      .from(apikey)
      .where(eq(apikey.referenceId, owner.userId))
    expect(owned).toHaveLength(3) // caller, child, child2
    expect(
      owned.some(
        (row) =>
          row.id === outside.workspaceId ||
          row.metadata?.includes(outside.workspaceId),
      ),
    ).toBe(false)
  })
})
