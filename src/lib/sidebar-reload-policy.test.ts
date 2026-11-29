import { describe, expect, test } from "vitest"
import {
  SIDEBAR_TTL_MS,
  type SidebarReloadInput,
  shouldReloadSidebar,
} from "./sidebar-reload-policy"

const base: SidebarReloadInput = {
  lastLoadAt: 1_000_000,
  lastGeneration: 1,
  now: 1_000_100,
  generation: 1,
}

describe("shouldReloadSidebar", () => {
  test("first load (lastLoadAt null) always reloads", () => {
    expect(shouldReloadSidebar({ ...base, lastLoadAt: null })).toBe(true)
  })

  test("navigation within TTL and no write: no reload", () => {
    expect(shouldReloadSidebar(base)).toBe(false)
  })

  test("after a write (generation changed): reload", () => {
    expect(shouldReloadSidebar({ ...base, generation: 2 })).toBe(true)
  })

  test("after TTL expires: reload", () => {
    expect(
      shouldReloadSidebar({ ...base, now: base.lastLoadAt! + SIDEBAR_TTL_MS }),
    ).toBe(true)
  })

  test("just before TTL: no reload", () => {
    expect(
      shouldReloadSidebar({
        ...base,
        now: base.lastLoadAt! + SIDEBAR_TTL_MS - 1,
      }),
    ).toBe(false)
  })

  test("write and TTL both: reload", () => {
    expect(
      shouldReloadSidebar({
        ...base,
        generation: 5,
        now: base.lastLoadAt! + SIDEBAR_TTL_MS * 2,
      }),
    ).toBe(true)
  })

  test("TTL exactly at boundary: reload", () => {
    expect(
      shouldReloadSidebar({ ...base, now: base.lastLoadAt! + SIDEBAR_TTL_MS }),
    ).toBe(true)
  })
})
