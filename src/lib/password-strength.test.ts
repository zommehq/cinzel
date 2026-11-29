import { describe, expect, test } from "vitest"
import { getPasswordStrength } from "./password-strength"

describe("password strength", () => {
  test("classifies passwords by length and character variety", () => {
    expect(getPasswordStrength("")).toEqual({ level: 0, rating: "weak" })
    expect(getPasswordStrength("abcdefgh")).toEqual({
      level: 1,
      rating: "weak",
    })
    expect(getPasswordStrength("abcdefghij")).toEqual({
      level: 2,
      rating: "fair",
    })
    expect(getPasswordStrength("Cinzel2026")).toEqual({
      level: 3,
      rating: "good",
    })
    expect(getPasswordStrength("Cinzel#2026!")).toEqual({
      level: 4,
      rating: "strong",
    })
  })
})
