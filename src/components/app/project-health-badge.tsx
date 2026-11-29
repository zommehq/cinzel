import { useI18n } from "@/lib/i18n/context"
import {
  daysSinceUpdate,
  healthStateKey,
  type ProjectHealthState,
} from "@/lib/project-fields"
import { cn } from "@/lib/utils"

/** Anything the server may hand us for a timestamp after serialization. */
export type UpdateInstant = Date | number | string | null | undefined

export function toInstant(value: UpdateInstant): Date | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value : new Date(value)
}

/**
 * Derived health as a 20px `badge` row: 14px status circle plus label with
 * the health of the last update and its age ("On track · 3d"), "No update for 12d", "No update
 * expected" for closed projects, or "No update" before the first one.
 * `lastUpdateAt` only feeds the age; the state itself is computed on the
 * server (`healthState` in `src/lib/project-fields`).
 */
export function ProjectHealthBadge({
  className,
  lastUpdateAt,
  showAge = true,
  state,
}: {
  className?: string
  lastUpdateAt?: UpdateInstant
  /** Hides the age suffix, e.g. inside an update where the date is shown. */
  showAge?: boolean
  state: ProjectHealthState
}) {
  const { t } = useI18n()
  // `Date.now()` only feeds a day count; the server-rendered and hydrated
  // values agree except across a midnight boundary.
  const days = daysSinceUpdate(toInstant(lastUpdateAt), Date.now())
  const label = (() => {
    switch (state) {
      case "missing_update":
        return t("project.updateMissing", { days: days ?? 0 })
      case "on_track":
      case "at_risk":
      case "off_track":
        return showAge && days !== null
          ? `${t(healthStateKey(state))} · ${t("project.updateAge", { days })}`
          : t(healthStateKey(state))
      default:
        return t(healthStateKey(state))
    }
  })()
  const muted =
    state === "none" || state === "missing_update" || state === "not_expected"

  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1.5 text-xs",
        muted ? "text-muted-foreground" : "font-medium text-foreground",
        className,
      )}
      data-health-state={state}
      data-slot="project-health"
      suppressHydrationWarning
    >
      <HealthCircle state={state} />
      <span className="truncate">{label}</span>
    </span>
  )
}

/** 14px circle in the semantic token of the state (DESIGN.md `status-*`). */
function HealthCircle({ state }: { state: ProjectHealthState }) {
  return (
    <svg aria-hidden="true" className="size-4 shrink-0" viewBox="0 0 14 14">
      {state === "on_track" ? (
        <circle className="fill-label-green" cx="7" cy="7" r="4" />
      ) : state === "at_risk" ? (
        <circle className="fill-status-progress" cx="7" cy="7" r="4" />
      ) : state === "off_track" ? (
        <circle className="fill-destructive" cx="7" cy="7" r="4" />
      ) : state === "missing_update" ? (
        <circle
          className="stroke-destructive"
          cx="7"
          cy="7"
          fill="none"
          r="4"
          strokeDasharray="2 2"
          strokeWidth="1.5"
        />
      ) : state === "not_expected" ? (
        <>
          <circle
            className="stroke-status-neutral"
            cx="7"
            cy="7"
            fill="none"
            r="4"
            strokeWidth="1.5"
          />
          <path
            className="stroke-status-neutral"
            d="M5 5l4 4"
            strokeWidth="1.5"
          />
        </>
      ) : (
        <circle
          className="stroke-status-neutral"
          cx="7"
          cy="7"
          fill="none"
          r="4"
          strokeDasharray="2 2"
          strokeWidth="1.5"
        />
      )}
    </svg>
  )
}
