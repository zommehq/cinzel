import { dictionaryFor, type MessageKey, type Translate } from "./dictionary"
import { fallbackLocale } from "./locales"

/**
 * True when the value is a known `errors.*` message leaf in the catalog.
 * Server refusals cross transport boundaries as keys (a server-function
 * `message`, an API error body `{ code, key }`), so the client validates the
 * key against the catalog before translating it — anything else is refused,
 * never interpolated into the UI. A subtree key (which the flattened
 * catalog also carries, mapped to an object) is not a message and is
 * refused.
 */
export function isKnownErrorKey(key: unknown): key is MessageKey {
  if (typeof key !== "string" || !key.startsWith("errors.")) return false
  const value = dictionaryFor(fallbackLocale)[key as MessageKey]
  return typeof value === "string"
}

/**
 * Translate a validated error key carried across a transport boundary. The
 * key must already be checked with `isKnownErrorKey` (or come from a client
 * that only sets catalog keys); unknown keys fall back to the generic
 * message instead of leaking the raw key.
 */
export function translateErrorKey(key: string, t: Translate): string {
  return isKnownErrorKey(key) ? t(key) : t("errors.common.unknown")
}

/**
 * Domain errors cross the server-function boundary carrying their i18n key as
 * `message` (see `src/server/errors.ts`). A plain string key (the API error
 * body contract) is accepted when it is a known catalog key. Anything else —
 * network failures, framework errors — falls back to a generic message
 * instead of leaking an English stack string into a pt-BR screen.
 */
export function translateError(error: unknown, t: Translate): string {
  if (error instanceof Error && isKnownErrorKey(error.message)) {
    return t(error.message)
  }
  if (isKnownErrorKey(error)) return t(error)
  return t("errors.common.unknown")
}
