/**
 * One civil day of a project progress series or a cycle burn-up.
 * Future days of a cycle (after today, through the planned end) carry nulls
 * instead of a carried-forward total (BR-PAR-027).
 */
export type ProgressPoint = {
  completed: number | null
  date: string
  scope: number | null
  started: number | null
}

/**
 * `successRate` is BR-PAR-026 on the last elapsed day:
 * (done + in_progress × 0.25) / scope, scope = issues not canceled.
 * Null when that day's scope is 0, or when every day is still in the future.
 */
export type ProgressSeries = {
  points: ProgressPoint[]
  successRate: number | null
  /**
   * True when either end of the requested range was cut to
   * `progressSeriesMaxDays`. The lookback is anchored on today, so a planned
   * end years ahead does not push the window off the days already elapsed.
   * The first point carries state accumulated up to the new start.
   */
  truncated: boolean
}

/** Ids one `projectProgressSeriesBatch` call accepts (one project-list page). */
export const projectProgressSeriesBatchMax = 100

/**
 * Civil days a series may look back from its end. Three years: 365×3 plus
 * one leap day. The range is inclusive, so a clamped series has at most
 * `progressSeriesMaxDays + 1` points. A start of `0100-01-01` is a valid
 * project date and must not allocate one point per day since then.
 */
export const progressSeriesMaxDays = 1096

/**
 * Points one batch may allocate before replay. A full page of series, each
 * clamped to the inclusive window above (`maxDays + 1`). Past this the
 * command refuses with `errors.progress.batchTooLarge` and builds no points.
 */
export const progressSeriesBatchMaxPoints =
  projectProgressSeriesBatchMax * (progressSeriesMaxDays + 1)

/** Same formula as the series, for the live cycle aggregate. */
export function cycleSuccessRate(
  done: number,
  inProgress: number,
  scope: number,
): number | null {
  if (scope === 0) return null
  return (done + 0.25 * inProgress) / scope
}
