import type { MessageKey } from "@/lib/i18n/dictionary"
import { isProjectTargetDate } from "@/lib/project-fields"

/**
 * Derived, never stored: `completed` wins whatever the dates say, the rest
 * compares the civil dates with `today` (a `YYYY-MM-DD` string, so the
 * caller decides which calendar day "today" is).
 */
export const cycleStates = ["active", "upcoming", "past", "completed"] as const
export type CycleState = (typeof cycleStates)[number]

export type CycleDates = { endDate: string; startDate: string }

export const cycleNameMax = 80
/**
 * Cycles one team may hold, completed ones included; `errors.cycle.tooMany`
 * past it. Ten years of weekly cycles, so the list stays one bounded
 * statement and a member cannot grow it without limit.
 */
export const cyclesPerTeamMax = 520

/** Same calendar-date shape and validation as `project.targetDate`. */
export function isCycleDate(value: string): boolean {
  return isProjectTargetDate(value)
}

/** `start ≤ end`, both valid dates; string comparison is date order for `YYYY-MM-DD`. */
export function isCycleRange(dates: CycleDates): boolean {
  return (
    isCycleDate(dates.startDate) &&
    isCycleDate(dates.endDate) &&
    dates.startDate <= dates.endDate
  )
}

/** Closed intervals on civil dates: `[a.start, a.end]` meets `[b.start, b.end]`. */
export function cycleRangesOverlap(a: CycleDates, b: CycleDates): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate
}

/**
 * The civil date of `now` in UTC. The server has no user timezone; the UI
 * may pass its own local date to the state helpers instead.
 */
export function todayIsoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

export function cycleState(
  cycle: { completedAt: Date | number | null } & CycleDates,
  today: string = todayIsoDate(),
): CycleState {
  if (cycle.completedAt !== null) return "completed"
  if (cycle.startDate > today) return "upcoming"
  if (cycle.endDate < today) return "past"
  return "active"
}

export function cycleStateKey(state: CycleState): MessageKey {
  switch (state) {
    case "active":
      return "cycle.current"
    case "upcoming":
      return "cycle.upcoming"
    case "past":
      return "cycle.past"
    default:
      return "cycle.completed"
  }
}

const dayMs = 86_400_000

function parseIsoDate(value: string): number {
  const [year, month, day] = value.split("-").map(Number)
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1)
}

function formatIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

export function addDays(date: string, days: number): string {
  return formatIsoDate(parseIsoDate(date) + days * dayMs)
}

/** Monday to Sunday of the week that contains `date`. */
export function weekOf(date: string): CycleDates {
  const ms = parseIsoDate(date)
  // `getUTCDay()` is 0 for Sunday; shift so Monday is day 0.
  const offset = (new Date(ms).getUTCDay() + 6) % 7
  const startDate = formatIsoDate(ms - offset * dayMs)
  return { endDate: addDays(startDate, 6), startDate }
}

/** Monday to Sunday of the first week that starts on or after `date`. */
export function weekStartingOnOrAfter(date: string): CycleDates {
  const week = weekOf(date)
  return week.startDate === date ? week : weekOf(addDays(week.endDate, 1))
}

/**
 * The next Monday-to-Sunday week after the team's last cycle, never before
 * the current week: without a previous cycle (or after a gap) the suggestion
 * is this week, so the first cycle of a team is active as soon as it exists.
 */
export function suggestNextCycleDates(
  lastCycle: Pick<CycleDates, "endDate"> | null,
  today: string = todayIsoDate(),
): CycleDates {
  const current = weekOf(today)
  if (!lastCycle) return current
  const following = weekStartingOnOrAfter(addDays(lastCycle.endDate, 1))
  return following.startDate > current.startDate ? following : current
}
