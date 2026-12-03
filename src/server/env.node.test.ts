import { afterEach, describe, expect, test, vi } from "vitest"
import { getEnv, warnIfRootTokenDisabled } from "./env.node"

const keys = [
  "ENV",
  "APP_URL",
  "BETTER_AUTH_SECRET",
  "DATABASE_URL",
  "DATABASE_AUTH_TOKEN",
  "TRUSTED_ORIGINS",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "AUTH_EMAIL_FROM",
  "AUTH_SIGNUP",
  "AUTH_IP_HEADERS",
  "COLLAB_LIVE_RPC_SECRET",
  "COLLAB_LIVE_RPC_URL",
  "PLANNER_MCP_API_KEY",
  "CINZEL_MCP_API_KEY",
  "ROOT_TOKEN",
  "CINZEL_ROOT_TOKEN",
  "OPENCODE_PLANNER_API_KEY",
  "OPENCODE_CINZEL_API_KEY",
  "AI_API",
  "AI_API_KEY",
  "AI_BASE_URL",
  "AI_EMBEDDINGS_DIMENSIONS",
  "AI_EMBEDDINGS_MODEL",
  "AI_MODEL",
  "AI_TRANSCRIPTION_MODEL",
  "AI_PROVIDER",
  "TELEGRAM_BOT_USERNAME",
  "TELEGRAM_BOT_TOKEN",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_BINDINGS",
  "NODE_ENV",
  "VITEST",
  "VITEST_POOL_ID",
  "VITEST_WORKER_ID",
] as const

const saved = new Map<string, string | undefined>()

function rememberEnv() {
  for (const key of keys) saved.set(key, process.env[key])
}

function restoreEnv() {
  for (const key of keys) {
    const value = saved.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

function clearEnv() {
  for (const key of keys) delete process.env[key]
}

rememberEnv()

afterEach(() => {
  restoreEnv()
  vi.restoreAllMocks()
})

describe("env.node", () => {
  test("names every missing required variable and does not echo values", () => {
    clearEnv()
    process.env.BETTER_AUTH_SECRET = "super-secret-value-should-not-leak"
    process.env.DATABASE_URL = "libsql://db.example"

    expect(() => getEnv()).toThrow("Missing environment variable: APP_URL")
    try {
      getEnv()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).not.toContain("super-secret-value-should-not-leak")
      expect(message).not.toContain("libsql://db.example")
    }
  })

  test("returns the populated env and defaults ENV to production", () => {
    clearEnv()
    process.env.APP_URL = " https://cinzel.example "
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"
    process.env.DATABASE_AUTH_TOKEN = "token-value"
    process.env.TRUSTED_ORIGINS = "https://cinzel.example"
    process.env.CINZEL_MCP_API_KEY = " cinzel-mcp-key "
    process.env.OPENCODE_CINZEL_API_KEY = " cinzel-ai-key "
    process.env.AI_API_KEY = " gateway-key "
    process.env.PLANNER_MCP_API_KEY = "legacy-mcp-key"
    process.env.OPENCODE_PLANNER_API_KEY = "legacy-ai-key"

    expect(getEnv()).toEqual({
      AI_API: undefined,
      AI_API_KEY: "gateway-key",
      AI_BASE_URL: undefined,
      AI_EMBEDDINGS_DIMENSIONS: undefined,
      AI_EMBEDDINGS_MODEL: undefined,
      AI_MODEL: undefined,
      AI_TRANSCRIPTION_MODEL: undefined,
      AI_PROVIDER: undefined,
      APP_URL: "https://cinzel.example",
      AUTH_EMAIL_FROM: undefined,
      AUTH_IP_HEADERS: undefined,
      AUTH_SIGNUP: undefined,
      BETTER_AUTH_SECRET: "secret-value",
      CLOUDFLARE_ACCOUNT_ID: undefined,
      CLOUDFLARE_EMAIL_API_TOKEN: undefined,
      COLLAB_LIVE_RPC_SECRET: undefined,
      COLLAB_LIVE_RPC_URL: undefined,
      DATABASE_AUTH_TOKEN: "token-value",
      DATABASE_URL: "libsql://db.example",
      GITHUB_APP_BINDINGS: undefined,
      GITHUB_APP_ID: undefined,
      GITHUB_APP_PRIVATE_KEY: undefined,
      ENV: "production",
      CINZEL_MCP_API_KEY: "cinzel-mcp-key",
      OPENCODE_CINZEL_API_KEY: "cinzel-ai-key",
      CINZEL_ROOT_TOKEN: undefined,
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_BOT_USERNAME: undefined,
      TRUSTED_ORIGINS: "https://cinzel.example",
    })

    process.env.ENV = "local"
    expect(getEnv().ENV).toBe("local")
  })

  test("reads the Telegram bot settings trimmed and undefined when blank", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"

    process.env.TELEGRAM_BOT_USERNAME = " cinzel_demo_bot "
    process.env.TELEGRAM_BOT_TOKEN = " 123456:token-value "
    expect(getEnv()).toMatchObject({
      TELEGRAM_BOT_TOKEN: "123456:token-value",
      TELEGRAM_BOT_USERNAME: "cinzel_demo_bot",
    })

    process.env.TELEGRAM_BOT_USERNAME = "   "
    expect(getEnv()).toMatchObject({
      TELEGRAM_BOT_TOKEN: "123456:token-value",
      TELEGRAM_BOT_USERNAME: undefined,
    })
  })

  test("reads the GitHub App settings trimmed and undefined when blank", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"

    process.env.GITHUB_APP_ID = " 777 "
    process.env.GITHUB_APP_PRIVATE_KEY =
      " -----BEGIN PRIVATE KEY----------END PRIVATE KEY----- "
    process.env.GITHUB_APP_BINDINGS = ' [{"workspaceId":"x"}] '
    expect(getEnv()).toMatchObject({
      GITHUB_APP_BINDINGS: '[{"workspaceId":"x"}]',
      GITHUB_APP_ID: "777",
      GITHUB_APP_PRIVATE_KEY:
        "-----BEGIN PRIVATE KEY----------END PRIVATE KEY-----",
    })

    // Blank is absent: the optional trio never reaches the parser as "".
    process.env.GITHUB_APP_ID = "   "
    process.env.GITHUB_APP_PRIVATE_KEY = ""
    expect(getEnv()).toMatchObject({
      GITHUB_APP_ID: undefined,
      GITHUB_APP_PRIVATE_KEY: undefined,
    })
  })

  test("passes AUTH_SIGNUP through and refuses unknown values", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"

    process.env.AUTH_SIGNUP = "invite"
    expect(getEnv().AUTH_SIGNUP).toBe("invite")

    process.env.AUTH_SIGNUP = "closed"
    expect(() => getEnv()).toThrow("AUTH_SIGNUP")
  })

  test("passes AUTH_IP_HEADERS through after trimming surrounding whitespace", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"
    process.env.AUTH_IP_HEADERS = "  x-real-ip, x-forwarded-for  "

    expect(getEnv().AUTH_IP_HEADERS).toBe("x-real-ip, x-forwarded-for")
  })

  test("reads CINZEL_ROOT_TOKEN and still returns a short value", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"

    process.env.CINZEL_ROOT_TOKEN = `  ${"r".repeat(32)}  `
    process.env.ROOT_TOKEN = "legacy-root-token"
    expect(getEnv().CINZEL_ROOT_TOKEN).toBe("r".repeat(32))

    process.env.CINZEL_ROOT_TOKEN = "short"
    expect(getEnv().CINZEL_ROOT_TOKEN).toBe("short")
  })

  test("leaves the live-room bridge unset without its variables", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"

    const env = getEnv()
    expect(env.COLLAB_LIVE_RPC_SECRET).toBeUndefined()
    expect(env.COLLAB_LIVE_RPC_URL).toBeUndefined()
  })

  test("passes the live-room secret and hub URL through after trimming", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"
    process.env.COLLAB_LIVE_RPC_SECRET = `  ${"s".repeat(32)}  `
    process.env.COLLAB_LIVE_RPC_URL = " http://127.0.0.1:3001 "

    expect(getEnv().COLLAB_LIVE_RPC_SECRET).toBe("s".repeat(32))
    expect(getEnv().COLLAB_LIVE_RPC_URL).toBe("http://127.0.0.1:3001")
  })

  test("refuses a short live-room secret by name and does not echo it", () => {
    clearEnv()
    process.env.APP_URL = "https://cinzel.example"
    process.env.BETTER_AUTH_SECRET = "secret-value"
    process.env.DATABASE_URL = "libsql://db.example"
    process.env.COLLAB_LIVE_RPC_SECRET = "too-short-bridge-secret"

    expect(() => getEnv()).toThrow("COLLAB_LIVE_RPC_SECRET")
    try {
      getEnv()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).not.toContain("too-short-bridge-secret")
    }
  })

  test("does not warn in local or test runtimes", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    clearEnv()
    process.env.ENV = "local"
    warnIfRootTokenDisabled()

    process.env.ENV = "production"
    process.env.NODE_ENV = "test"
    warnIfRootTokenDisabled()

    expect(warning).not.toHaveBeenCalled()
  })

  test("warns once when the root token is unset", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    clearEnv()
    process.env.ENV = "production"
    process.env.NODE_ENV = "production"
    delete process.env.VITEST

    warnIfRootTokenDisabled()
    warnIfRootTokenDisabled()

    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]?.[0]).toContain("break-glass HTTP is disabled")
  })

  test("warns once when the root token is too short", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    clearEnv()
    process.env.ENV = "production"
    process.env.NODE_ENV = "production"
    delete process.env.VITEST
    process.env.CINZEL_ROOT_TOKEN = "secret-token-value"

    vi.resetModules()
    const freshEnv = await import("./env.node")
    freshEnv.warnIfRootTokenDisabled()
    freshEnv.warnIfRootTokenDisabled()

    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]?.[0]).toContain("break-glass HTTP is disabled")
    expect(warning.mock.calls[0]?.[0]).not.toContain("secret-token-value")
  })

  test("does not warn when the root token is configured", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    clearEnv()
    process.env.ENV = "production"
    process.env.NODE_ENV = "production"
    delete process.env.VITEST
    const token = "v".repeat(32)
    process.env.CINZEL_ROOT_TOKEN = `  ${token}  `

    vi.resetModules()
    const freshEnv = await import("./env.node")
    freshEnv.warnIfRootTokenDisabled()
    freshEnv.warnIfRootTokenDisabled()

    expect(warning).not.toHaveBeenCalled()
    expect(warning.mock.calls.flat().join("\n")).not.toContain(token)
  })
})
