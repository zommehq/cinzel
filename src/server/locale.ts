import { getCookie, getRequest } from "@tanstack/react-start/server"
import {
  fallbackLocale,
  isLocale,
  type Locale,
  legacyLocaleCookie,
  localeCookie,
  matchAcceptLanguage,
} from "@/lib/i18n/locales"

export interface ResolvedLocale {
  /** True when the user picked a locale explicitly instead of inheriting it. */
  explicit: boolean
  locale: Locale
}

/**
 * Precedence: explicit cookie choice, then the browser's `Accept-Language`,
 * then the fallback. Runs on the server so SSR emits translated HTML with no
 * locale flash on hydration.
 */
export function resolveLocale(headers?: Headers): ResolvedLocale {
  const currentChoice = getCookie(localeCookie)
  if (currentChoice && isLocale(currentChoice)) {
    return { explicit: true, locale: currentChoice }
  }
  const legacyChoice = getCookie(legacyLocaleCookie)
  if (legacyChoice && isLocale(legacyChoice)) {
    return { explicit: true, locale: legacyChoice }
  }
  const reqHeaders = headers ?? getRequest().headers
  const matched = matchAcceptLanguage(reqHeaders.get("accept-language"))
  return { explicit: false, locale: matched ?? fallbackLocale }
}
