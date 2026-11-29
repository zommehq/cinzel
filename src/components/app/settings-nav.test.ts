import { describe, expect, test } from "vitest"
import { isReturnableAppPath, returnableAppHref } from "./settings-nav-path"

describe("settings return path", () => {
  test("accepts an allowed app section and rejects unrelated paths", () => {
    // Mutation captured: removing the allowlist would permit settings or external paths.
    const legacyAppPath = ["/", "app", "/issues"].join("")
    expect(isReturnableAppPath("/issues/x")).toBe(true)
    for (const path of [
      "/settings/profile",
      "/onboarding",
      "/sign-in",
      "/auth/x",
      "/mcp",
      legacyAppPath,
      "//evil",
    ]) {
      expect(isReturnableAppPath(path)).toBe(false)
    }
  })

  test("keeps safe queries and rejects unsafe query content", () => {
    // Mutation captured: dropping query validation persists unsafe return targets.
    expect(returnableAppHref("/issues/x?filter=open")).toBe(
      "/issues/x?filter=open",
    )
    expect(returnableAppHref("/issues/x?next=//evil")).toBeNull()
    expect(returnableAppHref("/issues/x?next=..%2Fevil")).toBeNull()
  })
})
