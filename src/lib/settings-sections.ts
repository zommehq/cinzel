/**
 * Settings is a modal over the current page, opened by the search params
 * `?settings=<section>` (and `&skill=<id>` for one skill's detail inside
 * the skills section). Pure helpers shared by the `/_app` search validator,
 * the dialog, the entry points and the redirect of the old `/settings/*`
 * deep links.
 */

export const SETTINGS_SECTIONS = [
  "profile",
  "preferences",
  "notifications",
  "api-keys",
  "labels",
  "skills",
  "workspace",
  "teams",
  "members",
  "agents",
  "mcp",
  "webhooks",
] as const

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]

/** Search keys owned by the settings modal. */
export const SETTINGS_SEARCH_KEYS = ["settings", "skill"] as const

export interface SettingsSearch {
  settings?: SettingsSection
  skill?: string
}

const SKILL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export function isSettingsSection(value: unknown): value is SettingsSection {
  return (
    typeof value === "string" &&
    (SETTINGS_SECTIONS as readonly string[]).includes(value)
  )
}

/**
 * The `/_app` search validator (and the dialog's own read of it): an
 * unknown section reads as closed, and a skill id only counts inside the
 * skills section. Only valid keys are returned — a key that is always
 * present, even `undefined`, would show up in every page's search object.
 */
export function validateSettingsSearch(
  search: Record<string, unknown>,
): SettingsSearch {
  if (!isSettingsSection(search.settings)) return {}
  const skill =
    search.settings === "skills" &&
    typeof search.skill === "string" &&
    SKILL_ID_PATTERN.test(search.skill)
      ? search.skill
      : undefined
  return skill
    ? { settings: search.settings, skill }
    : { settings: search.settings }
}

/**
 * The search of the current page without the settings keys: what the
 * page's own loaders depend on, so opening or closing the modal never
 * reloads the page behind it.
 */
export function withoutSettingsSearch<T extends object>(search: T): T {
  if (!("settings" in search) && !("skill" in search)) return search
  const {
    settings: _settings,
    skill: _skill,
    ...rest
  } = search as T & {
    settings?: unknown
    skill?: unknown
  }
  return rest as T
}

/**
 * The section (and skill) an old `/settings/...` path stood for: `/settings`
 * alone is the profile, `/settings/skills/<id>` a skill's detail, and an
 * unknown segment falls back to the profile.
 */
export function settingsFromLegacyPath(pathname: string): {
  section: SettingsSection
  skill?: string
} {
  const segments = pathname.split("/").filter((segment) => segment !== "")
  const index = segments.indexOf("settings")
  const section = index === -1 ? undefined : segments[index + 1]
  if (!isSettingsSection(section)) return { section: "profile" }
  const skill = segments[index + 2]
  if (section === "skills" && skill && SKILL_ID_PATTERN.test(skill)) {
    return { section, skill }
  }
  return { section }
}

/**
 * `base` (an app href: pathname plus optional search) with the settings
 * params set to `section`/`skill`; any previous settings params are
 * dropped first.
 */
export function settingsHref(
  base: string,
  section: SettingsSection,
  skill?: string,
): string {
  const queryAt = base.indexOf("?")
  const pathname = queryAt === -1 ? base : base.slice(0, queryAt)
  const params = new URLSearchParams(
    queryAt === -1 ? "" : base.slice(queryAt + 1),
  )
  for (const key of SETTINGS_SEARCH_KEYS) params.delete(key)
  params.set("settings", section)
  if (section === "skills" && skill) params.set("skill", skill)
  return `${pathname}?${params.toString()}`
}
