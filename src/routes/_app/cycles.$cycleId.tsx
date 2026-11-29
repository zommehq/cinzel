import {
  createFileRoute,
  getRouteApi,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { useEffect, useId, useMemo, useState } from "react"
import { requestIssueComposer } from "@/components/app/app-shell"
import { CycleBurnup, latestBurnupTotals } from "@/components/app/cycle-burnup"
import {
  cycleLabel,
  cycleStateBadgeVariant,
} from "@/components/app/cycle-progress"
import { IconButton } from "@/components/app/icon-button"
import {
  ActiveFilterChips,
  countFilterValues,
  type FilterDimension,
  hasFilters,
  type IssueFilterOptions,
  IssueFilters,
} from "@/components/app/issue-filters"
import { formatDueDate, IssueRow } from "@/components/app/issue-row"
import { IssueRowList } from "@/components/app/issue-row-list"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { SelectionBar } from "@/components/app/selection-bar"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { cycleState, cycleStateKey, todayIsoDate } from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  isLabelColor,
  nextIssueStatus,
  statusKey,
  statusOrder,
} from "@/lib/issue-fields"
import {
  type IssueQuery,
  parseIssueQuery,
  serializeIssueQuery,
} from "@/lib/issue-query"
import { toIssueRow } from "@/lib/issue-row-model"
import { withoutSettingsSearch } from "@/lib/settings-sections"
import { isTeamColor } from "@/lib/team-fields"
import { useSelection } from "@/lib/use-selection"
import {
  completeCycleFn,
  createCycleFn,
  cycleBurnupFn,
  deleteCycleFn,
  getCycleFn,
  listCyclesFn,
  listIssuesFn,
  listLabelsFn,
  listMembersFn,
  listProjectsFn,
  updateIssueStatusFn,
} from "@/server/fns"
import PlusIcon from "~icons/tabler/plus"

/**
 * The URL search of the cycle page: the flat strings of `serializeIssueQuery`
 * minus the keys the page fixes (`cycle` comes from the route, grouping is
 * by status). `team` stays in the URL, always equal to the cycle's team
 * (the loader redirects otherwise): the shell reads the active team from
 * `IssueQuery.team`, so the sidebar item and the global "Nova issue" follow
 * the cycle. See `issues.index.tsx` for why the validated shape stays flat.
 */
type CycleSearch = {
  [K in Exclude<keyof IssueQuery, "cycle" | "group" | "layout">]?: string
}

const fixedKeys = ["cycle", "group", "layout"] as const

function pageQuery(search: Record<string, unknown>): IssueQuery {
  const query = parseIssueQuery(search)
  for (const key of fixedKeys) delete query[key]
  return query
}

/** The filters sent to `listIssues`: the cycle alone scopes the team. */
function listQuery(search: Record<string, unknown>): IssueQuery {
  const query = pageQuery(search)
  delete query.team
  return query
}

/** The filter dimensions the page offers: everything but the fixed cycle. */
const pageDimensions: readonly FilterDimension[] = [
  "status",
  "priority",
  "assignee",
  "label",
  "project",
]

export const Route = createFileRoute("/_app/cycles/$cycleId")({
  component: CyclePage,
  loader: async ({ deps, params }) => {
    const [cycle, issues, labels, members, projects, burnup] =
      await Promise.all([
        getCycleFn({ data: { cycleId: params.cycleId } }),
        listIssuesFn({
          data: { ...listQuery(deps.search), cycle: [params.cycleId] },
        }),
        listLabelsFn(),
        listMembersFn(),
        listProjectsFn({ data: { includeArchived: true } }),
        cycleBurnupFn({ data: { cycleId: params.cycleId } }),
      ])
    // Canonical URL: the cycle's team travels in the search (see `CycleSearch`).
    if (deps.search.team !== cycle.teamId) {
      throw redirect({
        params: { cycleId: params.cycleId },
        replace: true,
        search: { ...deps.search, team: cycle.teamId },
        to: "/cycles/$cycleId",
      })
    }
    // The team's other cycles: the rollover target and "next" detection.
    const cycles = await listCyclesFn({ data: { teamId: cycle.teamId } })
    return {
      burnup,
      cycle,
      cycles,
      issues,
      labels,
      members,
      filterProjects: projects,
      projects: projects.filter((row) => row.archivedAt === null),
    }
  },
  // The settings modal's keys are not the page's: opening it must not
  // reload the page behind it.
  loaderDeps: ({ search }: { search: CycleSearch }) => ({
    search: withoutSettingsSearch(search),
  }),
  validateSearch: (search: Record<string, unknown>): CycleSearch =>
    serializeIssueQuery(pageQuery(search)),
})

type Rollover = "next" | "backlog"

const appRoute = getRouteApi("/_app")

function CyclePage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const query = useMemo(() => pageQuery(search), [search])
  const navigate = Route.useNavigate()
  const { shell } = appRoute.useRouteContext()
  const router = useRouter()
  const { formatDateTime, formatNumber, t } = useI18n()
  const [today] = useState(() => todayIsoDate())
  const userId =
    shell.authenticated && !shell.needsWorkspace ? shell.user.id : ""

  const cycle = data.cycle
  const state = cycleState(cycle, today)
  // Live aggregate when every day is still ahead, or when the series rate is
  // null: an issue finished after `endDate` never enters the window, so
  // elapsed days stay at scope 0 and `latestBurnupTotals` would read 0/0.
  const snapshot = (() => {
    const series = data.burnup
    const live = data.cycle
    const elapsed = series.points.some((point) => point.scope !== null)
    if (!elapsed || series.successRate === null) {
      return { done: live.done, rate: live.successRate, scope: live.scope }
    }
    const totals = latestBurnupTotals(series.points)
    return {
      done: totals.completed,
      rate: series.successRate,
      scope: totals.scope,
    }
  })()
  const rateLabel = (rate: number | null) =>
    rate === null
      ? t("cycle.successEmpty")
      : t("cycle.successBadge", {
          rate: formatNumber(rate, {
            maximumFractionDigits: 0,
            style: "percent",
          }),
        })
  const completed = cycle.completedAt !== null
  const issues = data.issues

  const setQuery = (next: IssueQuery) => {
    void navigate({
      params: { cycleId: cycle.id },
      search: serializeIssueQuery({ ...next, team: cycle.teamId }),
      to: "/cycles/$cycleId",
    })
  }

  const filterOptions = useMemo(
    (): IssueFilterOptions => ({
      labels: data.labels.map((row) => ({
        color: isLabelColor(row.color) ? row.color : "gray",
        id: row.id,
        name: row.name,
      })),
      members: data.members,
      projects: data.filterProjects.map((row) => ({
        id: row.id,
        name: row.name,
        archivedAt: row.archivedAt,
      })),
    }),
    [data.labels, data.members, data.filterProjects],
  )
  const counts = useMemo(
    () => countFilterValues(issues, userId),
    [issues, userId],
  )

  const groups = useMemo(
    () =>
      statusOrder
        .map((status) => ({
          id: status,
          items: issues.filter((row) => row.status === status),
          label: t(statusKey(status)),
          status,
        }))
        .filter((group) => group.items.length > 0),
    [issues, t],
  )

  const visibleIds = useMemo(() => issues.map((row) => row.id), [issues])
  const selection = useSelection(visibleIds)
  const prune = selection.prune
  useEffect(() => {
    prune(visibleIds)
  }, [visibleIds, prune])
  const selectedIds = new Set(selection.ids)
  const selectedIssues = issues
    .filter((row) => selectedIds.has(row.id))
    .map((row) => ({ id: row.id, key: row.key, labels: row.labels }))

  const [filtersOpen, setFiltersOpen] = useState(false)
  const [completing, setCompleting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [rollover, setRollover] = useState<Rollover>("next")
  const rolloverNextId = useId()
  const rolloverBacklogId = useId()
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  /** An open cycle of the team that starts after this one; `next` reuses it. */
  const nextCycle =
    [...data.cycles]
      .filter(
        (row) => row.completedAt === null && row.startDate > cycle.endDate,
      )
      .sort((a, b) => a.startDate.localeCompare(b.startDate))[0] ?? null

  async function createNext() {
    setPending(true)
    setActionError(null)
    try {
      const created = await createCycleFn({ data: { teamId: cycle.teamId } })
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { cycleId: created.id },
        search: { team: cycle.teamId },
        to: "/cycles/$cycleId",
      })
    } catch (error) {
      setActionError(translateError(error, t))
    } finally {
      setPending(false)
    }
  }

  async function complete() {
    setPending(true)
    setActionError(null)
    try {
      const result = await completeCycleFn({
        data: { cycleId: cycle.id, rollover },
      })
      setCompleting(false)
      await router.invalidate({ sync: true })
      if (result.targetId) {
        await router.navigate({
          params: { cycleId: result.targetId },
          search: { team: cycle.teamId },
          to: "/cycles/$cycleId",
        })
      }
    } catch (error) {
      setActionError(translateError(error, t))
    } finally {
      setPending(false)
    }
  }

  async function remove() {
    setPending(true)
    setActionError(null)
    try {
      await deleteCycleFn({ data: { cycleId: cycle.id } })
      setDeleting(false)
      await router.invalidate({ sync: true })
      await router.navigate({ search: { team: cycle.teamId }, to: "/cycles" })
    } catch (error) {
      setActionError(translateError(error, t))
    } finally {
      setPending(false)
    }
  }

  const compose = () =>
    requestIssueComposer({
      cycleId: completed ? null : cycle.id,
      teamId: cycle.teamId,
    })

  const shellTeam =
    !shell.authenticated || shell.needsWorkspace
      ? undefined
      : shell.teams.find((row) => row.id === cycle.teamId)

  const crumbs: PageHeaderCrumb[] = [
    {
      color:
        shellTeam && isTeamColor(shellTeam.color) ? shellTeam.color : undefined,
      label: cycle.teamName,
    },
    {
      href: "/cycles",
      label: t("cycle.title"),
      search: { team: cycle.teamId },
    },
    { label: cycleLabel(cycle, t) },
  ]

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        favorite={{ kind: "cycle", targetId: cycle.id }}
        actions={
          <>
            <Badge variant={cycleStateBadgeVariant(state)}>
              {t(cycleStateKey(state))}
            </Badge>
            <IssueFilters
              counts={counts}
              dimensions={pageDimensions}
              onChange={setQuery}
              onOpenChange={setFiltersOpen}
              open={filtersOpen}
              options={filterOptions}
              query={query}
            />
            <IconButton
              disabled={pending}
              label={t("nav.newIssue")}
              onClick={compose}
              side="bottom"
            >
              <PlusIcon />
            </IconButton>
          </>
        }
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full max-sm:[&_[data-slot=page-header-actions]]:min-w-0 max-sm:[&_[data-slot=page-header-actions]]:shrink"
        crumbs={crumbs}
        textActions={
          <>
            {nextCycle ? null : (
              <Button
                className="text-muted-foreground"
                data-testid="cycle-create-next"
                disabled={pending}
                onClick={() => void createNext()}
                size="default"
                type="button"
                variant="ghost"
              >
                {t("cycle.createNext")}
              </Button>
            )}
            {completed ? null : (
              <AlertDialog
                onOpenChange={(open) => {
                  if (open || !pending) setCompleting(open)
                }}
                open={completing}
              >
                <AlertDialogTrigger
                  className="text-muted-foreground"
                  data-testid="cycle-complete"
                  disabled={pending}
                  render={<Button size="default" variant="ghost" />}
                >
                  {t("cycle.complete")}
                </AlertDialogTrigger>
                <AlertDialogContent data-testid="cycle-complete-panel">
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {t("cycle.completeConfirm", { number: cycle.number })}
                    </AlertDialogTitle>
                  </AlertDialogHeader>
                  <RadioGroup
                    disabled={pending}
                    name="rollover"
                    onValueChange={(value) => {
                      if (value === "next" || value === "backlog")
                        setRollover(value)
                    }}
                    value={rollover}
                  >
                    <Field orientation="horizontal">
                      <RadioGroupItem id={rolloverNextId} value="next" />
                      <FieldLabel htmlFor={rolloverNextId}>
                        <span>{t("cycle.rolloverNext")}</span>
                        {nextCycle ? (
                          <span className="text-muted-foreground">
                            · {cycleLabel(nextCycle, t)}
                          </span>
                        ) : null}
                      </FieldLabel>
                    </Field>
                    <Field orientation="horizontal">
                      <RadioGroupItem id={rolloverBacklogId} value="backlog" />
                      <FieldLabel htmlFor={rolloverBacklogId}>
                        {t("cycle.rolloverBacklog")}
                      </FieldLabel>
                    </Field>
                  </RadioGroup>
                  {actionError ? <FieldError>{actionError}</FieldError> : null}
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={pending} variant="ghost">
                      {t("composer.cancel")}
                    </AlertDialogCancel>
                    <AlertDialogAction
                      data-testid="cycle-complete-confirm"
                      disabled={pending}
                      onClick={() => void complete()}
                      type="button"
                    >
                      {t("cycle.complete")}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            <AlertDialog
              onOpenChange={(open) => {
                if (open || !pending) setDeleting(open)
              }}
              open={deleting}
            >
              <AlertDialogTrigger
                className="text-destructive"
                data-testid="cycle-delete"
                disabled={pending || completed}
                hidden={completed}
                render={<Button size="default" variant="ghost" />}
              >
                {t("cycle.delete")}
              </AlertDialogTrigger>
              <AlertDialogContent data-testid="cycle-delete-panel">
                <AlertDialogHeader>
                  <AlertDialogTitle>
                    {t("cycle.deleteConfirm", {
                      count: data.cycle.totalIssues,
                      number: cycle.number,
                    })}
                  </AlertDialogTitle>
                </AlertDialogHeader>
                {actionError ? <FieldError>{actionError}</FieldError> : null}
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={pending} variant="ghost">
                    {t("composer.cancel")}
                  </AlertDialogCancel>
                  <AlertDialogAction
                    data-testid="cycle-delete-confirm"
                    disabled={pending}
                    onClick={() => void remove()}
                    type="button"
                    variant="destructive"
                  >
                    {t("cycle.delete")}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </>
        }
      />

      <div className="min-w-0 border-border border-b px-3 py-2 text-muted-foreground text-xs md:px-4">
        <div className="flex flex-wrap items-center gap-3">
          <span data-testid="cycle-range">
            {formatDueDate(cycle.startDate, formatDateTime)} –{" "}
            {formatDueDate(cycle.endDate, formatDateTime)}
          </span>
          <Badge data-testid="cycle-success-badge" variant="outline">
            {rateLabel(snapshot.rate)}
          </Badge>
          <span
            className="whitespace-nowrap tabular-nums"
            data-testid="cycle-progress-issues"
          >
            {formatNumber(snapshot.done)}/{formatNumber(snapshot.scope)}
          </span>
        </div>
        {data.burnup.truncated ? (
          <p className="mt-1" data-testid="cycle-burnup-truncated">
            {t("cycle.burnupTruncated")}
          </p>
        ) : null}
        <div className="mt-2 min-w-0">
          <CycleBurnup patternId={cycle.id} points={data.burnup.points} />
        </div>
      </div>

      {actionError && !completing && !deleting ? (
        <p className="px-4 py-2 text-destructive text-xs" role="alert">
          {actionError}
        </p>
      ) : null}

      <ActiveFilterChips
        dimensions={pageDimensions}
        onChange={setQuery}
        options={filterOptions}
        query={query}
      />
      <div className="flex-1">
        {issues.length === 0 ? (
          <p className="px-4 py-10 text-center text-muted-foreground text-xs">
            {hasFilters(query) ? t("issues.emptyFiltered") : t("issues.empty")}
          </p>
        ) : null}
        {groups.map((group) => (
          <section data-testid="issue-group" key={group.status}>
            <header className="flex h-10 items-center gap-2 px-3 text-muted-foreground text-xs/relaxed md:px-4">
              <span className="font-medium text-foreground">{group.label}</span>
              <span className="tabular-nums">{group.items.length}</span>
            </header>
            <IssueRowList
              items={group.items}
              keyOf={(issue) => issue.id}
              renderRow={(issue) => (
                <IssueRow
                  issue={toIssueRow(issue)}
                  onSelect={(event) =>
                    selection.toggle(event.issue.id, event.shiftKey)
                  }
                  onStatusCycle={async (cycled) => {
                    await updateIssueStatusFn({
                      data: {
                        issueId: cycled.id,
                        status: nextIssueStatus(cycled.status),
                      },
                    })
                    await router.invalidate({ sync: true })
                  }}
                  selectable
                  selected={selection.isSelected(issue.id)}
                />
              )}
              // Every row on the server: this page reserves no height for a
              // deferred tail, so a restored scroll would be clamped.
              ssrLimit={group.items.length}
            />
          </section>
        ))}
      </div>
      {selection.size > 0 ? (
        <SelectionBar
          issues={selectedIssues}
          onClear={() => selection.clear()}
          onSelectAll={() => selection.selectAll()}
          onSettled={() => router.invalidate({ sync: true })}
          options={filterOptions}
          total={visibleIds.length}
        />
      ) : null}
    </div>
  )
}
