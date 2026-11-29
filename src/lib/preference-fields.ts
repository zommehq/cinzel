/**
 * Closed catalog behind `user_preference`: which keys exist and what value
 * each accepts. The command validates against it, the UI reads the typed
 * record it produces. A key outside the catalog is a validation error, so the
 * table can never fill with arbitrary client state.
 */

/** Top-level sidebar sections that collapse (plan 2.2). */
export const sidebarSections = ["workspace", "favorites", "teams"] as const
export type SidebarSection = (typeof sidebarSections)[number]

/** Tabs of "My issues" (BR-PAR-035). */
export const myIssuesTabs = [
  "assigned",
  "created",
  "subscribed",
  "activity",
] as const
export type MyIssuesTab = (typeof myIssuesTabs)[number]

/** Tabs of the views index (BR-PAR-043). */
export const viewsTabs = ["issues", "projects"] as const
export type ViewsTab = (typeof viewsTabs)[number]

export type PreferenceValue = boolean | number | string
export type Preferences = Record<string, PreferenceValue>

export type PreferenceSpec =
  | { kind: "boolean"; teamId?: string }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "integer"; max: number; min: number }

export const SIDEBAR_COLLAPSED_KEY = "sidebar.collapsed"
/** How keyboard shortcuts fire: bare keys, with ⌥ Option, or never. */
export const SHORTCUT_MODE_KEY = "shortcuts.mode"
export const shortcutModeValues = ["keys", "modifier", "off"] as const
export const SIDEBAR_WIDTH_KEY = "sidebar.width"
export const SIDEBAR_DEFAULT_WIDTH = 220
export const SIDEBAR_MIN_WIDTH = 200
export const SIDEBAR_MAX_WIDTH = 400
export const SIDEBAR_COLLAPSED_WIDTH = 48
export const SIDEBAR_COLLAPSE_THRESHOLD = 160

/**
 * Keys that follow the user across workspaces: the sidebar's width and its
 * collapsed rail are how one person sizes the app, not a view of one
 * workspace, so switching workspaces must not resize the shell. Rows are
 * still stored per workspace (the table key); reads take the newest row of
 * the user among all of them.
 */
export const USER_WIDE_PREFERENCE_KEYS: readonly string[] = [
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_WIDTH_KEY,
  SHORTCUT_MODE_KEY,
]

export function isUserWidePreference(key: string) {
  return USER_WIDE_PREFERENCE_KEYS.includes(key)
}

const sidebarPrefix = "sidebar.collapsed."
const teamPrefix = "team."
const cyclesPrefix = "cycles."

/** Ids are UUIDs; the bound also keeps the composite primary key short. */
const teamIdPattern = /^[A-Za-z0-9-]{1,64}$/

export function sidebarSectionKey(section: SidebarSection) {
  return `${sidebarPrefix}${section}`
}

/** Collapse state of one team's subtree in the sidebar. */
export function teamSectionKey(teamId: string) {
  return `${sidebarPrefix}${teamPrefix}${teamId}`
}

/** Collapse state of the "Cycles" node inside one team's subtree. */
export function teamCyclesKey(teamId: string) {
  return `${sidebarPrefix}${cyclesPrefix}${teamId}`
}

/**
 * Which catalog entry `key` is: a boolean section (with the team id when it
 * is a team subtree, for the command to verify against the workspace) or an
 * enum tab. `null` for anything else.
 */
export function preferenceSpec(key: string): PreferenceSpec | null {
  if (key === SIDEBAR_COLLAPSED_KEY) return { kind: "boolean" }
  if (key === SIDEBAR_WIDTH_KEY) {
    return {
      kind: "integer",
      max: SIDEBAR_MAX_WIDTH,
      min: SIDEBAR_MIN_WIDTH,
    }
  }
  if (key === "myIssues.tab") return { kind: "enum", values: myIssuesTabs }
  if (key === "views.tab") return { kind: "enum", values: viewsTabs }
  if (key === SHORTCUT_MODE_KEY) {
    return { kind: "enum", values: shortcutModeValues }
  }
  if (!key.startsWith(sidebarPrefix)) return null
  const section = key.slice(sidebarPrefix.length)
  if ((sidebarSections as readonly string[]).includes(section)) {
    return { kind: "boolean" }
  }
  const prefix = [teamPrefix, cyclesPrefix].find((candidate) =>
    section.startsWith(candidate),
  )
  if (!prefix) return null
  const teamId = section.slice(prefix.length)
  return teamIdPattern.test(teamId) ? { kind: "boolean", teamId } : null
}

/**
 * The typed value behind a stored or incoming one, or `null` when it does
 * not fit the key: booleans travel as `"true"`/`"false"`, enums as the token.
 */
export function parsePreferenceValue(
  key: string,
  raw: string,
): PreferenceValue | null {
  const spec = preferenceSpec(key)
  if (!spec) return null
  if (spec.kind === "boolean") {
    return raw === "true" ? true : raw === "false" ? false : null
  }
  if (spec.kind === "integer") {
    if (!/^\d+$/.test(raw)) return null
    const value = Number(raw)
    return Number.isInteger(value) && value >= spec.min && value <= spec.max
      ? value
      : null
  }
  return spec.values.includes(raw) ? raw : null
}

export function serializePreferenceValue(value: PreferenceValue): string {
  return typeof value === "string" ? value : String(value)
}

export interface SidebarResizeResult {
  collapsed: boolean
  width: number
}

/** Applies the drag threshold and width limits to one requested sidebar size. */
export function resolveSidebarResize(
  currentWidth: number,
  requestedWidth: number,
): SidebarResizeResult {
  if (requestedWidth < SIDEBAR_COLLAPSE_THRESHOLD) {
    return { collapsed: true, width: currentWidth }
  }
  return {
    collapsed: false,
    width: Math.min(
      SIDEBAR_MAX_WIDTH,
      Math.max(SIDEBAR_MIN_WIDTH, Math.round(requestedWidth)),
    ),
  }
}

export function resetSidebarResize(): SidebarResizeResult {
  return { collapsed: false, width: SIDEBAR_DEFAULT_WIDTH }
}
