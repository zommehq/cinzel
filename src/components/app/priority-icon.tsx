import type { IssuePriority } from "@/lib/issue-fields"
import { cn } from "@/lib/utils"

// Semantic `priority-*` tokens from DESIGN.md, emitted as fill utilities by
// src/styles.css. Static class names so Tailwind picks them up.
const fills: Record<IssuePriority, string> = {
  high: "fill-priority-high",
  low: "fill-priority-low",
  medium: "fill-priority-medium",
  none: "fill-priority-none",
  urgent: "fill-priority-urgent",
}

const bars = [0, 1, 2] as const

const MUTE = "fill-muted-foreground/30"

function activeBars(priority: IssuePriority): number {
  if (priority === "none") return 0
  if (priority === "low") return 1
  if (priority === "medium") return 2
  return 3
}

function Bars({ priority }: { priority: IssuePriority }) {
  const active = activeBars(priority)
  return (
    <>
      {bars.map((bar) => (
        <rect
          key={bar}
          className={bar < active ? fills[priority] : MUTE}
          height="8"
          rx="0.5"
          width="2"
          x={3 + bar * 3}
          y={3 + (2 - bar) * 1.5}
        />
      ))}
    </>
  )
}

/** Sprite symbols with ids `priority-<priority>` for shells sharing one sprite. */
export function PrioritySymbolDefs() {
  return (
    <>
      {(Object.keys(fills) as IssuePriority[]).map((priority) => (
        <symbol key={priority} id={`priority-${priority}`} viewBox="0 0 14 14">
          <Bars priority={priority} />
        </symbol>
      ))}
    </>
  )
}

/** The row priority mark, 14×14; each state is a fixed combination of bars. */
export function PriorityIcon({
  className,
  priority,
}: {
  className?: string
  priority: IssuePriority
}) {
  return (
    <svg
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
      viewBox="0 0 14 14"
    >
      <Bars priority={priority} />
    </svg>
  )
}
