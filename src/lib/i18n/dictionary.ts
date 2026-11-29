import { fallbackLocale, type Locale } from "./locales"
import { en } from "./messages/en"
import { ptBR } from "./messages/pt-BR"

type Leaves<T> = {
  -readonly [K in keyof T]: T[K] extends string ? string : Leaves<T[K]>
}

/**
 * `pt-BR` is the shape source: it defines the keys, and every other locale is
 * annotated with this type, so a missing or extra key is a type error instead
 * of a runtime fallback.
 */
export type Dictionary = Leaves<typeof ptBR>

type Flatten<T, P extends string = ""> = {
  [K in keyof T & string]: T[K] extends string
    ? { [Q in `${P}${K}`]: string }
    : Flatten<T[K], `${P}${K}.`>
}[keyof T & string] extends infer U
  ? { [K in keyof UnionToIntersection<U>]: string }
  : never
type UnionToIntersection<U> = (
  U extends unknown
    ? (value: U) => void
    : never
) extends (value: infer I) => void
  ? I
  : never

export type FlatDictionary = Flatten<Dictionary>
export type MessageKey = keyof FlatDictionary
export type Translate = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string

const catalogs: Record<Locale, Dictionary> = {
  en,
  "pt-BR": ptBR,
}

const flatCache = new Map<Dictionary, FlatDictionary>()

function flatten(
  source: object,
  prefix = "",
  out: Record<string, string> = {},
) {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") out[`${prefix}${key}`] = value
    else if (value && typeof value === "object")
      flatten(value, `${prefix}${key}.`, out)
  }
  return out
}

export function dictionaryFor(locale: Locale): FlatDictionary {
  const catalog = catalogs[locale] ?? catalogs[fallbackLocale]
  let flat = flatCache.get(catalog)
  if (!flat) {
    flat = flatten(catalog) as FlatDictionary
    flatCache.set(catalog, flat)
  }
  return flat
}

const PLACEHOLDER = /\{\{\s*(\w+)\s*\}\}/g

/** Resolves a key against a locale and interpolates `{{ name }}` params. */
export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>,
): string {
  // A key pointing at a subtree instead of a leaf is a catalog bug; surface
  // the key rather than "[object Object]".
  const value: unknown = (dictionaryFor(locale) as Record<string, unknown>)[key]
  if (typeof value !== "string") return key
  if (!params) return value
  return value.replace(PLACEHOLDER, (match, name: string) =>
    name in params ? String(params[name]) : match,
  )
}

export function createTranslate(locale: () => Locale): Translate {
  return (key, params) => translate(locale(), key, params)
}
