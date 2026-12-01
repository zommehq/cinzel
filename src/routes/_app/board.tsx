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
import {
  type BoardColumnSpec,
  BoardKanban,
} from "@/components/app/board-column"
import { IconButton, POPUP_OPEN_CLASS } from "@/components/app/icon-button"
import {
  defaultOrder,
  groupingKey,
  orderKey,
} from "@/components/app/issue-display-options"
import {
  ActiveFilterChips,
  countFilterValues,
  hasFilters,
  type IssueFilterOptions,
  IssueFilters,
} from "@/components/app/issue-filters"
import { LivePresence } from "@/components/app/live-presence"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { StatusIcon } from "@/components/app/status-icon"
import { useLivePage } from "@/components/app/use-live-page"
import { Button } from "@/components/ui/button"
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
  assigneeMe,
  type IssueOrder,
  type IssueQuery,
  issueOrders,
  parseIssueQuery,
  serializeIssueQuery,
} from "@/lib/issue-query"
import { toIssueRow } from "@/lib/issue-row-model"
import { boardRelevance } from "@/lib/live-relevance"
import { withoutSettingsSearch } from "@/lib/settings-sections"
import { isTeamColor, isTeamIcon } from "@/lib/team-fields"
import {
  type BoardGrouping,
  boardGroupings,
  type ColumnMove,
  isBoardGrouping,
  noProjectColumn,
  unassignedColumn,
  useDragColumn,
} from "@/lib/use-drag-column"
import { useIssueLayoutTransition } from "@/lib/use-issue-layout-transition"
import { cn } from "@/lib/utils"
import {
  assignIssueFn,
  getLiveCursorFn,
  listIssuesFn,
  listLabelsFn,
  listMembersFn,
  listProjectsFn,
  setIssueProjectFn,
  updateIssuePriorityFn,
  updateIssueStatusFn,
} from "@/server/fns"
import ListIcon from "~icons/tabler/list"
import XIcon from "~icons/tabler/x"

const appRoute = getRouteApi("/_app")

/**
 * The same flat search the list uses (`serializeIssueQuery` strings), so
 * list and board swap without losing the query. The route itself is the
 * layout; `layout=board` only says the board was reached from a list, so the
 * sidebar keeps that list's item (`menuPathname`).
 */
type BoardSearch = {
  [K in keyof IssueQuery]?: string
}

export const Route = createFileRoute("/_app/board")({
  component: BoardPage,
  loader: async ({ deps }) => {
    const { cursor: liveCursor } = await getLiveCursorFn()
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
      liveCursor,
    }
  },
  // The settings modal's keys are not the page's: opening it must not
  // reload the page behind it.
  loaderDeps: ({ search }: { search: BoardSearch }) => ({
    search: withoutSettingsSearch(search),
  }),
  validateSearch: (search: Record<string, unknown>): BoardSearch =>
    serializeIssueQuery(parseIssueQuery(search)),
})

type LoadedIssue = Awaited<ReturnType<typeof listIssuesFn>>[number]

/** The board groups by status unless the URL names another board grouping. */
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
 * The board's "Exibição": the same shape as the list's, with the board as
 * the current layout and only the groupings a column can stand for.
 */
function BoardDisplayOptions({
  disabled,
  grouping,
  onChange,
  onOpenChange,
  open,
  query,
}: {
  /** The board is no longer the page the URL points at (see the list's `IssueDisplayOptions`). */
  disabled: boolean
  grouping: BoardGrouping
  open: boolean
  query: IssueQuery
  onChange: (query: IssueQuery) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const order = query.order ?? defaultOrder

  const setGrouping = (value: BoardGrouping) => {
    const next: IssueQuery = { ...query }
    if (value === defaultBoardGrouping) delete next.group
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
    <DropdownMenu
      modal={false}
      open={disabled ? false : open}
      onOpenChange={(next) => onOpenChange(disabled ? false : next)}
    >
      <DropdownMenuTrigger
        render={
          <Button
            className={cn("text-muted-foreground", POPUP_OPEN_CLASS)}
            data-testid="issue-display-trigger"
            disabled={disabled}
            variant="ghost"
          />
        }
      >
        {t("issues.display")}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        aria-label={t("issues.display")}
        className="w-56"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("issues.layout")}</DropdownMenuLabel>
          <Tabs className="px-2 pb-1" value="board">
            <TabsList aria-label={t("issues.layout")} className="w-full">
              <TabsTrigger
                nativeButton={false}
                render={
                  <Link
                    search={serializeIssueQuery({
                      ...query,
                      layout: undefined,
                    })}
                    to="/issues"
                  />
                }
                value="list"
              >
                {t("issues.list")}
              </TabsTrigger>
              <TabsTrigger value="board">{t("issues.board")}</TabsTrigger>
            </TabsList>
          </Tabs>
        </DropdownMenuGroup>
        <DropdownMenuRadioGroup
          value={grouping}
          onValueChange={(value) => {
            if (isBoardGrouping(value)) setGrouping(value)
          }}
        >
          <DropdownMenuLabel>{t("issues.groupBy")}</DropdownMenuLabel>
          {boardGroupings.map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {t(groupingKey[value])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuRadioGroup
          value={order}
          onValueChange={(value) => setOrder(value as IssueOrder)}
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

function BoardPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const query = React.useMemo(() => parseIssueQuery(search), [search])
  // The header's controls act on the query the URL carries and stop acting
  // once the URL has left the board; the columns keep the rows the loader
  // returned for the committed query.
  const header = useIssueLayoutTransition("/board")
  const navigate = Route.useNavigate()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()

  const shell =
    context.shell.authenticated && !context.shell.needsWorkspace
      ? context.shell
      : undefined

  const grouping: BoardGrouping = isBoardGrouping(query.group)
    ? query.group
    : defaultBoardGrouping

  /**
   * The breadcrumb ends in "Board"; before it comes the scope when there
   * is one: the team (colored mark) or "My issues".
   */
  const crumbs = ((): PageHeaderCrumb[] => {
    const assignee = query.assignee ?? []
    const board: PageHeaderCrumb = { label: t("issues.board") }
    if (assignee.length === 1 && assignee[0] === assigneeMe) {
      return [{ label: t("issues.mine") }, board]
    }
    const team = shell?.teams.find((row) => row.id === query.team) ?? null
    if (!team) return [board]
    return [
      {
        color: isTeamColor(team.color) ? team.color : undefined,
        icon: isTeamIcon(team.icon) ? team.icon : undefined,
        label: team.name,
      },
      board,
    ]
  })()

  const setQuery = (next: IssueQuery) => {
    void navigate({ search: serializeIssueQuery(next), to: "/board" })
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
    }),
    [data.labels, data.members, data.filterProjects],
  )
  const { presence } = useLivePage({
    scope: { type: "board", id: query.team ?? shell?.workspace.id ?? "" },
    initialCursor: data.liveCursor,
    isRelevant: boardRelevance({
      teamId: query.team ?? null,
      issueIds: data.issues.map((row) => row.id),
    }),
  })
  const userId = shell?.user.id ?? ""
  const counts = React.useMemo(
    () => countFilterValues(data.issues, userId),
    [data.issues, userId],
  )
  const filtered = hasFilters(query) || Boolean(query.team)

  /**
   * `move`: the command failed and the card is back (destructive tone).
   * `refresh`: the move persisted but the rows could not be reloaded; the
   * card stays put and the notice only asks for a reload.
   */
  const [notice, setNotice] = React.useState<{
    kind: "move" | "refresh"
    message: string
  } | null>(null)
  const drag = useDragColumn<LoadedIssue>({
    commit: async (move) => {
      await commitMove(move)
    },
    grouping: () => grouping,
    issues: () => data.issues,
    onError: (cause, issueId) => {
      const key = data.issues.find((row) => row.id === issueId)?.key ?? ""
      setNotice({
        kind: "move",
        message: t("issues.moveFailed", {
          key,
          reason: translateError(cause, t),
        }),
      })
    },
    onRefreshError: () => {
      setNotice({ kind: "refresh", message: t("errors.common.pageFailed") })
    },
    refresh: () => router.invalidate({ sync: true }),
  })

  // Canceled cards stay out of the way unless asked for, or unless the URL
  // already filters on them (then hiding the column would hide everything).
  const [showCanceled, setShowCanceled] = React.useState(false)
  // Inclusion of `canceled` keeps the column on screen no matter what the
  // toggle does. Offering "hide" in that state is a no-op, so the control
  // is omitted until the filter no longer forces it.
  const canceledForced = (query.status ?? []).includes("canceled")
  const canceledVisible = showCanceled || canceledForced
  const canceledCount = drag.issues.filter(
    (row) => row.status === "canceled",
  ).length
  const canToggleCanceled = grouping === "status" && !canceledForced

  const columns = ((): BoardColumnSpec[] => {
    const teamId = query.team
    const base: IssueComposerDefaults = teamId ? { teamId } : {}
    switch (grouping) {
      case "status":
        return statusOrder
          .filter((status) => status !== "canceled" || canceledVisible)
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
          ...data.members.map((member) => ({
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
          ...data.projects.map((project) => ({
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

  const [filtersOpen, setFiltersOpen] = React.useState(false)
  const [displayOpen, setDisplayOpen] = React.useState(false)

  if (!shell) return null
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        presence={<LivePresence users={presence} />}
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
            <IconButton
              label={t("issues.list")}
              nativeButton={false}
              render={
                <Link
                  search={serializeIssueQuery({
                    ...header.query,
                    layout: undefined,
                  })}
                  to="/issues"
                />
              }
              side="bottom"
            >
              <ListIcon />
            </IconButton>
          </>
        }
        textActions={
          <>
            <BoardDisplayOptions
              disabled={!header.current}
              grouping={grouping}
              open={displayOpen}
              query={header.query}
              onChange={setQuery}
              onOpenChange={setDisplayOpen}
            />
            {canToggleCanceled ? (
              <Button
                aria-pressed={canceledVisible}
                className="hidden text-muted-foreground sm:inline-flex"
                data-testid="board-toggle-canceled"
                variant="ghost"
                onClick={() => setShowCanceled((current) => !current)}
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
        crumbs={crumbs}
      />
      <ActiveFilterChips
        options={filterOptions}
        query={header.query}
        onChange={setQuery}
      />
      {notice ? (
        <div
          className={cn(
            "flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs/relaxed md:px-4",
            notice.kind === "move"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
          data-kind={notice.kind}
          data-testid="board-error"
          role="alert"
        >
          <span className="min-w-0 flex-1 truncate">{notice.message}</span>
          <IconButton
            label={t("issues.dismissError")}
            side="bottom"
            size="icon-sm"
            onClick={() => setNotice(null)}
          >
            <XIcon />
          </IconButton>
        </div>
      ) : null}
      {drag.issues.length === 0 ? (
        <p className="px-4 pt-6 text-center text-xs/relaxed text-muted-foreground">
          {filtered ? t("issues.emptyFiltered") : t("issues.empty")}
        </p>
      ) : null}
      <BoardKanban
        canceledCount={canceledCount}
        canceledVisible={canceledVisible}
        columns={columns}
        drag={drag}
        grouping={grouping}
        onStatusCycle={(cycled) => {
          // Same protocol as a drop: optimistic, one rule on failure.
          const status = nextIssueStatus(cycled.status)
          void drag.mutate(cycled.id, { status }, async () => {
            await updateIssueStatusFn({
              data: { issueId: cycled.id, status },
            })
          })
        }}
        onToggleCanceled={
          canToggleCanceled
            ? () => setShowCanceled((current) => !current)
            : undefined
        }
        onCreate={requestIssueComposer}
        rowModel={toIssueRow}
      />
    </div>
  )
}
