import { describe, expect, test } from "vitest"
import {
  damerauLevenshtein,
  fuzzyWordMatches,
  normalizeSearchText,
  parseKeyQuery,
  scoreSearchTier,
} from "./issue-search"

describe("normalizeSearchText", () => {
  test("strips accents, lowercases and collapses whitespace", () => {
    expect(normalizeSearchText("  Validação   DE Rascunho ")).toBe(
      "validacao de rascunho",
    )
    expect(normalizeSearchText("DJA-194")).toBe("dja-194")
    expect(normalizeSearchText("naïve façade")).toBe("naive facade")
    expect(normalizeSearchText("194")).toBe("194")
  })
})

describe("parseKeyQuery", () => {
  test("parses bare numbers and team-prefixed numbers in every spelling", () => {
    expect(parseKeyQuery("194")).toEqual({ number: 194, prefix: null })
    // A leading separator is consumed by the pattern (decision regex).
    expect(parseKeyQuery("-194")).toEqual({ number: 194, prefix: null })
    expect(parseKeyQuery(" dja194 ")).toEqual({ number: 194, prefix: "DJA" })
    expect(parseKeyQuery("dja 194")).toEqual({ number: 194, prefix: "DJA" })
    expect(parseKeyQuery("DJA-194")).toEqual({ number: 194, prefix: "DJA" })
    expect(parseKeyQuery("pla-1")).toEqual({ number: 1, prefix: "PLA" })
  })

  test("rejects non key-like strings and numbers beyond the safe integer", () => {
    expect(parseKeyQuery("the cache")).toBeNull()
    expect(parseKeyQuery("194b")).toBeNull()
    expect(parseKeyQuery("dja-19-4")).toBeNull()
    expect(parseKeyQuery("dja 19 4")).toBeNull()
    expect(parseKeyQuery("")).toBeNull()
    expect(parseKeyQuery("9".repeat(30))).toBeNull()
  })

  test("accepts any number of spaces and hyphens between prefix and number", () => {
    // The pattern's separator class repeats: the comment used to say
    // "at most one", which this pins against.
    expect(parseKeyQuery("dja--  -194")).toEqual({ number: 194, prefix: "DJA" })
    expect(parseKeyQuery("dja- -194")).toEqual({ number: 194, prefix: "DJA" })
  })
})

describe("damerauLevenshtein", () => {
  test("measures substitutions, insertions and transpositions as edits", () => {
    expect(damerauLevenshtein("rascunho", "rascunio", 2)).toBe(1)
    expect(damerauLevenshtein("rascunio", "rascunho", 1)).toBe(1)
    expect(damerauLevenshtein("cache", "caches", 1)).toBe(1)
    expect(damerauLevenshtein("ab", "ba", 1)).toBe(1)
    expect(damerauLevenshtein("validacao", "validacao", 1)).toBe(0)
  })

  test("caps the answer at maxDistance + 1 and stops early above it", () => {
    expect(damerauLevenshtein("abc", "def", 1)).toBe(2)
    expect(damerauLevenshtein("abcd", "abcd", 1)).toBe(0)
    expect(damerauLevenshtein("xyzcunho", "rascunho", 2)).toBe(3)
    // A length gap above the cap is refused without any row of the DP.
    expect(damerauLevenshtein("ab", "abcdef", 1)).toBe(2)
  })
})

describe("fuzzyWordMatches", () => {
  test("matches by prefix", () => {
    expect(fuzzyWordMatches("ras", "rascunho")).toBe(true)
    expect(fuzzyWordMatches("the", "the")).toBe(true)
  })

  test("three-letter words and shorter match by substring or prefix only", () => {
    expect(fuzzyWordMatches("e_c", "snake_case")).toBe(true)
    expect(fuzzyWordMatches("the", "layer")).toBe(false)
    // One substitution is a full edit: "cat" is not "cot" at this length.
    expect(fuzzyWordMatches("cat", "cot")).toBe(false)
  })

  test("4–7 letter words allow one edit, 8 or more allow two", () => {
    expect(fuzzyWordMatches("rascunio", "rascunho")).toBe(true)
    expect(fuzzyWordMatches("lxer", "layer")).toBe(false)
    expect(fuzzyWordMatches("valideca", "validacao")).toBe(true)
    expect(fuzzyWordMatches("xyzcunho", "rascunho")).toBe(false)
  })
})

describe("scoreSearchTier", () => {
  test("tier A: every word a substring of the normalized title, any order", () => {
    expect(
      scoreSearchTier(["rascunho", "validacao"], "validacao de rascunho"),
    ).toBe("A")
    expect(scoreSearchTier(["validacao"], "validacao de rascunho")).toBe("A")
  })

  test("tier B: every word fuzzy-matches one title word", () => {
    expect(scoreSearchTier(["rascunio"], "rascunho de revisao")).toBe("B")
    // A word missing from the title drops the row, whatever the other one.
    expect(scoreSearchTier(["cache", "nope"], "layer cache tuning")).toBe(null)
  })

  test("null: one word unaccounted drops the row", () => {
    expect(scoreSearchTier(["the", "cache"], "layer cache tuning")).toBe(null)
    expect(scoreSearchTier(["xyzcunho"], "rascunho de revisao")).toBe(null)
  })

  test("tier A beats tier B on the same row", () => {
    expect(scoreSearchTier(["rascunho"], "rascunho de revisao")).toBe("A")
  })

  test("tier B splits the title and the query words on non letter/digit runs", () => {
    // Punctuation glued to a title word no longer inflates the distance:
    // "logim" is one edit from "login", not two from "login,".
    expect(scoreSearchTier(["logim"], "erro no login, sessao")).toBe("B")
    expect(scoreSearchTier(["logim"], "erro no login sessao")).toBe("B")
    // The query word is split the same way for the fuzzy tier.
    expect(scoreSearchTier(["dja-194"], "dja 194")).toBe("B")
    // Tier A still scores over the whole normalized title, punctuation
    // included.
    expect(scoreSearchTier(["login,"], "erro no login, sessao")).toBe("A")
    // A word with no letter or digit in it matches nothing in tier B.
    expect(scoreSearchTier(["--"], "rascunho de revisao")).toBe(null)
  })
})
