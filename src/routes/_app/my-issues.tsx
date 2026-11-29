import { createFileRoute } from "@tanstack/react-router"
import { deferredListHeightPx } from "@/components/app/issue-row-caps"
import {
  ActivityFeed,
  AssignedIssueGroups,
  FlatIssueList,
  groupAssigned,
  type MyActivityEntry,
  type MyIssue,
} from "@/components/app/my-issues-groups"
import { PageHeader } from "@/components/app/page-header"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useI18n } from "@/lib/i18n/context"
import type { IssueQuery } from "@/lib/issue-query"
import { type MyIssuesTab, myIssuesTabs } from "@/lib/preference-fields"
import { listIssuesFn, listMyActivityFn } from "@/server/fns"
import CircleUserIcon from "~icons/tabler/user-circle"

type MyIssuesSearch = { tab?: Exclude<MyIssuesTab, "assigned"> }

function isMyIssuesTab(value: string): value is MyIssuesTab {
  return (myIssuesTabs as readonly string[]).includes(value)
}

function listQuery(tab: MyIssuesTab): IssueQuery {
  if (tab === "created") return { createdBy: ["me"] }
  if (tab === "subscribed") return { subscribed: ["me"] }
  // Only open work: the list caps at 500 rows by updatedAt, so asking for
  // done/canceled too could push an old open issue off the page (rev-g4).
  return { assignee: ["me"], status: ["backlog", "todo", "in_progress"] }
}

export const Route = createFileRoute("/_app/my-issues")({
  component: MyIssuesPage,
  loader: async ({ deps }) => {
    const tab: MyIssuesTab = isMyIssuesTab(deps.tab) ? deps.tab : "assigned"
    if (tab === "activity") {
      const activity: MyActivityEntry[] = await listMyActivityFn({
        data: { limit: 100 },
      })
      return { activity, issues: [] as MyIssue[] }
    }
    const issues: MyIssue[] = await listIssuesFn({ data: listQuery(tab) })
    return { activity: [] as MyActivityEntry[], issues }
  },
  loaderDeps: ({ search }: { search: MyIssuesSearch }) => ({
    tab: search.tab ?? "assigned",
  }),
  validateSearch: (search: Record<string, unknown>): MyIssuesSearch =>
    typeof search.tab === "string" &&
    isMyIssuesTab(search.tab) &&
    search.tab !== "assigned"
      ? { tab: search.tab }
      : {},
})

function MyIssuesPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { t } = useI18n()
  const tab = search.tab ?? "assigned"

  return (
    <div className="flex min-h-full min-w-0 flex-col" data-testid="my-issues">
      <PageHeader
        crumbs={[{ label: t("nav.myIssues") }]}
        tabs={
          <Tabs
            onValueChange={(value) => {
              if (typeof value !== "string") return
              if (!isMyIssuesTab(value) || value === tab) return
              void navigate({
                search: value === "assigned" ? {} : { tab: value },
                to: "/my-issues",
              })
            }}
            value={tab}
          >
            <TabsList aria-label={t("myIssues.tabsAria")}>
              {myIssuesTabs.map((value) => (
                <TabsTrigger
                  data-testid={`my-issues-tab-${value}`}
                  key={value}
                  value={value}
                >
                  {t(`myIssues.tab.${value}`)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      <div
        className="min-w-0 flex-1"
        style={{
          // Reserved height of the deferred tail (same contract as
          // `/issues`): the SSR page is as tall as the hydrated page, so a
          // restored scroll position beyond the 50-row SSR head is not
          // clamped when the tail mounts. Assigned groups each render an
          // `h-9` header; created/subscribed are flat lists; the activity
          // tab has no deferred rows.
          minHeight: `${
            tab === "activity"
              ? 0
              : deferredListHeightPx(
                  data.issues.length,
                  tab === "assigned" ? groupAssigned(data.issues).length : 0,
                )
          }px`,
        }}
      >
        {tab === "assigned" ? (
          <AssignedIssueGroups
            description={t("myIssues.emptyAssignedDescription")}
            icon={CircleUserIcon}
            issues={data.issues}
            title={t("myIssues.emptyAssignedTitle")}
          />
        ) : null}
        {tab === "created" ? (
          <FlatIssueList
            description={t("myIssues.emptyCreatedDescription")}
            icon={CircleUserIcon}
            issues={data.issues}
            title={t("myIssues.emptyCreatedTitle")}
          />
        ) : null}
        {tab === "subscribed" ? (
          <FlatIssueList
            description={t("myIssues.emptySubscribedDescription")}
            icon={CircleUserIcon}
            issues={data.issues}
            title={t("myIssues.emptySubscribedTitle")}
          />
        ) : null}
        {tab === "activity" ? (
          <ActivityFeed
            description={t("myIssues.emptyActivityDescription")}
            entries={data.activity}
            icon={CircleUserIcon}
            title={t("myIssues.emptyActivityTitle")}
          />
        ) : null}
      </div>
    </div>
  )
}
