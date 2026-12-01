import { Link } from "@tanstack/react-router"
import { IconButton } from "@/components/app/icon-button"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { activityActorLabel } from "@/lib/activity-actor-label"
import type { Translate } from "@/lib/i18n/dictionary"
import { activityKey } from "@/lib/issue-fields"
import { cn } from "@/lib/utils"
import type { listNotificationsFn } from "@/server/fns"
import CheckIcon from "~icons/tabler/check"
import CircleIcon from "~icons/tabler/circle"
import FolderIcon from "~icons/tabler/folder"
import InboxIcon from "~icons/tabler/inbox"
import XIcon from "~icons/tabler/x"

/** One row of `listNotificationsFn`, dates as the server function ships them. */
export type NotificationItem = Awaited<
  ReturnType<typeof listNotificationsFn>
>["items"][number]

/** Search of `/inbox` a row links to: the notification and its record. */
export interface NotificationTarget {
  filter?: "unread"
  issue?: string
  n?: string
}

/**
 * The sentence after the actor's name ("commented on PLA-3"). Event types
 * with a personal wording use the `notification.*` catalog; the rest fall
 * back to the neutral `activity.*` label so a new event type never renders
 * a bare key. `issue.assigned` reads differently depending on whether the
 * recipient is the new assignee.
 */
export function notificationSummary(
  item: NotificationItem,
  t: Translate,
  currentUserId: string,
): string {
  const key = item.issue?.key ?? ""
  switch (item.event.type) {
    case "issue.assigned": {
      const assignee = assigneeOf(item.event.payload)
      if (assignee === currentUserId) return t("notification.assigned")
      if (!assignee) return t("notification.unassigned", { key })
      return t("activity.assigned")
    }
    case "issue.archived":
      return t("notification.archived", { key })
    case "issue.commented":
      return t("notification.commented", { key })
    case "issue.cycle_changed":
      return t("notification.cycleChanged", { key })
    // The inbox hides a trashed issue's reference (and its key) until it is
    // restored, so the sentence names the issue only when the key is there.
    case "issue.deleted":
      return key
        ? t("notification.deleted", { key })
        : t("notification.deletedHidden")
    case "issue.description_changed":
      return t("notification.descriptionChanged", { key })
    case "issue.due_date_changed":
      return t("notification.dueDateChanged", { key })
    case "issue.estimate_changed":
      return t("notification.estimateChanged", { key })
    case "issue.labels_changed":
      return t("notification.labelsChanged", { key })
    case "issue.mentioned":
      return t("notification.mentioned", { key })
    case "issue.milestone_changed":
      return t("notification.milestoneChanged", { key })
    case "issue.parent_changed":
      return t("notification.parentChanged", { key })
    case "issue.priority_changed":
      return t("notification.priorityChanged", { key })
    case "issue.project_changed":
      return t("notification.projectChanged", { key })
    case "issue.relation_added":
      return t("notification.relationAdded", { key })
    case "issue.relation_removed":
      return t("notification.relationRemoved", { key })
    case "issue.restored":
      return t("notification.restored", { key })
    case "issue.status_changed":
      return t("notification.statusChanged", { key })
    case "issue.team_changed":
      return t("notification.teamChanged", { key })
    case "issue.title_changed":
      return t("notification.titleChanged", { key })
    case "issue.unarchived":
      return t("notification.unarchived", { key })
    case "project.update_posted":
      return t("notification.projectUpdate", {
        project: item.project?.name ?? "",
      })
    case "project.update_overdue":
      return t("notification.projectUpdateOverdue", {
        project: item.project?.name ?? "",
      })
    default:
      return t(activityKey(item.event.type))
  }
}

/**
 * Whose name the row starts with: "Cinzel" for system notices, else the
 * actor. The rule is the shared `activityActorLabel`, so the row, the detail
 * pane and the activity feeds never read the same event differently.
 */
export function notificationActorLabel(
  item: NotificationItem,
  t: Translate,
): string {
  return activityActorLabel(item.event.type, item.actor?.name, t)
}

function assigneeOf(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as { assigneeUserId?: unknown }
    return typeof parsed.assigneeUserId === "string"
      ? parsed.assigneeUserId
      : ""
  } catch {
    return ""
  }
}

const relativeUnits: Array<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * 24 * 60 * 60],
  ["month", 30 * 24 * 60 * 60],
  ["week", 7 * 24 * 60 * 60],
  ["day", 24 * 60 * 60],
  ["hour", 60 * 60],
  ["minute", 60],
]

/**
 * "3 min ago" / "yesterday" in the active locale; under a minute reads
 * "now". Client-only by design: the server's clock and ICU would not match
 * the browser's, so callers render it behind a hydration gate.
 */
export function relativeTime(value: Date, now: Date, locale: string): string {
  const seconds = Math.round((value.getTime() - now.getTime()) / 1000)
  const format = new Intl.RelativeTimeFormat(locale, {
    numeric: "auto",
    style: "narrow",
  })
  for (const [unit, size] of relativeUnits) {
    if (Math.abs(seconds) >= size) {
      return format.format(Math.trunc(seconds / size), unit)
    }
  }
  return format.format(0, "second")
}

export interface NotificationRowProps {
  /** Whether this row is the one open in the detail pane. */
  active: boolean
  currentUserId: string
  item: NotificationItem
  /** Relative age, already localized; empty before hydration. */
  age: string
  /** Absolute timestamp for the tooltip of the age. */
  ageTitle: string
  onDelete: (item: NotificationItem) => void
  /**
   * Click on the row's link; the page may `preventDefault` to mark the row
   * read before navigating, so the detail arrives already read.
   */
  onOpen: (item: NotificationItem, event: React.MouseEvent) => void
  onToggleRead: (item: NotificationItem) => void
  t: Translate
  target: NotificationTarget
}

/**
 * One inbox row: actor, summary and the record it is about, the unread dot
 * and the age, with the per-row actions (read/unread, delete) sitting beside
 * the link rather than inside it so the row stays one anchor. Two text lines
 * on purpose: the 32px list row of the design table is for single-line
 * issue rows; notifications carry a sentence plus a title.
 */
export function NotificationRow({
  active,
  age,
  ageTitle,
  currentUserId,
  item,
  onDelete,
  onOpen,
  onToggleRead,
  t,
  target,
}: NotificationRowProps) {
  const unread = item.readAt === null
  const record = item.issue
    ? `${item.issue.key} · ${item.issue.title}`
    : (item.project?.name ?? "")
  const toggleLabel = unread ? t("inbox.markRead") : t("inbox.markUnread")
  return (
    <li
      className={cn(
        "group relative border-border border-b",
        active ? "bg-muted" : "hover:bg-muted/60",
      )}
      data-active={active ? "true" : "false"}
      data-notification-id={item.id}
      data-testid="notification-row"
      data-unread={unread ? "true" : "false"}
    >
      <Link
        className="flex w-full items-start gap-2 py-2 pr-16 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset"
        onClick={(event) => onOpen(item, event)}
        // No intent preload: hovering rows would run the inbox loader (list
        // plus issue detail) once per row, for a page the click reloads
        // anyway after marking the row read.
        preload={false}
        search={target}
        to="/inbox"
      >
        <span
          aria-hidden="true"
          className={cn(
            "mt-1.5 size-2 shrink-0 rounded-full",
            unread ? "bg-primary" : "bg-transparent",
          )}
        />
        {item.issue ? (
          <CircleIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        ) : (
          <FolderIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-xs/relaxed",
                unread
                  ? "font-medium text-foreground"
                  : "text-muted-foreground",
              )}
            >
              <span className="text-foreground">
                <MemberAvatar
                  member={{
                    ...item.actor,
                    name: notificationActorLabel(item, t),
                  }}
                  size="xs"
                />
                {notificationActorLabel(item, t)}
                <AgentBadge member={item.actor} />
              </span>{" "}
              {notificationSummary(item, t, currentUserId)}
            </span>
            <span
              className="shrink-0 text-xs text-muted-foreground"
              title={ageTitle || undefined}
            >
              {age}
            </span>
          </span>
          <span className="truncate text-muted-foreground text-xs">
            {record}
          </span>
        </span>
        {unread ? (
          <span className="sr-only">{t("inbox.unreadOne")}</span>
        ) : null}
      </Link>
      <div className="absolute top-1.5 right-2 flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100">
        <IconButton
          data-testid="notification-toggle-read"
          label={toggleLabel}
          onClick={() => onToggleRead(item)}
          size="icon-sm"
          type="button"
        >
          {unread ? <CheckIcon /> : <InboxIcon />}
        </IconButton>
        <IconButton
          data-testid="notification-delete"
          label={t("inbox.delete")}
          onClick={() => onDelete(item)}
          size="icon-sm"
          type="button"
        >
          <XIcon />
        </IconButton>
      </div>
    </li>
  )
}
