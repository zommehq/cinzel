import { useState } from "react"
import { contextIcon } from "@/components/app/assistant-context-icon"
import type { ContextType } from "@/components/app/assistant-panel-state"
import { LoadingStatus } from "@/components/app/loading-status"
import { VirtualList } from "@/components/app/virtual-list"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import ArrowLeftIcon from "~icons/tabler/arrow-left"

/**
 * One row of the agent-run summary as the panel's conversations list
 * consumes it (`listAgentRunsFn` items). Each run is a single-turn exchange
 * — the user prompt and its streamed answer — so a "conversation" in the
 * panel is exactly one run.
 */
export interface AssistantRunSummary {
  contextId: string | null
  contextType: ContextType
  contexts: readonly AssistantRunContext[]
  id: string
  prompt: string
  startedAt: Date
  status: string
}

export interface AssistantRunContext {
  id: string
  type: ContextType
}

interface AssistantRunContextCarrier {
  contextId: string | null
  contextType: string
  contexts?: readonly AssistantRunContext[]
}

function isContextType(value: unknown): value is ContextType {
  return (
    value === "project" ||
    value === "issue" ||
    value === "artifact" ||
    value === "initiative"
  )
}

/**
 * Read the ordered contexts from a run, retaining the legacy primary context
 * only when the newer field is absent. An explicit empty array is meaningful
 * for runs without context and must stay empty.
 */
export function assistantRunContexts(
  run: AssistantRunContextCarrier,
): AssistantRunContext[] {
  if (run.contexts !== undefined) return [...run.contexts]
  if (isContextType(run.contextType) && run.contextId) {
    return [{ id: run.contextId, type: run.contextType }]
  }
  return []
}

function runStatusClass(status: string): string {
  if (status === "running") return "bg-primary"
  if (status === "failed") return "bg-destructive"
  return "bg-muted-foreground/50"
}

/**
 * The panel's conversations list: the person's recent agent runs, newest
 * first, selectable. Selecting a run shows its exchange in the panel; the
 * open run is marked. "Load more" pages through the cursor.
 */
export function AssistantThreadsList(props: {
  activeRunId: string | null
  hasMore: boolean
  loading: boolean
  /** Escape closes the list (back to the conversation), not the panel. */
  onEscape: () => void
  runs: readonly AssistantRunSummary[]
  onSelect: (run: AssistantRunSummary) => void
  onToggle: () => void
  onToggleBack?: () => void
}) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  /** The list's own scroller; the rows are virtualized against it. */
  const [scroller, setScroller] = useState<HTMLUListElement | null>(null)

  function onListKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    props.onEscape()
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the list only listens for Escape (close the threads view); rows are buttons and the container is not a control.
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="assistant-threads"
      onKeyDown={onListKeyDown}
    >
      <header className="flex shrink-0 items-center gap-2 border-border/70 border-b px-3 py-2">
        <Button
          aria-label={t("assistant.panel.back")}
          size="icon"
          variant="ghost"
          onClick={props.onToggleBack ?? props.onToggle}
        >
          <ArrowLeftIcon />
        </Button>
        <span className="text-foreground text-xs font-semibold">
          {t("assistant.panel.conversations")}
        </span>
      </header>
      {props.loading ? (
        <LoadingStatus
          className="px-3 py-2"
          label={t("assistant.panel.conversationsLoading")}
        />
      ) : props.runs.length === 0 ? (
        <p className="text-muted-foreground px-3 py-2 text-xs">
          {t("assistant.panel.conversationsEmpty")}
        </p>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto" ref={setScroller}>
          <VirtualList
            estimateSize={54}
            items={props.runs}
            keyOf={(run) => run.id}
            renderItem={(run, index) => (
              // The divider sits on the row (by index), not on a `divide-y`
              // parent: the window's spacers are siblings of the rows.
              <li className={cn(index > 0 && "border-border/70 border-t")}>
                <button
                  className={cn(
                    "flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/60",
                    run.id === props.activeRunId && "bg-muted/60",
                  )}
                  data-testid={
                    run.id === props.activeRunId
                      ? "assistant-thread-active"
                      : undefined
                  }
                  type="button"
                  onClick={() => props.onSelect(run)}
                >
                  <span
                    aria-label={
                      run.contexts.length > 0
                        ? run.contexts
                            .map((context) =>
                              t(`assistant.context.${context.type}`),
                            )
                            .join(", ")
                        : t("assistant.context.none")
                    }
                    className="text-muted-foreground mt-0.5 flex shrink-0 items-center gap-1"
                    data-testid="assistant-thread-contexts"
                    role="img"
                  >
                    {run.contexts.length > 0
                      ? run.contexts.map((context) => (
                          <span
                            key={`${context.type}:${context.id}`}
                            title={t(`assistant.context.${context.type}`)}
                          >
                            {contextIcon(context.type)}
                          </span>
                        ))
                      : contextIcon("none" as ContextType)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-foreground text-xs">
                      {run.prompt}
                    </span>
                    <span className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-xs">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          runStatusClass(run.status),
                        )}
                      />
                      {hydrated ? formatDateTime(run.startedAt) : null}
                    </span>
                  </span>
                </button>
              </li>
            )}
            scrollElement={scroller}
            spacer="li"
          />
        </ul>
      )}
      {props.hasMore ? (
        <div className="shrink-0 border-border/70 border-t px-3 py-2">
          <Button size="sm" variant="outline" onClick={props.onToggle}>
            {t("assistant.panel.loadMore")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
