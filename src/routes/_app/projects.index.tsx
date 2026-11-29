import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import * as React from "react"
import { toast } from "sonner"
import {
  DatePicker,
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { formatDueDate } from "@/components/app/issue-row"
import {
  AgentBadge,
  MemberAvatar,
  memberPickerChoice,
} from "@/components/app/member-identity"
import { PageHeader } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { ProgressSparkline } from "@/components/app/progress-sparkline"
import { ProjectActionsMenu } from "@/components/app/project-actions-menu"
import { ProjectHealthBadge } from "@/components/app/project-health-badge"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { VirtualList } from "@/components/app/virtual-list"
import { Button } from "@/components/ui/button"
import { Chip } from "@/components/ui/chip"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from "@/components/ui/empty"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { ProgressRing } from "@/components/ui/progress-ring"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { todayIsoDate } from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssuePriority,
  isIssuePriority,
  issuePriorities,
  priorityKey,
} from "@/lib/issue-fields"
import { markdownToPlainText } from "@/lib/markdown"
import {
  type ProgressSeries,
  projectProgressSeriesBatchMax,
} from "@/lib/progress-fields"
import {
  isClosedProjectStatus,
  isProjectStatus,
  isProjectTargetDate,
  type ProjectStatus,
  projectStatuses,
  statusKey,
} from "@/lib/project-fields"
import { canAdministerWorkspace } from "@/lib/roles"
import { markWritten } from "@/lib/router-data-cache"
import { cn } from "@/lib/utils"
import {
  createProjectFn,
  listMembersFn,
  listProjectsFn,
  projectProgressSeriesBatchFn,
  restoreProjectFn,
} from "@/server/fns"
import FolderIcon from "~icons/tabler/folder"
import PlusIcon from "~icons/tabler/plus"

type ProjectsSearch = {
  /** DJA-292: completed and canceled projects are hidden unless this is set. */
  archived?: boolean
  /** The trash view: only `deletedAt` projects, no other filter. */
  deleted?: boolean
  initiative?: string
  team?: string
}

function searchParam(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function projectsSearch(input: ProjectsSearch): ProjectsSearch {
  // The trash is its own view: no initiative, team or archived filter
  // alongside it, and leaving it always returns to the plain list.
  if (input.deleted) return { deleted: true }
  return {
    ...(input.archived ? { archived: true } : {}),
    ...(input.initiative ? { initiative: input.initiative } : {}),
    ...(input.team ? { team: input.team } : {}),
  }
}

/** Tabs come from the list rows. An initiative with no linked project is absent. */
function initiativesFromProjects(
  projects: readonly {
    id: string
    initiativeId: string | null
    initiativeName: string | null
  }[],
) {
  const byId = new Map<
    string,
    { id: string; name: string; projectIds: string[] }
  >()
  for (const project of projects) {
    const initiativeId = project.initiativeId
    const initiativeName = project.initiativeName
    if (!initiativeId || !initiativeName) continue
    const existing = byId.get(initiativeId)
    if (existing) {
      existing.projectIds.push(project.id)
      continue
    }
    byId.set(initiativeId, {
      id: initiativeId,
      name: initiativeName,
      projectIds: [project.id],
    })
  }
  return [...byId.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  )
}

function progressByProject(
  batch: Awaited<ReturnType<typeof projectProgressSeriesBatchFn>>,
): Record<string, ProgressSeries> {
  const progress: Record<string, ProgressSeries> = {}
  for (const [id, series] of batch) progress[id] = series
  return progress
}

const allTab = "all"

const appRoute = getRouteApi("/_app")

function completion(completed: number, total: number) {
  if (total <= 0) return 0
  return Math.min(100, Math.round((completed / total) * 100))
}

/**
 * Ring color follows the stored status, not how many linked issues are done.
 * A past target date is overdue only while the project is still open.
 */
function ringTone(
  status: ProjectStatus,
  targetDate: string | null,
  today: string,
): "done" | "overdue" | "progress" {
  if (status === "completed") return "done"
  if (
    !isClosedProjectStatus(status) &&
    targetDate !== null &&
    isProjectTargetDate(targetDate) &&
    targetDate < today
  ) {
    return "overdue"
  }
  return "progress"
}

export const Route = createFileRoute("/_app/projects/")({
  component: ProjectsPage,
  // A lead saved on the detail invalidates this match; the default
  // background reload clears the flag before the fetch settles and can leave
  // the row on the previous "—". Blocking waits for the loader. The preload
  // window stays at its default so a click reuses the hover's fetch.
  loader: {
    staleReloadMode: "blocking",
    handler: async ({
      deps,
    }: {
      deps: { deleted: boolean; includeArchived: boolean }
    }) => {
      // The trash reads `deletedAt` rows only; every other view fetches with
      // `includeArchived`, hides archived rows client-side and counts them
      // for the toggle. The search params stay loader deps so a client
      // navigation re-runs the read.
      const [projects, members] = await Promise.all([
        deps.deleted
          ? listProjectsFn({ data: { deleted: true } })
          : listProjectsFn({ data: { includeArchived: true } }),
        listMembersFn(),
      ])
      // One batch is a page. Past the command ceiling the rest of the list
      // keeps the ring and the live count, without a series.
      const pageIds = projects
        .slice(0, projectProgressSeriesBatchMax)
        .map((project) => project.id)
      const progress =
        pageIds.length === 0
          ? {}
          : progressByProject(
              await projectProgressSeriesBatchFn({
                data: { projectIds: pageIds },
              }),
            )
      return {
        initiatives: initiativesFromProjects(projects),
        members,
        progress,
        projects,
      }
    },
  },
  loaderDeps: ({ search }): { deleted: boolean; includeArchived: boolean } => ({
    deleted: search.deleted === true,
    includeArchived: search.archived === true,
  }),
  validateSearch: (search: Record<string, unknown>): ProjectsSearch =>
    projectsSearch({
      archived: search.archived === true || search.archived === "true",
      deleted: search.deleted === true || search.deleted === "true",
      initiative: searchParam(search.initiative),
      team: searchParam(search.team),
    }),
})

function ProjectsPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { formatDateTime, t } = useI18n()
  const today = todayIsoDate()
  // An `?initiative=` that is not a tab (deleted, without projects, junk)
  // reads as "all": otherwise no trigger is selected and the tablist loses
  // its only tab stop.
  const selectedInitiative = data.initiatives.find(
    (item) => item.id === search.initiative,
  )
  const activeTab = selectedInitiative?.id ?? allTab
  const teams =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? context.shell.teams
      : []
  const canManage =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? canAdministerWorkspace(context.shell.role)
      : false
  // A `?team=` that is not a workspace team reads as no filter, same as an
  // initiative that is not a tab: the full list stays and no chip appears.
  const selectedTeam = teams.find((item) => item.id === search.team)
  // The initiative tab and the team chip scope the list; the trash is its
  // own view (`?deleted`) with no other filter, and archived projects
  // (completed, canceled or `archivedAt`, DJA-292) are hidden unless
  // `?archived` is set. Search and direct links still reach them.
  const deletedMode = search.deleted === true
  const scopedProjects = React.useMemo(() => {
    if (deletedMode) return data.projects
    let projects = data.projects
    if (selectedInitiative) {
      const ids = new Set(selectedInitiative.projectIds)
      projects = projects.filter((project) => ids.has(project.id))
    }
    if (selectedTeam) {
      projects = projects.filter(
        (project) => project.primaryTeamId === selectedTeam.id,
      )
    }
    return projects
  }, [data.projects, deletedMode, selectedInitiative, selectedTeam])
  const showArchived = search.archived === true
  const isHiddenProject = (project: {
    archivedAt: Date | null
    status: string
  }) => isClosedProjectStatus(project.status) || project.archivedAt !== null
  const archivedCount = scopedProjects.filter(isHiddenProject).length
  const visibleProjects = deletedMode
    ? scopedProjects
    : showArchived
      ? scopedProjects
      : scopedProjects.filter((project) => !isHiddenProject(project))
  const toggleArchived = () => {
    void navigate({
      search: projectsSearch({
        archived: !showArchived,
        initiative: search.initiative,
        team: search.team,
      }),
      to: "/projects",
    })
  }
  const toggleTrash = () => {
    void navigate({
      search: projectsSearch({ deleted: !deletedMode }),
      to: "/projects",
    })
  }
  const emptyMessage = () => {
    if (archivedCount > 0 && !showArchived) {
      return "projects.emptyActive" as const
    }
    if (selectedTeam && selectedInitiative) {
      return "projects.emptyFilters" as const
    }
    if (selectedTeam) return "projects.emptyTeam" as const
    return "projects.emptyFilter" as const
  }
  const teamChip = selectedTeam
    ? { label: `${selectedTeam.key} · ${selectedTeam.name}` }
    : null

  const [restorePendingId, setRestorePendingId] = React.useState<string | null>(
    null,
  )

  async function restoreProject(projectId: string) {
    setRestorePendingId(projectId)
    try {
      await restoreProjectFn({ data: { projectId } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      toast.error(translateError(cause, t))
    } finally {
      setRestorePendingId(null)
    }
  }

  const [showCreate, setShowCreate] = React.useState(false)
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [status, setStatus] = React.useState<ProjectStatus>("planned")
  const [priority, setPriority] = React.useState<IssuePriority>("none")
  const [primaryTeamId, setPrimaryTeamId] = React.useState("")
  const [leadUserId, setLeadUserId] = React.useState("")
  const [targetDate, setTargetDate] = React.useState("")
  const [creating, setCreating] = React.useState(false)
  const [createError, setCreateError] = React.useState<string | null>(null)

  const statusOptions: PickerChoice[] = projectStatuses.map((value) => ({
    label: t(statusKey(value)),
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

  function resetCreate() {
    setName("")
    setDescription("")
    setStatus("planned")
    setPriority("none")
    setPrimaryTeamId("")
    setLeadUserId("")
    setTargetDate("")
    setCreateError(null)
    setShowCreate(false)
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    // DatePicker applies through its own form; React bubbles that submit
    // through the popover portal to this form.
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      setCreateError(t("errors.project.nameRequired"))
      return
    }

    setCreating(true)
    setCreateError(null)

    try {
      const created = await createProjectFn({
        data: {
          description: description.trim() || undefined,
          leadUserId: leadUserId || null,
          name: trimmedName,
          primaryTeamId: primaryTeamId || null,
          priority,
          status,
          targetDate: targetDate || null,
        },
      })
      resetCreate()
      // The list is the active match: invalidating it before leaving marks it
      // stale, so going back reloads it with the new project. `markWritten`
      // after a navigation ran too early here: React Router caches the match
      // being left only once the navigation commits, after `navigate` resolves.
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { projectId: created.id },
        to: "/projects/$projectId",
      })
      markWritten(router)
    } catch (error) {
      setCreateError(translateError(error, t))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div
      className="flex min-h-full min-w-0 flex-col"
      data-testid="projects-index"
    >
      <PageHeader
        textActions={
          <Button
            className="text-muted-foreground"
            id="new-project-button"
            size="default"
            type="button"
            variant="ghost"
            onClick={() => setShowCreate(!showCreate)}
          >
            <PlusIcon data-icon="inline-start" />
            {t("projects.create")}
          </Button>
        }
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full max-sm:[&_[data-slot=page-header-actions]]:min-w-0 max-sm:[&_[data-slot=page-header-actions]]:shrink"
        crumbs={[{ label: t("projects.title") }]}
        tabs={
          <Tabs
            value={deletedMode ? "trash" : activeTab}
            onValueChange={(value) => {
              if (value === "trash") {
                toggleTrash()
                return
              }
              if (!deletedMode && value === activeTab) return
              void navigate({
                search: projectsSearch({
                  archived: search.archived,
                  initiative: value === allTab ? undefined : String(value),
                  team: search.team,
                }),
                to: "/projects",
              })
            }}
          >
            <TabsList aria-label={t("projects.tabsAria")}>
              <TabsTrigger data-testid="projects-tab-all" value={allTab}>
                {t("projects.allTab")}
              </TabsTrigger>
              {/* The initiative filter does not apply inside the trash view. */}
              {deletedMode
                ? null
                : data.initiatives.map((initiative) => (
                    <TabsTrigger
                      key={initiative.id}
                      data-testid={`projects-tab-${initiative.id}`}
                      value={initiative.id}
                    >
                      {initiative.name}
                    </TabsTrigger>
                  ))}
              <TabsTrigger data-testid="projects-trash-tab" value="trash">
                {t("issues.trash")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />

      {showCreate ? (
        <form
          className="border-b border-border bg-muted/20 p-4 md:px-6 md:py-5"
          onKeyDown={(event) => {
            // The lead search lives in the form: Enter would submit it.
            if (event.key !== "Enter") return
            const target = event.target
            if (
              target instanceof HTMLInputElement &&
              target.dataset.slot === "picker-search"
            ) {
              event.preventDefault()
            }
          }}
          onSubmit={handleCreate}
        >
          <FieldGroup className="mx-auto max-w-2xl">
            <h2 className="text-xs/relaxed font-medium text-foreground">
              {t("projects.create")}
            </h2>
            <Field>
              <FieldLabel htmlFor="create-project-name">
                {t("projects.name")}
              </FieldLabel>
              <Input
                autoFocus
                id="create-project-name"
                maxLength={80}
                name="name"
                placeholder={t("projects.namePlaceholder")}
                required
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
              />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="create-project-status">
                  {t("projects.status")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("projects.status")}
                  id="create-project-status"
                  options={statusOptions}
                  placeholder={t("projects.status")}
                  value={status}
                  variant="outline"
                  onSelect={(value) => {
                    if (!isProjectStatus(value)) return false
                    setStatus(value)
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="create-project-team">
                  {t("projects.primaryTeam")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("projects.primaryTeam")}
                  id="create-project-team"
                  options={teamOptions}
                  placeholder={t("project.noPrimaryTeam")}
                  value={primaryTeamId}
                  variant="outline"
                  onSelect={(value) => {
                    setPrimaryTeamId(value)
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="create-project-lead">
                  {t("projects.lead")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("projects.lead")}
                  id="create-project-lead"
                  options={leadOptions}
                  selected={memberPickerChoice(
                    data.members.find((member) => member.id === leadUserId),
                  )}
                  placeholder={t("project.noLead")}
                  searchPlaceholder={t("picker.search")}
                  value={leadUserId}
                  variant="outline"
                  onSelect={(value) => {
                    setLeadUserId(value)
                    return true
                  }}
                />
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="create-project-priority">
                  {t("projects.priority")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("projects.priority")}
                  id="create-project-priority"
                  options={priorityOptions}
                  placeholder={t("priority.none")}
                  value={priority}
                  variant="outline"
                  onSelect={(value) => {
                    if (!isIssuePriority(value)) return false
                    setPriority(value)
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="create-project-target-date">
                  {t("projects.targetDate")}
                </FieldLabel>
                <DatePicker
                  aria-label={t("projects.targetDate")}
                  fieldLabel={t("projects.targetDate")}
                  fieldTestId="create-project-target-date-input"
                  id="create-project-target-date"
                  placeholder={t("project.noTargetDate")}
                  value={targetDate || null}
                  variant="outline"
                  onApply={(value) => {
                    setTargetDate(value ?? "")
                    return true
                  }}
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="create-project-description">
                {t("project.description")}
              </FieldLabel>
              <Textarea
                className="resize-y"
                id="create-project-description"
                name="description"
                placeholder={t("project.descriptionPlaceholder")}
                value={description}
                onChange={(e) => setDescription(e.currentTarget.value)}
              />
            </Field>
            {createError ? (
              <p className="text-xs/relaxed text-destructive" role="alert">
                {createError}
              </p>
            ) : null}
            <div className="flex items-center gap-2 pt-1">
              <Button disabled={creating} size="default" type="submit">
                {t("projects.create")}
              </Button>
              <Button
                size="default"
                type="button"
                variant="ghost"
                onClick={resetCreate}
              >
                {t("project.cancel")}
              </Button>
            </div>
          </FieldGroup>
        </form>
      ) : null}

      {teamChip ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-1 border-b border-border px-3 py-1.5 md:px-4"
          data-testid="projects-team-filter"
        >
          <Chip
            removeLabel={t("projects.removeTeamFilter")}
            variant="filter"
            onRemove={() => {
              void navigate({
                search: projectsSearch({
                  archived: search.archived,
                  initiative: search.initiative,
                  team: undefined,
                }),
                to: "/projects",
              })
            }}
          >
            <span>{t("projects.primaryTeam")}</span>
            <span>{t("issues.filter.is")}</span>
            <span className="max-w-48 truncate text-foreground">
              {teamChip.label}
            </span>
          </Chip>
        </div>
      ) : null}

      {data.projects.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderIcon />
            </EmptyMedia>
            <EmptyDescription>{t("projects.empty")}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button type="button" onClick={() => setShowCreate(true)}>
              <PlusIcon data-icon="inline-start" />
              {t("projects.create")}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          {visibleProjects.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyDescription>
                  {deletedMode ? t("issues.emptyTrash") : t(emptyMessage())}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            // Rows divide only from the row before them (the header carries
            // its own edge): the virtual list's spacers would otherwise take
            // `divide-y`'s place and double the edge above the archived
            // toggle. The 13th track is the actions gutter: the ⋯ menu in
            // the live list, the restore button in the trash.
            <div className="min-w-0">
              <div className="hidden items-center gap-2 border-b border-border px-4 py-2 text-xs font-medium tracking-wider text-muted-foreground uppercase md:grid md:grid-cols-[repeat(12,minmax(0,1fr))_5rem]">
                <div className="col-span-2">{t("projects.name")}</div>
                <div className="col-span-2">{t("projects.status")}</div>
                <div className="col-span-2">{t("project.health")}</div>
                <div className="col-span-1 truncate">
                  {t("projects.priority")}
                </div>
                <div className="col-span-1">{t("projects.primaryTeam")}</div>
                <div className="col-span-1">{t("projects.lead")}</div>
                <div className="col-span-1">{t("projects.targetDate")}</div>
                <div className="col-span-2 text-right">
                  {t("projects.progress")}
                </div>
                <div />
              </div>
              <VirtualList
                estimateSize={41}
                items={visibleProjects}
                keyOf={(row) => row.id}
                renderItem={(row, index) => {
                  const rowStatus = isProjectStatus(row.status)
                    ? row.status
                    : "planned"
                  const rowPriority: IssuePriority = isIssuePriority(
                    row.priority,
                  )
                    ? row.priority
                    : "none"
                  const percent = completion(
                    row.completedIssues,
                    row.totalIssues,
                  )
                  const plainDescription = markdownToPlainText(
                    row.description ?? "",
                    240,
                  )
                  const targetLabel = row.targetDate
                    ? formatDueDate(row.targetDate, formatDateTime, {
                        variant: "short",
                      })
                    : "—"
                  return (
                    <div
                      className={cn(
                        "flex h-10 min-w-0 items-center gap-2 overflow-hidden border-border px-3 hover:bg-muted/30 md:grid md:grid-cols-[repeat(12,minmax(0,1fr))_5rem] md:gap-2 md:px-4",
                        index > 0 && "border-t",
                      )}
                      data-project-row=""
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2 md:col-span-2">
                        <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                        <Link
                          className="min-w-0 truncate text-xs/relaxed font-medium text-foreground hover:underline"
                          params={{ projectId: row.id }}
                          to="/projects/$projectId"
                        >
                          {row.name}
                        </Link>
                        {plainDescription ? (
                          <span className="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground md:inline">
                            {plainDescription}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 md:col-span-2">
                        <ProgressRing
                          tone={ringTone(rowStatus, row.targetDate, today)}
                          value={percent}
                        />
                        {/* In the status slot, not beside the name: the name
                            column is too narrow to tell rows apart otherwise. */}
                        {row.archivedAt !== null ? (
                          <Chip variant="label">
                            {t("project.archivedBadge")}
                          </Chip>
                        ) : (
                          <Chip variant="project">
                            {t(statusKey(rowStatus))}
                          </Chip>
                        )}
                      </div>
                      <div className="col-span-2 hidden items-center md:flex">
                        <ProjectHealthBadge
                          lastUpdateAt={row.lastUpdateAt}
                          state={row.healthState}
                        />
                      </div>
                      <div
                        className="flex shrink-0 items-center md:col-span-1"
                        data-priority={rowPriority}
                        data-testid="project-priority"
                      >
                        <span
                          aria-label={t(priorityKey(rowPriority))}
                          className="inline-flex"
                          role="img"
                          title={t(priorityKey(rowPriority))}
                        >
                          <PriorityIcon priority={rowPriority} />
                        </span>
                      </div>
                      <div className="col-span-1 hidden truncate text-xs text-muted-foreground md:block">
                        {row.primaryTeamKey ?? "—"}
                      </div>
                      <div className="flex shrink-0 items-center md:col-span-1">
                        {row.leadName ? (
                          <span title={row.leadName}>
                            <MemberAvatar
                              decorative={false}
                              member={{
                                id: row.leadUserId,
                                name: row.leadName,
                                kind: row.leadKind,
                                image: row.leadImage,
                              }}
                            />
                            <AgentBadge member={{ kind: row.leadKind }} />
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            —
                          </span>
                        )}
                      </div>
                      <div className="col-span-1 hidden truncate text-xs text-muted-foreground md:block">
                        {targetLabel}
                      </div>
                      <div className="col-span-2 hidden min-w-0 items-center justify-end text-xs text-muted-foreground md:flex">
                        <ProgressSparkline
                          completed={row.completedIssues}
                          points={data.progress[row.id]?.points ?? []}
                          total={row.totalIssues}
                        />
                      </div>
                      <div className="flex shrink-0 items-center justify-end md:col-span-1">
                        {deletedMode ? (
                          canManage ? (
                            <Button
                              data-testid="project-restore-row"
                              disabled={restorePendingId === row.id}
                              size="sm"
                              type="button"
                              variant="ghost"
                              onClick={() => void restoreProject(row.id)}
                            >
                              {restorePendingId === row.id
                                ? t("issues.restoring")
                                : t("issues.restore")}
                            </Button>
                          ) : null
                        ) : (
                          <ProjectActionsMenu
                            align="start"
                            archived={row.archivedAt !== null}
                            canManage={canManage}
                            name={row.name}
                            projectId={row.id}
                          />
                        )}
                      </div>
                    </div>
                  )
                }}
              />
            </div>
          )}
          {!deletedMode && archivedCount > 0 ? (
            <div className="flex justify-center border-t border-border px-4 py-2">
              <Button
                className="text-muted-foreground"
                data-testid="projects-archived-toggle"
                type="button"
                variant="ghost"
                onClick={toggleArchived}
              >
                {showArchived
                  ? t("projects.hideArchived")
                  : t("projects.showArchived", { count: archivedCount })}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
