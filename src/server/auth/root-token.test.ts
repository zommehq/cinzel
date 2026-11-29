import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"
import { createFileDb, type FileDb } from "@/server/test/memory-db"
import { createAuth } from "./index"
import {
  allowRootUserCreate,
  configuredRootToken,
  ROOT_TOKEN_ENDPOINT_PATH,
  ROOT_TOKEN_MIN_LENGTH,
  ROOT_USER_EMAIL,
  ROOT_USER_NAME,
  requestCameThroughProxy,
  rootTokensMatch,
} from "./root-token"

const token = "r".repeat(ROOT_TOKEN_MIN_LENGTH)

describe("configuredRootToken", () => {
  test("accepts 32+ characters after trim and rejects anything shorter", () => {
    expect(configuredRootToken(`  ${token}  `)).toBe(token)
    expect(configuredRootToken("x".repeat(ROOT_TOKEN_MIN_LENGTH - 1))).toBe(
      undefined,
    )
    expect(configuredRootToken(undefined)).toBe(undefined)
    expect(configuredRootToken("   ")).toBe(undefined)
  })
})

describe("allowRootUserCreate", () => {
  test("is true only for the root-token endpoint with a configured token", () => {
    expect(allowRootUserCreate(token, ROOT_TOKEN_ENDPOINT_PATH)).toBe(true)
    expect(allowRootUserCreate(` ${token} `, ROOT_TOKEN_ENDPOINT_PATH)).toBe(
      true,
    )
    expect(
      allowRootUserCreate(
        "x".repeat(ROOT_TOKEN_MIN_LENGTH - 1),
        ROOT_TOKEN_ENDPOINT_PATH,
      ),
    ).toBe(false)
    expect(allowRootUserCreate(undefined, ROOT_TOKEN_ENDPOINT_PATH)).toBe(false)
    expect(allowRootUserCreate(token, "/sign-up/email")).toBe(false)
    expect(allowRootUserCreate(token, undefined)).toBe(false)
  })
})

describe("requestCameThroughProxy", () => {
  test("is true when any of the four proxy headers is present", () => {
    for (const name of [
      "cf-connecting-ip",
      "x-forwarded-for",
      "x-real-ip",
      "forwarded",
    ]) {
      const headers = new Headers()
      headers.set(name, "")
      expect(requestCameThroughProxy(headers)).toBe(true)
    }
    expect(requestCameThroughProxy(new Headers())).toBe(false)
    expect(
      requestCameThroughProxy(new Headers({ "x-forwarded-host": "cinzel" })),
    ).toBe(false)
  })
})

describe("rootTokensMatch", () => {
  test("matches the same string and rejects a different string of any length", async () => {
    expect(await rootTokensMatch(token, token)).toBe(true)
    expect(await rootTokensMatch(`${token}extra`, token)).toBe(false)
    expect(await rootTokensMatch(token.slice(0, -1), token)).toBe(false)
    expect(await rootTokensMatch(`X${token.slice(1)}`, token)).toBe(false)
    expect(await rootTokensMatch("", token)).toBe(false)
  })
})

/**
 * Production shape on the real database: invite-only, rate limit on,
 * secure cookies because `APP_URL` is https. The HTTP gate in
 * `auth-http.ts` is the public door; these tests call `auth.handler` and
 * `auth.api` directly, so the plugin has to repeat the proxy check itself.
 */
const RT_APP_URL = "https://cinzel.example"
const RT_SECRET = "root-token-workers-secret-0123456789abcdef"
const RT_TOKEN = "root-token-workers-test-value-0123456789"
const RT_WRONG = "wrong-token-workers-test-value-0123456789"

/**
 * Self-contained scenario: every test gets its own file database (migrated)
 * and its own auth instance, so a scenario can run alone (`-t`) and state
 * never leaks between scenarios.
 */
function rootTokenScenario(rootToken: string | undefined = RT_TOKEN) {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-auth-root-"))
  const file = join(dir, "auth.db")
  const fileDb: FileDb = createFileDb(file)
  const auth = createAuth({
    APP_URL: RT_APP_URL,
    AUTH_SIGNUP: "invite",
    BETTER_AUTH_SECRET: RT_SECRET,
    CINZEL_ROOT_TOKEN: rootToken,
    DATABASE_URL: `file:${file}`,
    ENV: "production",
  })
  const signIn = (token: string, ip?: string) => {
    const headers = new Headers({
      "content-type": "application/json",
      origin: RT_APP_URL,
    })
    if (ip) headers.set("cf-connecting-ip", ip)
    return auth.handler(
      new Request(`${RT_APP_URL}/auth/root-token/sign-in`, {
        body: JSON.stringify({ token }),
        headers,
        method: "POST",
      }),
    )
  }
  const readSession = (cookie: string) =>
    auth
      .handler(
        new Request(`${RT_APP_URL}/auth/get-session`, {
          headers: { cookie, origin: RT_APP_URL },
        }),
      )
      .then(
        (response) =>
          response.json() as Promise<{
            user?: { email?: string; id?: string; name?: string }
          } | null>,
      )
  const rootUsers = () =>
    fileDb.db
      .select()
      .from(schema.user)
      .where(eq(schema.user.email, ROOT_USER_EMAIL))
  return { auth, fileDb, readSession, rootUsers, signIn }
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ")
}

function sessionTokenCookie(cookie: string): string {
  return cookie
    .split("; ")
    .filter(
      (part) =>
        part.startsWith("cinzel.session_token=") ||
        part.startsWith("__Secure-cinzel.session_token="),
    )
    .join("; ")
}

function expiresAtMs(value: Date | number | string): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number") return value
  return new Date(value).getTime()
}

describe("root-token sign-in on the real handler (production shape)", () => {
  test("a short token is a 404 and does not create the user", async () => {
    const { fileDb, signIn, rootUsers } = rootTokenScenario("short-token")
    try {
      const response = await signIn(RT_TOKEN)
      expect(response.status).toBe(404)
      expect(await rootUsers()).toHaveLength(0)
    } finally {
      fileDb.close()
    }
  })

  test("invite still refuses root@cinzel.local on the public sign-up", async () => {
    const { fileDb, rootUsers, auth } = rootTokenScenario()
    try {
      const response = await auth.handler(
        new Request(`${RT_APP_URL}/auth/sign-up/email`, {
          body: JSON.stringify({
            email: ROOT_USER_EMAIL,
            name: "Not Root",
            password: "a-public-password-123",
          }),
          headers: {
            "content-type": "application/json",
            origin: RT_APP_URL,
          },
          method: "POST",
        }),
      )
      expect(response.status).not.toBe(200)
      const body = await response.text()
      expect(body).toContain("errors.auth.signupClosed")
      expect(body).not.toContain(RT_TOKEN)
      expect(await rootUsers()).toHaveLength(0)

      const stranger = await auth.handler(
        new Request(`${RT_APP_URL}/auth/sign-up/email`, {
          body: JSON.stringify({
            email: "stranger@cinzel.local",
            name: "Stranger",
            password: "a-public-password-123",
          }),
          headers: {
            "content-type": "application/json",
            origin: RT_APP_URL,
          },
          method: "POST",
        }),
      )
      expect(stranger.status).not.toBe(200)
    } finally {
      fileDb.close()
    }
  })

  test("a proxy header on the plugin does not open a session", async () => {
    // Mutation captured: the plugin used to ignore cf-connecting-ip and
    // mint a session for any caller that reached auth.handler directly.
    const { fileDb, signIn, rootUsers } = rootTokenScenario()
    try {
      const response = await signIn(RT_TOKEN, "203.0.113.50")
      expect(response.status).toBe(404)
      expect(cookieHeader(response)).not.toContain("session_token=")
      expect(await rootUsers()).toHaveLength(0)
      const body = await response.text()
      expect(body).not.toContain(RT_TOKEN)
      expect(body).not.toContain(ROOT_USER_EMAIL)
    } finally {
      fileDb.close()
    }
  })

  test("auth.api without headers does not open a session", async () => {
    // Mutation captured: a server caller that omits headers used to skip
    // the HTTP gate and still receive a session.
    const { auth, fileDb, rootUsers } = rootTokenScenario()
    try {
      await expect(
        auth.api.signInRootToken({
          body: { token: RT_TOKEN },
        }),
      ).rejects.toMatchObject({ statusCode: 404 })
      expect(await rootUsers()).toHaveLength(0)
    } finally {
      fileDb.close()
    }
  })

  test("an existing account row is a generic 401 and no session", async () => {
    // Mutation captured: findUserByEmail without looking at account adopts
    // a password (or any provider) the admin planted on this address.
    const { fileDb, signIn, rootUsers } = rootTokenScenario()
    try {
      const now = new Date()
      const userId = generateId()
      await fileDb.db.insert(schema.user).values({
        createdAt: now,
        email: ROOT_USER_EMAIL,
        emailVerified: false,
        id: userId,
        name: "Planted",
        role: "user",
        updatedAt: now,
      })
      await fileDb.db.insert(schema.account).values({
        accountId: "gh-planted",
        createdAt: now,
        id: generateId(),
        issuer: "https://github.com",
        providerId: "github",
        updatedAt: now,
        userId,
      })
      const info = vi.spyOn(console, "info").mockImplementation(() => {})
      try {
        const response = await signIn(RT_TOKEN)
        expect(response.status).toBe(401)
        expect(cookieHeader(response)).not.toContain("session_token=")
        const deniedBody = await response.text()
        expect(deniedBody).not.toContain(RT_TOKEN)
        expect(deniedBody).not.toContain(ROOT_USER_EMAIL)
        const [row] = await rootUsers()
        expect(row?.emailVerified).toBe(false)
        expect(row?.name).toBe("Planted")
        const sessions = await fileDb.db
          .select()
          .from(schema.session)
          .where(eq(schema.session.userId, userId))
        expect(sessions).toHaveLength(0)
        const lines = info.mock.calls.map((args) =>
          args.map((part) => (typeof part === "string" ? part : "")).join(" "),
        )
        expect(lines).toContain("root-token sign-in denied (account exists)")
        expect(lines.join("\n")).not.toContain(RT_TOKEN)
        expect(lines.join("\n")).not.toContain(ROOT_USER_EMAIL)
        expect(lines.join("\n")).not.toContain(userId)
      } finally {
        info.mockRestore()
        await fileDb.db
          .delete(schema.account)
          .where(eq(schema.account.userId, userId))
        await fileDb.db
          .delete(schema.session)
          .where(eq(schema.session.userId, userId))
        await fileDb.db.delete(schema.user).where(eq(schema.user.id, userId))
      }
    } finally {
      fileDb.close()
    }
  })

  test("creates the root user once, then reuses it, with no password", async () => {
    const { fileDb, readSession, rootUsers, signIn, auth } = rootTokenScenario()
    try {
      const info = vi.spyOn(console, "info").mockImplementation(() => {})
      try {
        const first = await signIn(RT_TOKEN)
        expect(first.status).toBe(200)
        const setCookie = first.headers.getSetCookie().join("\n")
        expect(setCookie).toContain("__Secure-cinzel.session_token=")
        expect(setCookie).not.toContain(RT_TOKEN)

        const created = await rootUsers()
        expect(created).toHaveLength(1)
        expect(created[0]?.name).toBe(ROOT_USER_NAME)
        expect(created[0]?.emailVerified).toBe(true)
        const accounts = await fileDb.db
          .select()
          .from(schema.account)
          .where(eq(schema.account.userId, created[0]?.id ?? ""))
        expect(accounts).toHaveLength(0)

        const firstCookie = cookieHeader(first)
        const body = await readSession(firstCookie)
        expect(body?.user?.email).toBe(ROOT_USER_EMAIL)
        expect(body?.user?.name).toBe(ROOT_USER_NAME)
        expect(body?.user?.id).toBe(created[0]?.id)

        const firstSessions = await fileDb.db
          .select()
          .from(schema.session)
          .where(eq(schema.session.userId, created[0]?.id ?? ""))
        expect(firstSessions).toHaveLength(1)
        const ttlMs = expiresAtMs(firstSessions[0]?.expiresAt ?? 0) - Date.now()
        const twelveHours = 12 * 60 * 60 * 1000
        expect(ttlMs).toBeGreaterThan(twelveHours - 60_000)
        expect(ttlMs).toBeLessThan(twelveHours + 60_000)

        const second = await signIn(RT_TOKEN)
        expect(second.status).toBe(200)
        const again = await rootUsers()
        expect(again).toHaveLength(1)
        expect(again[0]?.id).toBe(created[0]?.id)

        // Mutation captured: leaving the previous session row alive keeps the
        // first cookie valid for the default 7 days.
        const live = await fileDb.db
          .select()
          .from(schema.session)
          .where(eq(schema.session.userId, created[0]?.id ?? ""))
        expect(live).toHaveLength(1)
        expect(await readSession(sessionTokenCookie(firstCookie))).toBeNull()
        const secondBody = await readSession(cookieHeader(second))
        expect(secondBody?.user?.id).toBe(created[0]?.id)

        const viaApi = await auth.api.signInRootToken({
          body: { token: RT_TOKEN },
          headers: new Headers({ origin: RT_APP_URL }),
        })
        expect(viaApi).toEqual({ ok: true })
        const afterApi = await fileDb.db
          .select()
          .from(schema.session)
          .where(eq(schema.session.userId, created[0]?.id ?? ""))
        expect(afterApi).toHaveLength(1)

        const denied = await signIn(RT_WRONG)
        expect(denied.status).toBe(401)
        const deniedBody = await denied.text()
        expect(deniedBody).not.toContain(RT_TOKEN)
        expect(deniedBody).not.toContain(RT_WRONG)
        expect(deniedBody).not.toContain(ROOT_USER_EMAIL)
        expect(await rootUsers()).toHaveLength(1)

        const lines = info.mock.calls.map((args) =>
          args.map((part) => (typeof part === "string" ? part : "")).join(" "),
        )
        const attempts = lines.filter((line) =>
          line.startsWith("root-token sign-in"),
        )
        const userId = created[0]?.id ?? ""
        expect(attempts).toEqual([
          `root-token sign-in ok ${userId}`,
          `root-token sign-in ok ${userId}`,
          `root-token sign-in ok ${userId}`,
          "root-token sign-in denied",
        ])
        expect(attempts.join("\n")).not.toContain(RT_TOKEN)
        expect(attempts.join("\n")).not.toContain(ROOT_USER_EMAIL)
      } finally {
        info.mockRestore()
      }
    } finally {
      fileDb.close()
    }
  })

  test("rate-limits /root-token/sign-in per IP", async () => {
    const { fileDb, signIn } = rootTokenScenario()
    try {
      const statuses: number[] = []
      for (let attempt = 0; attempt < 11; attempt += 1) {
        statuses.push((await signIn(RT_WRONG, "203.0.113.77")).status)
      }
      expect(statuses.slice(0, 10)).not.toContain(429)
      expect(statuses[10]).toBe(429)
    } finally {
      fileDb.close()
    }
  })
})
