import { Link } from "@tanstack/react-router"
import type * as React from "react"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { Button } from "@/components/ui/button"
import { Chip, ChipDot, ChipLabel } from "@/components/ui/chip"
import { useI18n } from "@/lib/i18n/context"
import { priorityKey, statusKey } from "@/lib/issue-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import BanIcon from "~icons/tabler/ban"
import FolderIcon from "~icons/tabler/folder"
import GitBranchIcon from "~icons/tabler/git-branch"
import CircleUserIcon from "~icons/tabler/user-circle"
import type { IssueItemProps, IssueRowModel } from "./issue-row"
import { isLabelColor, labelDotClass } from "./label-badge"
import { PriorityIcon } from "./priority-icon"
import { StatusIcon } from "./status-icon"

/**
 * The list row plus the instant the issue was created. `createdAt` is
 * optional so the view board, which still maps rows without it, keeps
 * compiling; the footer simply stays absent until that caller passes it.
 */
export interface IssueCardModel extends IssueRowModel {
  createdAt?: Date | number | string | null
}

export function IssueCard({
  issue,
  onStatusCycle,
  selected,
}: Omit<IssueItemProps, "issue"> & { issue: IssueCardModel }) {
  const { t, formatNumber, locale } = useI18n()
  const hydrated = useHydrated()
  const created = createdInstant(issue.createdAt)
  const subIssues = issue.subIssueCount ?? 0
  const blocked = issue.blockedByCount ?? 0
  const hasEstimate = issue.estimate !== null && issue.estimate !== undefined
  const hasChips =
    issue.priority !== "none" ||
    hasEstimate ||
    subIssues > 0 ||
    blocked > 0 ||
    (issue.labels?.length ?? 0) > 0 ||
    Boolean(issue.projectName)

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-md border border-border/60 bg-card px-2 py-2 shadow-card",
        selected ? "ring-2 ring-ring/30" : undefined,
      )}
      data-issue-id={issue.id}
      data-selected={selected ? "" : undefined}
      data-slot="issue-card"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span
          className="min-w-0 truncate text-xs font-medium text-muted-foreground"
          data-slot="issue-key"
        >
          {issue.key}
        </span>
        {issue.assigneeName ? (
          <span className="ml-auto shrink-0" data-slot="issue-assignee">
            <MemberAvatar
              decorative={false}
              member={{
                id: issue.assigneeUserId,
                image: issue.assigneeImage,
                kind: issue.assigneeKind ?? undefined,
                name: issue.assigneeName,
              }}
            />
            <AgentBadge member={{ kind: issue.assigneeKind ?? undefined }} />
          </span>
        ) : (
          <span
            aria-label={t("issue.unassigned")}
            className="ml-auto inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
            data-slot="issue-assignee"
            role="img"
          >
            <CircleUserIcon className="size-4" />
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-start gap-1">
        <Button
          aria-label={t("issues.advanceStatus", {
            key: issue.key,
            status: t(statusKey(issue.status)),
          })}
          size="icon-sm"
          variant="ghost"
          onClick={() => onStatusCycle?.(issue)}
        >
          <StatusIcon status={issue.status} />
        </Button>
        <Link
          className="line-clamp-2 min-w-0 flex-1 text-xs/relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
          {...issueLinkProps(issue.id)}
        >
          {issue.title}
        </Link>
      </div>
      {hasChips ? (
        <div
          className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden"
          data-slot="issue-chips"
        >
          {issue.priority !== "none" ? (
            <Chip title={t(priorityKey(issue.priority))} variant="metric">
              <PriorityIcon priority={issue.priority} />
              <span className="sr-only">{t(priorityKey(issue.priority))}</span>
            </Chip>
          ) : null}
          {hasEstimate ? (
            <Chip
              className="bg-secondary px-1 text-secondary-foreground"
              title={t("issues.estimateOf", { value: issue.estimate ?? 0 })}
              variant="metric"
            >
              {formatNumber(issue.estimate ?? 0)}
            </Chip>
          ) : null}
          {subIssues > 0 ? (
            <Chip
              title={t("issues.subIssuesDone", {
                done: issue.subIssueDoneCount ?? 0,
                total: subIssues,
              })}
              variant="metric"
            >
              <GitBranchIcon />
              {issue.subIssueDoneCount ?? 0}/{subIssues}
            </Chip>
          ) : null}
          {blocked > 0 ? (
            <Chip
              className="text-destructive"
              title={t("issues.blockedByCount", { count: blocked })}
              variant="metric"
            >
              <BanIcon />
              <span className="sr-only">
                {t("issues.blockedByCount", { count: blocked })}
              </span>
              {blocked > 1 ? <span aria-hidden="true">{blocked}</span> : null}
            </Chip>
          ) : null}
          {(issue.labels ?? []).map((label) => {
            const color = isLabelColor(label.color) ? label.color : "gray"
            return (
              <Chip
                key={label.id}
                className="min-w-0 shrink"
                title={label.name}
                variant="label"
              >
                <ChipDot className={labelDotClass[color]} />
                <ChipLabel>{label.name}</ChipLabel>
              </Chip>
            )
          })}
          {issue.projectName ? (
            <Chip
              className="min-w-0 shrink"
              title={issue.projectName}
              variant="project"
            >
              <FolderIcon />
              <ChipLabel>{issue.projectName}</ChipLabel>
            </Chip>
          ) : null}
        </div>
      ) : null}
      {created && hydrated ? (
        <p
          className="truncate text-xs text-muted-foreground"
          data-slot="issue-created"
        >
          {t("issues.createdOn", { date: formatCreatedOn(created, locale) })}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Link props for the issue detail route; the typed `to` is not in the route
 * tree until that route is ported (same cast as `issue-row`).
 */
function issueLinkProps(issueId: string) {
  return {
    params: { issueId },
    to: "/issues/$issueId",
  } as unknown as Pick<React.ComponentProps<typeof Link>, "params" | "to">
}

/** Accepts a Date, an epoch millis number, or an ISO string. */
function createdInstant(
  value: Date | number | string | null | undefined,
): Date | null {
  if (value == null || value === "") return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** "27 de ago" / "Aug 27". Drops the trailing period some locales add. */
function formatCreatedOn(date: Date, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
  })
    .format(date)
    .replace(/\.$/, "")
}
