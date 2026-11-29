import type { AgentContext, AgentContextType } from "@/lib/agent-fields"
import type { Translate } from "@/lib/i18n/dictionary"

/**
 * Pure assistant context and panel state, kept JSX-free so the unit tests
 * (node environment, no Solid transform) can exercise it directly.
 * The panel component and the chat surface both build on it. This module
 * must not import the AI client (`@/lib/ai/chat-client`) or the server
 * functions (`@/server/fns`): it is reachable from the eager page loader,
 * the panel chrome and the node unit tests, and only the lazy chat surface
 * may pull the client in.
 */

export type ContextType = Exclude<AgentContextType, "none">

export interface AssistantContextChoice {
  id: string
  label: string
  type: ContextType
  value: string
}

/**
 * Context values the assistant accepts: `project:<id>`, `issue:<id>`,
 * `artifact:<id>`, `initiative:<id>`. Shared by the `/assistant` page (URL
 * search) and the floating panel (its own state).
 */
export function isAssistantContextType(value: string): value is ContextType {
  return (
    value === "project" ||
    value === "issue" ||
    value === "artifact" ||
    value === "initiative"
  )
}

/** `type:id` parse of a context value; the panel chip and the page agree on it. */
export function parseAssistantContext(
  value: string,
): { id: string; type: ContextType } | null {
  const separator = value.indexOf(":")
  if (separator <= 0 || separator === value.length - 1) return null
  const type = value.slice(0, separator)
  if (!isAssistantContextType(type)) return null
  return { id: value.slice(separator + 1), type }
}

/**
 * Chip text for a context value: the translated type plus the choice's label
 * when the loaded choices carry it (the panel shows the chip before and
 * after its choices load). Invalid values read as "no context".
 */
export function assistantContextChipLabel(
  context: string,
  choices: readonly AssistantContextChoice[],
  t: Translate,
): string {
  if (context === "none") return t("assistant.context.none")
  const parsed = parseAssistantContext(context)
  if (!parsed) return t("assistant.context.none")
  const typeLabel = t(`assistant.context.${parsed.type}`)
  const choice = choices.find((option) => option.value === context)
  return choice ? `${typeLabel} · ${choice.label}` : typeLabel
}

// ---- panel state -----------------------------------------------------------

export interface AssistantPanelState {
  /** Origin of the header trigger, independent of the selected records. */
  context: string
  /** Last submitted or explicitly restored selection, including an empty list. */
  contexts: readonly AgentContext[]
  /**
   * The conversation on display: an agent run id (each run is one
   * single-turn exchange) or `null` for a new conversation.
   */
  runId: string | null
  /** The conversations list replaces the conversation in the panel. */
  threadsOpen: boolean
  /** True after the first open; conversation state survives a closed surface. */
  openedOnce: boolean
  open: boolean
}

export const INITIAL_ASSISTANT_PANEL_STATE: AssistantPanelState = {
  context: "none",
  contexts: [],
  openedOnce: false,
  open: false,
  runId: null,
  threadsOpen: false,
}

export type AssistantPanelAction =
  | { type: "open"; context: string }
  | { type: "close" }
  | { type: "switch-context"; context: string }
  | {
      type: "select-run"
      runId: string | null
      contexts: readonly AgentContext[]
    }
  | { type: "new-conversation" }
  | { type: "threads-open" }
  | { type: "threads-close" }

/** Reopening the same origin restores its selection; another origin starts fresh. */
function contextMatches(
  state: AssistantPanelState,
  context: string,
): Pick<AssistantPanelState, "contexts" | "runId"> {
  if (state.context === context)
    return { contexts: state.contexts, runId: state.runId }
  const parsed = parseAssistantContext(context)
  return { contexts: parsed ? [parsed] : [], runId: null }
}

export function assistantPanelReducer(
  state: AssistantPanelState,
  action: AssistantPanelAction,
): AssistantPanelState {
  switch (action.type) {
    case "open":
      // Re-opening re-targets the conversation at the given context and
      // expands the panel; the persisted conversation survives for that origin.
      return {
        ...contextMatches(state, action.context),
        context: action.context,
        openedOnce: true,
        open: true,
        threadsOpen: false,
      }
    case "close":
      // Close hides the panel but keeps its context and conversation:
      // re-opening shows the same run.
      return state.open ? { ...state, open: false, threadsOpen: false } : state
    case "switch-context":
      return {
        ...state,
        ...contextMatches(state, action.context),
        context: action.context,
        threadsOpen: false,
      }
    case "select-run":
      // The selected run never changes which page owns the header trigger.
      return {
        ...state,
        contexts: action.contexts.map(({ id, type }) => ({ id, type })),
        runId: action.runId,
        threadsOpen: false,
      }
    case "new-conversation":
      return {
        ...state,
        openedOnce: true,
        runId: null,
        threadsOpen: false,
      }
    case "threads-open":
      return state.open && !state.threadsOpen
        ? { ...state, threadsOpen: true }
        : state
    case "threads-close":
      return state.threadsOpen ? { ...state, threadsOpen: false } : state
  }
}

/**
 * Whether a page's assistant trigger (✨) for `context` is expanded: the panel
 * is open in that context. Its click closes the panel then; otherwise it
 * opens the panel there, re-targeting an open panel in another context.
 */
export function assistantTriggerExpanded(
  state: Pick<AssistantPanelState, "context" | "open">,
  context: string,
): boolean {
  return state.open && state.context === context
}

/**
 * The assistant context of the page currently under the panel, derived from
 * the route so the "use this page's context" offer needs no per-page wiring:
 * only the three detail routes carry a context.
 */
const PAGE_CONTEXT_PATTERN =
  /^\/(issues|documents|projects)\/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/
const PAGE_CONTEXT_TYPE: Record<
  "issues" | "documents" | "projects",
  ContextType
> = {
  documents: "artifact",
  issues: "issue",
  projects: "project",
}

export function assistantPageContext(pathname: string): string | null {
  const match = PAGE_CONTEXT_PATTERN.exec(pathname)
  if (!match) return null
  const type = PAGE_CONTEXT_TYPE[match[1] as keyof typeof PAGE_CONTEXT_TYPE]
  return `${type}:${match[2].toLowerCase()}`
}

/**
 * Offer "use this page's context" only while the panel is actually visible
 * (open) and the page the user navigated to carries a different context —
 * a running conversation is never switched silently.
 */
export function shouldOfferPageContext(
  state: AssistantPanelState,
  pageContext: string | null,
): boolean {
  return state.open && pageContext !== null && pageContext !== state.context
}

/**
 * The last request the assistant's chat surface submitted: the exact context
 * and prompt the (failed) run actually carried.
 */
export interface AssistantChatRequest {
  context: { id: string | null; type: AgentContextType }
  prompt: string
}

/**
 * What "try again" resends: exactly the last submitted request — its own
 * context and prompt — or `null` when nothing was submitted (the caller
 * hides the retry). The surface's current context and composer text are
 * deliberately ignored: by the time the user retries, the page-context offer
 * or the picker may have moved the surface to another context, and the
 * composer text may have been edited — the retry must target the context the
 * failed run carried, not the new one.
 */
export function assistantRetryInput(
  lastRequest: AssistantChatRequest | null,
  _currentContext: AssistantChatRequest["context"],
  _composerPrompt: string,
): AssistantChatRequest | null {
  if (!lastRequest) return null
  return { context: lastRequest.context, prompt: lastRequest.prompt }
}
