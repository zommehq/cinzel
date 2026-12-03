import { Link } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import {
  INTAKE_DRAFT_KIND,
  type IntakeDraftEdits,
  intakeApplyRequest,
  intakeEditError,
  intakeLinkTeamId,
  intakeTeamAvailability,
  parseDraftPayload,
  sessionTeamId,
  teamOptionLabel,
} from "@/components/app/draft-review-intake"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { Markdown } from "@/components/ui/markdown"
import { Textarea } from "@/components/ui/textarea"
import { diffLines } from "@/lib/diff/markdown"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import {
  healthKey,
  isProjectUpdateHealth,
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import {
  parseWeeklyProjectUpdateDraft,
  WEEKLY_UPDATE_DRAFT_KIND,
  weeklyApplyRequest,
} from "@/lib/weekly-update-fields"
import {
  applyDraftFn,
  type getAgentRunFn,
  getArtifactFn,
  getIntakeFn,
  rejectDraftFn,
} from "@/server/fns"
import CalendarTimeIcon from "~icons/tabler/calendar-time"
import CircleDotIcon from "~icons/tabler/circle-dot"
import FilePencilIcon from "~icons/tabler/file-pencil"
import FilePlusIcon from "~icons/tabler/file-plus"
import InboxIcon from "~icons/tabler/inbox"

type AgentRun = Awaited<ReturnType<typeof getAgentRunFn>>
type AgentDraft = AgentRun["drafts"][number]
type CurrentArtifact = Awaited<ReturnType<typeof getArtifactFn>>
export type DraftArtifactsByTarget = Readonly<
  Record<string, CurrentArtifact | null>
>

export interface DraftReviewTeam {
  color: string
  icon: string
  id: string
  key: string
  name: string
}

export async function loadDraftArtifacts(
  drafts: readonly AgentDraft[],
): Promise<DraftArtifactsByTarget> {
  const targetIds = [
    ...new Set(
      drafts.flatMap((draft) => [
        ...(draft.kind === "artifact.update" && draft.targetId
          ? [draft.targetId]
          : []),
        ...(draft.appliedRecordType === "artifact" && draft.appliedRecordId
          ? [draft.appliedRecordId]
          : []),
      ]),
    ),
  ]
  const entries = await Promise.all(
    targetIds.map(async (artifactId) => {
      try {
        return [
          artifactId,
          await getArtifactFn({ data: { artifactId } }),
        ] as const
      } catch {
        return [artifactId, null] as const
      }
    }),
  )
  return Object.fromEntries(entries)
}

interface DraftReviewProps {
  contextLabel?: string
  currentArtifacts: DraftArtifactsByTarget
  /** Names for decided weekly drafts, keyed by draft id: the member data
   * the run page already loaded, used only to render the decision author. */
  decidedByNames?: Readonly<Record<string, string>>
  drafts: readonly AgentDraft[]
  onRefresh: () => Promise<void>
  onRegenerate?: () => void
  run: AgentRun
  teams: readonly DraftReviewTeam[]
}

function kindName(kind: string, t: ReturnType<typeof useI18n>["t"]) {
  if (kind === "artifact.create") return t("drafts.kind.artifactCreate")
  if (kind === "artifact.update") return t("drafts.kind.artifactUpdate")
  if (kind === INTAKE_DRAFT_KIND) return t("drafts.kind.intakeCreate")
  if (kind === WEEKLY_UPDATE_DRAFT_KIND) return t("drafts.kind.projectUpdate")
  return t("drafts.kind.issueCreate")
}

/** The Confirmation pattern's media: what the draft would create or change. */
function DraftKindGlyph(props: { kind: string }) {
  if (props.kind === "artifact.create") return <FilePlusIcon />
  if (props.kind === "artifact.update") return <FilePencilIcon />
  if (props.kind === INTAKE_DRAFT_KIND) return <InboxIcon />
  if (props.kind === WEEKLY_UPDATE_DRAFT_KIND) return <CalendarTimeIcon />
  return <CircleDotIcon />
}

function statusName(status: string, t: ReturnType<typeof useI18n>["t"]) {
  if (status === "pending") return t("drafts.status.pending")
  if (status === "applying") return t("drafts.status.applying")
  if (status === "applied") return t("drafts.status.applied")
  return t("drafts.status.rejected")
}

function AppliedIntakeLink(props: {
  appliedPayload: string | null
  id: string
  teams: readonly DraftReviewTeam[]
}) {
  const { t } = useI18n()
  const [loaded, setLoaded] = useState<
    { id: string; teamId: string } | undefined
  >(undefined)

  const appliedTeamId =
    intakeLinkTeamId({
      appliedPayload: props.appliedPayload,
      teams: props.teams,
    }) ?? null
  // A stable key of the session's teams: the effect re-runs when the set
  // changes, not on every new array identity.
  const teamIdsKey = props.teams.map((team) => team.id).join(",")

  useEffect(() => {
    if (appliedTeamId) return
    // Each run owns its result: a response landing after the inputs changed
    // (or after unmount) is dropped.
    let current = true
    const teamIds = teamIdsKey ? teamIdsKey.split(",") : []
    getIntakeFn({ data: { intakeId: props.id } })
      .then((record) => {
        if (!current) return
        const teamId = teamIds.includes(record.teamId)
          ? record.teamId
          : undefined
        setLoaded(teamId ? { id: props.id, teamId } : undefined)
      })
      .catch(() => {
        if (current) setLoaded(undefined)
      })
    return () => {
      current = false
    }
  }, [appliedTeamId, props.id, teamIdsKey])

  const teamId = (() => {
    if (appliedTeamId) return appliedTeamId
    if (!loaded || loaded.id !== props.id) return undefined
    return sessionTeamId(loaded.teamId, props.teams)
  })()

  if (!teamId) return <span>{t("drafts.openRecord")}</span>
  return (
    <Link
      className="text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      params={{ intakeId: props.id }}
      search={{ team: teamId }}
      to="/intakes/$intakeId"
    >
      {t("drafts.openRecord")}
    </Link>
  )
}

function AppliedRecordLink(props: {
  artifactAvailable: boolean
  appliedPayload: string | null
  id: string | null
  teams: readonly DraftReviewTeam[]
  type: string | null
}) {
  const { t } = useI18n()
  const id = props.id
  if (!id) return null
  if (props.type === "artifact") {
    return props.artifactAvailable ? (
      <Link
        className="text-primary underline underline-offset-2"
        params={{ artifactId: id }}
        to="/documents/$artifactId"
      >
        {t("drafts.openRecord")}
      </Link>
    ) : (
      <span>{t("drafts.openRecord")}</span>
    )
  }
  if (props.type === "issue") {
    return (
      <Link
        className="text-primary underline underline-offset-2"
        params={{ issueId: id }}
        to="/issues/$issueId"
      >
        {t("drafts.openRecord")}
      </Link>
    )
  }
  if (props.type === "intake") {
    return (
      <AppliedIntakeLink
        appliedPayload={props.appliedPayload}
        id={id}
        teams={props.teams}
      />
    )
  }
  if (props.type === "project") {
    return (
      <Link
        className="text-primary underline underline-offset-2"
        params={{ projectId: id }}
        to="/projects/$projectId"
      >
        {t("drafts.openRecord")}
      </Link>
    )
  }
  return null
}

function DraftCard(props: {
  appliedArtifactAvailable: boolean
  contextLabel?: string
  currentArtifact?: CurrentArtifact | null
  /** Resolved from member data the page already loaded; absent when the
   * deciding member is unknown, and then only the moment renders. */
  decidedByName?: string
  draft: AgentDraft
  onRefresh: () => Promise<void>
  onRegenerate?: () => void
  run: AgentRun
  teams: readonly DraftReviewTeam[]
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const payload = parseDraftPayload(props.draft.payload)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState("")
  const [title, setTitle] = useState("")
  const [bodyMarkdown, setBodyMarkdown] = useState("")
  const [description, setDescription] = useState("")
  const [context, setContext] = useState("")
  const [expectedOutcome, setExpectedOutcome] = useState("")
  const [teamId, setTeamId] = useState("")
  const [weeklyBody, setWeeklyBody] = useState("")
  const [weeklyHealth, setWeeklyHealth] =
    useState<ProjectUpdateHealth>("on_track")

  // A weekly draft carries its own payload shape; a stored draft that does
  // not parse gets the generic (read-only) surface, never a crash.
  const weekly =
    props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND
      ? parseWeeklyProjectUpdateDraft(props.draft.payload)
      : null
  // A weekly draft a concurrent review already decided explains itself on
  // the run page: the state found, the decision moment as the loaded
  // contract carries it, and a real link to the project activity trail.
  const weeklyDecided =
    props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND &&
    (props.draft.status === "applied" || props.draft.status === "rejected")
      ? props.draft.status
      : null
  // Any decided weekly draft points at the project whose activity tab
  // carries the decision event: the target the draft names, else the run
  // context. The applied card keeps its separate record link alongside.
  const weeklyTrailProjectId = weeklyDecided
    ? props.draft.targetType === "project" && props.draft.targetId
      ? props.draft.targetId
      : props.run.contextType === "project" && props.run.contextId
        ? props.run.contextId
        : null
    : null

  const before = props.currentArtifact?.bodyMarkdown
  const after = payload.bodyMarkdown
  const diff =
    before === undefined || after === undefined ? [] : diffLines(before, after)
  const targetLabel = (() => {
    const targetId = props.draft.targetId
    if (props.draft.kind === INTAKE_DRAFT_KIND) {
      const team = props.teams.find((row) => row.id === targetId)
      return team ? teamOptionLabel(team) : t("drafts.noTarget")
    }
    if (!targetId) return t("drafts.noTarget")
    if (targetId === props.run.contextId && props.contextLabel) {
      return props.contextLabel
    }
    if (props.draft.kind === "artifact.update" && props.currentArtifact) {
      return props.currentArtifact.title
    }
    return targetId
  })()
  const intakeFields: IntakeDraftEdits = {
    context,
    expectedOutcome,
    teamId,
    title,
  }
  const originalTeam = props.teams.find(
    (team) => team.id === sessionTeamId(payload.teamId, props.teams),
  )
  const teamAvailability = intakeTeamAvailability(payload.teamId, props.teams)
  const intakeEditBlocked =
    editing &&
    props.draft.kind === INTAKE_DRAFT_KIND &&
    !intakeApplyRequest(props.draft.id, true, intakeFields, props.teams)
  const weeklyEditBlocked =
    editing &&
    props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND &&
    !weeklyApplyRequest(props.draft.id, true, {
      body: weeklyBody,
      health: weeklyHealth,
    })

  function beginEditing() {
    const existingTitle =
      props.draft.kind === "artifact.update"
        ? props.currentArtifact?.title
        : undefined
    setTitle(payload.title ?? existingTitle ?? "")
    setBodyMarkdown(payload.bodyMarkdown ?? "")
    setDescription(payload.description ?? "")
    setContext(payload.context ?? "")
    setExpectedOutcome(payload.expectedOutcome ?? "")
    setTeamId(sessionTeamId(payload.teamId, props.teams) ?? "")
    setWeeklyBody(weekly?.body ?? "")
    setWeeklyHealth(weekly?.health ?? "on_track")
    setEditing(true)
    setError(null)
  }

  async function apply(edited: boolean) {
    const intakeRequest =
      props.draft.kind === INTAKE_DRAFT_KIND
        ? intakeApplyRequest(props.draft.id, edited, intakeFields, props.teams)
        : undefined
    if (props.draft.kind === INTAKE_DRAFT_KIND && !intakeRequest) {
      setError(intakeEditError(intakeFields, props.teams))
      return
    }
    const weeklyRequest =
      props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND
        ? weeklyApplyRequest(props.draft.id, edited, {
            body: weeklyBody,
            health: weeklyHealth,
          })
        : undefined
    if (props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND && !weeklyRequest) {
      setError("errors.projectUpdate.bodyRequired")
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (intakeRequest) {
        await applyDraftFn({ data: intakeRequest })
      } else if (weeklyRequest) {
        await applyDraftFn({ data: weeklyRequest })
      } else {
        const edits: Record<string, unknown> = {}
        if (edited) {
          if (title.trim() || props.draft.kind !== "artifact.update") {
            edits.title = title.trim()
          }
          if (props.draft.kind.startsWith("artifact.")) {
            edits.bodyMarkdown = bodyMarkdown
          }
          if (props.draft.kind === "issue.create") {
            edits.description = description
          }
        }
        await applyDraftFn({
          data: {
            draftId: props.draft.id,
            ...(edited ? { edits } : {}),
          },
        })
      }
      await props.onRefresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "errors.common.unknown")
    } finally {
      setBusy(false)
    }
  }

  async function reject() {
    setBusy(true)
    setError(null)
    try {
      await rejectDraftFn({
        data: {
          draftId: props.draft.id,
          ...(rejectReason.trim() ? { reason: rejectReason.trim() } : {}),
        },
      })
      await props.onRefresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "errors.common.unknown")
    } finally {
      setBusy(false)
    }
  }

  const stale = error === "errors.draft.stale"
  const isIntake = props.draft.kind === INTAKE_DRAFT_KIND
  // Weekly drafts carry their own read surface; a stored weekly payload that
  // does not parse falls back to the generic one, never a crash.
  const weeklyRead = weekly ? (
    <div className="space-y-2">
      {weekly.body ? <Markdown expandable source={weekly.body} /> : null}
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs">
          {t("drafts.weekly.health")}
        </p>
        <p className="text-foreground text-xs/relaxed">
          {t(healthKey(weekly.health))}
        </p>
      </div>
      {weekly.missing.length > 0 ? (
        <p className="text-muted-foreground text-xs" role="status">
          {t("drafts.weekly.missing", {
            fields: weekly.missing
              .map((field) => t(`drafts.weekly.missingField.${field}`))
              .join(", "),
          })}
        </p>
      ) : null}
      {weekly.sources.length > 0 ? (
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs">
            {t("drafts.weekly.sources")}
          </p>
          <ul className="text-foreground text-xs/relaxed">
            {weekly.sources.map((source) => (
              <li key={source.id}>
                {source.ref} · {source.title}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  ) : null

  const readView =
    weeklyRead ??
    (isIntake ? (
      <div className="space-y-3">
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs">{t("drafts.team")}</p>
          {originalTeam ? (
            <p className="text-foreground text-xs/relaxed">
              {teamOptionLabel(originalTeam)}
            </p>
          ) : (
            <p className="text-muted-foreground text-xs" role="status">
              {teamAvailability === "missing"
                ? t("drafts.teamMissing")
                : t("drafts.teamRequired")}
            </p>
          )}
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs">{t("drafts.title")}</p>
          {payload.title ? (
            <h3 className="font-medium text-foreground">{payload.title}</h3>
          ) : null}
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs">{t("drafts.context")}</p>
          {payload.context ? (
            <Markdown expandable source={payload.context} />
          ) : (
            <p className="text-muted-foreground text-xs">
              {t("intakes.emptyContext")}
            </p>
          )}
        </div>
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs">
            {t("drafts.expectedOutcome")}
          </p>
          {payload.expectedOutcome ? (
            <Markdown expandable source={payload.expectedOutcome} />
          ) : (
            <p className="text-muted-foreground text-xs">
              {t("intakes.emptyExpectedOutcome")}
            </p>
          )}
        </div>
      </div>
    ) : (
      <div className="space-y-2">
        {payload.title ? (
          <h3 className="font-medium text-foreground">{payload.title}</h3>
        ) : null}
        {payload.bodyMarkdown ? (
          <Markdown expandable source={payload.bodyMarkdown} />
        ) : null}
        {payload.description ? (
          <Markdown expandable source={payload.description} />
        ) : null}
      </div>
    ))

  const editView =
    props.draft.kind === WEEKLY_UPDATE_DRAFT_KIND ? (
      <div className="space-y-2">
        <Field className="sm:w-64">
          <FieldLabel htmlFor={`draft-weekly-health-${props.draft.id}`}>
            {t("drafts.weekly.health")}
          </FieldLabel>
          <OptionPicker
            aria-label={t("drafts.weekly.health")}
            id={`draft-weekly-health-${props.draft.id}`}
            options={projectUpdateHealths.map((value) => ({
              label: t(healthKey(value)),
              value,
            }))}
            placeholder={t("drafts.weekly.health")}
            value={weeklyHealth}
            variant="outline"
            onSelect={(value: string) => {
              if (isProjectUpdateHealth(value)) setWeeklyHealth(value)
              return true
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`draft-weekly-body-${props.draft.id}`}>
            {t("drafts.weekly.body")}
          </FieldLabel>
          <Textarea
            aria-label={t("drafts.weekly.body")}
            className="min-h-24"
            id={`draft-weekly-body-${props.draft.id}`}
            maxLength={projectUpdateBodyMax}
            onChange={(event) => setWeeklyBody(event.currentTarget.value)}
            value={weeklyBody}
          />
        </Field>
      </div>
    ) : isIntake ? (
      <div className="space-y-2">
        {teamAvailability === "missing" ? (
          <p className="text-muted-foreground text-xs" role="status">
            {t("drafts.teamMissing")}
          </p>
        ) : null}
        {teamAvailability === "unspecified" &&
        !sessionTeamId(teamId, props.teams) ? (
          <p className="text-muted-foreground text-xs" role="status">
            {t("drafts.teamRequired")}
          </p>
        ) : null}
        <Field>
          <FieldLabel htmlFor={`draft-team-${props.draft.id}`}>
            {t("drafts.team")}
          </FieldLabel>
          <OptionPicker
            aria-label={t("drafts.team")}
            data-testid="draft-intake-team"
            emptyText={t("drafts.noTeams")}
            id={`draft-team-${props.draft.id}`}
            onSelect={(value: string) => {
              const selected = sessionTeamId(value, props.teams)
              if (!selected) return false
              setTeamId(selected)
              return true
            }}
            options={props.teams.map((team) => ({
              icon: <TeamGlyph team={team} />,
              label: teamOptionLabel(team),
              value: team.id,
            }))}
            placeholder={t("drafts.teamPlaceholder")}
            searchPlaceholder={t("drafts.teamSearch")}
            value={sessionTeamId(teamId, props.teams) ?? null}
            variant="outline"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`draft-title-${props.draft.id}`}>
            {t("drafts.title")}
          </FieldLabel>
          <Input
            aria-label={t("drafts.title")}
            id={`draft-title-${props.draft.id}`}
            maxLength={INTAKE_TITLE_MAX}
            onChange={(event) => setTitle(event.currentTarget.value)}
            value={title}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`draft-context-${props.draft.id}`}>
            {t("drafts.context")}
          </FieldLabel>
          <Textarea
            aria-label={t("drafts.context")}
            className="min-h-24"
            id={`draft-context-${props.draft.id}`}
            maxLength={INTAKE_MARKDOWN_MAX}
            onChange={(event) => setContext(event.currentTarget.value)}
            value={context}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor={`draft-outcome-${props.draft.id}`}>
            {t("drafts.expectedOutcome")}
          </FieldLabel>
          <Textarea
            aria-label={t("drafts.expectedOutcome")}
            className="min-h-24"
            id={`draft-outcome-${props.draft.id}`}
            maxLength={INTAKE_MARKDOWN_MAX}
            onChange={(event) => setExpectedOutcome(event.currentTarget.value)}
            value={expectedOutcome}
          />
        </Field>
      </div>
    ) : (
      <div className="space-y-2">
        <Field>
          <FieldLabel htmlFor={`draft-title-${props.draft.id}`}>
            {t("drafts.title")}
          </FieldLabel>
          <Input
            aria-label={t("drafts.title")}
            id={`draft-title-${props.draft.id}`}
            maxLength={200}
            onChange={(event) => setTitle(event.currentTarget.value)}
            value={title}
          />
        </Field>
        {props.draft.kind.startsWith("artifact.") ? (
          <Field>
            <FieldLabel htmlFor={`draft-body-${props.draft.id}`}>
              {t("drafts.body")}
            </FieldLabel>
            <Textarea
              aria-label={t("drafts.body")}
              className="min-h-40"
              id={`draft-body-${props.draft.id}`}
              maxLength={200_000}
              onChange={(event) => setBodyMarkdown(event.currentTarget.value)}
              value={bodyMarkdown}
            />
          </Field>
        ) : null}
        {props.draft.kind === "issue.create" ? (
          <Field>
            <FieldLabel htmlFor={`draft-description-${props.draft.id}`}>
              {t("drafts.description")}
            </FieldLabel>
            <Textarea
              aria-label={t("drafts.description")}
              className="min-h-24"
              id={`draft-description-${props.draft.id}`}
              maxLength={20_000}
              onChange={(event) => setDescription(event.currentTarget.value)}
              value={description}
            />
          </Field>
        ) : null}
      </div>
    )

  return (
    <Item
      className="items-start"
      data-testid="assistant-draft"
      size="sm"
      variant="outline"
    >
      <ItemMedia variant="icon">
        <DraftKindGlyph kind={props.draft.kind} />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="min-w-0 max-w-full">
          <span className="truncate">{kindName(props.draft.kind, t)}</span>
        </ItemTitle>
        <ItemDescription className="line-clamp-1" title={targetLabel}>
          {t("drafts.target")}: {targetLabel}
        </ItemDescription>
      </ItemContent>
      <span className="shrink-0 text-muted-foreground text-xs">
        {statusName(props.draft.status, t)}
      </span>
      <div className="min-w-0 basis-full space-y-3">
        {editing ? editView : readView}
        {props.draft.kind === "artifact.update" && diff.length > 0 ? (
          <section
            aria-label={t("drafts.diff")}
            className="overflow-x-auto rounded-md border border-border bg-muted/30 p-2"
          >
            {diff.map((line, index) => (
              <div
                className={cn(
                  "whitespace-pre-wrap font-mono text-xs",
                  line.kind === "removed" &&
                    "bg-destructive/10 text-destructive",
                  line.kind === "added" && "bg-primary/10 text-primary",
                )}
                // biome-ignore lint/suspicious/noArrayIndexKey: diff lines repeat and have no id; the list is static per render
                key={index}
              >
                <span aria-hidden="true">
                  {line.kind === "removed"
                    ? "− "
                    : line.kind === "added"
                      ? "+ "
                      : "  "}
                </span>
                {line.text}
              </div>
            ))}
          </section>
        ) : null}
        {weeklyDecided ? (
          <div className="space-y-1" data-weekly-decided={weeklyDecided}>
            <p className="text-xs/relaxed text-muted-foreground">
              {t(
                weeklyDecided === "applied"
                  ? "drafts.weekly.decided.applied"
                  : "drafts.weekly.decided.rejected",
              )}
            </p>
            {hydrated && props.draft.decidedAt ? (
              <p className="text-muted-foreground text-xs">
                {props.decidedByName
                  ? t("drafts.weekly.decided.atBy", {
                      name: props.decidedByName,
                      when: formatDateTime(props.draft.decidedAt),
                    })
                  : t("drafts.weekly.decided.at", {
                      when: formatDateTime(props.draft.decidedAt),
                    })}
              </p>
            ) : null}
            {weeklyTrailProjectId ? (
              <Link
                className="w-fit text-primary text-xs underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                params={{ projectId: weeklyTrailProjectId }}
                search={{ tab: "activity" }}
                to="/projects/$projectId"
              >
                {t("drafts.weekly.decided.trail")}
              </Link>
            ) : null}
          </div>
        ) : null}
        {props.draft.status === "applied" ? (
          <p className="text-xs text-muted-foreground">
            {t("drafts.applied")}{" "}
            <AppliedRecordLink
              appliedPayload={props.draft.appliedPayload}
              artifactAvailable={props.appliedArtifactAvailable}
              id={props.draft.appliedRecordId}
              teams={props.teams}
              type={props.draft.appliedRecordType}
            />
          </p>
        ) : null}
        {props.draft.status === "rejected" && props.draft.rejectReason ? (
          <p className="text-xs text-muted-foreground">
            {t("drafts.reason")}: {props.draft.rejectReason}
          </p>
        ) : null}
        {error ? (
          <div
            className="flex flex-wrap items-center gap-2 text-destructive text-xs"
            role="alert"
          >
            <span>{translateError(error, t)}</span>
            {stale && props.onRegenerate ? (
              <Button
                disabled={busy}
                onClick={() => props.onRegenerate?.()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("drafts.regenerate")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {props.draft.status === "pending" ? (
          rejecting ? (
            <div className="space-y-2">
              <Field>
                <FieldLabel htmlFor={`draft-reason-${props.draft.id}`}>
                  {t("drafts.reason")}
                </FieldLabel>
                <Textarea
                  aria-label={t("drafts.reason")}
                  id={`draft-reason-${props.draft.id}`}
                  maxLength={500}
                  onChange={(event) =>
                    setRejectReason(event.currentTarget.value)
                  }
                  placeholder={t("drafts.reasonPlaceholder")}
                  value={rejectReason}
                />
              </Field>
              <ItemActions className="flex-wrap">
                <Button
                  disabled={busy}
                  onClick={() => void reject()}
                  size="sm"
                  type="button"
                  variant="destructive"
                >
                  {t("drafts.confirmReject")}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => setRejecting(false)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("drafts.cancel")}
                </Button>
              </ItemActions>
            </div>
          ) : (
            <ItemActions className="flex-wrap">
              <Button
                disabled={busy}
                size="sm"
                type="button"
                onClick={() => void apply(false)}
              >
                {t("drafts.apply")}
              </Button>
              {editing ? (
                <>
                  <Button
                    disabled={busy || intakeEditBlocked || weeklyEditBlocked}
                    onClick={() => void apply(true)}
                    size="sm"
                    type="button"
                    variant="secondary"
                  >
                    {t("drafts.editAndApply")}
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => setEditing(false)}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    {t("drafts.cancel")}
                  </Button>
                </>
              ) : (
                <Button
                  disabled={busy}
                  onClick={beginEditing}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("drafts.editAndApply")}
                </Button>
              )}
              <Button
                disabled={busy}
                onClick={() => setRejecting(true)}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t("drafts.reject")}
              </Button>
            </ItemActions>
          )
        ) : null}
      </div>
    </Item>
  )
}

function DraftReview(props: DraftReviewProps) {
  const { t } = useI18n()
  return (
    <section aria-label={t("drafts.sectionTitle")} className="space-y-3">
      <h2 className="font-medium text-foreground text-xs/relaxed">
        {t("drafts.sectionTitle")}
      </h2>
      {props.drafts.length > 0 ? (
        <div className="space-y-3">
          {props.drafts.map((draft) => (
            <DraftCard
              appliedArtifactAvailable={
                draft.appliedRecordType === "artifact" &&
                draft.appliedRecordId !== null &&
                props.currentArtifacts[draft.appliedRecordId] != null
              }
              contextLabel={props.contextLabel}
              currentArtifact={
                draft.targetId ? props.currentArtifacts[draft.targetId] : null
              }
              decidedByName={props.decidedByNames?.[draft.id]}
              draft={draft}
              key={draft.id}
              onRefresh={props.onRefresh}
              onRegenerate={props.onRegenerate}
              run={props.run}
              teams={props.teams}
            />
          ))}
        </div>
      ) : (
        <p className="text-muted-foreground text-xs">{t("drafts.empty")}</p>
      )}
    </section>
  )
}

export { DraftReview }
