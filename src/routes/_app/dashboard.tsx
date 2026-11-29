import { createFileRoute, Link } from "@tanstack/react-router"
import { cycleLabel } from "@/components/app/cycle-progress"
import { formatDueDate } from "@/components/app/issue-row"
import { PageHeader } from "@/components/app/page-header"
import { WorkspaceActivityFeed } from "@/components/app/workspace-activity-feed"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty"
import { Item, ItemActions, ItemContent, ItemTitle } from "@/components/ui/item"
import { cycleState, todayIsoDate } from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import { healthStateKey } from "@/lib/project-fields"
import { cn } from "@/lib/utils"
import {
  listCyclesFn,
  listIntakesFn,
  listPendingAgentDraftRunsFn,
  listProjectsFn,
  listWorkspaceActivityFn,
} from "@/server/fns"
import { intakeStatusKey } from "./intakes"

export const Route = createFileRoute("/_app/dashboard")({
  component: DashboardPage,
  loader: async ({ context }) => {
    const teams =
      context.shell.authenticated && !context.shell.needsWorkspace
        ? context.shell.teams
        : []
    const [intakeLists, cycleLists, projects, pendingReviews, activity] =
      await Promise.all([
        Promise.all(
          teams.map((team) => listIntakesFn({ data: { teamId: team.id } })),
        ),
        Promise.all(
          teams.map((team) => listCyclesFn({ data: { teamId: team.id } })),
        ),
        listProjectsFn(),
        listPendingAgentDraftRunsFn({ data: { limit: 6 } }),
        listWorkspaceActivityFn({ data: { limit: 6 } }),
      ])
    const today = todayIsoDate()
    return {
      activity: activity.items,
      cycles: cycleLists
        .flat()
        .filter((cycle) => cycleState(cycle, today) === "active"),
      intakes: intakeLists
        .flat()
        .filter(
          (intake) =>
            intake.status === "open" ||
            intake.status === "needs_info" ||
            (intake.status === "snoozed" && intake.snoozeExpired),
        ),
      pendingReviews,
      projects: projects.filter(
        (project) =>
          project.status !== "completed" &&
          project.status !== "canceled" &&
          ["at_risk", "off_track", "missing_update"].includes(
            project.healthState,
          ),
      ),
      teams,
    }
  },
})

function DashboardPage() {
  const data = Route.useLoaderData()
  const { formatDateTime, t } = useI18n()

  return (
    <div className="flex min-h-full min-w-0 flex-col">
      <PageHeader crumbs={[{ label: t("dashboard.title") }]} />
      <main className="grid min-w-0 flex-1 grid-cols-1 content-start gap-3 p-3 md:grid-cols-2 xl:grid-cols-3">
        <DashboardSection title={t("dashboard.intakes")}>
          {data.intakes.length > 0 ? (
            <ul className="flex flex-col">
              {data.intakes.slice(0, 6).map((intake) => (
                <li key={intake.id}>
                  <DashboardRow
                    meta={t(intakeStatusKey(intake.status))}
                    render={
                      <Link
                        params={{ intakeId: intake.id }}
                        search={{}}
                        to="/intakes/$intakeId"
                      />
                    }
                    title={intake.title}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyMessage>{t("dashboard.emptyIntakes")}</EmptyMessage>
          )}
        </DashboardSection>
        <DashboardSection title={t("dashboard.currentCycles")}>
          {data.cycles.length > 0 ? (
            <ul className="flex flex-col">
              {data.cycles.map((cycle) => {
                const team = data.teams.find((item) => item.id === cycle.teamId)
                return (
                  <li key={cycle.id}>
                    <DashboardRow
                      meta={
                        <>
                          {team?.name ?? ""} ·{" "}
                          {formatDueDate(cycle.startDate, formatDateTime)} –{" "}
                          {formatDueDate(cycle.endDate, formatDateTime)}
                        </>
                      }
                      render={
                        <Link
                          params={{ cycleId: cycle.id }}
                          to="/cycles/$cycleId"
                        />
                      }
                      title={cycleLabel(cycle, t)}
                    />
                  </li>
                )
              })}
            </ul>
          ) : (
            <EmptyMessage>{t("dashboard.emptyCycles")}</EmptyMessage>
          )}
        </DashboardSection>
        <DashboardSection title={t("dashboard.attentionProjects")}>
          {data.projects.length > 0 ? (
            <ul className="flex flex-col">
              {data.projects.slice(0, 6).map((project) => (
                <li key={project.id}>
                  <DashboardRow
                    meta={t(healthStateKey(project.healthState))}
                    render={
                      <Link
                        params={{ projectId: project.id }}
                        to="/projects/$projectId"
                      />
                    }
                    title={project.name}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyMessage>{t("dashboard.emptyProjects")}</EmptyMessage>
          )}
        </DashboardSection>
        <DashboardSection title={t("dashboard.reviews")}>
          {data.pendingReviews.length > 0 ? (
            <ul className="flex flex-col">
              {data.pendingReviews.slice(0, 6).map((review) => (
                <li key={review.runId}>
                  <DashboardRow
                    fullTitle={review.prompt}
                    meta={t("dashboard.pendingDrafts", {
                      count: review.draftCount,
                    })}
                    render={
                      <Link
                        params={{ runId: review.runId }}
                        to="/assistant/runs/$runId"
                      />
                    }
                    title={review.prompt}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <EmptyMessage>{t("dashboard.emptyReviews")}</EmptyMessage>
          )}
        </DashboardSection>
        <DashboardSection
          className="md:col-span-2"
          title={t("dashboard.activity")}
        >
          {data.activity.length > 0 ? (
            <WorkspaceActivityFeed items={data.activity} />
          ) : (
            <EmptyMessage>{t("dashboard.emptyActivity")}</EmptyMessage>
          )}
        </DashboardSection>
      </main>
    </div>
  )
}

/**
 * One dashboard block: a card titled by an `h2`, kept inside a `section` so
 * the block stays a labelled region of the page.
 */
function DashboardSection({
  children,
  className,
  title,
}: {
  children: React.ReactNode
  className?: string
  title: string
}) {
  return (
    <section className={cn("min-w-0", className)}>
      <Card className="h-full" size="sm">
        <CardHeader className="border-b">
          <CardTitle>
            <h2>{title}</h2>
          </CardTitle>
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </section>
  )
}

/** A linked row of a dashboard list: title on the left, meta on the right. */
function DashboardRow({
  fullTitle,
  meta,
  render,
  title,
}: {
  /** Full text for the native tooltip when the title is cut. */
  fullTitle?: string
  meta: React.ReactNode
  render: React.ReactElement
  title: React.ReactNode
}) {
  return (
    <Item render={render} size="xs">
      <ItemContent className="min-w-0">
        <ItemTitle className="min-w-0 max-w-full" title={fullTitle}>
          <span className="truncate">{title}</span>
        </ItemTitle>
      </ItemContent>
      <ItemActions className="shrink-0 text-muted-foreground">
        {meta}
      </ItemActions>
    </Item>
  )
}

function EmptyMessage({ children }: { children: React.ReactNode }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyDescription>{children}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
