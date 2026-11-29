import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { CycleBurnup } from "@/components/app/cycle-burnup"
import {
  cycleLabel,
  cycleStateBadgeVariant,
} from "@/components/app/cycle-progress"
import {
  DatePicker,
  OptionPicker,
} from "@/components/app/issue-property-pickers"
import { formatDueDate } from "@/components/app/issue-row"
import { ListEmpty } from "@/components/app/my-issues-groups"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  type CycleState,
  cycleState,
  cycleStateKey,
  todayIsoDate,
} from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import type { ProgressSeries } from "@/lib/progress-fields"
import { isTeamColor } from "@/lib/team-fields"
import { createCycleFn, cycleBurnupFn, listCyclesFn } from "@/server/fns"
import CalendarIcon from "~icons/tabler/calendar"
import PlusIcon from "~icons/tabler/plus"

const appRoute = getRouteApi("/_app")

type CyclesSearch = { team?: string }

/**
 * `/cycles?team=<id>`: the cycles of one team, the sidebar's "Ciclos"
 * item under each team. Without `team` the first team of the workspace is
 * shown, so the route always resolves to a team or to the empty state.
 */
export const Route = createFileRoute("/_app/cycles/")({
  component: CyclesPage,
  loader: async ({ context, deps }) => {
    const { shell } = context
    const teams =
      shell.authenticated && !shell.needsWorkspace ? shell.teams : []
    const team = teams.find((row) => row.id === deps.team) ?? teams[0] ?? null
    const cycles = team ? await listCyclesFn({ data: { teamId: team.id } }) : []
    // Active needs the chart; completed needs the last elapsed success rate.
    // Upcoming and past stay on the listCycles aggregates.
    const today = todayIsoDate()
    const seriesEntries = await Promise.all(
      cycles
        .filter((cycle) => {
          const state = cycleState(cycle, today)
          return state === "active" || state === "completed"
        })
        .map(async (cycle) => {
          const series = await cycleBurnupFn({ data: { cycleId: cycle.id } })
          return [cycle.id, series] as const
        }),
    )
    const series: Record<string, ProgressSeries> = {}
    for (const [id, value] of seriesEntries) series[id] = value
    return { cycles, series, team }
  },
  loaderDeps: ({ search }: { search: CyclesSearch }) => ({ team: search.team }),
  validateSearch: (search: Record<string, unknown>): CyclesSearch =>
    typeof search.team === "string" && search.team ? { team: search.team } : {},
})

type LoadedCycle = Awaited<ReturnType<typeof listCyclesFn>>[number]

function CycleCard({
  cycle,
  series,
  today,
}: {
  cycle: LoadedCycle
  series: ProgressSeries | undefined
  today: string
}) {
  const { formatDateTime, formatNumber, t } = useI18n()
  const state = cycleState(cycle, today)
  const range = `${formatDueDate(cycle.startDate, formatDateTime)} – ${formatDueDate(cycle.endDate, formatDateTime)}`
  const scopeLine =
    cycle.estimateScope > 0
      ? t("cycle.scopeSummary", {
          issues: formatNumber(cycle.scope),
          points: formatNumber(cycle.estimateScope),
        })
      : t("cycle.scopeIssues", { count: formatNumber(cycle.scope) })
  const rateLabel = (rate: number | null) =>
    rate === null
      ? t("cycle.successEmpty")
      : t("cycle.successBadge", {
          rate: formatNumber(rate, {
            maximumFractionDigits: 0,
            style: "percent",
          }),
        })
  // Completed prefers the series rate (last elapsed day). Events that land
  // outside start…end leave that rate null; the live aggregate still counts
  // the issues. "Sem taxa" only when both are null. Active and past already
  // read the live aggregate.
  const success =
    state === "completed"
      ? (series?.successRate ?? cycle.successRate)
      : cycle.successRate

  return (
    <li
      className="relative min-w-0 py-3 pr-3 pl-4 md:pr-4"
      data-cycle-row={cycle.id}
      data-cycle-state={state}
    >
      <span
        aria-hidden="true"
        className={`absolute top-4 -left-1 size-2 rounded-full border border-border ${state === "active" ? "bg-status-progress" : "bg-background"}`}
      />
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Link
          className="min-w-0 truncate font-medium text-xs/relaxed text-foreground hover:underline"
          params={{ cycleId: cycle.id }}
          search={{ team: cycle.teamId }}
          to="/cycles/$cycleId"
        >
          {cycleLabel(cycle, t)}
        </Link>
        <span className="text-muted-foreground text-xs">{range}</span>
        <Badge
          className={
            state === "active"
              ? "bg-status-progress/15 text-foreground"
              : undefined
          }
          variant={cycleStateBadgeVariant(state)}
        >
          {t(cycleStateKey(state))}
        </Badge>
      </div>
      <p className="mt-1 text-muted-foreground text-xs">{scopeLine}</p>
      {state === "active" ? (
        <>
          <p className="mt-1 text-xs" data-testid="cycle-live-success">
            {rateLabel(success)}
          </p>
          {series ? (
            <div className="mt-2 max-w-full">
              <CycleBurnup patternId={cycle.id} points={series.points} />
            </div>
          ) : null}
        </>
      ) : null}
      {state === "past" || state === "completed" ? (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Badge data-testid="cycle-success-badge" variant="outline">
            {rateLabel(success)}
          </Badge>
          <span className="text-muted-foreground text-xs tabular-nums">
            {t("cycle.completedCount", {
              done: formatNumber(cycle.done),
              scope: formatNumber(cycle.scope),
            })}
          </span>
        </div>
      ) : null}
    </li>
  )
}

/** The sections of the list, in reading order; each takes one derived state. */
const sections: { key: MessageKey; state: CycleState }[] = [
  { key: "cycle.upcoming", state: "upcoming" },
  { key: "cycle.current", state: "active" },
  { key: "cycle.past", state: "past" },
  { key: "cycle.completedList", state: "completed" },
]

function CyclesPage() {
  const data = Route.useLoaderData()
  const { shell } = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()
  const [today] = useState(() => todayIsoDate())

  const teams = shell.authenticated && !shell.needsWorkspace ? shell.teams : []

  const [showCreate, setShowCreate] = useState(false)
  const [name, setName] = useState("")
  const [startDate, setStartDate] = useState("")
  const [endDate, setEndDate] = useState("")
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const grouped = useMemo(() => {
    // Active and upcoming read soonest first; past and completed newest first.
    const ascending = (a: LoadedCycle, b: LoadedCycle) =>
      a.startDate.localeCompare(b.startDate)
    const descending = (a: LoadedCycle, b: LoadedCycle) =>
      b.startDate.localeCompare(a.startDate)
    return sections.map((section) => ({
      ...section,
      items: data.cycles
        .filter((row) => cycleState(row, today) === section.state)
        .sort(
          section.state === "active" || section.state === "upcoming"
            ? ascending
            : descending,
        ),
    }))
  }, [data.cycles, today])

  function resetCreate() {
    setName("")
    setStartDate("")
    setEndDate("")
    setCreateError(null)
    setShowCreate(false)
  }

  /** Creates a cycle; without dates the server suggests the next week. */
  async function create(dates: { endDate: string; startDate: string } | null) {
    const team = data.team
    if (!team) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await createCycleFn({
        data: {
          endDate: dates?.endDate ?? null,
          name: name.trim() || null,
          startDate: dates?.startDate ?? null,
          teamId: team.id,
        },
      })
      resetCreate()
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { cycleId: created.id },
        search: { team: team.id },
        to: "/cycles/$cycleId",
      })
    } catch (error) {
      setCreateError(translateError(error, t))
    } finally {
      setCreating(false)
    }
  }

  async function handleCreate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    // DatePicker applies through its own form, and that submit bubbles here.
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    // Both dates or neither: the command refuses one without the other.
    if (Boolean(startDate) !== Boolean(endDate)) {
      setCreateError(t("errors.cycle.datesInvalid"))
      return
    }
    await create(startDate ? { endDate, startDate } : null)
  }

  const crumbs = ((): PageHeaderCrumb[] => {
    const team = data.team
    if (!team) return [{ label: t("cycle.title") }]
    return [
      {
        color: isTeamColor(team.color) ? team.color : undefined,
        label: team.name,
      },
      { label: t("cycle.title") },
    ]
  })()

  return (
    <div className="flex min-h-full min-w-0 flex-col">
      <PageHeader
        textActions={
          data.team ? (
            <>
              {teams.length > 1 ? (
                <OptionPicker
                  align="end"
                  aria-label={t("composer.team")}
                  className="rounded-md border border-border"
                  data-testid="cycles-team"
                  onSelect={(teamId) => {
                    void router.navigate({
                      search: { team: teamId },
                      to: "/cycles",
                    })
                    return true
                  }}
                  options={teams.map((team) => ({
                    icon: () => <TeamGlyph team={team} />,
                    label: team.key,
                    value: team.id,
                  }))}
                  placeholder={t("composer.team")}
                  value={data.team?.id ?? null}
                />
              ) : null}
              <Button
                className="text-muted-foreground"
                disabled={creating}
                onClick={() => setShowCreate(!showCreate)}
                size="default"
                type="button"
                variant="ghost"
              >
                {t("cycle.create")}
              </Button>
              {/* One `primary` per surface: the empty state owns it. */}
              <Button
                className="text-muted-foreground"
                data-testid="cycle-create-next"
                disabled={creating}
                onClick={() => void create(null)}
                size="default"
                type="button"
                variant="ghost"
              >
                {t("cycle.createNext")}
              </Button>
            </>
          ) : undefined
        }
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full max-sm:[&_[data-slot=page-header-actions]]:min-w-0 max-sm:[&_[data-slot=page-header-actions]]:shrink"
        crumbs={crumbs}
      />

      {showCreate ? (
        <form
          className="border-border border-b bg-muted/20 p-4 md:px-6 md:py-5"
          data-testid="cycle-create-form"
          onSubmit={(event) => void handleCreate(event)}
        >
          <div className="mx-auto max-w-2xl space-y-3">
            <h2 className="font-medium text-foreground text-xs">
              {t("cycle.create")}
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="create-cycle-name">
                  {t("cycle.name")}
                </FieldLabel>
                <Input
                  autoFocus
                  id="create-cycle-name"
                  maxLength={80}
                  name="name"
                  onChange={(event) => setName(event.currentTarget.value)}
                  value={name}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="create-cycle-start">
                  {t("cycle.startDate")}
                </FieldLabel>
                <DatePicker
                  aria-label={t("cycle.startDate")}
                  variant="outline"
                  disabled={creating}
                  fieldLabel={t("cycle.startDate")}
                  fieldTestId="create-cycle-start-input"
                  id="create-cycle-start"
                  onApply={(value) => {
                    setStartDate(value ?? "")
                    return true
                  }}
                  pending={creating}
                  placeholder={t("picker.dateFormat")}
                  value={startDate || null}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="create-cycle-end">
                  {t("cycle.endDate")}
                </FieldLabel>
                <DatePicker
                  aria-label={t("cycle.endDate")}
                  variant="outline"
                  disabled={creating}
                  fieldLabel={t("cycle.endDate")}
                  fieldTestId="create-cycle-end-input"
                  id="create-cycle-end"
                  onApply={(value) => {
                    setEndDate(value ?? "")
                    return true
                  }}
                  pending={creating}
                  placeholder={t("picker.dateFormat")}
                  value={endDate || null}
                />
              </Field>
            </div>
            {createError ? (
              <p className="text-destructive text-xs" role="alert">
                {createError}
              </p>
            ) : null}
            <div className="flex items-center gap-2 pt-1">
              <Button disabled={creating} size="default" type="submit">
                {t("cycle.create")}
              </Button>
              <Button
                onClick={resetCreate}
                size="default"
                type="button"
                variant="ghost"
              >
                {t("composer.cancel")}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
      {createError && !showCreate ? (
        <p className="px-4 py-2 text-destructive text-xs" role="alert">
          {createError}
        </p>
      ) : null}

      {/*
        The empty states fill the space left below the header so the block
        (illustration, copy, CTA) reads as centered on the page. The wrapper
        renders only when one of the two states applies, so the list and the
        open form keep their natural flow. The action button is plain markup
        rendered in the same tree on the server and the client (it owns no
        load effect), so the state hydrates without divergence.
      */}
      {!data.team || data.cycles.length === 0 ? (
        <div className="flex flex-1 items-center justify-center">
          {data.team ? (
            <ListEmpty
              action={
                <Button
                  disabled={creating}
                  onClick={() => void create(null)}
                  size="default"
                  type="button"
                >
                  <PlusIcon data-icon="inline-start" />
                  {t("cycle.createNext")}
                </Button>
              }
              description={t("cycle.emptyHint")}
              icon={CalendarIcon}
              title={t("cycle.emptyTitle")}
            />
          ) : (
            <ListEmpty icon={CalendarIcon} title={t("composer.needTeam")} />
          )}
        </div>
      ) : null}
      {data.cycles.length > 0 ? (
        <div
          className="flex min-w-0 flex-col pb-6"
          data-testid="cycle-timeline"
        >
          {grouped.map((section) =>
            section.items.length > 0 ? (
              <section data-cycle-section={section.state} key={section.state}>
                <p className="flex h-10 items-center gap-2 px-3 text-muted-foreground text-xs/relaxed md:px-4">
                  <span className="font-medium text-foreground">
                    {t(section.key)}
                  </span>
                  <span className="tabular-nums">{section.items.length}</span>
                </p>
                <ol className="ml-4 border-border/80 border-l-2">
                  {section.items.map((row) => (
                    <CycleCard
                      cycle={row}
                      key={row.id}
                      series={data.series[row.id]}
                      today={today}
                    />
                  ))}
                </ol>
              </section>
            ) : null,
          )}
        </div>
      ) : null}
    </div>
  )
}
