import { describe, expect, test } from "vitest"
import {
  cycleRangesOverlap,
  cycleState,
  isCycleRange,
  suggestNextCycleDates,
  weekOf,
  weekStartingOnOrAfter,
} from "./cycle-fields"

describe("cycle fields", () => {
  test("derives the state from completion first, then from the dates", () => {
    // Mutation captured: checking dates before `completedAt` would report a
    // completed cycle as active while its week is running.
    const week = { endDate: "2026-09-27", startDate: "2026-09-21" }
    expect(cycleState({ ...week, completedAt: null }, "2026-09-21")).toBe(
      "active",
    )
    expect(cycleState({ ...week, completedAt: null }, "2026-09-27")).toBe(
      "active",
    )
    expect(cycleState({ ...week, completedAt: null }, "2026-09-20")).toBe(
      "upcoming",
    )
    expect(cycleState({ ...week, completedAt: null }, "2026-09-28")).toBe(
      "past",
    )
    expect(
      cycleState(
        { ...week, completedAt: new Date("2026-09-25") },
        "2026-09-25",
      ),
    ).toBe("completed")
  })

  test("validates ranges and detects overlap on closed intervals", () => {
    expect(
      isCycleRange({ endDate: "2026-09-27", startDate: "2026-09-21" }),
    ).toBe(true)
    expect(
      isCycleRange({ endDate: "2026-09-21", startDate: "2026-09-21" }),
    ).toBe(true)
    expect(
      isCycleRange({ endDate: "2026-09-20", startDate: "2026-09-21" }),
    ).toBe(false)
    expect(
      isCycleRange({ endDate: "2026-02-31", startDate: "2026-02-01" }),
    ).toBe(false)
    const week = { endDate: "2026-09-27", startDate: "2026-09-21" }
    // Mutation captured: a strict `<` would let two cycles share their edge day.
    expect(
      cycleRangesOverlap(week, {
        endDate: "2026-10-04",
        startDate: "2026-09-27",
      }),
    ).toBe(true)
    expect(
      cycleRangesOverlap(week, {
        endDate: "2026-10-04",
        startDate: "2026-09-28",
      }),
    ).toBe(false)
    expect(
      cycleRangesOverlap(week, {
        endDate: "2026-09-20",
        startDate: "2026-09-14",
      }),
    ).toBe(false)
  })

  test("weeks run Monday to Sunday in UTC", () => {
    // 2026-09-21 is a Monday; 2026-09-27 a Sunday.
    expect(weekOf("2026-09-23")).toEqual({
      endDate: "2026-09-27",
      startDate: "2026-09-21",
    })
    expect(weekOf("2026-09-27")).toEqual({
      endDate: "2026-09-27",
      startDate: "2026-09-21",
    })
    expect(weekOf("2026-09-21")).toEqual({
      endDate: "2026-09-27",
      startDate: "2026-09-21",
    })
    expect(weekStartingOnOrAfter("2026-09-21").startDate).toBe("2026-09-21")
    expect(weekStartingOnOrAfter("2026-09-22").startDate).toBe("2026-09-28")
    // Year boundary: 2026-12-28 is a Monday, week ends 2027-01-03.
    expect(weekOf("2027-01-01")).toEqual({
      endDate: "2027-01-03",
      startDate: "2026-12-28",
    })
  })

  test("suggests the week after the last cycle, never before the current week", () => {
    expect(suggestNextCycleDates(null, "2026-09-23")).toEqual({
      endDate: "2026-09-27",
      startDate: "2026-09-21",
    })
    expect(
      suggestNextCycleDates({ endDate: "2026-09-27" }, "2026-09-23"),
    ).toEqual({ endDate: "2026-10-04", startDate: "2026-09-28" })
    // A last cycle ending mid-week never gets a suggestion overlapping it.
    expect(
      suggestNextCycleDates({ endDate: "2026-09-30" }, "2026-09-23"),
    ).toEqual({ endDate: "2026-10-11", startDate: "2026-10-05" })
    // Mutation captured: after a gap the suggestion is this week, not a
    // stale week in the past.
    expect(
      suggestNextCycleDates({ endDate: "2026-08-02" }, "2026-09-23"),
    ).toEqual({ endDate: "2026-09-27", startDate: "2026-09-21" })
  })
})
