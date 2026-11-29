import { describe, expect, test, vi } from "vitest"
import { UnauthorizedError } from "@/server/errors"

const { getDb, requireWorkspaceMember } = vi.hoisted(() => ({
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
vi.mock("@/server/env", () => ({ getEnv: () => ({}) }))
vi.mock("@/server/db-provider", () => ({ getDb }))
vi.mock("@/server/session", () => ({
  getSession: vi.fn(),
  listWorkspacesForSessionUser: vi.fn(),
  requireSession: vi.fn(),
  requireWorkspaceMember,
  setActiveWorkspaceCookie: vi.fn(),
}))

import { aiStatusForTransport, listApiKeyAuditEventsFn } from "./fns"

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
