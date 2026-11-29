import { useRouter } from "@tanstack/react-router"
import * as React from "react"
import { useI18n } from "@/lib/i18n/context"
import { isProjectStatus, type ProjectStatus } from "@/lib/project-fields"

const labelWidth = 104
const plotWidth = 360
const padRight = 16
const viewWidth = labelWidth + plotWidth + padRight
const padTop = 20
const padBottom = 22
const rowHeight = 28
const barHeight = 8
const maxMonthLabels = 8
const nameChars = 16

/**
 * Five project statuses, three `status-*` tokens. Paused and canceled reuse
 * progress and neutral at a lower opacity so they stay distinct without a
 * new color (DESIGN.md is unchanged).
 */
const statusPaint: Record<ProjectStatus, { fill: string; tip: string }> = {
  canceled: {
    fill: "fill-status-neutral/50",
    tip: "stroke-status-neutral",
  },
  completed: {
    fill: "fill-status-done",
    tip: "stroke-status-done",
  },
  in_progress: {
    fill: "fill-status-progress",
    tip: "stroke-status-progress",
  },
  paused: {
    fill: "fill-status-progress/40",
    tip: "stroke-status-progress",
  },
  planned: {
    fill: "fill-status-neutral",
    tip: "stroke-status-neutral",
  },
}

const neutralPaint = statusPaint.planned

export type TimelineProject = {
  createdAt: Date | string
  id: string
  name: string
  startDate: string | null
  status: string
  targetDate: string | null
}

type TimelineBar = {
  barY: number
  centerY: number
  end: string
  fillClass: string
  id: string
  kind: "bar" | "point"
  label: string
  name: string
  open: boolean
  start: string
  tip: string | null
  tipClass: string
  width: number
  x: number
  y: number
}

type TimelineTick = {
  anchor: "end" | "middle" | "start"
  month: string
  text: string
  x: number
  y: number
}

type TimelineGeometry = {
  bars: TimelineBar[]
  domainEnd: string
  domainStart: string
  height: number
  periodEnd: string
  periodStart: string
  plotWidth: number
  plotX: number
  ticks: TimelineTick[]
  todayAnchor: "end" | "middle" | "start"
  todayX: number
  width: number
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function civilOfInstant(value: Date | string): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? todayCivil()
      : value.toISOString().slice(0, 10)
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10)
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return todayCivil()
  return parsed.toISOString().slice(0, 10)
}

/** UTC civil day, the same clock the progress series uses. */
function todayCivil(now = new Date()): string {
  return now.toISOString().slice(0, 10)
}

function parseCivil(iso: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso)
  if (!match) return Number.NaN
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
}

function formatCivil(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function monthStart(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
}

function addMonths(ms: number, count: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1)
}

function truncateName(name: string): string {
  const chars = [...name]
  if (chars.length <= nameChars) return name
  return `${chars.slice(0, nameChars - 1).join("")}…`
}

function paintOf(status: string): { fill: string; tip: string } {
  if (!isProjectStatus(status)) return neutralPaint
  return statusPaint[status]
}

/**
 * A bar runs from `startDate ?? createdAt` to `targetDate`. Without a
 * target, it runs to today and stays open. With neither date, it is a
 * point on `createdAt`. A target on the start day is a point; a target
 * before that day is still a bar (the builder swaps the ends).
 */
function markOf(
  project: TimelineProject,
  today: string,
): { end: string; kind: "bar" | "point"; open: boolean; start: string } {
  const created = civilOfInstant(project.createdAt)
  if (!project.startDate && !project.targetDate) {
    return { end: created, kind: "point", open: false, start: created }
  }
  const start = project.startDate ?? created
  if (!project.targetDate) {
    if (start >= today) {
      return { end: start, kind: "point", open: false, start }
    }
    return { end: today, kind: "bar", open: true, start }
  }
  if (project.targetDate === start) {
    return { end: start, kind: "point", open: false, start }
  }
  return {
    end: project.targetDate,
    kind: "bar",
    open: false,
    start,
  }
}

function labelIndexes(count: number): number[] {
  if (count <= 0) return []
  if (count <= maxMonthLabels) {
    return Array.from({ length: count }, (_, index) => index)
  }
  const indexes: number[] = []
  for (let index = 0; index < maxMonthLabels; index++) {
    indexes.push(Math.round((index * (count - 1)) / (maxMonthLabels - 1)))
  }
  return [...new Set(indexes)]
}

function monthKey(ms: number): string {
  const date = new Date(ms)
  const month = String(date.getUTCMonth() + 1).padStart(2, "0")
  return `${date.getUTCFullYear()}-${month}`
}

/** Period copy in the chart name keeps the full year. */
function monthLabel(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
    year: "numeric",
  }).format(new Date(ms))
}

/**
 * Axis ticks stay `month: "short"`. The two-digit year is only on the
 * first tick of each year so neighbouring labels do not collide.
 */
function tickText(ms: number, locale: string, showYear: boolean): string {
  const date = new Date(ms)
  const month = new Intl.DateTimeFormat(locale, {
    month: "short",
    timeZone: "UTC",
  }).format(date)
  if (!showYear) return month
  const year = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    year: "2-digit",
  }).format(date)
  return `${month} ${year}`
}

function tickAnchor(index: number, count: number): "end" | "middle" | "start" {
  if (count <= 1) return "middle"
  if (index === 0) return "start"
  if (index === count - 1) return "end"
  return "middle"
}

function todayTextAnchor(x: number): "end" | "middle" | "start" {
  if (x < labelWidth + 36) return "start"
  if (x > viewWidth - 36) return "end"
  return "middle"
}

function xAt(ms: number, start: number, end: number): number {
  const span = end - start
  if (span <= 0) return labelWidth
  const ratio = (ms - start) / span
  return labelWidth + Math.min(1, Math.max(0, ratio)) * plotWidth
}

function openTip(x: number, y: number, tipX: number): string {
  const mid = y + barHeight / 2
  const bottom = y + barHeight
  return `M${x} ${y} L${tipX} ${mid} L${x} ${bottom}`
}

function buildTimeline(
  projects: readonly TimelineProject[],
  today: string,
  locale: string,
): TimelineGeometry {
  const todayMs = parseCivil(today)
  let min = todayMs
  let max = todayMs
  const marks = projects.map((project) => {
    const mark = markOf(project, today)
    const startMs = parseCivil(mark.start)
    const endMs = parseCivil(mark.end)
    if (!Number.isNaN(startMs)) {
      min = Math.min(min, startMs)
      max = Math.max(max, startMs)
    }
    if (!Number.isNaN(endMs)) {
      min = Math.min(min, endMs)
      max = Math.max(max, endMs)
    }
    return { mark, project }
  })
  const domainStart = monthStart(min)
  let domainEnd = addMonths(monthStart(max), 1)
  if (domainEnd <= domainStart) domainEnd = addMonths(domainStart, 1)
  const monthCount = Math.max(
    1,
    (new Date(domainEnd).getUTCFullYear() -
      new Date(domainStart).getUTCFullYear()) *
      12 +
      (new Date(domainEnd).getUTCMonth() - new Date(domainStart).getUTCMonth()),
  )
  const labeled = labelIndexes(monthCount).map((index) =>
    addMonths(domainStart, index),
  )
  const plotRight = labelWidth + plotWidth
  const todayX = round1(xAt(todayMs, domainStart, domainEnd))
  const height = padTop + Math.max(projects.length, 1) * rowHeight + padBottom
  const bars: TimelineBar[] = marks.map(({ mark, project }, index) => {
    const paint = paintOf(project.status)
    const y = padTop + index * rowHeight
    const centerY = round1(y + rowHeight / 2)
    const barY = round1(y + (rowHeight - barHeight) / 2)
    const startMs = parseCivil(mark.start)
    const endMs = parseCivil(mark.end)
    if (mark.kind === "point" || Number.isNaN(startMs)) {
      const x = round1(
        xAt(Number.isNaN(startMs) ? todayMs : startMs, domainStart, domainEnd),
      )
      return {
        barY,
        centerY,
        end: mark.end,
        fillClass: paint.fill,
        id: project.id,
        kind: "point",
        label: truncateName(project.name),
        name: project.name,
        open: false,
        start: mark.start,
        tip: null,
        tipClass: paint.tip,
        width: 0,
        x,
        y,
      }
    }
    let x = round1(xAt(startMs, domainStart, domainEnd))
    let endX = round1(
      xAt(Number.isNaN(endMs) ? startMs : endMs, domainStart, domainEnd),
    )
    if (endX < x) {
      const swap = x
      x = endX
      endX = swap
    }
    let width = round1(endX - x)
    const minWidthCrossesToday = x < todayX && x + 3 > todayX
    if (width < 3 && !minWidthCrossesToday) width = 3
    if (x + width > plotRight) width = round1(Math.max(1, plotRight - x))
    const tipX = round1(Math.min(plotRight, x + width + 6))
    const tip =
      mark.open && tipX > x + width ? openTip(x + width, barY, tipX) : null
    return {
      barY,
      centerY,
      end: mark.end,
      fillClass: paint.fill,
      id: project.id,
      kind: "bar",
      label: truncateName(project.name),
      name: project.name,
      open: mark.open,
      start: mark.start,
      tip,
      tipClass: paint.tip,
      width,
      x,
      y,
    }
  })
  const firstMonth = labeled[0] ?? domainStart
  const lastMonth = labeled[labeled.length - 1] ?? domainStart
  return {
    bars,
    domainEnd: formatCivil(domainEnd),
    domainStart: formatCivil(domainStart),
    height,
    periodEnd: monthLabel(lastMonth, locale),
    periodStart: monthLabel(firstMonth, locale),
    plotWidth,
    plotX: labelWidth,
    ticks: labeled.map((ms, index) => {
      const year = new Date(ms).getUTCFullYear()
      const previous = labeled[index - 1]
      const showYear =
        previous === undefined || new Date(previous).getUTCFullYear() !== year
      return {
        anchor: tickAnchor(index, labeled.length),
        month: monthKey(ms),
        text: tickText(ms, locale, showYear),
        x: round1(xAt(ms, domainStart, domainEnd)),
        y: height - 6,
      }
    }),
    todayAnchor: todayTextAnchor(todayX),
    todayX,
    width: viewWidth,
  }
}

function openProject(router: ReturnType<typeof useRouter>, projectId: string) {
  void router.navigate({
    params: { projectId },
    to: "/projects/$projectId",
  })
}

/**
 * Initiative project timeline. One row per project, month axis (at most
 * eight labels), a vertical today line, and a click that opens the project.
 * No diceui gantt exists (the registry has no `gantt`), so the chart is the
 * SVG geometry above.
 */
export function ProjectTimeline({
  chartId,
  projects,
}: {
  chartId: string
  projects: TimelineProject[]
}) {
  const router = useRouter()
  const { locale, t } = useI18n()
  const geometry = React.useMemo(
    () => buildTimeline(projects, todayCivil(), locale),
    [projects, locale],
  )
  const count = projects.length
  const label =
    count === 1
      ? t("initiatives.timelineLabelOne", {
          end: geometry.periodEnd,
          start: geometry.periodStart,
        })
      : t("initiatives.timelineLabel", {
          count,
          end: geometry.periodEnd,
          start: geometry.periodStart,
        })
  const clipId = `project-timeline-${chartId}`

  return (
    // biome-ignore lint/a11y/useSemanticElements: an SVG chart is not a fieldset; group keeps the project anchors in the accessibility tree
    <svg
      aria-label={label}
      className="block h-auto w-full min-w-lg"
      data-domain-end={geometry.domainEnd}
      data-domain-start={geometry.domainStart}
      data-plot-w={geometry.plotWidth}
      data-plot-x={geometry.plotX}
      data-testid="initiative-timeline-chart"
      role="group"
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
    >
      <defs>
        <clipPath id={clipId}>
          <rect height={geometry.height} width={labelWidth - 8} x="0" y="0" />
        </clipPath>
      </defs>
      <line
        className="stroke-border"
        strokeWidth="1"
        x1={labelWidth}
        x2={labelWidth + plotWidth}
        y1={geometry.height - padBottom}
        y2={geometry.height - padBottom}
      />
      {geometry.ticks.map((tick) => (
        <text
          key={tick.month}
          className="fill-muted-foreground text-xs"
          data-month={tick.month}
          data-testid="initiative-timeline-tick"
          textAnchor={tick.anchor}
          x={tick.x}
          y={tick.y}
        >
          {tick.text}
        </text>
      ))}
      {geometry.bars.map((bar) => (
        <g key={bar.id}>
          <a
            aria-label={bar.name}
            className="cursor-pointer outline-none focus-visible:outline-2 focus-visible:outline-ring"
            data-end={bar.end}
            data-kind={bar.kind}
            data-open={bar.open ? "true" : "false"}
            data-project-id={bar.id}
            data-start={bar.start}
            data-testid="initiative-timeline-bar"
            data-width={bar.width}
            data-x={bar.x}
            href={`/projects/${bar.id}`}
            onClick={(event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return
              }
              event.preventDefault()
              openProject(router, bar.id)
            }}
          >
            <rect
              className="fill-transparent"
              height={rowHeight}
              width={viewWidth}
              x="0"
              y={bar.y}
            />
            <text
              className="fill-foreground text-xs"
              clipPath={`url(#${clipId})`}
              dominantBaseline="middle"
              x="4"
              y={bar.centerY}
            >
              {bar.label}
            </text>
            {bar.kind === "bar" ? (
              <>
                <rect
                  className={bar.fillClass}
                  height={barHeight}
                  rx={bar.open ? "0" : "3"}
                  width={bar.width}
                  x={bar.x}
                  y={bar.barY}
                />
                {bar.tip ? (
                  <path
                    className={`${bar.tipClass} fill-none`}
                    d={bar.tip}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.25"
                  />
                ) : null}
              </>
            ) : (
              <circle
                className={bar.fillClass}
                cx={bar.x}
                cy={bar.centerY}
                r="4"
              />
            )}
          </a>
        </g>
      ))}
      <line
        className="pointer-events-none stroke-foreground"
        strokeWidth="1"
        x1={geometry.todayX}
        x2={geometry.todayX}
        y1={padTop}
        y2={geometry.height - padBottom}
      />
      <text
        className="pointer-events-none fill-foreground text-xs"
        dominantBaseline="middle"
        textAnchor={geometry.todayAnchor}
        x={geometry.todayX}
        y="11"
      >
        {t("initiatives.timelineToday")}
      </text>
    </svg>
  )
}
