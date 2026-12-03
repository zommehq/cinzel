import {
  createFileRoute,
  getRouteApi,
  Link,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import * as React from "react"
import { toast } from "sonner"
import { ArtifactCreateDialog } from "@/components/app/artifact-create-dialog"
import {
  ArtifactList,
  type ArtifactSummary,
} from "@/components/app/artifact-list"
import { AttachmentPanel } from "@/components/app/attachment-panel"
import { CollabDescription } from "@/components/app/collab-description"
import { CycleBurnup } from "@/components/app/cycle-burnup"
import { IconButton } from "@/components/app/icon-button"
import {
  DatePicker,
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { IssueMeta, type IssueRowModel } from "@/components/app/issue-row"
import { LivePresence } from "@/components/app/live-presence"
import {
  AgentBadge,
  MemberAvatar,
  memberPickerChoice,
} from "@/components/app/member-identity"
import { PageHeader } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { ProjectActionsMenu } from "@/components/app/project-actions-menu"
import { ProjectActivityFeed } from "@/components/app/project-activity-feed"
import { ProjectHealthBadge } from "@/components/app/project-health-badge"
import { ProjectMilestones } from "@/components/app/project-milestones"
import {
  ProjectUpdateCard,
  ProjectUpdateFeed,
} from "@/components/app/project-update-card"
import { ProjectUpdateComposer } from "@/components/app/project-update-composer"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { StatusIcon } from "@/components/app/status-icon"
import {
  createLiveTextState,
  useLivePage,
} from "@/components/app/use-live-page"
import { VirtualList } from "@/components/app/virtual-list"
import { WeeklyProjectUpdatePanel } from "@/components/app/weekly-project-update"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Chip, ChipLabel } from "@/components/ui/chip"
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { ProgressRing } from "@/components/ui/progress-ring"
import { RichEditor } from "@/components/ui/rich-editor"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { loadCollabEnabled } from "@/lib/collab-config"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssuePriority,
  type IssueStatus,
  isIssuePriority,
  isIssueStatus,
  issuePriorities,
  priorityKey,
} from "@/lib/issue-fields"
import { projectPageRelevance } from "@/lib/live-relevance"
import {
  isMilestoneStatus,
  statusKey as milestoneStatusKey,
} from "@/lib/milestone-fields"
import {
  isClosedProjectStatus,
  isProjectStatus,
  projectStatuses,
  statusKey as projectStatusKey,
} from "@/lib/project-fields"
import { canAdministerWorkspace, canWriteWorkspace } from "@/lib/roles"
import { cn } from "@/lib/utils"
import { isRecordNotFoundError } from "@/lib/workspace-redirect"
import {
  getInitiativeFn,
  getLiveCursorFn,
  getProjectFn,
  linkInitiativeProjectFn,
  listArtifactsFn,
  listInitiativesFn,
  listIssuesFn,
  listMembersFn,
  listMilestonesFn,
  listProjectActivityFn,
  listProjectIssuesFn,
  listProjectUpdatesFn,
  locateRecordInOtherWorkspacesFn,
  pendingWeeklyProjectUpdateFn,
  projectProgressSeriesFn,
  restoreProjectFn,
  setIssueProjectFn,
  unarchiveProjectFn,
  unlinkInitiativeProjectFn,
  updateProjectFn,
} from "@/server/fns"
import CompassIcon from "~icons/tabler/compass"
import FileTextIcon from "~icons/tabler/file-text"
import FolderIcon from "~icons/tabler/folder"
import PlusIcon from "~icons/tabler/plus"
import UnlinkIcon from "~icons/tabler/unlink"
import XIcon from "~icons/tabler/x"

const projectTabs = ["overview", "activity", "issues", "documents"] as const
type ProjectTab = (typeof projectTabs)[number]

type ProjectSearch = {
  milestone?: string
  tab?: ProjectTab
}

type ProjectArtifactPage = Awaited<ReturnType<typeof listArtifactsFn>>
type ProjectArtifactCursor = NonNullable<ProjectArtifactPage["nextCursor"]>

function projectSearch(search: Record<string, unknown>): ProjectSearch {
  const parsed: ProjectSearch = {}
  const raw = search.milestone
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value === "string") {
    const milestone = value.split(",")[0]?.trim() ?? ""
    if (milestone && milestone.length <= 64) parsed.milestone = milestone
  }
  // A decision link can open a tab by name; an unknown value falls back to
  // the default overview, never to an arbitrary string.
  const rawTab = search.tab
  const tabValue = Array.isArray(rawTab) ? rawTab[0] : rawTab
  if (isProjectTab(tabValue)) parsed.tab = tabValue
  return parsed
}

function isProjectTab(value: unknown): value is ProjectTab {
  return (projectTabs as readonly unknown[]).includes(value)
}

function formatTargetDate(value: string | null, locale: string, empty: string) {
  if (!value) return empty
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return value
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  )
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(date)
}

const appRoute = getRouteApi("/_app")

/** Which editor a project save belongs to; `text` is the name/description pair. */
type SaveField =
  | "lead"
  | "primaryTeam"
  | "priority"
  | "startDate"
  | "status"
  | "targetDate"
  | "text"

export const Route = createFileRoute("/_app/projects/$projectId")({
  component: ProjectDetailPage,
  loader: async ({ params }) => {
    const { cursor: liveCursor } = await getLiveCursorFn()
    let project: Awaited<ReturnType<typeof getProjectFn>>
    try {
      project = await getProjectFn({ data: { projectId: params.projectId } })
    } catch (error) {
      // The project may have moved with its team to another workspace
      // (DJA-640): look the id up in the user's other workspaces and
      // redirect to the new home. Any other outcome keeps today's error.
      const located = isRecordNotFoundError(error)
        ? await locateRecordInOtherWorkspacesFn({
            data: { id: params.projectId, recordType: "project" },
          })
        : null
      if (located?.slug) {
        throw redirect({
          href: `/${located.slug}/projects/${params.projectId}`,
        })
      }
      throw error
    }
    // A trashed project resolves only through `getProject`: the progress
    // series read refuses it (the scope is live projects), so the loader
    // substitutes an empty series and keeps the rest of the detail's reads
    // (they accept a trashed project) for the read-only banner view.
    const trashed = project.deletedAt !== null
    const [
      linkedIssues,
      allIssues,
      members,
      updates,
      milestones,
      initiatives,
      progressSeries,
      activity,
      artifacts,
      pendingWeekly,
      collabEnabled,
    ] = await Promise.all([
      listProjectIssuesFn({ data: { projectId: params.projectId } }),
      listIssuesFn({ data: {} }),
      listMembersFn(),
      listProjectUpdatesFn({ data: { projectId: params.projectId } }),
      listMilestonesFn({ data: { projectId: params.projectId } }),
      listInitiativesFn(),
      trashed
        ? Promise.resolve({ points: [], successRate: null, truncated: false })
        : projectProgressSeriesFn({
            data: { projectId: params.projectId },
          }).catch(async (error: unknown) => {
            if (
              !(error instanceof Error) ||
              error.message !== "errors.project.notFound"
            )
              throw error
            // Trash can commit after getProject but before the live-only
            // series read. Re-read once through the same scoped detail API;
            // only a confirmed trash state can substitute the empty series.
            // A completed restore gets one fresh series read, without another
            // recovery if it or the project read fails.
            const latest = await getProjectFn({
              data: { projectId: params.projectId },
            })
            project = latest
            if (latest.deletedAt === null)
              return projectProgressSeriesFn({
                data: { projectId: params.projectId },
              })
            return { points: [], successRate: null, truncated: false }
          }),
      listProjectActivityFn({ data: { projectId: params.projectId } }),
      listArtifactsFn({ data: { limit: 50, projectId: params.projectId } }),
      pendingWeeklyProjectUpdateFn({ data: { projectId: params.projectId } }),
      loadCollabEnabled(),
    ])
    // The initiative list does not carry project ids. A project belongs to
    // at most one initiative, so the detail that includes this project is it.
    const details = await Promise.all(
      initiatives.map((item) =>
        getInitiativeFn({ data: { initiativeId: item.id } }),
      ),
    )
    const linked = details.find((detail) =>
      detail.projects.some((row) => row.id === params.projectId),
    )
    return {
      liveCursor,
      activity,
      artifacts,
      allIssues,
      collabEnabled,
      initiatives,
      linkedInitiativeId: linked?.id ?? null,
      linkedIssues,
      members,
      milestones,
      pendingWeekly,
      progressSeries,
      project,
      updates,
    }
  },
  remountDeps: ({ params }) => params.projectId,
  validateSearch: (search: Record<string, unknown>): ProjectSearch =>
    projectSearch(search),
})

function ProjectEmpty({
  action,
  title,
}: {
  action?: React.ReactNode
  title: string
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileTextIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  )
}

function ProjectDetailPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { locale, t } = useI18n()
  const project = data.project
  const { presence, liveVersion } = useLivePage({
    scope: { type: "project", id: project.id },
    initialCursor: data.liveCursor,
    isRelevant: projectPageRelevance({
      projectId: project.id,
      issueIds: data.linkedIssues.map((row) => row.id),
      artifactIds: data.artifacts.items.map((row) => row.id),
    }),
  })
  const nameInput = React.useRef<HTMLTextAreaElement>(null)

  const [name, setName] = React.useState(project.name)
  const [description, setDescription] = React.useState(
    project.description ?? "",
  )
  const [descriptionConflict, setDescriptionConflict] = React.useState(false)
  const [descriptionRemoteChanged, setDescriptionRemoteChanged] =
    React.useState(false)
  const [descriptionActionPending, setDescriptionActionPending] =
    React.useState(false)
  const [saving, setSaving] = React.useState(false)
  // One error slot per editor, so a failed lead write shows in the lead
  // picker only and a rejected name never appears inside a picker panel.
  // `text` covers name and description, announced by the alert under the
  // panel; the pickers announce their own slot inside their panel.
  const [saveErrors, setSaveErrors] = React.useState<
    Partial<Record<SaveField, string>>
  >({})
  const saveError = (field: SaveField) => saveErrors[field] ?? null
  const setSaveError = React.useCallback(
    (field: SaveField, message: string | null) =>
      setSaveErrors((current) => {
        const next = { ...current }
        if (message === null) delete next[field]
        else next[field] = message
        return next
      }),
    [],
  )
  const [saveSuccess, setSaveSuccess] = React.useState<string | null>(null)
  const [linkError, setLinkError] = React.useState<string | null>(null)
  const [linking, setLinking] = React.useState(false)
  const [composerOpen, setComposerOpen] = React.useState(false)
  const [tab, setTab] = React.useState<ProjectTab>(
    search.milestone ? "issues" : (search.tab ?? "overview"),
  )
  const [artifactDialogOpen, setArtifactDialogOpen] = React.useState(false)
  const [extraArtifacts, setExtraArtifacts] = React.useState<ArtifactSummary[]>(
    [],
  )
  const [artifactCursor, setArtifactCursor] =
    React.useState<ProjectArtifactCursor | null>(data.artifacts.nextCursor)
  const [artifactLoadingMore, setArtifactLoadingMore] = React.useState(false)
  const [artifactError, setArtifactError] = React.useState<string | null>(null)
  const artifactPageEpoch = React.useRef(0)
  const projectArtifacts = [...data.artifacts.items, ...extraArtifacts]
  // A fresh first page (reload, invalidate) drops every extra page.
  const firstPage = React.useRef(data.artifacts)
  React.useEffect(() => {
    if (firstPage.current === data.artifacts) return
    firstPage.current = data.artifacts
    artifactPageEpoch.current += 1
    setExtraArtifacts([])
    setArtifactCursor(data.artifacts.nextCursor)
    setArtifactError(null)
    setArtifactLoadingMore(false)
  }, [data.artifacts])

  async function loadMoreArtifacts() {
    const cursor = artifactCursor
    if (!cursor || artifactLoadingMore) return
    const requestEpoch = artifactPageEpoch.current
    setArtifactLoadingMore(true)
    setArtifactError(null)
    try {
      const page = await listArtifactsFn({
        data: { cursor, limit: 50, projectId: project.id },
      })
      if (requestEpoch !== artifactPageEpoch.current) return
      setExtraArtifacts((items) => [...items, ...page.items])
      setArtifactCursor(page.nextCursor)
    } catch (cause) {
      if (requestEpoch === artifactPageEpoch.current) {
        setArtifactError(translateError(cause, t))
      }
    } finally {
      if (requestEpoch === artifactPageEpoch.current) {
        setArtifactLoadingMore(false)
      }
    }
  }
  const milestoneParam = search.milestone ?? ""
  React.useEffect(() => {
    if (milestoneParam) setTab("issues")
  }, [milestoneParam])
  // A decision link on another screen can deep-link a tab; follow the
  // parameter when it changes, without fighting a manual tab click
  // (the parameter does not move on a manual switch).
  const tabParam = search.tab ?? ""
  React.useEffect(() => {
    // The milestone filter keeps its existing precedence over the tab.
    if (milestoneParam) return
    if (isProjectTab(tabParam)) setTab(tabParam)
  }, [milestoneParam, tabParam])
  const [initiativeError, setInitiativeError] = React.useState<string | null>(
    null,
  )
  const [initiativePending, setInitiativePending] = React.useState(false)

  const saveQueue = React.useRef<Promise<void>>(Promise.resolve())
  const pendingSaves = React.useRef(0)

  // Follow the server only when its value changes (after a save/invalidate),
  // so typing is never overwritten by a reload of the same value.
  const nameState = React.useRef(createLiveTextState(project.name))
  const serverDescription = React.useRef(project.description ?? "")
  const descriptionBaseHash = React.useRef(project.descriptionHash)
  const freshDescription = React.useRef<{
    description: string
    hash: string | null
    staleDescription: string
    staleHash: string
  } | null>(null)
  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  React.useEffect(() => {
    const nextName = project.name
    const nextDescription = project.description ?? ""
    const remoteName = nameState.current.receive(
      nextName,
      document.activeElement === nameInput.current,
    )
    if (remoteName !== undefined) setName(remoteName)
    const fresh = freshDescription.current
    if (fresh) {
      if (
        nextDescription === fresh.description &&
        (fresh.hash === null || project.descriptionHash === fresh.hash)
      ) {
        freshDescription.current = null
      } else if (
        nextDescription === fresh.staleDescription &&
        project.descriptionHash === fresh.staleHash
      ) {
        return
      } else {
        freshDescription.current = null
      }
    }
    if (
      nextDescription === serverDescription.current &&
      project.descriptionHash === descriptionBaseHash.current
    ) {
      return
    }
    const draftDirty = description.trim() !== serverDescription.current
    if (draftDirty) {
      setDescriptionRemoteChanged(true)
      return
    }
    serverDescription.current = nextDescription
    descriptionBaseHash.current = project.descriptionHash
    setDescription(nextDescription)
    setDescriptionRemoteChanged(false)
    setDescriptionConflict(false)
  }, [description, project.description, project.descriptionHash, project.name])

  const teams =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? context.shell.teams
      : []

  const unlinkedIssues = data.allIssues.filter(
    (issue) => issue.projectId === null,
  )

  // The filter only counts while the milestone still exists; deleting the
  // filtering milestone drops back to the whole list.
  const activeMilestoneFilter =
    search.milestone &&
    data.milestones.some((row) => row.id === search.milestone)
      ? search.milestone
      : null

  // Colour follows the status, not the count: a project still in progress
  // with every issue done keeps the progress tone.
  const progressTone = project.status === "completed" ? "done" : "progress"

  const visibleIssues = activeMilestoneFilter
    ? data.linkedIssues.filter(
        (issue) => issue.milestoneId === activeMilestoneFilter,
      )
    : data.linkedIssues

  const memberList = React.useMemo(() => {
    const seen = new Set<string>()
    const rows: { id: string; name: string }[] = []
    if (project.leadUserId && project.leadName) {
      seen.add(project.leadUserId)
      rows.push({ id: project.leadUserId, name: project.leadName })
    }
    for (const issue of data.linkedIssues) {
      if (!issue.assigneeUserId || !issue.assigneeName) continue
      if (seen.has(issue.assigneeUserId)) continue
      seen.add(issue.assigneeUserId)
      rows.push({ id: issue.assigneeUserId, name: issue.assigneeName })
    }
    return rows
  }, [project.leadUserId, project.leadName, data.linkedIssues])

  const progressPercent =
    project.totalIssues === 0
      ? 0
      : Math.round((project.completedIssues / project.totalIssues) * 100)

  const statusChipLabel = isProjectStatus(project.status)
    ? t(projectStatusKey(project.status))
    : project.status

  const projectPriority: IssuePriority = isIssuePriority(project.priority)
    ? project.priority
    : "none"

  const dateChipLabel = (() => {
    const start = formatTargetDate(project.startDate, locale, "")
    const target = formatTargetDate(project.targetDate, locale, "")
    if (start && target) return t("project.dateRange", { start, target })
    if (start) return start
    if (target) return target
    return t("project.noTargetDate")
  })()

  const initiativeOptions: PickerChoice[] = [
    { label: t("project.noInitiative"), muted: true, value: "" },
    ...data.initiatives.map((item) => ({
      icon: <CompassIcon />,
      label: item.name,
      value: item.id,
    })),
  ]

  function openMilestone(_milestoneId: string) {
    setTab("issues")
  }

  function clearMilestoneFilter() {
    void navigate({
      params: { projectId: project.id },
      search: {},
      to: "/projects/$projectId",
    })
  }

  // The sidebar pickers: each a list of choices over the same `saveProject`
  // write, the "none" choice first where the field is optional.
  const statusOptions: PickerChoice[] = projectStatuses.map((value) => ({
    label: t(projectStatusKey(value)),
    value,
  }))
  const priorityOptions: PickerChoice[] = issuePriorities.map((value) => ({
    icon: <PriorityIcon priority={value} />,
    label: t(priorityKey(value)),
    muted: value === "none",
    value,
  }))
  const teamOptions: PickerChoice[] = [
    { label: t("project.noPrimaryTeam"), muted: true, value: "" },
    ...teams.map((team) => ({
      icon: <TeamGlyph team={team} />,
      label: `${team.key} · ${team.name}`,
      value: team.id,
    })),
  ]
  const leadOptions: PickerChoice[] = [
    { label: t("project.noLead"), muted: true, value: "" },
    ...data.members
      .filter((member) => !(member.kind === "agent" && member.banned))
      .map((member) => memberPickerChoice(member)),
  ]
  const linkOptions: PickerChoice[] = unlinkedIssues.map((issue) => ({
    label: `${issue.key} · ${issue.title}`,
    value: issue.id,
  }))
  // Server trims; the editor can end in blank lines.
  const descriptionDirty = description.trim() !== serverDescription.current
  // Trash/archive lifecycle. The server refuses every write on a trashed
  // row, so the read-only state is a fieldset, not a web of flags.
  const canManage =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? canAdministerWorkspace(context.shell.role)
      : false
  const trashed = project.deletedAt !== null
  React.useEffect(() => {
    if (trashed) {
      setComposerOpen(false)
      setArtifactDialogOpen(false)
    }
  }, [trashed])
  const archived = project.archivedAt !== null && !trashed
  const [restorePending, setRestorePending] = React.useState(false)
  const [unarchivePending, setUnarchivePending] = React.useState(false)

  async function restoreProject() {
    setRestorePending(true)
    try {
      await restoreProjectFn({ data: { projectId: project.id } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      toast.error(translateError(cause, t))
    } finally {
      setRestorePending(false)
    }
  }

  async function unarchiveProject() {
    setUnarchivePending(true)
    try {
      await unarchiveProjectFn({ data: { projectId: project.id } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      toast.error(translateError(cause, t))
    } finally {
      setUnarchivePending(false)
    }
  }
  // Closed projects take no updates (`postProjectUpdate` refuses them too),
  // and neither does a trashed one.
  const updatesClosed = isClosedProjectStatus(project.status) || trashed
  // Generation is a workspace write: a viewer reads the pending banner but
  // gets no generate button (the command refuses the write anyway).
  const canGenerateWeekly =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? canWriteWorkspace(context.shell.role)
      : false

  /**
   * Queued write; resolves to whether this save succeeded (the pickers keep
   * their panel open on `false`). `field` names the editor the outcome
   * belongs to.
   */
  function saveProject(
    field: SaveField,
    updates: {
      description?: string
      leadUserId?: string | null
      name?: string
      primaryTeamId?: string | null
      priority?: string
      startDate?: string | null
      status?: string
      targetDate?: string | null
    },
  ): Promise<boolean> {
    if (trashed) return Promise.resolve(false)
    const projectId = project.id
    pendingSaves.current += 1
    setSaving(true)
    const save = async () => {
      setSaveError(field, null)
      setSaveSuccess(null)
      try {
        await updateProjectFn({
          data: {
            projectId,
            ...updates,
            ...(updates.description !== undefined
              ? { expectedDescriptionHash: descriptionBaseHash.current }
              : {}),
          },
        })
        if (!mounted.current) return false
        if (updates.description !== undefined) {
          serverDescription.current = updates.description.trim()
          freshDescription.current = {
            description: updates.description.trim(),
            hash: null,
            staleDescription: project.description ?? "",
            staleHash: project.descriptionHash,
          }
          setDescriptionConflict(false)
          setDescriptionRemoteChanged(false)
        }
        await router.invalidate({ sync: true })
        if (!mounted.current) return false
        setSaveSuccess(t("project.saveSuccess"))
        return true
      } catch (error) {
        if (!mounted.current) return false
        if (
          error instanceof Error &&
          error.message === "errors.common.staleContent"
        ) {
          setDescriptionConflict(true)
        }
        setSaveError(field, translateError(error, t))
        return false
      } finally {
        pendingSaves.current -= 1
        if (pendingSaves.current === 0 && mounted.current) setSaving(false)
      }
    }
    const next = saveQueue.current.then(save, save)
    saveQueue.current = next.then(() => undefined)
    return next
  }

  async function reloadDescription() {
    if (saving || descriptionActionPending) return
    setDescriptionActionPending(true)
    try {
      const latest = await getProjectFn({ data: { projectId: project.id } })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.description ?? "",
        hash: latest.descriptionHash,
        staleDescription: project.description ?? "",
        staleHash: project.descriptionHash,
      }
      serverDescription.current = latest.description ?? ""
      descriptionBaseHash.current = latest.descriptionHash
      setDescription(latest.description ?? "")
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      setSaveError("text", null)
    } catch (error) {
      if (!mounted.current) return
      setSaveError("text", translateError(error, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  async function saveDescriptionAnyway() {
    if (saving || descriptionActionPending) return
    setDescriptionActionPending(true)
    const draft = description
    try {
      const latest = await getProjectFn({ data: { projectId: project.id } })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.description ?? "",
        hash: latest.descriptionHash,
        staleDescription: project.description ?? "",
        staleHash: project.descriptionHash,
      }
      serverDescription.current = latest.description ?? ""
      descriptionBaseHash.current = latest.descriptionHash
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      if (!mounted.current) return
      await saveProject("text", { description: draft })
    } catch (error) {
      if (!mounted.current) return
      setSaveError("text", translateError(error, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  async function handleLinkIssue(issueId: string): Promise<boolean> {
    setLinkError(null)
    setLinking(true)
    try {
      await setIssueProjectFn({ data: { issueId, projectId: project.id } })
      await router.invalidate({ sync: true })
      return true
    } catch (error) {
      setLinkError(translateError(error, t))
      return false
    } finally {
      setLinking(false)
    }
  }

  async function handleInitiative(nextId: string): Promise<boolean> {
    const current = data.linkedInitiativeId
    if ((current ?? "") === nextId) return true
    const projectId = project.id
    setInitiativeError(null)
    setInitiativePending(true)
    // A project belongs to one initiative, so a swap unlinks first. When the
    // link then fails the unlink has already been written: reload so the
    // picker shows the empty state instead of the initiative that is gone.
    let unlinked = false
    try {
      if (current) {
        await unlinkInitiativeProjectFn({
          data: { initiativeId: current, projectId },
        })
        unlinked = true
      }
      if (nextId) {
        await linkInitiativeProjectFn({
          data: { initiativeId: nextId, projectId },
        })
      }
      await router.invalidate({ sync: true })
      return true
    } catch (error) {
      if (unlinked) await router.invalidate({ sync: true })
      setInitiativeError(translateError(error, t))
      return false
    } finally {
      setInitiativePending(false)
    }
  }

  async function handleUnlinkIssue(issueId: string) {
    setLinkError(null)
    try {
      await setIssueProjectFn({ data: { issueId, projectId: null } })
      await router.invalidate({ sync: true })
    } catch (error) {
      setLinkError(translateError(error, t))
    }
  }

  const newDocumentButton = (
    <Button type="button" onClick={() => setArtifactDialogOpen(true)}>
      <PlusIcon data-icon="inline-start" />
      {t("artifacts.new")}
    </Button>
  )

  // The normal description flow (S1b): the editor, the dirty-draft actions
  // and the conflict alert. Under the flag it is the CollabDescription
  // fallback, so save, cancel and conflict resolution exist only when
  // collaborative mode is not live (CIN-89 S3); autosave is the hub's
  // checkpoint there. Archived projects follow the S2 hub contract (the
  // room opens read-only), so the fallback editor stays read-only too.
  const normalDescription = (
    <>
      <div className="mt-3">
        <RichEditor
          aria-label={t("project.description")}
          disabled={
            trashed ||
            (data.collabEnabled && archived) ||
            saving ||
            descriptionActionPending
          }
          placeholder={t("project.descriptionPlaceholder")}
          testId="project-description"
          value={description}
          variant="document"
          onChange={setDescription}
        />
      </div>
      {descriptionDirty ? (
        <div className="mt-2 flex gap-2">
          <Button
            disabled={saving || descriptionActionPending}
            size="sm"
            type="button"
            onClick={() => {
              void saveProject("text", { description })
            }}
          >
            {t("project.save")}
          </Button>
          <Button
            disabled={saving || descriptionActionPending}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => {
              setDescription(project.description ?? "")
              serverDescription.current = project.description ?? ""
              descriptionBaseHash.current = project.descriptionHash
              freshDescription.current = null
              setDescriptionRemoteChanged(false)
              setDescriptionConflict(false)
              setSaveError("text", null)
            }}
          >
            {t("project.cancel")}
          </Button>
        </div>
      ) : null}
      {descriptionRemoteChanged || descriptionConflict ? (
        <Alert className="mt-2">
          <AlertDescription>
            {descriptionConflict
              ? t("common.descriptionConflict")
              : t("common.descriptionChangedWhileEditing")}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                disabled={saving || descriptionActionPending}
                size="sm"
                type="button"
                variant="outline"
                onClick={() => void reloadDescription()}
              >
                {t("common.reloadDescription")}
              </Button>
              {descriptionConflict ? (
                <Button
                  disabled={saving || descriptionActionPending}
                  size="sm"
                  type="button"
                  onClick={() => void saveDescriptionAnyway()}
                >
                  {t("common.saveDescriptionAnyway")}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  )

  return (
    <div
      className="flex min-h-full flex-col"
      data-project-detail=""
      data-saving={saving ? "true" : "false"}
    >
      <PageHeader
        presence={<LivePresence users={presence} />}
        favorite={{ kind: "project", targetId: project.id }}
        assistantContext={`project:${project.id}`}
        assistantTriggerTestId="project-ask-ai"
        actions={
          trashed ? undefined : (
            <ProjectActionsMenu
              archived={archived}
              canManage={canManage}
              name={project.name}
              projectId={project.id}
            />
          )
        }
        textActions={
          trashed ? undefined : (
            <>
              {updatesClosed ? (
                <span
                  className="text-xs/relaxed text-muted-foreground"
                  id="post-update-reason"
                >
                  {t("project.notExpected")}
                </span>
              ) : null}
              <Button
                aria-describedby={
                  updatesClosed ? "post-update-reason" : undefined
                }
                aria-haspopup="dialog"
                className="text-muted-foreground"
                disabled={updatesClosed}
                id="post-update-button"
                size="default"
                title={
                  updatesClosed
                    ? t("errors.projectUpdate.projectClosed")
                    : undefined
                }
                type="button"
                variant="ghost"
                onClick={() => setComposerOpen(true)}
              >
                {t("project.postUpdate")}
              </Button>
            </>
          )
        }
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full max-sm:[&_[data-slot=page-header-actions]]:min-w-0 max-sm:[&_[data-slot=page-header-actions]]:shrink"
        crumbs={[
          { href: "/projects", label: t("project.breadcrumb") },
          { label: project.name },
        ]}
        tabs={
          <Tabs
            value={tab}
            onValueChange={(value) => {
              if (!isProjectTab(value) || value === tab) return
              setTab(value)
            }}
          >
            <TabsList aria-label={t("project.tabsAria")}>
              {projectTabs.map((value) => (
                <TabsTrigger
                  key={value}
                  data-testid={`project-tab-${value}`}
                  value={value}
                >
                  {value === "documents"
                    ? t("artifacts.title")
                    : t(`project.tab.${value}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />

      <ProjectUpdateComposer
        open={composerOpen && !trashed}
        projectId={project.id}
        onOpenChange={setComposerOpen}
        onPosted={async () => {
          setComposerOpen(false)
          await router.invalidate({ sync: true })
        }}
      />

      {trashed ? (
        <div
          className="border-border border-b bg-muted/20 px-4 py-3 md:px-6"
          data-testid="project-trash-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs/relaxed">{t("project.trashedBanner")}</p>
            {canManage ? (
              <Button
                data-testid="project-restore"
                disabled={restorePending}
                onClick={() => void restoreProject()}
                size="sm"
                type="button"
              >
                {restorePending ? t("issues.restoring") : t("issues.restore")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
      {archived ? (
        <div
          className="border-border border-b bg-muted/20 px-4 py-3 md:px-6"
          data-testid="project-archived-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs/relaxed">{t("project.archivedBanner")}</p>
            {canManage ? (
              <Button
                data-testid="project-unarchive"
                disabled={unarchivePending}
                onClick={() => void unarchiveProject()}
                size="sm"
                type="button"
              >
                {t("issues.unarchive")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <fieldset
        className="m-0 flex min-w-0 flex-1 flex-col border-0 p-0 lg:flex-row"
        disabled={trashed}
      >
        <aside
          key={String(trashed)}
          className="border-b border-border px-4 py-4 lg:order-last lg:w-[320px] lg:shrink-0 lg:border-b-0 lg:border-l lg:py-6"
        >
          <h2 className="mb-3 text-sm font-medium">
            {t("project.properties")}
          </h2>
          <div className="flex flex-col gap-1 text-xs/relaxed">
            <span id="project-status-label">{t("project.status")}</span>
            <OptionPicker
              align="end"
              aria-label={t("picker.status")}
              data-testid="project-status"
              disabled={saving}
              error={saveError("status")}
              id="project-status"
              options={statusOptions}
              pending={saving}
              placeholder={t("project.status")}
              value={project.status}
              onOpenChange={(open) => {
                if (open) setSaveError("status", null)
              }}
              onSelect={(status) =>
                isProjectStatus(status)
                  ? saveProject("status", { status })
                  : false
              }
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.priority")}</span>
            <OptionPicker
              align="end"
              aria-label={t("picker.priority")}
              data-testid="project-priority"
              disabled={saving}
              error={saveError("priority")}
              id="project-priority"
              options={priorityOptions}
              pending={saving}
              placeholder={t("priority.none")}
              value={projectPriority}
              onOpenChange={(open) => {
                if (open) setSaveError("priority", null)
              }}
              onSelect={(priority) => {
                if (!isIssuePriority(priority)) return false
                if (priority === projectPriority) return true
                return saveProject("priority", { priority })
              }}
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.health")}</span>
            <ProjectHealthBadge
              className="h-9 px-1.5 text-xs/relaxed"
              lastUpdateAt={project.lastUpdateAt}
              state={project.healthState}
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.primaryTeam")}</span>
            <OptionPicker
              align="end"
              aria-label={t("picker.primaryTeam")}
              data-testid="project-team"
              disabled={saving}
              error={saveError("primaryTeam")}
              id="project-team"
              options={teamOptions}
              pending={saving}
              placeholder={t("project.noPrimaryTeam")}
              value={project.primaryTeamId ?? ""}
              onOpenChange={(open) => {
                if (open) setSaveError("primaryTeam", null)
              }}
              onSelect={(teamId) =>
                saveProject("primaryTeam", { primaryTeamId: teamId || null })
              }
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.lead")}</span>
            <OptionPicker
              align="end"
              aria-label={t("picker.lead")}
              data-testid="project-lead"
              disabled={saving}
              error={saveError("lead")}
              id="project-lead"
              options={leadOptions}
              selected={memberPickerChoice(
                data.members.find((member) => member.id === project.leadUserId),
              )}
              pending={saving}
              placeholder={t("project.noLead")}
              searchPlaceholder={t("picker.search")}
              value={project.leadUserId ?? ""}
              onOpenChange={(open) => {
                if (open) setSaveError("lead", null)
              }}
              onSelect={(userId) =>
                saveProject("lead", { leadUserId: userId || null })
              }
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.startDate")}</span>
            <DatePicker
              align="end"
              aria-label={t("picker.startDate")}
              data-testid="project-start-date"
              disabled={saving}
              error={saveError("startDate")}
              fieldLabel={t("project.startDate")}
              fieldTestId="project-start-date-input"
              id="project-start-date"
              pending={saving}
              placeholder={t("project.noStartDate")}
              value={project.startDate ?? null}
              onApply={(startDate) =>
                startDate === (project.startDate ?? null)
                  ? true
                  : saveProject("startDate", { startDate })
              }
              onOpenChange={(open) => {
                if (open) setSaveError("startDate", null)
              }}
            />
          </div>

          <div className="mt-3 flex flex-col gap-1 text-xs/relaxed">
            <span>{t("project.targetDate")}</span>
            <DatePicker
              align="end"
              aria-label={t("picker.targetDate")}
              data-testid="project-target-date"
              disabled={saving}
              error={saveError("targetDate")}
              fieldLabel={t("project.targetDate")}
              fieldTestId="project-target-date-input"
              id="project-target-date"
              pending={saving}
              placeholder={t("project.noTargetDate")}
              value={project.targetDate ?? null}
              onApply={(targetDate) =>
                targetDate === (project.targetDate ?? null)
                  ? true
                  : saveProject("targetDate", { targetDate })
              }
              onOpenChange={(open) => {
                if (open) setSaveError("targetDate", null)
              }}
            />
          </div>

          {saveSuccess ? (
            <p className="mt-3 text-xs/relaxed text-status-done">
              {saveSuccess}
            </p>
          ) : null}
          {saveError("text") ? (
            <p className="mt-3 text-xs/relaxed text-destructive" role="alert">
              {saveError("text")}
            </p>
          ) : null}

          <ProjectMilestones
            milestones={data.milestones}
            projectId={project.id}
            onChanged={() => router.invalidate({ sync: true })}
            onOpen={openMilestone}
          />

          <div className="mt-6 border-t border-border pt-4">
            <h2 className="mb-2 text-sm font-medium">
              {t("project.initiative")}
            </h2>
            <OptionPicker
              align="end"
              aria-label={t("project.initiative")}
              data-testid="project-initiative"
              disabled={initiativePending}
              emptyText={t("initiatives.empty")}
              error={initiativeError}
              icon={<CompassIcon />}
              id="project-initiative"
              options={initiativeOptions}
              pending={initiativePending}
              placeholder={t("project.noInitiative")}
              searchPlaceholder={t("picker.search")}
              value={data.linkedInitiativeId ?? ""}
              onOpenChange={(open) => {
                if (open) setInitiativeError(null)
              }}
              onSelect={handleInitiative}
            />
          </div>

          <div
            className="mt-6 border-t border-border pt-4"
            data-testid="project-progress"
          >
            <h2 className="mb-2 text-sm font-medium">
              {t("project.progress")}
            </h2>
            <div className="flex min-w-0 items-start gap-2 text-xs/relaxed">
              <ProgressRing
                aria-label={t("project.progress")}
                className="mt-0.5 shrink-0"
                tone={progressTone}
                value={progressPercent}
              />
              <div className="min-w-0 flex-1">
                <p className="mb-2 tabular-nums">
                  {t("project.progressCount", {
                    done: project.completedIssues,
                    total: project.totalIssues,
                  })}
                </p>
                <CycleBurnup
                  patternId={project.id}
                  points={data.progressSeries.points}
                />
              </div>
            </div>
          </div>

          <div
            className="mt-6 border-t border-border pt-4"
            data-testid="project-members"
          >
            <h2 className="mb-2 text-sm font-medium">{t("project.members")}</h2>
            {memberList.length > 0 ? (
              <ul className="flex flex-col gap-1">
                {memberList.map((member) => (
                  <li
                    key={member.id}
                    className="flex h-9 items-center gap-2 text-xs/relaxed"
                  >
                    <MemberAvatar
                      decorative={false}
                      member={
                        data.members.find((row) => row.id === member.id) ??
                        member
                      }
                    />
                    <span className="truncate">{member.name}</span>
                    <AgentBadge
                      member={data.members.find((row) => row.id === member.id)}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs/relaxed text-muted-foreground">
                {t("project.noMembers")}
              </p>
            )}
          </div>
        </aside>

        <div className="min-w-0 flex-1 px-4 py-5 md:px-8 md:py-6">
          <div className="flex items-start gap-2">
            <FolderIcon
              className="mt-1.5 size-4 text-muted-foreground"
              data-testid="project-icon"
            />
            <Textarea
              aria-label={t("project.name")}
              className="field-sizing-content min-h-0 min-w-0 flex-1 resize-none rounded-md border border-transparent bg-transparent px-1 py-0.5 text-lg leading-snug font-semibold tracking-tight outline-none hover:border-border focus:border-border md:text-lg"
              disabled={saving}
              ref={nameInput}
              id="project-name"
              name="name"
              rows={1}
              value={name}
              onBlur={() => {
                const change = nameState.current.blur()
                setName(change.value)
                const trimmed = change.value.trim()
                if (!trimmed) {
                  nameState.current.reset(project.name)
                  setName(project.name)
                  setSaveError("text", t("errors.project.nameRequired"))
                  return
                }
                if (change.save !== undefined) {
                  nameState.current.edit(trimmed)
                  setName(trimmed)
                  void saveProject("text", { name: trimmed })
                }
              }}
              onChange={(event) => {
                nameState.current.edit(event.currentTarget.value)
                setName(event.currentTarget.value)
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  event.currentTarget.blur()
                }
                if (event.key === "Escape") {
                  nameState.current.reset(project.name)
                  setName(project.name)
                }
              }}
            />
          </div>

          {data.collabEnabled &&
          !trashed &&
          context.shell.authenticated &&
          !context.shell.needsWorkspace ? (
            <CollabDescription
              entity="project"
              entityId={project.id}
              fallback={normalDescription}
              readonly={archived}
              user={context.shell.user}
              value={description}
              onChange={setDescription}
            />
          ) : (
            normalDescription
          )}

          <div
            className="mt-4 flex flex-wrap items-center gap-1.5"
            data-testid="project-property-chips"
          >
            <Chip data-testid="project-status-chip" variant="project">
              <ProgressRing
                aria-label={t("project.progress")}
                tone={progressTone}
                value={progressPercent}
              />
              <ChipLabel>{statusChipLabel}</ChipLabel>
            </Chip>
            <Chip data-testid="project-priority-chip" variant="project">
              <PriorityIcon priority={projectPriority} />
              <ChipLabel>{t(priorityKey(projectPriority))}</ChipLabel>
            </Chip>
            <Chip data-testid="project-lead-chip" variant="project">
              {project.leadUserId && project.leadName ? (
                <>
                  <MemberAvatar
                    decorative={false}
                    member={{
                      id: project.leadUserId,
                      name: project.leadName,
                      kind: project.leadKind,
                      image: project.leadImage,
                    }}
                  />
                  <AgentBadge member={{ kind: project.leadKind }} />
                  <ChipLabel>{project.leadName}</ChipLabel>
                </>
              ) : (
                <ChipLabel>{t("project.noLead")}</ChipLabel>
              )}
            </Chip>
            <Chip
              data-testid="project-date-chip"
              title={dateChipLabel}
              variant="project"
            >
              <ChipLabel className="max-w-64">{dateChipLabel}</ChipLabel>
            </Chip>
            <Chip data-testid="project-team-chip" variant="project">
              <ChipLabel>
                {project.primaryTeamName ?? t("project.noPrimaryTeam")}
              </ChipLabel>
            </Chip>
          </div>

          {tab === "overview" ? (
            <>
              <section
                className="mt-8 border-t border-border pt-6"
                data-testid="project-milestones-overview"
              >
                <h2 className="mb-3 text-sm font-medium">
                  {t("project.milestones.overview")}
                </h2>
                {data.milestones.length > 0 ? (
                  <ul className="flex flex-col">
                    {data.milestones.map((milestone) => (
                      <li key={milestone.id}>
                        <Item
                          data-testid="milestone-overview-row"
                          render={
                            <Link
                              params={{ projectId: project.id }}
                              search={{ milestone: milestone.id }}
                              to="/projects/$projectId"
                              onClick={() => openMilestone(milestone.id)}
                            />
                          }
                          size="xs"
                        >
                          <ItemMedia className="text-muted-foreground uppercase">
                            {isMilestoneStatus(milestone.status)
                              ? t(milestoneStatusKey(milestone.status))
                              : milestone.status}
                          </ItemMedia>
                          <ItemContent className="min-w-0">
                            <ItemTitle className="min-w-0 max-w-full">
                              <span className="truncate">{milestone.name}</span>
                            </ItemTitle>
                          </ItemContent>
                          <ItemActions className="shrink-0 text-muted-foreground tabular-nums">
                            {t("project.progressCount", {
                              done: milestone.doneCount,
                              total: milestone.totalCount,
                            })}
                          </ItemActions>
                        </Item>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs/relaxed text-muted-foreground">
                    {t("project.milestones.empty")}
                  </p>
                )}
              </section>

              <section
                className="mt-8 border-t border-border pt-6"
                data-latest-update=""
              >
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h2 className="text-sm font-medium">
                    {t("project.latestUpdate")}
                  </h2>
                  <ProjectHealthBadge
                    lastUpdateAt={project.lastUpdateAt}
                    state={project.healthState}
                  />
                </div>
                {project.latestUpdate ? (
                  <ul className="flex flex-col">
                    <ProjectUpdateCard update={project.latestUpdate} />
                  </ul>
                ) : (
                  <p className="text-xs/relaxed text-muted-foreground">
                    {updatesClosed
                      ? t("project.notExpected")
                      : t("project.noUpdates")}
                  </p>
                )}
              </section>

              <section
                className="mt-8 border-t border-border pt-6"
                data-updates=""
              >
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-sm font-medium">
                    {t("project.updates")} ({data.updates.length})
                  </h2>
                </div>
                <div className="mb-3">
                  <WeeklyProjectUpdatePanel
                    canGenerate={canGenerateWeekly && !updatesClosed}
                    pending={data.pendingWeekly}
                    projectId={project.id}
                  />
                </div>
                <ProjectUpdateFeed updates={data.updates} />
              </section>
              {!trashed ? (
                <AttachmentPanel
                  liveVersion={liveVersion}
                  target={{ id: project.id, type: "project" }}
                  workspaceId={project.workspaceId}
                />
              ) : null}
            </>
          ) : null}

          {tab === "activity" ? (
            <section className="mt-8 min-w-0" data-testid="project-activity">
              <ProjectActivityFeed items={data.activity} />
            </section>
          ) : null}

          {tab === "issues" ? (
            <section className="mt-8 border-t border-border pt-6">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-medium">
                  {t("project.linkedIssues")} ({visibleIssues.length})
                </h2>
              </div>

              {activeMilestoneFilter ? (
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <p className="text-xs/relaxed text-muted-foreground">
                    {t("project.milestones.filtering", {
                      name:
                        data.milestones.find(
                          (row) => row.id === activeMilestoneFilter,
                        )?.name ?? "",
                    })}
                  </p>
                  <IconButton
                    label={t("project.milestones.clearFilter")}
                    onClick={clearMilestoneFilter}
                  >
                    <XIcon />
                  </IconButton>
                </div>
              ) : null}

              <OptionPicker
                key={String(trashed)}
                aria-label={t("project.linkIssue")}
                className="mb-4 sm:w-72"
                data-testid="link-issue-picker"
                disabled={linking}
                emptyText={t("project.noIssuesToLink")}
                error={linkError}
                icon={<PlusIcon />}
                id="link-issue-select"
                options={linkOptions}
                pending={linking}
                placeholder={t("project.linkIssue")}
                searchPlaceholder={t("picker.searchIssues")}
                value={null}
                onSelect={handleLinkIssue}
              />

              {linkError ? (
                <p
                  className="mb-3 text-xs/relaxed text-destructive"
                  role="alert"
                >
                  {linkError}
                </p>
              ) : null}

              {visibleIssues.length > 0 ? (
                // Rows divide only from a row before them: the virtual
                // list's spacers sit between the container border and the
                // rows, where `divide-y` would draw a doubled edge.
                <div className="rounded-md border border-border">
                  <VirtualList
                    estimateSize={53}
                    items={visibleIssues}
                    keyOf={(issue) => issue.id}
                    renderItem={(issue, index) => {
                      const priority: IssuePriority = isIssuePriority(
                        issue.priority,
                      )
                        ? issue.priority
                        : "none"
                      const status: IssueStatus = isIssueStatus(issue.status)
                        ? issue.status
                        : "todo"
                      // The project is implied by the section, so its chip is left out.
                      const meta: IssueRowModel = {
                        ...issue,
                        priority,
                        projectName: null,
                        status,
                      }
                      return (
                        <div
                          className={cn(
                            "flex items-center justify-between gap-2 border-border p-2.5 hover:bg-muted/20",
                            index > 0 && "border-t",
                          )}
                          data-slot="project-issue-row"
                        >
                          <div className="flex min-w-0 items-center gap-2 text-xs/relaxed">
                            <StatusIcon status={status} />
                            <PriorityIcon priority={priority} />
                            <Link
                              className="truncate font-medium text-foreground hover:underline"
                              params={{ issueId: issue.id }}
                              to="/issues/$issueId"
                            >
                              <span className="text-muted-foreground">
                                {issue.key}
                              </span>
                              <span className="ml-1.5">{issue.title}</span>
                            </Link>
                            <IssueMeta
                              className="hidden sm:flex"
                              issue={meta}
                            />
                          </div>
                          <IconButton
                            className="hover:text-destructive"
                            label={t("project.unlinkIssue")}
                            size="icon-sm"
                            onClick={() => void handleUnlinkIssue(issue.id)}
                          >
                            <UnlinkIcon />
                          </IconButton>
                        </div>
                      )
                    }}
                  />
                </div>
              ) : (
                <p className="py-4 text-center text-xs/relaxed text-muted-foreground">
                  {activeMilestoneFilter
                    ? t("project.milestones.noIssues")
                    : t("project.noIssuesLinked")}
                </p>
              )}
            </section>
          ) : null}
          {tab === "documents" ? (
            <section
              className="mt-8 min-w-0 border-t border-border pt-6"
              data-testid="project-documents"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium">{t("artifacts.title")}</h2>
                {projectArtifacts.length > 0 ? newDocumentButton : null}
              </div>
              {projectArtifacts.length === 0 ? (
                <ProjectEmpty
                  action={newDocumentButton}
                  title={t("artifacts.empty")}
                />
              ) : (
                <ArtifactList items={projectArtifacts} />
              )}
              {artifactError ? (
                <p
                  className="px-3 py-2 text-xs/relaxed text-destructive"
                  role="alert"
                >
                  {artifactError}
                </p>
              ) : null}
              {artifactCursor ? (
                <div className="flex justify-center px-3 py-3">
                  <Button
                    disabled={artifactLoadingMore}
                    type="button"
                    variant="outline"
                    onClick={() => void loadMoreArtifacts()}
                  >
                    {t("artifacts.loadMore")}
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </fieldset>
      <ArtifactCreateDialog
        link={{ id: project.id, type: "project" }}
        open={artifactDialogOpen && !trashed}
        onOpenChange={setArtifactDialogOpen}
      />
    </div>
  )
}
