import { and, eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { API_SCOPES, type ApiScope } from "@/server/api-scopes"
import { AGENT_API_KEY_PREFIX } from "@/server/auth/api-key-config"
import type { WorkspaceActor } from "@/server/commands/actor"
import { type ApiKeyIssuer, createApiKeyFor } from "@/server/commands/api-key"
import type { AppDatabase } from "@/server/commands/types"
import { generateId } from "@/server/db/id"
import { apiKeyAuditEvent, apikey } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

const NOW = new Date("2026-10-02T12:00:00.000Z")

/**
 * The accountable-agent api-key tools (M7). The caller is the key making the
 * call: the child can never hold more power than the caller, never the
 * minting scopes, and never outlive the caller.
 */

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function agentOf(
  actor: WorkspaceActor,
  credentialId: string,
  scopes: ApiScope[],
): McpActor {
  return { ...actor, credentialId, kind: "ai_agent", scopes }
}

/** Same stand-in `api-key.test.ts` uses: the row keeps a hash, the clear key
 * only travels in the return value. */
function fakeIssuer(db: AppDatabase, now = NOW) {
  const issuer: ApiKeyIssuer = {
    api: {
      async createApiKey({ body }) {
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
  return issuer
}

async function seedCaller(
  extraScopes: string[] = ["issues:read", "issues:write"],
  expiresInDays = 30,
) {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issuer = fakeIssuer(db)
  // The actor's scopes are the calling key's scopes, exactly as
  // `resolveApiActor` builds them: the key that carries the api-key scopes
  // is the one allowed to call these tools.
  const scopes = [
    ...new Set([
      ...extraScopes,
      "api_keys:read",
      "api_keys:write",
      "workspaces:write",
    ]),
  ] as ApiScope[]
  const caller = await createApiKeyFor(db, issuer, {
    expiresInDays,
    name: "Caller",
    scopes,
    userId: owner.userId,
    workspaceId: owner.workspaceId,
  })
  const actor = agentOf(owner.actor, caller.id, scopes)
  return {
    actor,
    caller,
    db,
    issuer,
    owner,
    workspaceId: owner.workspaceId,
  }
}

describe("api-keys tools", () => {
  // The caller's key is seeded at NOW + 30 days and the commands read the
  // wall clock: without a fixed clock the remaining-days clamp shrinks as
  // the real date passes NOW and refuses the 10-day child.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test("the three new scopes expose exactly the api-key and workspace tools, nothing else", () => {
    // Mutation captured: wiring a scope to the wrong tool (or leaving a tool
    // on a scope it does not need) changes one of these exact lists.
    const base: McpActor = {
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "owner",
      userId: "u_1",
      workspaceId: "w_1",
      scopes: [],
    }
    expect(toolNamesForActor({ ...base, scopes: ["api_keys:read"] })).toEqual([
      "list_api_key_audit",
      "list_api_keys",
    ])
    expect(toolNamesForActor({ ...base, scopes: ["api_keys:write"] })).toEqual([
      "create_api_key",
      "revoke_api_key",
    ])
    expect(
      toolNamesForActor({ ...base, scopes: ["workspaces:write"] }),
    ).toEqual(["create_workspace", "update_workspace"])
    const plain = toolNamesForActor({
      ...base,
      scopes: ["workspace:read", "issues:read"],
    })
    expect(
      plain.filter((name) =>
        [
          "list_api_keys",
          "list_api_key_audit",
          "create_api_key",
          "revoke_api_key",
          "create_workspace",
          "update_workspace",
        ].includes(name),
      ),
    ).toEqual([])
    expect(byId("list_api_keys").scope).toBe("api_keys:read")
    expect(byId("list_api_key_audit").scope).toBe("api_keys:read")
    expect(byId("create_api_key").scope).toBe("api_keys:write")
    expect(byId("revoke_api_key").scope).toBe("api_keys:write")
    expect(byId("create_workspace").scope).toBe("workspaces:write")
    expect(byId("update_workspace").scope).toBe("workspaces:write")
  })

  test("list_api_keys returns the owner's summaries without the secret or the hash", async () => {
    const { actor, caller, db, workspaceId } = await seedCaller()
    const result = await runTool(byId("list_api_keys"), { actor, db }, {})
    expect(result.isError).toBeUndefined()
    const payload = parseText(result) as {
      items: Array<Record<string, unknown>>
      scopes: string[]
    }
    expect(payload.items).toHaveLength(1)
    expect(payload.items[0]).toMatchObject({
      expiresAt: new Date(
        NOW.getTime() + 30 * 24 * 60 * 60 * 1000,
      ).toISOString(),
      id: caller.id,
      name: "Caller",
      scopes: [
        "issues:read",
        "issues:write",
        "api_keys:read",
        "api_keys:write",
        "workspaces:write",
      ],
      status: "active",
      workspaceId,
    })
    expect(payload.items[0]).not.toHaveProperty("key")
    expect(payload.items[0]).not.toHaveProperty("hash")
    // The serialized text never carries the clear key either.
    expect(result.content[0]?.text).not.toContain(caller.key)
    expect(payload.scopes).toEqual([...API_SCOPES])
  })

  test("create_api_key mints the child once with the caller's power and records the audit", async () => {
    const { actor, db, issuer, owner, workspaceId } = await seedCaller()
    const result = await runTool(
      byId("create_api_key"),
      { actor, auth: issuer, db },
      { expiresInDays: 10, name: "  Child  ", scopes: ["issues:read"] },
    )
    expect(result.isError).toBeUndefined()
    const child = parseText(result) as Record<string, unknown>
    expect(typeof child.key).toBe("string")
    expect(child.name).toBe("Child")
    expect(child.scopes).toEqual(["issues:read"])
    expect(child.workspaceId).toBe(workspaceId)
    // The database keeps only the hash; the clear secret traveled once, in
    // this result.
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, child.id as string),
    })
    expect(row?.key).toBe(`hash:${child.id}`)
    // The DB trigger records the audit row, exactly as the UI path does.
    const audit = await db
      .select()
      .from(apiKeyAuditEvent)
      .where(eq(apiKeyAuditEvent.keyId, child.id as string))
    expect(audit).toMatchObject([
      {
        action: "created",
        ownerUserId: owner.userId,
        workspaceId,
      },
    ])
    // No issuer in the context: the tool refuses, it never mints anything.
    const bare = await runTool(
      byId("create_api_key"),
      { actor, db },
      {
        expiresInDays: 10,
        name: "  Child  ",
        scopes: ["issues:read"],
      },
    )
    expect(bare.isError).toBe(true)
    expect(parseText(bare)).toEqual({ code: "INTERNAL" })
    expect(await db.select().from(apikey)).toHaveLength(2)
  })

  test("create_api_key refuses escalation, the protected scopes, an over-long expiry and a revoked caller", async () => {
    // Mutation captured: a gap in any refusal leaves a minting or
    // outliving child behind; the final row count catches it.
    const { actor, caller, db, issuer } = await seedCaller(
      ["issues:read", "api_keys:write"],
      30,
    )
    const base = { actor, auth: issuer, db }

    const missing = parseText(
      await runTool(byId("create_api_key"), base, {
        expiresInDays: 5,
        name: "Child",
        scopes: ["issues:read", "projects:write"],
      }),
    )
    expect(missing).toEqual({
      code: "FORBIDDEN",
      key: "errors.apiKey.scopeEscalation",
    })

    const protectedScope = parseText(
      await runTool(byId("create_api_key"), base, {
        expiresInDays: 5,
        name: "Child",
        scopes: ["api_keys:write"],
      }),
    )
    expect(protectedScope).toEqual({
      code: "FORBIDDEN",
      key: "errors.apiKey.scopeEscalation",
    })

    const overLong = parseText(
      await runTool(byId("create_api_key"), base, {
        expiresInDays: 31,
        name: "Child",
        scopes: ["issues:read"],
      }),
    )
    expect(overLong).toEqual({
      code: "VALIDATION",
      key: "errors.apiKey.expiryBeyondIssuer",
    })

    // Revoked mid-flight: the next call with the dead key is a 401.
    const revoked = parseText(
      await runTool(
        byId("revoke_api_key"),
        { actor, db },
        { keyId: caller.id },
      ),
    )
    expect(revoked).toEqual({ id: caller.id })
    const dead = parseText(
      await runTool(byId("create_api_key"), base, {
        expiresInDays: 5,
        name: "Child",
        scopes: ["issues:read"],
      }),
    )
    expect(dead).toEqual({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })

    // The caller was revoked as the last step: nothing was ever created.
    expect(await db.select().from(apikey)).toHaveLength(1)
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, caller.id),
    })
    expect(row?.enabled).toBe(false)
  })

  test("revoke_api_key on an already revoked key answers { id } again with no second audit row", async () => {
    const { actor, db, issuer } = await seedCaller()
    const own = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Own",
      scopes: ["issues:read"],
      userId: actor.userId,
      workspaceId: actor.workspaceId,
    })
    const revoke = async () =>
      parseText(
        await runTool(byId("revoke_api_key"), { actor, db }, { keyId: own.id }),
      )
    expect(await revoke()).toEqual({ id: own.id })
    expect(await revoke()).toEqual({ id: own.id })
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, own.id),
    })
    expect(row?.enabled).toBe(false)
    const revoked = await db
      .select()
      .from(apiKeyAuditEvent)
      .where(
        and(
          eq(apiKeyAuditEvent.keyId, own.id),
          eq(apiKeyAuditEvent.action, "revoked"),
        ),
      )
    expect(revoked).toHaveLength(1)
  })

  test("revoke_api_key only revokes the caller's keys, and revoking the calling key kills it", async () => {
    const { actor, caller, db, issuer } = await seedCaller()
    const other = await seedOwner(db)
    const foreign = await createApiKeyFor(db, issuer, {
      expiresInDays: 30,
      name: "Foreign",
      scopes: ["issues:read"],
      userId: other.userId,
      workspaceId: other.workspaceId,
    })

    const refused = parseText(
      await runTool(
        byId("revoke_api_key"),
        { actor, db },
        {
          keyId: foreign.id,
        },
      ),
    )
    expect(refused).toEqual({
      code: "NOT_FOUND",
      key: "errors.apiKey.notFound",
    })
    const foreignRow = await db.query.apikey.findFirst({
      where: eq(apikey.id, foreign.id),
    })
    expect(foreignRow?.enabled).toBe(true)

    // The calling key itself: allowed, disabled, audited as revoked.
    const done = parseText(
      await runTool(
        byId("revoke_api_key"),
        { actor, db },
        {
          keyId: caller.id,
        },
      ),
    )
    expect(done).toEqual({ id: caller.id })
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, caller.id),
    })
    expect(row?.enabled).toBe(false)
    const audit = await db
      .select()
      .from(apiKeyAuditEvent)
      .where(
        and(
          eq(apiKeyAuditEvent.keyId, caller.id),
          eq(apiKeyAuditEvent.action, "revoked"),
        ),
      )
    expect(audit).toHaveLength(1)

    // The next call with the dead key is a 401: the command no longer
    // trusts it as a caller.
    const dead = parseText(
      await runTool(
        byId("create_api_key"),
        { actor, auth: issuer, db },
        {
          expiresInDays: 5,
          name: "Child",
          scopes: ["issues:read"],
        },
      ),
    )
    expect(dead).toEqual({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
  })

  test("list_api_key_audit lists the owner's issue and revoke events without secrets", async () => {
    const { actor, caller, db } = await seedCaller()
    await runTool(byId("revoke_api_key"), { actor, db }, { keyId: caller.id })
    const payload = parseText(
      await runTool(byId("list_api_key_audit"), { actor, db }, {}),
    ) as { items: Array<Record<string, unknown>>; nextCursor: string | null }
    expect(payload.items).toHaveLength(2)
    expect(
      payload.items.map(({ action, keyId }) => ({ action, keyId })),
    ).toEqual(
      expect.arrayContaining([
        { action: "created", keyId: caller.id },
        { action: "revoked", keyId: caller.id },
      ]),
    )
    for (const item of payload.items) {
      expect(item).not.toHaveProperty("key")
      expect(item).not.toHaveProperty("hash")
      expect(item).not.toHaveProperty("prefix")
    }
  })
})
