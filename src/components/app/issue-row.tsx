import { Link } from "@tanstack/react-router"
import * as React from "react"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Chip, ChipDot, ChipLabel } from "@/components/ui/chip"
import { type I18n, useI18n } from "@/lib/i18n/context"
import type { IssuePriority, IssueStatus } from "@/lib/issue-fields"
import { statusKey } from "@/lib/issue-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import BanIcon from "~icons/tabler/ban"
import CalendarIcon from "~icons/tabler/calendar"
import FolderIcon from "~icons/tabler/folder"
import GitBranchIcon from "~icons/tabler/git-branch"
import ListTreeIcon from "~icons/tabler/list-tree"
import CircleUserIcon from "~icons/tabler/user-circle"
import type { IssueReleaseSummaryData } from "./issue-row-release"
import { IssueReleaseSummary } from "./issue-row-release"
import { isLabelColor, LabelBadge, labelDotClass } from "./label-badge"
import { PriorityIcon } from "./priority-icon"
import { StatusIcon } from "./status-icon"

/**
 * One issue as the list row and the board card render it. The property
 * fields are optional so callers still on the pre-`IssueQuery` shape keep
 * compiling; `listIssues` fills them all.
 */
export interface IssueRowModel {
  assigneeKind?: string | null
  assigneeImage?: string | null
  assigneeName: string | null
  /**
   * Stable color seed for the assignee avatar. Callers that omit it fall
   * back to the display name.
   */
  assigneeUserId?: string | null
  blockedByCount?: number
  /**
   * Creation instant as the list query returns it (`Date` on the server,
   * often a string after the server-function boundary). Absent on callers
   * that have not adopted the trail yet.
   */
  createdAt?: Date | number | string | null
  /** Calendar date `YYYY-MM-DD` or `null`. */
  dueDate?: string | null
  estimate?: number | null
  id: string
  key: string
  labels?: Array<{ color: string; id: string; name: string }>
  parentKey?: string | null
  priority: IssuePriority
  projectName?: string | null
  status: IssueStatus
  subIssueCount?: number
  subIssueDoneCount?: number
  title: string
}

/** Emitted by the selection box; `shiftKey` lets the list extend a range. */
export interface IssueSelectEvent {
  issue: IssueRowModel
  selected: boolean
  shiftKey: boolean
}

export interface IssueItemProps {
  issue: IssueRowModel
  onSelect?: (event: IssueSelectEvent) => void
  onStatusCycle?: (issue: IssueRowModel) => void
  /**
   * Opts `IssueMeta` (the card and the project link) into 20px chips.
   * The list row always renders the rich trail and ignores this flag.
   */
  parity?: boolean
  /**
   * Release readiness of this issue (CIN-141): the GitHub projection and the
   * authorized decisions, filled by the view loader. The row presents them
   * as they arrive and never requests anything of its own.
   */
  release?: IssueReleaseSummaryData
  /** Renders the selection box; the batch behaviour itself is the caller's. */
  selectable?: boolean
  selected?: boolean
}

/**
 * Link props for the issue detail route. The route file is ported by another
 * slice, so the typed `to` is not in the route tree yet; the cast goes away
 * with it.
 */
function issueLinkProps(issueId: string) {
  return {
    params: { issueId },
    to: "/issues/$issueId",
  } as unknown as Pick<React.ComponentProps<typeof Link>, "params" | "to">
}

export type DueDateTone = "normal" | "overdue" | "soon"

/** Days between two calendar dates, ignoring the time of day. */
function calendarDaysBetween(from: Date, to: Date) {
  const start = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())
  const end = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate())
  return Math.round((end - start) / 86_400_000)
}

/** Parses `YYYY-MM-DD` as a local calendar date (no timezone shift). */
export function parseDueDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number)
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1)
}

/** `overdue` before today, `soon` within two days, `normal` otherwise. */
export function dueDateTone(value: string, now = new Date()): DueDateTone {
  const days = calendarDaysBetween(now, parseDueDate(value))
  if (days < 0) return "overdue"
  if (days <= 2) return "soon"
  return "normal"
}

/**
 * Medium is the full calendar date ("20 de out. de 2026"). `short` is the
 * row chip (VP-049): day plus abbreviated month, and the year only when it
 * is not the current one ("20 de out." / "Oct 20").
 */
export function formatDueDate(
  value: string,
  formatDateTime: I18n["formatDateTime"],
  options?: { now?: Date; variant?: "medium" | "short" },
) {
  const date = parseDueDate(value)
  if (options?.variant === "short") {
    const now = options.now ?? new Date()
    const sameYear = date.getFullYear() === now.getFullYear()
    return formatDateTime(date, {
      dateStyle: undefined,
      day: "numeric",
      month: "short",
      timeStyle: undefined,
      ...(sameYear ? {} : { year: "numeric" }),
    })
  }
  return formatDateTime(date, {
    dateStyle: "medium",
    timeStyle: undefined,
  })
}

// `priority-high` is the palette's orange; a dedicated `due-soon` token is a
// DESIGN.md change and out of this slice.
const dueToneClass: Record<DueDateTone, string> = {
  normal: "text-muted-foreground",
  overdue: "text-destructive",
  soon: "text-priority-high",
}

function isClosed(status: IssueStatus) {
  return status === "done" || status === "canceled"
}

/**
 * Property chips shared by the row and the card: project, labels, due date
 * (colored by urgency), estimate, sub-issue progress and the blocked marker.
 * Empty properties render nothing so a bare issue stays a bare line.
 */
export function IssueMeta({
  className,
  issue,
  parity,
}: {
  className?: string
  issue: IssueRowModel
  parity?: boolean
}) {
  const { t, formatDateTime, formatNumber } = useI18n()
  // "Today" is the browser's: until hydration the due date keeps a neutral
  // tone, or the server's day would stick (React keeps a mismatched class).
  const hydrated = useHydrated()
  const subIssues = issue.subIssueCount ?? 0
  const blocked = issue.blockedByCount ?? 0
  const hasEstimate = issue.estimate !== null && issue.estimate !== undefined
  const hasMeta =
    Boolean(issue.labels?.length) ||
    Boolean(issue.projectName) ||
    Boolean(issue.dueDate) ||
    hasEstimate ||
    subIssues > 0 ||
    blocked > 0
  if (!hasMeta) return null
  const dueTone =
    issue.dueDate && hydrated && !isClosed(issue.status)
      ? dueDateTone(issue.dueDate)
      : "normal"
  const dueLabel = issue.dueDate
    ? formatDueDate(issue.dueDate, formatDateTime, {
        // Whether to show the year depends on the current year, which differs
        // between server and browser on New Year's Eve: until hydration the
        // year is omitted (the common case), then the browser decides.
        now: hydrated ? undefined : parseDueDate(issue.dueDate),
        variant: "short",
      })
    : ""
  const subIssuesTitle = t("issues.subIssuesDone", {
    done: issue.subIssueDoneCount ?? 0,
    total: subIssues,
  })
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground",
        className,
      )}
      data-slot="issue-meta"
    >
      {issue.labels?.length ? (
        <span
          className="flex min-w-0 items-center gap-1"
          data-slot="issue-labels"
        >
          {issue.labels.map((label) => (
            <LabelBadge
              key={label.id}
              color={isLabelColor(label.color) ? label.color : "gray"}
              name={label.name}
            />
          ))}
        </span>
      ) : null}
      {issue.projectName ? (
        <span
          className="hidden max-w-32 items-center gap-1 truncate md:inline-flex"
          data-slot="issue-project"
          title={issue.projectName}
        >
          <FolderIcon className="size-4 shrink-0" />
          <span className="truncate">{issue.projectName}</span>
        </span>
      ) : null}
      {issue.dueDate ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums",
            dueToneClass[dueTone],
          )}
          data-slot="issue-due"
          data-tone={dueTone}
          title={t("issues.dueOn", { date: dueLabel })}
        >
          <CalendarIcon className="size-4 shrink-0" />
          <span>{dueLabel}</span>
        </span>
      ) : null}
      {hasEstimate ? (
        <Badge
          className="min-w-5 tabular-nums"
          data-slot="issue-estimate"
          title={t("issues.estimateOf", { value: issue.estimate ?? 0 })}
          variant="secondary"
        >
          {formatNumber(issue.estimate ?? 0)}
        </Badge>
      ) : null}
      {subIssues > 0 ? (
        parity ? (
          <Chip
            data-slot="issue-sub-issues"
            title={subIssuesTitle}
            variant="metric"
          >
            <GitBranchIcon />
            {issue.subIssueDoneCount ?? 0}/{subIssues}
          </Chip>
        ) : (
          <span
            className="inline-flex items-center gap-1"
            data-slot="issue-sub-issues"
            title={subIssuesTitle}
          >
            <ListTreeIcon className="size-4 shrink-0" />
            <span>
              {issue.subIssueDoneCount ?? 0}/{subIssues}
            </span>
          </span>
        )
      ) : null}
      {blocked > 0 ? <BlockedMark count={blocked} /> : null}
    </span>
  )
}

function BlockedMark({ count }: { count: number }) {
  const { t } = useI18n()
  return (
    <span
      className="inline-flex items-center gap-1 text-destructive"
      data-slot="issue-blocked"
      title={t("issues.blockedByCount", { count })}
    >
      <BanIcon className="size-4 shrink-0" />
      <span className="sr-only">{t("issues.blockedByCount", { count })}</span>
      {count > 1 ? <span aria-hidden="true">{count}</span> : null}
    </span>
  )
}

function StatusButton({
  issue,
  labelKey,
  onStatusCycle,
}: {
  issue: IssueRowModel
  labelKey: "issues.advanceStatus" | "issues.statusAria"
  onStatusCycle?: (issue: IssueRowModel) => void
}) {
  const { t } = useI18n()
  return (
    <Button
      aria-label={t(labelKey, {
        key: issue.key,
        status: t(statusKey(issue.status)),
      })}
      size="icon-sm"
      variant="ghost"
      onClick={() => onStatusCycle?.(issue)}
    >
      <StatusIcon status={issue.status} />
    </Button>
  )
}

function SelectBox({ issue, onSelect, selectable, selected }: IssueItemProps) {
  const { t } = useI18n()
  // The box is controlled by `selected`; the change event carries no modifier
  // keys, so the shift state is read on the pointerdown that caused it.
  // The hit target stays 28px (`icon-button`) around the 14px drawn box.
  const shiftKey = React.useRef(false)
  if (!selectable) return null
  return (
    <span
      className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center"
      data-slot="issue-select"
      onPointerDown={(event) => {
        shiftKey.current = event.shiftKey
      }}
    >
      <Checkbox
        aria-label={t("issues.select", { key: issue.key })}
        checked={selected ?? false}
        id={`issue-select-${issue.id}`}
        onCheckedChange={(checked) => {
          onSelect?.({
            issue,
            selected: checked,
            shiftKey: shiftKey.current,
          })
          shiftKey.current = false
        }}
      />
    </span>
  )
}

/** Parent key shown as a breadcrumb before the title: `PLA-3 › title`. */
function ParentCrumb({ issue }: { issue: IssueRowModel }) {
  const { t } = useI18n()
  if (!issue.parentKey) return null
  return (
    <span
      className="shrink-0 text-muted-foreground"
      data-slot="issue-parent"
      title={t("issue.parent")}
    >
      {issue.parentKey}
      <span aria-hidden="true"> › </span>
    </span>
  )
}

/**
 * The single row/card element. `variant="row"` is the 32px list line;
 * `variant="card"` stacks the same pieces for the board column.
 */
export function IssueItem(props: IssueItemProps & { variant: "card" | "row" }) {
  return props.variant === "row" ? (
    <RowLayout {...props} />
  ) : (
    <CardLayout {...props} />
  )
}

function createdInstant(value: Date | number | string): Date | undefined {
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? undefined : parsed
}

/**
 * Short creation date ("7 de set." / "Sep 7"). Rendered only after hydration:
 * a timestamp formatted in the local zone would disagree with the worker's
 * clock and break the server-rendered markup.
 */
function CreatedAt({ value }: { value: Date | number | string }) {
  const { formatDateTime, locale, t } = useI18n()
  const hydrated = useHydrated()
  const date = createdInstant(value)
  if (!date) return null
  const short = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
  }).format(date)
  const full = formatDateTime(date, { timeStyle: undefined })
  return (
    <span
      aria-label={hydrated ? t("issues.createdOn", { date: full }) : undefined}
      className="inline-flex min-w-12 shrink-0 justify-end text-right text-xs text-muted-foreground"
      data-slot="issue-created"
      role="img"
      title={hydrated ? full : undefined}
    >
      {hydrated ? short : null}
    </span>
  )
}

/** 16px assignee mark. No assignee still occupies the column (VP-049). */
function AssigneeMark({ issue }: { issue: IssueRowModel }) {
  const { t } = useI18n()
  const name = issue.assigneeName
  if (!name) {
    return (
      <span
        aria-label={t("issue.unassigned")}
        className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground"
        data-slot="issue-assignee"
        role="img"
      >
        <CircleUserIcon className="size-4" />
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0" data-slot="issue-assignee">
      <MemberAvatar
        decorative={false}
        member={{
          id: issue.assigneeUserId,
          image: issue.assigneeImage,
          kind: issue.assigneeKind ?? undefined,
          name,
        }}
        size="xs"
      />
      <AgentBadge member={{ kind: issue.assigneeKind ?? undefined }} />
    </span>
  )
}

function IssueLabelChip({
  label,
}: {
  label: { color: string; id: string; name: string }
}) {
  const { t } = useI18n()
  const color = isLabelColor(label.color) ? label.color : "gray"
  return (
    <Chip
      aria-label={t("issues.labelChip", { name: label.name })}
      className="min-w-0 shrink"
      data-slot="issue-label"
      role="group"
      title={label.name}
      variant="label"
    >
      <ChipDot className={labelDotClass[color]} />
      <ChipLabel>{label.name}</ChipLabel>
    </Chip>
  )
}

/** "+n" for the labels that do not fit. `className` carries the breakpoint. */
function MoreLabelsChip({
  className,
  count,
  names,
}: {
  className: string
  count: number
  names: string
}) {
  const { formatNumber, t } = useI18n()
  const label = t("issues.moreLabels", { count, names })
  return (
    <Chip
      aria-label={label}
      className={className}
      data-slot="issue-labels-more"
      role="group"
      title={label}
      variant="metric"
    >
      +{formatNumber(count)}
    </Chip>
  )
}

/**
 * Right side of the 32px row. Labels stay hidden below `md`, then two chips
 * (`lg`: three) plus a "+n" for the rest, so a full set of 20 cannot zero
 * the title. The cluster may shrink; the due date, the avatar and the
 * created date do not, and the title is the only truncated text.
 */
function IssueRowTrail({
  className,
  issue,
}: {
  className?: string
  issue: IssueRowModel
}) {
  const { t, formatDateTime, formatNumber } = useI18n()
  // "Today" is the browser's: until hydration the due date keeps a neutral
  // tone, or the server's day would stick (React keeps a mismatched class).
  const hydrated = useHydrated()
  const labels = issue.labels ?? []
  const namesFrom = (start: number) =>
    labels
      .slice(start)
      .map((label) => label.name)
      .join(", ")
  const subIssues = issue.subIssueCount ?? 0
  const blocked = issue.blockedByCount ?? 0
  const hasEstimate = issue.estimate !== null && issue.estimate !== undefined
  const subIssuesTitle = t("issues.subIssuesDone", {
    done: issue.subIssueDoneCount ?? 0,
    total: subIssues,
  })
  const dueTone =
    issue.dueDate && hydrated && !isClosed(issue.status)
      ? dueDateTone(issue.dueDate)
      : "normal"
  const dueLabel = issue.dueDate
    ? formatDueDate(issue.dueDate, formatDateTime, {
        // Whether to show the year depends on the current year, which differs
        // between server and browser on New Year's Eve: until hydration the
        // year is omitted (the common case), then the browser decides.
        now: hydrated ? undefined : parseDueDate(issue.dueDate),
        variant: "short",
      })
    : ""
  const third = labels[2]
  return (
    <div
      className={cn("flex min-w-0 items-center gap-1.5", className)}
      data-slot="issue-meta"
    >
      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
        {blocked > 0 ? <BlockedMark count={blocked} /> : null}
        {labels.length > 0 ? (
          <span
            className="hidden min-w-0 items-center gap-1 overflow-hidden md:flex"
            data-slot="issue-labels"
          >
            <span className="flex min-w-0 items-center gap-1 overflow-hidden">
              {labels.slice(0, 2).map((label) => (
                <IssueLabelChip key={label.id} label={label} />
              ))}
              {third ? (
                <span className="hidden min-w-0 lg:inline-flex">
                  <IssueLabelChip label={third} />
                </span>
              ) : null}
            </span>
            {labels.length > 2 ? (
              <MoreLabelsChip
                className="inline-flex shrink-0 lg:hidden"
                count={labels.length - 2}
                names={namesFrom(2)}
              />
            ) : null}
            {labels.length > 3 ? (
              <MoreLabelsChip
                className="hidden shrink-0 lg:inline-flex"
                count={labels.length - 3}
                names={namesFrom(3)}
              />
            ) : null}
          </span>
        ) : null}
        {subIssues > 0 ? (
          <span className="inline-flex" data-slot="issue-sub-issues">
            <Chip
              aria-label={subIssuesTitle}
              role="group"
              title={subIssuesTitle}
              variant="metric"
            >
              <GitBranchIcon />
              {issue.subIssueDoneCount ?? 0}/{subIssues}
            </Chip>
          </span>
        ) : null}
        {issue.projectName ? (
          <span
            className="hidden min-w-0 sm:inline-flex"
            data-slot="issue-project"
          >
            <Chip
              aria-label={t("issues.projectChip", { name: issue.projectName })}
              className="max-w-28 min-w-0 shrink"
              role="group"
              title={issue.projectName}
              variant="project"
            >
              <FolderIcon />
              <ChipLabel>{issue.projectName}</ChipLabel>
            </Chip>
          </span>
        ) : null}
        {hasEstimate ? (
          <Badge
            className="hidden min-w-5 tabular-nums sm:inline-flex"
            data-slot="issue-estimate"
            title={t("issues.estimateOf", { value: issue.estimate ?? 0 })}
            variant="secondary"
          >
            {formatNumber(issue.estimate ?? 0)}
          </Badge>
        ) : null}
      </div>
      {issue.dueDate ? (
        <span
          className={cn(
            "hidden shrink-0 items-center gap-1 text-xs whitespace-nowrap tabular-nums sm:inline-flex",
            dueToneClass[dueTone],
          )}
          data-slot="issue-due"
          data-tone={dueTone}
          title={t("issues.dueOn", { date: dueLabel })}
        >
          <CalendarIcon className="size-4 shrink-0" />
          <span>{dueLabel}</span>
        </span>
      ) : null}
      <AssigneeMark issue={issue} />
      {issue.createdAt ? <CreatedAt value={issue.createdAt} /> : null}
    </div>
  )
}

function RowLayout(props: IssueItemProps) {
  const { issue, selected } = props
  return (
    <div
      className={cn(
        "group flex h-10 min-w-0 items-center gap-2 border-b border-border/80 px-3 hover:bg-muted/80 md:px-4",
        selected ? "bg-primary/5" : undefined,
      )}
      data-issue-id={issue.id}
      data-selected={selected ? "" : undefined}
      data-slot="issue-row"
    >
      <SelectBox {...props} />
      <PriorityIcon priority={issue.priority} />
      <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">
        {issue.key}
      </span>
      <StatusButton
        issue={issue}
        labelKey="issues.statusAria"
        onStatusCycle={props.onStatusCycle}
      />
      <Link
        className={cn(
          "flex min-w-16 flex-1 items-center gap-1 overflow-hidden text-xs/relaxed text-foreground hover:text-foreground",
          isClosed(issue.status) ? "text-muted-foreground" : undefined,
        )}
        {...issueLinkProps(issue.id)}
      >
        <ParentCrumb issue={issue} />
        <span className="min-w-0 truncate">{issue.title}</span>
      </Link>
      {props.release ? <IssueReleaseSummary release={props.release} /> : null}
      {/* The release cluster owns the right side below `sm`: with it
          present the secondary metadata (labels, assignee, created and due
          dates) retires at phone widths, so the PR and decision controls
          keep their own width and nothing leaves the line. */}
      <IssueRowTrail
        className={props.release ? "max-sm:hidden" : undefined}
        issue={issue}
      />
    </div>
  )
}

function CardLayout(props: IssueItemProps) {
  const { issue, selected } = props
  return (
    <div
      className={cn(
        "mx-2 mb-2 flex flex-col gap-1 rounded-md border border-border bg-background px-2 py-1.5 shadow-xs",
        selected ? "border-ring bg-primary/5" : undefined,
      )}
      data-issue-id={issue.id}
      data-selected={selected ? "" : undefined}
      data-slot="issue-card"
    >
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <SelectBox {...props} />
        <StatusButton
          issue={issue}
          labelKey="issues.advanceStatus"
          onStatusCycle={props.onStatusCycle}
        />
        <PriorityIcon priority={issue.priority} />
        <span>{issue.key}</span>
        {issue.assigneeName ? (
          <span className="ml-auto inline-flex min-w-0 items-center gap-1">
            <span className="truncate">{issue.assigneeName}</span>
            <AgentBadge member={{ kind: issue.assigneeKind ?? undefined }} />
          </span>
        ) : null}
      </div>
      <Link
        className="text-xs/relaxed text-foreground"
        {...issueLinkProps(issue.id)}
      >
        <ParentCrumb issue={issue} />
        {issue.title}
      </Link>
      <IssueMeta className="flex-wrap" issue={issue} />
    </div>
  )
}

export function IssueRow(props: IssueItemProps) {
  return <IssueItem variant="row" {...props} />
}
