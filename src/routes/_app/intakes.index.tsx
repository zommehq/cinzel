import {
  createFileRoute,
  type ErrorComponentProps,
  Link,
  redirect,
} from "@tanstack/react-router"
import { useMemo } from "react"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { LoadingStatus } from "@/components/app/loading-status"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { buttonVariants } from "@/components/ui/button"
import { Chip, ChipLabel } from "@/components/ui/chip"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { isTeamColor } from "@/lib/team-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { listIntakesFn } from "@/server/fns"
import InboxIcon from "~icons/tabler/inbox"
import PlusIcon from "~icons/tabler/plus"
import {
  type IntakeSearch,
  intakeStatusKey,
  parseIntakeSearch,
} from "./intakes"

type IntakeItem = Awaited<ReturnType<typeof listIntakesFn>>[number]

export const Route = createFileRoute("/_app/intakes/")({
  component: IntakesPage,
  errorComponent: IntakesError,
  loader: async ({ context, deps }) => {
    const { shell } = context
    const teams =
      shell.authenticated && !shell.needsWorkspace ? shell.teams : []
    const team = teams.find((row) => row.id === deps.team) ?? null
    if (!team && teams[0]) {
      throw redirect({
        replace: true,
        search: { team: teams[0].id },
        to: "/intakes",
      })
    }
    const items = team ? await listIntakesFn({ data: { teamId: team.id } }) : []
    return { items, team, teams }
  },
  loaderDeps: ({ search }: { search: IntakeSearch }) => ({
    team: search.team,
  }),
  pendingComponent: IntakesLoading,
  validateSearch: (search: Record<string, unknown>): IntakeSearch =>
    parseIntakeSearch(search),
})

function IntakesLoading() {
  const { t } = useI18n()
  return <LoadingStatus className="px-3 py-4" label={t("intakes.loading")} />
}

function IntakesError({ error }: ErrorComponentProps) {
  const { t } = useI18n()
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
      <p className="text-xs text-muted-foreground" role="alert">
        {translateError(error, t)}
      </p>
      <Link
        search={{}}
        to="/issues"
        className={buttonVariants({ variant: "outline" })}
      >
        {t("nav.allIssues")}
      </Link>
    </div>
  )
}

function IntakeQueueRow({ item }: { item: IntakeItem }) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const created = new Date(item.createdAt)

  return (
    <li className="flex h-10 items-center gap-2 px-3" data-testid="intake-row">
      <Link
        className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-xs/relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        params={{ intakeId: item.id }}
        search={{ team: item.teamId }}
        to="/intakes/$intakeId"
      >
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">
          {item.title}
        </span>
        <Chip className="max-w-40" variant="project">
          <ChipLabel>{t(intakeStatusKey(item.status))}</ChipLabel>
        </Chip>
        {item.snoozeExpired ? (
          <Chip data-testid="intake-snooze-expired" variant="project">
            <ChipLabel>{t("intakes.snoozeExpired")}</ChipLabel>
          </Chip>
        ) : null}
        {hydrated && !Number.isNaN(created.getTime()) ? (
          <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">
            {formatDateTime(created)}
          </span>
        ) : null}
      </Link>
    </li>
  )
}

function partitionQueue(items: readonly IntakeItem[]) {
  const attention: IntakeItem[] = []
  const open: IntakeItem[] = []
  const rest: IntakeItem[] = []
  for (const item of items) {
    if (item.status === "needs_info" || item.snoozeExpired) attention.push(item)
    else if (item.status === "open") open.push(item)
    else rest.push(item)
  }
  return { attention, open, rest }
}

function IntakeQueueSection({
  headingId,
  items,
  testId,
  title,
}: {
  headingId: string
  items: readonly IntakeItem[]
  testId: string
  title: string
}) {
  if (items.length === 0) return null
  return (
    <section aria-labelledby={headingId} data-testid={testId}>
      <h2
        className="px-3 pt-3 pb-1 text-xs font-medium text-muted-foreground"
        id={headingId}
      >
        {title}
      </h2>
      <ul
        aria-labelledby={headingId}
        className="m-0 list-none divide-y divide-border border-y border-border p-0"
      >
        {items.map((item) => (
          <IntakeQueueRow item={item} key={item.id} />
        ))}
      </ul>
    </section>
  )
}

function IntakesPage() {
  const data = Route.useLoaderData()
  const navigate = Route.useNavigate()
  const { t } = useI18n()
  const groups = useMemo(() => partitionQueue(data.items), [data.items])
  const team = data.team

  const crumbs: PageHeaderCrumb[] = team
    ? [
        {
          color: isTeamColor(team.color) ? team.color : undefined,
          label: team.name,
        },
        { label: t("nav.intakes") },
      ]
    : [{ label: t("nav.intakes") }]

  return (
    <div className="flex min-h-full flex-col" data-testid="intakes-index">
      <PageHeader
        textActions={
          team ? (
            <>
              {data.teams.length > 1 ? (
                <OptionPicker
                  align="end"
                  aria-label={t("intakes.teamLabel")}
                  data-testid="intakes-team"
                  options={data.teams.map((row) => ({
                    icon: <TeamGlyph team={row} />,
                    label: `${row.key} · ${row.name}`,
                    value: row.id,
                  }))}
                  placeholder={t("intakes.teamLabel")}
                  value={team.id}
                  onSelect={(teamId) => {
                    void navigate({
                      replace: true,
                      search: { team: teamId },
                      to: "/intakes",
                    })
                    return true
                  }}
                />
              ) : null}
              <Link
                search={{ team: team.id }}
                to="/intakes/new"
                className={buttonVariants({})}
              >
                <PlusIcon data-icon="inline-start" />
                {t("intakes.new")}
              </Link>
            </>
          ) : null
        }
        crumbs={crumbs}
      />
      {!team ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <InboxIcon />
            </EmptyMedia>
            <EmptyTitle>{t("composer.needTeam")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : null}
      {team && data.items.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <InboxIcon />
            </EmptyMedia>
            <EmptyTitle>{t("intakes.empty")}</EmptyTitle>
            <EmptyDescription>{t("intakes.emptyDescription")}</EmptyDescription>
          </EmptyHeader>
          <Link
            search={{ team: team.id }}
            to="/intakes/new"
            className={buttonVariants({ variant: "outline" })}
          >
            {t("intakes.new")}
          </Link>
        </Empty>
      ) : null}
      {data.items.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="intake-queue">
          <h2 className="sr-only">{t("intakes.queueAria")}</h2>
          <IntakeQueueSection
            headingId="intake-queue-attention-heading"
            items={groups.attention}
            testId="intake-queue-attention"
            title={t("intakes.attention")}
          />
          <IntakeQueueSection
            headingId="intake-queue-open-heading"
            items={groups.open}
            testId="intake-queue-open"
            title={t("intakes.openSection")}
          />
          <IntakeQueueSection
            headingId="intake-queue-rest-heading"
            items={groups.rest}
            testId="intake-queue-rest"
            title={t("intakes.restSection")}
          />
        </div>
      ) : null}
    </div>
  )
}
