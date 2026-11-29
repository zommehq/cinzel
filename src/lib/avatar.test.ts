import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { avatarColor, avatarColors, avatarTextTone, initials } from "./avatar"

/** `#rrggbb` of an opaque CSS `oklch(L C H)` (sRGB, clamped). */
function oklchToHex(l: number, c: number, h: number) {
  const rad = (h * Math.PI) / 180
  const a = c * Math.cos(rad)
  const b = c * Math.sin(rad)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  const linear = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ]
  return `#${linear
    .map((v) => {
      const gamma = v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055
      const byte = Math.round(Math.min(1, Math.max(0, gamma)) * 255)
      return byte.toString(16).padStart(2, "0")
    })
    .join("")}`
}

/**
 * Opaque color declarations (`#rrggbb` or `oklch(L C H)`) of one selector
 * block in `src/styles.css`, as `#rrggbb`.
 */
function cssVars(selector: string) {
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8")
  const block = css.split(`${selector} {`)[1]?.split("\n}")[0] ?? ""
  const vars = new Map<string, string>()
  for (const m of block.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6});/g)) {
    vars.set(m[1] ?? "", (m[2] ?? "").toLowerCase())
  }
  for (const m of block.matchAll(
    /--([\w-]+):\s*oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\);/g,
  )) {
    vars.set(m[1] ?? "", oklchToHex(Number(m[2]), Number(m[3]), Number(m[4])))
  }
  return vars
}

/** WCAG 2.x relative luminance of a `#rrggbb` color. */
function luminance(hex: string) {
  const channel = (index: number) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** WCAG contrast ratio between two `#rrggbb` colors (1 to 21). */
function contrastRatio(a: string, b: string) {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05)
}

describe("avatarColor", () => {
  test("is stable for the same seed", () => {
    // Mutation captured: a random or time-based pick would repaint a person
    // between SSR and the client, or between two rows.
    const first = avatarColor("user_01HZX")
    expect(avatarColor("user_01HZX")).toBe(first)
    expect(avatarColor("user_01HZX")).toBe(first)
    expect(avatarColors).toContain(first)
  })

  test("always returns one of the twelve palette colors", () => {
    for (let index = 0; index < 500; index++) {
      expect(avatarColors).toContain(avatarColor(`seed-${index}`))
    }
  })

  test("spreads seeds across the palette", () => {
    // Mutation captured: a degenerate hash (constant, or only the last char)
    // would leave most of the palette unused.
    const seen = new Set<string>()
    for (let index = 0; index < 200; index++) {
      seen.add(avatarColor(`member-${index}@example.com`))
    }
    expect(seen.size).toBe(avatarColors.length)
  })

  test("an empty seed is gray", () => {
    expect(avatarColor("")).toBe("gray")
  })
})

describe("avatarTextTone", () => {
  test("maps every palette color, white only on the four dark hues", () => {
    // Mutation captured: white on amber/green/teal/cyan/blue/red/orange/pink
    // reads at 2.2–3.9:1, below WCAG AA (DESIGN.md, `avatar-*`).
    expect(Object.keys(avatarTextTone).sort()).toEqual([...avatarColors].sort())
    const light = avatarColors.filter((c) => avatarTextTone[c] === "light")
    expect(light.sort()).toEqual(["gray", "indigo", "plum", "violet"])
  })

  test.each([":root", ".dark"])(
    "initials clear WCAG AA (4.5:1) on every hue in %s",
    (theme) => {
      const vars = cssVars(theme)
      // `dark` text is `text-foreground dark:text-background`; `light` is
      // `text-background dark:text-foreground` (near-white in both themes).
      const textFor = (tone: "dark" | "light") =>
        (tone === "light") === (theme === ".dark")
          ? vars.get("foreground")
          : vars.get("background")
      for (const color of avatarColors) {
        const fill = vars.get(`avatar-${color}`)
        const text = textFor(avatarTextTone[color])
        expect(fill, `avatar-${color} in ${theme}`).toBeDefined()
        expect(text, `text for ${color} in ${theme}`).toBeDefined()
        const ratio = contrastRatio(fill ?? "", text ?? "")
        expect(
          ratio,
          `${color} ${fill} on ${text} in ${theme}`,
        ).toBeGreaterThanOrEqual(4.5)
      }
    },
  )
})

describe("initials", () => {
  test("first and last name", () => {
    expect(initials("Ada Lovelace")).toBe("AL")
    expect(initials("ana maria de souza")).toBe("AS")
  })

  test("a single word gives one letter", () => {
    expect(initials("Ada")).toBe("A")
    expect(initials("ada@example.com")).toBe("A")
  })

  test("accents are kept, not stripped", () => {
    expect(initials("Élodie Durand")).toBe("ÉD")
    // Decomposed input (e + combining acute) is composed before slicing.
    expect(initials("Élodie")).toBe("É")
  })

  test("blank and empty names give nothing", () => {
    expect(initials("")).toBe("")
    expect(initials("   ")).toBe("")
  })

  test("words that start with punctuation are skipped", () => {
    // The pilot seed user is "Ada Lovelace (piloto)": "AL", not "A(".
    expect(initials("Ada Lovelace (piloto)")).toBe("AL")
    expect(initials("Ana - Souza")).toBe("AS")
    expect(initials("(sem nome)")).toBe("N")
    expect(initials("(-) ...")).toBe("")
  })

  test("extra whitespace does not change the result", () => {
    expect(initials("  Ada Lovelace  ")).toBe("AL")
  })

  test("astral letters are not split into surrogate halves", () => {
    expect(initials("𝔸da")).toBe("𝔸")
  })
})
