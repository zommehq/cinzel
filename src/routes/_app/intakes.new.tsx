import {
  createFileRoute,
  Link,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { useState } from "react"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { LoadingStatus } from "@/components/app/loading-status"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import type { SidebarTreeTeam } from "@/components/app/sidebar-tree"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { SimilarIssues } from "@/components/app/similar-issues"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import { markWritten } from "@/lib/router-data-cache"
import { isTeamColor } from "@/lib/team-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { createIntakeFn } from "@/server/fns"
import InboxIcon from "~icons/tabler/inbox"
import { type IntakeSearch, parseIntakeSearch } from "./intakes"

export const Route = createFileRoute("/_app/intakes/new")({
  component: NewIntakePage,
  loader: async ({ context, deps }) => {
    const { shell } = context
    const teams =
      shell.authenticated && !shell.needsWorkspace ? shell.teams : []
    const team = teams.find((row) => row.id === deps.team) ?? null
    if (!team && teams[0]) {
      throw redirect({
        replace: true,
        search: { team: teams[0].id },
        to: "/intakes/new",
      })
    }
    return { team, teams }
  },
  loaderDeps: ({ search }: { search: IntakeSearch }) => ({
    team: search.team,
  }),
  pendingComponent: NewIntakeLoading,
  validateSearch: (search: Record<string, unknown>): IntakeSearch =>
    parseIntakeSearch(search),
})

function NewIntakeLoading() {
  const { t } = useI18n()
  return <LoadingStatus className="px-3 py-4" label={t("intakes.loading")} />
}

function NewIntakePage() {
  const data = Route.useLoaderData()
  const { t } = useI18n()
  const team = data.team
  const crumbs: PageHeaderCrumb[] = team
    ? [
        {
          color: isTeamColor(team.color) ? team.color : undefined,
          label: team.name,
        },
        { label: t("intakes.new") },
      ]
    : [{ label: t("intakes.new") }]

  return (
    <div className="flex min-h-full flex-col" data-testid="intakes-new">
      <PageHeader
        textActions={
          team ? (
            <Link
              search={{ team: team.id }}
              to="/intakes"
              className={buttonVariants({ variant: "outline" })}
            >
              {t("composer.cancel")}
            </Link>
          ) : null
        }
        crumbs={crumbs}
      />
      {team ? (
        <IntakeCaptureForm key={team.id} team={team} teams={data.teams} />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <InboxIcon />
            </EmptyMedia>
            <EmptyTitle>{t("composer.needTeam")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  )
}

function IntakeCaptureForm({
  team,
  teams,
}: {
  team: SidebarTreeTeam
  teams: readonly SidebarTreeTeam[]
}) {
  const navigate = Route.useNavigate()
  const router = useRouter()
  const { t } = useI18n()
  const hydrated = useHydrated()
  const [title, setTitle] = useState("")
  const [context, setContext] = useState("")
  const [expectedOutcome, setExpectedOutcome] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [committed, setCommitted] = useState<{
    id: string
    teamId: string
  } | null>(null)
  const locked = pending || committed !== null

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked) return
    const nextTitle = title.trim()
    if (!nextTitle) {
      setError(t("errors.issue.titleRequired"))
      return
    }
    if (nextTitle.length > INTAKE_TITLE_MAX) {
      setError(t("errors.issue.titleTooLong"))
      return
    }
    if (
      context.length > INTAKE_MARKDOWN_MAX ||
      expectedOutcome.length > INTAKE_MARKDOWN_MAX
    ) {
      setError(t("errors.intake.textTooLong"))
      return
    }
    if (!team.id) {
      setError(t("errors.intake.teamRequired"))
      return
    }
    setPending(true)
    setError(null)
    let saved: { id: string; teamId: string }
    try {
      const created = await createIntakeFn({
        data: {
          context,
          expectedOutcome,
          teamId: team.id,
          title: nextTitle,
        },
      })
      saved = { id: created.id, teamId: created.teamId }
    } catch (cause) {
      setError(translateError(cause, t))
      setPending(false)
      return
    }
    // Created: never show a creation failure or re-enable the form from here.
    // The detail loader reads the row, so navigation is the fresh-data path.
    setCommitted(saved)
    try {
      // The list and the sidebar are cached fresh; drop the state so the
      // new intake shows up as soon as the detail page resolves.
      markWritten(router)
      await router.navigate({
        params: { intakeId: saved.id },
        search: { team: saved.teamId },
        to: "/intakes/$intakeId",
      })
    } catch {
      setError(t("intakes.navigationFailed"))
    }
  }

  return (
    <form
      className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-3 py-4"
      data-testid="intake-form"
      onSubmit={(event) => void submit(event)}
    >
      <div className="flex flex-col gap-1">
        <Label htmlFor="intake-team">{t("intakes.teamLabel")}</Label>
        <OptionPicker
          aria-label={t("intakes.teamLabel")}
          data-testid="intake-team"
          disabled={teams.length < 2 || locked}
          id="intake-team"
          options={teams.map((row) => ({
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
              to: "/intakes/new",
            })
            return true
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="intake-title">{t("intakes.titleLabel")}</Label>
        <Input
          disabled={locked}
          id="intake-title"
          maxLength={INTAKE_TITLE_MAX}
          name="title"
          onChange={(event) => setTitle(event.currentTarget.value)}
          placeholder={t("intakes.titlePlaceholder")}
          required
          value={title}
        />
      </div>
      <SimilarIssues testId="intake-similar-issues" text={title} />
      <div className="flex flex-col gap-1">
        <Label htmlFor="intake-context">{t("intakes.contextLabel")}</Label>
        <Textarea
          className="min-h-28"
          disabled={locked}
          id="intake-context"
          maxLength={INTAKE_MARKDOWN_MAX}
          name="context"
          onChange={(event) => setContext(event.currentTarget.value)}
          placeholder={t("intakes.contextPlaceholder")}
          value={context}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="intake-expected-outcome">
          {t("intakes.expectedOutcomeLabel")}
        </Label>
        <Textarea
          className="min-h-28"
          disabled={locked}
          id="intake-expected-outcome"
          maxLength={INTAKE_MARKDOWN_MAX}
          name="expectedOutcome"
          onChange={(event) => setExpectedOutcome(event.currentTarget.value)}
          placeholder={t("intakes.expectedOutcomePlaceholder")}
          value={expectedOutcome}
        />
      </div>
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {committed && error ? (
        <Link
          className="w-fit max-w-full truncate text-xs/relaxed text-foreground underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30"
          data-testid="intake-open-created"
          params={{ intakeId: committed.id }}
          search={{ team: committed.teamId }}
          to="/intakes/$intakeId"
        >
          {t("intakes.openCreated")}
        </Link>
      ) : null}
      <div>
        <Button
          data-testid="intake-submit"
          disabled={!hydrated || locked || !title.trim()}
          type="submit"
        >
          {pending ? t("intakes.submitting") : t("intakes.submit")}
        </Button>
      </div>
    </form>
  )
}
