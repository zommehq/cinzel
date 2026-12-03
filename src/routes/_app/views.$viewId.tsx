import {
  createFileRoute,
  type ErrorComponentProps,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  type IssueComposerDefaults,
  requestIssueComposer,
} from "@/components/app/app-shell"
import {
  type BoardColumnSpec,
  BoardKanban,
  type BoardRow,
} from "@/components/app/board-column"
import { cycleLabel } from "@/components/app/cycle-progress"
import { IconButton } from "@/components/app/icon-button"
import type { IssueCardModel } from "@/components/app/issue-card"
import {
  defaultGrouping,
  defaultOrder,
  groupingKey,
  isListGrouping,
  type ListGrouping,
  listGroupings,
  orderKey,
} from "@/components/app/issue-display-options"
import {
  ActiveFilterChips,
  countFilterValues,
  hasFilters,
  type IssueFilterOptions,
  IssueFilters,
} from "@/components/app/issue-filters"
import { IssueRow, type IssueRowModel } from "@/components/app/issue-row"
import { IssueRowList } from "@/components/app/issue-row-list"
import { PageHeader } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import {
  SaveViewDialog,
  visibilityKey,
} from "@/components/app/save-view-dialog"
import { SelectionBar } from "@/components/app/selection-bar"
import { StatusIcon } from "@/components/app/status-icon"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  isLabelColor,
  issuePriorities,
  nextIssueStatus,
  priorityKey,
  statusKey,
  statusOrder,
} from "@/lib/issue-fields"
import {
  type IssueLayout,
  type IssueOrder,
  type IssueQuery,
  issueOrders,
  parseIssueQuery,
  serializeIssueQuery,
} from "@/lib/issue-query"
import { toIssueRow } from "@/lib/issue-row-model"
import { canAdministerWorkspace, isWorkspaceRole } from "@/lib/roles"
import { invalidateShellCache, markWritten } from "@/lib/router-data-cache"
import { withoutSettingsSearch } from "@/lib/settings-sections"
import { isTypingTarget, pressedShortcut } from "@/lib/shortcuts"
import {
  type BoardGrouping,
  boardGroupings,
  type ColumnMove,
  isBoardGrouping,
  noProjectColumn,
  unassignedColumn,
  useDragColumn,
} from "@/lib/use-drag-column"
import { useSelection } from "@/lib/use-selection"
import { cn } from "@/lib/utils"
import {
  assignIssueFn,
  deleteViewFn,
  listLabelsFn,
  listMembersFn,
  listProjectsFn,
  setIssueProjectFn,
  updateIssuePriorityFn,
  updateIssueStatusFn,
  updateViewFn,
} from "@/server/fns"
import { getViewPageFn } from "@/server/view-page-fns"
import SlidersHorizontalIcon from "~icons/tabler/adjustments-horizontal"
import ChevronRightIcon from "~icons/tabler/chevron-right"
import LayoutGridIcon from "~icons/tabler/layout-grid"
import ListIcon from "~icons/tabler/list"
import PlusIcon from "~icons/tabler/plus"
import RotateCcwIcon from "~icons/tabler/rotate"
import XIcon from "~icons/tabler/x"

const appRoute = getRouteApi("/_app")

/**
 * The same flat search the list and the board carry. On a view the URL is
 * an *override*: empty, the page renders the saved query; once the user
 * touches a filter or the display, the whole current query is written to
 * the URL (always with `layout`, so it is never empty and a cleared filter
 * does not fall back to the saved one). "Atualizar view" persists that
 * override; "Voltar à view salva" drops it.
 */
type ViewSearch = {
  [K in keyof IssueQuery]?: string
}

function hasOverride(search: Record<string, unknown>) {
  // The settings modal's keys (`?settings=`) ride on every app page; they
  // are not a query override.
  return Object.keys(withoutSettingsSearch(search)).length > 0
}

/** `layout` defaults to the list on both sides so the comparison is fair. */
function normalizeQuery(query: IssueQuery): string {
  return JSON.stringify(
    serializeIssueQuery({ ...query, layout: query.layout ?? "list" }),
  )
}

/** What gets stored: the list is the default layout, so it is not written. */
function storableQuery(query: IssueQuery): IssueQuery {
  const next = { ...query }
  if (next.layout !== "board") delete next.layout
  return next
}

function effectiveQuery(
  search: Record<string, unknown>,
  saved: IssueQuery,
): IssueQuery {
  return hasOverride(search) ? parseIssueQuery(search) : saved
}

export const Route = createFileRoute("/_app/views/$viewId")({
  component: ViewPage,
  errorComponent: ViewError,
  // Reopening a view must re-read PR checks and decisions resolved elsewhere.
  staleTime: 0,
  loader: async ({ deps, params }) => {
    const override = hasOverride(deps.search)
      ? parseIssueQuery(deps.search)
      : undefined
    const [page, labels, members, projects] = await Promise.all([
      getViewPageFn({ data: { override, viewId: params.viewId } }),
      listLabelsFn(),
      listMembersFn(),
      listProjectsFn({ data: { includeArchived: true } }),
    ])
    return {
      ...page,
      labels,
      members,
      filterProjects: projects,
      projects: projects.filter((row) => row.archivedAt === null),
    }
  },
  // The settings modal's keys are not the page's: opening it must not
  // reload the page behind it.
  loaderDeps: ({ search }: { search: ViewSearch }) => ({
    search: withoutSettingsSearch(search),
  }),
  validateSearch: (search: Record<string, unknown>): ViewSearch =>
    serializeIssueQuery(parseIssueQuery(search)),
})

type LoadedView = Awaited<ReturnType<typeof getViewPageFn>>
type LoadedIssue = LoadedView["issues"][number]

const emptyRelease = { decisions: [], github: null } as const

interface IssueGroup {
  composerDefaults: IssueComposerDefaults
  id: string
  items: LoadedIssue[]
  label: string
}

const defaultBoardGrouping: BoardGrouping = "status"

function commitMove(move: ColumnMove) {
  switch (move.kind) {
    case "status":
      return updateIssueStatusFn({
        data: { issueId: move.issueId, status: move.status },
      })
    case "priority":
      return updateIssuePriorityFn({
        data: { issueId: move.issueId, priority: move.priority },
      })
    case "assignee":
      return assignIssueFn({
        data: { assigneeUserId: move.assigneeUserId, issueId: move.issueId },
      })
    case "project":
      return setIssueProjectFn({
        data: { issueId: move.issueId, projectId: move.projectId },
      })
  }
}

/**
 * Below `xl` the actions slot would overflow: it is `shrink-0` and the bar
 * is a nowrap 40px from `sm`, which cannot hold the pt-BR labels beside the
 * 220px sidebar. Full width lets those buttons wrap inside the bar.
 */
const wrapActionsClass =
  "max-xl:[&_[data-slot=page-header-actions]]:w-full max-xl:[&_[data-slot=page-header-actions]]:min-w-0 max-xl:[&_[data-slot=page-header-actions]]:shrink [&>header]:max-xl:!h-auto [&>header]:max-xl:!flex-wrap [&>header]:max-xl:!py-1"

/** A view's loader failing is almost always a hidden or deleted view. */
function ViewError({ error }: ErrorComponentProps) {
  const { t } = useI18n()
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-10 text-center">
      <p className="text-muted-foreground text-xs" role="alert">
        {translateError(error, t)}
      </p>
      <Button render={<Link search={{}} to="/issues" />} variant="outline">
        {t("nav.allIssues")}
      </Button>
    </div>
  )
}

/**
 * The view's "Exibição": unlike the list's and the board's, the layout
 * switch stays on the view (it rewrites `layout` in the override instead
 * of leaving for `/issues` or `/board`).
 */
function ViewDisplayOptions({
  layout,
  onChange,
  onOpenChange,
  open,
  query,
}: {
  layout: IssueLayout
  open: boolean
  query: IssueQuery
  onChange: (query: IssueQuery) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const order = query.order ?? defaultOrder
  const groupings = layout === "board" ? boardGroupings : listGroupings
  const grouping: string = (() => {
    const group = query.group
    if (layout === "board") {
      return isBoardGrouping(group) ? group : defaultBoardGrouping
    }
    return isListGrouping(group) ? group : defaultGrouping
  })()

  const setLayout = (next: IssueLayout) => {
    const updated: IssueQuery = { ...query, layout: next }
    // A list-only grouping cannot stand for a column.
    if (next === "board" && !isBoardGrouping(updated.group)) {
      delete updated.group
    }
    onChange(updated)
  }
  const setGrouping = (value: ListGrouping) => {
    const next: IssueQuery = { ...query }
    if (value === defaultGrouping) delete next.group
    else next.group = value
    onChange(next)
  }
  const setOrder = (value: IssueOrder) => {
    const next: IssueQuery = { ...query }
    if (value === defaultOrder) delete next.order
    else next.order = value
    onChange(next)
  }

  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange} open={open}>
      <DropdownMenuTrigger
        render={
          <IconButton
            data-testid="issue-display-trigger"
            label={t("issues.display")}
            shortcut="⇧V"
            side="bottom"
          >
            <SlidersHorizontalIcon />
          </IconButton>
        }
      />
      <DropdownMenuContent
        align="end"
        aria-label={t("issues.display")}
        className="w-56"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("issues.layout")}</DropdownMenuLabel>
          <Tabs
            className="px-2 pb-1"
            onValueChange={(value) => setLayout(value as IssueLayout)}
            value={layout}
          >
            <TabsList aria-label={t("issues.layout")} className="w-full">
              <TabsTrigger value="list">
                <ListIcon />
                {t("issues.list")}
              </TabsTrigger>
              <TabsTrigger value="board">
                <LayoutGridIcon />
                {t("issues.board")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </DropdownMenuGroup>
        <DropdownMenuRadioGroup
          onValueChange={(value) => setGrouping(value as ListGrouping)}
          value={grouping}
        >
          <DropdownMenuLabel>{t("issues.groupBy")}</DropdownMenuLabel>
          {groupings.map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {t(groupingKey[value])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuRadioGroup
          onValueChange={(value) => setOrder(value as IssueOrder)}
          value={order}
        >
          <DropdownMenuLabel>{t("issues.orderBy")}</DropdownMenuLabel>
          {issueOrders.map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {t(orderKey[value])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ViewPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { shell } = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()

  const ready = shell.authenticated && !shell.needsWorkspace ? shell : undefined

  const view = data.view
  const query = useMemo(
    () => effectiveQuery(search, view.query),
    [search, view.query],
  )
  const layout: IssueLayout = query.layout === "board" ? "board" : "list"
  const dirty = normalizeQuery(query) !== normalizeQuery(view.query)
  const filtered = hasFilters(query) || Boolean(query.team)

  // Owner or admin, the same rule the command applies (`assertCanManage`).
  const canManage = (() => {
    if (!ready) return false
    if (view.owner?.id === ready.user.id) return true
    return isWorkspaceRole(ready.role) && canAdministerWorkspace(ready.role)
  })()

  const setQuery = (next: IssueQuery) => {
    void navigate({
      params: { viewId: view.id },
      search: serializeIssueQuery({ ...next, layout: next.layout ?? "list" }),
      to: "/views/$viewId",
    })
  }
  const resetQuery = () =>
    navigate({
      params: { viewId: view.id },
      search: {},
      to: "/views/$viewId",
    })

  const [notice, setNotice] = useState<{
    kind: "error" | "status"
    message: string
  } | null>(null)
  const [pending, setPending] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  async function run(action: () => Promise<void>) {
    setPending(true)
    setNotice(null)
    try {
      await action()
    } catch (caught) {
      setNotice({ kind: "error", message: translateError(caught, t) })
    } finally {
      setPending(false)
    }
  }

  const updateQuery = () =>
    run(async () => {
      await updateViewFn({
        data: { query: storableQuery(query), viewId: view.id },
      })
      // Every cached variant of this view still holds the old saved query:
      // drop the one the reset lands on, then the one with the override it
      // leaves behind.
      markWritten(router)
      await resetQuery()
      markWritten(router)
      setNotice({ kind: "status", message: t("views.updated") })
    })

  const remove = () =>
    run(async () => {
      await deleteViewFn({ data: { viewId: view.id } })
      // Signal the write before navigating, so the navigation's resolve
      // reloads the sidebar views; then drop the removed view's match, now
      // cached and still fresh, so reopening its URL runs the loader again.
      invalidateShellCache()
      await router.navigate({ search: {}, to: "/issues" })
      markWritten(router)
    })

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
  const userId = ready?.user.id ?? ""
  const counts = useMemo(
    () => countFilterValues(data.issues, userId),
    [data.issues, userId],
  )

  const [filtersOpen, setFiltersOpen] = useState(false)
  const [displayOpen, setDisplayOpen] = useState(false)
  const openFilters = () => {
    setDisplayOpen(false)
    setFiltersOpen(true)
  }
  const openDisplay = () => {
    setFiltersOpen(false)
    setDisplayOpen(true)
  }
  const openersRef = useRef({ openDisplay, openFilters })
  openersRef.current = { openDisplay, openFilters }

  useEffect(() => {
    // `F` filter and `Shift+V` display work on both layouts; the list adds
    // `X`/`Esc` for its selection in `ViewList`.
    function onKey(event: KeyboardEvent) {
      if (isTypingTarget(event.target, event)) return
      // Bare keys, ⌥ + key or nothing, by the user's shortcut mode.
      const key = pressedShortcut(event)
      if (key === "f") {
        event.preventDefault()
        openersRef.current.openFilters()
      } else if (key === "shift+v") {
        event.preventDefault()
        openersRef.current.openDisplay()
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])

  // Canceled cards stay out of the board unless asked for, or unless the
  // query already filters on them; the toggle is page state, never written to
  // the saved query (same rule as `/board`).
  const [showCanceled, setShowCanceled] = useState(false)
  const boardGrouping: BoardGrouping = isBoardGrouping(query.group)
    ? query.group
    : defaultBoardGrouping
  // Duplicated from `/board`'s `canToggleCanceled`: a query (saved or
  // override) that includes `canceled` forces the column, and "hide" would
  // no-op.
  const canceledForced = (query.status ?? []).includes("canceled")
  const canceledVisible = showCanceled || canceledForced
  const canToggleCanceled =
    layout === "board" && boardGrouping === "status" && !canceledForced
  const canceledCount = data.issues.filter(
    (row) => row.status === "canceled",
  ).length

  const saveAsInitial = {
    description: view.description,
    name: view.name,
    teamId: view.teamId,
    visibility: view.visibility,
  }

  if (!ready) return null
  return (
    // A list scrolls the shell's viewport, so its wrapper must grow with the
    // rows: a `h-full` box would end the sticky header's containing block one
    // viewport down. The board scrolls its own columns and keeps `h-full`.
    <div
      className={cn("flex min-h-full flex-col", layout === "board" && "h-full")}
    >
      <PageHeader
        favorite={{ kind: "view", targetId: view.id, testId: "view-favorite" }}
        actions={
          <>
            <IssueFilters
              counts={counts}
              onChange={setQuery}
              onOpenChange={setFiltersOpen}
              open={filtersOpen}
              options={filterOptions}
              query={query}
            />
            <ViewDisplayOptions
              layout={layout}
              onChange={setQuery}
              onOpenChange={setDisplayOpen}
              open={displayOpen}
              query={query}
            />
            <SaveViewDialog
              initial={saveAsInitial}
              mode="saveAs"
              query={query}
              teams={ready.teams}
            />
          </>
        }
        className={wrapActionsClass}
        crumbs={[{ label: t("views.title") }, { label: view.name }]}
        textActions={
          <>
            {canManage ? (
              <AlertDialog
                onOpenChange={(open) => {
                  if (open || !pending) setConfirmingDelete(open)
                }}
                open={confirmingDelete}
              >
                <AlertDialogTrigger
                  className="text-muted-foreground hover:text-destructive"
                  data-testid="view-delete"
                  disabled={pending}
                  render={<Button variant="ghost" />}
                >
                  {t("views.delete")}
                </AlertDialogTrigger>
                <AlertDialogContent data-testid="view-delete-panel">
                  <AlertDialogHeader>
                    <AlertDialogTitle>{t("views.delete")}</AlertDialogTitle>
                    <AlertDialogDescription>
                      {t("views.deleteDescription")}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={pending}>
                      {t("views.cancel")}
                    </AlertDialogCancel>
                    <AlertDialogAction
                      data-testid="view-delete-confirm"
                      disabled={pending}
                      onClick={() =>
                        // `run` reports a failure in the page notice, which
                        // the modal would cover: close it once settled.
                        void remove().then(() => setConfirmingDelete(false))
                      }
                      type="button"
                      variant="destructive"
                    >
                      {t("views.confirmDelete")}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : null}
            {canToggleCanceled ? (
              <Button
                aria-pressed={canceledVisible ? "true" : "false"}
                className="text-muted-foreground"
                data-testid="board-toggle-canceled"
                onClick={() => setShowCanceled((current) => !current)}
                variant="ghost"
              >
                <span>
                  {canceledVisible
                    ? t("issues.hideCanceled")
                    : t("issues.showCanceled")}
                </span>
                {!canceledVisible && canceledCount > 0 ? (
                  <span className="tabular-nums">{canceledCount}</span>
                ) : null}
              </Button>
            ) : null}
          </>
        }
      />
      <p className="flex min-w-0 items-center gap-2 border-border border-b px-3 py-1 text-muted-foreground text-xs">
        <span className="shrink-0 text-xs">
          {t(visibilityKey[view.visibility])}
        </span>
        {view.description ? (
          <span className="min-w-0 truncate">{view.description}</span>
        ) : null}
      </p>
      <ActiveFilterChips
        onChange={setQuery}
        options={filterOptions}
        query={query}
      />
      {dirty ? (
        <div
          className="flex items-center gap-2 border-border border-b px-3 py-1.5 text-muted-foreground text-xs md:px-4"
          data-testid="view-dirty"
        >
          <span className="min-w-0 flex-1 truncate">{t("views.dirty")}</span>
          {canManage ? (
            <Button
              data-testid="view-update"
              disabled={pending}
              onClick={() => void updateQuery()}
              size="sm"
              variant="outline"
            >
              {t("views.update")}
            </Button>
          ) : null}
          <IconButton
            label={t("views.reset")}
            onClick={() => void resetQuery()}
            size="icon-sm"
          >
            <RotateCcwIcon />
          </IconButton>
        </div>
      ) : null}
      {notice ? (
        <div
          className={cn(
            "flex items-center gap-2 border-border border-b px-3 py-1.5 text-xs md:px-4",
            notice.kind === "error"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          <span className="min-w-0 flex-1 truncate">{notice.message}</span>
          <Button
            aria-label={t("issues.dismissError")}
            onClick={() => setNotice(null)}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      {layout === "list" ? (
        <ViewList
          filtered={filtered}
          issues={data.issues}
          onSettled={() => router.invalidate({ sync: true })}
          options={filterOptions}
          query={query}
          release={data.release}
          rowModel={toIssueRow}
          title={view.name}
        />
      ) : (
        <ViewBoard
          canceledCount={canceledCount}
          filtered={filtered}
          issues={data.issues}
          members={data.members}
          onError={(message) => setNotice({ kind: "error", message })}
          onRefresh={() => router.invalidate({ sync: true })}
          onToggleCanceled={
            canToggleCanceled
              ? () => setShowCanceled((current) => !current)
              : undefined
          }
          projects={data.projects}
          query={query}
          rowModel={toIssueRow}
          showCanceled={canceledVisible}
        />
      )}
    </div>
  )
}

/**
 * The list of the view: the same groups, selection and page shortcuts as
 * `/issues`, driven by the view's query instead of the URL alone.
 */
function ViewList({
  filtered,
  issues,
  onSettled,
  options,
  query,
  release,
  rowModel,
  title,
}: {
  filtered: boolean
  issues: LoadedIssue[]
  options: IssueFilterOptions
  query: IssueQuery
  release: LoadedView["release"]
  rowModel: (row: LoadedIssue) => IssueRowModel
  title: string
  onSettled: () => Promise<void>
}) {
  const { t } = useI18n()

  const grouping: ListGrouping = isListGrouping(query.group)
    ? query.group
    : defaultGrouping

  const groups = useMemo((): IssueGroup[] => {
    const rows = issues
    const teamId = query.team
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
    const byKey = <K extends string>(
      key: (row: LoadedIssue) => K | null,
      label: (row: LoadedIssue) => string,
      noneId: string,
      noneLabel: string,
      defaults: (id: K | null) => IssueComposerDefaults,
      sort: (a: [K, IssueGroup], b: [K, IssueGroup]) => number = (a, b) =>
        a[1].label.localeCompare(b[1].label),
    ): IssueGroup[] => {
      const buckets = new Map<K, IssueGroup>()
      const none: LoadedIssue[] = []
      for (const row of rows) {
        const id = key(row)
        if (id === null) {
          none.push(row)
          continue
        }
        const entry = buckets.get(id) ?? {
          composerDefaults: { ...base, ...defaults(id) },
          id,
          items: [],
          label: label(row),
        }
        entry.items.push(row)
        buckets.set(id, entry)
      }
      return [
        ...[...buckets.entries()].sort(sort).map(([, entry]) => entry),
        ...tail(noneId, noneLabel, none, defaults(null)),
      ]
    }
    switch (grouping) {
      case "none":
        return tail("all", title, rows, {})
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
      case "assignee":
        return byKey(
          (row) => row.assigneeUserId,
          (row) => row.assigneeName ?? row.assigneeUserId ?? "",
          "unassigned",
          t("issue.unassigned"),
          (assigneeUserId) => ({ assigneeUserId }),
        )
      case "project":
        return byKey(
          (row) => row.projectId,
          (row) => row.projectName ?? row.projectId ?? "",
          "no-project",
          t("issue.unassignedProject"),
          (projectId) => ({ projectId }),
        )
      case "cycle": {
        // Newest cycle first; the group's `+` carries the cycle's team.
        const teams = new Map<string, string>()
        const numbers = new Map<string, number>()
        for (const row of rows) {
          if (row.cycleId === null || row.cycleNumber === null) continue
          teams.set(row.cycleId, row.teamId)
          numbers.set(row.cycleId, row.cycleNumber)
        }
        return byKey(
          (row) => (row.cycleNumber === null ? null : row.cycleId),
          (row) =>
            cycleLabel(
              { name: row.cycleName, number: row.cycleNumber ?? 0 },
              t,
            ),
          "no-cycle",
          t("issue.noCycle"),
          (cycleId) =>
            cycleId === null
              ? { cycleId }
              : { cycleId, teamId: teams.get(cycleId) },
          (a, b) => (numbers.get(b[0]) ?? 0) - (numbers.get(a[0]) ?? 0),
        )
      }
      case "label": {
        // An issue with several labels appears under each of them.
        const byLabel = new Map<string, IssueGroup>()
        const none: LoadedIssue[] = []
        for (const row of rows) {
          if (row.labels.length === 0) {
            none.push(row)
            continue
          }
          for (const label of row.labels) {
            const entry = byLabel.get(label.id) ?? {
              composerDefaults: { ...base, labelIds: [label.id] },
              id: label.id,
              items: [],
              label: label.name,
            }
            entry.items.push(row)
            byLabel.set(label.id, entry)
          }
        }
        return [
          ...[...byLabel.values()].sort((a, b) =>
            a.label.localeCompare(b.label),
          ),
          ...tail("no-label", t("issue.noLabels"), none, {}),
        ]
      }
    }
  }, [issues, query.team, grouping, title, t])

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set())
  const toggleGroup = (id: string) =>
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const visibleIds = useMemo(() => {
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
  useEffect(() => {
    prune(visibleIds)
  }, [visibleIds, prune])
  const selectedIds = new Set(selection.ids)
  const selectedIssues = issues
    .filter((row) => selectedIds.has(row.id))
    .map((row) => ({ id: row.id, key: row.key, labels: row.labels }))

  const activeId = useRef<string | null>(null)
  const trackActive = (event: React.SyntheticEvent) => {
    const element = event.target as HTMLElement | null
    const row = element?.closest?.("[data-issue-id]") as HTMLElement | null
    activeId.current = row?.dataset.issueId ?? null
  }

  const selectionRef = useRef(selection)
  selectionRef.current = selection
  useEffect(() => {
    // Selection keys only; `F`/`Shift+V` belong to the page.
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
      if (pressedShortcut(event) === "x") {
        const id = activeId.current
        if (!id) return
        event.preventDefault()
        current.toggle(id)
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: tracks the hovered/focused row for the X shortcut
    <div
      className="flex min-h-0 flex-1 flex-col"
      onFocus={trackActive}
      onPointerOver={trackActive}
    >
      <div className="flex-1">
        {groups.length === 0 ? (
          <p className="px-4 py-10 text-center text-muted-foreground text-xs">
            {filtered ? t("issues.emptyFiltered") : t("issues.empty")}
          </p>
        ) : null}
        {groups.map((group) => {
          const open = !collapsed.has(group.id)
          return (
            <Collapsible
              key={group.id}
              onOpenChange={() => toggleGroup(group.id)}
              open={open}
              render={<section data-testid="issue-group" />}
            >
              {grouping !== "none" ? (
                <header className="group/header flex h-10 items-center gap-1 pr-2 pl-2 text-muted-foreground text-xs/relaxed md:pl-3">
                  <CollapsibleTrigger className="flex h-8 min-w-0 items-center gap-1.5 rounded-xl px-1.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/30">
                    <ChevronRightIcon
                      className={cn(
                        "size-4 transition-transform",
                        open ? "rotate-90" : undefined,
                      )}
                    />
                    <span className="truncate font-medium text-foreground">
                      {group.label}
                    </span>
                    <span className="tabular-nums">{group.items.length}</span>
                  </CollapsibleTrigger>
                  <Button
                    aria-label={t("issues.createInGroup", {
                      group: group.label,
                    })}
                    className="ml-auto text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover/header:opacity-100"
                    onClick={() => requestIssueComposer(group.composerDefaults)}
                    size="icon"
                    variant="ghost"
                  >
                    <PlusIcon />
                  </Button>
                </header>
              ) : null}
              <CollapsibleContent>
                <IssueRowList
                  items={group.items}
                  keyOf={(issue) => issue.id}
                  renderRow={(issue) => (
                    <IssueRow
                      issue={rowModel(issue)}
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
                        await onSettled()
                      }}
                      release={
                        release === null
                          ? undefined
                          : (release[issue.id] ?? emptyRelease)
                      }
                      selectable
                      selected={selection.isSelected(issue.id)}
                    />
                  )}
                  // Every row on the server: this page reserves no height for a
                  // deferred tail, so a restored scroll would be clamped.
                  ssrLimit={group.items.length}
                />
              </CollapsibleContent>
            </Collapsible>
          )
        })}
      </div>
      {selection.size > 0 ? (
        <SelectionBar
          issues={selectedIssues}
          onClear={() => selection.clear()}
          onSelectAll={() => selection.selectAll()}
          onSettled={onSettled}
          options={options}
          total={visibleIds.length}
        />
      ) : null}
    </div>
  )
}

/** The board of the view: the same columns and drag and drop as `/board`. */
function ViewBoard({
  canceledCount,
  filtered,
  issues,
  members,
  onError,
  onRefresh,
  onToggleCanceled,
  projects,
  query,
  rowModel,
  showCanceled,
}: {
  /** Hidden canceled issues; the column menu shows the count when > 0. */
  canceledCount?: number
  filtered: boolean
  issues: LoadedIssue[]
  members: { id: string; name: string }[]
  projects: { id: string; name: string }[]
  query: IssueQuery
  rowModel: (row: BoardRow) => IssueCardModel
  /** Whether the `canceled` column is drawn (page toggle or status filter). */
  showCanceled: boolean
  onError: (message: string) => void
  onRefresh: () => Promise<void>
  /**
   * Omitted when the query forces the canceled column. The header `…` then
   * stays out, same as the toolbar toggle.
   */
  onToggleCanceled?: () => void
}) {
  const { t } = useI18n()

  const grouping: BoardGrouping = isBoardGrouping(query.group)
    ? query.group
    : defaultBoardGrouping

  const drag = useDragColumn<LoadedIssue>({
    commit: async (move) => {
      await commitMove(move)
    },
    grouping: () => grouping,
    issues: () => issues,
    onError: (cause, issueId) => {
      const key = issues.find((row) => row.id === issueId)?.key ?? ""
      onError(t("issues.moveFailed", { key, reason: translateError(cause, t) }))
    },
    onRefreshError: () => {
      onError(t("errors.common.pageFailed"))
    },
    refresh: onRefresh,
  })

  const columns = ((): BoardColumnSpec[] => {
    const teamId = query.team
    const base: IssueComposerDefaults = teamId ? { teamId } : {}
    switch (grouping) {
      case "status":
        return statusOrder
          .filter((status) => status !== "canceled" || showCanceled)
          .map((status) => ({
            composerDefaults: { ...base, status },
            icon: <StatusIcon status={status} />,
            id: status,
            label: t(statusKey(status)),
          }))
      case "priority":
        return issuePriorities.map((priority) => ({
          composerDefaults: { ...base, priority },
          icon: <PriorityIcon priority={priority} />,
          id: priority,
          label: t(priorityKey(priority)),
        }))
      case "assignee":
        return [
          ...members.map((member) => ({
            composerDefaults: { ...base, assigneeUserId: member.id },
            id: member.id,
            label: member.name,
          })),
          {
            composerDefaults: { ...base, assigneeUserId: null },
            id: unassignedColumn,
            label: t("issue.unassigned"),
          },
        ]
      case "project":
        return [
          ...projects.map((project) => ({
            composerDefaults: { ...base, projectId: project.id },
            id: project.id,
            label: project.name,
          })),
          {
            composerDefaults: { ...base, projectId: null },
            id: noProjectColumn,
            label: t("issue.unassignedProject"),
          },
        ]
    }
  })()

  return (
    <>
      {drag.issues.length === 0 ? (
        <p className="px-4 pt-6 text-center text-muted-foreground text-xs">
          {filtered ? t("issues.emptyFiltered") : t("issues.empty")}
        </p>
      ) : null}
      <BoardKanban
        canceledCount={canceledCount}
        canceledVisible={showCanceled}
        columns={columns}
        drag={drag}
        grouping={grouping}
        onStatusCycle={(cycled) => {
          const status = nextIssueStatus(cycled.status)
          void drag.mutate(cycled.id, { status }, async () => {
            await updateIssueStatusFn({
              data: { issueId: cycled.id, status },
            })
          })
        }}
        onToggleCanceled={onToggleCanceled}
        onCreate={requestIssueComposer}
        rowModel={rowModel}
      />
    </>
  )
}
