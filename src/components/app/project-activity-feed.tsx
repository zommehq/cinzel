import { Link } from "@tanstack/react-router"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { activityActorLabel } from "@/lib/activity-actor-label"
import { useI18n } from "@/lib/i18n/context"
import { activityKey } from "@/lib/issue-fields"
import { useHydrated } from "@/lib/use-hydrated"
import CircleUserIcon from "~icons/tabler/user-circle"

/** One row of `listProjectActivity`. `createdAt` may arrive as a Date or an ISO string. */
export type ProjectActivityFeedItem = {
  actor: {
    id: string
    image?: string | null
    name: string
    userKind?: string
  } | null
  createdAt: Date | string | number
  id: string
  issue: { id: string; key: string; title: string } | null
  runId: string | null
  type: string
}

function utcDay(offset: number) {
  const date = new Date()
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

function formatUtcDay(value: string, locale: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return value
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  )
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(date)
}

function instant(value: Date | string | number): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function utcDate(value: Date | string | number) {
  return instant(value)?.toISOString().slice(0, 10) ?? ""
}

function groupByDate(items: readonly ProjectActivityFeedItem[]) {
  const groups: { date: string; items: ProjectActivityFeedItem[] }[] = []
  for (const item of items) {
    const date = utcDate(item.createdAt)
    const last = groups[groups.length - 1]
    if (last?.date === date) last.items.push(item)
    else groups.push({ date, items: [item] })
  }
  return groups
}

/**
 * Project activity, newest first, one header per UTC day (same shape as
 * My issues). The clock renders only after hydration: the worker timezone
 * is not the browser's.
 */
export function ProjectActivityFeed({
  items,
}: {
  items: readonly ProjectActivityFeedItem[]
}) {
  const { formatDateTime, locale, t } = useI18n()
  const hydrated = useHydrated()
  const groups = groupByDate(items)
  const dayLabel = (date: string) => {
    if (date === utcDay(0)) return t("myIssues.today")
    if (date === utcDay(-1)) return t("myIssues.yesterday")
    return formatUtcDay(date, locale)
  }
  const actorName = (item: ProjectActivityFeedItem) =>
    activityActorLabel(item.type, item.actor?.name, t)

  if (groups.length === 0) {
    return (
      <div data-testid="project-activity-empty">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CircleUserIcon />
            </EmptyMedia>
            <EmptyTitle>{t("project.noActivity")}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </div>
    )
  }
  return (
    <>
      {groups.map((group) => (
        <section key={group.date}>
          <h2
            className="flex h-9 items-center border-b border-border/60 bg-muted/40 px-3 text-xs/relaxed font-medium text-foreground"
            data-date={group.date}
            data-testid="project-activity-day"
            suppressHydrationWarning
          >
            {dayLabel(group.date)}
          </h2>
          <ul>
            {group.items.map((item) => {
              const when = hydrated ? instant(item.createdAt) : null
              return (
                <li
                  key={item.id}
                  className="flex min-h-10 w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 border-b border-border/80 px-3 py-1 text-xs/relaxed"
                  data-testid="project-activity-row"
                  data-type={item.type}
                >
                  <MemberAvatar
                    decorative={false}
                    member={{ ...item.actor, name: actorName(item) }}
                    size="xs"
                  />
                  <span className="shrink-0 font-medium text-foreground">
                    {actorName(item)}
                  </span>
                  <AgentBadge member={item.actor} />
                  <span className="min-w-0 truncate text-muted-foreground">
                    {t(activityKey(item.type))}
                  </span>
                  {item.issue ? (
                    <Link
                      className="min-w-0 truncate font-medium text-foreground hover:underline"
                      {...issueLinkProps(item.issue.id)}
                    >
                      <span className="text-muted-foreground">
                        {item.issue.key}
                      </span>
                      <span className="ml-1.5">{item.issue.title}</span>
                    </Link>
                  ) : null}
                  {item.runId ? (
                    <Link
                      className="shrink-0 rounded-sm text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30"
                      params={{ runId: item.runId }}
                      to="/assistant/runs/$runId"
                    >
                      {t("activity.viewRun")}
                    </Link>
                  ) : null}
                  {when ? (
                    <time
                      className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
                      data-testid="project-activity-time"
                      dateTime={when.toISOString()}
                    >
                      {formatDateTime(when)}
                    </time>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </>
  )
}

function issueLinkProps(issueId: string) {
  return { params: { issueId }, to: "/issues/$issueId" } as const
}
