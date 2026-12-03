import { afterEach, describe, expect, test, vi } from "vitest"
import { defaultTelegramNotificationPreferences } from "@/lib/notification-fields"
import { UnauthorizedError } from "@/server/errors"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { confirmTelegramConnection } from "./commands/telegram-connection"

const { envState, getDb, requireWorkspaceMember } = vi.hoisted(() => ({
  /** Mutable env behind the mocked `@/server/env`: tests set the keys. */
  envState: {} as Record<string, string>,
  getDb: vi.fn(),
  requireWorkspaceMember: vi.fn(),
}))

vi.mock("@tanstack/react-start", () => {
  const builder = {
    handler: (handler: unknown) => handler,
    validator: () => builder,
  }
  return { createServerFn: () => builder }
})
vi.mock("@tanstack/react-start/server", () => ({
  deleteCookie: () => undefined,
  setCookie: () => undefined,
}))
vi.mock("@/server/env", () => ({ getEnv: () => envState }))
vi.mock("@/server/db-provider", () => ({ getDb }))
vi.mock("@/server/session", () => ({
  getSession: vi.fn(),
  listWorkspacesForSessionUser: vi.fn(),
  requireSession: vi.fn(),
  requireWorkspaceMember,
  setActiveWorkspaceCookie: vi.fn(),
}))

import {
  aiStatusForTransport,
  disconnectTelegramConnectionFn,
  getNotificationPreferencesFn,
  getTelegramNotificationsFn,
  listApiKeyAuditEventsFn,
  setNotificationPreferenceFn,
  startTelegramConnectionFn,
  telegramBotConfig,
  telegramDeepLink,
} from "./fns"

describe("AI status server function transport projection", () => {
  test("returns only enabled, provider, and model for configured states", () => {
    expect(
      aiStatusForTransport({
        ENV: "production",
        OPENCODE_CINZEL_API_KEY: "credential-must-not-escape",
        AI_BASE_URL: "https://user:password@example.test/v1",
        AI_MODEL: "model-test",
      }),
    ).toEqual({ enabled: true, model: "model-test", provider: "remote" })
    expect(aiStatusForTransport({ ENV: "production" })).toMatchObject({
      enabled: false,
      provider: null,
    })
    expect(aiStatusForTransport({ ENV: "local" })).toMatchObject({
      enabled: true,
      provider: "fake",
    })

    const serialized = JSON.stringify(
      aiStatusForTransport({
        ENV: "production",
        OPENCODE_CINZEL_API_KEY: "credential-must-not-escape",
        AI_BASE_URL: "https://user:password@example.test/v1",
      }),
    )
    expect(serialized).not.toContain("credential-must-not-escape")
    expect(serialized).not.toContain("password")
    expect(serialized).not.toContain("example.test")
  })
})

describe("API key audit server function", () => {
  test("requires a current workspace member before querying private events", async () => {
    // Mutation captured: bypassing requireWorkspaceMember would let unauthenticated and former members reach audit rows.
    const denied = new UnauthorizedError()
    requireWorkspaceMember.mockRejectedValueOnce(denied)
    getDb.mockClear()

    await expect(listApiKeyAuditEventsFn({ data: {} })).rejects.toMatchObject({
      key: "errors.common.unauthorized",
    })
    expect(getDb).not.toHaveBeenCalled()
  })

  test("does not expose SQL details when listing fails", async () => {
    const actor = {
      email: "owner@cinzel.local",
      kind: "human",
      role: "owner",
      userId: "owner-user",
      workspaceId: "owner-workspace",
    }
    requireWorkspaceMember.mockResolvedValueOnce({ actor })
    getDb.mockReturnValueOnce({
      select() {
        return this
      },
      from() {
        return this
      },
      where() {
        return this
      },
      orderBy() {
        return this
      },
      limit() {
        throw new Error("SELECT * FROM api_key_audit_event secret-column")
      },
    })

    await expect(
      listApiKeyAuditEventsFn({ data: { limit: 20 } }),
    ).rejects.toMatchObject({
      key: "errors.common.unknown",
      message: "errors.common.unknown",
      status: 500,
    })
  })
})

test("AI status advertises the first configured Gateway model with no provider credentials", () => {
  const env = {
    ENV: "production",
    AI_GATEWAY_API_KEY: "fixture-key",
    AI_CHAT_MODELS: " , vendor/a ,vendor/a, vendor/b ",
    AI_MODEL: "legacy",
  }
  expect(aiStatusForTransport(env)).toEqual({
    enabled: true,
    model: "vendor/a",
    provider: "remote",
  })
})

/**
 * CIN-76 settings surface: the functions run the real commands on a real
 * in-memory SQLite (loaded from `drizzle/*.sql`); only the session, the
 * provider and the env stay mocked.
 */
describe("Telegram notifications server functions", () => {
  const authSecret = "test-server-secret-0123456789abcdef-32"

  afterEach(() => {
    for (const key of Object.keys(envState)) delete envState[key]
    getDb.mockReset()
    requireWorkspaceMember.mockReset()
  })

  /** One workspace, one human member; the functions see them as the actor's. */
  async function fixture() {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    getDb.mockReturnValue(db)
    requireWorkspaceMember.mockResolvedValue({ actor: owner.actor })
    return { db, owner }
  }

  function configureBot() {
    // The section validates the whole runtime configuration, chat secret
    // included: the settings handlers and the scheduler share one check.
    envState.BETTER_AUTH_SECRET = authSecret
    envState.TELEGRAM_BOT_TOKEN = "12345:fixture-secret"
    envState.TELEGRAM_BOT_USERNAME = "cinzel_demo_bot"
  }

  test("reads the section as unavailable without the bot settings", async () => {
    await fixture()
    await expect(getTelegramNotificationsFn({ data: {} })).resolves.toEqual({
      available: false,
      expiresAt: null,
      generation: null,
      preferences: defaultTelegramNotificationPreferences(),
      state: "disconnected",
    })
  })

  test("start refuses to create a challenge when the bot is unconfigured", async () => {
    await fixture()
    await expect(startTelegramConnectionFn({ data: {} })).rejects.toMatchObject(
      {
        key: "errors.telegramConnection.botUnavailable",
      },
    )
    // The refusal left no pending link behind.
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toMatchObject({ available: false, state: "disconnected" })
  })

  test("a malformed token leaves the section unavailable and writes no challenge", async () => {
    // F2 at the handler level: the refusal happens before any write, so the
    // state stays exactly as it was (no pending challenge, nothing to
    // expire) and no transport is involved — the handlers make no fetch.
    await fixture()
    configureBot()
    for (const token of [
      "12345fixture-secret", // no separator (half-typed credential)
      "012345:fixture-secret", // public id with a leading zero
      "12345:fixture+secret", // invalid base64url character
    ]) {
      envState.TELEGRAM_BOT_TOKEN = token
      await expect(
        getTelegramNotificationsFn({ data: {} }),
      ).resolves.toMatchObject({ available: false })
      await expect(
        startTelegramConnectionFn({ data: {} }),
      ).rejects.toMatchObject({
        key: "errors.telegramConnection.botUnavailable",
      })
      // The refused start left no challenge behind: still disconnected, no expiry.
      await expect(
        getTelegramNotificationsFn({ data: {} }),
      ).resolves.toMatchObject({
        available: false,
        expiresAt: null,
        state: "disconnected",
      })
    }
    // A connected link survives a later misconfiguration and still revokes.
    envState.TELEGRAM_BOT_TOKEN = "12345:fixture-secret"
    const started = await startTelegramConnectionFn({ data: {} })
    expect(started.state).toBe("pending")
    envState.TELEGRAM_BOT_TOKEN = "012345:fixture-secret"
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toMatchObject({ available: false, state: "pending" })
    await expect(disconnectTelegramConnectionFn({ data: {} })).resolves.toEqual(
      { state: "disconnected" },
    )
  })

  test("only a plain bot username with a token configures the integration", () => {
    const token = "12345:fixture-secret"
    expect(
      telegramBotConfig({
        BETTER_AUTH_SECRET: authSecret,
        TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_BOT_USERNAME: " cinzel_bot ",
      }),
    ).toEqual({
      token,
      username: "cinzel_bot",
    })
    // Hostile or reshaped inputs: one segment, letter first, ASCII only.
    for (const username of [
      "@cinzel_bot",
      "https://t.me/cinzel_bot",
      "t.me/cinzel_bot",
      "cinzel_bot/extra",
      "9lives_bot",
      "cinzel bot",
      "cinzel.bot",
      "_leading",
      "x".repeat(33),
      "",
    ]) {
      expect(
        telegramBotConfig({
          BETTER_AUTH_SECRET: authSecret,
          TELEGRAM_BOT_TOKEN: token,
          TELEGRAM_BOT_USERNAME: username,
        }),
      ).toBeNull()
    }
    expect(
      telegramBotConfig({
        BETTER_AUTH_SECRET: authSecret,
        TELEGRAM_BOT_USERNAME: "cinzel_bot",
      }),
    ).toBeNull()
    expect(
      telegramBotConfig({
        BETTER_AUTH_SECRET: authSecret,
        TELEGRAM_BOT_TOKEN: "  ",
        TELEGRAM_BOT_USERNAME: " ",
      }),
    ).toBeNull()
    expect(telegramBotConfig({ BETTER_AUTH_SECRET: authSecret })).toBeNull()
    // The shared check needs the chat secret: blank is the scheduler's
    // `off`, so the section reads unavailable, never available. (A wholly
    // absent key is covered by the handler reads below, whose env has none.)
    expect(
      telegramBotConfig({
        BETTER_AUTH_SECRET: "",
        TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_BOT_USERNAME: "Bot_1",
      }),
    ).toBeNull()
    expect(
      telegramBotConfig({
        BETTER_AUTH_SECRET: authSecret,
        TELEGRAM_BOT_TOKEN: token,
        TELEGRAM_BOT_USERNAME: "Bot_1",
      }),
    ).not.toBeNull()
  })

  test("a token shape the adapter would refuse never configures the section", () => {
    // F2: the settings section shares the scheduler's token validation, so a
    // half-typed credential reads unavailable here exactly as `off` on the
    // tick — never available-and-off. Each case keeps a valid username and
    // secret; only the token is wrong.
    for (const token of [
      "12345fixture-secret", // no separator
      "12345:", // secret part missing
      "012345:fixture-secret", // public id with a leading zero
      `${"1".repeat(21)}:fixture-secret`, // public id past 20 digits
      "12345:fixture secret", // space is not base64url
      "12345:fixture+secret", // plus is not base64url
      "12345:fixture.secret", // dot is not base64url
      "12345:fixture-secret!", // exclamation is not base64url
      `12345:${"a".repeat(65)}`, // secret part past 64 chars
    ]) {
      expect(
        telegramBotConfig({
          BETTER_AUTH_SECRET: authSecret,
          TELEGRAM_BOT_TOKEN: token,
          TELEGRAM_BOT_USERNAME: "cinzel_bot",
        }),
        token,
      ).toBeNull()
    }
  })

  test("the deep link is fixed-origin https://t.me with the start parameter", () => {
    expect(
      telegramDeepLink(
        { token: "unused", username: "cinzel_demo_bot" },
        "AbC_-9x",
      ),
    ).toBe("https://t.me/cinzel_demo_bot?start=AbC_-9x")
  })

  test("start hands the fresh link once, the read stays pending without internals", async () => {
    await fixture()
    configureBot()
    const started = await startTelegramConnectionFn({ data: {} })
    expect(started.state).toBe("pending")
    expect(started.url).toMatch(
      /^https:\/\/t\.me\/cinzel_demo_bot\?start=[A-Za-z0-9_-]{22}$/,
    )
    // The command's real 10-minute expiry crosses; the code does not return.
    expect(started.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
      10 * 60_000,
    )
    expect(started).not.toHaveProperty("code")
    expect(started).not.toHaveProperty("connectionId")
    expect(JSON.stringify(started)).not.toContain("fixture-secret")
    // The response ties the one-shot URL to its opaque generation, without
    // repeating the code it carries inside the URL.
    const code = new URL(started.url).searchParams.get("start") ?? ""
    expect(started.generation).toMatch(/^[A-Za-z0-9_-]{16}$/)
    expect(started.generation).not.toBe(code)
    expect(started.url).not.toContain(started.generation)

    const view = await getTelegramNotificationsFn({ data: {} })
    expect(view.available).toBe(true)
    expect(view.state).toBe("pending")
    expect(view.expiresAt).toBeInstanceOf(Date)
    // The pending read names the very generation the start handed out.
    expect(view.generation).toBe(started.generation)
    // The read carries no challenge, chat, secret, cipher or internal id.
    const serialized = JSON.stringify(view)
    expect(serialized).not.toContain("fixture-secret")
    expect(serialized).not.toContain(code)
    expect(serialized).not.toMatch(/start=[A-Za-z0-9_-]{22}/)
    expect(serialized).not.toMatch(/connectionId|chatId|cipher/i)

    // A rotation (a second tab regenerating) moves the read to another
    // generation while the link identity and the URL of the first start
    // stay exactly what they were.
    const rotated = await startTelegramConnectionFn({ data: {} })
    expect(rotated.generation).not.toBe(started.generation)
    const afterRotate = await getTelegramNotificationsFn({ data: {} })
    expect(afterRotate.generation).toBe(rotated.generation)
    expect(afterRotate.state).toBe("pending")
  })

  test("the read follows the link to connected and back to disconnected", async () => {
    const { db } = await fixture()
    configureBot()
    const started = await startTelegramConnectionFn({ data: {} })
    const code = new URL(started.url).searchParams.get("start") ?? ""
    await confirmTelegramConnection(db, {
      authSecret,
      chatId: "6123456789",
      code,
    })
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toMatchObject({
      available: true,
      expiresAt: null,
      generation: null,
      state: "connected",
    })

    await expect(disconnectTelegramConnectionFn({ data: {} })).resolves.toEqual(
      { state: "disconnected" },
    )
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toMatchObject({ expiresAt: null, state: "disconnected" })
  })

  test("disconnect works after the bot goes unconfigured", async () => {
    await fixture()
    configureBot()
    await startTelegramConnectionFn({ data: {} })
    delete envState.TELEGRAM_BOT_TOKEN
    delete envState.TELEGRAM_BOT_USERNAME
    await expect(disconnectTelegramConnectionFn({ data: {} })).resolves.toEqual(
      { state: "disconnected" },
    )
    // The read still reports the integration unavailable, link gone.
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toMatchObject({ available: false, state: "disconnected" })
  })

  test("the channel routes preference writes and the channels stay independent", async () => {
    await fixture()
    // Legacy call shape (no channel): the inbox, response unchanged.
    await expect(
      setNotificationPreferenceFn({
        data: { enabled: false, event: "assigned" },
      }),
    ).resolves.toEqual({ enabled: false, event: "assigned" })
    await expect(
      setNotificationPreferenceFn({
        data: { channel: "telegram", enabled: true, event: "assigned" },
      }),
    ).resolves.toEqual({ enabled: true, event: "assigned" })

    const inbox = await getNotificationPreferencesFn({ data: {} })
    expect(inbox.assigned).toBe(false)
    const telegramView = await getTelegramNotificationsFn({ data: {} })
    expect(telegramView.preferences.assigned).toBe(true)

    // Turning the telegram opt-in back off leaves the inbox choice alone.
    await setNotificationPreferenceFn({
      data: { channel: "telegram", enabled: false, event: "assigned" },
    })
    await expect(
      getNotificationPreferencesFn({ data: {} }),
    ).resolves.toHaveProperty("assigned", false)
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toHaveProperty(["preferences", "assigned"], false)
    // And an explicit inbox channel behaves as the legacy one.
    await expect(
      setNotificationPreferenceFn({
        data: { channel: "inbox", enabled: true, event: "mentioned" },
      }),
    ).resolves.toEqual({ enabled: true, event: "mentioned" })
    await expect(
      getTelegramNotificationsFn({ data: {} }),
    ).resolves.toHaveProperty(["preferences", "mentioned"], false)
  })
})
