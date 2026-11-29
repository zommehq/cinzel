import { Link } from "@tanstack/react-router"
import { useRef, useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Chip } from "@/components/ui/chip"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  ARTIFACT_LINK_TARGET_TYPES,
  type ArtifactLinkTargetType,
  artifactLinkTypeKey,
} from "@/lib/artifact-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { activityKey } from "@/lib/issue-fields"
import type {
  ArtifactLinkInput,
  ArtifactLinkView,
} from "@/server/commands/artifact"
import {
  linkArtifactFn,
  listActivityEventLinkOptionsFn,
  listAgentRunsFn,
  listIntakesFn,
  listMilestonesFn,
  searchIssuesFn,
  unlinkArtifactFn,
} from "@/server/fns"
import XIcon from "~icons/tabler/x"

type Project = { id: string; name: string }
type Initiative = { id: string; name: string }
type Issue = Awaited<ReturnType<typeof searchIssuesFn>>[number]
type Intake = Awaited<ReturnType<typeof listIntakesFn>>[number]
type AgentRun = Awaited<ReturnType<typeof listAgentRunsFn>>["items"][number]
type ActivityEvent = Awaited<
  ReturnType<typeof listActivityEventLinkOptionsFn>
>["items"][number]
type Milestone = Awaited<ReturnType<typeof listMilestonesFn>>[number]

function isLinkType(value: string): value is ArtifactLinkTargetType {
  return ARTIFACT_LINK_TARGET_TYPES.some((type) => type === value)
}

function ArtifactLinkDestination({ link }: { link: ArtifactLinkView }) {
  const { t } = useI18n()
  const title =
    link.targetType === "agent_run" ? t("artifacts.links.runLink") : link.title
  const targetId = link.targetId
  if (!targetId) return <span>{title}</span>
  switch (link.targetType) {
    case "project":
      return (
        <Link params={{ projectId: targetId }} to="/projects/$projectId">
          {link.title}
        </Link>
      )
    case "intake":
      return (
        <Link params={{ intakeId: targetId }} to="/intakes/$intakeId">
          {link.title}
        </Link>
      )
    case "agent_run":
      return (
        <Link params={{ runId: targetId }} to="/assistant/runs/$runId">
          {t("artifacts.links.runLink")}
        </Link>
      )
    case "activity_event":
      return (
        <Link
          search={{ actor: "all", event: targetId, target: "all" }}
          to="/activity"
        >
          {t(activityKey(link.title))}
        </Link>
      )
    case "initiative":
      return (
        <Link
          params={{ initiativeId: targetId }}
          to="/initiatives/$initiativeId"
        >
          {link.title}
        </Link>
      )
    case "issue":
      return (
        <Link params={{ issueId: targetId }} to="/issues/$issueId">
          {link.title}
        </Link>
      )
    case "milestone":
      return link.projectId ? (
        <Link
          params={{ projectId: link.projectId }}
          search={{ milestone: targetId }}
          to="/projects/$projectId"
        >
          {link.title}
        </Link>
      ) : (
        <span>{link.title}</span>
      )
    default:
      return <span>{title}</span>
  }
}

function ArtifactLinks({
  artifactId,
  initiatives,
  links,
  onChanged,
  projects,
  teams,
}: {
  artifactId: string
  initiatives: Initiative[]
  links: ArtifactLinkView[]
  onChanged: () => Promise<void>
  projects: Project[]
  teams: Array<{ id: string; name: string }>
}) {
  const { formatDateTime, t } = useI18n()
  const [adding, setAdding] = useState(false)
  const [linkType, setLinkTypeState] = useState<ArtifactLinkTargetType | null>(
    null,
  )
  const [projectId, setProjectIdState] = useState("")
  const [initiativeId, setInitiativeId] = useState("")
  const [teamId, setTeamIdState] = useState("")
  const [intakeId, setIntakeId] = useState("")
  const [issueId, setIssueId] = useState("")
  const [milestoneId, setMilestoneId] = useState("")
  const [runId, setRunId] = useState("")
  const [activityEventId, setActivityEventId] = useState("")
  const [url, setUrl] = useState("")
  const [label, setLabel] = useState("")
  const [issueQuery, setIssueQuery] = useState("")
  const [issues, setIssues] = useState<Issue[]>([])
  const [intakes, setIntakes] = useState<Intake[]>([])
  const [agentRuns, setAgentRuns] = useState<AgentRun[]>([])
  const [agentRunCursor, setAgentRunCursor] = useState<string | null>(null)
  const [activityEvents, setActivityEvents] = useState<ActivityEvent[]>([])
  const [activityEventCursor, setActivityEventCursor] = useState<string | null>(
    null,
  )
  const [intakesPending, setIntakesPending] = useState(false)
  const [agentRunsPending, setAgentRunsPending] = useState(false)
  const [activityEventsPending, setActivityEventsPending] = useState(false)
  const [milestones, setMilestones] = useState<Milestone[]>([])
  const [milestonesPending, setMilestonesPending] = useState(false)
  const [searchPending, setSearchPending] = useState(false)
  const [pending, setPending] = useState(false)
  const [pendingLinkId, setPendingLinkId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Async loaders compare against the latest selection after an await, so the
  // selection also lives in refs (a stale render closure would see old values).
  const linkTypeRef = useRef<ArtifactLinkTargetType | null>(null)
  const projectIdRef = useRef("")
  const teamIdRef = useRef("")
  const issueSearchRequest = useRef(0)
  const milestoneRequest = useRef(0)
  const intakeRequest = useRef(0)
  const agentRunRequest = useRef(0)
  const activityEventRequest = useRef(0)

  const setLinkType = (value: ArtifactLinkTargetType | null) => {
    linkTypeRef.current = value
    setLinkTypeState(value)
  }
  const setProjectId = (value: string) => {
    projectIdRef.current = value
    setProjectIdState(value)
  }
  const setTeamId = (value: string) => {
    teamIdRef.current = value
    setTeamIdState(value)
  }

  const typeOptions: PickerChoice[] = ARTIFACT_LINK_TARGET_TYPES.map(
    (type) => ({ label: t(artifactLinkTypeKey(type)), value: type }),
  )
  const projectOptions: PickerChoice[] = projects.map((project) => ({
    label: project.name,
    value: project.id,
  }))
  const initiativeOptions: PickerChoice[] = initiatives.map((initiative) => ({
    label: initiative.name,
    value: initiative.id,
  }))
  const teamOptions: PickerChoice[] = teams.map((team) => ({
    label: team.name,
    value: team.id,
  }))
  const intakeOptions: PickerChoice[] = intakes.map((intake) => ({
    label: intake.title,
    value: intake.id,
  }))
  const agentRunOptions: PickerChoice[] = agentRuns.map((run) => ({
    label: t("artifacts.links.runOption", { id: run.id }),
    value: run.id,
  }))
  const activityEventOptions: PickerChoice[] = activityEvents.map((event) => ({
    label: `${t(activityKey(event.type))} · ${formatDateTime(event.createdAt)}`,
    value: event.id,
  }))
  const issueOptions: PickerChoice[] = issues.map((issue) => ({
    label: `${issue.key} · ${issue.title}`,
    value: issue.id,
  }))
  const milestoneOptions: PickerChoice[] = milestones.map((milestone) => ({
    label: milestone.name,
    value: milestone.id,
  }))

  async function searchIssue(query: string) {
    const request = ++issueSearchRequest.current
    setIssueId("")
    setError(null)
    if (!query.trim()) {
      setIssues([])
      setSearchPending(false)
      return
    }
    setSearchPending(true)
    try {
      const results = await searchIssuesFn({ data: { q: query } })
      if (
        request === issueSearchRequest.current &&
        linkTypeRef.current === "issue"
      ) {
        setIssues(results)
      }
    } catch (cause) {
      if (
        request === issueSearchRequest.current &&
        linkTypeRef.current === "issue"
      ) {
        setError(translateError(cause, t))
      }
    } finally {
      if (request === issueSearchRequest.current) setSearchPending(false)
    }
  }

  async function loadMilestones(nextProjectId: string) {
    const request = ++milestoneRequest.current
    setProjectId(nextProjectId)
    setMilestoneId("")
    setMilestones([])
    setError(null)
    if (!nextProjectId) {
      setMilestonesPending(false)
      return true
    }
    setMilestonesPending(true)
    try {
      const results = await listMilestonesFn({
        data: { projectId: nextProjectId },
      })
      if (
        request === milestoneRequest.current &&
        linkTypeRef.current === "milestone" &&
        projectIdRef.current === nextProjectId
      ) {
        setMilestones(results)
      }
      return true
    } catch (cause) {
      if (
        request === milestoneRequest.current &&
        linkTypeRef.current === "milestone" &&
        projectIdRef.current === nextProjectId
      ) {
        setError(translateError(cause, t))
      }
      return false
    } finally {
      if (request === milestoneRequest.current) setMilestonesPending(false)
    }
  }

  async function loadIntakes(nextTeamId: string): Promise<boolean> {
    const request = ++intakeRequest.current
    setTeamId(nextTeamId)
    setIntakeId("")
    setIntakes([])
    setError(null)
    if (!nextTeamId) {
      setIntakesPending(false)
      return true
    }
    setIntakesPending(true)
    try {
      const results = await listIntakesFn({ data: { teamId: nextTeamId } })
      if (
        request === intakeRequest.current &&
        linkTypeRef.current === "intake" &&
        teamIdRef.current === nextTeamId
      ) {
        setIntakes(results)
      }
      return true
    } catch (cause) {
      if (
        request === intakeRequest.current &&
        linkTypeRef.current === "intake" &&
        teamIdRef.current === nextTeamId
      ) {
        setError(translateError(cause, t))
      }
      return false
    } finally {
      if (request === intakeRequest.current) setIntakesPending(false)
    }
  }

  async function loadAgentRuns(reset = false) {
    const request = ++agentRunRequest.current
    const cursor = reset ? null : agentRunCursor
    if (reset) {
      setAgentRuns([])
      setRunId("")
      setAgentRunCursor(null)
    }
    setError(null)
    setAgentRunsPending(true)
    try {
      const page = await listAgentRunsFn({
        data: { cursor: cursor ?? undefined, limit: 50 },
      })
      if (
        request === agentRunRequest.current &&
        linkTypeRef.current === "agent_run"
      ) {
        setAgentRuns((current) =>
          reset ? page.items : [...current, ...page.items],
        )
        setAgentRunCursor(page.nextCursor)
      }
    } catch (cause) {
      if (
        request === agentRunRequest.current &&
        linkTypeRef.current === "agent_run"
      ) {
        setError(translateError(cause, t))
      }
    } finally {
      if (request === agentRunRequest.current) setAgentRunsPending(false)
    }
  }

  async function loadActivityEvents(reset = false) {
    const request = ++activityEventRequest.current
    const cursor = reset ? null : activityEventCursor
    if (reset) {
      setActivityEvents([])
      setActivityEventId("")
      setActivityEventCursor(null)
    }
    setError(null)
    setActivityEventsPending(true)
    try {
      const page = await listActivityEventLinkOptionsFn({
        data: { cursor: cursor ?? undefined, limit: 50 },
      })
      if (
        request === activityEventRequest.current &&
        linkTypeRef.current === "activity_event"
      ) {
        setActivityEvents((current) =>
          reset ? page.items : [...current, ...page.items],
        )
        setActivityEventCursor(page.nextCursor)
      }
    } catch (cause) {
      if (
        request === activityEventRequest.current &&
        linkTypeRef.current === "activity_event"
      ) {
        setError(translateError(cause, t))
      }
    } finally {
      if (request === activityEventRequest.current) {
        setActivityEventsPending(false)
      }
    }
  }

  function clearSelection(nextType: ArtifactLinkTargetType | null) {
    issueSearchRequest.current += 1
    milestoneRequest.current += 1
    intakeRequest.current += 1
    agentRunRequest.current += 1
    activityEventRequest.current += 1
    setLinkType(nextType)
    setProjectId("")
    setInitiativeId("")
    setTeamId("")
    setIntakeId("")
    setIssueId("")
    setMilestoneId("")
    setRunId("")
    setUrl("")
    setLabel("")
    setIssueQuery("")
    setIssues([])
    setIntakes([])
    setAgentRuns([])
    setAgentRunCursor(null)
    setActivityEvents([])
    setActivityEventId("")
    setActivityEventCursor(null)
    setIntakesPending(false)
    setAgentRunsPending(false)
    setActivityEventsPending(false)
    setMilestonesPending(false)
    setSearchPending(false)
    setMilestones([])
    setError(null)
  }

  function selectLinkType(value: ArtifactLinkTargetType) {
    clearSelection(value)
    if (value === "agent_run") void loadAgentRuns(true)
    if (value === "activity_event") void loadActivityEvents(true)
  }

  function resetForm() {
    clearSelection(null)
  }

  const target = ((): ArtifactLinkInput["target"] | undefined => {
    switch (linkType) {
      case "project":
        return projectId ? { id: projectId, type: "project" } : undefined
      case "initiative":
        return initiativeId
          ? { id: initiativeId, type: "initiative" }
          : undefined
      case "issue":
        return issueId ? { id: issueId, type: "issue" } : undefined
      case "milestone":
        return milestoneId ? { id: milestoneId, type: "milestone" } : undefined
      case "intake":
        return intakes.some(
          (intake) => intake.id === intakeId && intake.teamId === teamId,
        )
          ? { id: intakeId, type: "intake" }
          : undefined
      case "agent_run":
        return agentRuns.some((run) => run.id === runId)
          ? { id: runId, type: "agent_run" }
          : undefined
      case "activity_event":
        return activityEvents.some((event) => event.id === activityEventId)
          ? { id: activityEventId, type: "activity_event" }
          : undefined
      case "url":
        return url.trim() ? { label, type: "url", url } : undefined
      default:
        return undefined
    }
  })()

  async function addLink() {
    if (!target) return
    setPending(true)
    setError(null)
    try {
      await linkArtifactFn({ data: { artifactId, target } })
      await onChanged()
      setAdding(false)
      resetForm()
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  async function removeLink(linkId: string) {
    setPending(true)
    setPendingLinkId(linkId)
    setError(null)
    try {
      await unlinkArtifactFn({ data: { artifactId, linkId } })
      await onChanged()
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
      setPendingLinkId(null)
    }
  }

  const errorNode = error ? (
    <p className="text-xs text-destructive" role="alert">
      {error}
    </p>
  ) : null

  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      data-testid="artifact-links"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-medium">{t("artifacts.linksTab")}</h2>
        <Button
          disabled={pending}
          onClick={() => {
            resetForm()
            setAdding(true)
          }}
          size="sm"
          variant="outline"
        >
          {t("artifacts.links.add")}
        </Button>
      </div>

      {adding ? (
        <Card size="sm">
          <CardContent>
            <form
              className="flex min-w-0 flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                void addLink()
              }}
            >
              <div className="flex flex-col gap-1">
                <Label htmlFor="artifact-link-type">
                  {t("artifacts.links.target")}
                </Label>
                <OptionPicker
                  aria-label={t("artifacts.links.target")}
                  disabled={pending}
                  id="artifact-link-type"
                  onSelect={(value) => {
                    if (!isLinkType(value)) return false
                    selectLinkType(value)
                    return true
                  }}
                  options={typeOptions}
                  placeholder={t("artifacts.links.add")}
                  value={linkType}
                />
              </div>

              {linkType === "project" ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="artifact-link-project">
                    {t("artifacts.links.target")}
                  </Label>
                  <OptionPicker
                    aria-label={t("artifacts.links.target")}
                    disabled={pending}
                    emptyText={t("picker.noResults")}
                    id="artifact-link-project"
                    onSelect={(value) => {
                      setProjectId(value)
                      return true
                    }}
                    options={projectOptions}
                    placeholder={t("artifacts.links.target")}
                    value={projectId || null}
                  />
                </div>
              ) : null}

              {linkType === "initiative" ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="artifact-link-initiative">
                    {t("artifacts.links.target")}
                  </Label>
                  <OptionPicker
                    aria-label={t("artifacts.links.target")}
                    disabled={pending}
                    emptyText={t("picker.noResults")}
                    id="artifact-link-initiative"
                    onSelect={(value) => {
                      setInitiativeId(value)
                      return true
                    }}
                    options={initiativeOptions}
                    placeholder={t("artifacts.links.target")}
                    value={initiativeId || null}
                  />
                </div>
              ) : null}

              {linkType === "issue" ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="artifact-link-issue-search">
                    {t("artifacts.search")}
                  </Label>
                  <Input
                    autoComplete="off"
                    disabled={pending}
                    id="artifact-link-issue-search"
                    onChange={(event) => {
                      const query = event.currentTarget.value
                      setIssueQuery(query)
                      void searchIssue(query)
                    }}
                    placeholder={t("artifacts.search")}
                    value={issueQuery}
                  />
                  {searchPending ? (
                    <span aria-busy="true" className="sr-only" role="status">
                      {t("artifacts.search")}
                    </span>
                  ) : null}
                  <OptionPicker
                    aria-label={t("artifacts.links.target")}
                    disabled={pending || searchPending}
                    emptyText={t("picker.noResults")}
                    onSelect={(value) => {
                      setIssueId(value)
                      return true
                    }}
                    options={issueOptions}
                    placeholder={t("artifacts.links.target")}
                    value={issueId || null}
                  />
                </div>
              ) : null}

              {linkType === "milestone" ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="artifact-link-milestone-project">
                      {t("artifacts.links.target")}
                    </Label>
                    <OptionPicker
                      aria-label={t("artifacts.links.target")}
                      disabled={pending || milestonesPending}
                      emptyText={t("picker.noResults")}
                      id="artifact-link-milestone-project"
                      onSelect={loadMilestones}
                      options={projectOptions}
                      placeholder={t("artifacts.links.target")}
                      value={projectId || null}
                    />
                  </div>
                  {projectId ? (
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="artifact-link-milestone">
                        {t("artifacts.links.target")}
                      </Label>
                      <OptionPicker
                        aria-label={t("artifacts.links.target")}
                        disabled={pending || milestonesPending}
                        emptyText={t("picker.noResults")}
                        id="artifact-link-milestone"
                        onSelect={(value) => {
                          setMilestoneId(value)
                          return true
                        }}
                        options={milestoneOptions}
                        pending={milestonesPending}
                        placeholder={t("artifacts.links.target")}
                        value={milestoneId || null}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {linkType === "intake" ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="artifact-link-intake-team">
                      {t("artifacts.links.team")}
                    </Label>
                    <OptionPicker
                      aria-label={t("artifacts.links.team")}
                      disabled={pending || intakesPending}
                      emptyText={t("picker.noResults")}
                      id="artifact-link-intake-team"
                      onSelect={loadIntakes}
                      options={teamOptions}
                      placeholder={t("artifacts.links.team")}
                      value={teamId || null}
                    />
                    {intakesPending ? (
                      <span aria-busy="true" className="sr-only" role="status">
                        {t("artifacts.links.loadingIntakes")}
                      </span>
                    ) : null}
                  </div>
                  {teamId ? (
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="artifact-link-intake">
                        {t("artifacts.links.type.intake")}
                      </Label>
                      <OptionPicker
                        aria-label={t("artifacts.links.type.intake")}
                        disabled={pending || intakesPending}
                        emptyText={t("picker.noResults")}
                        id="artifact-link-intake"
                        onSelect={(value) => {
                          setIntakeId(value)
                          return true
                        }}
                        options={intakeOptions}
                        pending={intakesPending}
                        placeholder={t("artifacts.links.type.intake")}
                        value={intakeId || null}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              {linkType === "agent_run" ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="artifact-link-agent-run">
                    {t("artifacts.links.type.agent_run")}
                  </Label>
                  <OptionPicker
                    aria-label={t("artifacts.links.type.agent_run")}
                    disabled={pending || agentRunsPending}
                    emptyText={t("picker.noResults")}
                    id="artifact-link-agent-run"
                    onSelect={(value) => {
                      setRunId(value)
                      return true
                    }}
                    options={agentRunOptions}
                    pending={agentRunsPending}
                    placeholder={t("artifacts.links.type.agent_run")}
                    value={runId || null}
                  />
                  {agentRunsPending ? (
                    <span aria-busy="true" className="sr-only" role="status">
                      {t("artifacts.links.loadingRuns")}
                    </span>
                  ) : null}
                  {agentRunCursor ? (
                    <Button
                      disabled={pending || agentRunsPending}
                      onClick={() => void loadAgentRuns()}
                      type="button"
                      variant="ghost"
                    >
                      {t("artifacts.links.loadMoreRuns")}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {linkType === "activity_event" ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="artifact-link-activity-event">
                    {t("artifacts.links.type.activity_event")}
                  </Label>
                  <OptionPicker
                    aria-label={t("artifacts.links.type.activity_event")}
                    disabled={pending || activityEventsPending}
                    emptyText={t("picker.noResults")}
                    id="artifact-link-activity-event"
                    onSelect={(value) => {
                      setActivityEventId(value)
                      return true
                    }}
                    options={activityEventOptions}
                    pending={activityEventsPending}
                    placeholder={t("artifacts.links.type.activity_event")}
                    value={activityEventId || null}
                  />
                  {activityEventsPending ? (
                    <span aria-busy="true" className="sr-only" role="status">
                      {t("artifacts.links.loadingActivityEvents")}
                    </span>
                  ) : null}
                  {activityEventCursor ? (
                    <Button
                      disabled={pending || activityEventsPending}
                      onClick={() => void loadActivityEvents()}
                      type="button"
                      variant="ghost"
                    >
                      {t("artifacts.links.loadMoreActivityEvents")}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              {linkType === "url" ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="artifact-link-url">
                      {t("artifacts.links.url")}
                    </Label>
                    <Input
                      autoComplete="url"
                      disabled={pending}
                      id="artifact-link-url"
                      onChange={(event) => setUrl(event.currentTarget.value)}
                      placeholder={t("artifacts.links.url")}
                      required
                      type="text"
                      value={url}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="artifact-link-label">
                      {t("artifacts.links.label")}
                    </Label>
                    <Input
                      disabled={pending}
                      id="artifact-link-label"
                      onChange={(event) => setLabel(event.currentTarget.value)}
                      placeholder={t("artifacts.links.label")}
                      value={label}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t("artifacts.links.redactedNote")}
                  </p>
                </div>
              ) : null}

              {errorNode}
              <div className="flex flex-wrap items-center gap-2">
                <Button disabled={pending || !target} type="submit">
                  {t("artifacts.links.add")}
                </Button>
                <Button
                  disabled={pending}
                  onClick={() => {
                    setAdding(false)
                    resetForm()
                  }}
                  type="button"
                  variant="ghost"
                >
                  {t("composer.cancel")}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {!adding ? errorNode : null}

      {links.length > 0 ? (
        <ul className="flex flex-col divide-y divide-border">
          {links.map((link) => (
            <li
              className="flex min-w-0 flex-wrap items-center gap-2 py-2"
              key={link.id}
            >
              <Chip className="max-w-28" variant="project">
                {isLinkType(link.targetType)
                  ? t(artifactLinkTypeKey(link.targetType))
                  : link.targetType}
              </Chip>
              <div className="min-w-0 flex-1 truncate text-xs">
                {link.missing ? (
                  <span className="text-muted-foreground">
                    {t("artifacts.links.missing")}
                  </span>
                ) : link.targetType === "url" && link.url ? (
                  <a
                    className="text-primary underline underline-offset-2"
                    href={link.url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {link.title}
                  </a>
                ) : (
                  <ArtifactLinkDestination link={link} />
                )}
              </div>
              <IconButton
                aria-busy={pendingLinkId === link.id ? "true" : undefined}
                disabled={pending}
                label={t("artifacts.links.remove")}
                onClick={() => void removeLink(link.id)}
                size="icon-sm"
                variant="destructive"
              >
                <XIcon />
              </IconButton>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          {t("artifacts.links.empty")}
        </p>
      )}
    </section>
  )
}

export { ArtifactLinks }
