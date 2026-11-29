import { Link } from "@tanstack/react-router"
import { useMemo } from "react"
import { IssueRow } from "@/components/app/issue-row"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { useI18n } from "@/lib/i18n/context"
import { activityKey } from "@/lib/issue-fields"
import { toIssueRow } from "@/lib/issue-row-model"
import { cn } from "@/lib/utils"
import CalendarIcon from "~icons/tabler/calendar"
import CircleIcon from "~icons/tabler/circle"
import GitBranchIcon from "~icons/tabler/git-branch"
import ListIcon from "~icons/tabler/list"
import { groupRowCaps, IssueRowList, SSR_ROW_LIMIT } from "./issue-row-list"

/** An `unplugin-icons` component. */
export type IconComponent = React.ComponentType<React.SVGProps<SVGSVGElement>>

/** Focus buckets for the Assigned tab, in BR-PAR-038 order. */
export const focusGroups = [
  "blocking",
  "currentCycle",
  "otherActive",
  "backlog",
] as const
export type FocusGroup = (typeof focusGroups)[number]

type Groupable = {
  blocking: boolean
  inCurrentCycle: boolean
  status: string
}

const groupIcon: Record<FocusGroup, IconComponent> = {
  backlog: ListIcon,
  blocking: GitBranchIcon,
  currentCycle: CalendarIcon,
  otherActive: CircleIcon,
}

/**
 * First matching bucket. Done and canceled stay out (BR-PAR-038). Blocking
 * wins over the current cycle; the current cycle wins over status buckets.
 */
export function focusGroup(issue: Groupable): FocusGroup | null {
  if (issue.status === "done" || issue.status === "canceled") return null
  if (issue.blocking) return "blocking"
  if (issue.inCurrentCycle) return "currentCycle"
  if (issue.status === "todo" || issue.status === "in_progress") {
    return "otherActive"
  }
  if (issue.status === "backlog") return "backlog"
  return null
}

export function groupAssigned<T extends Groupable>(issues: readonly T[]) {
  const buckets: Record<FocusGroup, T[]> = {
    backlog: [],
    blocking: [],
    currentCycle: [],
    otherActive: [],
  }
  for (const issue of issues) {
    const group = focusGroup(issue)
    if (group) buckets[group].push(issue)
  }
  return focusGroups
    .filter((id) => buckets[id].length > 0)
    .map((id) => ({ id, items: buckets[id] }))
}

/** Fields `IssueRow` reads. `listIssues` fills them; grouping uses the rest. */
export type MyIssue = Groupable & {
  assigneeName: string | null
  assigneeUserId: string | null
  blockedByCount: number
  createdAt: Date | number | string | null
  dueDate: string | null
  estimate: number | null
  id: string
  key: string
  labels: Array<{ color: string; id: string; name: string }>
  parentKey: string | null
  priority: string
  projectName: string | null
  subIssueCount: number
  subIssueDoneCount: number
  title: string
}

function IssueRows({
  issues,
  ssrLimit,
}: {
  issues: MyIssue[]
  /** Rows this group may spend from the server-render budget (option (c)). */
  ssrLimit?: number
}) {
  return (
    <IssueRowList
      items={issues}
      keyOf={(issue) => issue.id}
      renderRow={(issue) => <IssueRow issue={toIssueRow(issue)} />}
      ssrLimit={ssrLimit ?? SSR_ROW_LIMIT}
    />
  )
}

/**
 * Empty state of a list: the preset `Empty` with its icon media, a short
 * title, up to two lines of guidance and an optional compact action. The
 * `data-slot` names are the ones the
 * Solid `EmptyState` emitted (specs measure them). Copy is the consumer's.
 */
export function ListEmpty({
  action,
  className,
  description,
  icon: Icon,
  title,
}: {
  action?: React.ReactNode
  className?: string
  description?: React.ReactNode
  icon: IconComponent
  title: React.ReactNode
}) {
  return (
    <Empty className={cn("flex-none", className)} data-slot="empty-state">
      <EmptyHeader>
        <EmptyMedia
          aria-hidden="true"
          data-slot="empty-state-illustration"
          variant="icon"
        >
          <Icon />
        </EmptyMedia>
        <EmptyTitle data-slot="empty-state-title">{title}</EmptyTitle>
        {description ? (
          <EmptyDescription
            className="line-clamp-2"
            data-slot="empty-state-description"
          >
            {description}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      {action ? (
        <EmptyContent data-slot="empty-state-action">{action}</EmptyContent>
      ) : null}
    </Empty>
  )
}

/** Assigned tab: non-empty focus groups, or the empty state. */
export function AssignedIssueGroups({
  description,
  icon,
  issues,
  title,
}: {
  description: string
  icon: IconComponent
  issues: MyIssue[]
  title: string
}) {
  const { t } = useI18n()
  const groups = useMemo(() => groupAssigned(issues), [issues])
  const rowCaps = useMemo(
    () => groupRowCaps(groups, new Set(), SSR_ROW_LIMIT),
    [groups],
  )
  if (groups.length === 0) {
    return <ListEmpty description={description} icon={icon} title={title} />
  }
  return (
    <>
      {groups.map((group) => {
        const GroupIcon = groupIcon[group.id]
        return (
          <section
            data-group={group.id}
            data-testid="my-issues-group"
            key={group.id}
          >
            <header
              className="flex h-9 items-center gap-1.5 border-border/60 border-b bg-muted/40 px-3 text-muted-foreground"
              data-slot="group-header"
            >
              <GroupIcon className="size-4 shrink-0" />
              <span className="min-w-0 truncate font-medium text-foreground text-xs/relaxed">
                {t(`myIssues.group.${group.id}`)}
              </span>
              <span className="shrink-0 text-xs tabular-nums">
                {group.items.length}
              </span>
            </header>
            <IssueRows
              issues={group.items}
              ssrLimit={rowCaps.get(group.id) ?? 0}
            />
          </section>
        )
      })}
    </>
  )
}

/** Created and Subscribed: the list order from `listIssues`, no groups. */
export function FlatIssueList({
  description,
  icon,
  issues,
  title,
}: {
  description: string
  icon: IconComponent
  issues: MyIssue[]
  title: string
}) {
  if (issues.length === 0) {
    return <ListEmpty description={description} icon={icon} title={title} />
  }
  return (
    <div data-testid="my-issues-flat">
      <IssueRows issues={issues} />
    </div>
  )
}

export type MyActivityEntry = {
  date: string
  event: { id: string; type: string }
  issue: { id: string; key: string; title: string }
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

function groupByDate(entries: readonly MyActivityEntry[]) {
  const groups: { date: string; items: MyActivityEntry[] }[] = []
  for (const entry of entries) {
    const last = groups[groups.length - 1]
    if (last?.date === entry.date) last.items.push(entry)
    else groups.push({ date: entry.date, items: [entry] })
  }
  return groups
}

/** Activity tab: one header per UTC day, newest first, no paging. */
export function ActivityFeed({
  description,
  entries,
  icon,
  title,
}: {
  description: string
  entries: MyActivityEntry[]
  icon: IconComponent
  title: string
}) {
  const { locale, t } = useI18n()
  const groups = groupByDate(entries)
  const dayLabel = (date: string) => {
    if (date === utcDay(0)) return t("myIssues.today")
    if (date === utcDay(-1)) return t("myIssues.yesterday")
    return formatUtcDay(date, locale)
  }
  if (groups.length === 0) {
    return <ListEmpty description={description} icon={icon} title={title} />
  }
  return (
    <>
      {groups.map((group) => (
        <section key={group.date}>
          <h2
            className="flex h-9 items-center border-border/60 border-b bg-muted/40 px-3 font-medium text-foreground text-xs/relaxed"
            data-date={group.date}
            data-testid="my-issues-day"
          >
            {dayLabel(group.date)}
          </h2>
          <ul>
            {group.items.map((entry) => (
              <li
                className="flex h-10 min-w-0 items-center gap-2 border-border/80 border-b px-3 text-xs/relaxed"
                data-testid="my-issues-activity"
                key={entry.event.id}
              >
                <span className="shrink-0 text-muted-foreground">
                  {t(activityKey(entry.event.type))}
                </span>
                <Link
                  className="min-w-0 truncate font-medium text-foreground hover:underline"
                  params={{ issueId: entry.issue.id }}
                  to="/issues/$issueId"
                >
                  <span className="text-muted-foreground">
                    {entry.issue.key}
                  </span>
                  <span className="ml-1.5">{entry.issue.title}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  )
}
