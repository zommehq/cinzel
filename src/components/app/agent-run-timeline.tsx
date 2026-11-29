import { toolLabel } from "@/components/app/assistant-trace"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import { Markdown } from "@/components/ui/markdown"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import type { getAgentRunFn } from "@/server/fns"
import ChevronRightIcon from "~icons/tabler/chevron-right"

type AgentRunEvent = Awaited<ReturnType<typeof getAgentRunFn>>["events"][number]

function parsePayload(payload: string): unknown {
  try {
    return JSON.parse(payload)
  } catch {
    return payload
  }
}

function payloadField(payload: string, field: string): unknown {
  const parsed = parsePayload(payload)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  return field in parsed ? Reflect.get(parsed, field) : undefined
}

function formatPayload(payload: string): string {
  const parsed = parsePayload(payload)
  return typeof parsed === "string"
    ? parsed
    : (JSON.stringify(parsed, null, 2) ?? "null")
}

function payloadText(payload: string, field: string): string {
  const value = payloadField(payload, field)
  return typeof value === "string" ? value : formatPayload(payload)
}

function modelName(payload: string): string | undefined {
  const model = payloadField(payload, "model")
  return typeof model === "string" ? model : undefined
}

function eventLabel(event: AgentRunEvent, t: ReturnType<typeof useI18n>["t"]) {
  if (event.type === "tool_call") {
    const name = event.name
    return name ? toolLabel(name, t) : t("agentRuns.toolCall")
  }
  if (event.type === "tool_result") {
    const label = event.name
      ? toolLabel(event.name, t)
      : t("agentRuns.toolResult")
    return event.name ? t("agentRuns.toolResultFor", { tool: label }) : label
  }
  if (event.type === "error") return t("agentRuns.eventType.error")
  if (event.type === "model_fallback")
    return t("agentRuns.eventType.modelFallback")
  return t("agentRuns.eventType.text")
}

export function AgentRunTimeline(props: { events: AgentRunEvent[] }) {
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  return (
    <section
      aria-label={t("agentRuns.events")}
      className="flex min-w-0 flex-col gap-3"
      data-testid="agent-run-timeline"
    >
      <h2 className="font-medium text-foreground text-xs/relaxed">
        {t("agentRuns.events")}
      </h2>
      {props.events.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          {t("agentRuns.noEvents")}
        </p>
      ) : (
        <ol className="flex flex-col divide-y divide-border rounded-lg border border-border/70">
          {props.events.map((event, index) => (
            <li
              className="flex min-w-0 flex-col gap-2 px-3 py-2.5"
              data-testid="agent-run-event"
              // biome-ignore lint/suspicious/noArrayIndexKey: events are append-only and have no stable id here
              key={index}
            >
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-xs">
                  {eventLabel(event, t)}
                </span>
                {hydrated ? (
                  <time className="text-muted-foreground text-xs">
                    {formatDateTime(event.createdAt)}
                  </time>
                ) : null}
              </div>
              {event.type === "tool_call" ? (
                <Collapsible className="min-w-0">
                  <CollapsibleTrigger className="group/args flex w-fit cursor-pointer items-center gap-1 rounded-sm text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30">
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="size-4 transition-transform group-data-panel-open/args:rotate-90"
                    />
                    {t("agentRuns.arguments")}
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-words">
                      {formatPayload(event.payload)}
                    </pre>
                  </CollapsibleContent>
                </Collapsible>
              ) : null}
              {event.type === "tool_result" ? (
                <pre className="max-h-64 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap break-words">
                  {formatPayload(event.payload)}
                </pre>
              ) : null}
              {event.type === "text" ? (
                <Markdown source={payloadText(event.payload, "text")} />
              ) : null}
              {event.type === "model_fallback" ? (
                <p className="text-muted-foreground text-xs break-words">
                  {t(
                    payloadField(event.payload, "category") === "turn_budget"
                      ? "agentRuns.modelFallbackBudget"
                      : "agentRuns.modelFallback",
                    {
                      model:
                        modelName(event.payload) ?? t("agentRuns.notAvailable"),
                    },
                  )}
                </p>
              ) : null}
              {event.type === "error" ? (
                <p className="text-destructive text-xs" role="alert">
                  {translateError(
                    new Error(payloadText(event.payload, "key")),
                    t,
                  )}
                </p>
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
