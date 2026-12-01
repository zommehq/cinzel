import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import * as React from "react"
import {
  type IssueComposerDefaults,
  requestIssueComposer,
} from "@/components/app/app-shell"
import { cycleLabel } from "@/components/app/cycle-progress"
import { IconButton } from "@/components/app/icon-button"
import {
  defaultGrouping,
  IssueDisplayOptions,
  isListGrouping,
  type ListGrouping,
} from "@/components/app/issue-display-options"
import {
  ActiveFilterChips,
  countFilterValues,
  hasFilters,
  type IssueFilterOptions,
  IssueFilters,
} from "@/components/app/issue-filters"
import { IssueRow } from "@/components/app/issue-row"
import {
  groupRowCaps,
  IssueRowList,
  reservedListHeightPx,
  SSR_ROW_LIMIT,
} from "@/components/app/issue-row-list"
import { labelDotClass } from "@/components/app/label-colors"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { SaveViewDialog } from "@/components/app/save-view-dialog"
import { SelectionBar } from "@/components/app/selection-bar"
import { StatusIcon } from "@/components/app/status-icon"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import type { I18n } from "@/lib/i18n/context"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssueStatus,
  isIssuePriority,
  isIssueStatus,
  isLabelColor,
  issuePriorities,
  type LabelColor,
  nextIssueStatus,
  priorityKey,
  statusKey,
  statusOrder,
} from "@/lib/issue-fields"
import {
  assigneeMe,
  boardViewSearch,
  type IssueQuery,
  isNegated,
  parseIssueQuery,
  serializeIssueQuery,
  toggleNegation,
} from "@/lib/issue-query"
import { toIssueRow } from "@/lib/issue-row-model"
import { withoutSettingsSearch } from "@/lib/settings-sections"
import { isTypingTarget, pressedShortcut } from "@/lib/shortcuts"
import { isTeamColor, isTeamIcon } from "@/lib/team-fields"
import { useIssueLayoutTransition } from "@/lib/use-issue-layout-transition"
import { useSelection } from "@/lib/use-selection"
import { cn } from "@/lib/utils"
import {
  listIssuesFn,
  listLabelsFn,
  listMembersFn,
  listProjectsFn,
  restoreIssueFn,
  updateIssueStatusFn,
} from "@/server/fns"
import CalendarIcon from "~icons/tabler/calendar"
import ChevronRightIcon from "~icons/tabler/chevron-right"
import Columns2Icon from "~icons/tabler/columns-2"
import FolderIcon from "~icons/tabler/folder"
import PlusIcon from "~icons/tabler/plus"
import RotateCcwIcon from "~icons/tabler/rotate"
import TagIcon from "~icons/tabler/tag"
import Trash2Icon from "~icons/tabler/trash"
import CircleUserIcon from "~icons/tabler/user-circle"

const appRoute = getRouteApi("/_app")

/**
 * The search as the URL carries it: the flat strings of
 * `serializeIssueQuery` (`status=todo,done`, `assignee=me`). The router
 * serializes whatever `validateSearch` returns, so returning the parsed
 * `IssueQuery` would write JSON arrays into the URL; instead the validated
 * shape stays flat and `parseIssueQuery` runs where the query is consumed.
 */
type IssuesSearch = {
  [K in keyof IssueQuery]?: string
}

export const Route = createFileRoute("/_app/issues/")({
  component: IssuesPage,
  loader: async ({ deps }) => {
    const [issues, labels, members, projects] = await Promise.all([
      listIssuesFn({ data: parseIssueQuery(deps.search) }),
      listLabelsFn(),
      listMembersFn(),
      listProjectsFn({ data: { includeArchived: true } }),
    ])
    return {
      issues,
      labels,
      members,
      filterProjects: projects,
      projects: projects.filter((row) => row.archivedAt === null),
    }
  },
  // The settings modal's keys are not the page's: opening it must not
  // reload the page behind it.
  loaderDeps: ({ search }: { search: IssuesSearch }) => ({
    search: withoutSettingsSearch(search),
  }),
  validateSearch: (search: Record<string, unknown>): IssuesSearch =>
    serializeIssueQuery(parseIssueQuery(search)),
})

type LoadedIssue = Awaited<ReturnType<typeof listIssuesFn>>[number]

/**
 * The quick filters under the header, each a status set on the same query:
 * `active` is what is started or ready to start, `backlog` what is not, `all`
 * drops the status filter. A status filter that matches none of them (say
 * only `done`) selects no tab.
 */
const issueTabs = ["active", "backlog", "all"] as const
type IssueTab = (typeof issueTabs)[number]

const tabStatuses: Record<IssueTab, readonly IssueStatus[]> = {
  active: ["todo", "in_progress"],
  all: [],
  backlog: ["backlog"],
}

function isIssueTab(value: unknown): value is IssueTab {
  return (issueTabs as readonly unknown[]).includes(value)
}

function tabOf(query: IssueQuery): IssueTab | "" {
  // A negated status ("is not todo") is the opposite of any tab's set.
  if (isNegated(query, "status")) return ""
  const status = query.status ?? []
  const match = issueTabs.find((tab) => {
    const expected = tabStatuses[tab]
    return (
      expected.length === status.length &&
      expected.every((value) => status.includes(value))
    )
  })
  return match ?? ""
}

function withTab(query: IssueQuery, tab: IssueTab): IssueQuery {
  // The tab states the statuses positively, so a pending "is not" on the
  // dimension is dropped first (while the old values still make it active).
  const next: IssueQuery = isNegated(query, "status")
    ? toggleNegation(query, "status")
    : { ...query }
  if (tabStatuses[tab].length === 0) delete next.status
  else next.status = [...tabStatuses[tab]]
  return next
}

interface IssueGroup {
  /** What the group's `+` seeds the composer with. */
  composerDefaults: IssueComposerDefaults
  id: string
  items: LoadedIssue[]
  label: string
}

/** 16px mark of the dimension the list is grouped by. */
function GroupDimensionIcon({
  group,
  grouping,
}: {
  group: IssueGroup
  grouping: ListGrouping
}) {
  if (grouping === "status" && isIssueStatus(group.id)) {
    return <StatusIcon status={group.id} />
  }
  if (grouping === "priority" && isIssuePriority(group.id)) {
    return <PriorityIcon priority={group.id} />
  }
  if (grouping === "assignee") return <CircleUserIcon className="size-4" />
  if (grouping === "project") return <FolderIcon className="size-4" />
  if (grouping === "cycle") return <CalendarIcon className="size-4" />
  if (grouping === "label") {
    if (group.id !== "no-label") {
      let color: LabelColor = "gray"
      for (const item of group.items) {
        const found = item.labels.find((entry) => entry.id === group.id)
        if (found && isLabelColor(found.color)) {
          color = found.color
          break
        }
      }
      return (
        <span
          aria-hidden="true"
          className={cn("size-4 shrink-0 rounded-full", labelDotClass[color])}
        />
      )
    }
    return <TagIcon className="size-4" />
  }
  return null
}

/** The rows of the loader grouped by the active grouping. */
function buildGroups(
  rows: LoadedIssue[],
  teamId: string | undefined,
  grouping: ListGrouping,
  heading: string,
  t: I18n["t"],
): IssueGroup[] {
  const base: IssueComposerDefaults = teamId ? { teamId } : {}
  const tail = (
    id: string,
    label: string,
    items: LoadedIssue[],
    defaults: IssueComposerDefaults,
  ): IssueGroup[] =>
    items.length > 0
      ? [{ composerDefaults: { ...base, ...defaults }, id, items, label }]
      : []
  switch (grouping) {
    case "none":
      return tail("all", heading, rows, {})
    case "status":
      return statusOrder.flatMap((status) =>
        tail(
          status,
          t(statusKey(status)),
          rows.filter((row) => row.status === status),
          { status },
        ),
      )
    case "priority":
      return issuePriorities.flatMap((priority) =>
        tail(
          priority,
          t(priorityKey(priority)),
          rows.filter((row) => row.priority === priority),
          { priority },
        ),
      )
    case "assignee": {
      const byUser = new Map<string, { label: string; items: LoadedIssue[] }>()
      const unassigned: LoadedIssue[] = []
      for (const row of rows) {
        if (row.assigneeUserId === null) {
          unassigned.push(row)
          continue
        }
        const entry = byUser.get(row.assigneeUserId) ?? {
          items: [],
          label: row.assigneeName ?? row.assigneeUserId,
        }
        entry.items.push(row)
        byUser.set(row.assigneeUserId, entry)
      }
      return [
        ...[...byUser.entries()]
          .sort((a, b) => a[1].label.localeCompare(b[1].label))
          .flatMap(([userId, entry]) =>
            tail(userId, entry.label, entry.items, {
              assigneeUserId: userId,
            }),
          ),
        ...tail("unassigned", t("issue.unassigned"), unassigned, {
          assigneeUserId: null,
        }),
      ]
    }
    case "project": {
      const byProject = new Map<
        string,
        { label: string; items: LoadedIssue[] }
      >()
      const none: LoadedIssue[] = []
      for (const row of rows) {
        if (row.projectId === null) {
          none.push(row)
          continue
        }
        const entry = byProject.get(row.projectId) ?? {
          items: [],
          label: row.projectName ?? row.projectId,
        }
        entry.items.push(row)
        byProject.set(row.projectId, entry)
      }
      return [
        ...[...byProject.entries()]
          .sort((a, b) => a[1].label.localeCompare(b[1].label))
          .flatMap(([projectId, entry]) =>
            tail(projectId, entry.label, entry.items, { projectId }),
          ),
        ...tail("no-project", t("issue.unassignedProject"), none, {
          projectId: null,
        }),
      ]
    }
    case "cycle": {
      // Newest cycle first (highest number), issues outside any cycle last.
      // A cycle belongs to one team, so the group's `+` carries that team
      // beside the cycle: without it the composer would open on the
      // shell's default team and the cycle could not be applied.
      const byCycle = new Map<
        string,
        {
          items: LoadedIssue[]
          label: string
          number: number
          teamId: string
        }
      >()
      const none: LoadedIssue[] = []
      for (const row of rows) {
        if (row.cycleId === null || row.cycleNumber === null) {
          none.push(row)
          continue
        }
        const entry = byCycle.get(row.cycleId) ?? {
          items: [],
          label: cycleLabel(
            { name: row.cycleName, number: row.cycleNumber },
            t,
          ),
          number: row.cycleNumber,
          teamId: row.teamId,
        }
        entry.items.push(row)
        byCycle.set(row.cycleId, entry)
      }
      return [
        ...[...byCycle.entries()]
          .sort((a, b) => b[1].number - a[1].number)
          .flatMap(([cycleId, entry]) =>
            tail(cycleId, entry.label, entry.items, {
              cycleId,
              teamId: entry.teamId,
            }),
          ),
        ...tail("no-cycle", t("issue.noCycle"), none, { cycleId: null }),
      ]
    }
    case "label": {
      // An issue with several labels appears under each of them.
      const byLabel = new Map<string, { label: string; items: LoadedIssue[] }>()
      const none: LoadedIssue[] = []
      for (const row of rows) {
        if (row.labels.length === 0) {
          none.push(row)
          continue
        }
        for (const label of row.labels) {
          const entry = byLabel.get(label.id) ?? {
            items: [],
            label: label.name,
          }
          entry.items.push(row)
          byLabel.set(label.id, entry)
        }
      }
      return [
        ...[...byLabel.entries()]
          .sort((a, b) => a[1].label.localeCompare(b[1].label))
          .flatMap(([labelId, entry]) =>
            tail(labelId, entry.label, entry.items, { labelIds: [labelId] }),
          ),
        ...tail("no-label", t("issue.noLabels"), none, {}),
      ]
    }
  }
}

function IssuesPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const query = React.useMemo(() => parseIssueQuery(search), [search])
  // The header's controls act on the query the URL carries and stop acting
  // once the URL has left the list; the rows keep what the loader returned
  // for the committed query.
  const header = useIssueLayoutTransition("/issues")
  const navigate = Route.useNavigate()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()

  const shell =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? context.shell
      : undefined

  const issues = data.issues
  const filtered = hasFilters(query) || Boolean(query.team)
  // The trash is the documents pattern: the same list behind `deleted=true`,
  // no new route (a key like DJA-1 must keep resolving `/issues/$issueId`).
  const inTrash = query.deleted === true
  const [restoringId, setRestoringId] = React.useState<string | null>(null)
  const [restoreError, setRestoreError] = React.useState<string | null>(null)
  async function restore(issueId: string) {
    setRestoringId(issueId)
    setRestoreError(null)
    try {
      await restoreIssueFn({ data: { issueId } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      setRestoreError(translateError(cause, t))
    } finally {
      setRestoringId(null)
    }
  }

  /**
   * The breadcrumb: "My issues" alone, the team (colored mark) then
   * "Issues" when the query is team-scoped, "All issues" otherwise. The
   * last crumb doubles as the label of the ungrouped list.
   */
  const crumbs = ((): PageHeaderCrumb[] => {
    if (query.deleted === true) return [{ label: t("issues.trash") }]
    const assignee = query.assignee ?? []
    if (assignee.length === 1 && assignee[0] === assigneeMe) {
      return [{ label: t("issues.mine") }]
    }
    const team = shell?.teams.find((row) => row.id === query.team) ?? null
    if (!team) return [{ label: t("issues.all") }]
    return [
      {
        color: isTeamColor(team.color) ? team.color : undefined,
        icon: isTeamIcon(team.icon) ? team.icon : undefined,
        label: team.name,
      },
      { label: t("issue.breadcrumb") },
    ]
  })()
  const heading = crumbs.at(-1)?.label ?? ""

  const setQuery = (next: IssueQuery) => {
    void navigate({ search: serializeIssueQuery(next), to: "/issues" })
  }

  const filterOptions = React.useMemo(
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
      teams: (shell?.teams ?? []).map((row) => ({
        id: row.id,
        key: row.key,
        name: row.name,
      })),
    }),
    [data.labels, data.members, data.filterProjects, shell?.teams],
  )
  const userId = shell?.user.id ?? ""
  const counts = React.useMemo(
    () => countFilterValues(issues, userId),
    [issues, userId],
  )

  const grouping: ListGrouping = isListGrouping(query.group)
    ? query.group
    : defaultGrouping

  const groups = React.useMemo(
    () => buildGroups(issues, query.team, grouping, heading, t),
    [issues, query.team, grouping, heading, t],
  )

  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const toggleGroup = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  // Option (c) of the SSR slice: the server renders the first `SSR_ROW_LIMIT`
  // rows of the visible list (in group order); the rest mount client-side
  // right after hydration. The budget is global, so a group that fills it
  // leaves the following groups to hydration.
  const rowCaps = React.useMemo(
    () => groupRowCaps(groups, collapsed, SSR_ROW_LIMIT),
    [groups, collapsed],
  )

  // Selection follows the visible order (collapsed groups excluded) so a
  // Shift+click range matches what the eye sees.
  const visibleIds = React.useMemo(() => {
    const seen = new Set<string>()
    const ids: string[] = []
    for (const group of groups) {
      if (collapsed.has(group.id)) continue
      for (const row of group.items) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        ids.push(row.id)
      }
    }
    return ids
  }, [groups, collapsed])
  const selection = useSelection(visibleIds)
  const { prune } = selection
  React.useEffect(() => {
    prune(visibleIds)
  }, [visibleIds, prune])
  const selectedIssues = React.useMemo(() => {
    const ids = new Set(selection.ids)
    return issues
      .filter((row) => ids.has(row.id))
      .map((row) => ({ id: row.id, key: row.key, labels: row.labels }))
  }, [issues, selection.ids])

  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const [displayOpen, setDisplayOpen] = React.useState(false)
  // Row under the pointer or holding focus: the target of the `X` shortcut.
  const activeId = React.useRef<string | null>(null)
  const trackActive = (event: React.SyntheticEvent) => {
    const element = event.target as HTMLElement | null
    const row = element?.closest?.("[data-issue-id]") as HTMLElement | null
    activeId.current = row?.dataset.issueId ?? null
  }

  const selectionRef = React.useRef(selection)
  selectionRef.current = selection
  // The shortcut handlers below are registered once, so they read whether this
  // page is still the current one through a ref.
  const currentPageRef = React.useRef(header.current)
  currentPageRef.current = header.current
  React.useEffect(() => {
    // Page-local shortcuts, Linear's: `F` filter, `Shift+V` display, `X`
    // select the row in focus, `Esc` clear.
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey) return
      const current = selectionRef.current
      if (event.key === "Escape") {
        // An open popover, menu or dialog takes the first Escape for itself.
        if (document.querySelector('[role="dialog"], [role="menu"]')) return
        if (current.size > 0) {
          event.preventDefault()
          current.clear()
        }
        return
      }
      if (isTypingTarget(event.target, event)) return
      // Bare keys, ⌥ + key or nothing, by the user's shortcut mode.
      const key = pressedShortcut(event)
      if (key === "f" || key === "shift+v") {
        // The two header popups only act on the page the URL points at: a
        // popup opened on the page that is on its way out is destroyed when the
        // destination mounts, so the key does nothing there (and swallows
        // nothing, as a disabled control does not).
        if (!currentPageRef.current) return
        event.preventDefault()
        if (key === "f") {
          setDisplayOpen(false)
          setFiltersOpen(true)
        } else {
          setFiltersOpen(false)
          setDisplayOpen(true)
        }
      } else if (key === "x") {
        const id = activeId.current
        if (!id) return
        event.preventDefault()
        current.toggle(id)
      }
    }
    // Capture phase: the check for an open dialog must run before that
    // dialog's own Escape handler removes it from the DOM.
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])

  if (!shell) return null
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: tracks the hovered/focused row for the `X` shortcut; it adds no interaction of its own
    <div
      className="flex min-h-full flex-col"
      onFocus={trackActive}
      onPointerOver={trackActive}
    >
      <PageHeader
        actions={
          <>
            <IssueFilters
              counts={counts}
              open={filtersOpen}
              options={filterOptions}
              query={header.query}
              onChange={setQuery}
              onOpenChange={setFiltersOpen}
            />
            <IssueDisplayOptions
              disabled={!header.current}
              open={displayOpen}
              query={header.query}
              onChange={setQuery}
              onOpenChange={setDisplayOpen}
            />
            <SaveViewDialog
              mode="save"
              query={header.query}
              teams={shell.teams}
            />
            {/*
              Trash is a list mode (the documents pattern): one toggle in
              the header actions, pressed while the trash list shows. The
              status tabs stay out of the trash, so the row below the
              header hides entirely there.
            */}
            <IconButton
              aria-pressed={inTrash}
              data-testid="issues-trash-tab"
              label={t("issues.trash")}
              side="bottom"
              onClick={() =>
                setQuery({
                  ...header.query,
                  deleted: inTrash ? undefined : true,
                })
              }
            >
              <Trash2Icon />
            </IconButton>
            <IconButton
              label={t("issues.board")}
              nativeButton={false}
              render={
                <Link search={boardViewSearch(header.query)} to="/board" />
              }
              side="bottom"
            >
              <Columns2Icon />
            </IconButton>
          </>
        }
        crumbs={crumbs}
        tabs={
          inTrash ? undefined : (
            <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
              <Tabs
                value={tabOf(query)}
                onValueChange={(value) => {
                  if (isIssueTab(value)) setQuery(withTab(header.query, value))
                }}
              >
                <TabsList aria-label={t("issues.tabsAria")}>
                  {issueTabs.map((tab) => (
                    <TabsTrigger
                      key={tab}
                      data-testid={`issues-tab-${tab}`}
                      value={tab}
                    >
                      {t(`issues.tab.${tab}`)}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
            </div>
          )
        }
      />
      {restoreError ? (
        <p className="px-3 py-2 text-xs/relaxed text-destructive" role="alert">
          {restoreError}
        </p>
      ) : null}
      <ActiveFilterChips
        options={filterOptions}
        query={header.query}
        onChange={setQuery}
      />
      <div
        className="flex-1"
        style={{
          // Reserved height of the deferred tail: the SSR page must be as
          // tall as the hydrated page, so a restored scroll position beyond
          // the 50-row SSR head is not clamped when the tail mounts. An
          // attribute of this existing element, never a node inside the
          // list. After hydration the natural content equals the value.
          minHeight: `${reservedListHeightPx(
            groups,
            collapsed,
            grouping !== "none",
          )}px`,
        }}
      >
        {groups.length === 0 ? (
          <p className="px-4 py-10 text-center text-xs/relaxed text-muted-foreground">
            {inTrash
              ? t("issues.emptyTrash")
              : filtered
                ? t("issues.emptyFiltered")
                : t("issues.empty")}
          </p>
        ) : null}
        {groups.map((group) => {
          const open = !collapsed.has(group.id)
          return (
            <Collapsible
              key={group.id}
              open={open}
              render={<section data-testid="issue-group" />}
              onOpenChange={() => toggleGroup(group.id)}
            >
              {grouping !== "none" ? (
                <header
                  className="group/header flex h-9 items-center gap-1.5 border-b border-border/60 bg-muted/40 px-2.5 text-muted-foreground"
                  data-slot="group-header"
                >
                  <CollapsibleTrigger className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-xl text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/30">
                    <ChevronRightIcon
                      className={cn(
                        "size-4 shrink-0 transition-transform",
                        open ? "rotate-90" : undefined,
                      )}
                    />
                    <GroupDimensionIcon group={group} grouping={grouping} />
                    <span className="truncate text-xs/relaxed font-medium text-foreground">
                      {group.label}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {group.items.length}
                    </span>
                  </CollapsibleTrigger>
                  <span className="ml-auto opacity-0 group-focus-within/header:opacity-100 group-hover/header:opacity-100">
                    <IconButton
                      label={t("issues.createInGroup", { group: group.label })}
                      side="bottom"
                      onClick={() =>
                        requestIssueComposer(group.composerDefaults)
                      }
                    >
                      <PlusIcon />
                    </IconButton>
                  </span>
                </header>
              ) : null}
              <CollapsibleContent>
                <IssueRowList
                  items={group.items}
                  keyOf={(issue) => issue.id}
                  renderRow={(issue) => (
                    <div className="group/restore relative">
                      <IssueRow
                        issue={toIssueRow(issue)}
                        selectable={!inTrash}
                        selected={selection.isSelected(issue.id)}
                        onSelect={(event) =>
                          selection.toggle(event.issue.id, event.shiftKey)
                        }
                        onStatusCycle={
                          inTrash
                            ? undefined
                            : async (cycled) => {
                                await updateIssueStatusFn({
                                  data: {
                                    issueId: cycled.id,
                                    status: nextIssueStatus(cycled.status),
                                  },
                                })
                                await router.invalidate({ sync: true })
                              }
                        }
                      />
                      {inTrash ? (
                        // Hover-only row action; the positioning lives on
                        // this wrapper because the icon button owns its own
                        // (relative) box.
                        <span className="absolute top-1/2 right-1 z-10 -translate-y-1/2 opacity-0 group-focus-within/restore:opacity-100 group-hover/restore:opacity-100">
                          <IconButton
                            data-testid={`issue-restore-${issue.id}`}
                            disabled={restoringId === issue.id}
                            label={
                              restoringId === issue.id
                                ? t("issues.restoring")
                                : t("issues.restore")
                            }
                            size="icon-sm"
                            onClick={() => void restore(issue.id)}
                          >
                            <RotateCcwIcon />
                          </IconButton>
                        </span>
                      ) : null}
                    </div>
                  )}
                  ssrLimit={rowCaps.get(group.id) ?? 0}
                />
              </CollapsibleContent>
            </Collapsible>
          )
        })}
      </div>
      {selection.size > 0 && !inTrash ? (
        <SelectionBar
          issues={selectedIssues}
          options={filterOptions}
          total={visibleIds.length}
          onClear={() => selection.clear()}
          onSelectAll={() => selection.selectAll()}
          onSettled={() => router.invalidate({ sync: true })}
        />
      ) : null}
    </div>
  )
}
