import { describe, expect, test } from "vitest"
import { dictionaryFor } from "./dictionary"
import { fallbackLocale, isLocale, matchAcceptLanguage } from "./locales"

describe("locale negotiation", () => {
  test("prefers the exact tag over the base language", () => {
    // Mutation captured: matching on base language first would serve "en" to a pt-BR browser.
    expect(matchAcceptLanguage("pt-BR,pt;q=0.9,en;q=0.8")).toBe("pt-BR")
    expect(matchAcceptLanguage("en-GB,en;q=0.9")).toBe("en")
  })

  test("honours q-values instead of header order", () => {
    // Mutation captured: ignoring q would pick the first tag and mis-serve the user.
    expect(matchAcceptLanguage("en;q=0.2,pt-BR;q=0.9")).toBe("pt-BR")
    expect(matchAcceptLanguage("pt-BR;q=0.1,en;q=0.7")).toBe("en")
  })

  test("falls back to null for unsupported or empty headers", () => {
    expect(matchAcceptLanguage("de-DE,de;q=0.9")).toBeNull()
    expect(matchAcceptLanguage("")).toBeNull()
    expect(matchAcceptLanguage(null)).toBeNull()
    expect(matchAcceptLanguage("en;q=0")).toBeNull()
  })

  test("rejects unknown locale identifiers", () => {
    expect(isLocale("pt-BR")).toBe(true)
    expect(isLocale("pt")).toBe(false)
    expect(isLocale("es")).toBe(false)
  })
})

describe("catalogs", () => {
  test("every locale ships the same keys", () => {
    // Mutation captured: a key added only to pt-BR would render the raw key in en.
    const base = Object.keys(dictionaryFor(fallbackLocale)).sort()
    const other = Object.keys(dictionaryFor("en")).sort()
    expect(other).toEqual(base)
  })

  test("no message is left empty", () => {
    for (const locale of ["pt-BR", "en"] as const) {
      const entries = Object.entries(dictionaryFor(locale))
      const empty = entries.filter(([, value]) => String(value).trim() === "")
      expect(empty).toEqual([])
    }
  })

  test("error keys resolve to prose in both locales", () => {
    const key = "errors.issue.titleRequired"
    expect(String(dictionaryFor("pt-BR")[key])).toContain("Título")
    expect(String(dictionaryFor("en")[key])).toContain("Title")
  })
})
