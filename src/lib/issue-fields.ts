import type { MessageKey } from "@/lib/i18n/dictionary"
import { isProjectTargetDate } from "@/lib/project-fields"

export const issueStatuses = [
  "backlog",
  "todo",
  "in_progress",
  "done",
  "canceled",
] as const
export type IssueStatus = (typeof issueStatuses)[number]

export const issuePriorities = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
] as const
export type IssuePriority = (typeof issuePriorities)[number]

export const issueKinds = ["story", "task", "bug", "chore", "spike"] as const
export type IssueKind = (typeof issueKinds)[number]

export function isIssueStatus(value: string): value is IssueStatus {
  return (issueStatuses as readonly string[]).includes(value)
}

export function isIssuePriority(value: string): value is IssuePriority {
  return (issuePriorities as readonly string[]).includes(value)
}

export function isIssueKind(value: string): value is IssueKind {
  return (issueKinds as readonly string[]).includes(value)
}

/**
 * The eight named colors a workspace label can take. The chip classes live
 * with the badge (`src/components/app/label-colors.ts`); the domain only
 * needs the closed list.
 */
export const labelColors = [
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
] as const
export type LabelColor = (typeof labelColors)[number]

export function isLabelColor(value: string): value is LabelColor {
  return (labelColors as readonly string[]).includes(value)
}

/**
 * Stored once, from `issueId` towards `relatedIssueId`: A blocks B, A is
 * related to B, A is a duplicate of B. The inverse reading ("blocked by") is
 * a lookup, not a second row.
 */
export const relationTypes = ["blocks", "related", "duplicate"] as const
export type RelationType = (typeof relationTypes)[number]

export function isRelationType(value: string): value is RelationType {
  return (relationTypes as readonly string[]).includes(value)
}

/** Same calendar-date shape and validation as `project.targetDate`. */
export function isIssueDueDate(value: string): boolean {
  return isProjectTargetDate(value)
}

export const issueEstimateMax = 100

/** Integer 0–100; the product has no configurable estimate scale yet. */
export function isIssueEstimate(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= issueEstimateMax
}

/** Labels one issue may carry; `errors.issue.tooManyLabels` past it. */
export const issueLabelsMax = 20
/** Relations (both directions) one issue may take part in. */
export const issueRelationsMax = 50
/** Labels (active or archived) one workspace catalog may hold; `errors.label.tooMany` past it. */
export const workspaceLabelsMax = 200

export const statusOrder: IssueStatus[] = [
  "in_progress",
  "todo",
  "backlog",
  "done",
  "canceled",
]

const nextByStatus: Record<IssueStatus, IssueStatus> = {
  backlog: "todo",
  canceled: "todo",
  done: "todo",
  in_progress: "done",
  todo: "in_progress",
}

export function nextIssueStatus(status: IssueStatus): IssueStatus {
  return nextByStatus[status]
}

/**
 * Field labels are i18n keys, not prose: call sites render them with
 * `t(statusKey(status))`. Keeping the mapping here means a new status is a
 * compile error in every locale catalog instead of an untranslated string.
 */
export function statusKey(status: IssueStatus): MessageKey {
  return `status.${status}`
}

export function priorityKey(priority: IssuePriority): MessageKey {
  return `priority.${priority}`
}

export function kindKey(kind: IssueKind): MessageKey {
  return `kind.${kind}`
}

export function labelColorKey(color: LabelColor): MessageKey {
  return `labelColor.${color}`
}

const relationKeys: Record<RelationType, { in: MessageKey; out: MessageKey }> =
  {
    blocks: { in: "issue.blockedBy", out: "issue.blocks" },
    duplicate: { in: "issue.duplicatedBy", out: "issue.duplicateOf" },
    related: { in: "issue.relatedTo", out: "issue.relatedTo" },
  }

/**
 * Label of a relation as seen from one issue: `outgoing` when the issue is
 * the `issueId` of the row ("blocks"), `incoming` when it is the
 * `relatedIssueId` ("blocked by").
 */
export function relationKey(
  type: RelationType,
  direction: "incoming" | "outgoing",
): MessageKey {
  return direction === "outgoing"
    ? relationKeys[type].out
    : relationKeys[type].in
}

const activityKeys: Record<string, MessageKey> = {
  "issue.assigned": "activity.assigned",
  "comment.deleted": "activity.commentDeleted",
  "comment.updated": "activity.commentUpdated",
  "issue.archived": "activity.archived",
  "issue.commented": "activity.commented",
  "issue.created": "activity.created",
  "issue.mentioned": "activity.mentioned",
  "issue.cycle_changed": "activity.cycleChanged",
  "issue.deleted": "activity.deleted",
  "issue.description_changed": "activity.descriptionChanged",
  "issue.due_date_changed": "activity.dueDateChanged",
  "issue.estimate_changed": "activity.estimateChanged",
  "issue.github_pr_linked": "activity.githubPrLinked",
  "issue.github_pr_unlinked": "activity.githubPrUnlinked",
  "issue.labels_changed": "activity.labelsChanged",
  "issue.milestone_changed": "activity.milestoneChanged",
  "milestone.completed": "activity.milestoneCompleted",
  "milestone.created": "activity.milestoneCreated",
  "milestone.deleted": "activity.milestoneDeleted",
  "milestone.reordered": "activity.milestoneReordered",
  "milestone.reopened": "activity.milestoneReopened",
  "milestone.updated": "activity.milestoneUpdated",
  "issue.parent_changed": "activity.parentChanged",
  "issue.priority_changed": "activity.priorityChanged",
  "issue.project_changed": "activity.projectChanged",
  "issue.relation_added": "activity.relationAdded",
  "issue.relation_removed": "activity.relationRemoved",
  "issue.restored": "activity.restored",
  "issue.status_changed": "activity.statusChanged",
  "issue.team_changed": "activity.teamChanged",
  "issue.title_changed": "activity.titleChanged",
  "issue.unarchived": "activity.unarchived",
  "initiative.created": "activity.initiativeCreated",
  "initiative.priority_changed": "activity.initiativePriorityChanged",
  "initiative.project_linked": "activity.initiativeProjectLinked",
  "initiative.project_unlinked": "activity.initiativeProjectUnlinked",
  "initiative.updated": "activity.initiativeUpdated",
  "initiative.update_posted": "activity.initiativeUpdatePosted",
  "project.archived": "activity.projectArchived",
  "project.unarchived": "activity.projectUnarchived",
  "project.deleted": "activity.projectDeleted",
  "project.restored": "activity.projectRestored",
  "project.created": "activity.projectCreated",
  "project.priority_changed": "activity.projectPriorityChanged",
  "project.start_date_changed": "activity.projectStartDateChanged",
  "project.updated": "activity.projectUpdated",
  "project.update_posted": "activity.projectUpdatePosted",
  "project.update_overdue": "activity.projectUpdateOverdue",
  "skill.created": "activity.skillCreated",
  "skill.version_created": "activity.skillVersionCreated",
  "skill.status_changed": "activity.skillStatusChanged",
  "skill.updated": "activity.skillUpdated",
  "artifact.created": "activity.artifactCreated",
  "artifact.deleted": "activity.artifactDeleted",
  "artifact.linked": "activity.artifactLinked",
  "artifact.owner_changed": "activity.artifactOwnerChanged",
  "artifact.restored": "activity.artifactRestored",
  "artifact.status_changed": "activity.artifactStatusChanged",
  "artifact.unlinked": "activity.artifactUnlinked",
  "artifact.updated": "activity.artifactUpdated",
  "agent_draft.applied": "activity.agentDraftApplied",
  "agent_draft.proposed": "activity.agentDraftProposed",
  "agent_draft.rejected": "activity.agentDraftRejected",
  "intake.created": "activity.intakeCreated",
  "intake.clarification_requested": "activity.intakeClarificationRequested",
  "intake.clarification_answered": "activity.intakeClarificationAnswered",
  "intake.snoozed": "activity.intakeSnoozed",
  "intake.resumed": "activity.intakeResumed",
  "intake.declined": "activity.intakeDeclined",
  "intake.duplicate": "activity.intakeDuplicate",
  "intake.promoted": "activity.intakePromoted",
  "team.created": "activity.teamCreated",
  "team.updated": "activity.teamUpdated",
  "team.workspace_moved": "activity.teamWorkspaceMoved",
  "view.created": "activity.viewCreated",
  "view.deleted": "activity.viewDeleted",
  "view.updated": "activity.viewUpdated",
  "workspace.created": "activity.workspaceCreated",
  "workspace.updated": "activity.workspaceUpdated",
  "cycle.deleted": "activity.cycleDeleted",
  "attachment.completed": "activity.attachmentCompleted",
  "attachment.cancelled": "activity.attachmentCancelled",
  "member.recovered": "activity.memberRecovered",
}

export function activityKey(type: string): MessageKey {
  if (type === "member.joined") return "activity.memberJoined"
  if (type === "member.updated") return "activity.memberUpdated"
  return activityKeys[type] ?? "activity.unknown"
}
