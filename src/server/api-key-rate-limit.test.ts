import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { resolveApiActor } from "@/server/api-actor"
import { toStoredPermissions } from "@/server/api-scopes"
import { createAuth } from "@/server/auth"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { generateId } from "@/server/db/id"
import { apikey, rateLimit, user } from "@/server/db/schema"
import {
  type AppError,
  RateLimitedError,
  UnauthorizedError,
} from "@/server/errors"
import {
  createFileDb,
  createMemoryDb,
  type FileDb,
} from "@/server/test/memory-db"
import {
  API_KEY_RATE_LIMIT_MAX,
  API_KEY_RATE_LIMIT_WINDOW_MS,
  apiKeyRateLimitKey,
  checkApiKeyRateLimit,
} from "./api-key-rate-limit"

/**
 * The fixed window per agent key, on in-memory SQLite with an injected
 * clock: 120 per 60 s, reset at the window edge, steady traffic never
 * denied, and denial carries the seconds until the window frees a slot.
 */
const T = 1_700_000_000_000
const KEY_A = "11111111-1111-4111-8111-111111111111"
const KEY_B = "22222222-2222-4222-8222-222222222222"

async function rowOf(
  db: Awaited<ReturnType<typeof createMemoryDb>>,
  key: string,
) {
  const rows = await db
    .select({ count: rateLimit.count, lastRequest: rateLimit.lastRequest })
    .from(rateLimit)
    .where(eq(rateLimit.key, key))
  expect(rows).toHaveLength(1)
  const row = rows[0]
  if (row === undefined) throw new Error("expected exactly one rate-limit row")
  return row
}

describe("checkApiKeyRateLimit (fixed window)", () => {
  test("120 checks pass in one window, the 121st is denied with the right wait", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < API_KEY_RATE_LIMIT_MAX; index += 1) {
      await expect(
        checkApiKeyRateLimit(db, KEY_A, T),
        `request ${index + 1}`,
      ).resolves.toEqual({ allowed: true, retryAfterSeconds: null })
    }
    // The window started at the first request (T): the whole 60 s remain.
    await expect(checkApiKeyRateLimit(db, KEY_A, T)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    })
    // …and near the window edge the wait is the seconds that actually remain.
    await expect(
      checkApiKeyRateLimit(db, KEY_A, T + API_KEY_RATE_LIMIT_WINDOW_MS - 1_000),
    ).resolves.toEqual({ allowed: false, retryAfterSeconds: 1 })
  })

  test("a new window opens exactly at windowStart + 60_000", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < API_KEY_RATE_LIMIT_MAX; index += 1) {
      await checkApiKeyRateLimit(db, KEY_A, T)
    }
    const oneBefore = T + API_KEY_RATE_LIMIT_WINDOW_MS - 1
    await expect(checkApiKeyRateLimit(db, KEY_A, oneBefore)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    })

    const atEdge = T + API_KEY_RATE_LIMIT_WINDOW_MS
    await expect(checkApiKeyRateLimit(db, KEY_A, atEdge)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: null,
    })
    // The edge request starts the new window: count back to 1.
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_A))).resolves.toEqual({
      count: 1,
      lastRequest: atEdge,
    })
  })

  test("a steady rate of one request every 0.6 s for 5 minutes is never denied", async () => {
    // Mutation captured: the plugin limiter this replaces only reset its
    // counter after MORE than 60 s without a successful request (every
    // success moves `lastRequest`), so this steady stream of ~100/min was
    // denied at the 121st request in continuous use — the 2026-10 incident
    // in which production agents got 401s and recovered only after idling.
    const db = createMemoryDb()
    const step = 600 // 0.6 s between requests: 100 per window, under 120.
    for (let index = 0; index < 500; index += 1) {
      await expect(
        checkApiKeyRateLimit(db, KEY_A, T + index * step),
        `request ${index + 1} at ${T + index * step}`,
      ).resolves.toEqual({ allowed: true, retryAfterSeconds: null })
    }
    const lastWindowStart = T + 400 * step // 240 s in: 4 full windows closed.
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_A))).resolves.toEqual({
      count: 100, // the 5th window holds exactly its 100 steady requests
      lastRequest: lastWindowStart,
    })
  })

  test("denial leaves the row untouched: no slot is consumed by a refused check", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < API_KEY_RATE_LIMIT_MAX; index += 1) {
      await checkApiKeyRateLimit(db, KEY_A, T)
    }
    await checkApiKeyRateLimit(db, KEY_A, T + 10_000) // denied
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_A))).resolves.toEqual({
      count: API_KEY_RATE_LIMIT_MAX,
      lastRequest: T,
    })
  })

  test("two keys have independent buckets", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < API_KEY_RATE_LIMIT_MAX; index += 1) {
      await checkApiKeyRateLimit(db, KEY_A, T)
    }
    await expect(checkApiKeyRateLimit(db, KEY_A, T)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 60,
    })
    // Key B is untouched by key A's exhaustion.
    await expect(checkApiKeyRateLimit(db, KEY_B, T)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: null,
    })
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_B))).resolves.toEqual({
      count: 1,
      lastRequest: T,
    })
    const rows = await db
      .select({ key: rateLimit.key })
      .from(rateLimit)
      .orderBy(rateLimit.key)
    // The namespace keeps the buckets apart from Better Auth's per-IP keys.
    expect(rows.map((row) => row.key)).toEqual([
      apiKeyRateLimitKey(KEY_A),
      apiKeyRateLimitKey(KEY_B),
    ])
  })

  test("the clock going backwards starts a new window instead of denying", async () => {
    const db = createMemoryDb()
    for (let index = 0; index < API_KEY_RATE_LIMIT_MAX; index += 1) {
      await checkApiKeyRateLimit(db, KEY_A, T)
    }
    // 5 s before the recorded window start: the start is in the future, so
    // a new window begins at `now`.
    const backwards = T - 5_000
    await expect(checkApiKeyRateLimit(db, KEY_A, backwards)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: null,
    })
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_A))).resolves.toEqual({
      count: 1,
      lastRequest: backwards,
    })
  })

  test("130 concurrent checks never allow more than 120 in one window", async () => {
    const db = createMemoryDb()
    const results = await Promise.all(
      Array.from({ length: 130 }, () => checkApiKeyRateLimit(db, KEY_A, T)),
    )
    expect(results.filter((decision) => decision.allowed)).toHaveLength(
      API_KEY_RATE_LIMIT_MAX,
    )
    expect(
      results
        .filter((decision) => !decision.allowed)
        .every((decision) => decision.retryAfterSeconds === 60),
    ).toBe(true)
    await expect(rowOf(db, apiKeyRateLimitKey(KEY_A))).resolves.toEqual({
      count: API_KEY_RATE_LIMIT_MAX,
      lastRequest: T,
    })
  })
})

/**
 * `resolveApiActor` and the fixed window, against the real plugin and the
 * real database: an exhausted key answers 429 (never the 401 of a bad
 * credential) while an invalid key creates no bucket at all.
 */
const RL_NOW = new Date("2026-10-09T00:00:00.000Z")
const RL_APP_URL = "http://localhost:3000"
const RL_SECRET = "api-key-rate-limit-secret-0123456789abcdef"

function rateLimitScenario() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-api-key-rl-"))
  const file = join(dir, "auth.db")
  const fileDb: FileDb = createFileDb(file)
  const env = {
    APP_URL: RL_APP_URL,
    BETTER_AUTH_SECRET: RL_SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "production",
  }
  const auth = createAuth(env)
  return { auth, db: fileDb.db, env, fileDb }
}

async function seedWorkspace(sc: ReturnType<typeof rateLimitScenario>) {
  const userId = `user-rl-${crypto.randomUUID()}`
  await sc.db.insert(user).values({
    createdAt: RL_NOW,
    email: `${userId}@cinzel.local`,
    emailVerified: true,
    id: userId,
    name: "Rate Limit",
    role: "user",
    updatedAt: RL_NOW,
  })
  const created = await createWorkspaceWithOwner(sc.db, {
    now: RL_NOW,
    teamKey: "PLA",
    teamName: "Platform",
    userId,
    workspaceName: "Rate Limit Workspace",
  })
  return { ...sc, userId, workspaceId: created.workspaceId }
}

async function issueKey(sc: Awaited<ReturnType<typeof seedWorkspace>>) {
  return sc.auth.api.createApiKey({
    body: {
      configId: AGENT_API_KEY_CONFIG_ID,
      metadata: { workspaceId: sc.workspaceId },
      name: "rate limit key",
      permissions: toStoredPermissions(["issues:read"]),
      userId: sc.userId,
    },
  })
}

function rlRequest(key: string) {
  return new Request(`${RL_APP_URL}/mcp`, {
    headers: { "x-api-key": key },
    method: "POST",
  })
}

async function rlRejection(
  request: Request,
  env: object,
): Promise<AppError & { retryAfterSeconds?: number }> {
  try {
    await resolveApiActor(request, env as never)
  } catch (error) {
    return error as AppError & { retryAfterSeconds?: number }
  }
  throw new Error("expected resolveApiActor to reject")
}

describe("resolveApiActor and the fixed window (real plugin)", () => {
  test("an exhausted key is a 429 RateLimitedError, not the 401 of a bad credential", async () => {
    const sc = await seedWorkspace(rateLimitScenario())
    try {
      const issued = await issueKey(sc)

      // The window is already full at a live start: one request must wait.
      const startedAt = Date.now()
      await sc.db.insert(rateLimit).values({
        count: API_KEY_RATE_LIMIT_MAX,
        id: generateId(),
        key: apiKeyRateLimitKey(issued.id),
        lastRequest: startedAt - 1_000,
      })

      const error = await rlRejection(rlRequest(issued.key), sc.env)
      expect(error).toBeInstanceOf(RateLimitedError)
      expect(error.status).toBe(429)
      expect(error.code).toBe("RATE_LIMITED")
      expect(error.key).toBe("errors.common.rateLimited")
      expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1)
      expect(error.retryAfterSeconds).toBeLessThanOrEqual(
        Math.ceil(API_KEY_RATE_LIMIT_WINDOW_MS / 1000),
      )

      // The control: the same key resolves once the window frees a slot.
      await sc.db
        .update(rateLimit)
        .set({ count: 1 })
        .where(eq(rateLimit.key, apiKeyRateLimitKey(issued.id)))
      const actor = await resolveApiActor(
        rlRequest(issued.key),
        sc.env as never,
      )
      expect(actor).toEqual({
        credentialId: issued.id,
        credentialName: "rate limit key",
        email: `${sc.userId}@cinzel.local`,
        kind: "ai_agent",
        role: "owner",
        scopes: ["issues:read"],
        userId: sc.userId,
        workspaceId: sc.workspaceId,
      })
    } finally {
      sc.fileDb.close()
    }
  })

  test("invalid, revoked and unknown keys keep the 401 and create no bucket", async () => {
    const sc = await seedWorkspace(rateLimitScenario())
    try {
      const issued = await issueKey(sc)
      await sc.db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, issued.id))

      const cases: Array<[string, string]> = [
        ["unknown key", "cnz_agent_x"],
        ["revoked", issued.key],
      ]
      for (const [label, key] of cases) {
        const error = await rlRejection(rlRequest(key), sc.env)
        expect(error, label).toBeInstanceOf(UnauthorizedError)
        expect(error.status, label).toBe(401)
        expect(error.code, label).toBe("UNAUTHORIZED")
      }

      // No `rate_limit` row exists for any of them: a refused credential
      // never consumes or reveals a bucket.
      const buckets = await sc.db
        .select()
        .from(rateLimit)
        .where(eq(rateLimit.key, apiKeyRateLimitKey(issued.id)))
      expect(buckets).toEqual([])
      const rows = await sc.db.select().from(rateLimit)
      expect(rows.map((row) => row.key)).not.toContain(
        apiKeyRateLimitKey(issued.id),
      )
    } finally {
      sc.fileDb.close()
    }
  })
})
