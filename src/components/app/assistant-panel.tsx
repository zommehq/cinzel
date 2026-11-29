import { getRouteApi, useLocation } from "@tanstack/react-router"
import {
  type ComponentProps,
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import {
  assistantPageContext,
  assistantPanelReducer,
  assistantTriggerExpanded,
  INITIAL_ASSISTANT_PANEL_STATE,
  shouldOfferPageContext,
} from "@/components/app/assistant-panel-state"
import {
  type AssistantRunSummary,
  AssistantThreadsList,
  assistantRunContexts,
} from "@/components/app/assistant-threads-list"
import { IconButton } from "@/components/app/icon-button"
import { LoadingStatus } from "@/components/app/loading-status"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { cn } from "@/lib/utils"
import { getAiStatusFn, listAgentRunsFn } from "@/server/fns"
import MessageSquareIcon from "~icons/tabler/message"
import PlusIcon from "~icons/tabler/plus"
import SparklesIcon from "~icons/tabler/sparkles"
import XIcon from "~icons/tabler/x"

/**
 * Only the page header's ✨ opens this non-modal assistant panel, in the
 * page's record context or "none" for a general workspace conversation.
 * The footer's optional assistant favorite navigates to `/assistant`.
 *
 * The panel sits at the bottom right (400 × min(640px, 80dvh), rounded-2xl,
 * shadow-xl, 16px from the right edge, 10px above the footer) and fills the
 * viewport below 640px. Outside clicks never close it; Escape closes it
 * only with focus inside and returns focus to a connected header trigger,
 * or the main content when the current page has no trigger.
 *
 * Panel state persists across navigation above the route `Outlet`; a full
 * page load starts it closed. "Conversas" lists the person's agent runs.
 * The chat, AI client and dictation recorder load lazily on the first open.
 */

// ---- panel state and chrome ------------------------------------------------

interface AssistantPanelApi {
  /** Close in the same context, otherwise open or re-target there. */
  toggle: (context: string, trigger: HTMLButtonElement) => void
}

interface AssistantPanelStatus {
  context: string
  open: boolean
}

const AssistantPanelStatusContext = createContext<AssistantPanelStatus>({
  context: "none",
  open: false,
})

const AssistantPanelContext = createContext<AssistantPanelApi | undefined>(
  undefined,
)

/**
 * A page's "Pedir à IA" button (✨): opens the panel in the page's context
 * and closes it on a second click. It is expanded (`aria-expanded`, the open
 * state) only while the panel is open in that context.
 */
export function AssistantContextTrigger({
  context,
  ...props
}: Omit<
  ComponentProps<typeof IconButton>,
  "aria-expanded" | "children" | "label" | "onClick"
> & { context: string }) {
  const { t } = useI18n()
  const panel = useContext(AssistantPanelContext)
  const status = useContext(AssistantPanelStatusContext)
  return (
    <IconButton
      aria-expanded={assistantTriggerExpanded(status, context)}
      aria-haspopup="dialog"
      label={t("assistant.askAi")}
      side="bottom"
      type="button"
      {...props}
      onClick={(event) => panel?.toggle(context, event.currentTarget)}
    >
      <SparklesIcon />
    </IconButton>
  )
}

const loadAssistantChat = () => import("./assistant-chat")
const LazyAssistantChat = lazy(() =>
  loadAssistantChat().then((module) => ({ default: module.AssistantChat })),
)

/** The desktop popover geometry, in px (the Skia contract). */
const PANEL_WIDTH_PX = 400
/** Narrowest the panel gets beside the sidebar; below it, it overlaps. */
const PANEL_MIN_WIDTH_PX = 320
const PANEL_MAX_HEIGHT_PX = 640
const PANEL_VIEWPORT_RATIO = 0.8
const PANEL_OFFSET_PX = 10
const PANEL_MARGIN_PX = 16
const MOBILE_QUERY = "(max-width: 640px)"
const THREADS_PAGE_SIZE = 20

interface Placement {
  height: number
  left: number
  top: number
  width: number
}

function mapRunSummary(
  row: Awaited<ReturnType<typeof listAgentRunsFn>>["items"][number],
): AssistantRunSummary {
  // The server row widens contextType to string; the summary keeps the
  // literal union.
  return {
    ...row,
    contexts: assistantRunContexts(row),
    contextType: row.contextType as AssistantRunSummary["contextType"],
  }
}

const appRoute = getRouteApi("/_app")

export function AssistantPanelProvider(props: { children: ReactNode }) {
  const { shell } = appRoute.useRouteContext()
  const workspaceId =
    shell.authenticated && !shell.needsWorkspace ? shell.workspace.id : ""
  return <AssistantWorkspacePanel key={workspaceId} {...props} />
}

function AssistantWorkspacePanel(props: { children: ReactNode }) {
  const { t } = useI18n()
  const [state, dispatch] = useReducer(
    assistantPanelReducer,
    INITIAL_ASSISTANT_PANEL_STATE,
  )
  const stateRef = useRef(state)
  stateRef.current = state
  // The chat clears its composer whenever this changes.
  const [resetToken, setResetToken] = useState(0)
  const bumpReset = useCallback(() => setResetToken((token) => token + 1), [])

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const mobileRef = useRef(false)
  const [mobile, setMobile] = useState(false)
  const [placement, setPlacement] = useState<Placement | null>(null)
  // Bumped when an already open panel is re-targeted, to move focus in again.
  const [focusToken, setFocusToken] = useState(0)

  // Panel data loads once, on first open (client only): AI availability.
  // The context picker searches on the server as the user types, so no
  // context list is preloaded. Failures keep the last value and offer a
  // retry.
  const [aiEnabled, setAiEnabled] = useState<boolean | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const aiLoadedRef = useRef(false)
  const loadInFlightRef = useRef(false)
  const ensureLoaded = useCallback(async () => {
    if (loadInFlightRef.current || aiLoadedRef.current) return
    loadInFlightRef.current = true
    setLoadError(null)
    try {
      const ai = await getAiStatusFn()
      aiLoadedRef.current = true
      setAiEnabled(ai.enabled)
    } catch (cause) {
      setLoadError(
        cause instanceof Error ? cause.message : "errors.common.pageFailed",
      )
    } finally {
      loadInFlightRef.current = false
    }
  }, [])

  // ---- conversations (agent runs) ------------------------------------------

  const [runs, setRuns] = useState<AssistantRunSummary[]>([])
  const [runsCursor, setRunsCursor] = useState<string | null>(null)
  const runsCursorRef = useRef<string | null>(null)
  const [runsLoading, setRunsLoading] = useState(false)
  const runsInFlightRef = useRef(false)

  const loadRuns = useCallback(async (append: boolean) => {
    if (runsInFlightRef.current) return
    runsInFlightRef.current = true
    setRunsLoading(true)
    try {
      const cursor = runsCursorRef.current
      const result = await listAgentRunsFn({
        data: {
          ...(cursor && append ? { cursor } : {}),
          // The panel lists this user's personal conversations, not the
          // workspace-wide runs (the `/assistant` page and the MCP tool
          // keep the shared scope).
          actorOnly: true,
          limit: THREADS_PAGE_SIZE,
        },
      })
      const mapped = result.items.map(mapRunSummary)
      setRuns((current) => (append ? [...current, ...mapped] : mapped))
      runsCursorRef.current = result.nextCursor
      setRunsCursor(result.nextCursor)
    } catch {
      if (!append) setRuns([])
    } finally {
      runsInFlightRef.current = false
      setRunsLoading(false)
    }
  }, [])

  const runsHasMore = runsCursor !== null

  const selectRun = useCallback(
    (run: AssistantRunSummary) => {
      dispatch({
        contexts: run.contexts,
        runId: run.id,
        type: "select-run",
      })
      bumpReset()
    },
    [bumpReset],
  )

  // ---- open / close / focus --------------------------------------------------

  const updatePlacement = useCallback(() => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const height = Math.min(
      PANEL_MAX_HEIGHT_PX,
      Math.round(vh * PANEL_VIEWPORT_RATIO),
    )
    // Always at the bottom right, whichever trigger opened it: the right
    // edge PANEL_MARGIN_PX from the viewport's, the bottom PANEL_OFFSET_PX
    // above the footer. It never covers the sidebar (its links stay usable
    // while the panel is open): it narrows to the space right of the
    // sidebar, and only under PANEL_MIN_WIDTH_PX does it keep that width and
    // overlap.
    const sidebarRight =
      document
        .querySelector<HTMLElement>('[data-slot="sidebar-container"]')
        ?.getBoundingClientRect().right ?? 0
    const minLeft = Math.max(PANEL_MARGIN_PX, sidebarRight + PANEL_MARGIN_PX)
    const available = vw - PANEL_MARGIN_PX - minLeft
    const width = Math.min(
      PANEL_WIDTH_PX,
      Math.max(PANEL_MIN_WIDTH_PX, available),
    )
    const left = vw - width - PANEL_MARGIN_PX
    const footerTop =
      document
        .querySelector<HTMLElement>('[data-testid="app-footer"]')
        ?.getBoundingClientRect().top ?? vh - PANEL_MARGIN_PX + PANEL_OFFSET_PX
    const top = Math.max(PANEL_MARGIN_PX, footerTop - PANEL_OFFSET_PX - height)
    setPlacement({ height, left, top, width })
  }, [])

  const closePanel = useCallback(() => {
    if (!stateRef.current.open) return
    dispatch({ type: "close" })
  }, [])

  const openPanel = useCallback(
    (context: string) => {
      if (typeof document === "undefined") return
      if (stateRef.current.context !== context) bumpReset()
      dispatch({ context, type: "open" })
      if (!mobileRef.current) updatePlacement()
      if (stateRef.current.open) {
        setFocusToken((token) => token + 1)
        return
      }
      void loadAssistantChat()
      void ensureLoaded()
      void loadRuns(false)
    },
    [bumpReset, ensureLoaded, loadRuns, updatePlacement],
  )

  // The context value never changes identity, so consumers do not re-render
  // on every panel state change.
  const openRef = useRef(openPanel)
  openRef.current = openPanel
  const api = useMemo<AssistantPanelApi>(
    () => ({
      toggle: (context, trigger) => {
        triggerRef.current = trigger
        if (assistantTriggerExpanded(stateRef.current, context)) closePanel()
        else openRef.current(context)
      },
    }),
    [closePanel],
  )
  const status = useMemo<AssistantPanelStatus>(
    () => ({ context: state.context, open: state.open }),
    [state.context, state.open],
  )

  // Restore to the opener only while it is mounted. Navigation can replace
  // it, so the current header (or the main content on /assistant) is the
  // fallback. A page trigger that closed the panel keeps its own focus.
  const wasOpenRef = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: focusToken re-runs the effect on purpose
  useEffect(() => {
    if (state.open) {
      if (panelRef.current?.isConnected) panelRef.current.focus()
    } else if (
      wasOpenRef.current &&
      (document.activeElement === null ||
        document.activeElement === document.body)
    ) {
      const opener = triggerRef.current
      const target = opener?.isConnected
        ? opener
        : (document.querySelector<HTMLElement>(
            '[data-slot="page-header"] [data-assistant-trigger]',
          ) ?? document.querySelector<HTMLElement>("main"))
      if (target?.isConnected) {
        if (target.tagName === "MAIN" && !target.hasAttribute("tabindex"))
          target.tabIndex = -1
        target.focus()
      }
    }
    wasOpenRef.current = state.open
  }, [state.open, focusToken])

  useEffect(() => {
    if (typeof matchMedia === "undefined") return
    const query = matchMedia(MOBILE_QUERY)
    mobileRef.current = query.matches
    setMobile(query.matches)
    const syncMobile = () => {
      mobileRef.current = query.matches
      setMobile(query.matches)
      if (!stateRef.current.open) return
      updatePlacement()
    }
    query.addEventListener?.("change", syncMobile)
    const onViewportChange = () => {
      if (stateRef.current.open) updatePlacement()
    }
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !stateRef.current.open) return
      const target = event.target
      if (!(target instanceof Node) || !panelRef.current?.contains(target))
        return
      // An open menu or picker owns Escape (it closes itself first).
      if (
        document.querySelector(
          "[data-slot=dropdown-menu-content], [data-slot=popover-content]",
        )
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      closePanel()
    }
    window.addEventListener("resize", onViewportChange, { passive: true })
    window.addEventListener("scroll", onViewportChange, {
      passive: true,
      capture: true,
    })
    window.addEventListener("keydown", onGlobalKeyDown)
    return () => {
      query.removeEventListener?.("change", syncMobile)
      window.removeEventListener("resize", onViewportChange)
      window.removeEventListener("scroll", onViewportChange, { capture: true })
      window.removeEventListener("keydown", onGlobalKeyDown)
    }
  }, [closePanel, updatePlacement])

  const pathname = useLocation({ select: (location) => location.pathname })
  const pageContext = assistantPageContext(pathname)
  const offerPageContext = shouldOfferPageContext(state, pageContext)

  const popoverStyle =
    !placement || mobile
      ? undefined
      : {
          height: `${placement.height}px`,
          left: `${placement.left}px`,
          top: `${placement.top}px`,
          width: `${placement.width}px`,
        }

  const header = (back?: ReactNode) => (
    <header className="flex shrink-0 items-center gap-2 border-border/70 border-b px-3 py-2">
      {back}
      <span className="min-w-0 flex-1">
        <span
          className="text-foreground block truncate text-xs font-semibold"
          data-testid="assistant-panel-title"
        >
          {t("assistant.panel.title")}
        </span>
        <span className="text-muted-foreground block truncate text-xs">
          {t("assistant.panel.description")}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <IconButton
          data-testid="assistant-new-conversation"
          label={t("assistant.panel.newConversation")}
          side="bottom"
          type="button"
          onClick={() => {
            dispatch({ type: "new-conversation" })
            bumpReset()
          }}
        >
          <PlusIcon />
        </IconButton>
        <IconButton
          aria-expanded={state.threadsOpen ? "true" : "false"}
          data-testid="assistant-threads-toggle"
          label={t("assistant.panel.conversations")}
          side="bottom"
          type="button"
          onClick={() =>
            dispatch({
              type: state.threadsOpen ? "threads-close" : "threads-open",
            })
          }
        >
          <MessageSquareIcon />
        </IconButton>
      </span>
    </header>
  )

  return (
    <AssistantPanelContext.Provider value={api}>
      <AssistantPanelStatusContext.Provider value={status}>
        {props.children}
      </AssistantPanelStatusContext.Provider>
      {state.open ? (
        <div
          aria-label={t("assistant.panel.title")}
          className={cn(
            "fixed z-50 flex flex-col overflow-hidden bg-card text-card-foreground shadow-xl",
            mobile ? "inset-0" : "rounded-2xl border border-border/70",
          )}
          data-testid="assistant-panel"
          ref={panelRef}
          role="dialog"
          style={popoverStyle}
          tabIndex={-1}
        >
          {mobile
            ? header(
                <Button
                  aria-label={t("assistant.panel.back")}
                  size="icon"
                  type="button"
                  variant="ghost"
                  onClick={closePanel}
                >
                  <XIcon />
                </Button>,
              )
            : header()}
          {offerPageContext ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-border/70 border-b bg-muted/40 px-3 py-1.5"
              data-testid="assistant-context-offer"
              role="status"
            >
              <span className="text-muted-foreground text-xs">
                {t("assistant.panel.pageContextHint")}
              </span>
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => {
                  if (pageContext) {
                    bumpReset()
                    dispatch({ context: pageContext, type: "switch-context" })
                  }
                }}
              >
                {t("assistant.panel.usePageContext")}
              </Button>
            </div>
          ) : null}
          {loadError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/5 px-3 py-1.5 text-destructive text-xs"
              role="alert"
            >
              <span>{translateError(loadError, t)}</span>
              <Button
                size="sm"
                type="button"
                variant="outline"
                onClick={() => void ensureLoaded()}
              >
                {t("assistant.tryAgain")}
              </Button>
            </div>
          ) : null}
          {/*
            The chat body stays mounted while the conversations list is open
            (hidden, not unmounted): the conversation and the dictation
            session belong to the chat instance, which the provider keeps
            alive — same rule as the old panel's minimize.
          */}
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            hidden={state.threadsOpen || undefined}
          >
            {loadError ? null : aiEnabled === null ? (
              <LoadingStatus
                className="px-3 py-2"
                label={t("assistant.panel.loading")}
              />
            ) : (
              // Local boundary: without it the first (cold) load suspends the
              // router's boundary, hides the open panel and drops its focus.
              <Suspense
                fallback={
                  <LoadingStatus
                    className="px-3 py-2"
                    label={t("assistant.panel.loading")}
                  />
                }
              >
                <LazyAssistantChat
                  className="min-h-0 flex-1"
                  clearComposerToken={resetToken}
                  context={state.context}
                  enabled={aiEnabled}
                  initialContexts={state.contexts}
                  runId={state.runId}
                  onSend={(contexts) =>
                    dispatch({ contexts, runId: null, type: "select-run" })
                  }
                  onAfterSend={(runId, contexts) => {
                    dispatch({ contexts, runId, type: "select-run" })
                    if (runId) void loadRuns(false)
                  }}
                />
              </Suspense>
            )}
          </div>
          {state.threadsOpen ? (
            <AssistantThreadsList
              activeRunId={state.runId}
              hasMore={runsHasMore}
              loading={runsLoading}
              runs={runs}
              onEscape={() => dispatch({ type: "threads-close" })}
              onSelect={selectRun}
              onToggle={() => void loadRuns(true)}
              onToggleBack={() => dispatch({ type: "threads-close" })}
            />
          ) : null}
        </div>
      ) : null}
    </AssistantPanelContext.Provider>
  )
}
