import { describe, expect, test } from "vitest"
import { resolveTheme } from "./theme"

describe("theme", () => {
  test("system follows the OS, explicit prefs win", () => {
    // Mutation captured: treating "system" as light would ignore OS dark mode.
    expect(resolveTheme("system", true)).toBe("dark")
    expect(resolveTheme("system", false)).toBe("light")
    expect(resolveTheme("light", true)).toBe("light")
    expect(resolveTheme("dark", false)).toBe("dark")
  })
})
