import { describe, expect, test } from "vitest"
import { assistantInitialContext } from "./agent-fields"

describe("assistantInitialContext (the page's resolved URL context)", () => {
  test("a fresh deep link seeds its resolved context and client navigation replaces it", () => {
    expect(assistantInitialContext("project:a", ["project:a"])).toBe(
      "project:a",
    )
    expect(assistantInitialContext("issue:b", ["issue:b"])).toBe("issue:b")
  })
  test("clearing the URL seeds no chip; a later deep link still wins", () => {
    expect(assistantInitialContext(undefined, ["project:a"])).toBe("none")
    expect(assistantInitialContext("project:b", ["project:b"])).toBe(
      "project:b",
    )
  })
  test("an obsolete choice after a workspace switch is refused with a valid new-workspace control", () => {
    expect(assistantInitialContext("project:a", ["project:c"])).toBe("none")
    expect(assistantInitialContext("project:c", ["project:c"])).toBe(
      "project:c",
    )
    expect(assistantInitialContext("project:a", [])).toBe("none")
  })
})
