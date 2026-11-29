export const INTAKE_MARKDOWN_MAX = 200_000
export const INTAKE_CLARIFICATION_TEXT_MAX = INTAKE_MARKDOWN_MAX
export const INTAKE_DECLINE_REASON_MAX = INTAKE_MARKDOWN_MAX

export const INTAKE_ORIGINS = ["human", "ai_agent"] as const

export const INTAKE_PROMOTION_TARGET_TYPES = [
  "initiative",
  "project",
  "milestone",
  "issue",
] as const

export const INTAKE_STATUSES = [
  "open",
  "needs_info",
  "snoozed",
  "declined",
  "duplicate",
  "promoted",
] as const

export const INTAKE_TITLE_MAX = 200

export type IntakeOrigin = (typeof INTAKE_ORIGINS)[number]

export type IntakePromotionTargetType =
  (typeof INTAKE_PROMOTION_TARGET_TYPES)[number]

export type IntakeStatus = (typeof INTAKE_STATUSES)[number]
