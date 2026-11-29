import { describe, expect, test } from "vitest"
import {
  myIssuesTabs,
  parsePreferenceValue,
  preferenceSpec,
  resetSidebarResize,
  resolveSidebarResize,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_WIDTH_KEY,
  serializePreferenceValue,
  sidebarSectionKey,
  sidebarSections,
  teamCyclesKey,
  teamSectionKey,
  viewsTabs,
} from "./preference-fields"

describe("preferenceSpec", () => {
  test("knows every sidebar section, the team subtree and the tab enums", () => {
    for (const section of sidebarSections) {
      expect(preferenceSpec(sidebarSectionKey(section))).toEqual({
        kind: "boolean",
      })
    }
    const teamId = "0b1d2a3c-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    expect(preferenceSpec(teamSectionKey(teamId))).toEqual({
      kind: "boolean",
      teamId,
    })
    expect(preferenceSpec(teamCyclesKey(teamId))).toEqual({
      kind: "boolean",
      teamId,
    })
    // "Views" is an item of the Workspace section, not a section of its own.
    expect(sidebarSections).not.toContain("views")
    expect(preferenceSpec("myIssues.tab")).toEqual({
      kind: "enum",
      values: myIssuesTabs,
    })
    expect(preferenceSpec(SIDEBAR_COLLAPSED_KEY)).toEqual({
      kind: "boolean",
    })
    expect(preferenceSpec(SIDEBAR_WIDTH_KEY)).toEqual({
      kind: "integer",
      max: 400,
      min: 200,
    })
    expect(preferenceSpec("views.tab")).toEqual({
      kind: "enum",
      values: viewsTabs,
    })
  })

  test("rejects anything outside the catalog", () => {
    // Mutation captured: a prefix-only check would let `sidebar.collapsed.x`
    // or a team key with an empty/odd id through.
    for (const key of [
      "",
      "theme",
      "sidebar.collapsed.extra",
      "sidebar.collapsed.",
      "sidebar.collapsed.x",
      "sidebar.collapsed.views",
      "sidebar.collapsed.team.",
      "sidebar.collapsed.team.a b",
      "sidebar.collapsed.cycles.",
      "sidebar.collapsed.cycles.a b",
      "sidebar.collapsed.cycles",
      `sidebar.collapsed.team.${"a".repeat(65)}`,
      "myIssues.tab.extra",
      "VIEWS.TAB",
    ]) {
      expect(preferenceSpec(key), key).toBeNull()
    }
  })
})

describe("parsePreferenceValue", () => {
  test("round-trips booleans and enum tokens through their stored form", () => {
    expect(parsePreferenceValue("views.tab", "projects")).toBe("projects")
    expect(parsePreferenceValue("myIssues.tab", "activity")).toBe("activity")
    for (const value of [true, false]) {
      expect(
        parsePreferenceValue(
          sidebarSectionKey("favorites"),
          serializePreferenceValue(value),
        ),
      ).toBe(value)
    }
  })

  test("is null for a value that does not fit the key or an unknown key", () => {
    expect(parsePreferenceValue("views.tab", "true")).toBeNull()
    expect(parsePreferenceValue("views.tab", "initiatives")).toBeNull()
    expect(parsePreferenceValue(sidebarSectionKey("teams"), "1")).toBeNull()
    expect(parsePreferenceValue(sidebarSectionKey("teams"), "")).toBeNull()
    expect(parsePreferenceValue("theme", "dark")).toBeNull()
    expect(parsePreferenceValue(SIDEBAR_COLLAPSED_KEY, "1")).toBeNull()
    // Mutation captured: dropping the width range or integer check stores invalid sidebar sizes.
    for (const value of ["199", "401", "220.5", "wide"]) {
      expect(parsePreferenceValue(SIDEBAR_WIDTH_KEY, value)).toBeNull()
    }
  })

  test("accepts the two sidebar values in their stored form", () => {
    expect(parsePreferenceValue(SIDEBAR_COLLAPSED_KEY, "true")).toBe(true)
    expect(parsePreferenceValue(SIDEBAR_COLLAPSED_KEY, "false")).toBe(false)
    expect(parsePreferenceValue(SIDEBAR_WIDTH_KEY, "200")).toBe(200)
    expect(parsePreferenceValue(SIDEBAR_WIDTH_KEY, "400")).toBe(400)
  })
})

describe("sidebar resize bounds", () => {
  test("clamps dragged widths and collapses below the threshold", () => {
    // Mutation captured: removing the clamp or changing the threshold changes the requested sidebar geometry.
    expect(resolveSidebarResize(240, 120)).toEqual({
      collapsed: true,
      width: 240,
    })
    expect(resolveSidebarResize(220, 160)).toEqual({
      collapsed: false,
      width: 200,
    })
    expect(resolveSidebarResize(220, 287)).toEqual({
      collapsed: false,
      width: 287,
    })
    expect(resolveSidebarResize(220, 800)).toEqual({
      collapsed: false,
      width: 400,
    })
  })

  test("double-click reset returns to the default width", () => {
    expect(resetSidebarResize()).toEqual({ collapsed: false, width: 220 })
  })
})
