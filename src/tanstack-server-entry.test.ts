import { afterEach, describe, expect, test, vi } from "vitest"

const keys = ["CINZEL_ROOT_TOKEN", "ENV", "NODE_ENV", "VITEST"] as const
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

rememberEnv()

afterEach(() => {
  restoreEnv()
  vi.restoreAllMocks()
})

describe("server entry", () => {
  test("warns once at boot when break-glass HTTP is disabled", async () => {
    // Mutation captured: removing the boot warning call leaves the server silent.
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})

    delete process.env.CINZEL_ROOT_TOKEN
    delete process.env.VITEST
    process.env.ENV = "production"
    process.env.NODE_ENV = "production"

    vi.resetModules()
    await import("./server")
    await import("./server")

    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]?.[0]).toBe(
      "break-glass HTTP is disabled (CINZEL_ROOT_TOKEN is unset or too short)",
    )
  })
})
