import * as React from "react"
import { Button } from "@/components/ui/button"
import { Chip, ChipLabel } from "@/components/ui/chip"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import {
  type IssuePriority,
  type IssueStatus,
  issuePriorities,
  type LabelColor,
  priorityKey,
  statusKey,
  statusOrder,
} from "@/lib/issue-fields"
import {
  assigneeMe,
  assigneeUnassigned,
  cycleCurrent,
  cycleNone,
  type IssueQuery,
  isNegated,
  toggleNegation,
} from "@/lib/issue-query"
import { cn } from "@/lib/utils"
import { listMilestonesFn } from "@/server/fns"
import FilterIcon from "~icons/tabler/filter"
import { IconButton } from "./icon-button"
import { labelDotClass } from "./label-colors"
import { PriorityIcon } from "./priority-icon"
import { StatusIcon } from "./status-icon"

/**
 * The URL filters of `IssueQuery` a user picks by hand. `team` and
 * `showSubIssues` come from the sidebar and the display options. A page
 * that fixes one of them (the cycle page) passes `dimensions` without it.
 */
export const filterDimensions = [
  "status",
  "priority",
  "assignee",
  "label",
  "project",
  "milestone",
  "cycle",
] as const
export type FilterDimension = (typeof filterDimensions)[number]

export interface IssueFilterOptions {
  /** Cycles offered by id beside `current`/`none`; omitted by pages without a team. */
  cycles?: { id: string; label: string }[]
  labels: { color: LabelColor; id: string; name: string }[]
  members: {
    banned?: boolean | null
    id: string
    image?: string | null
    kind?: string
    name: string
  }[]
  /** Names for milestone chips, filled when that dimension is expanded. */
  milestones?: readonly { id: string; name: string }[]
  projects: { id: string; name: string; archivedAt?: Date | null }[]
  /** Teams offered by the team-move picker; omitted by pages without them. */
  teams?: { id: string; key: string; name: string }[]
}

/** The row fields the value counters read; a subset of `listIssues` rows. */
export interface FilterableIssue {
  assigneeUserId: string | null
  cycleId?: string | null
  labels: { id: string }[]
  milestoneId?: string | null
  priority: string
  projectId: string | null
  status: string
}

export const dimensionKey: Record<FilterDimension, MessageKey> = {
  assignee: "issues.group.assignee",
  cycle: "issues.group.cycle",
  label: "issues.group.label",
  milestone: "issue.milestone",
  priority: "issues.group.priority",
  project: "issues.group.project",
  status: "issues.group.status",
}

/**
 * Counts per value over the rows currently loaded; `me` is resolved by the
 * page. `cycle: current` is resolved per team on the server and has no
 * count here (the list shows none for it).
 */
export function countFilterValues(
  issues: readonly FilterableIssue[],
  currentUserId: string,
): Record<FilterDimension, Map<string, number>> {
  const counts: Record<FilterDimension, Map<string, number>> = {
    assignee: new Map(),
    cycle: new Map(),
    label: new Map(),
    milestone: new Map(),
    priority: new Map(),
    project: new Map(),
    status: new Map(),
  }
  const bump = (map: Map<string, number>, key: string) =>
    map.set(key, (map.get(key) ?? 0) + 1)
  for (const issue of issues) {
    bump(counts.status, issue.status)
    bump(counts.priority, issue.priority)
    if (issue.assigneeUserId === null) {
      bump(counts.assignee, assigneeUnassigned)
    } else {
      bump(counts.assignee, issue.assigneeUserId)
      if (issue.assigneeUserId === currentUserId) {
        bump(counts.assignee, assigneeMe)
      }
    }
    if (issue.projectId !== null) bump(counts.project, issue.projectId)
    if (issue.milestoneId) bump(counts.milestone, issue.milestoneId)
    if (issue.cycleId === null) bump(counts.cycle, cycleNone)
    else if (issue.cycleId) bump(counts.cycle, issue.cycleId)
    for (const label of issue.labels) bump(counts.label, label.id)
  }
  return counts
}

export function toggleFilterValue(
  query: IssueQuery,
  dimension: FilterDimension,
  value: string,
): IssueQuery {
  const current = (query[dimension] ?? []) as readonly string[]
  const next = current.includes(value)
    ? current.filter((item) => item !== value)
    : [...current, value]
  const out: IssueQuery = { ...query }
  if (next.length === 0) return clearFilterDimension(out, dimension)
  out[dimension] = next as never
  return out
}

/** `query` without `dimension` and, with it, without its "is not" verb. */
export function clearFilterDimension(
  query: IssueQuery,
  dimension: FilterDimension,
): IssueQuery {
  const out: IssueQuery = { ...query }
  delete out[dimension]
  return dropNegation(out, dimension)
}

export function clearFilters(query: IssueQuery): IssueQuery {
  const out: IssueQuery = { ...query }
  for (const dimension of filterDimensions) delete out[dimension]
  delete out.not
  return out
}

function dropNegation(query: IssueQuery, dimension: FilterDimension) {
  if (!query.not?.includes(dimension)) return query
  const not = query.not.filter((item) => item !== dimension)
  const out: IssueQuery = { ...query }
  if (not.length === 0) delete out.not
  else out.not = not
  return out
}

export function hasFilters(query: IssueQuery): boolean {
  return filterDimensions.some((dimension) => (query[dimension] ?? []).length)
}

/**
 * Readable name of one filter value; unknown ids (a member who left, an
 * archived label) fall back to the raw value so the chip is still removable.
 */
export function useFilterValueLabel(options: IssueFilterOptions) {
  const { t } = useI18n()
  return (dimension: FilterDimension, value: string): string => {
    switch (dimension) {
      case "status":
        return t(statusKey(value as IssueStatus))
      case "priority":
        return t(priorityKey(value as IssuePriority))
      case "assignee":
        if (value === assigneeMe) return t("issues.filter.me")
        if (value === assigneeUnassigned) return t("issues.filter.unassigned")
        return options.members.find((row) => row.id === value)?.name ?? value
      case "label":
        return options.labels.find((row) => row.id === value)?.name ?? value
      case "project":
        return (
          options.projects.find((row) => row.id === value)?.name ??
          t("issues.filter.projectUnavailable")
        )
      case "milestone":
        return (
          options.milestones?.find((row) => row.id === value)?.name ?? value
        )
      case "cycle":
        if (value === cycleCurrent) return t("issues.filter.currentCycle")
        if (value === cycleNone) return t("issue.noCycle")
        return options.cycles?.find((row) => row.id === value)?.label ?? value
    }
  }
}

type MilestoneChoice = {
  id: string
  name: string
  projectId: string
  projectName: string
}

type FilterProject = { id: string; name: string }

/**
 * In-flight loads only, shared by the popover and the chips. The entry is
 * dropped when the request settles, so the next expand calls `listMilestonesFn`
 * again and a milestone created in between shows up.
 */
const milestoneLoads = new Map<string, Promise<MilestoneChoice[]>>()

function loadProjectMilestones(project: FilterProject) {
  const existing = milestoneLoads.get(project.id)
  if (existing) return existing
  const pending: Promise<MilestoneChoice[]> = listMilestonesFn({
    data: { projectId: project.id },
  })
    .then((rows) =>
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        projectId: project.id,
        projectName: project.name,
      })),
    )
    .catch(() => [] as MilestoneChoice[])
    .finally(() => {
      if (milestoneLoads.get(project.id) === pending) {
        milestoneLoads.delete(project.id)
      }
    })
  milestoneLoads.set(project.id, pending)
  return pending
}

function loadMilestoneChoices(projects: readonly FilterProject[]) {
  return Promise.all(projects.map(loadProjectMilestones)).then((groups) =>
    groups.flat(),
  )
}

/**
 * Milestones for the projects `source` names. `null` skips the load, so
 * opening the filter menu does not call `listMilestonesFn` until Milestone
 * is expanded (or a milestone chip needs a name).
 */
function useMilestoneChoices(source: readonly FilterProject[] | null) {
  const [rows, setRows] = React.useState<MilestoneChoice[]>([])
  const [pending, setPending] = React.useState(false)
  const key =
    source === null
      ? null
      : JSON.stringify(source.map((project) => [project.id, project.name]))
  React.useEffect(() => {
    if (key === null) return
    const projects = (JSON.parse(key) as [string, string][]).map(
      ([id, name]) => ({ id, name }),
    )
    let current = true
    if (projects.length === 0) {
      setRows([])
      setPending(false)
      return
    }
    setPending(true)
    void loadMilestoneChoices(projects).then(
      (next) => {
        if (!current) return
        setRows(next)
        setPending(false)
      },
      () => {
        if (!current) return
        setRows([])
        setPending(false)
      },
    )
    return () => {
      current = false
    }
  }, [key])
  return { pending, rows }
}

/**
 * The "Filtros" trigger (a 28px icon button with the funnel) and its
 * two-level menu: dimensions first, each opening a submenu with the values
 * of that dimension as checkbox items and the count of loaded issues
 * carrying each value. `open`
 * is controlled so the page's `F` shortcut can open it. The trigger carries
 * a `bg-primary` dot while a filter is active.
 */
export function IssueFilters({
  align,
  className,
  counts,
  dimensions = filterDimensions,
  onChange,
  onOpenChange,
  open,
  options,
  query,
  tooltipSide = "bottom",
}: {
  /** Edge of the trigger the panel aligns to; `end` for right-side actions. */
  align?: "end" | "start"
  className?: string
  counts: Record<FilterDimension, Map<string, number>>
  /** The dimensions offered; defaults to all of `filterDimensions`. */
  dimensions?: readonly FilterDimension[]
  open: boolean
  options: IssueFilterOptions
  query: IssueQuery
  /** Tooltip side; `bottom` (default) keeps it inside the inset panel. */
  tooltipSide?: "bottom" | "top"
  onChange: (query: IssueQuery) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const [dimension, setDimension] = React.useState<FilterDimension | null>(null)
  const milestonesSource = (() => {
    if (dimension !== "milestone") return null
    const selected = query.project ?? []
    const projects = options.projects.filter(
      (row) => !row.archivedAt || selected.includes(row.id),
    )
    if (selected.length === 0) return projects
    const chosen = projects.filter((project) => selected.includes(project.id))
    return chosen.length > 0 ? chosen : projects
  })()
  const milestones = useMilestoneChoices(milestonesSource)

  const values = ((): {
    dot?: LabelColor
    heading?: string
    id: string
    label: string
  }[] => {
    switch (dimension) {
      case "status":
        return statusOrder.map((status) => ({
          id: status,
          label: t(statusKey(status)),
        }))
      case "priority":
        return issuePriorities.map((priority) => ({
          id: priority,
          label: t(priorityKey(priority)),
        }))
      case "assignee":
        return [
          { id: assigneeMe, label: t("issues.filter.me") },
          { id: assigneeUnassigned, label: t("issues.filter.unassigned") },
          ...options.members.map((row) => ({ id: row.id, label: row.name })),
        ]
      case "label":
        return options.labels.map((row) => ({
          dot: row.color,
          id: row.id,
          label: row.name,
        }))
      case "project":
        return options.projects
          .filter((row) => !row.archivedAt || query.project?.includes(row.id))
          .map((row) => ({ id: row.id, label: row.name }))
      case "milestone": {
        const list = milestones.rows
        const grouped = new Set(list.map((row) => row.projectId)).size > 1
        let previous = ""
        return list.map((row) => {
          const heading =
            grouped && row.projectId !== previous ? row.projectName : undefined
          previous = row.projectId
          return { heading, id: row.id, label: row.name }
        })
      }
      case "cycle":
        return [
          { id: cycleCurrent, label: t("issues.filter.currentCycle") },
          { id: cycleNone, label: t("issue.noCycle") },
          ...(options.cycles ?? []),
        ]
      default:
        return []
    }
  })()

  const isChecked = (value: string) => {
    if (!dimension) return false
    return ((query[dimension] ?? []) as readonly string[]).includes(value)
  }
  const active = hasFilters(query)
  // Milestones of several projects come in one run per project; each run
  // is a labelled group in the submenu.
  const sections = values.reduce<{ heading?: string; values: typeof values }[]>(
    (out, value) => {
      const last = out.at(-1)
      if (!last || value.heading)
        out.push({ heading: value.heading, values: [] })
      out.at(-1)?.values.push(value)
      return out
    },
    [],
  )

  return (
    <div className={cn("relative", className)}>
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={(next) => {
          if (!next) setDimension(null)
          onOpenChange(next)
        }}
      >
        <DropdownMenuTrigger
          render={
            <IconButton
              className="relative"
              data-active={active ? "" : undefined}
              data-testid="issue-filters-trigger"
              label={t("issues.filters")}
              shortcut="F"
              side={tooltipSide}
            >
              <FilterIcon />
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-1 right-1 size-1.5 rounded-full bg-primary",
                  active ? "" : "hidden",
                )}
                data-slot="filter-indicator"
              />
            </IconButton>
          }
        />
        <DropdownMenuContent
          align={align}
          aria-label={t("issues.addFilter")}
          className="w-56"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("issues.addFilter")}</DropdownMenuLabel>
            {dimensions.map((item) => (
              <DropdownMenuSub
                key={item}
                closeParentOnEsc
                open={dimension === item}
                onOpenChange={(next) =>
                  setDimension((current) =>
                    next ? item : current === item ? null : current,
                  )
                }
              >
                <DropdownMenuSubTrigger>
                  <span className="flex-1">{t(dimensionKey[item])}</span>
                  {(query[item] ?? []).length > 0 ? (
                    <span className="text-muted-foreground tabular-nums">
                      {(query[item] ?? []).length}
                    </span>
                  ) : null}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56">
                  {dimension === item ? (
                    <>
                      {item === "milestone" &&
                      milestones.pending &&
                      values.length === 0 ? (
                        <p className="px-2 py-1.5 text-xs text-muted-foreground">
                          {t("picker.loading")}
                        </p>
                      ) : null}
                      {values.length === 0 &&
                      !(item === "milestone" && milestones.pending) ? (
                        <p className="px-2 py-1.5 text-xs text-muted-foreground">
                          {item === "milestone"
                            ? t("issues.filter.noMilestones")
                            : t("issues.emptyFiltered")}
                        </p>
                      ) : null}
                      {sections.map((section) => (
                        <DropdownMenuGroup
                          key={section.values[0]?.id ?? "values"}
                        >
                          {section.heading ? (
                            <DropdownMenuLabel className="truncate">
                              {section.heading}
                            </DropdownMenuLabel>
                          ) : null}
                          {section.values.map((value) => (
                            <DropdownMenuCheckboxItem
                              key={value.id}
                              checked={isChecked(value.id)}
                              onCheckedChange={() =>
                                onChange(
                                  toggleFilterValue(query, item, value.id),
                                )
                              }
                            >
                              {item === "status" ? (
                                <StatusIcon status={value.id as IssueStatus} />
                              ) : null}
                              {item === "priority" ? (
                                <PriorityIcon
                                  priority={value.id as IssuePriority}
                                />
                              ) : null}
                              {value.dot ? (
                                <span
                                  className={cn(
                                    "size-2 shrink-0 rounded-full",
                                    labelDotClass[value.dot],
                                  )}
                                />
                              ) : null}
                              <span className="min-w-0 flex-1 truncate">
                                {value.label}
                              </span>
                              {value.id !== cycleCurrent ? (
                                <span className="text-muted-foreground tabular-nums">
                                  {counts[item].get(value.id) ?? 0}
                                </span>
                              ) : null}
                            </DropdownMenuCheckboxItem>
                          ))}
                        </DropdownMenuGroup>
                      ))}
                    </>
                  ) : null}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

/**
 * One `filter` chip per active dimension (BR-PAR-053): dimension, the verb
 * ("é" for one value, "é um de" for several; "não é" when the dimension is
 * negated — BR-PAR-051, the verb is a button that flips it), the values,
 * and a remove control; "Limpar filtros" drops them all.
 */
export function ActiveFilterChips({
  className,
  dimensions = filterDimensions,
  onChange,
  options,
  query,
}: {
  className?: string
  /** The dimensions shown as chips; defaults to all of `filterDimensions`. */
  dimensions?: readonly FilterDimension[]
  options: IssueFilterOptions
  query: IssueQuery
  onChange: (query: IssueQuery) => void
}) {
  const { t } = useI18n()
  const milestones = useMilestoneChoices(
    (query.milestone ?? []).length > 0 ? options.projects : null,
  )
  const valueLabel = useFilterValueLabel({
    ...options,
    milestones: milestones.rows,
  })
  const active = dimensions
    .map((dimension) => ({
      dimension,
      negated: isNegated(query, dimension),
      values: (query[dimension] ?? []) as readonly string[],
    }))
    .filter((item) => item.values.length > 0)
  const verbKey = (item: { negated: boolean; values: readonly string[] }) =>
    item.negated
      ? "issues.filter.isNot"
      : item.values.length > 1
        ? "issues.filter.isAnyOf"
        : "issues.filter.is"

  if (active.length === 0) return null
  return (
    <div
      className={cn(
        "flex min-h-9 flex-wrap items-center gap-1 border-b border-border px-3 py-1.5 md:px-4",
        className,
      )}
      data-testid="issue-filter-chips"
    >
      {active.map((item) => (
        <Chip
          key={item.dimension}
          removeLabel={t("issues.removeFilter", {
            name: t(dimensionKey[item.dimension]),
          })}
          variant="filter"
          onRemove={() => onChange(clearFilterDimension(query, item.dimension))}
        >
          <span>{t(dimensionKey[item.dimension])}</span>
          <Button
            aria-label={t("issues.filter.negate", {
              name: t(dimensionKey[item.dimension]),
            })}
            aria-pressed={item.negated}
            className="px-1 text-xs aria-pressed:text-foreground"
            size="xs"
            variant="ghost"
            onClick={() => onChange(toggleNegation(query, item.dimension))}
          >
            {t(verbKey(item))}
          </Button>
          <ChipLabel className="max-w-48 text-foreground">
            {item.values
              .map((value) => valueLabel(item.dimension, value))
              .join(", ")}
          </ChipLabel>
        </Chip>
      ))}
      <Button
        className="text-muted-foreground"
        size="sm"
        variant="ghost"
        onClick={() => onChange(clearFilters(query))}
      >
        {t("issues.clearFilters")}
      </Button>
    </div>
  )
}
