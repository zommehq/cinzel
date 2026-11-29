import { createFileRoute, Link, useRouter } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { AssistantChat } from "@/components/app/assistant-chat"
import { resolveAssistantContextChoice } from "@/components/app/assistant-context-choices"
import type { AssistantContextChoice } from "@/components/app/assistant-panel-state"
import { PageHeader } from "@/components/app/page-header"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
} from "@/components/ui/empty"
import {
  type AgentContextType,
  assistantInitialContext,
} from "@/lib/agent-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { useHydrated } from "@/lib/use-hydrated"
import { getAiStatusFn, listAgentRunsFn } from "@/server/fns"
import ActivityIcon from "~icons/tabler/activity"

type AssistantSearch = { context?: string }
type AssistantRunSummary = Awaited<
  ReturnType<typeof listAgentRunsFn>
>["items"][number]

interface AssistantPageData {
  /**
   * The `?context=` of the load, resolved on the server: one choice when
   * the user can see it, none otherwise (the picker searches on demand;
   * nothing else is preloaded).
   */
  contextChoices: AssistantContextChoice[]
  error: string | null
  enabled: boolean
  runs: AssistantRunSummary[]
}

type ContextType = Exclude<AgentContextType, "none">

function contextType(value: string): value is ContextType {
  return (
    value === "project" ||
    value === "issue" ||
    value === "artifact" ||
    value === "initiative"
  )
}

function searchContext(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 256) return undefined
  const separator = value.indexOf(":")
  if (separator <= 0 || separator === value.length - 1) return undefined
  return contextType(value.slice(0, separator)) ? value : undefined
}

function normalizeSearch(search: AssistantSearch): AssistantSearch {
  const context = searchContext(search.context)
  return context ? { context } : {}
}

async function loadAssistantPage(
  context: string | undefined,
): Promise<AssistantPageData> {
  try {
    const [ai, runPage, contextChoice] = await Promise.all([
      getAiStatusFn(),
      listAgentRunsFn({ data: { limit: 20 } }),
      context ? resolveAssistantContextChoice(context) : null,
    ])
    return {
      contextChoices: contextChoice ? [contextChoice] : [],
      enabled: ai.enabled,
      error: null,
      runs: runPage.items,
    }
  } catch (cause) {
    const key =
      cause instanceof Error ? cause.message : "errors.common.pageFailed"
    return {
      contextChoices: [],
      enabled: false,
      error: key,
      runs: [],
    }
  }
}

export const Route = createFileRoute("/_app/assistant/")({
  // Runs and drafts resolve through local state; the initial run list
  // must come back fresh when the user leaves and comes back.
  staleTime: 0,
  component: AssistantPage,
  // Resolve each URL's context independently. Loader dependencies change the
  // data match, not the component key, so picker navigation keeps the chat.
  loaderDeps: ({ search }) => ({ context: search.context }),
  loader: ({ deps }) => loadAssistantPage(deps.context),
  validateSearch: (search: Record<string, unknown>): AssistantSearch =>
    normalizeSearch({ context: searchContext(search.context) }),
})

function runStatus(
  status: AssistantRunSummary["status"],
  t: ReturnType<typeof useI18n>["t"],
) {
  if (status === "running") return t("agentRuns.status.running")
  if (status === "completed") return t("agentRuns.status.completed")
  if (status === "failed") return t("agentRuns.status.failed")
  return t("agentRuns.status.cancelled")
}

function AssistantPage() {
  const loaderData = Route.useLoaderData()
  const searchValue = Route.useSearch()
  const router = useRouter()
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  // Seeded from the loader; re-seeded whenever the loader returns new data.
  const [runs, setRuns] = useState<AssistantRunSummary[]>(loaderData.runs)
  const [pageError, setPageError] = useState<string | null>(loaderData.error)

  useEffect(() => {
    setRuns(loaderData.runs)
    setPageError(loaderData.error)
  }, [loaderData])

  const initialContext = assistantInitialContext(
    searchValue.context,
    loaderData.contextChoices.map((choice) => choice.value),
  )

  async function refreshRuns() {
    const page = await listAgentRunsFn({ data: { limit: 20 } })
    setRuns(page.items)
  }

  async function retryPage() {
    await router.invalidate()
    setPageError(null)
  }

  return (
    <div
      className="flex min-h-full min-w-0 flex-col"
      data-testid="assistant-page"
    >
      <PageHeader
        assistantContext={false}
        crumbs={[{ label: t("assistant.title") }]}
      />
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-4 py-4 md:px-6">
        {pageError ? (
          <Alert
            className="flex flex-wrap items-center justify-between gap-3"
            variant="destructive"
          >
            <AlertDescription>{translateError(pageError, t)}</AlertDescription>
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => void retryPage()}
            >
              {t("assistant.tryAgain")}
            </Button>
          </Alert>
        ) : (
          <AssistantChat
            className="space-y-4"
            context={initialContext}
            contextChoices={loaderData.contextChoices}
            enabled={loaderData.enabled}
            onAfterSend={() => {
              void refreshRuns()
            }}
          />
        )}
        <section
          aria-label={t("agentRuns.recentTitle")}
          className="space-y-2"
          data-testid="assistant-runs"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-medium text-foreground text-xs/relaxed">
              {t("agentRuns.recentTitle")}
            </h2>
            <span className="text-muted-foreground text-xs">
              {t("agentRuns.recentCount", { count: runs.length })}
            </span>
          </div>
          {runs.length > 0 ? (
            <ul className="divide-y divide-border/70 border-y border-border/70">
              {runs.map((run) => (
                <li key={run.id}>
                  <Link
                    className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    params={{ runId: run.id }}
                    to="/assistant/runs/$runId"
                  >
                    <span
                      className="min-w-0 flex-1 truncate text-foreground"
                      title={run.prompt}
                    >
                      {run.prompt}
                    </span>
                    <span className="text-muted-foreground">
                      {runStatus(run.status, t)}
                    </span>
                    {hydrated ? (
                      <time
                        className="shrink-0 text-muted-foreground"
                        dateTime={run.startedAt.toISOString()}
                      >
                        {formatDateTime(run.startedAt)}
                      </time>
                    ) : null}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <Empty className="flex-none border">
              <EmptyHeader>
                <EmptyMedia aria-hidden="true" variant="icon">
                  <ActivityIcon />
                </EmptyMedia>
                <EmptyDescription>{t("agentRuns.empty")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
        </section>
      </div>
    </div>
  )
}
