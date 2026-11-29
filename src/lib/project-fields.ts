import type { MessageKey } from "@/lib/i18n/dictionary"

export const projectStatuses = [
  "planned",
  "in_progress",
  "paused",
  "completed",
  "canceled",
] as const
export type ProjectStatus = (typeof projectStatuses)[number]

export const projectHealths = [
  "none",
  "on_track",
  "at_risk",
  "off_track",
] as const
export type ProjectHealth = (typeof projectHealths)[number]

export const defaultProjectStatus: ProjectStatus = "planned"
export const defaultProjectHealth: ProjectHealth = "none"

const projectTargetDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/

export function isProjectStatus(value: string): value is ProjectStatus {
  return (projectStatuses as readonly string[]).includes(value)
}

export function isProjectHealth(value: string): value is ProjectHealth {
  return (projectHealths as readonly string[]).includes(value)
}

/**
 * Canonical calendar date as `YYYY-MM-DD`. Rejects the right shape with an
 * impossible day (2026-02-31) instead of rolling it into March.
 */
export function isProjectTargetDate(value: string): boolean {
  const match = projectTargetDatePattern.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/**
 * Earliest civil date a project `startDate` or `targetDate` may use.
 * Cycles and milestones stay on `isProjectTargetDate` and are not floored.
 */
export const projectDateMin = "2000-01-01"

/**
 * Latest project date is this many years after the UTC civil day of `now`,
 * inclusive. A start in year 100 is a real calendar day; without this window
 * a progress series would allocate one point per day back to it.
 */
export const projectDateMaxYearsAhead = 20

/**
 * A project start or target: a real civil date inside
 * [`projectDateMin`, the UTC day of `now` plus `projectDateMaxYearsAhead`].
 * A 29 Feb that has no counterpart twenty years on lands on 28 Feb.
 */
export function isProjectPlanningDate(
  value: string,
  now: Date = new Date(),
): boolean {
  if (!isProjectTargetDate(value)) return false
  const today = now.toISOString().slice(0, 10)
  const ceiling = addUtcYears(today, projectDateMaxYearsAhead)
  return value >= projectDateMin && value <= ceiling
}

function addUtcYears(isoDate: string, years: number): string {
  const [yearText, monthText, dayText] = isoDate.split("-")
  const year = Number(yearText) + years
  const month = Number(monthText)
  const day = Number(dayText)
  const shifted = new Date(Date.UTC(year, month - 1, day))
  if (shifted.getUTCMonth() !== month - 1) {
    return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
  }
  return shifted.toISOString().slice(0, 10)
}

export function statusKey(status: ProjectStatus): MessageKey {
  return `projectStatus.${status}`
}

export function healthKey(health: ProjectHealth): MessageKey {
  return `projectHealth.${health}`
}

/** Statuses under which a project no longer expects updates. */
export const closedProjectStatuses = ["completed", "canceled"] as const

export function isClosedProjectStatus(status: string): boolean {
  return (closedProjectStatuses as readonly string[]).includes(status)
}

/**
 * The healths an update can carry: `none` is what a project shows before its
 * first update, never something an author posts.
 */
export const projectUpdateHealths = [
  "on_track",
  "at_risk",
  "off_track",
] as const
export type ProjectUpdateHealth = (typeof projectUpdateHealths)[number]

export function isProjectUpdateHealth(
  value: string,
): value is ProjectUpdateHealth {
  return (projectUpdateHealths as readonly string[]).includes(value)
}

export const projectUpdateBodyMax = 20_000

/** Days an update stays current before the project reads "update missing". */
export const updateCadenceDays = 7

const dayMs = 86_400_000

/**
 * What the health column means today. `health` is a copy of the latest
 * update (`postProjectUpdate`), so the state derives from its age and from
 * the project status rather than from the column alone.
 */
export type ProjectHealthState =
  | ProjectHealth
  | "missing_update"
  | "not_expected"

export function healthState(
  input: {
    health: string
    lastUpdateAt: Date | number | null
    status: string
  },
  now: Date | number,
): ProjectHealthState {
  // A closed project is judged by its outcome, not by its update cadence,
  // so this comes before "never updated".
  if (isClosedProjectStatus(input.status)) return "not_expected"
  if (input.lastUpdateAt === null) return "none"
  const age = toMs(now) - toMs(input.lastUpdateAt)
  if (age > updateCadenceDays * dayMs) return "missing_update"
  return isProjectHealth(input.health) ? input.health : "none"
}

/** Whole days since the last update; `null` when there was none. */
export function daysSinceUpdate(
  lastUpdateAt: Date | number | null,
  now: Date | number,
): number | null {
  if (lastUpdateAt === null) return null
  return Math.max(0, Math.floor((toMs(now) - toMs(lastUpdateAt)) / dayMs))
}

function toMs(value: Date | number) {
  return value instanceof Date ? value.getTime() : value
}

export function healthStateKey(state: ProjectHealthState): MessageKey {
  return `projectHealth.${state}`
}
