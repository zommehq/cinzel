import { describe, expect, test } from "vitest"
import { resolveAuthSecret } from "./secret"

describe("Better Auth secret", () => {
  test("refuses the committed development secret outside local", () => {
    expect(() =>
      resolveAuthSecret({ BETTER_AUTH_SECRET: undefined, ENV: "production" }),
    ).toThrow("BETTER_AUTH_SECRET is required outside ENV=local")
  })

  test("refuses the fallback when a deploy omits ENV", () => {
    expect(() =>
      resolveAuthSecret({ BETTER_AUTH_SECRET: undefined, ENV: undefined }),
    ).toThrow("BETTER_AUTH_SECRET is required outside ENV=local")
  })

  test("uses an explicit secret in deployed environments", () => {
    expect(
      resolveAuthSecret({
        BETTER_AUTH_SECRET: "production-secret-at-least-32-characters",
        ENV: "production",
      }),
    ).toBe("production-secret-at-least-32-characters")
  })

  test("keeps the committed fallback limited to local development", () => {
    expect(
      resolveAuthSecret({ BETTER_AUTH_SECRET: undefined, ENV: "local" }),
    ).toBe("cinzel-local-dev-secret-min-32-chars")
  })
})
