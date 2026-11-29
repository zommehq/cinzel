import { createFileRoute, Link } from "@tanstack/react-router"
import { PageHeader } from "@/components/app/page-header"
import { ProjectTimeline } from "@/components/app/project-timeline"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Item, ItemActions, ItemContent, ItemTitle } from "@/components/ui/item"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useI18n } from "@/lib/i18n/context"
import { listInitiativesFn, listProjectsFn } from "@/server/fns"
import GitBranchIcon from "~icons/tabler/git-branch"

const roadmapStatuses = ["active", "planned", "all"] as const
type RoadmapStatus = (typeof roadmapStatuses)[number]

interface RoadmapSearch {
  status?: RoadmapStatus
}

type RoadmapInitiative = Awaited<ReturnType<typeof listInitiativesFn>>[number]
type RoadmapProject = Awaited<ReturnType<typeof listProjectsFn>>[number]

interface RoadmapInitiativeGroup {
  initiative: RoadmapInitiative
  projects: RoadmapProject[]
}

export const Route = createFileRoute("/_app/roadmap")({
  component: RoadmapPage,
  loader: async () => {
    const [initiatives, projects] = await Promise.all([
      listInitiativesFn(),
      listProjectsFn(),
    ])
    return { initiatives, projects }
  },
  validateSearch: (search: Record<string, unknown>): RoadmapSearch =>
    search.status === "active" ||
    search.status === "planned" ||
    search.status === "all"
      ? { status: search.status }
      : {},
})

function RoadmapEmpty({ title }: { title: string }) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <GitBranchIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
      </EmptyHeader>
    </Empty>
  )
}

function RoadmapPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { t } = useI18n()
  const status = search.status ?? "all"
  const projects =
    status === "active"
      ? data.projects.filter((project) => project.status === "in_progress")
      : status === "planned"
        ? data.projects.filter((project) => project.status === "planned")
        : data.projects
  const initiativeGroups: RoadmapInitiativeGroup[] = data.initiatives.flatMap(
    (initiative) => {
      const groupedProjects = projects.filter(
        (project) => project.initiativeId === initiative.id,
      )
      return groupedProjects.length > 0
        ? [{ initiative, projects: groupedProjects }]
        : []
    },
  )
  const unassignedProjects = projects.filter(
    (project) => project.initiativeId === null,
  )

  return (
    <div className="flex min-h-full min-w-0 flex-col">
      <PageHeader
        crumbs={[{ label: t("roadmap.title") }]}
        tabs={
          <Tabs
            value={status}
            onValueChange={(value) => {
              if (
                value !== "active" &&
                value !== "planned" &&
                value !== "all"
              ) {
                return
              }
              void navigate({ search: { status: value }, to: "/roadmap" })
            }}
          >
            <TabsList aria-label={t("roadmap.filterAria")}>
              <TabsTrigger value="active">
                {t("projectStatus.in_progress")}
              </TabsTrigger>
              <TabsTrigger value="planned">
                {t("projectStatus.planned")}
              </TabsTrigger>
              <TabsTrigger value="all">{t("roadmap.all")}</TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />
      <main className="min-w-0 flex-1 p-3">
        {data.projects.length === 0 ? (
          <RoadmapEmpty title={t("roadmap.empty")} />
        ) : null}
        {data.projects.length > 0 && projects.length === 0 ? (
          <RoadmapEmpty title={t("roadmap.emptyFilter")} />
        ) : null}
        {projects.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-3">
            {initiativeGroups.map((group) => (
              <InitiativeRoadmapGroup key={group.initiative.id} group={group} />
            ))}
            {unassignedProjects.length > 0 ? (
              <ProjectGroup
                chartId="unassigned"
                projects={unassignedProjects}
                title={t("roadmap.unassigned")}
              />
            ) : null}
          </div>
        ) : null}
      </main>
    </div>
  )
}

function InitiativeRoadmapGroup({ group }: { group: RoadmapInitiativeGroup }) {
  return (
    <RoadmapGroupCard
      title={
        <Link
          className="hover:underline"
          params={{ initiativeId: group.initiative.id }}
          to="/initiatives/$initiativeId"
        >
          {group.initiative.name}
        </Link>
      }
    >
      <ProjectGroupContent
        chartId={group.initiative.id}
        projects={group.projects}
      />
    </RoadmapGroupCard>
  )
}

function ProjectGroup({
  chartId,
  projects,
  title,
}: {
  chartId: string
  projects: RoadmapProject[]
  title: string
}) {
  return (
    <RoadmapGroupCard title={title}>
      <ProjectGroupContent chartId={chartId} projects={projects} />
    </RoadmapGroupCard>
  )
}

/**
 * Card of one roadmap group, titled by an `h2` and kept inside a `section`
 * so the group stays a labelled region of the page.
 */
function RoadmapGroupCard({
  children,
  title,
}: {
  children: React.ReactNode
  title: React.ReactNode
}) {
  return (
    <section className="min-w-0">
      <Card size="sm">
        <CardHeader className="border-b">
          <CardTitle>
            <h2>{title}</h2>
          </CardTitle>
        </CardHeader>
        {children}
      </Card>
    </section>
  )
}

function ProjectGroupContent({
  chartId,
  projects,
}: {
  chartId: string
  projects: RoadmapProject[]
}) {
  const { t } = useI18n()
  const datedProjects = projects.filter(
    (project) => project.startDate !== null || project.targetDate !== null,
  )
  const projectsWithoutDates = projects.filter(
    (project) => project.startDate === null && project.targetDate === null,
  )

  return (
    <CardContent className="flex min-w-0 flex-col gap-3">
      {datedProjects.length > 0 ? (
        <div className="min-w-0 overflow-x-auto">
          <ProjectTimeline chartId={chartId} projects={datedProjects} />
        </div>
      ) : null}
      {projectsWithoutDates.length > 0 ? (
        <div className="min-w-0">
          <h3 className="mb-1 text-xs text-muted-foreground">
            {t("roadmap.withoutDates")}
          </h3>
          <ul className="flex flex-col">
            {projectsWithoutDates.map((project) => (
              <li key={project.id}>
                <Item
                  render={
                    <Link
                      params={{ projectId: project.id }}
                      to="/projects/$projectId"
                    />
                  }
                  size="xs"
                >
                  <ItemContent className="min-w-0">
                    <ItemTitle className="min-w-0 max-w-full">
                      <span className="truncate">{project.name}</span>
                    </ItemTitle>
                  </ItemContent>
                  <ItemActions className="shrink-0 text-muted-foreground">
                    {t("project.noStartDate")}
                  </ItemActions>
                </Item>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </CardContent>
  )
}
