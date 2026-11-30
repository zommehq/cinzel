import { Link } from "@tanstack/react-router"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { relativeTime } from "@/components/app/notification-row"
import { Chip } from "@/components/ui/chip"
import { activityActorLabel } from "@/lib/activity-actor-label"
import { useI18n } from "@/lib/i18n/context"
import { activityKey } from "@/lib/issue-fields"
import { useHydrated } from "@/lib/use-hydrated"
import type { listWorkspaceActivityFn } from "@/server/fns"
import { VirtualList } from "./virtual-list"

type WorkspaceActivityItem = Awaited<
  ReturnType<typeof listWorkspaceActivityFn>
>["items"][number]

function instant(value: Date | string | number): Date | null {
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const targetLinkClass =
  "min-w-0 truncate font-medium text-foreground hover:underline"

function ActivityTarget({
  artifactAvailable,
  targetId,
  targetTitle,
  targetType,
}: {
  artifactAvailable: boolean | null
  targetId: string
  targetTitle: string
  targetType: WorkspaceActivityItem["targetType"]
}) {
  switch (targetType) {
    case "issue":
      return (
        <Link
          className={targetLinkClass}
          params={{ issueId: targetId }}
          to="/issues/$issueId"
        >
          {targetTitle}
        </Link>
      )
    case "project":
      return (
        <Link
          className={targetLinkClass}
          params={{ projectId: targetId }}
          to="/projects/$projectId"
        >
          {targetTitle}
        </Link>
      )
    case "initiative":
      return (
        <Link
          className={targetLinkClass}
          params={{ initiativeId: targetId }}
          to="/initiatives/$initiativeId"
        >
          {targetTitle}
        </Link>
      )
    case "artifact":
      if (artifactAvailable !== true) break
      return (
        <Link
          className={targetLinkClass}
          params={{ artifactId: targetId }}
          to="/documents/$artifactId"
        >
          {targetTitle}
        </Link>
      )
    case "intake":
      return (
        <Link
          className={targetLinkClass}
          params={{ intakeId: targetId }}
          search={{}}
          to="/intakes/$intakeId"
        >
          {targetTitle}
        </Link>
      )
  }
  return (
    <span className="min-w-0 truncate font-medium text-foreground">
      {targetTitle}
    </span>
  )
}

function WorkspaceActivityRow({
  focused,
  item,
}: {
  focused: boolean
  item: WorkspaceActivityItem
}) {
  const { formatDateTime, locale, t } = useI18n()
  const hydrated = useHydrated()
  const actorName = activityActorLabel(item.type, item.actor.name, t)
  const createdAt = hydrated ? instant(item.createdAt) : null

  return (
    <li
      className={`flex min-h-12 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-border border-b px-3 py-2 text-xs/relaxed ${focused ? "bg-muted" : ""}`}
      id={`activity-event-${item.id}`}
    >
      <MemberAvatar member={{ ...item.actor, name: actorName }} />
      <span className="shrink-0 font-medium text-foreground">{actorName}</span>
      <AgentBadge member={item.actor} />
      {item.actor.kind === "ai_agent" ? (
        <Chip variant="project">{t("activityFeed.aiBadge")}</Chip>
      ) : null}
      <span className="min-w-0 text-muted-foreground">
        {t(activityKey(item.type))}
      </span>
      {item.targetTitle ? (
        <ActivityTarget
          artifactAvailable={item.artifactAvailable}
          targetId={item.targetId}
          targetTitle={item.targetTitle}
          targetType={item.targetType}
        />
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
      {createdAt ? (
        <time
          className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums"
          dateTime={createdAt.toISOString()}
          title={formatDateTime(createdAt)}
        >
          {relativeTime(createdAt, new Date(), locale)}
        </time>
      ) : null}
    </li>
  )
}

export function WorkspaceActivityFeed({
  focusedEventId,
  items,
}: {
  focusedEventId?: string
  items: readonly WorkspaceActivityItem[]
}) {
  // Paged feed (50 per page, "load more" grows it without bound): only the
  // rows near the visible window are mounted. The focused event is the
  // first row, so it is always in the server-rendered head.
  return (
    <ul>
      <VirtualList
        estimateSize={48}
        items={items}
        keyOf={(item) => item.id}
        renderItem={(item) => (
          <WorkspaceActivityRow
            focused={item.id === focusedEventId}
            item={item}
          />
        )}
        spacer="li"
      />
    </ul>
  )
}
