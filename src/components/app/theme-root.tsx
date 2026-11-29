import { useEffect } from "react"
import { applyTheme, readThemePreference, THEME_EVENT } from "@/lib/theme"

/**
 * Keeps `document.documentElement` in sync with the stored preference.
 * `html[data-hydrated]` is owned by the root document (`src/routes/__root.tsx`).
 * This component must not set that attribute.
 */
export function ThemeRoot(): null {
  useEffect(() => {
    function sync() {
      applyTheme(readThemePreference())
    }
    sync()
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    media.addEventListener("change", sync)
    window.addEventListener(THEME_EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      media.removeEventListener("change", sync)
      window.removeEventListener(THEME_EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [])
  return null
}
