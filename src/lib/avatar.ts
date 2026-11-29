/**
 * Pure helpers behind the avatar fallback: the initials shown when there is
 * no picture and the color picked for them. Both are deterministic so the
 * server and the client paint the same avatar and a person keeps one color
 * across every surface (VP-018, VP-019).
 */

/** The twelve `avatar-*` tokens of DESIGN.md, in palette order. */
export const avatarColors = [
  "red",
  "orange",
  "amber",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "plum",
  "pink",
  "gray",
] as const

export type AvatarColor = (typeof avatarColors)[number]

/**
 * Which text goes on each hue so the initials clear WCAG AA (4.5:1) in both
 * themes: `light` (white) only on the four dark hues, `dark` (the light
 * theme's `foreground`, the dark theme's `background`) on the bright ones.
 * The hues themselves are the same in both themes (DESIGN.md, `avatar-*`).
 */
export const avatarTextTone: Record<AvatarColor, "dark" | "light"> = {
  amber: "dark",
  blue: "dark",
  cyan: "dark",
  gray: "light",
  green: "dark",
  indigo: "light",
  orange: "dark",
  pink: "dark",
  plum: "light",
  red: "dark",
  teal: "dark",
  violet: "light",
}

/**
 * FNV-1a over the UTF-16 code units of `seed`. Small and stable across
 * runtimes (no `crypto`, no locale), which is all a color bucket needs.
 */
function hashSeed(seed: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index++) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

/**
 * One of the twelve palette colors for `seed` (a user id, or the name when
 * there is no id). The same seed always maps to the same color; an empty seed
 * lands on `gray` so unknown people never look like a specific one.
 */
export function avatarColor(seed: string): AvatarColor {
  if (seed.length === 0) return "gray"
  return avatarColors[hashSeed(seed) % avatarColors.length] ?? "gray"
}

/**
 * Up to two initials from a display name: the first letter of the first and
 * of the last word, upper-cased with accents kept ("Élodie Durand" → "ÉD").
 * Words that do not start with a letter or digit ("(piloto)", "-") are
 * skipped. A single word gives one letter; an empty or blank name gives "".
 */
export function initials(name: string): string {
  const parts = name
    .normalize("NFC")
    .split(/\s+/)
    .filter((part) => /^[\p{L}\p{N}]/u.test(part))
  const firstLetter = (part: string | undefined) =>
    part === undefined ? "" : (Array.from(part)[0] ?? "")
  const first = firstLetter(parts[0])
  const last = parts.length > 1 ? firstLetter(parts[parts.length - 1]) : ""
  return `${first}${last}`.toUpperCase()
}
