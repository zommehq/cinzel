import { createContext, useContext, useMemo } from "react"
import { createTranslate, type Translate } from "./dictionary"
import type { Locale } from "./locales"

export interface I18n {
  /** Active locale, already resolved on the server for the first paint. */
  locale: Locale
  t: Translate
  formatDateTime(
    value: Date | number,
    options?: Intl.DateTimeFormatOptions,
  ): string
  formatNumber(value: number, options?: Intl.NumberFormatOptions): string
}

/** Default-less: a missing provider must be a loud bug, not English fallback. */
const I18nContext = createContext<I18n | null>(null)

export function I18nProvider(props: {
  locale: Locale
  children: React.ReactNode
}): React.JSX.Element {
  const { locale } = props
  const value = useMemo<I18n>(
    () => ({
      formatDateTime: (input, options) =>
        new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          ...options,
        }).format(input),
      formatNumber: (input, options) =>
        new Intl.NumberFormat(locale, options).format(input),
      locale,
      t: createTranslate(() => locale),
    }),
    [locale],
  )
  return (
    <I18nContext.Provider value={value}>{props.children}</I18nContext.Provider>
  )
}

export function useI18n(): I18n {
  const value = useContext(I18nContext)
  if (!value) throw new Error("useI18n must be used inside <I18nProvider>")
  return value
}
