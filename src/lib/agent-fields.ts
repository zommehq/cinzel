export const AGENT_RUN_STATUSES = [
  "running",
  "completed",
  "failed",
  "cancelled",
] as const

export const AGENT_RUN_REVIEW_STATUSES = ["pending", "reviewed"] as const

export const AGENT_CONTEXT_TYPES = [
  "none",
  "project",
  "issue",
  "artifact",
  "initiative",
] as const

export const AGENT_RUN_EVENT_TYPES = [
  "tool_call",
  "tool_result",
  "text",
  "model_fallback",
  "error",
] as const

export const AGENT_DRAFT_KINDS = [
  "artifact.create",
  "artifact.update",
  "intake.create",
  "issue.create",
  "project.update",
] as const

export const AGENT_DRAFT_STATUSES = [
  "pending",
  "applying",
  "applied",
  "rejected",
] as const

export const SKILL_SCOPES = ["workspace", "team", "personal"] as const

export const SKILL_STATUSES = ["active", "inactive"] as const

export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number]
export type AgentRunReviewStatus = (typeof AGENT_RUN_REVIEW_STATUSES)[number]
export type AgentContextType = (typeof AGENT_CONTEXT_TYPES)[number]
export type AgentRunEventType = (typeof AGENT_RUN_EVENT_TYPES)[number]
export type AgentDraftKind = (typeof AGENT_DRAFT_KINDS)[number]
export type AgentDraftStatus = (typeof AGENT_DRAFT_STATUSES)[number]
export type SkillScope = (typeof SKILL_SCOPES)[number]
export type SkillStatus = (typeof SKILL_STATUSES)[number]

/** A deep link seeds a chip only when this workspace resolved its record. */
export function assistantInitialContext(
  urlContext: string | undefined,
  choiceValues: readonly string[],
): string {
  return urlContext && choiceValues.includes(urlContext) ? urlContext : "none"
}

export interface AgentContext {
  id: string
  type: Exclude<AgentContextType, "none">
}
