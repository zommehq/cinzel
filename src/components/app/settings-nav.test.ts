import { describe, expect, test, vi } from "vitest"
import { SETTINGS_SECTIONS } from "@/lib/settings-sections"
import { isReturnableAppPath, returnableAppHref } from "./settings-nav-path"

/** The nav module reads the app route context and renders router links. */
vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  getRouteApi: () => ({ useRouteContext: () => ({ shell: undefined }) }),
  useNavigate: () => () => undefined,
  useRouter: () => ({ invalidate: () => Promise.resolve() }),
}))

const { settingsNavItems } = await import("./settings-nav")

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

describe("settings nav sections", () => {
  test("every nav item targets a modal section, and every section has an item", () => {
    // Mutation captured: removing "mcp" from SETTINGS_SECTIONS or from the
    // nav breaks this parity, leaving a section nobody can reach (or a nav
    // item whose search param the modal would read as closed).
    expect(settingsNavItems.map((item) => item.id).sort()).toEqual(
      [...SETTINGS_SECTIONS].sort(),
    )
  })

  test("the MCP guide sits next to the agents flow", () => {
    const ids = settingsNavItems.map((item) => item.id)
    expect(ids.indexOf("mcp")).toBe(ids.indexOf("agents") + 1)
  })
})
