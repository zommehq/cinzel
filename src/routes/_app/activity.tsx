import { createFileRoute } from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { ListEmpty } from "@/components/app/my-issues-groups"
import { PageHeader } from "@/components/app/page-header"
import { WorkspaceActivityFeed } from "@/components/app/workspace-activity-feed"
import { Button } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { listWorkspaceActivityFn } from "@/server/fns"
import ActivityIcon from "~icons/tabler/activity"

type ActivityPage = Awaited<ReturnType<typeof listWorkspaceActivityFn>>
type ActivityItem = ActivityPage["items"][number]
type ActivityTarget = ActivityItem["targetType"]
type ActorFilter = "all" | "human" | "ai_agent"
type TargetFilter = "all" | ActivityTarget

interface ActivitySearch {
  actor: ActorFilter
  event?: string
  target: TargetFilter
}

const targetTypes = [
  "artifact",
  "cycle",
  "initiative",
  "intake",
  "invite",
  "issue",
  "label",
  "member",
  "milestone",
  "project",
  "skill",
  "team",
  "view",
  "workspace",
] as const satisfies readonly ActivityTarget[]

function isActorFilter(value: unknown): value is ActorFilter {
  return value === "all" || value === "human" || value === "ai_agent"
}

function isTargetFilter(value: unknown): value is TargetFilter {
  return value === "all" || targetTypes.some((target) => target === value)
}

export const Route = createFileRoute("/_app/activity")({
  component: WorkspaceActivityPage,
  loader: async ({ deps }) => {
    const filters = {
      actorKind: deps.actor === "all" ? undefined : deps.actor,
      targetType: deps.target === "all" ? undefined : deps.target,
    }
    const page = await listWorkspaceActivityFn({
      data: {
        limit: 50,
        ...filters,
      },
    })
    const focusedPage = deps.event
      ? await listWorkspaceActivityFn({
          data: { ...filters, eventId: deps.event, limit: 1 },
        })
      : null
    return { ...page, focusedEvent: focusedPage?.items[0] ?? null }
  },
  loaderDeps: ({ search }: { search: ActivitySearch }) => ({
    actor: search.actor,
    event: search.event,
    target: search.target,
  }),
  validateSearch: (search: Record<string, unknown>): ActivitySearch => ({
    actor: isActorFilter(search.actor) ? search.actor : "all",
    event:
      typeof search.event === "string" && search.event.length <= 64
        ? search.event
        : undefined,
    target: isTargetFilter(search.target) ? search.target : "all",
  }),
})

function WorkspaceActivityPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { t } = useI18n()
  const [error, setError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [extra, setExtra] = useState<{
    items: ActivityItem[]
    nextCursor: string | null
    ready: boolean
  }>({ items: [], nextCursor: null, ready: false })
  const pageEpoch = useRef(0)

  const actorOptions: PickerChoice[] = [
    { label: t("activityFeed.actorAll"), value: "all" },
    { label: t("activityFeed.actorHuman"), value: "human" },
    { label: t("activityFeed.actorAi"), value: "ai_agent" },
  ]
  const targetOptions: PickerChoice[] = [
    { label: t("activityFeed.targetAll"), value: "all" },
    ...targetTypes.map((target) => ({
      label: t(`activityFeed.target.${target}`),
      value: target,
    })),
  ]

  const items = useMemo(() => {
    const normal = extra.ready ? [...data.items, ...extra.items] : data.items
    const focus = data.focusedEvent
    return focus
      ? [focus, ...normal.filter((item) => item.id !== focus.id)]
      : normal
  }, [data, extra])
  const nextCursor = extra.ready ? extra.nextCursor : data.nextCursor
  const hasFilters = search.actor !== "all" || search.target !== "all"

  // A new loader page (filter change, invalidation) restarts the paging.
  useEffect(() => {
    pageEpoch.current += 1
    setExtra({ items: [], nextCursor: data.nextCursor, ready: true })
    setError(null)
    setLoadingMore(false)
  }, [data])

  function updateSearch(next: ActivitySearch) {
    pageEpoch.current += 1
    setExtra({ items: [], nextCursor: null, ready: true })
    setError(null)
    setLoadingMore(false)
    void navigate({ replace: true, search: { ...next, event: undefined } })
  }

  async function loadMore() {
    const cursor = nextCursor
    if (!cursor || loadingMore) return
    const requestEpoch = pageEpoch.current
    const filters = search
    setLoadingMore(true)
    setError(null)
    try {
      const page = await listWorkspaceActivityFn({
        data: {
          actorKind: filters.actor === "all" ? undefined : filters.actor,
          cursor,
          limit: 50,
          targetType: filters.target === "all" ? undefined : filters.target,
        },
      })
      if (requestEpoch !== pageEpoch.current) return
      setExtra((state) => ({
        items: [...state.items, ...page.items],
        nextCursor: page.nextCursor,
        ready: true,
      }))
    } catch (cause) {
      if (requestEpoch === pageEpoch.current) setError(translateError(cause, t))
    } finally {
      if (requestEpoch === pageEpoch.current) setLoadingMore(false)
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        crumbs={[{ label: t("activityFeed.title") }]}
        tabs={
          <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
            <OptionPicker
              aria-label={t("activityFeed.filterActor")}
              className="w-32"
              onSelect={(value) => {
                if (!isActorFilter(value)) return false
                updateSearch({ ...search, actor: value })
                return true
              }}
              options={actorOptions}
              placeholder={t("activityFeed.filterActor")}
              value={search.actor}
            />
            <OptionPicker
              aria-label={t("activityFeed.filterTarget")}
              className="w-40"
              onSelect={(value) => {
                if (!isTargetFilter(value)) return false
                updateSearch({ ...search, target: value })
                return true
              }}
              options={targetOptions}
              placeholder={t("activityFeed.filterTarget")}
              value={search.target}
            />
          </div>
        }
      />
      <main className="min-w-0 flex-1">
        {items.length === 0 ? (
          <ListEmpty
            icon={ActivityIcon}
            title={
              hasFilters
                ? t("activityFeed.emptyFiltered")
                : t("activityFeed.empty")
            }
          />
        ) : (
          <WorkspaceActivityFeed
            focusedEventId={data.focusedEvent?.id}
            items={items}
          />
        )}
        {error ? (
          <p className="px-3 py-2 text-destructive text-xs" role="alert">
            {error}
          </p>
        ) : null}
        {nextCursor ? (
          <div className="flex justify-center px-3 py-3">
            <Button
              aria-busy={loadingMore ? "true" : undefined}
              disabled={loadingMore}
              onClick={() => void loadMore()}
              variant="outline"
            >
              {t("activityFeed.loadMore")}
            </Button>
          </div>
        ) : null}
      </main>
    </div>
  )
}
