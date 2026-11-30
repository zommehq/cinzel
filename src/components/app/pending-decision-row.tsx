import { Link } from "@tanstack/react-router"
import type { MessageKey, Translate } from "@/lib/i18n/dictionary"
import { healthKey } from "@/lib/project-fields"
import { cn } from "@/lib/utils"
import type { listPendingDecisionsFn } from "@/server/fns"
import AlertTriangleIcon from "~icons/tabler/alert-triangle"
import MessageIcon from "~icons/tabler/message"
import SparklesIcon from "~icons/tabler/sparkles"

/** One row of `listPendingDecisionsFn`, dates as the server function ships them. */
export type PendingDecisionItem = Awaited<
  ReturnType<typeof listPendingDecisionsFn>
>[number]

/** What kind of decision waits, in the row's first line. */
const kindLabels: Record<PendingDecisionItem["kind"], MessageKey> = {
  agent_draft: "pendingDecision.agentDraft",
  intake_clarification: "pendingDecision.intakeClarification",
  project_update: "pendingDecision.projectUpdate",
}

/**
 * The row links to the record where the decision actually happens — the
 * run page with the draft review, the intake with the question box, the
 * project where the update is posted — through the routes and permissions
 * that already exist. The queue never decides anything itself.
 */
function DecisionLink(props: {
  children: React.ReactNode
  className: string
  item: PendingDecisionItem
}) {
  const { children, className, item } = props
  switch (item.kind) {
    case "agent_draft":
      return (
        <Link
          className={className}
          params={{ runId: item.targetId }}
          preload={false}
          to="/assistant/runs/$runId"
        >
          {children}
        </Link>
      )
    case "intake_clarification":
      return (
        <Link
          className={className}
          params={{ intakeId: item.targetId }}
          preload={false}
          to="/intakes/$intakeId"
        >
          {children}
        </Link>
      )
    case "project_update":
      return (
        <Link
          className={className}
          params={{ projectId: item.targetId }}
          preload={false}
          to="/projects/$projectId"
        >
          {children}
        </Link>
      )
  }
}

export interface PendingDecisionRowProps {
  item: PendingDecisionItem
  /** "waiting since …", already localized; empty before hydration. */
  waiting: string
  /** Absolute timestamp for the tooltip of the wait. */
  waitingTitle: string
  t: Translate
}

/**
 * One queue row: what waits, the record it is about, the validated
 * recommendation when the pending action carries one, and how long it has
 * waited. Same two-line shape as the notification row; the oldest wait is
 * first because that is the order the queue ships.
 */
export function PendingDecisionRow({
  item,
  waiting,
  waitingTitle,
  t,
}: PendingDecisionRowProps) {
  const Icon =
    item.kind === "agent_draft"
      ? SparklesIcon
      : item.kind === "intake_clarification"
        ? MessageIcon
        : AlertTriangleIcon
  return (
    <li
      className="group border-border border-b"
      data-pending-decision-kind={item.kind}
      data-testid="pending-decision-row"
    >
      <DecisionLink
        className="flex w-full items-start gap-2 py-2 pr-3 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset"
        item={item}
      >
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-xs/relaxed font-medium text-foreground">
              {t(kindLabels[item.kind])}
            </span>
            <span
              className="shrink-0 text-muted-foreground text-xs"
              title={waitingTitle || undefined}
            >
              {waiting}
            </span>
          </span>
          <span className="flex min-w-0 gap-1 text-muted-foreground text-xs">
            <span className="min-w-0 truncate">{item.targetTitle}</span>
            {item.recommendation ? (
              <span className="shrink-0">
                ·{" "}
                {t("pendingDecision.recommendation", {
                  health: t(healthKey(item.recommendation)),
                })}
              </span>
            ) : null}
            {item.kind === "project_update" && item.leadName ? (
              <span className="min-w-0 truncate">
                · {t("pendingDecision.lead", { name: item.leadName })}
              </span>
            ) : null}
          </span>
        </span>
      </DecisionLink>
    </li>
  )
}

/** The empty state of the queue: nothing waits, which is the calm case. */
export function PendingDecisionsEmpty({ t }: { t: Translate }) {
  return (
    <div
      className={cn("px-4 py-10 text-center text-muted-foreground text-xs")}
      data-testid="pending-decisions-empty"
    >
      {t("pendingDecision.empty")}
    </div>
  )
}
