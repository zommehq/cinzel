import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import * as schema from "@/server/db/schema"
import { createFileDb, type FileDb } from "@/server/test/memory-db"
import { createAuth } from "./index"
import {
  authIpAddressHeaders,
  authRateLimit,
  authRateLimitEnabled,
  authRateLimitPaths,
  resolveAuthIpAddressHeaders,
} from "./rate-limit"

describe("authRateLimit", () => {
  test("pins the sessionless OTP and credential paths", () => {
    expect(authRateLimitPaths).toEqual({
      "/email-otp/check-verification-otp": { max: 10, window: 300 },
      "/email-otp/request-password-reset": { max: 5, window: 60 },
      "/email-otp/reset-password": { max: 10, window: 300 },
      "/email-otp/send-verification-otp": { max: 5, window: 60 },
      "/email-otp/verify-email": { max: 10, window: 300 },
      "/forget-password/email-otp": { max: 5, window: 60 },
      "/root-token/sign-in": { max: 10, window: 60 },
      "/sign-in/email": { max: 10, window: 60 },
      "/sign-up/email": { max: 10, window: 60 },
    })
  })

  test("stores buckets in the database, not in process memory", () => {
    expect(authRateLimit({ ENV: "production" }).storage).toBe("database")
  })

  test("is off in local and on everywhere else", () => {
    expect(authRateLimitEnabled({ ENV: "local" })).toBe(false)
    expect(authRateLimitEnabled({ ENV: "production" })).toBe(true)
    expect(authRateLimitEnabled({})).toBe(true)
    expect(authRateLimit({ ENV: "local" }).enabled).toBe(false)
  })

  test("reads the real IP behind Cloudflare and Traefik first", () => {
    expect(authIpAddressHeaders).toEqual([
      "cf-connecting-ip",
      "x-forwarded-for",
    ])
  })

  test("uses the default IP headers when AUTH_IP_HEADERS is absent", () => {
    expect(resolveAuthIpAddressHeaders({})).toEqual([
      "cf-connecting-ip",
      "x-forwarded-for",
    ])
  })

  test("resolves a configured comma-separated IP header list", () => {
    expect(
      resolveAuthIpAddressHeaders({
        AUTH_IP_HEADERS: "x-real-ip, x-forwarded-for",
      }),
    ).toEqual(["x-real-ip", "x-forwarded-for"])
  })

  test("rejects IP headers outside the supported lowercase allowlist", () => {
    expect(() =>
      resolveAuthIpAddressHeaders({ AUTH_IP_HEADERS: "X-Real-IP" }),
    ).toThrow(/AUTH_IP_HEADERS/)
    expect(() =>
      resolveAuthIpAddressHeaders({
        AUTH_IP_HEADERS: "x-real-ip, x-forwarded",
      }),
    ).toThrow(/cf-connecting-ip.*x-real-ip.*x-forwarded-for/)
  })
})

/**
 * The limiter is off in `local`, so neither the e2e suite nor the dev
 * server ever writes a bucket. This proves the production shape against the
 * real Better Auth handler on the real database: the `rate_limit` table
 * accepts the adapter's writes, the per-IP bucket reads `cf-connecting-ip`,
 * and the pinned `/sign-in/email` rule answers 429.
 */
const RL_APP_URL = "https://cinzel.example"

let hashCalls = 0

afterAll(() => {
  console.log(`cheap password-hash stub called ${hashCalls} times`)
})

/**
 * Self-contained scenario: every test gets its own file database (migrated)
 * and its own auth instance, so a scenario can run alone (`-t`) and bucket
 * state never leaks between scenarios.
 */
function productionAuth(dir: string, authIpHeaders?: string) {
  const file = join(dir, "auth.db")
  const fileDb: FileDb = createFileDb(file)
  const auth = createAuth({
    APP_URL: RL_APP_URL,
    BETTER_AUTH_SECRET: "rate-limit-test-secret-0123456789abcdef",
    DATABASE_URL: `file:${file}`,
    ENV: "production",
    ...(authIpHeaders ? { AUTH_IP_HEADERS: authIpHeaders } : {}),
  })
  const handler = auth.handler
  // Better Auth runs the password KDF before checking the user exists, and
  // that hash is the dominant cost of each attempt in these 11-try
  // scenarios. The hash result is never used here — the user does not
  // exist, so sign-in ends in "User not found" and the rate limiter (not
  // credential checking) is what is under test — so this test's own auth
  // instance swaps it for a cheap stand-in. Fixture only: production
  // code and its hasher are untouched.
  return {
    fileDb,
    handler: async (request: Request) => {
      const context = await auth.$context
      context.password.hash = async () => {
        hashCalls += 1
        return "fixture-only-password-hash"
      }
      return handler(request)
    },
  }
}

function makeSignIn(
  handler: (request: Request) => Promise<Response>,
  ipHeaders: Record<string, string>,
) {
  return () =>
    handler(
      new Request(`${RL_APP_URL}/auth/sign-in/email`, {
        body: JSON.stringify({
          email: "nobody@cinzel.example",
          password: "not-the-password-123",
        }),
        headers: {
          "content-type": "application/json",
          origin: RL_APP_URL,
          ...ipHeaders,
        },
        method: "POST",
      }),
    )
}

describe("Better Auth rate limit on the real handler (production shape)", () => {
  test("/sign-in/email answers 429 after 10 tries per IP, in the database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-auth-rl-"))
    const { fileDb, handler } = productionAuth(dir)
    try {
      const signIn = makeSignIn(handler, {
        "cf-connecting-ip": "203.0.113.7",
      })
      const statuses: number[] = []
      for (let attempt = 0; attempt < 11; attempt++) {
        statuses.push((await signIn()).status)
      }
      expect(statuses.slice(0, 10)).not.toContain(429)
      expect(statuses[10]).toBe(429)

      // Another client IP has its own bucket.
      const other = makeSignIn(handler, { "cf-connecting-ip": "203.0.113.8" })
      expect((await other()).status).not.toBe(429)

      const buckets = await fileDb.db.select().from(schema.rateLimit)
      expect(buckets.map((bucket) => bucket.key).sort()).toEqual([
        "203.0.113.7|/sign-in/email",
        "203.0.113.8|/sign-in/email",
      ])
    } finally {
      fileDb.close()
    }
  })

  test("configured x-real-ip buckets ignore changing Cloudflare headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cinzel-auth-rl-"))
    const { fileDb, handler } = productionAuth(dir, "x-real-ip")
    try {
      const statuses: number[] = []
      for (let attempt = 0; attempt < 11; attempt++) {
        statuses.push(
          (
            await makeSignIn(handler, {
              "cf-connecting-ip": `192.0.2.${attempt + 1}`,
              "x-real-ip": "198.51.100.71",
            })()
          ).status,
        )
      }
      expect(statuses.slice(0, 10)).not.toContain(429)
      expect(statuses[10]).toBe(429)

      expect(
        (
          await makeSignIn(handler, {
            "cf-connecting-ip": "192.0.2.99",
            "x-real-ip": "198.51.100.72",
          })()
        ).status,
      ).not.toBe(429)

      const buckets = await fileDb.db.select().from(schema.rateLimit)
      expect(
        buckets
          .map((bucket) => bucket.key)
          .filter(
            (key) =>
              key.startsWith("198.51.100.7") && key.endsWith("|/sign-in/email"),
          )
          .sort(),
      ).toEqual([
        "198.51.100.71|/sign-in/email",
        "198.51.100.72|/sign-in/email",
      ])
    } finally {
      fileDb.close()
    }
  })
})
