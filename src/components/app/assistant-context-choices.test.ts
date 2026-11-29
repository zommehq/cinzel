import { describe, expect, it, vi } from "vitest"
import { assistantContextPickerHits } from "@/components/app/assistant-context-choices"
import type { AssistantContextChoice } from "@/components/app/assistant-panel-state"

// These server dependencies are unrelated to the pure choice-state policy.
vi.mock("@/server/fns", () => ({
  resolveAssistantContextFn: vi.fn(),
  searchAssistantContextFn: vi.fn(),
}))

const current: AssistantContextChoice = {
  id: "current",
  label: "Current issue",
  type: "issue",
  value: "issue:current",
}
const previous: AssistantContextChoice = {
  id: "previous",
  label: "Previous project",
  type: "project",
  value: "project:previous",
}

// Mutation captured: forcing disabled=false leaves prior query hits selectable;
// the isolated mutation run fails both cases below, and the restored control passes.
describe("DJA-421 context hit selection", () => {
  it("preserves previous results but disables them until the current query settles", () => {
    const input = {
      hits: [previous, current],
      query: "next",
      selected: current,
    }
    expect(assistantContextPickerHits({ ...input, searching: true })).toEqual([
      { ...previous, disabled: true },
      { ...current, disabled: true },
    ])
    expect(assistantContextPickerHits({ ...input, searching: false })).toEqual([
      { ...previous, disabled: false },
      { ...current, disabled: false },
    ])
  })

  it("keeps the fixed current context available without duplicating a recent hit", () => {
    for (const hits of [[previous], [current, previous]]) {
      expect(
        assistantContextPickerHits({
          hits,
          query: "  ",
          searching: true,
          selected: current,
        }),
      ).toEqual([
        { ...current, disabled: false },
        { ...previous, disabled: true },
      ])
    }
    expect(
      assistantContextPickerHits({
        hits: [previous],
        query: "",
        searching: true,
      }),
    ).toEqual([{ ...previous, disabled: true }])
  })
})
