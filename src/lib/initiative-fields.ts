import type { MessageKey } from "@/lib/i18n/dictionary"

/**
 * Initiative status. `canceled` is not included: Linear documents only
 * Planned/Active/Completed, and the decision matrix does not adopt a
 * canceled initiative. Priority is the issue enum (`priorityKey` in
 * `src/lib/issue-fields.ts`), not a second catalog.
 */
export const initiativeStatuses = ["planned", "active", "completed"] as const
export type InitiativeStatus = (typeof initiativeStatuses)[number]

export const defaultInitiativeStatus: InitiativeStatus = "planned"

export function isInitiativeStatus(value: string): value is InitiativeStatus {
  return (initiativeStatuses as readonly string[]).includes(value)
}

/** Field label key. Render with `t(statusKey(status))`. */
export function statusKey(status: InitiativeStatus): MessageKey {
  return `initiativeStatus.${status}`
}

/** A completed initiative no longer expects updates (BR-PAR-006). */
export const closedInitiativeStatuses = ["completed"] as const

export function isClosedInitiativeStatus(status: string): boolean {
  return (closedInitiativeStatuses as readonly string[]).includes(status)
}
