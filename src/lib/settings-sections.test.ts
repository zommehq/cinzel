import { describe, expect, test } from "vitest"
import {
  settingsFromLegacyPath,
  settingsHref,
  validateSettingsSearch,
  withoutSettingsSearch,
} from "./settings-sections"

describe("settings modal search", () => {
  test("an unknown section reads as closed and a skill needs the skills section", () => {
    expect(validateSettingsSearch({ settings: "members" })).toStrictEqual({
      settings: "members",
    })
    expect(validateSettingsSearch({ settings: "webhooks" })).toStrictEqual({
      settings: "webhooks",
    })
    expect(validateSettingsSearch({ settings: "billing" })).toStrictEqual({})
    expect(validateSettingsSearch({ team: "t" })).toStrictEqual({})
    expect(
      validateSettingsSearch({ settings: "profile", skill: "abc" }),
    ).toStrictEqual({ settings: "profile" })
    expect(
      validateSettingsSearch({ settings: "skills", skill: "a-b_1" }),
    ).toEqual({ settings: "skills", skill: "a-b_1" })
    expect(
      validateSettingsSearch({ settings: "skills", skill: "../evil" }),
    ).toStrictEqual({ settings: "skills" })
  })

  test("the MCP guide is an openable modal section", () => {
    expect(validateSettingsSearch({ settings: "mcp" })).toStrictEqual({
      settings: "mcp",
    })
    expect(settingsFromLegacyPath("/settings/mcp")).toEqual({ section: "mcp" })
    expect(settingsHref("/issues", "mcp")).toBe("/issues?settings=mcp")
  })

  test("the page's loader deps never carry the modal's keys", () => {
    expect(
      withoutSettingsSearch({
        settings: "labels",
        skill: undefined,
        team: "t",
      }),
    ).toEqual({ team: "t" })
    const plain = { team: "t" }
    expect(withoutSettingsSearch(plain)).toBe(plain)
  })
})

describe("old /settings deep links", () => {
  test("map to the section the path stood for", () => {
    expect(settingsFromLegacyPath("/settings")).toEqual({ section: "profile" })
    expect(settingsFromLegacyPath("/settings/api-keys")).toEqual({
      section: "api-keys",
    })
    expect(settingsFromLegacyPath("/settings/skills/123e4567")).toEqual({
      section: "skills",
      skill: "123e4567",
    })
    expect(settingsFromLegacyPath("/settings/unknown")).toEqual({
      section: "profile",
    })
  })

  test("open the modal over the base href, replacing old settings params", () => {
    expect(settingsHref("/issues", "members")).toBe("/issues?settings=members")
    expect(
      settingsHref("/issues?team=t1&settings=labels&skill=x", "skills", "s1"),
    ).toBe("/issues?team=t1&settings=skills&skill=s1")
    expect(settingsHref("/inbox?settings=skills&skill=x", "profile")).toBe(
      "/inbox?settings=profile",
    )
  })
})
