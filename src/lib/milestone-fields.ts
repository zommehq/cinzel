import type { MessageKey } from "@/lib/i18n/dictionary"

/**
 * Derived milestone state. Only `completedAt` is stored (BR-PAR-016).
 * `current` is the first still-open row in position order, `upcoming` is
 * every open row after that, and `completed` mirrors `completedAt`.
 */
export const milestoneStatuses = ["upcoming", "current", "completed"] as const
export type MilestoneStatus = (typeof milestoneStatuses)[number]

export function isMilestoneStatus(value: string): value is MilestoneStatus {
  return (milestoneStatuses as readonly string[]).includes(value)
}

/** Field label key. Render with `t(statusKey(status))`. */
export function statusKey(status: MilestoneStatus): MessageKey {
  return `milestoneStatus.${status}`
}

/**
 * Marks progress state for rows already sorted by position (then id).
 * The first row with `completedAt === null` is the current milestone.
 */
export function withMilestoneState<T extends { completedAt: Date | null }>(
  rows: readonly T[],
): Array<T & { current: boolean; status: MilestoneStatus }> {
  let currentTaken = false
  return rows.map((row) => {
    if (row.completedAt !== null) {
      return { ...row, current: false, status: "completed" as const }
    }
    if (!currentTaken) {
      currentTaken = true
      return { ...row, current: true, status: "current" as const }
    }
    return { ...row, current: false, status: "upcoming" as const }
  })
}
