export const locales = ["pt-BR", "en"] as const
export type Locale = (typeof locales)[number]

/** Last resort only. The browser's `Accept-Language` decides by default. */
export const fallbackLocale: Locale = "pt-BR"

export const localeCookie = "cinzel_locale"
export const legacyLocaleCookie = "planner_locale"

export function isLocale(value: string): value is Locale {
  return (locales as readonly string[]).includes(value)
}

export function localeLabel(locale: Locale): string {
  switch (locale) {
    case "pt-BR":
      return "Português (Brasil)"
    case "en":
      return "English"
  }
}

/**
 * Picks the best supported locale for an `Accept-Language` header, honouring
 * q-values. An exact tag wins over its base language, so `pt-BR` beats `pt`
 * when both are offered.
 */
export function matchAcceptLanguage(header: string | null): Locale | null {
  if (!header) return null

  const ranked = header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";")
      const q = params
        .map((param) => param.trim())
        .find((param) => param.startsWith("q="))
      const quality = q ? Number.parseFloat(q.slice(2)) : 1
      return {
        quality: Number.isFinite(quality) ? quality : 0,
        tag: (tag ?? "").trim().toLowerCase(),
      }
    })
    .filter((entry) => entry.tag.length > 0 && entry.quality > 0)
    .sort((a, b) => b.quality - a.quality)

  for (const entry of ranked) {
    const exact = locales.find((locale) => locale.toLowerCase() === entry.tag)
    if (exact) return exact
    const base = entry.tag.split("-")[0]
    const byBase = locales.find(
      (locale) => locale.toLowerCase().split("-")[0] === base,
    )
    if (byBase) return byBase
  }
  return null
}
