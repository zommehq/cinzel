import { describe, expect, it } from "vitest"
import { popoverFixedPosition } from "./popover-geometry"

/**
 * Geometry of the fixed-mode popover anchor. The first case reproduces the
 * desktop measurement from the 2026-10-01 browser proof (viewport 1474x907,
 * composer Priority picker): the content kept its trigger-anchored position
 * and the scroll container no longer clips it.
 */
describe("popoverFixedPosition", () => {
  it("keeps the trigger-anchored position when nothing clips (measured P2 case)", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 148, // 612.75 - 464.75
      contentWidth: 232, // 1047.66 - 815.66
      triggerRect: { bottom: 460.75, left: 815.66, right: 976, top: 436.75 },
      viewportHeight: 907,
      viewportWidth: 1474,
    })
    expect(position.left).toBeCloseTo(815.66)
    expect(position.top).toBeCloseTo(464.75)
  })

  it("clamps the left edge when the content would cross the right viewport edge", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 148,
      contentWidth: 232,
      triggerRect: { bottom: 400, left: 250, right: 380, top: 372 },
      viewportHeight: 640,
      viewportWidth: 390,
    })
    expect(position.left).toBe(390 - 232 - 8)
    expect(position.top).toBe(404)
  })

  it("anchors `end` alignment to the trigger's right edge", () => {
    const position = popoverFixedPosition({
      align: "end",
      contentHeight: 148,
      contentWidth: 224,
      triggerRect: { bottom: 300, left: 40, right: 380, top: 272 },
      viewportHeight: 900,
      viewportWidth: 1474,
    })
    expect(position.left).toBe(380 - 224)
    expect(position.top).toBe(304)
  })

  it("flips above the trigger when the space below overflows the viewport bottom", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 200,
      contentWidth: 224,
      triggerRect: { bottom: 860, left: 100, right: 324, top: 832 },
      viewportHeight: 907,
      viewportWidth: 1474,
    })
    expect(position.top).toBe(832 - 4 - 200)
  })

  it("keeps the bottom edge visible when neither side fits", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 260,
      contentWidth: 224,
      triggerRect: { bottom: 148, left: 100, right: 324, top: 120 },
      viewportHeight: 300,
      viewportWidth: 800,
    })
    expect(position.top).toBe(300 - 260 - 8)
  })

  it("clamps the left edge to the margin", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 100,
      contentWidth: 192,
      triggerRect: { bottom: 200, left: 4, right: 196, top: 172 },
      viewportHeight: 800,
      viewportWidth: 1200,
    })
    expect(position.left).toBe(8)
  })

  it("sits at the margin when the content is wider than the viewport", () => {
    const position = popoverFixedPosition({
      align: "start",
      contentHeight: 100,
      contentWidth: 320,
      triggerRect: { bottom: 200, left: 10, right: 330, top: 172 },
      viewportHeight: 800,
      viewportWidth: 300,
    })
    expect(position.left).toBe(8)
  })
})
