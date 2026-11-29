/**
 * Option (c) of the `/issues` SSR slice: `groupRowCaps` allocates the global
 * server-render row budget across the status groups in visible order. A
 * group that fills the budget leaves the later groups to client hydration
 * (cap 0); a collapsed group is skipped entirely and spends nothing.
 */
import { describe, expect, it } from "vitest"
import {
  deferredListHeightPx,
  GROUP_HEADER_HEIGHT_PX,
  groupRowCaps,
  ISSUE_ROW_HEIGHT_PX,
  reservedListHeightPx,
} from "./issue-row-caps"

const groups = [
  { id: "g1", items: Array.from({ length: 40 }, (_, i) => ({ i })) },
  { id: "g2", items: Array.from({ length: 40 }, (_, i) => ({ i })) },
  { id: "g3", items: Array.from({ length: 40 }, (_, i) => ({ i })) },
]

describe("groupRowCaps", () => {
  it("spends the global budget across groups in visible order", () => {
    const caps = groupRowCaps(groups, new Set(), 50)
    expect(caps.get("g1")).toBe(40)
    expect(caps.get("g2")).toBe(10)
    expect(caps.get("g3")).toBe(0)
  })

  it("caps a single group at the limit", () => {
    const caps = groupRowCaps(
      [{ id: "a", items: new Array(60) }],
      new Set(),
      50,
    )
    expect(caps.get("a")).toBe(50)
  })

  it("never gives a group more than it has rows when the budget is generous", () => {
    const caps = groupRowCaps(groups, new Set(), 200)
    expect(caps.get("g1")).toBe(40)
    expect(caps.get("g2")).toBe(40)
    expect(caps.get("g3")).toBe(40)
  })

  it("caps the total at the budget, not per group", () => {
    const caps = groupRowCaps(groups, new Set(), 100)
    expect(caps.get("g1")).toBe(40)
    expect(caps.get("g2")).toBe(40)
    expect(caps.get("g3")).toBe(20)
  })

  it("skips collapsed groups without spending the budget", () => {
    const caps = groupRowCaps(groups, new Set(["g1"]), 50)
    expect(caps.has("g1")).toBe(false)
    expect(caps.get("g2")).toBe(40)
    expect(caps.get("g3")).toBe(10)
  })

  it("returns nothing when the budget is zero", () => {
    const caps = groupRowCaps(groups, new Set(), 0)
    expect(caps.get("g1")).toBe(0)
    expect(caps.get("g2")).toBe(0)
    expect(caps.get("g3")).toBe(0)
  })

  it("ignores empty groups and keeps the budget for the rest", () => {
    const caps = groupRowCaps(
      [{ id: "empty", items: [] }, ...groups],
      new Set(),
      50,
    )
    expect(caps.get("empty")).toBe(0)
    expect(caps.get("g1")).toBe(40)
    expect(caps.get("g2")).toBe(10)
    expect(caps.get("g3")).toBe(0)
  })
})

describe("deferredListHeightPx", () => {
  it("reserves the exact final height: rows plus one header per group", () => {
    expect(deferredListHeightPx(200, 5)).toBe(
      200 * ISSUE_ROW_HEIGHT_PX + 5 * GROUP_HEADER_HEIGHT_PX,
    )
  })

  it("is zero for an empty list", () => {
    expect(deferredListHeightPx(0, 0)).toBe(0)
  })

  it("counts rows only when there are no headers (flat list)", () => {
    expect(deferredListHeightPx(130, 0)).toBe(130 * 40)
  })

  it("matches the measurement: 130 rows, 5 headers -> 5200 + 180 = 5380", () => {
    expect(deferredListHeightPx(130, 5)).toBe(5380)
  })
})

describe("reservedListHeightPx", () => {
  const groups = [
    { id: "todo", items: Array.from({ length: 40 }) },
    { id: "in_progress", items: Array.from({ length: 40 }) },
    { id: "done", items: Array.from({ length: 40 }) },
  ]

  it("counts every header and only the open groups' rows", () => {
    expect(reservedListHeightPx(groups, new Set(), true)).toBe(
      120 * 40 + 3 * 36,
    )
    expect(reservedListHeightPx(groups, new Set(["todo"]), true)).toBe(
      80 * 40 + 3 * 36,
    )
  })

  it("leaves only the headers when every group is collapsed", () => {
    expect(
      reservedListHeightPx(
        groups,
        new Set(["todo", "in_progress", "done"]),
        true,
      ),
    ).toBe(3 * 36)
  })

  it("has no header height without grouping", () => {
    expect(reservedListHeightPx([groups[0]], new Set(), false)).toBe(40 * 40)
  })
})
