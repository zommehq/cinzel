import { describe, expect, test } from "vitest"
import {
  emptySelection,
  pruneSelection,
  selectAll,
  selectRange,
  toggleSelection,
} from "./use-selection"

const order = ["a", "b", "c", "d", "e"]

describe("selection", () => {
  test("toggle adds, removes and moves the anchor", () => {
    const one = toggleSelection(emptySelection, "b")
    expect(one).toEqual({ anchor: "b", ids: ["b"] })
    const two = toggleSelection(one, "d")
    expect(two).toEqual({ anchor: "d", ids: ["b", "d"] })
    // Mutation captured: removing must not keep the id in the list.
    expect(toggleSelection(two, "b")).toEqual({ anchor: "b", ids: ["d"] })
  })

  test("shift+click selects the span between anchor and target, both ways", () => {
    const anchored = toggleSelection(emptySelection, "b")
    expect(selectRange(anchored, "d", order).ids).toEqual(["b", "c", "d"])
    // Backwards keeps the anchor, so the origin does not drift.
    const back = selectRange(anchored, "a", order)
    expect(back.ids).toEqual(["b", "a"])
    expect(back.anchor).toBe("b")
  })

  test("range without a visible anchor falls back to a toggle", () => {
    expect(selectRange(emptySelection, "c", order)).toEqual({
      anchor: "c",
      ids: ["c"],
    })
    const stale = { anchor: "zz", ids: ["zz"] }
    expect(selectRange(stale, "c", order)).toEqual({
      anchor: "c",
      ids: ["zz", "c"],
    })
  })

  test("range never duplicates ids already selected", () => {
    const state = { anchor: "a", ids: ["c", "a"] }
    expect(selectRange(state, "c", order).ids).toEqual(["c", "a", "b"])
  })

  test("prune drops ids that left the list and keeps identity otherwise", () => {
    const state = { anchor: "c", ids: ["a", "c", "e"] }
    expect(pruneSelection(state, order)).toBe(state)
    const pruned = pruneSelection(state, ["a", "b", "d"])
    expect(pruned).toEqual({ anchor: null, ids: ["a"] })
  })

  test("select all follows the visible order", () => {
    expect(selectAll(["c", "a"])).toEqual({ anchor: "c", ids: ["c", "a"] })
    expect(selectAll([])).toEqual({ anchor: null, ids: [] })
  })
})
