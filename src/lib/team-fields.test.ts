import { describe, expect, test } from "vitest"
import { avatarColor, avatarColors } from "./avatar"
import {
  defaultTeamIcon,
  isTeamColor,
  isTeamIcon,
  teamColor,
  teamColors,
  teamIcons,
} from "./team-fields"

describe("team fields", () => {
  test("colors are exactly the avatar palette and the guard follows it", () => {
    // Mutation captured: a team color outside `avatar-*` has no
    // `bg-avatar-<color>` token to paint with.
    expect(teamColors).toEqual(avatarColors)
    for (const color of teamColors) expect(isTeamColor(color)).toBe(true)
    expect(isTeamColor("magenta")).toBe(false)
    expect(isTeamColor("")).toBe(false)
  })

  test("icons are a closed list with `users` as the default", () => {
    expect(new Set(teamIcons).size).toBe(teamIcons.length)
    expect(teamIcons).toContain(defaultTeamIcon)
    for (const icon of teamIcons) expect(isTeamIcon(icon)).toBe(true)
    expect(isTeamIcon("sparkles")).toBe(false)
    expect(isTeamIcon("Users")).toBe(false)
  })

  test("the default color is the avatar bucket of the team id", () => {
    // The migration backfill replicates the same hash in SQL, so any drift
    // here means old and new teams stop agreeing.
    for (let index = 0; index < 50; index += 1) {
      const id = `team-${index}`
      expect(teamColor(id)).toBe(avatarColor(id))
    }
  })
})
