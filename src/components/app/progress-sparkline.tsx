import { useI18n } from "@/lib/i18n/context"

const width = 48
const height = 16
const pad = 1

/**
 * 48×16 completed line for one project series. The svg is decorative; the
 * `n/m` count beside it is what a screen reader hears. A missing or empty
 * series draws the baseline so the column still lines up.
 */
export function ProgressSparkline({
  completed,
  points,
  total,
}: {
  completed: number
  points: readonly { completed: number | null }[]
  total: number
}) {
  const { t } = useI18n()
  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5"
      data-testid="progress-sparkline"
    >
      <svg
        aria-hidden="true"
        className="h-4 w-12 shrink-0"
        data-slot="progress-sparkline"
        fill="none"
        viewBox="0 0 48 16"
      >
        <polyline
          className="stroke-status-done"
          points={sparklinePoints(points)}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      </svg>
      <span className="truncate tabular-nums">
        {t("project.progressCount", { done: completed, total })}
      </span>
    </span>
  )
}

function sparklinePoints(points: readonly { completed: number | null }[]) {
  const values = points.flatMap((point) =>
    point.completed === null ? [] : [point.completed],
  )
  const yAt = (value: number, peak: number) => {
    const inner = height - pad * 2
    return pad + (1 - value / peak) * inner
  }
  if (values.length === 0) {
    const y = yAt(0, 1).toFixed(1)
    return `${pad},${y} ${(width - pad).toFixed(1)},${y}`
  }
  const peak = Math.max(1, ...values)
  const inner = width - pad * 2
  const coords = values.map((value, index) => {
    const x =
      values.length === 1
        ? width / 2
        : pad + (index / (values.length - 1)) * inner
    return `${x.toFixed(1)},${yAt(value, peak).toFixed(1)}`
  })
  // One elapsed day is a dot: a polyline needs two identical points.
  if (coords.length === 1) return `${coords[0]} ${coords[0]}`
  return coords.join(" ")
}
