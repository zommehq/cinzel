import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import {
  AssigneePicker,
  CyclePicker,
  DueDatePicker,
  EstimatePicker,
  ParentPicker,
  PriorityPicker,
  ProjectPicker,
  pickerPriority,
  pickerStatus,
  StatusPicker,
} from "@/components/app/issue-property-pickers"
import { IssueLabelsPicker } from "@/components/app/label-picker"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { ListEmpty } from "@/components/app/my-issues-groups"
import {
  type NotificationItem,
  NotificationRow,
  notificationActorLabel,
  notificationSummary,
  relativeTime,
} from "@/components/app/notification-row"
import { PageHeader } from "@/components/app/page-header"
import {
  type PendingDecisionItem,
  PendingDecisionRow,
} from "@/components/app/pending-decision-row"
import { VirtualList } from "@/components/app/virtual-list"
import { Button, buttonVariants } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from "@/components/ui/empty"
import { Markdown, MentionMembersProvider } from "@/components/ui/markdown"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import type { Translate } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { activityKey } from "@/lib/issue-fields"
import { invalidateShellCache } from "@/lib/router-data-cache"
import {
  activeShortcutMode,
  isTypingTarget,
  pressedShortcut,
} from "@/lib/shortcuts"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import {
  addCommentFn,
  countUnreadFn,
  deleteNotificationsFn,
  getIssueFn,
  getNotificationFn,
  listMembersFn,
  listNotificationsFn,
  listPendingDecisionsFn,
  listProjectsFn,
  markAllReadFn,
  markNotificationsReadFn,
  markNotificationsUnreadFn,
} from "@/server/fns"
import CheckIcon from "~icons/tabler/check"
import ChevronRightIcon from "~icons/tabler/chevron-right"
import InboxIcon from "~icons/tabler/inbox"

const appRoute = getRouteApi("/_app")

/**
 * `filter` narrows the list to unread rows; `n` is the open notification
 * and `issue` the record it is about. Both ids travel in the URL so the
 * loader fetches the list and the detail in parallel, and so the detail
 * survives the row leaving an unread-only list once it is read.
 * `tab=decisions` switches the page to the pending-decisions queue
 * (CIN-133): a different surface over the same inbox entry point, so the
 * notification params play no part while it stands.
 */
type InboxSearch = {
  filter?: "unread"
  issue?: string
  n?: string
  tab?: "decisions"
}

type IssueDetail = Awaited<ReturnType<typeof getIssueFn>>
type Members = Awaited<ReturnType<typeof listMembersFn>>
type Projects = Awaited<ReturnType<typeof listProjectsFn>>

interface DetailData {
  detail: IssueDetail
  members: Members
  projects: Projects
}

/**
 * The open issue, or `null` when it is gone (deleted, other workspace). Only
 * the issue lookup maps to "unavailable"; a failing members or projects
 * fetch is an operational error and propagates to the route.
 */
async function loadDetail(issueId: string): Promise<DetailData | null> {
  const [detail, members, projects] = await Promise.all([
    getIssueFn({ data: { issueId } }).catch(() => null),
    listMembersFn(),
    listProjectsFn(),
  ])
  return detail ? { detail, members, projects } : null
}

type NotificationPage = Awaited<ReturnType<typeof listNotificationsFn>>
type NotificationCursor = NonNullable<NotificationPage["nextCursor"]>

/**
 * The first page under the filter plus, when `n` names a row that page
 * does not hold (read under `unread`, or older than the page), that row by
 * id (`getNotificationFn`, scoped to the actor). A row that is gone or not
 * the actor's answers "not found" and opens nothing.
 */
async function loadList(deps: { filter?: "unread"; n?: string }) {
  const page = await listNotificationsFn({
    data: { unreadOnly: deps.filter === "unread" },
  })
  const id = deps.n
  if (!id || page.items.some((row) => row.id === id)) {
    return { opened: null, page }
  }
  const opened = await getNotificationFn({ data: { id } }).catch(() => null)
  return { opened, page }
}

export const Route = createFileRoute("/_app/inbox")({
  // External arrivals (other tabs, MCP) land here first; a fresh count on
  // every entry is the expected behavior, not a 30 s-old badge.
  staleTime: 0,
  component: InboxPage,
  loader: async ({ deps }) => {
    const [list, detail, unread, decisions] = await Promise.all([
      loadList(deps),
      deps.issue ? loadDetail(deps.issue) : Promise.resolve(null),
      countUnreadFn(),
      deps.tab === "decisions" ? listPendingDecisionsFn({ data: {} }) : null,
    ])
    return {
      decisions,
      detail,
      opened: list.opened,
      page: list.page,
      unreadCount: unread.count,
    }
  },
  loaderDeps: ({ search }: { search: InboxSearch }) => ({
    filter: search.filter,
    issue: search.issue,
    n: search.n,
    tab: search.tab,
  }),
  validateSearch: (search: Record<string, unknown>): InboxSearch => ({
    ...(search.filter === "unread" ? { filter: "unread" as const } : {}),
    ...(typeof search.issue === "string" && search.issue
      ? { issue: search.issue }
      : {}),
    ...(typeof search.n === "string" && search.n ? { n: search.n } : {}),
    ...(search.tab === "decisions" ? { tab: "decisions" as const } : {}),
  }),
})

function InboxPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const { shell } = appRoute.useRouteContext()
  const { t, formatDateTime, locale } = useI18n()
  const hydrated = useHydrated()
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)

  const currentUserId = shell.authenticated ? shell.user.id : ""
  const unreadOnly = search.filter === "unread"
  const decisionsMode = search.tab === "decisions"

  /**
   * Pages after the first, fetched by cursor ("load more"). They belong to
   * one filter and are re-fetched to the same depth whenever the first page
   * reloads, so a row read, deleted or marked by any action shows its server
   * state on every page, and a fresh row shifting the page boundary never
   * opens a gap.
   */
  type Extra = {
    cursor: NotificationCursor | null
    depth: number
    filter: InboxSearch["filter"]
    rows: NotificationItem[]
  }
  const [extra, setExtraState] = useState<Extra>({
    cursor: null,
    depth: 0,
    filter: undefined,
    rows: [],
  })
  const extraRef = useRef(extra)
  const setExtra = (next: Extra | ((state: Extra) => Extra)) => {
    extraRef.current =
      typeof next === "function" ? next(extraRef.current) : next
    setExtraState(extraRef.current)
  }
  const [loadingMore, setLoadingMore] = useState(false)
  /** The list's own scroller; the rows are virtualized against it. */
  const [listScroller, setListScroller] = useState<HTMLUListElement | null>(
    null,
  )

  async function fetchPages(
    from: NotificationCursor,
    depth: number,
    filterUnread: boolean,
  ) {
    const rows: NotificationItem[] = []
    let cursor: NotificationCursor | null = from
    for (let index = 0; index < depth && cursor; index += 1) {
      const page: NotificationPage = await listNotificationsFn({
        data: { before: cursor, unreadOnly: filterUnread },
      })
      rows.push(...page.items)
      cursor = page.nextCursor
    }
    return { cursor, rows }
  }

  // Every fetch of extra pages captures the epoch of the first page it
  // extends: it moves on every reload of that page (same filter or not), on a
  // filter change and on a reset. A response from an older epoch is dropped
  // before it can touch `extra` (or publish an error): the rows it carries
  // start at a boundary that no longer exists, and the refresh below already
  // re-fetches from the new one.
  const epoch = useRef(0)
  const resetExtra = (filter: InboxSearch["filter"]) => {
    epoch.current += 1
    setExtra({ cursor: null, depth: 0, filter, rows: [] })
  }

  // Refresh the extra pages after every first-page reload. The effect keys on
  // the page object so every reload counts; the state is read through a ref
  // on purpose (its own writes must not re-run this). A first page without a
  // cursor (mark all under `unread`, deletions) means there is nothing after
  // it any more: the extras are dropped, not kept stale.
  const pageCursor = data.page.nextCursor
  const filter = search.filter
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the page object; extra is read through a ref
  useEffect(() => {
    epoch.current += 1
    const state = extraRef.current
    if (state.filter !== filter) {
      resetExtra(filter)
      return
    }
    if (state.depth === 0) return
    if (!pageCursor) {
      resetExtra(filter)
      return
    }
    const current = epoch.current
    void fetchPages(pageCursor, state.depth, filter === "unread").then(
      (next) => {
        if (current !== epoch.current) return
        setExtra({
          cursor: next.cursor,
          depth: state.depth,
          filter,
          rows: next.rows,
        })
      },
      (caught) => {
        if (current === epoch.current) setError(translateError(caught, t))
      },
    )
  }, [data.page, pageCursor, filter])

  async function loadMore() {
    const from = extra.depth > 0 ? extra.cursor : data.page.nextCursor
    if (!from || loadingMore) return
    setLoadingMore(true)
    setError(null)
    const current = epoch.current
    try {
      const next = await fetchPages(from, 1, unreadOnly)
      if (current !== epoch.current) return
      setExtra((state) => ({
        cursor: next.cursor,
        depth: state.depth + 1,
        filter: state.filter,
        rows: [...state.rows, ...next.rows],
      }))
    } catch (caught) {
      if (current === epoch.current) setError(translateError(caught, t))
    } finally {
      setLoadingMore(false)
    }
  }

  const hasMore =
    extra.depth > 0 ? extra.cursor !== null : data.page.nextCursor !== null

  const emptyTitle =
    data.unreadCount === 0 ? t("inbox.caughtUp") : t("inbox.select")
  const emptyDescription = (() => {
    const count = data.unreadCount
    if (count === 0) return t("inbox.select")
    if (count === 1) return t("inbox.unreadCountOne")
    return t("inbox.unreadCountMany", { count })
  })()

  /** First page plus the loaded extra pages, one row per id. */
  const items = useMemo(() => {
    const seen = new Set<string>()
    const rows: NotificationItem[] = []
    for (const row of [...data.page.items, ...extra.rows]) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(row)
    }
    return rows
  }, [data.page.items, extra.rows])

  /**
   * The open row: from the list when it is there, else the loader's by-id
   * lookup (`opened`), else the session snapshot kept since it was opened
   * (bridges the moment between a mutation and the reload). Whatever the
   * server last said about it refreshes the snapshot, and the mutations below
   * update it in place so `U` and delete keep a target.
   */
  const [pinned, setPinned] = useState<NotificationItem | null>(null)
  const resolved = useMemo(() => {
    const id = search.n
    if (!id) return null
    const listed = items.find((row) => row.id === id)
    if (listed) return listed
    const opened = data.opened
    return opened?.id === id ? opened : null
  }, [search.n, items, data.opened])
  useEffect(() => {
    if (resolved) setPinned(resolved)
  }, [resolved])
  const selected = (() => {
    const id = search.n
    if (!id) return null
    if (resolved) return resolved
    return pinned?.id === id ? pinned : null
  })()
  const pinAs = (id: string, readAt: Date | null) =>
    setPinned((row) => (row?.id === id ? { ...row, readAt } : row))

  /**
   * Under the unread filter a row that is read leaves the list, and it can
   * leave as soon as the write returns (the server function response carries
   * fresh loader data). Releasing focus before the write keeps the removal
   * of a focused node out of the reconcile; the neighbour row (next, else
   * previous) is remembered and focused once the list settles
   * (`restoreFocus`), falling back to the list heading when no row is left.
   * Without `id`, any focused row is released (mark all).
   */
  const focusAfter = useRef<string | null | undefined>(undefined)
  const listHeading = useRef<HTMLHeadingElement | null>(null)
  function releaseFocus(id?: string) {
    if (!unreadOnly) return
    const active = document.activeElement as HTMLElement | null
    const selector = id
      ? `[data-notification-id="${id}"]`
      : "[data-notification-id]"
    const row = active?.closest<HTMLElement>(selector)
    if (!row) return
    // The neighbour comes from the data, not the DOM: the list is
    // virtualized, so the row's sibling can be a spacer.
    const index = items.findIndex(
      (candidate) => candidate.id === row.dataset.notificationId,
    )
    const neighbour = index < 0 ? null : (items[index + 1] ?? items[index - 1])
    focusAfter.current = neighbour?.id ?? null
    active?.blur()
  }
  function restoreFocus() {
    if (focusAfter.current === undefined) return
    const id = focusAfter.current
    focusAfter.current = undefined
    const row = id
      ? document.querySelector<HTMLElement>(`[data-notification-id="${id}"] a`)
      : null
    ;(row ?? listHeading.current)?.focus()
  }
  /**
   * After opening, focus lands on the heading of whatever the detail pane
   * shows: the issue title, the project pane or the "unavailable" notice.
   */
  function focusDetail() {
    document
      .querySelector<HTMLElement>(
        '[data-testid="inbox-detail"] [data-focus-target]',
      )
      ?.focus()
  }

  /** Mobile: the detail replaces the list while a notification is open. */
  const detailOpen = Boolean(search.n || search.issue)
  const listSearch = (): InboxSearch => (unreadOnly ? { filter: "unread" } : {})

  /** Ages are client-only (`relativeTime`); the clock ticks once a minute. */
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const age = (item: NotificationItem) =>
    hydrated ? relativeTime(new Date(item.createdAt), now, locale) : ""

  async function run(action: () => Promise<unknown>) {
    setPending(true)
    setError(null)
    try {
      await action()
      await router.invalidate({ sync: true })
      return true
    } catch (caught) {
      setError(translateError(caught, t))
      return false
    } finally {
      setPending(false)
      restoreFocus()
    }
  }

  const summaryOf = (item: NotificationItem | null) =>
    item ? notificationSummary(item, t, currentUserId) : ""
  /** The other filter, keeping whatever is open in the detail pane. */
  const filterSearch = (next: InboxSearch["filter"]): InboxSearch => ({
    ...(next ? { filter: next } : {}),
    ...(search.issue ? { issue: search.issue } : {}),
    ...(search.n ? { n: search.n } : {}),
  })

  const targetOf = (item: NotificationItem): InboxSearch => ({
    ...listSearch(),
    ...(item.issue ? { issue: item.issue.id } : {}),
    n: item.id,
  })

  // A notification reached by URL (reload, shared link) is read on arrival.
  // `arrivedAt` makes it fire once per selection, so `U` can put the open
  // row back to unread without this effect reading it again.
  const arrivedAt = useRef<string | null>(null)

  /**
   * Opening marks the row read first, then navigates, so the loader of the
   * destination already sees `readAt` set: one load, no flash of the unread
   * dot. Modified clicks (new tab) keep the anchor's own behaviour.
   */
  function open(item: NotificationItem, event: React.MouseEvent) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return
    }
    event.preventDefault()
    void (async () => {
      setError(null)
      if (item.readAt === null) {
        arrivedAt.current = item.id
        releaseFocus(item.id)
        try {
          await markNotificationsReadFn({ data: { ids: [item.id] } })
          // Navigating does not invalidate: refresh the unread badge.
          invalidateShellCache()
          setPinned({ ...item, readAt: new Date() })
        } catch (caught) {
          setError(translateError(caught, t))
        }
      } else {
        setPinned(item)
      }
      await navigate({ search: targetOf(item), to: "/inbox" })
      focusAfter.current = undefined
      focusDetail()
    })()
  }

  const arrivalId =
    hydrated && selected && selected.readAt === null && selected.id === search.n
      ? selected.id
      : null
  // biome-ignore lint/correctness/useExhaustiveDependencies: fires once per arrival id
  useEffect(() => {
    if (!arrivalId || arrivalId === arrivedAt.current) return
    arrivedAt.current = arrivalId
    void run(() => markNotificationsReadFn({ data: { ids: [arrivalId] } }))
  }, [arrivalId])

  function toggleRead(item: NotificationItem) {
    const wasUnread = item.readAt === null
    void run(async () => {
      if (wasUnread) {
        releaseFocus(item.id)
        await markNotificationsReadFn({ data: { ids: [item.id] } })
        pinAs(item.id, new Date())
      } else {
        await markNotificationsUnreadFn({ data: { ids: [item.id] } })
        pinAs(item.id, null)
      }
    })
  }

  async function remove(item: NotificationItem) {
    const wasOpen = search.n === item.id
    const ok = await run(async () => {
      releaseFocus(item.id)
      await deleteNotificationsFn({ data: { ids: [item.id] } })
      setPinned((row) => (row?.id === item.id ? null : row))
    })
    if (ok && wasOpen) {
      await navigate({ search: listSearch(), to: "/inbox" })
    }
  }

  // Linear's inbox keys on the row in focus, else on the open one: `U`
  // toggles read, `Backspace` (or `Delete`) removes it. The listener reads
  // the latest handlers through a ref.
  const keyState = useRef({
    decisionsMode,
    items,
    remove,
    selected,
    toggleRead,
  })
  keyState.current = { decisionsMode, items, remove, selected, toggleRead }
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.metaKey || event.ctrlKey) return
      if (activeShortcutMode() === "off") return
      if (isTypingTarget(event.target, event)) return
      const state = keyState.current
      // The queue tab has no notification rows; the inbox keys stay silent.
      if (state.decisionsMode) return
      const focusedId = (event.target as HTMLElement | null)?.closest?.(
        "[data-notification-id]",
      ) as HTMLElement | null
      const row = focusedId
        ? (state.items.find(
            (candidate) => candidate.id === focusedId.dataset.notificationId,
          ) ?? state.selected)
        : state.selected
      if (!row) return
      const key = event.key.toLowerCase()
      if (pressedShortcut(event) === "u") {
        event.preventDefault()
        state.toggleRead(row)
      } else if (!event.altKey && (key === "backspace" || key === "delete")) {
        event.preventDefault()
        void state.remove(row)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        actions={
          <IconButton
            data-testid="inbox-mark-all-read"
            disabled={pending || data.unreadCount === 0}
            label={t("inbox.markAllRead")}
            onClick={() =>
              void run(async () => {
                releaseFocus()
                await markAllReadFn()
                setPinned((row) =>
                  row && row.readAt === null
                    ? { ...row, readAt: new Date() }
                    : row,
                )
              })
            }
            side="bottom"
          >
            <CheckIcon />
          </IconButton>
        }
        crumbs={[{ label: t("inbox.title") }]}
        headingRef={listHeading}
        tabs={
          <Tabs
            onValueChange={(value) =>
              void navigate({
                search:
                  value === "decisions"
                    ? { tab: "decisions" as const }
                    : filterSearch(value === "unread" ? "unread" : undefined),
                to: "/inbox",
              })
            }
            value={decisionsMode ? "decisions" : unreadOnly ? "unread" : "all"}
          >
            <TabsList aria-label={t("inbox.filterAria")}>
              <TabsTrigger data-testid="inbox-tab-all" value="all">
                {t("inbox.all")}
              </TabsTrigger>
              <TabsTrigger data-testid="inbox-tab-unread" value="unread">
                {t("inbox.unread")}
              </TabsTrigger>
              <TabsTrigger data-testid="inbox-tab-decisions" value="decisions">
                {t("inbox.decisions")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />
      {decisionsMode ? (
        <PendingDecisionsSection
          formatDateTime={formatDateTime}
          hydrated={hydrated}
          locale={locale}
          now={now}
          page={data.decisions ?? { items: [], nextCursor: null }}
          t={t}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <section
            aria-label={t("inbox.title")}
            className={cn(
              "min-h-0 flex-col md:flex md:w-80 md:shrink-0 md:border-border md:border-r",
              detailOpen ? "hidden" : "flex flex-1 md:flex-none",
            )}
            data-testid="inbox-list"
          >
            {error ? (
              <p className="px-3 py-2 text-destructive text-xs" role="alert">
                {error}
              </p>
            ) : null}
            {items.length > 0 ? (
              <ul
                className="min-h-0 flex-1 overflow-auto"
                // Past `VIRTUAL_MIN_COUNT` rows only the window is mounted; the
                // full count stays readable here.
                data-row-count={items.length}
                data-testid="inbox-rows"
                ref={setListScroller}
              >
                <VirtualList
                  estimateSize={56}
                  items={items}
                  keyOf={(item) => item.id}
                  renderItem={(item) => (
                    <NotificationRow
                      active={search.n === item.id}
                      age={age(item)}
                      ageTitle={
                        hydrated ? formatDateTime(new Date(item.createdAt)) : ""
                      }
                      currentUserId={currentUserId}
                      item={item}
                      onDelete={(row) => void remove(row)}
                      onOpen={open}
                      onToggleRead={toggleRead}
                      t={t}
                      target={targetOf(item)}
                    />
                  )}
                  scrollElement={listScroller}
                  spacer="li"
                />
              </ul>
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia aria-hidden="true" variant="icon">
                    <InboxIcon />
                  </EmptyMedia>
                  <EmptyDescription>
                    {unreadOnly ? t("inbox.emptyUnread") : t("inbox.empty")}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            {hasMore ? (
              <div className="flex shrink-0 justify-center border-border border-t p-2">
                <Button
                  data-testid="inbox-load-more"
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                  size="default"
                  type="button"
                  variant="outline"
                >
                  {t("inbox.loadMore")}
                </Button>
              </div>
            ) : null}
          </section>
          <section
            className={cn(
              "min-h-0 flex-1 flex-col overflow-auto md:flex",
              detailOpen ? "flex" : "hidden",
            )}
            data-testid="inbox-detail"
          >
            <div className="flex h-12 shrink-0 items-center border-border border-b px-2 md:hidden">
              <Link
                className={buttonVariants({ size: "sm", variant: "ghost" })}
                data-testid="inbox-back"
                search={listSearch()}
                to="/inbox"
              >
                <ChevronRightIcon className="rotate-180" />
                <span>{t("nav.back")}</span>
              </Link>
            </div>
            {data.detail ? (
              // Mention chips in the pane show the members' current names.
              <MentionMembersProvider members={data.detail.members}>
                <InboxIssuePane
                  currentUserId={currentUserId}
                  data={data.detail}
                  notification={selected}
                  onError={setError}
                />
              </MentionMembersProvider>
            ) : selected?.project ? (
              <div className="p-6" data-testid="inbox-project">
                <h2
                  className="font-medium text-sm leading-snug outline-none"
                  data-focus-target=""
                  data-testid="inbox-project-title"
                  tabIndex={-1}
                >
                  {selected.project.name}
                </h2>
                <p className="mt-1 text-xs/relaxed">
                  <span className="font-medium">
                    {notificationActorLabel(selected, t)}
                  </span>
                  <AgentBadge member={selected.actor} /> {summaryOf(selected)}
                </p>
                <Link
                  className={cn(buttonVariants({ variant: "outline" }), "mt-4")}
                  params={{ projectId: selected.project.id }}
                  to="/projects/$projectId"
                >
                  {t("inbox.openProject")}
                </Link>
              </div>
            ) : selected?.decisionTarget ? (
              // A draft-review or clarification notice: the decision happens
              // on the run/intake page, reached through the same routes and
              // permissions the pending-decisions queue uses. The target id
              // is server-confirmed for this recipient (`decisionTarget`);
              // the pane adds no record data of its own.
              <div className="p-6" data-testid="inbox-decision">
                <h2
                  className="font-medium text-sm leading-snug outline-none"
                  data-focus-target=""
                  data-testid="inbox-decision-title"
                  tabIndex={-1}
                >
                  {t(
                    selected.decisionTarget.kind === "run"
                      ? "pendingDecision.agentDraft"
                      : "pendingDecision.intakeClarification",
                  )}
                </h2>
                <p className="mt-1 text-xs/relaxed">
                  <span className="font-medium">
                    {notificationActorLabel(selected, t)}
                  </span>
                  <AgentBadge member={selected.actor} /> {summaryOf(selected)}
                </p>
                {selected.decisionTarget.kind === "run" ? (
                  <Link
                    className={cn(
                      buttonVariants({ variant: "outline" }),
                      "mt-4",
                    )}
                    data-testid="inbox-decision-link"
                    params={{ runId: selected.decisionTarget.id }}
                    to="/assistant/runs/$runId"
                  >
                    {t("pendingDecision.openRun")}
                  </Link>
                ) : (
                  <Link
                    className={cn(
                      buttonVariants({ variant: "outline" }),
                      "mt-4",
                    )}
                    data-testid="inbox-decision-link"
                    params={{ intakeId: selected.decisionTarget.id }}
                    to="/intakes/$intakeId"
                  >
                    {t("pendingDecision.openIntake")}
                  </Link>
                )}
              </div>
            ) : search.issue ? (
              <div className="flex flex-1 items-center justify-center p-8 text-muted-foreground text-xs">
                <p
                  className="outline-none"
                  data-focus-target=""
                  data-testid="inbox-unavailable"
                  tabIndex={-1}
                >
                  {t("inbox.issueUnavailable")}
                </p>
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center p-8">
                <ListEmpty
                  description={emptyDescription}
                  icon={InboxIcon}
                  title={emptyTitle}
                />
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

/**
 * The open issue beside the list: the same property pickers the detail
 * page mounts (they invalidate the router on write, which reloads this
 * route's loader), the description read-only, activity and comments with
 * the comment box. Title and description editing stay on the full page,
 * reached through "Open issue".
 */
function InboxIssuePane({
  currentUserId,
  data,
  notification,
  onError,
}: {
  currentUserId: string
  data: DetailData
  notification: NotificationItem | null
  onError: (message: string | null) => void
}) {
  const router = useRouter()
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const [body, setBody] = useState("")
  const [posting, setPosting] = useState(false)
  const issue = data.detail.issue
  const activity = data.detail.activity.filter(
    (event) => event.type !== "issue.commented",
  )
  const subIssueIds = issue.subIssues.map((row) => row.id)

  async function comment(event: React.FormEvent) {
    event.preventDefault()
    if (!body.trim()) return
    setPosting(true)
    onError(null)
    try {
      await addCommentFn({ data: { body, issueId: issue.id } })
      setBody("")
      await router.invalidate({ sync: true })
    } catch (caught) {
      onError(translateError(caught, t))
    } finally {
      setPosting(false)
    }
  }

  return (
    <article
      className="flex min-w-0 flex-1 flex-col px-4 py-4 md:px-6"
      data-issue-id={issue.id}
      data-notification-read={
        notification
          ? notification.readAt === null
            ? "false"
            : "true"
          : undefined
      }
      data-testid="inbox-issue"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <p className="text-muted-foreground">
          <span>{issue.key}</span>
          {notification ? (
            <span>
              {" · "}
              {notification.actor?.name || t("inbox.someone")}
              <AgentBadge member={notification.actor} />{" "}
              {notificationSummary(notification, t, currentUserId)}
            </span>
          ) : null}
        </p>
        <Link
          className={buttonVariants({ size: "sm", variant: "outline" })}
          data-testid="inbox-open-issue"
          params={{ issueId: issue.id }}
          to="/issues/$issueId"
        >
          {t("inbox.openIssue")}
        </Link>
      </div>
      <h2
        className="mt-2 font-medium text-sm leading-snug outline-none"
        data-focus-target=""
        data-testid="inbox-issue-title"
        tabIndex={-1}
      >
        {issue.title}
      </h2>
      {issue.description ? (
        <Markdown
          className="mt-2 text-xs/relaxed text-foreground/90"
          source={issue.description}
        />
      ) : null}
      <dl
        className="mt-4 grid grid-cols-1 gap-x-6 gap-y-1 border-border border-y py-3 text-xs sm:grid-cols-2"
        data-testid="inbox-issue-properties"
      >
        <PropertyRow label={t("issue.status")}>
          <StatusPicker issueId={issue.id} value={pickerStatus(issue.status)} />
        </PropertyRow>
        <PropertyRow label={t("issue.priority")}>
          <PriorityPicker
            issueId={issue.id}
            value={pickerPriority(issue.priority)}
          />
        </PropertyRow>
        <PropertyRow label={t("issue.assignee")}>
          <AssigneePicker
            issueId={issue.id}
            members={data.members}
            value={issue.assigneeUserId}
          />
        </PropertyRow>
        <PropertyRow label={t("issue.project")}>
          <ProjectPicker
            currentName={issue.projectName}
            issueId={issue.id}
            projects={data.projects}
            value={issue.projectId}
          />
        </PropertyRow>
        <PropertyRow label={t("issue.cycle")}>
          <CyclePicker
            issueId={issue.id}
            teamId={issue.teamId}
            value={issue.cycle}
          />
        </PropertyRow>
        <PropertyRow label={t("issue.labels")}>
          <IssueLabelsPicker issueId={issue.id} value={issue.labels} />
        </PropertyRow>
        <PropertyRow label={t("issue.dueDate")}>
          <DueDatePicker issueId={issue.id} value={issue.dueDate} />
        </PropertyRow>
        <PropertyRow label={t("issue.estimate")}>
          <EstimatePicker issueId={issue.id} value={issue.estimate} />
        </PropertyRow>
        <PropertyRow label={t("issue.parent")}>
          <ParentPicker
            issueId={issue.id}
            subIssueIds={subIssueIds}
            value={issue.parent}
          />
        </PropertyRow>
      </dl>
      <section className="mt-4" data-testid="inbox-issue-activity">
        <h3 className="mb-2 font-medium text-xs">{t("issue.activity")}</h3>
        {hydrated ? (
          <>
            <ul className="flex flex-col gap-2">
              {activity.map((event) => (
                <li className="text-muted-foreground text-xs" key={event.id}>
                  <span className="text-foreground">
                    {event.actorName ?? t("inbox.someone")}
                  </span>
                  <AgentBadge member={{ kind: event.actorUserKind }} />
                  {` ${t(activityKey(event.type))} · ${formatDateTime(
                    new Date(event.createdAt),
                  )}`}
                </li>
              ))}
            </ul>
            <ul className="mt-2 flex flex-col gap-2">
              {data.detail.comments.map((row) => (
                <li
                  className="rounded-md border border-border p-2 text-xs/relaxed"
                  data-testid="inbox-comment"
                  key={row.id}
                >
                  <p className="text-muted-foreground text-xs">
                    <MemberAvatar
                      member={{
                        image: row.authorImage,
                        kind: row.authorKind,
                        name: row.authorName,
                      }}
                      size="xs"
                    />
                    {row.authorName}
                    <AgentBadge member={{ kind: row.authorKind }} />
                    {" · "}
                    {formatDateTime(new Date(row.createdAt))}
                  </p>
                  <Markdown className="text-xs/relaxed" source={row.body} />
                </li>
              ))}
            </ul>
          </>
        ) : null}
        <form className="mt-3" onSubmit={(event) => void comment(event)}>
          <Textarea
            aria-label={t("issue.commentPlaceholder")}
            id="inbox-comment"
            name="comment"
            onChange={(event) => setBody(event.currentTarget.value)}
            placeholder={t("issue.commentPlaceholder")}
            value={body}
          />
          <Button
            className="mt-2"
            disabled={posting || !body.trim()}
            size="default"
            type="submit"
          >
            {t("issue.comment")}
          </Button>
        </form>
      </section>
    </article>
  )
}

/** Label column plus the picker; `dt`/`dd` keep the grid a definition list. */
function PropertyRow({
  children,
  label,
}: {
  children: React.ReactNode
  label: string
}) {
  return (
    <div className="grid grid-cols-[80px_minmax(0,1fr)] items-center gap-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

type DecisionsPage = Awaited<ReturnType<typeof listPendingDecisionsFn>>

/** Extra pages of the queue, kept to one tab open (CIN-136). */
interface DecisionsExtra {
  cursor: string | null
  depth: number
  rows: PendingDecisionItem[]
}

/**
 * The pending-decisions tab (CIN-133, paginated by CIN-136): the queue
 * derived by `listPendingDecisionsFn`, oldest wait first, first page from
 * the loader and more on demand. Rows link to the records where the
 * decisions happen; nothing here writes, and resolving an item anywhere
 * else simply leaves it out of the next load.
 *
 * Pages after the first belong to one tab open and are re-fetched to the
 * same depth whenever the first page reloads, like the notification list:
 * an item resolved between loads leaves every page, a response from an
 * older epoch is dropped before it can re-insert it, and the loaded depth
 * (and its cursor) survives so the later pages stay reachable.
 */
function PendingDecisionsSection(props: {
  formatDateTime: (value: Date) => string
  hydrated: boolean
  locale: string
  now: Date
  page: DecisionsPage
  t: Translate
}) {
  const { formatDateTime, hydrated, locale, now, page, t } = props
  const [scroller, setScroller] = useState<HTMLUListElement | null>(null)
  const [extra, setExtraState] = useState<DecisionsExtra>({
    cursor: null,
    depth: 0,
    rows: [],
  })
  const extraRef = useRef(extra)
  const setExtra = (
    next: DecisionsExtra | ((state: DecisionsExtra) => DecisionsExtra),
  ) => {
    extraRef.current =
      typeof next === "function" ? next(extraRef.current) : next
    setExtraState(extraRef.current)
  }
  const [error, setError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  // While a revalidation refetch of the extra pages is in flight the held
  // rows and cursor are of the previous generation: pagination is blocked
  // until the refresh lands, so no click composes from a stale cursor.
  const [refreshing, setRefreshing] = useState(false)

  // Every fetch of extra pages captures the epoch it started from: it moves
  // on every reload of the first page and on unmount. A response from an
  // older epoch (or a component that is gone) is dropped before it touches
  // the rows — the refresh below already re-fetches from the new boundary.
  const epoch = useRef(0)
  const mounted = useRef(true)
  // The body re-arms the flag: a dev-mode remount (StrictMode) runs the
  // cleanup once without recreating the ref, and a one-shot cleanup would
  // leave a mounted component reading as gone forever.
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const accepts = (current: number) =>
    current === epoch.current && mounted.current

  async function fetchPages(from: string, depth: number) {
    const rows: PendingDecisionItem[] = []
    let cursor: string | null = from
    for (let index = 0; index < depth && cursor; index += 1) {
      const next: DecisionsPage = await listPendingDecisionsFn({
        data: { cursor },
      })
      rows.push(...next.items)
      cursor = next.nextCursor
    }
    return { cursor, rows }
  }

  // Refresh the extra pages after every first-page reload. The effect keys
  // on the page object so every reload counts; the state is read through a
  // ref on purpose (its own writes must not re-run this). A first page
  // without a cursor (everything resolved meanwhile) means there is nothing
  // after it any more: the extras are dropped, not kept stale.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the page object; extra is read through a ref
  useEffect(() => {
    epoch.current += 1
    // The epoch moved: a "load more" still in flight belongs to a dead
    // generation. Its answer is dropped before it touches the rows, and its
    // in-flight flag must not gate the button for the new generation — the
    // refresh owns the queue indicator from here (`refreshing`), and its
    // failure path below hands the button back.
    setLoadingMore(false)
    const state = extraRef.current
    // The flag always describes this generation: an in-flight refresh of an
    // older one is over for the UI (its answer is dropped anyway).
    setRefreshing(state.depth > 0 && page.nextCursor !== null)
    if (state.depth === 0) return
    if (!page.nextCursor) {
      setExtra({ cursor: null, depth: 0, rows: [] })
      return
    }
    const current = epoch.current
    void fetchPages(page.nextCursor, state.depth).then(
      (next) => {
        if (!accepts(current)) return
        setRefreshing(false)
        setExtra({
          cursor: next.cursor,
          depth: state.depth,
          rows: next.rows,
        })
      },
      (caught) => {
        if (accepts(current)) {
          setRefreshing(false)
          // The first page moved and its extra pages could not be re-read,
          // so the parity of the held cursor with the new boundary cannot be
          // proven: whether the depth was only pre-raised by an in-flight
          // click (cursor null — `hasMore` would read a finished queue with
          // rows cut short) or a cursor of the previous boundary is held,
          // nothing may compose from it. Drop the extras, mirroring
          // loadMore's own failure path — the next click re-requests the
          // page from the current first page. The alert keeps the failure
          // visible; a successful refresh keeps the pages instead.
          setExtra({ cursor: null, depth: 0, rows: [] })
          setError(translateError(caught, t))
        }
      },
    )
  }, [page])

  // The depth is raised before the fetch, not after it: if the first page
  // revalidates while this fetch is in flight, the refresh below must see
  // the page already asked for and re-fetch it from the new boundary — a
  // response of the current epoch alone composes the queue, and the only
  // way a generation with an in-flight extra page survives a revalidation
  // is the refresh re-issuing it. On failure the depth goes back.
  async function loadMore() {
    const from = extra.depth > 0 ? extra.cursor : page.nextCursor
    if (!from || loadingMore) return
    setLoadingMore(true)
    setError(null)
    const current = epoch.current
    setExtra((state) => ({ ...state, depth: state.depth + 1 }))
    try {
      const next = await fetchPages(from, 1)
      if (!accepts(current)) return
      setExtra((state) => ({
        cursor: next.cursor,
        depth: state.depth,
        rows: [...state.rows, ...next.rows],
      }))
    } catch (caught) {
      // A rollback of the depth only belongs to this generation: after a
      // revalidation the refresh owns the state (its own failure path).
      if (accepts(current)) {
        setExtra((state) => ({ ...state, depth: state.depth - 1 }))
        setError(translateError(caught, t))
      }
    } finally {
      // The flag belongs to this generation alone. A superseded "load more"
      // whose answer was dropped must not re-enable the button while a
      // valid retry holds it; the refresh took the flag when it moved the
      // epoch, and every live path (success or catch of the current
      // generation) clears it here.
      if (accepts(current)) setLoadingMore(false)
    }
  }

  const hasMore =
    loadingMore ||
    (extra.depth > 0 ? extra.cursor !== null : page.nextCursor !== null)

  /** First page plus the loaded extra pages, one row per waiting thing. */
  const items = useMemo(() => {
    const seen = new Set<string>()
    const rows: PendingDecisionItem[] = []
    for (const row of [...page.items, ...extra.rows]) {
      // The queue's row identity is kind plus id: ids can coincide across
      // sources, and the cursor pages by that same pair.
      const key = `${row.kind}:${row.id}`
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(row)
    }
    return rows
  }, [page.items, extra.rows])

  return (
    <section
      aria-label={t("pendingDecision.title")}
      className="flex min-h-0 flex-1 flex-col"
      data-testid="pending-decisions"
    >
      {error ? (
        <p className="px-3 py-2 text-destructive text-xs" role="alert">
          {error}
        </p>
      ) : null}
      {items.length > 0 ? (
        <>
          <ul
            className="min-h-0 flex-1 overflow-auto"
            data-row-count={items.length}
            data-testid="pending-decision-rows"
            ref={setScroller}
          >
            <VirtualList
              estimateSize={56}
              items={items}
              keyOf={(item) => `${item.kind}:${item.id}`}
              renderItem={(item) => (
                <PendingDecisionRow
                  item={item}
                  t={t}
                  waiting={
                    hydrated
                      ? t("pendingDecision.waitingSince", {
                          when: relativeTime(
                            new Date(item.createdAt),
                            now,
                            locale,
                          ),
                        })
                      : ""
                  }
                  waitingTitle={
                    hydrated ? formatDateTime(new Date(item.createdAt)) : ""
                  }
                />
              )}
              scrollElement={scroller}
              spacer="li"
            />
          </ul>
          {hasMore ? (
            <div className="flex shrink-0 justify-center border-border border-t p-2">
              <Button
                data-testid="pending-decisions-load-more"
                disabled={loadingMore || refreshing}
                onClick={() => void loadMore()}
                size="default"
                type="button"
                variant="outline"
              >
                {t("inbox.loadMore")}
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyMedia aria-hidden="true" variant="icon">
              <InboxIcon />
            </EmptyMedia>
            <EmptyDescription>{t("pendingDecision.empty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </section>
  )
}
