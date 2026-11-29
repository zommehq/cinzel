export const themePreferences = ["system", "light", "dark"] as const
export type ThemePreference = (typeof themePreferences)[number]
export type ResolvedTheme = "light" | "dark"

export const THEME_STORAGE_KEY = "cinzel.theme"
export const THEME_EVENT = "cinzel-theme"
const LEGACY_THEME_STORAGE_KEY = "planner.theme"

export function isThemePreference(value: string): value is ThemePreference {
  return (themePreferences as readonly string[]).includes(value)
}

export function resolveTheme(
  preference: ThemePreference,
  systemDark: boolean,
): ResolvedTheme {
  if (preference === "system") return systemDark ? "dark" : "light"
  return preference
}

export function readThemePreference(): ThemePreference {
  if (typeof localStorage === "undefined") return "system"
  const stored = localStorage.getItem(THEME_STORAGE_KEY)
  if (stored && isThemePreference(stored)) return stored
  const legacy = localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
  if (!legacy || !isThemePreference(legacy)) return "system"
  localStorage.setItem(THEME_STORAGE_KEY, legacy)
  localStorage.removeItem(LEGACY_THEME_STORAGE_KEY)
  return legacy
}

export function applyTheme(preference: ThemePreference) {
  if (typeof document === "undefined") return
  const systemDark = window.matchMedia("(prefers-color-scheme: dark)").matches
  document.documentElement.classList.toggle(
    "dark",
    resolveTheme(preference, systemDark) === "dark",
  )
}

export function setThemePreference(preference: ThemePreference) {
  localStorage.setItem(THEME_STORAGE_KEY, preference)
  applyTheme(preference)
  window.dispatchEvent(new Event(THEME_EVENT))
}

export function themePreferenceLabel(preference: ThemePreference): string {
  switch (preference) {
    case "system":
      return "Sistema"
    case "light":
      return "Claro"
    case "dark":
      return "Escuro"
  }
}
