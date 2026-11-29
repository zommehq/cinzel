import type { IssueStatus } from "@/lib/issue-fields"
import { cn } from "@/lib/utils"

/**
 * The row status mark, 14×14, drawn against the `status-*` design tokens.
 * The geometry is inlined per use. `StatusSymbolDefs` stays exported for
 * shells that want to share one sprite (`<use href="#status-<status>">`).
 */
function StatusGeometry({ status }: { status: IssueStatus }) {
  switch (status) {
    case "backlog":
      return (
        <circle
          cx="7"
          cy="7"
          fill="none"
          r="5"
          className="stroke-status-neutral"
          strokeDasharray="2 2"
          strokeWidth="1.5"
        />
      )
    case "canceled":
      return (
        <>
          <circle
            cx="7"
            cy="7"
            fill="none"
            r="5"
            className="stroke-status-neutral"
            strokeWidth="1.5"
          />
          <path
            className="stroke-status-neutral"
            d="M4.5 4.5 9.5 9.5"
            strokeWidth="1.5"
          />
        </>
      )
    case "done":
      return (
        <>
          <circle className="fill-status-done" cx="7" cy="7" r="6" />
          <path
            d="M4.2 7.1 6.1 9l3.7-4.2"
            fill="none"
            className="stroke-primary-foreground"
            strokeLinecap="round"
            strokeWidth="1.5"
          />
        </>
      )
    case "in_progress":
      return (
        <>
          <circle
            cx="7"
            cy="7"
            fill="none"
            r="5"
            className="stroke-status-progress"
            strokeWidth="1.5"
          />
          <path className="fill-status-progress" d="M7 2a5 5 0 0 1 0 10Z" />
        </>
      )
    default:
      return (
        <circle
          cx="7"
          cy="7"
          fill="none"
          r="5"
          className="stroke-status-neutral"
          strokeWidth="1.5"
        />
      )
  }
}

const STATUSES: IssueStatus[] = [
  "backlog",
  "canceled",
  "done",
  "in_progress",
  "todo",
]

/** Sprite symbols with ids exactly `status-${IssueStatus}`. */
export function StatusSymbolDefs() {
  return (
    <>
      {STATUSES.map((status) => (
        <symbol key={status} id={`status-${status}`} viewBox="0 0 14 14">
          <StatusGeometry status={status} />
        </symbol>
      ))}
    </>
  )
}

export function StatusIcon({
  className,
  status,
}: {
  className?: string
  status: IssueStatus
}) {
  return (
    <svg
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
      viewBox="0 0 14 14"
    >
      <StatusGeometry status={status} />
    </svg>
  )
}
