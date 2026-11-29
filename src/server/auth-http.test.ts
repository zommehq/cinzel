import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { handleAuthRequest, isBlockedBetterAuthRequest } from "./auth-http"

const authHandler = vi.hoisted(() =>
  vi.fn(async (request: Request) => {
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as { token?: string } | null
    if (body && typeof body.token === "string") {
      // The node provider's `getEnv` reads `process.env`; the stub compares
      // against the same source the handler under test reads.
      if (body.token === process.env.CINZEL_ROOT_TOKEN) {
        return new Response(JSON.stringify({ ok: true }), {
          headers: {
            "set-cookie":
              "cinzel.session_token=session-value; Path=/; HttpOnly",
          },
          status: 200,
        })
      }
      return new Response(JSON.stringify({ message: "Unauthorized" }), {
        status: 401,
      })
    }
    return new Response(null, { status: 204 })
  }),
)

vi.mock("@/server/auth", () => ({
  createAuth: () => ({ handler: authHandler }),
}))

const rootToken = "r".repeat(32)

/**
 * The node provider's `getEnv` reads `process.env`, so the fixture lives
 * there: the required names are set once, and the root token is flipped per
 * test (absent = the 404 shape).
 */
function setRootToken(value: string | undefined) {
  if (value === undefined) delete process.env.CINZEL_ROOT_TOKEN
  else process.env.CINZEL_ROOT_TOKEN = value
}

beforeEach(() => {
  authHandler.mockClear()
  process.env.APP_URL = "https://cinzel.example"
  process.env.ENV = "local"
  process.env.BETTER_AUTH_SECRET = "auth-http-test-secret-32-characters"
  process.env.DATABASE_URL = "file:.data/auth-http-test.db"
  setRootToken(undefined)
})

describe("Better Auth HTTP boundary", () => {
  test.each([
    ["POST", "/auth/api-key/create"],
    ["POST", "/auth/api-key/update"],
    ["POST", "/auth/api-key/delete"],
    ["POST", "/auth/api-key/delete-all-expired-api-keys"],
    ["GET", "/auth/api-key/list"],
    ["GET", "/auth/api-key/get"],
    ["PUT", "/auth/api-key/create"],
    ["DELETE", "/auth/api-key/delete"],
  ])(
    "answers 404 to %s %s without reaching Better Auth",
    async (method, pathname) => {
      const response = await handleAuthRequest({
        request: new Request(`https://cinzel.example${pathname}`, {
          method,
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["GET", "/api/auth"],
    ["GET", "/api/auth/"],
    ["GET", "/api/auth/get-session"],
    ["POST", "/api/auth/sign-in/email"],
    ["POST", "/api/auth/api-key/create"],
    ["PUT", "/api/auth/api-key/delete"],
  ])(
    "answers 404 to retired %s %s without reaching Better Auth",
    async (method, pathname) => {
      const response = await handleAuthRequest({
        request: new Request(`https://cinzel.example${pathname}`, {
          method,
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["POST", "/auth/email-otp/send-verification-otp"],
    ["GET", "/auth/email-otp/send-verification-otp"],
    ["POST", "/auth/email-otp/request-password-reset"],
    ["GET", "/auth/email-otp/request-password-reset"],
    ["POST", "/auth/forget-password/email-otp"],
    ["GET", "/auth/forget-password/email-otp"],
    ["POST", "/auth/sign-in/email-otp"],
    ["GET", "/auth/sign-in/email-otp"],
    ["POST", "/auth/send-verification-email"],
    ["GET", "/auth/send-verification-email"],
  ])(
    "answers 404 to blocked OTP endpoint %s %s without reaching Better Auth",
    async (method, pathname) => {
      expect(isBlockedBetterAuthRequest(pathname)).toBe(true)

      const response = await handleAuthRequest({
        request: new Request(`https://cinzel.example${pathname}`, {
          method,
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["trailing slash", "/auth/email-otp/send-verification-otp/"],
    ["trailing slash", "/auth/email-otp/request-password-reset/"],
    ["trailing slash", "/auth/forget-password/email-otp/"],
    ["trailing slash", "/auth/sign-in/email-otp/"],
    ["trailing slash", "/auth/send-verification-email/"],
    ["uppercase", "/auth/Send-Verification-Email"],
    ["trailing slash", "/auth/api-key/create/"],
    ["repeated slashes", "/auth//email-otp//send-verification-otp"],
    ["repeated slashes", "/auth///email-otp/request-password-reset"],
    ["repeated slashes", "/auth//forget-password//email-otp/"],
    ["repeated slashes", "/auth//sign-in//email-otp"],
    ["repeated slashes", "/auth//api-key//create"],
    ["uppercase", "/auth/EMAIL-OTP/SEND-VERIFICATION-OTP"],
    ["uppercase", "/AUTH/email-otp/request-password-reset"],
    ["uppercase", "/auth/FORGET-PASSWORD/EMAIL-OTP"],
    ["uppercase", "/auth/SIGN-IN/EMAIL-OTP"],
    ["uppercase", "/AUTH/API-KEY/CREATE"],
    ["percent-encoding", "/auth/%65mail-otp/send-verification-otp"],
    ["percent-encoding", "/auth/email-otp/%73end-verification-otp"],
    ["percent-encoding", "/auth/%61pi-key/create"],
    ["dot segments", "/auth/email-otp/./send-verification-otp"],
    ["dot-dot segments", "/auth/foo/../email-otp/send-verification-otp"],
    [
      "encoded dot-dot",
      "/auth/email-otp/%2e%2e/email-otp/request-password-reset",
    ],
  ])(
    "answers 404 to path variant (%s) %s without reaching Better Auth",
    async (_variant, pathname) => {
      expect(isBlockedBetterAuthRequest(pathname)).toBe(true)

      const response = await handleAuthRequest({
        request: new Request(`https://cinzel.example${pathname}`, {
          method: "POST",
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["GET", "/auth/get-session"],
    ["POST", "/auth/sign-in/email"],
    ["POST", "/auth/sign-up/email"],
    ["POST", "/auth/email-otp/verify-email"],
    ["POST", "/auth/email-otp/check-verification-otp"],
    ["POST", "/auth/email-otp/reset-password"],
  ])("hands %s %s to Better Auth", async (method, pathname) => {
    expect(isBlockedBetterAuthRequest(pathname)).toBe(false)

    const response = await handleAuthRequest({
      request: new Request(`https://cinzel.example${pathname}`, { method }),
    })

    expect(response.status).toBe(204)
    expect(authHandler).toHaveBeenCalledTimes(1)
  })

  test("does not block look-alike paths outside the blocked routes", () => {
    expect(isBlockedBetterAuthRequest("/auth/api-keys")).toBe(false)
    expect(
      isBlockedBetterAuthRequest(
        "/auth/email-otp/send-verification-otp-extended",
      ),
    ).toBe(false)
  })

  test.each(["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "forwarded"])(
    "answers 404 to root-token sign-in when %s is present, without Better Auth",
    async (header) => {
      setRootToken(rootToken)
      const response = await handleAuthRequest({
        request: new Request("https://cinzel.example/auth/root-token/sign-in", {
          body: JSON.stringify({ token: rootToken }),
          headers: {
            "content-type": "application/json",
            [header]: header === "forwarded" ? "" : "203.0.113.7",
          },
          method: "POST",
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["uppercase", "/AUTH/ROOT-TOKEN/SIGN-IN"],
    ["trailing slash", "/auth/root-token/sign-in/"],
    ["percent-encoding", "/auth/root-token/%73ign-in"],
    ["repeated slashes", "/auth//root-token//sign-in"],
    ["dot-dot segments", "/auth/foo/../root-token/sign-in"],
    ["encoded dot-dot", "/auth/root-token/%2e%2e/root-token/sign-in"],
  ])(
    "answers 404 to a root-token path variant (%s) behind a proxy",
    async (_variant, pathname) => {
      setRootToken(rootToken)
      const response = await handleAuthRequest({
        request: new Request(`https://cinzel.example${pathname}`, {
          body: JSON.stringify({ token: rootToken }),
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.7",
          },
          method: "POST",
        }),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test.each([
    ["absent", undefined],
    ["short", "r".repeat(31)],
    ["blank", "   "],
  ])(
    "answers 404 to root-token sign-in when the token is %s",
    async (_label, value) => {
      setRootToken(value)
      const response = await handleAuthRequest({
        request: new Request(
          "https://cinzel.example/auth/root-token/sign-in/",
          {
            body: JSON.stringify({ token: rootToken }),
            headers: { "content-type": "application/json" },
            method: "POST",
          },
        ),
      })

      expect(response.status).toBe(404)
      expect(await response.text()).toBe("")
      expect(authHandler).not.toHaveBeenCalled()
    },
  )

  test("a direct request with the configured token reaches a session", async () => {
    setRootToken(rootToken)
    const response = await handleAuthRequest({
      request: new Request("https://cinzel.example/auth/root-token/sign-in", {
        body: JSON.stringify({ token: rootToken }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")).toContain(
      "cinzel.session_token=",
    )
    expect(authHandler).toHaveBeenCalledTimes(1)
  })

  test("a direct request with the wrong token is a generic 401", async () => {
    setRootToken(rootToken)
    const response = await handleAuthRequest({
      request: new Request("https://cinzel.example/auth/root-token/sign-in", {
        body: JSON.stringify({ token: `${rootToken}no` }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    })

    expect(response.status).toBe(401)
    const body = await response.text()
    expect(body).not.toContain(rootToken)
    expect(body).not.toContain("root@cinzel.local")
    expect(authHandler).toHaveBeenCalledTimes(1)
  })

  test("does not hide a look-alike of the root-token path", async () => {
    setRootToken(undefined)
    const response = await handleAuthRequest({
      request: new Request(
        "https://cinzel.example/auth/root-token/sign-in-extra",
        {
          headers: { "x-forwarded-for": "203.0.113.7" },
          method: "POST",
        },
      ),
    })

    expect(response.status).toBe(204)
    expect(authHandler).toHaveBeenCalledTimes(1)
  })

  test("does not treat a neighboring /api path as the retired mount", async () => {
    const response = await handleAuthRequest({
      request: new Request("https://cinzel.example/api/session"),
    })

    expect(response.status).toBe(204)
    expect(authHandler).toHaveBeenCalledTimes(1)
  })

  test("the generated route tree mounts /auth and not /api/auth", () => {
    const tree = readFileSync(
      new URL("../routeTree.gen.ts", import.meta.url),
      "utf8",
    )

    expect(tree).toContain("id: '/auth/$'")
    expect(tree).toContain("from './routes/auth/$'")
    expect(tree).not.toContain("'/api/auth")
  })
})
