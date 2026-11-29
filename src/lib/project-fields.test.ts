import { describe, expect, test } from "vitest"
import {
  daysSinceUpdate,
  healthState,
  healthStateKey,
  isProjectUpdateHealth,
  updateCadenceDays,
} from "./project-fields"

const day = 86_400_000

describe("project health state", () => {
  const now = new Date("2026-09-21T12:00:00Z")

  test("cadence is one week and only real healths can be posted", () => {
    expect(updateCadenceDays).toBe(7)
    expect(isProjectUpdateHealth("on_track")).toBe(true)
    expect(isProjectUpdateHealth("at_risk")).toBe(true)
    expect(isProjectUpdateHealth("off_track")).toBe(true)
    // `none` is the derived "never updated" state, not something to post.
    expect(isProjectUpdateHealth("none")).toBe(false)
    expect(isProjectUpdateHealth("green")).toBe(false)
  })

  test("never updated is none, whatever the stored health says", () => {
    expect(
      healthState(
        { health: "none", lastUpdateAt: null, status: "planned" },
        now,
      ),
    ).toBe("none")
    // A health left behind by the old hand-edited column carries no update.
    expect(
      healthState(
        { health: "on_track", lastUpdateAt: null, status: "in_progress" },
        now,
      ),
    ).toBe("none")
  })

  test("repeats the last update health while it is within the cadence", () => {
    const fresh = new Date(now.getTime() - 3 * day)
    expect(
      healthState(
        { health: "at_risk", lastUpdateAt: fresh, status: "in_progress" },
        now,
      ),
    ).toBe("at_risk")
    // Exactly seven days is still inside the cadence (`≤ 7`).
    const edge = new Date(now.getTime() - updateCadenceDays * day)
    expect(
      healthState(
        { health: "off_track", lastUpdateAt: edge, status: "paused" },
        now,
      ),
    ).toBe("off_track")
    // Milliseconds count, so a numeric timestamp works the same way.
    expect(
      healthState(
        { health: "on_track", lastUpdateAt: edge.getTime(), status: "planned" },
        now.getTime(),
      ),
    ).toBe("on_track")
  })

  test("flags a missing update after the cadence on active projects", () => {
    // Mutation captured: `>= 7` would flag the edge case above.
    const stale = new Date(now.getTime() - 8 * day)
    for (const status of ["planned", "in_progress", "paused"]) {
      expect(
        healthState({ health: "on_track", lastUpdateAt: stale, status }, now),
      ).toBe("missing_update")
    }
    const justPast = new Date(now.getTime() - updateCadenceDays * day - 1)
    expect(
      healthState(
        { health: "on_track", lastUpdateAt: justPast, status: "in_progress" },
        now,
      ),
    ).toBe("missing_update")
  })

  test("closed projects expect no update, with or without history", () => {
    const stale = new Date(now.getTime() - 30 * day)
    const fresh = new Date(now.getTime() - 1 * day)
    expect(
      healthState(
        { health: "on_track", lastUpdateAt: stale, status: "completed" },
        now,
      ),
    ).toBe("not_expected")
    expect(
      healthState(
        { health: "off_track", lastUpdateAt: fresh, status: "canceled" },
        now,
      ),
    ).toBe("not_expected")
    expect(
      healthState(
        { health: "none", lastUpdateAt: null, status: "completed" },
        now,
      ),
    ).toBe("not_expected")
  })

  test("maps every state to a catalog key", () => {
    expect(healthStateKey("none")).toBe("projectHealth.none")
    expect(healthStateKey("on_track")).toBe("projectHealth.on_track")
    expect(healthStateKey("missing_update")).toBe(
      "projectHealth.missing_update",
    )
    expect(healthStateKey("not_expected")).toBe("projectHealth.not_expected")
  })

  test("counts whole days since the last update", () => {
    expect(daysSinceUpdate(null, now)).toBeNull()
    expect(daysSinceUpdate(now, now)).toBe(0)
    expect(daysSinceUpdate(new Date(now.getTime() - 3 * day - 1000), now)).toBe(
      3,
    )
    expect(
      daysSinceUpdate(new Date(now.getTime() - 12 * day), now.getTime()),
    ).toBe(12)
  })
})
