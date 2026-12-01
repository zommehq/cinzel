import {
  createFileRoute,
  type ErrorComponentProps,
  Link,
  redirect,
} from "@tanstack/react-router"
import { IntakePromotion } from "@/components/app/intake-promotion"
import { IntakeTriage } from "@/components/app/intake-triage"
import { LoadingStatus } from "@/components/app/loading-status"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { buttonVariants } from "@/components/ui/button"
import { Chip, ChipLabel } from "@/components/ui/chip"
import { Markdown } from "@/components/ui/markdown"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { isTeamColor } from "@/lib/team-fields"
import { useHydrated } from "@/lib/use-hydrated"
import {
  getIntakeFn,
  listIntakesFn,
  listMembersFn,
  listProjectsFn,
} from "@/server/fns"
import {
  type IntakeSearch,
  intakeOriginKey,
  intakeStatusKey,
  parseIntakeSearch,
} from "./intakes"

export const Route = createFileRoute("/_app/intakes/$intakeId")({
  component: IntakeDetailPage,
  errorComponent: IntakeDetailError,
  loader: async ({ context, deps, params }) => {
    const record = await getIntakeFn({ data: { intakeId: params.intakeId } })
    if (deps.team !== record.teamId) {
      throw redirect({
        params: { intakeId: record.id },
        replace: true,
        search: { team: record.teamId },
        to: "/intakes/$intakeId",
      })
    }
    const { shell } = context
    const teams =
      shell.authenticated && !shell.needsWorkspace ? shell.teams : []
    const members = await listMembersFn()
    const teamIntakes = await listIntakesFn({
      data: { teamId: record.teamId },
    })
    const projects =
      record.status === "open"
        ? (await listProjectsFn()).map((row) => ({
            id: row.id,
            name: row.name,
          }))
        : []
    return { members, projects, record, teamIntakes, teams }
  },
  loaderDeps: ({ search }: { search: IntakeSearch }) => ({
    team: search.team,
  }),
  pendingComponent: IntakeDetailLoading,
  remountDeps: ({ params }) => params.intakeId,
  // Clarification requests can change while the creator reads another page.
  staleTime: 0,
  validateSearch: (search: Record<string, unknown>): IntakeSearch =>
    parseIntakeSearch(search),
})

function IntakeDetailLoading() {
  const { t } = useI18n()
  return <LoadingStatus className="px-3 py-4" label={t("intakes.loading")} />
}

function IntakeDetailError({ error }: ErrorComponentProps) {
  const { t } = useI18n()
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
      <p className="text-xs text-muted-foreground" role="alert">
        {translateError(error, t)}
      </p>
      <Link
        search={{}}
        to="/intakes"
        className={buttonVariants({ variant: "outline" })}
      >
        {t("intakes.backToQueue")}
      </Link>
    </div>
  )
}

function createdInstant(value: Date | string | number): Date | null {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function IntakeDetailPage() {
  const data = Route.useLoaderData()
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const record = data.record
  const team = data.teams.find((row) => row.id === record.teamId)
  // An intake captured directly by an API-key agent keeps origin `human`
  // (the 0023 CHECK), so the label follows the capturing actor recorded
  // on the activity when that says agent.
  const capturedOrigin =
    record.origin === "ai_agent" || record.capturedBy?.kind === "ai_agent"
      ? "ai_agent"
      : record.origin
  const author = data.members.find(
    (member) => member.id === record.createdByUserId,
  )
  const authorName = author?.name || author?.email || t("intakes.unknownAuthor")
  const created = createdInstant(record.createdAt)

  const crumbs: PageHeaderCrumb[] = team
    ? [
        {
          color: isTeamColor(team.color) ? team.color : undefined,
          label: team.name,
        },
        { label: record.title },
      ]
    : [{ label: record.title }]

  return (
    <div className="flex min-h-full flex-col" data-testid="intakes-detail">
      <PageHeader
        favorite={{ kind: "intake", targetId: record.id }}
        textActions={
          <Link
            search={{ team: record.teamId }}
            to="/intakes"
            className={buttonVariants({ variant: "outline" })}
          >
            {t("intakes.backToQueue")}
          </Link>
        }
        crumbs={crumbs}
      />
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-3 py-4">
        <section
          aria-labelledby="intake-creation"
          className="flex flex-col gap-2"
        >
          <h2
            className="text-xs font-medium text-foreground"
            id="intake-creation"
          >
            {t("intakes.creation")}
          </h2>
          <dl className="flex flex-col gap-2">
            <div className="flex min-h-10 items-center gap-2">
              <dt className="w-32 shrink-0 text-xs text-muted-foreground">
                {t("intakes.statusLabel")}
              </dt>
              <dd data-testid="intake-status">
                <Chip variant="project">
                  <ChipLabel>{t(intakeStatusKey(record.status))}</ChipLabel>
                </Chip>
              </dd>
            </div>
            <div className="flex min-h-10 items-center gap-2">
              <dt className="w-32 shrink-0 text-xs text-muted-foreground">
                {t("intakes.originLabel")}
              </dt>
              <dd
                className="text-xs/relaxed text-foreground"
                data-testid="intake-origin"
              >
                {t(intakeOriginKey(capturedOrigin))}
              </dd>
            </div>
            <div className="flex min-h-10 items-center gap-2">
              <dt className="w-32 shrink-0 text-xs text-muted-foreground">
                {t("intakes.authorLabel")}
              </dt>
              <dd
                className="flex min-w-0 items-center gap-2"
                data-testid="intake-author"
              >
                <MemberAvatar
                  decorative={false}
                  member={{ ...author, name: authorName }}
                />
                <AgentBadge member={author} />
                <span className="truncate text-xs/relaxed text-foreground">
                  {authorName}
                </span>
              </dd>
            </div>
          </dl>
          {hydrated && created ? (
            <p
              className="text-xs/relaxed text-muted-foreground"
              data-testid="intake-created-at"
            >
              {t("intakes.createdAt", { when: formatDateTime(created) })}
            </p>
          ) : null}
        </section>
        <section
          aria-labelledby="intake-context"
          className="flex flex-col gap-2 border-t border-border pt-4"
        >
          <h2
            className="text-xs font-medium text-foreground"
            id="intake-context"
          >
            {t("intakes.contextLabel")}
          </h2>
          {record.context.trim().length > 0 ? (
            <Markdown expandable source={record.context} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("intakes.emptyContext")}
            </p>
          )}
        </section>
        <section
          aria-labelledby="intake-expected-outcome"
          className="flex flex-col gap-2 border-t border-border pt-4"
        >
          <h2
            className="text-xs font-medium text-foreground"
            id="intake-expected-outcome"
          >
            {t("intakes.expectedOutcomeLabel")}
          </h2>
          {record.expectedOutcome.trim().length > 0 ? (
            <Markdown expandable source={record.expectedOutcome} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("intakes.emptyExpectedOutcome")}
            </p>
          )}
        </section>
        <IntakeTriage
          members={data.members}
          record={record}
          teamIntakes={data.teamIntakes}
        />
        <IntakePromotion projects={data.projects} record={record} />
      </div>
    </div>
  )
}
