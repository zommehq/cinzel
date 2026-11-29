import { describe, expect, test } from "vitest"
import { diffLines, diffStats } from "./markdown"

describe("diffLines", () => {
  test("returns equal lines for unchanged text and normalizes CRLF", () => {
    // Mutation captured: comparing raw CRLF splits marks unchanged lines changed.
    expect(diffLines("first\nsecond", "first\nsecond")).toEqual([
      { kind: "equal", text: "first" },
      { kind: "equal", text: "second" },
    ])
    expect(diffLines("first\r\nsecond", "first\nsecond")).toEqual([
      { kind: "equal", text: "first" },
      { kind: "equal", text: "second" },
    ])
  })

  test("places an insertion between the surrounding equal lines", () => {
    // Mutation captured: reversing an insertion's order breaks this sequence.
    expect(diffLines("first\nlast", "first\nmiddle\nlast")).toEqual([
      { kind: "equal", text: "first" },
      { kind: "added", text: "middle" },
      { kind: "equal", text: "last" },
    ])
  })

  test("reports a trailing removal before no unrelated changes", () => {
    // Mutation captured: dropping the old tail loses a removed document line.
    expect(diffLines("first\nlast", "first")).toEqual([
      { kind: "equal", text: "first" },
      { kind: "removed", text: "last" },
    ])
  })

  test("orders a replaced line as removed then added", () => {
    // Mutation captured: preferring additions on an LCS tie reverses the block.
    expect(diffLines("before\nold\nafter", "before\nnew\nafter")).toEqual([
      { kind: "equal", text: "before" },
      { kind: "removed", text: "old" },
      { kind: "added", text: "new" },
      { kind: "equal", text: "after" },
    ])
  })

  test("handles empty documents as zero lines", () => {
    // Mutation captured: splitting an empty string as one line invents content.
    expect(diffLines("", "new")).toEqual([{ kind: "added", text: "new" }])
    expect(diffLines("old", "")).toEqual([{ kind: "removed", text: "old" }])
    expect(diffLines("", "")).toEqual([])
  })

  test("falls back to removals followed by additions above the work limit", () => {
    // Mutation captured: allowing LCS above the limit preserves matching lines.
    const before = Array.from({ length: 2001 }, (_, index) => `old-${index}`)
    const after = Array.from({ length: 2001 }, (_, index) => `new-${index}`)
    before[1000] = "shared"
    after[1000] = "shared"
    const lines = diffLines(before.join("\n"), after.join("\n"))

    expect(lines).toHaveLength(4002)
    expect(lines.slice(0, 2001)).toEqual(
      before.map((text) => ({ kind: "removed", text })),
    )
    expect(lines.slice(2001)).toEqual(
      after.map((text) => ({ kind: "added", text })),
    )
  })
})

describe("diffStats", () => {
  test("counts added and removed lines but not equal lines", () => {
    // Mutation captured: counting equal lines inflates a version change total.
    expect(
      diffStats([
        { kind: "equal", text: "same" },
        { kind: "removed", text: "old one" },
        { kind: "added", text: "new one" },
        { kind: "added", text: "new two" },
      ]),
    ).toEqual({ added: 2, removed: 1 })
  })
})
