import { describe, expect, test } from "vitest"
import { dictionaryFor } from "@/lib/i18n/dictionary"
import {
  isLabelColor,
  labelColorClass,
  labelColors,
  labelDotClass,
} from "./label-colors"

describe("label badge colors", () => {
  test("rejects colors outside the eight named tokens", () => {
    // Mutation captured: accepting "teal" would render a chip with no color classes.
    expect(isLabelColor("blue")).toBe(true)
    expect(isLabelColor("teal")).toBe(false)
    expect(isLabelColor("")).toBe(false)
  })

  test("every color maps to its own label-* token for fill and text", () => {
    // Mutation captured: a copy-paste slip (pink pointing at purple) would paint
    // two labels alike; the lint cannot see that, only this test can.
    for (const color of labelColors) {
      expect(labelColorClass[color]).toBe(
        `bg-label-${color}/15 text-label-${color}`,
      )
      expect(labelDotClass[color]).toBe(`bg-label-${color}`)
    }
    expect(new Set(Object.values(labelColorClass)).size).toBe(
      labelColors.length,
    )
  })

  test("the remove control has a translated aria-label in both catalogs", () => {
    // Mutation captured: a missing key would surface "labels.remove" to screen readers.
    for (const locale of ["pt-BR", "en"] as const) {
      const dictionary = dictionaryFor(locale)
      expect(dictionary["labels.remove"]).toContain("{{ name }}")
    }
  })
})
