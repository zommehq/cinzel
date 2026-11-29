import { existsSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq, sql } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { type AuthEnv, createAuth } from "@/server/auth"
import {
  AGENT_API_KEY_CONFIG_ID,
  AGENT_API_KEY_PREFIX,
} from "@/server/auth/api-key-config"
import { handleAuthRequest } from "@/server/auth-http"
import { createApiKeyFor } from "@/server/commands/api-key"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { apikey, user, workspaceMembership } from "@/server/db/schema"
import { UnauthorizedError } from "@/server/errors"
import {
  createFileDb,
  type FileDb,
  migrationStatements,
} from "@/server/test/memory-db"
import { extractApiKey, isWellFormedApiKey, resolveApiActor } from "./api-actor"

/**
 * Proves the credential path against the real plugin on the real database:
 * hashing, expiry and revocation are the plugin's, the membership check is
 * ours. Every failure must be indistinguishable from the outside.
 */
const NOW = new Date("2026-09-21T12:00:00.000Z")
const APP_URL = "http://localhost:3000"
const SECRET = "api-actor-test-secret-0123456789abcdef"

function scenario() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-api-actor-"))
  const file = join(dir, "auth.db")
  const fileDb: FileDb = createFileDb(file)
  const env: AuthEnv = {
    APP_URL,
    BETTER_AUTH_SECRET: SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "production",
  }
  const auth = createAuth(env)
  return { auth, db: fileDb.db, env, file, fileDb }
}

type Sc = ReturnType<typeof scenario>

async function seedMember(sc: Sc, label: string) {
  const userId = `user-${label}-${crypto.randomUUID()}`
  await sc.db.insert(user).values({
    createdAt: NOW,
    email: `${userId}@cinzel.local`,
    emailVerified: true,
    id: userId,
    name: label,
    role: "user",
    updatedAt: NOW,
  })
  const created = await createWorkspaceWithOwner(sc.db, {
    now: NOW,
    teamKey: "OWN",
    teamName: `Team ${label}`,
    userId,
    workspaceName: `Workspace ${label}`,
  })
  return { ...sc, userId, workspaceId: created.workspaceId }
}

/**
 * An agent key with no workspace metadata, minted by the real plugin so its
 * token and hash are genuine. Since `0026`, the AFTER INSERT trigger refuses
 * such a row (the plugin cannot mint it any more), so the legacy row this
 * branch still guards against is issued with the trigger dropped and the
 * trigger is restored right after.
 */
async function plantKeyWithoutWorkspace(
  sc: Sc,
  owner: Sc & { userId: string },
) {
  const statements = migrationStatements(
    readFileSync(
      new URL("../../drizzle/0026_api_key_audit_event.sql", import.meta.url),
      "utf8",
    ),
  )
  const createTrigger = statements.find((statement) =>
    statement.startsWith("CREATE TRIGGER `apikey_agent_audit_created`"),
  )
  if (!createTrigger) throw new Error("trigger statement not found in 0026")
  await sc.db.run(sql`DROP TRIGGER IF EXISTS apikey_agent_audit_created`)
  try {
    return await sc.auth.api.createApiKey({
      body: {
        configId: AGENT_API_KEY_CONFIG_ID,
        name: "no workspace",
        userId: owner.userId,
      },
    })
  } finally {
    await sc.db.run(sql.raw(createTrigger))
  }
}

async function issueKey(
  owner: Sc & { userId: string; workspaceId: string },
  scopes: string[] = ["issues:read", "issues:write"],
) {
  return createApiKeyFor(owner.db, owner.auth, {
    expiresInDays: 30,
    name: `key for ${owner.userId}`,
    scopes,
    userId: owner.userId,
    workspaceId: owner.workspaceId,
  })
}

function requestWith(headers: Record<string, string>) {
  return new Request(`${APP_URL}/mcp`, { headers, method: "POST" })
}

async function rejection(request: Request, env: AuthEnv) {
  try {
    await resolveApiActor(request, env)
  } catch (error) {
    return error
  }
  throw new Error("expected resolveApiActor to reject")
}

function serialize(error: unknown) {
  const appError = error as UnauthorizedError
  return {
    code: appError.code,
    key: appError.key,
    message: appError.message,
    name: appError.name,
    status: appError.status,
  }
}

describe("api key header extraction", () => {
  test("accepts x-api-key and a case-insensitive Bearer scheme", () => {
    expect(extractApiKey(new Headers({ "x-api-key": "abc" }))).toBe("abc")
    expect(extractApiKey(new Headers({ authorization: "Bearer abc" }))).toBe(
      "abc",
    )
    expect(extractApiKey(new Headers({ authorization: "bearer abc" }))).toBe(
      "abc",
    )
    expect(extractApiKey(new Headers({ authorization: "Basic abc" }))).toBe(
      null,
    )
    expect(extractApiKey(new Headers({ authorization: "Bearer " }))).toBe(null)
    expect(extractApiKey(new Headers())).toBe(null)
  })
})

describe("resolveApiActor on the real plugin", () => {
  test("a valid key resolves to an ai_agent actor bound to the key workspace", async () => {
    const sc = scenario()
    const owner = await seedMember(sc, "valid")
    try {
      const issued = await issueKey(owner, ["issues:write", "workspace:read"])
      expect(issued.key.startsWith(AGENT_API_KEY_PREFIX)).toBe(true)

      // The plugin keeps only a hash plus the display prefix.
      const stored = await owner.db.query.apikey.findFirst({
        where: eq(apikey.id, issued.id),
      })
      expect(stored?.key).not.toBe(issued.key)
      expect(stored?.start).toBe(issued.key.slice(0, 14))
      expect(stored?.metadata).toContain(owner.workspaceId)

      const viaHeader = await resolveApiActor(
        requestWith({ "x-api-key": issued.key }),
        owner.env,
      )
      expect(viaHeader).toEqual({
        credentialId: issued.id,
        credentialName: `key for ${owner.userId}`,
        email: `${owner.userId}@cinzel.local`,
        kind: "ai_agent",
        role: "owner",
        scopes: ["workspace:read", "issues:write"],
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })

      const viaBearer = await resolveApiActor(
        requestWith({ authorization: `Bearer ${issued.key}` }),
        owner.env,
      )
      expect(viaBearer).toEqual(viaHeader)
    } finally {
      owner.fileDb.close()
    }
  })

  test("a key issued without permissions resolves with an empty scope list", async () => {
    const sc = scenario()
    const owner = await seedMember(sc, "noscope")
    try {
      // The command refuses zero scopes; only the raw plugin can mint this.
      const created = await owner.auth.api.createApiKey({
        body: {
          configId: AGENT_API_KEY_CONFIG_ID,
          metadata: { workspaceId: owner.workspaceId },
          name: "scopeless",
          userId: owner.userId,
        },
      })

      const actor = await resolveApiActor(
        requestWith({ "x-api-key": created.key }),
        owner.env,
      )
      expect(actor.scopes).toEqual([])
      expect(actor.workspaceId).toBe(owner.workspaceId)
    } finally {
      owner.fileDb.close()
    }
  })

  test("every credential failure answers the same 401", async () => {
    const sc = scenario()
    const owner = await seedMember(sc, "failures")
    try {
      const revoked = await issueKey(owner)
      await owner.db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, revoked.id))

      const expired = await issueKey(owner)
      await owner.db
        .update(apikey)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(apikey.id, expired.id))

      const banned = await seedMember(owner, "banned")
      const bannedKey = await issueKey(banned)
      await banned.db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, banned.userId))

      const removed = await seedMember(owner, "removed")
      const removedKey = await issueKey(removed)
      await removed.db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, removed.userId))

      const unbound = await plantKeyWithoutWorkspace(sc, owner)
      // The plugin itself accepts this key, so the 401 below comes from the
      // missing workspace metadata, not from a malformed or unknown token.
      expect(isWellFormedApiKey(unbound.key)).toBe(true)
      const verified = await sc.auth.api.verifyApiKey({
        body: { configId: AGENT_API_KEY_CONFIG_ID, key: unbound.key },
      })
      expect(verified.valid).toBe(true)
      const valid = await issueKey(owner)
      const foreignPrefix = valid.key.replace(AGENT_API_KEY_PREFIX, "sk_plat_")

      const cases: Array<[string, Request]> = [
        ["missing header", requestWith({})],
        ["wrong scheme", requestWith({ authorization: `Basic ${valid.key}` })],
        ["foreign prefix", requestWith({ "x-api-key": foreignPrefix })],
        [
          "unknown key",
          requestWith({ "x-api-key": `${AGENT_API_KEY_PREFIX}x` }),
        ],
        ["revoked", requestWith({ "x-api-key": revoked.key })],
        ["expired", requestWith({ "x-api-key": expired.key })],
        ["banned owner", requestWith({ "x-api-key": bannedKey.key })],
        ["membership removed", requestWith({ "x-api-key": removedKey.key })],
        ["no workspace metadata", requestWith({ "x-api-key": unbound.key })],
      ]

      const expected = serialize(new UnauthorizedError())
      for (const [label, request] of cases) {
        const error = await rejection(request, owner.env)
        expect(error, label).toBeInstanceOf(UnauthorizedError)
        expect(serialize(error), label).toEqual(expected)
      }

      // The control: the same owner's untouched key still resolves.
      const actor = await resolveApiActor(
        requestWith({ "x-api-key": valid.key }),
        owner.env,
      )
      expect(actor.kind).toBe("ai_agent")
    } finally {
      owner.fileDb.close()
    }
  })
})

describe("token format gate before the plugin", () => {
  test("recognizes newly issued and legacy agent key prefixes", () => {
    // Mutation captured: dropping the legacy prefix would reject every key
    // already stored with its one-way hash before Better Auth can verify it.
    expect(isWellFormedApiKey(`cnz_agent_${"a".repeat(64)}`)).toBe(true)
    expect(isWellFormedApiKey(`tsk_agent_${"a".repeat(64)}`)).toBe(true)
    expect(isWellFormedApiKey(`tsk_agent_${"a".repeat(63)}$`)).toBe(false)
    expect(isWellFormedApiKey(`sk_other_${"a".repeat(64)}`)).toBe(false)
  })

  test("malformed tokens answer the same 401 without opening the database", async () => {
    // Mutation captured (SEC-F23-02): passing every `cnz_agent_*` string to
    // `verifyApiKey` costs a hash, a lookup and a plugin log per attempt,
    // with no per-key rate limit to fall back on for keys that do not exist.
    const dir = mkdtempSync(join(tmpdir(), "cinzel-api-actor-"))
    const file = join(dir, "format.db")
    const env: AuthEnv = {
      APP_URL,
      BETTER_AUTH_SECRET: SECRET,
      DATABASE_URL: `file:${file}`,
      ENV: "production",
    }
    const body = "a".repeat(64)

    const expected = serialize(new UnauthorizedError())
    const malformed: Array<[string, string]> = [
      ["too long", `${AGENT_API_KEY_PREFIX}${body}${"a".repeat(64)}`],
      ["huge", `${AGENT_API_KEY_PREFIX}${"a".repeat(100_000)}`],
      ["too short", `${AGENT_API_KEY_PREFIX}${body.slice(0, 63)}`],
      ["digits", `${AGENT_API_KEY_PREFIX}${"1".repeat(64)}`],
      ["symbols", `${AGENT_API_KEY_PREFIX}${"a".repeat(63)}$`],
      [
        "whitespace inside",
        `${AGENT_API_KEY_PREFIX}${"a".repeat(30)} ${"a".repeat(33)}`,
      ],
      ["unicode", `${AGENT_API_KEY_PREFIX}${"é".repeat(64)}`],
    ]

    // The libSQL file driver opens (and creates) the file on first use, so
    // "the database is never touched" is proved by the file never being
    // created: a malformed token throws before the plugin is built.
    for (const [label, token] of malformed) {
      for (const headers of [
        { "x-api-key": token },
        { authorization: `Bearer ${token}` },
      ] as Record<string, string>[]) {
        const error = await rejection(requestWith(headers), env)
        expect(error, label).toBeInstanceOf(UnauthorizedError)
        expect(serialize(error), label).toEqual(expected)
        expect(existsSync(file), label).toBe(false)
      }
    }

    // Control: a well-formed unknown key does reach the plugin (the
    // database is opened once).
    const probe = join(dir, "probe.db")
    const probeEnv: AuthEnv = { ...env, DATABASE_URL: `file:${probe}` }
    const unknown = `${AGENT_API_KEY_PREFIX}${body}`
    await rejection(requestWith({ "x-api-key": unknown }), probeEnv)
    expect(existsSync(probe)).toBe(true)

    // And an issued valid key still resolves.
    const sc = scenario()
    const owner = await seedMember(sc, "format")
    try {
      const valid = await issueKey(owner)
      const validBody = valid.key.slice(AGENT_API_KEY_PREFIX.length)
      expect(validBody).toMatch(/^[A-Za-z]{64}$/)
      const actor = await resolveApiActor(
        requestWith({ "x-api-key": valid.key }),
        owner.env,
      )
      expect(actor.credentialId).toBe(valid.id)
    } finally {
      owner.fileDb.close()
    }
  })
})

/**
 * `handleAuthRequest` reads the env through `@/server/env` (the node
 * provider reads `process.env`), which is not set in this suite; the env
 * under test is the scenario's, injected through the seam.
 */
const envHolder = vi.hoisted(() => ({
  current: undefined as AuthEnv | undefined,
}))
vi.mock("@/server/env", () => ({
  getEnv: () => {
    if (!envHolder.current) throw new Error("test env not set")
    return envHolder.current
  },
}))

describe("api keys never become sessions", () => {
  test("GET /auth/get-session ignores x-api-key and Bearer", async () => {
    const sc = scenario()
    const owner = await seedMember(sc, "session")
    try {
      envHolder.current = owner.env
      const issued = await issueKey(owner)

      // Mutation captured: `enableSessionForAPIKeys: true` would return a
      // session here and let the key satisfy every `requireSession`.
      for (const headers of [
        { "x-api-key": issued.key },
        { authorization: `Bearer ${issued.key}` },
      ] as Record<string, string>[]) {
        const response = await handleAuthRequest({
          request: new Request(`${APP_URL}/auth/get-session`, { headers }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toBeNull()

        const session = await owner.auth.api.getSession({
          headers: new Headers(headers),
        })
        expect(session).toBeNull()
      }
    } finally {
      envHolder.current = undefined
      owner.fileDb.close()
    }
  })

  test("the plugin HTTP endpoints are not reachable", async () => {
    const sc = scenario()
    const owner = await seedMember(sc, "http")
    try {
      envHolder.current = owner.env
      const issued = await issueKey(owner)

      for (const [method, path] of [
        ["POST", "/auth/api-key/create"],
        ["GET", "/auth/api-key/list"],
        ["POST", "/auth/api-key/delete"],
      ] as const) {
        const response = await handleAuthRequest({
          request: new Request(`${APP_URL}${path}`, {
            body: method === "POST" ? JSON.stringify({ name: "x" }) : undefined,
            headers: {
              "content-type": "application/json",
              "x-api-key": issued.key,
            },
            method,
          }),
        })
        expect(response.status, `${method} ${path}`).toBe(404)
      }
    } finally {
      envHolder.current = undefined
      owner.fileDb.close()
    }
  })
})
