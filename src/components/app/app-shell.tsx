import {
  getRouteApi,
  Outlet,
  useLocation,
  useRouter,
} from "@tanstack/react-router"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AssistantPanelProvider } from "@/components/app/assistant-panel"
import { CommandMenu } from "@/components/app/command-menu"
import { FavoritesBar } from "@/components/app/favorites-bar"
import { HeaderUtilitiesContext } from "@/components/app/header-utilities"
import { IconSpriteProvider } from "@/components/app/icon-sprite"
import {
  IssueComposer,
  type IssueComposerInput,
} from "@/components/app/issue-composer"
import { SettingsDialog } from "@/components/app/settings/settings-dialog"
import { rememberLastAppRoute } from "@/components/app/settings-nav"
import type {
  SidebarCycle,
  SidebarTreeTeam,
  SidebarTreeWorkspace,
  SidebarView,
} from "@/components/app/sidebar-tree"
import { StaleTabNotice } from "@/components/app/stale-tab-notice"
import { PageScrollProvider } from "@/components/app/virtual-list"
import { AppSidebar } from "@/components/app-sidebar"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  SidebarInset,
  SidebarProvider,
  useSidebar,
} from "@/components/ui/sidebar"
import { Toaster } from "@/components/ui/sonner"
import { APP_NAME } from "@/lib/chrome"
import { useI18n } from "@/lib/i18n/context"
import { menuPathname, parseIssueQuery } from "@/lib/issue-query"
import {
  type Preferences,
  type PreferenceValue,
  preferenceSpec,
  SHORTCUT_MODE_KEY,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_WIDTH_KEY,
  type SidebarResizeResult,
  sidebarSectionKey,
  teamCyclesKey,
  teamSectionKey,
} from "@/lib/preference-fields"
import { shellCacheGeneration } from "@/lib/router-data-cache"
import {
  ShortcutModeContext,
  type ShortcutModeState,
} from "@/lib/shortcut-mode-context"
import {
  isShortcutMode,
  registerShortcuts,
  registerSidebarToggleShortcut,
  type ShortcutMode,
  setActiveShortcutMode,
} from "@/lib/shortcuts"
import { shouldReloadSidebar } from "@/lib/sidebar-reload-policy"
import {
  countUnreadFn,
  listCyclesFn,
  listViewsFn,
  setPreferenceFn,
} from "@/server/fns"
import MenuIcon from "~icons/tabler/menu-2"
import XIcon from "~icons/tabler/x"

export type AppShellTeam = SidebarTreeTeam
export type AppShellWorkspace = SidebarTreeWorkspace
export type { SidebarView } from "@/components/app/sidebar-tree"

/**
 * Property values a page can ask the composer to start from: the group a
 * `+` was clicked in, the team of the current list. Dispatched as a window
 * event so any page can open the shell's composer without threading a
 * callback through the route context.
 */
export interface IssueComposerDefaults {
  assigneeUserId?: string | null
  /** Pre-selects the cycle, e.g. the cycle page's own "+" (team must match). */
  cycleId?: string | null
  labelIds?: string[]
  priority?: string
  projectId?: string | null
  status?: string
  teamId?: string
}

const composerRequestEvent = "cinzel:compose"

export function requestIssueComposer(defaults: IssueComposerDefaults = {}) {
  window.dispatchEvent(
    new CustomEvent<IssueComposerDefaults>(composerRequestEvent, {
      detail: defaults,
    }),
  )
}

const appRoute = getRouteApi("/_app")
const teamsSectionKey = sidebarSectionKey("teams")

/** The mobile drawer trigger; utilities live in the page header. */
function MobileStrip() {
  const { t } = useI18n()
  const { isMobile, openMobile, toggleSidebar } = useSidebar()
  if (!isMobile) return null
  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-1 border-border border-b px-2">
      <Button
        aria-label={openMobile ? t("nav.closeNav") : t("nav.openNav")}
        data-testid="mobile-nav-toggle"
        onClick={toggleSidebar}
        size="icon"
        type="button"
        variant="ghost"
      >
        {openMobile ? <XIcon /> : <MenuIcon />}
      </Button>
    </div>
  )
}

/**
 * The signed-in shell: `SidebarProvider` + `AppSidebar` (inset) +
 * `SidebarInset`, the issue composer, the ⌘K menu and the assistant panel
 * provider. It owns the sidebar's data (saved views, unread count, cycles
 * per team), the collapse state and the user's sidebar preferences.
 */
export function AppShell(props: {
  children?: React.ReactNode
  teams: AppShellTeam[]
  userEmail: string
  userName: string
  workspace: AppShellWorkspace
  workspaces: AppShellWorkspace[]
  onCreateIssue: (input: IssueComposerInput) => Promise<{ id: string }>
  onSelectWorkspace: (workspaceId: string) => Promise<void>
}) {
  const { t } = useI18n()
  const pathname = useLocation({ select: (location) => location.pathname })
  // An old `/settings/...` deep link opens the settings modal over the last
  // app route (pathname and search, `?team=` included).
  const appHref = useLocation({
    select: (location) => `${location.pathname}${location.searchStr}`,
  })
  useEffect(() => {
    rememberLastAppRoute(appHref)
  }, [appHref])
  // The location search is read through `parseIssueQuery` so the sidebar
  // agrees with the list whether the router hands it raw strings or the
  // validated arrays.
  const search = useLocation({
    select: (location) => location.search as Record<string, unknown>,
  })
  const query = useMemo(() => parseIssueQuery(search), [search])
  const activeTeamId: string | null = query.team ?? null
  // "My issues" is the `/my-issues` route. A filtered list stays on All issues.
  const mineActive =
    pathname === "/my-issues" || pathname.startsWith("/my-issues/")

  const [composerOpen, setComposerOpen] = useState(false)
  const [composerDefaults, setComposerDefaults] =
    useState<IssueComposerDefaults>({})
  const [commandOpen, setCommandOpen] = useState(false)
  const [pageScroll, setPageScroll] = useState<HTMLDivElement | null>(null)
  const [views, setViews] = useState<SidebarView[]>([])
  const [unreadCount, setUnreadCount] = useState(0)
  const [cyclesByTeam, setCyclesByTeam] = useState<
    Record<string, SidebarCycle[]>
  >({})
  const router = useRouter()

  // The user's id and sidebar preferences come with the shell load
  // (`loadAppShell`), so SSR paints the sidebar state and section folds at
  // their saved width without a hydration flash.
  const { shell } = appRoute.useRouteContext()
  const serverPreferences: Preferences =
    shell.authenticated && !shell.needsWorkspace ? shell.preferences : {}

  // A toggle applies at once and is written behind; the local value wins over
  // the loaded one. Writes are serialized per `{workspace, key}` (a second
  // click waits for the first request, so the row never ends on an older
  // value, and a switch to another workspace never queues behind the previous
  // one's pending POST). Every write is stamped with the workspace
  // generation: after a switch a pending write is skipped and a late answer
  // neither touches nor drops the new overrides. A failure of the key's
  // latest write falls back to the last value the server confirmed in this
  // session, or to the loaded snapshot when nothing was confirmed yet.
  const overridesRef = useRef<Record<string, PreferenceValue>>({})
  const [overrides, setOverridesState] = useState<
    Record<string, PreferenceValue>
  >({})
  const setOverrides = useCallback(
    (
      update: (
        current: Record<string, PreferenceValue>,
      ) => Record<string, PreferenceValue>,
    ) => {
      overridesRef.current = update(overridesRef.current)
      setOverridesState(overridesRef.current)
    },
    [],
  )
  const [sidebarResizePreview, setSidebarResizePreview] =
    useState<SidebarResizeResult | null>(null)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const workspaceGeneration = useRef(0)
  const writeQueues = useRef(new Map<string, Promise<void>>())
  const latestWrite = useRef(new Map<string, number>())
  const confirmed = useRef(new Map<string, PreferenceValue>())
  const writeSequence = useRef(0)
  const serverPreferencesRef = useRef(serverPreferences)
  serverPreferencesRef.current = serverPreferences
  const teamsRef = useRef(props.teams)
  teamsRef.current = props.teams

  const preferenceValue = (key: string) =>
    overridesRef.current[key] ?? serverPreferencesRef.current[key]
  const isCollapsed = (key: string) => preferenceValue(key) === true
  // Re-read on every render: `overrides` is the state that triggers it.
  void overrides

  // Cycles are loaded per team, only while the team is visible and its
  // "Cycles" node open — "Your teams", the team subtree and the node all
  // expanded — one request per such team on every shell load, none
  // otherwise. Opening any of the three ancestors re-queries the teams that
  // become visible, so a node that was folded through an invalidation shows
  // fresh data when it opens again.
  const generation = useRef(0)
  const cyclesWanted = (teamId: string) =>
    !isCollapsed(teamsSectionKey) &&
    !isCollapsed(teamSectionKey(teamId)) &&
    !isCollapsed(teamCyclesKey(teamId))
  const loadCycles = (teamIds: string[], current: number) => {
    for (const teamId of teamIds) {
      void listCyclesFn({ data: { teamId } })
        .then((rows) => {
          if (current !== generation.current) return
          setCyclesByTeam((known) => ({ ...known, [teamId]: rows }))
        })
        .catch(() => undefined)
    }
  }
  // `key` was just written as expanded; the written override is already in
  // the ref, so every ancestor reads back synchronously.
  const loadCyclesAfterToggle = (key: string) => {
    const spec = preferenceSpec(key)
    if (spec?.kind !== "boolean") return
    const teamIds =
      spec.teamId === undefined
        ? key === teamsSectionKey
          ? teamsRef.current.map((team) => team.id)
          : []
        : [spec.teamId]
    loadCycles(teamIds.filter(cyclesWanted), generation.current)
  }

  const writePreference = (key: string, value: PreferenceValue) => {
    const generationAtWrite = workspaceGeneration.current
    const queueKey = `${generationAtWrite}:${key}`
    const sequence = ++writeSequence.current
    latestWrite.current.set(queueKey, sequence)
    setOverrides((current) => ({ ...current, [key]: value }))
    const previous = writeQueues.current.get(queueKey) ?? Promise.resolve()
    const write = previous.then(async () => {
      if (generationAtWrite !== workspaceGeneration.current) return
      try {
        await setPreferenceFn({ data: { key, value } })
        if (generationAtWrite === workspaceGeneration.current) {
          confirmed.current.set(queueKey, value)
        }
      } catch {
        if (
          generationAtWrite !== workspaceGeneration.current ||
          latestWrite.current.get(queueKey) !== sequence
        ) {
          return
        }
        const known = confirmed.current.get(queueKey)
        setOverrides((current) => {
          if (known !== undefined) return { ...current, [key]: known }
          const { [key]: _dropped, ...rest } = current
          return rest
        })
      }
    })
    writeQueues.current.set(queueKey, write)
  }
  const writePreferenceRef = useRef(writePreference)
  writePreferenceRef.current = writePreference
  const toggleCollapsed = (key: string) => {
    const next = !isCollapsed(key)
    writePreference(key, next)
    if (!next) loadCyclesAfterToggle(key)
  }

  const storedShortcutMode = preferenceValue(SHORTCUT_MODE_KEY)
  const shortcutMode: ShortcutMode = isShortcutMode(storedShortcutMode)
    ? storedShortcutMode
    : "keys"
  // The window listeners read the mode outside React.
  useEffect(() => {
    setActiveShortcutMode(shortcutMode)
  }, [shortcutMode])
  const shortcutModeState = useMemo<ShortcutModeState>(
    () => ({
      mode: shortcutMode,
      setMode: (mode) => writePreferenceRef.current(SHORTCUT_MODE_KEY, mode),
    }),
    [shortcutMode],
  )

  const storedSidebarWidth = () => {
    const value = preferenceValue(SIDEBAR_WIDTH_KEY)
    return typeof value === "number" ? value : SIDEBAR_DEFAULT_WIDTH
  }
  const sidebarCollapsed =
    sidebarResizePreview?.collapsed ?? isCollapsed(SIDEBAR_COLLAPSED_KEY)
  const sidebarWidth = sidebarResizePreview?.width ?? storedSidebarWidth()
  // The trigger lives in the page header (sidebar-07), outside the sidebar,
  // so collapsing never strands focus inside it.
  const toggleSidebar = () => {
    setSidebarResizePreview(null)
    toggleCollapsed(SIDEBAR_COLLAPSED_KEY)
  }
  const commitSidebarResize = (result: SidebarResizeResult) => {
    setSidebarResizePreview(null)
    if (result.collapsed !== isCollapsed(SIDEBAR_COLLAPSED_KEY)) {
      writePreference(SIDEBAR_COLLAPSED_KEY, result.collapsed)
    }
    if (result.width !== storedSidebarWidth()) {
      writePreference(SIDEBAR_WIDTH_KEY, result.width)
    }
  }
  // The latest closures for listeners registered once.
  const toggleSidebarRef = useRef(toggleSidebar)
  toggleSidebarRef.current = toggleSidebar
  const isCollapsedRef = useRef(isCollapsed)
  isCollapsedRef.current = isCollapsed

  // `[` toggles the sidebar and shows up in the `?` help; ⌘/Ctrl+B is the
  // `SidebarProvider`'s own key and arrives through `onOpenChange`.
  useEffect(
    () => registerSidebarToggleShortcut(() => toggleSidebarRef.current()),
    [],
  )

  const onSelectWorkspaceRef = useRef(props.onSelectWorkspace)
  onSelectWorkspaceRef.current = props.onSelectWorkspace
  // `g 1`…`g 9` switch to the workspaces of the switcher's menu, by the
  // position in `workspaces` (the same number the menu's hint shows); the
  // current workspace is not registered, the others keep their number.
  useEffect(() => {
    const actions = props.workspaces
      .map((item, index) => ({ item, index }))
      .filter(({ item, index }) => item.id !== props.workspace.id && index < 9)
      .map(({ item, index }) => ({
        id: `switch-workspace-${item.id}`,
        keys: `g ${index + 1}`,
        labelKey: "shortcuts.switchWorkspace" as const,
        labelParams: { name: item.name },
        run: () => void onSelectWorkspaceRef.current(item.id),
        scope: "global" as const,
      }))
    return registerShortcuts(actions)
  }, [props.workspaces, props.workspace.id])

  const openComposer = (defaults: IssueComposerDefaults = {}) => {
    setComposerDefaults(defaults)
    setComposerOpen(true)
  }

  // The sidebar's own data (saved views, unread count) is loaded on the
  // client, outside the route loaders. It reloads only when a write happened
  // (generation changed) or the data is 30 s old (TTL), not on every
  // navigation. Triggers landing in the same tick coalesce into a single
  // pair of requests, and every load carries a generation: only the newest
  // one may write the state, so a slow response from an earlier load (or an
  // earlier workspace) can never overwrite fresher data. Failures keep the
  // last known values: the sidebar is never the reason a page cannot render.
  const scheduled = useRef(false)
  const lastLoadAt = useRef<number | null>(null)
  const lastLoadGeneration = useRef(0)
  const loadShellData = () => {
    const current = ++generation.current
    const loadGen = shellCacheGeneration()
    // Stamp the timestamp synchronously so a concurrent trigger (an
    // onResolved that lands while this load is in flight) sees a recent
    // lastLoadAt and does not schedule a duplicate.
    lastLoadAt.current = Date.now()
    lastLoadGeneration.current = loadGen
    void Promise.all([listViewsFn(), countUnreadFn()])
      .then(([rows, unread]) => {
        if (current !== generation.current) return
        setViews(rows)
        setUnreadCount(unread.count)
      })
      .catch(() => undefined)
    loadCycles(
      teamsRef.current
        .filter((team) => cyclesWanted(team.id))
        .map((team) => team.id),
      current,
    )
  }
  const scheduleShellLoad = (force = false) => {
    if (
      !force &&
      !shouldReloadSidebar({
        lastLoadAt: lastLoadAt.current,
        lastGeneration: lastLoadGeneration.current,
        now: Date.now(),
        generation: shellCacheGeneration(),
      })
    ) {
      return
    }
    if (scheduled.current) return
    scheduled.current = true
    queueMicrotask(() => {
      scheduled.current = false
      loadShellData()
    })
  }
  const scheduleShellLoadRef = useRef(scheduleShellLoad)
  scheduleShellLoadRef.current = scheduleShellLoad

  // The shell survives a workspace switch: the previous workspace's views,
  // badge, cycles and pending collapse overrides are cleared at once instead
  // of lingering until the new answer. The route context re-emits after any
  // server-function call (the id stays the same), so the id is compared by
  // hand: only a real switch may reset the shell.
  const previousWorkspaceId = useRef(props.workspace.id)
  useEffect(() => {
    if (previousWorkspaceId.current === props.workspace.id) return
    previousWorkspaceId.current = props.workspace.id
    generation.current += 1
    workspaceGeneration.current += 1
    writeQueues.current.clear()
    latestWrite.current.clear()
    confirmed.current.clear()
    setViews([])
    setUnreadCount(0)
    setCyclesByTeam({})
    setOverrides(() => ({}))
    setSidebarResizePreview(null)
    setSidebarResizing(false)
    lastLoadAt.current = null
    lastLoadGeneration.current = 0
    scheduleShellLoadRef.current(true)
  }, [props.workspace.id, setOverrides])

  useEffect(() => {
    // First load after mount: force if no load has started yet. If an
    // onResolved already triggered a load (lastLoadAt is set), skip it.
    if (lastLoadAt.current === null) scheduleShellLoadRef.current(true)
    const unsub = router.subscribe("onResolved", () =>
      scheduleShellLoadRef.current(),
    )
    // Focus refresh: when the tab becomes visible again and the data is 30 s
    // old, load once. Keeps the unread badge reasonably fresh without
    // polling.
    function onVisibility() {
      if (document.visibilityState === "visible") {
        scheduleShellLoadRef.current()
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      unsub()
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [router])

  // `C` (create issue) is a registered global shortcut owned by the command
  // menu (`@/lib/shortcuts`), which calls `onCreate` below; only the in-page
  // composer requests are handled here.
  useEffect(() => {
    function onComposerRequest(event: Event) {
      setComposerDefaults(
        (event as CustomEvent<IssueComposerDefaults>).detail ?? {},
      )
      setComposerOpen(true)
    }
    window.addEventListener(composerRequestEvent, onComposerRequest)
    return () => {
      window.removeEventListener(composerRequestEvent, onComposerRequest)
    }
  }, [])

  const sidebarProps = {
    activeTeamId,
    collapsed: isCollapsed,
    cyclesByTeam,
    mineActive,
    onNavigate: () => undefined,
    onSelectWorkspace: props.onSelectWorkspace,
    onSidebarResize: setSidebarResizePreview,
    onSidebarResizeCommit: commitSidebarResize,
    onSidebarResizeDragChange: setSidebarResizing,
    onToggle: toggleCollapsed,
    pathname: menuPathname(pathname, query),
    sidebarCollapsed,
    sidebarWidth,
    teams: props.teams,
    unreadCount,
    userEmail: props.userEmail,
    userName: props.userName,
    views,
    workspace: props.workspace,
    workspaces: props.workspaces,
  }

  return (
    <ShortcutModeContext.Provider value={shortcutModeState}>
      <HeaderUtilitiesContext.Provider
        value={{
          onNewIssue: () => openComposer(),
          onOpenSearch: () => setCommandOpen(true),
        }}
      >
        {/* Above the panel provider on purpose: it re-creates its children
            per workspace, and the tab's stale detection must outlive a
            workspace switch. */}
        <StaleTabNotice />
        <AssistantPanelProvider>
          <SidebarProvider
            className={
              sidebarResizing
                ? "h-svh text-foreground **:data-[slot=sidebar-container]:transition-none **:data-[slot=sidebar-gap]:transition-none"
                : "h-svh text-foreground"
            }
            onOpenChange={(open) => {
              if (open === !isCollapsedRef.current(SIDEBAR_COLLAPSED_KEY))
                return
              toggleSidebarRef.current()
            }}
            open={!sidebarCollapsed}
            style={
              {
                "--sidebar-width": `${sidebarWidth}px`,
                "--sidebar-width-icon": `${SIDEBAR_COLLAPSED_WIDTH}px`,
              } as React.CSSProperties
            }
          >
            <AppSidebar {...sidebarProps} />
            {/* Flat content beside the sidebar (sidebar-07), above the footer. */}
            <SidebarInset className="mb-10 min-w-0 overflow-hidden">
              {/*
            Below `md` the sidebar is a sheet, so its quick actions get a 40px
            strip here; from `md` up the page header (VP-041) is the only bar
            inside the panel (VP-044).
          */}
              <MobileStrip />
              <ScrollArea
                className="min-h-0 min-w-0 flex-1"
                viewportRef={setPageScroll}
              >
                {/* Long lists virtualize against this viewport. */}
                <PageScrollProvider value={pageScroll}>
                  <IconSpriteProvider>
                    {props.children ?? <Outlet />}
                  </IconSpriteProvider>
                </PageScrollProvider>
              </ScrollArea>
            </SidebarInset>
            {/*
          The app footer: a 40px bar across the whole width, under the
          sidebar and the panel (both stop above it), holding the favorites
          bar from the left edge with only the pages and records the user pins.
        */}
            <footer
              className="fixed inset-x-0 bottom-0 z-40 flex h-10 items-center justify-start gap-2 border-sidebar-border border-t bg-sidebar px-2"
              data-testid="app-footer"
            >
              <FavoritesBar />
            </footer>
            <Toaster containerAriaLabel={t("favorites.notifications")} />
            <IssueComposer
              defaultTeamId={activeTeamId ?? undefined}
              defaults={composerDefaults}
              onClose={() => {
                setComposerOpen(false)
                setComposerDefaults({})
              }}
              onCreate={props.onCreateIssue}
              open={composerOpen}
              teams={props.teams}
            />
            <CommandMenu
              onCreate={() => openComposer()}
              open={commandOpen}
              setOpen={setCommandOpen}
            />
            <SettingsDialog />
            <span className="sr-only">{APP_NAME}</span>
          </SidebarProvider>
        </AssistantPanelProvider>
      </HeaderUtilitiesContext.Provider>
    </ShortcutModeContext.Provider>
  )
}
