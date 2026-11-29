import { useI18n } from "@/lib/i18n/context"
import type { ProgressPoint } from "@/lib/progress-fields"

const viewWidth = 320
const viewHeight = 96
const padLeft = 4
const padRight = 4
const padTop = 8
const padBottom = 8
const maxLabels = 6

type LineKey = "completed" | "scope" | "started"

// `--primary` and `--status-done` are the same hex, so Started cannot use
// primary or it paints on top of Completed. Progress is the distinct token.
// Scope uses foreground so the line stays readable on the inset panel in
// both themes. `border` sits too close to that panel to clear 3:1.
const lineClass: Record<LineKey, string> = {
  completed: "stroke-status-done",
  scope: "stroke-foreground",
  started: "stroke-status-progress",
}

/**
 * Last elapsed day of a burn-up. Future days are null and are not totals.
 * `successRate` on the series is this same day, with in-progress weighted.
 */
export function latestBurnupTotals(points: ProgressPoint[]) {
  let completed = 0
  let scope = 0
  let started = 0
  for (const point of points) {
    if (
      point.scope === null ||
      point.started === null ||
      point.completed === null
    ) {
      break
    }
    completed = point.completed
    scope = point.scope
    started = point.started
  }
  return { completed, scope, started }
}

function labelIndexes(count: number): number[] {
  if (count <= 0) return []
  if (count <= maxLabels) {
    return Array.from({ length: count }, (_, index) => index)
  }
  const indexes: number[] = []
  for (let index = 0; index < maxLabels; index++) {
    indexes.push(Math.round((index * (count - 1)) / (maxLabels - 1)))
  }
  return [...new Set(indexes)]
}

function chartGeometry(points: ProgressPoint[]) {
  const count = points.length
  const innerWidth = viewWidth - padLeft - padRight
  const innerHeight = viewHeight - padTop - padBottom
  const peak = Math.max(
    1,
    ...points.flatMap((point) =>
      [point.scope, point.started, point.completed].filter(
        (value): value is number => value !== null,
      ),
    ),
  )
  const xAt = (index: number) =>
    count <= 1 ? padLeft : padLeft + (index / (count - 1)) * innerWidth
  const yAt = (value: number) => padTop + (1 - value / peak) * innerHeight
  const line = (key: LineKey) => {
    const pairs: string[] = []
    for (const [index, point] of points.entries()) {
      const value = point[key]
      if (value === null) continue
      pairs.push(`${xAt(index).toFixed(1)},${yAt(value).toFixed(1)}`)
    }
    // A single elapsed day gives one pair, which a polyline does not paint;
    // repeating it makes a zero-length subpath the round linecap renders as
    // a dot (rev-g3 P3 on 4.7).
    if (pairs.length === 1) return `${pairs[0]} ${pairs[0]}`
    if (pairs.length > 0) return pairs.join(" ")
    const baseline = yAt(0).toFixed(1)
    return `${padLeft},${baseline} ${(padLeft + innerWidth).toFixed(1)},${baseline}`
  }
  const firstFuture = points.findIndex((point) => point.scope === null)
  const hatch =
    firstFuture === -1
      ? null
      : {
          width: Math.max(0, viewWidth - padRight - xAt(firstFuture)),
          x: xAt(firstFuture),
        }
  return {
    completed: line("completed"),
    hatch,
    labels: labelIndexes(count).map((index) => ({
      date: points[index]?.date ?? "",
      x: xAt(index),
    })),
    scope: line("scope"),
    started: line("started"),
  }
}

function civilLabel(iso: string, locale: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!match) return iso
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  )
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "numeric",
    timeZone: "UTC",
  }).format(date)
}

/**
 * Daily burn-up (BR-PAR-027): scope, started and completed. Days after today
 * stay null and are drawn as a hatch, not as a carried-forward line.
 */
export function CycleBurnup({
  patternId,
  points,
}: {
  patternId: string
  points: ProgressPoint[]
}) {
  const { formatNumber, locale, t } = useI18n()
  const geometry = chartGeometry(points)
  const pattern = `cycle-burnup-${patternId}`
  const totals = latestBurnupTotals(points)
  const label = t("cycle.burnupLabel", {
    completed: formatNumber(totals.completed),
    scope: formatNumber(totals.scope),
    started: formatNumber(totals.started),
  })

  return (
    <figure className="min-w-0" data-testid="cycle-burnup">
      <svg
        aria-label={label}
        className="block h-28 w-full max-w-full"
        role="img"
        viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      >
        <defs>
          <pattern
            height="6"
            id={pattern}
            patternUnits="userSpaceOnUse"
            width="6"
          >
            <path
              className="stroke-muted-foreground"
              d="M0 6 L6 0"
              fill="none"
              strokeWidth="0.75"
            />
          </pattern>
        </defs>
        {geometry.hatch ? (
          <rect
            fill={`url(#${pattern})`}
            height={viewHeight - padTop - padBottom}
            width={geometry.hatch?.width ?? 0}
            x={geometry.hatch?.x ?? 0}
            y={padTop}
          />
        ) : null}
        <polyline
          className={`${lineClass.scope} fill-none`}
          points={geometry.scope}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.75"
        />
        {/* Under Completed, and a little wider, so a shared run still shows
            the dash beside the solid line. */}
        <polyline
          className={`${lineClass.started} fill-none`}
          points={geometry.started}
          strokeDasharray="6 4"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="2.75"
        />
        <polyline
          className={`${lineClass.completed} fill-none`}
          points={geometry.completed}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.75"
        />
      </svg>
      <div
        aria-hidden="true"
        className="flex justify-between gap-1 overflow-hidden text-xs text-muted-foreground"
      >
        {geometry.labels.map((item) => (
          <span key={item.date}>{civilLabel(item.date, locale)}</span>
        ))}
      </div>
      <ul
        aria-hidden="true"
        className="mt-1 flex flex-wrap gap-3 text-xs text-muted-foreground"
      >
        <li className="flex items-center gap-1.5">
          <span className="h-0.5 w-3 bg-foreground" />
          {t("cycle.scope")}
        </li>
        <li className="flex items-center gap-1.5">
          <span className="inline-block w-3 border-status-progress border-t-2 border-dashed" />
          {t("cycle.burnupStarted")}
        </li>
        <li className="flex items-center gap-1.5">
          <span className="h-0.5 w-3 bg-status-done" />
          {t("cycle.done")}
        </li>
      </ul>
    </figure>
  )
}
