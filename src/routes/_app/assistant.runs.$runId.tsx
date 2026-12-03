import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import { useState } from "react"
import { AgentRunReviewControls } from "@/components/app/agent-run-review-controls"
import { AgentRunTimeline } from "@/components/app/agent-run-timeline"
import { assistantRunContexts } from "@/components/app/assistant-threads-list"
import { DraftReview, loadDraftArtifacts } from "@/components/app/draft-review"
import { LoadingStatus } from "@/components/app/loading-status"
import { PageHeader } from "@/components/app/page-header"
import { SettingsLink } from "@/components/app/settings/navigation"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Markdown } from "@/components/ui/markdown"
import { useI18n } from "@/lib/i18n/context"
import { useHydrated } from "@/lib/use-hydrated"
import { WEEKLY_UPDATE_DRAFT_KIND } from "@/lib/weekly-update-fields"
import { getAgentRunFn, listMembersFn } from "@/server/fns"

const appRoute = getRouteApi("/_app")

function contextName(type: string, t: ReturnType<typeof useI18n>["t"]) {
  if (type === "project") return t("assistant.context.project")
  if (type === "issue") return t("assistant.context.issue")
  if (type === "artifact") return t("assistant.context.artifact")
  if (type === "initiative") return t("assistant.context.initiative")
  return t("assistant.context.none")
}

function statusName(status: string, t: ReturnType<typeof useI18n>["t"]) {
  if (status === "running") return t("agentRuns.status.running")
  if (status === "completed") return t("agentRuns.status.completed")
  if (status === "failed") return t("agentRuns.status.failed")
  return t("agentRuns.status.cancelled")
}

function RunContextLink(props: {
  contextId: string | null
  contextType: string
  label: string
}) {
  if (!props.contextId || props.contextType === "none")
    return <span>{props.label}</span>
  if (props.contextType === "project") {
    return (
      <Link params={{ projectId: props.contextId }} to="/projects/$projectId">
        {props.label}
      </Link>
    )
  }
  if (props.contextType === "issue") {
    return (
      <Link params={{ issueId: props.contextId }} to="/issues/$issueId">
        {props.label}
      </Link>
    )
  }
  if (props.contextType === "artifact") {
    return (
      <Link
        params={{ artifactId: props.contextId }}
        to="/documents/$artifactId"
      >
        {props.label}
      </Link>
    )
  }
  if (props.contextType === "initiative") {
    return (
      <Link
        params={{ initiativeId: props.contextId }}
        to="/initiatives/$initiativeId"
      >
        {props.label}
      </Link>
    )
  }
  return <span>{props.label}</span>
}

export const Route = createFileRoute("/_app/assistant/runs/$runId")({
  // The run status changes while the user is on other pages; the detail
  // page must always re-read it.
  staleTime: 0,
  component: AssistantRunPage,
  loader: async ({ params }) => {
    const [run, members] = await Promise.all([
      getAgentRunFn({ data: { runId: params.runId } }),
      listMembersFn().catch(() => []),
    ])
    const requester = members.find((member) => member.id === run.actorUserId)
    // The author of a decided weekly draft, resolved from the same member
    // data already loaded: a decided draft whose member is unknown renders
    // the moment only, never an invented name.
    const decidedByNames: Record<string, string> = {}
    for (const draft of run.drafts) {
      if (draft.kind !== WEEKLY_UPDATE_DRAFT_KIND || !draft.decidedByUserId)
        continue
      const member = members.find((row) => row.id === draft.decidedByUserId)
      if (member) decidedByNames[draft.id] = member.name
    }
    return {
      currentArtifacts: await loadDraftArtifacts(run.drafts),
      decidedByNames,
      requesterName: requester?.name ?? null,
      run,
    }
  },
  pendingComponent: AssistantRunLoading,
})

function AssistantRunLoading() {
  const { t } = useI18n()
  return (
    <LoadingStatus
      className="mx-auto mt-4 max-w-4xl px-4 md:px-6"
      label={t("agentRuns.loading")}
    />
  )
}

function AssistantRunPage() {
  const data = Route.useLoaderData()
  const router = useRouter()
  const appContext = appRoute.useRouteContext()
  const { shell } = appContext
  const workspaceTeams =
    shell.authenticated && !shell.needsWorkspace ? shell.teams : []
  const { formatDateTime, t } = useI18n()
  const hydrated = useHydrated()
  const contexts = assistantRunContexts(data.run)
  const contextLabel =
    data.run.contextType === "none"
      ? t("assistant.context.none")
      : `${contextName(data.run.contextType, t)} · ${data.run.contextId}`
  // Shown only after hydration; a still-running run is measured up to the
  // time this page mounted (taken once, never during render).
  const [mountedAt] = useState(() => Date.now())
  const duration = () => {
    const start = data.run.startedAt.getTime()
    const finish = data.run.finishedAt?.getTime() ?? mountedAt
    return t("agentRuns.duration", {
      seconds: Math.max(0, Math.round((finish - start) / 1000)),
    })
  }
  return (
    <div
      className="flex min-h-full min-w-0 flex-col"
      data-testid="assistant-run-detail"
    >
      <PageHeader
        crumbs={[
          { href: "/assistant", label: t("assistant.title") },
          { label: t("agentRuns.detailTitle") },
        ]}
        favorite={{ kind: "agent_run", targetId: data.run.id }}
      />
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-4 py-4 md:px-6">
        <section className="flex min-w-0 flex-col gap-3 border-b border-border/70 pb-4">
          <h1 className="font-medium text-foreground text-xs/relaxed">
            {data.run.prompt}
          </h1>
          <dl className="grid grid-cols-1 gap-x-5 gap-y-3 text-xs sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-muted-foreground">
                {t("agentRuns.requestedBy")}
              </dt>
              <dd className="mt-0.5 truncate">
                {data.requesterName ?? t("agentRuns.unknownRequester")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.requestedAt")}
              </dt>
              <dd className="mt-0.5">
                {hydrated
                  ? formatDateTime(data.run.startedAt)
                  : t("agentRuns.notAvailable")}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">
                {t("agentRuns.context")}
              </dt>
              <dd className="mt-0.5">
                {contexts.length > 0 ? (
                  <ul className="flex flex-wrap gap-x-3 gap-y-1">
                    {contexts.map((runContext) => (
                      <li key={`${runContext.type}:${runContext.id}`}>
                        <RunContextLink
                          contextId={runContext.id}
                          contextType={runContext.type}
                          label={`${contextName(runContext.type, t)} · ${runContext.id}`}
                        />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span>{t("assistant.context.none")}</span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.providerModelLabel")}
              </dt>
              <dd className="mt-0.5">
                {t("agentRuns.providerModel", {
                  provider: data.run.provider,
                  model: data.run.model,
                })}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.statusLabel")}
              </dt>
              <dd className="mt-0.5">{statusName(data.run.status, t)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.durationLabel")}
              </dt>
              <dd className="mt-0.5">
                {hydrated ? duration() : t("agentRuns.notAvailable")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.inputTokens")}
              </dt>
              <dd className="mt-0.5 tabular-nums">
                {data.run.inputTokens ?? t("agentRuns.notAvailable")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">
                {t("agentRuns.outputTokens")}
              </dt>
              <dd className="mt-0.5 tabular-nums">
                {data.run.outputTokens ?? t("agentRuns.notAvailable")}
              </dd>
            </div>
          </dl>
          <div className="flex flex-col gap-1.5">
            <h2 className="font-medium text-foreground text-xs">
              {t("agentRuns.skillsUsed")}
            </h2>
            {data.run.skills.length > 0 ? (
              <ul className="flex flex-wrap gap-x-4 gap-y-1">
                {data.run.skills.map((skill) => (
                  <li key={skill.id}>
                    <SettingsLink
                      className="text-primary text-xs underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                      section="skills"
                      skill={skill.id}
                    >
                      {skill.name} ·{" "}
                      {t("skills.version", { version: skill.version })}
                    </SettingsLink>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-xs">
                {t("agentRuns.noSkills")}
              </p>
            )}
          </div>
          <Link
            className="w-fit text-primary text-xs underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
            to="/assistant"
          >
            {t("assistant.backToAssistant")}
          </Link>
        </section>
        <AgentRunTimeline events={data.run.events} />
        <ShowResult run={data.run} />
        <DraftReview
          contextLabel={contextLabel}
          currentArtifacts={data.currentArtifacts}
          decidedByNames={data.decidedByNames}
          drafts={data.run.drafts}
          onRefresh={async () => {
            await router.invalidate({ sync: true })
          }}
          run={data.run}
          teams={workspaceTeams}
        />
        <AgentRunReviewControls
          onRefresh={async () => {
            await router.invalidate({ sync: true })
          }}
          run={data.run}
        />
      </div>
    </div>
  )
}

function ShowResult(props: { run: Awaited<ReturnType<typeof getAgentRunFn>> }) {
  const { t } = useI18n()
  if (!props.run.resultText) return null
  return (
    <Card aria-label={t("agentRuns.result")} role="region" size="sm">
      <CardHeader>
        <CardTitle aria-level={2} role="heading">
          {t("agentRuns.result")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <Markdown source={props.run.resultText} />
      </CardContent>
    </Card>
  )
}
