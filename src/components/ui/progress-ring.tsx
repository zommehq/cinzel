import { useI18n } from "@/lib/i18n/context"
import { cn } from "@/lib/utils"

/**
 * 16px completion ring for milestones, cycles and projects. The track is a
 * `border` circle; the value arc is the same circle with `stroke-dasharray`
 * set to its circumference and the offset shifted by the remaining share,
 * starting at twelve o'clock. The tone maps the arc onto the semantic tokens:
 * done, in progress, overdue.
 */

type ProgressRingTone = "done" | "overdue" | "progress"

const RADIUS = 6
const CIRCUMFERENCE = Number((2 * Math.PI * RADIUS).toFixed(1))

const toneClass: Record<ProgressRingTone, string> = {
  done: "stroke-status-done",
  overdue: "stroke-priority-urgent",
  progress: "stroke-status-progress",
}

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

function ProgressRing({
  "aria-label": ariaLabel,
  className,
  tone,
  value,
}: {
  /** Overrides the default "{value}%" label when the context needs more. */
  "aria-label"?: string
  className?: string
  tone?: ProgressRingTone
  /** Completion share, 0 to 100; out-of-range values are clamped. */
  value: number
}) {
  const { t } = useI18n()
  const percent = clampPercent(value)
  const resolvedTone = tone ?? (percent >= 100 ? "done" : "progress")
  const offset = CIRCUMFERENCE * (1 - percent / 100)
  return (
    <svg
      aria-label={ariaLabel ?? t("common.percent", { value: percent })}
      className={cn("size-4 shrink-0", className)}
      data-slot="progress-ring"
      data-tone={resolvedTone}
      data-value={percent}
      fill="none"
      role="img"
      viewBox="0 0 16 16"
    >
      <circle className="stroke-border" cx="8" cy="8" r={RADIUS} strokeWidth="2" />
      <circle
        className={cn("transition-[stroke-dashoffset]", toneClass[resolvedTone])}
        cx="8"
        cy="8"
        r={RADIUS}
        strokeDasharray={String(CIRCUMFERENCE)}
        strokeDashoffset={String(offset)}
        strokeLinecap="round"
        strokeWidth="2"
        transform="rotate(-90 8 8)"
      />
    </svg>
  )
}

export { ProgressRing }
export type { ProgressRingTone }
