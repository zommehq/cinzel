import { useRouter } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { isLocale, localeLabel, locales } from "@/lib/i18n/locales"
import { clearLocaleCache } from "@/lib/router-data-cache"
import { useKeyPlatform, useShortcutMode } from "@/lib/shortcut-mode-context"
import {
  formatShortcut,
  isShortcutMode,
  type ShortcutMode,
  shortcutModes,
} from "@/lib/shortcuts"
import {
  isThemePreference,
  readThemePreference,
  setThemePreference,
  type ThemePreference,
  themePreferences,
} from "@/lib/theme"
import { useHydrated } from "@/lib/use-hydrated"
import { loadLocale, setLocaleFn } from "@/server/fns"
import { SettingsDataGate } from "./section-state"
import { useSettingsData } from "./use-settings-data"

// The preset's Select (Base UI): keyboard and assistive technology come with
// it; the specs pick options through `chooseOption` (tests/e2e/helpers).

const shortcutModeKey = {
  keys: "settings.shortcutModeKeys",
  modifier: "settings.shortcutModeModifier",
  off: "settings.shortcutModeOff",
} as const satisfies Record<ShortcutMode, MessageKey>

function themeKey(value: ThemePreference) {
  switch (value) {
    case "dark":
      return "theme.dark" as const
    case "light":
      return "theme.light" as const
    case "system":
      return "theme.system" as const
  }
}

/** Settings › Preferences: language, theme and keyboard shortcuts. */
export function PreferencesSettings() {
  const state = useSettingsData(() => loadLocale())
  return (
    <SettingsDataGate state={state}>
      {(data) => <PreferencesForm data={data} />}
    </SettingsDataGate>
  )
}

function PreferencesForm({
  data,
}: {
  data: Awaited<ReturnType<typeof loadLocale>>
}) {
  const shell = useSettingsShell()
  const router = useRouter()
  const { t } = useI18n()
  const shortcuts = useShortcutMode()
  const keyPlatform = useKeyPlatform()
  const [theme, setTheme] = useState<ThemePreference>("system")
  // SSR renders the selectors before this client module exists; a change
  // dispatched in that window has no handler and is silently dropped, so
  // both stay disabled until the component hydrated and its handlers are
  // live. Enabling never changes the displayed values.
  const ready = useHydrated()

  useEffect(() => {
    setTheme(readThemePreference())
  }, [])

  if (!shell) return null
  const localeValue = data.explicit ? data.locale : "system"

  return (
    <SettingsCard
      description={t("language.label")}
      title={t("settings.nav.preferences")}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="language">{t("language.label")}</FieldLabel>
          <PreferenceSelect
            disabled={!ready}
            id="language"
            items={[
              { label: t("language.system"), value: "system" },
              ...locales.map((locale) => ({
                label: localeLabel(locale),
                value: locale,
              })),
            ]}
            onChange={async (next) => {
              if (next === "system") {
                await setLocaleFn({ data: { locale: null } })
              } else if (isLocale(next)) {
                await setLocaleFn({ data: { locale: next } })
              }
              clearLocaleCache()
              await router.invalidate({ sync: true })
            }}
            value={localeValue}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="theme">{t("settings.theme")}</FieldLabel>
          <PreferenceSelect
            disabled={!ready}
            id="theme"
            items={themePreferences.map((value) => ({
              label: t(themeKey(value)),
              value,
            }))}
            onChange={(next) => {
              if (!isThemePreference(next)) return
              setTheme(next)
              setThemePreference(next)
            }}
            value={theme}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="shortcut-mode">
            {t("settings.shortcutMode")}
          </FieldLabel>
          <PreferenceSelect
            disabled={!ready}
            id="shortcut-mode"
            items={shortcutModes.map((value) => ({
              label: t(shortcutModeKey[value], {
                example: `${formatShortcut("c", value, keyPlatform)}, ${formatShortcut("g i", value, keyPlatform)}…`,
                key: keyPlatform === "mac" ? "⌥ Option" : "Alt",
              }),
              value,
            }))}
            onChange={(next) => {
              if (isShortcutMode(next)) shortcuts.setMode(next)
            }}
            value={shortcuts.mode}
          />
        </Field>
      </FieldGroup>
    </SettingsCard>
  )
}

interface PreferenceOption {
  label: string
  value: string
}

/**
 * The preset's Select for one preference: the trigger shows the option's
 * label (Base UI reads it from `items`), the field label names it by `id`.
 */
function PreferenceSelect(props: {
  disabled: boolean
  id: string
  items: readonly PreferenceOption[]
  onChange: (value: string) => void
  value: string
}) {
  return (
    <Select
      disabled={props.disabled}
      items={props.items}
      onValueChange={(next) => {
        if (typeof next === "string") props.onChange(next)
      }}
      value={props.value}
    >
      <SelectTrigger className="w-full" id={props.id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {props.items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
