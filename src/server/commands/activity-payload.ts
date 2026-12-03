import {
  AGENT_DRAFT_KINDS,
  SKILL_SCOPES,
  SKILL_STATUSES,
} from "@/lib/agent-fields"
import { ATTACHMENT_MAX_BYTES } from "@/lib/attachment-fields"
import {
  INTAKE_PROMOTION_TARGET_TYPES,
  INTAKE_STATUSES,
} from "@/lib/intake-fields"
import {
  issueLabelsMax,
  issuePriorities,
  issueStatuses,
  labelColors,
  relationTypes,
} from "@/lib/issue-fields"
import { viewVisibilities } from "@/lib/issue-query"
import { projectUpdateHealths } from "@/lib/project-fields"
import { workspaceRoles } from "@/lib/roles"
import { teamColors, teamIcons } from "@/lib/team-fields"

type PublicPayload = Record<string, string | number | null>

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
// Issue key: the team's key plus the issue's number in that team. Team keys
// are `[A-Z][A-Z0-9]{1,5}` (workspace.ts) and the number is a positive
// integer, so a moved issue's old key keeps this shape forever.
const ISSUE_KEY = /^[A-Z][A-Z0-9]{1,5}-\d+$/
// Team key: the same normalized shape workspace.ts checks on create/rename.
const TEAM_KEY = /^[A-Z][A-Z0-9]{1,5}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const intakeStatuses = new Set<string>(INTAKE_STATUSES)
const intakeActivityTypes = new Set([
  "intake.created",
  "intake.clarification_requested",
  "intake.clarification_answered",
  "intake.snoozed",
  "intake.resumed",
  "intake.declined",
  "intake.duplicate",
])
const issueStatusValues = new Set<string>(issueStatuses)
const issuePriorityValues = new Set<string>(issuePriorities)
const projectPriorityValues = issuePriorityValues
const relationTypeValues = new Set<string>(relationTypes)
const projectHealth = new Set<string>(projectUpdateHealths)
const labelColorValues = new Set<string>(labelColors)
const draftKindValues = new Set<string>(AGENT_DRAFT_KINDS)
const skillScopeValues = new Set<string>(SKILL_SCOPES)
const skillStatusValues = new Set<string>(SKILL_STATUSES)
const teamColorValues = new Set<string>(teamColors)
const teamIconValues = new Set<string>(teamIcons)
const workspaceRoleValues = new Set<string>(workspaceRoles)
const viewVisibilityValues = new Set<string>(viewVisibilities)
const mentionSources = new Set(["comment", "description"])
const projectUpdatedFields = [
  "name",
  "summary",
  "description",
  "status",
  "targetDate",
  "leadUserId",
  "primaryTeamId",
] as const
const initiativeUpdatedFields = [
  "name",
  "description",
  "status",
  "targetDate",
  "ownerUserId",
] as const
const milestoneUpdatedFields = ["name", "description", "targetDate"] as const
const teamUpdatedFields = ["name", "description"] as const
const workspaceUpdatedFields = ["name", "description"] as const
const skillUpdatedFields = ["name", "description"] as const
const viewUpdatedFields = [
  "name",
  "description",
  "query",
  "teamId",
  "visibility",
] as const

type StoredPayload = Record<string, string | number | null>
type StoredField =
  | "count"
  | "date"
  | "dateOrEmpty"
  | "draftKind"
  | "estimateOrEmpty"
  | "id"
  | "idCsv"
  | "idOrEmpty"
  | "initiativeFields"
  | "issueKey"
  | "issuePriority"
  | "issueStatus"
  | "labelColor"
  | "mentionSource"
  | "milestoneFields"
  | "name"
  | "projectFields"
  | "projectHealth"
  | "projectPriority"
  | "relationType"
  | "skillFields"
  | "skillScope"
  | "skillStatus"
  | "skillVersion"
  | "teamColor"
  | "teamFields"
  | "teamIcon"
  | "teamKey"
  | "version"
  | "viewFields"
  | "viewVisibility"
  | "workspaceFields"
  | "workspaceRole"
  | "workspaceRoleOrNull"
  | "ownerRole"

const storageFieldTable: Record<string, Record<string, StoredField>> = {
  "attachment.cancelled": { attachmentId: "id", byteSize: "count" },
  "attachment.completed": { attachmentId: "id", byteSize: "count" },
  "agent_draft.applied": { draftId: "id", kind: "draftKind", runId: "id" },
  "agent_draft.rejected": { draftId: "id", kind: "draftKind", runId: "id" },
  // Comment lifecycle events deliberately keep no payload: the text lives on
  // the comment row only (empty once deleted), so the trail cannot leak it.
  "comment.deleted": {},
  "comment.updated": {},
  "artifact.updated": { version: "version" },
  "cycle.completed": { rollover: "idOrEmpty", teamId: "id" },
  "cycle.created": { endDate: "date", startDate: "date", teamId: "id" },
  "initiative.created": {},
  "initiative.priority_changed": { from: "issuePriority", to: "issuePriority" },
  "initiative.project_linked": { projectId: "id" },
  "initiative.project_unlinked": { projectId: "id" },
  "initiative.updated": { fields: "initiativeFields" },
  "initiative.update_posted": { health: "projectHealth", updateId: "id" },
  "invite.created": { role: "workspaceRole" },
  // Lifecycle (trash/archive): the payload is empty — the row's own
  // `archivedAt`/`deletedAt`/`deletedByUserId` carry the state, and the
  // actor column carries who did it. The pair mirrors the artifact
  // `artifact.trashed`/`artifact.restored`: the trash event is
  // `issue.deleted` and `issue.restored` brings the row back.
  "issue.archived": {},
  "issue.assigned": {
    assigneeUserId: "idOrEmpty",
    previousAssigneeUserId: "idOrEmpty",
  },
  "issue.cycle_changed": { from: "idOrEmpty", to: "idOrEmpty" },
  // A comment keeps its text out of the trail, but the comment event pins
  // the generated comment id (CIN-76): a surface that re-reads the snippet
  // reads that exact comment, never "the newest one". The body stays on the
  // comment row alone (empty once deleted), and the public projection below
  // keeps answering {} — the id is storage-side evidence, not feed text.
  "issue.commented": { commentId: "id" },
  "issue.deleted": { projectId: "id" },
  "issue.due_date_changed": { from: "dateOrEmpty", to: "dateOrEmpty" },
  "issue.estimate_changed": { from: "estimateOrEmpty", to: "estimateOrEmpty" },
  // The GitHub PR link trail (CIN-139) is deliberately payload-free: the url,
  // the repository name and every GitHub field stay out of the audit, and a
  // replacement is readable from the sequence of events on the issue.
  "issue.github_pr_linked": {},
  "issue.github_pr_unlinked": {},
  "issue.labels_changed": { added: "idCsv", removed: "idCsv" },
  // A mention (DJA-441) names where it was written (`source`, and the
  // comment or issue id as `sourceId`) and the event of that write
  // (`notMentionedBy` in `notification.ts`); never the text. The ids it
  // notified (`userIds`) are added by the batch itself
  // (`mentionRecipients`), so one source notifies a member once; the
  // public projection below shows only `source`.
  "issue.mentioned": {
    source: "mentionSource",
    sourceEventId: "id",
    sourceId: "id",
  },
  "issue.milestone_changed": { from: "idOrEmpty", to: "idOrEmpty" },
  "issue.parent_changed": { from: "idOrEmpty", to: "idOrEmpty" },
  "issue.priority_changed": { from: "issuePriority", to: "issuePriority" },
  "issue.project_changed": { from: "idOrEmpty", to: "idOrEmpty" },
  "issue.relation_added": { relatedIssueId: "id", type: "relationType" },
  "issue.relation_removed": { relatedIssueId: "id", type: "relationType" },
  "issue.restored": { projectId: "id" },
  "issue.status_changed": { from: "issueStatus", to: "issueStatus" },
  // The team move (DJA-639): the keys and the team ids of the two sides, so
  // the trail reads "PLA-3 became OPS-7" without joining the issue row. The
  // keys are validated against the issue-key shape (never free text); the
  // ids feed the live feed's refs through `activityPayloadIdKeys`.
  "issue.team_changed": {
    fromKey: "issueKey",
    fromTeamId: "id",
    toKey: "issueKey",
    toTeamId: "id",
  },
  "issue.unarchived": {},
  "label.created": { color: "labelColor" },
  "label.updated": { color: "labelColor" },
  "milestone.completed": { milestoneId: "id" },
  "milestone.created": { milestoneId: "id" },
  "milestone.deleted": { milestoneId: "id" },
  "milestone.reordered": {},
  "milestone.reopened": { milestoneId: "id" },
  "milestone.updated": { fields: "milestoneFields" },
  "project.created": {},
  "project.priority_changed": {
    from: "projectPriority",
    to: "projectPriority",
  },
  "project.start_date_changed": { from: "dateOrEmpty", to: "dateOrEmpty" },
  "project.updated": { fields: "projectFields" },
  "project.update_posted": { health: "projectHealth", updateId: "id" },
  "skill.created": { scope: "skillScope" },
  "skill.version_created": { version: "skillVersion" },
  "skill.status_changed": { from: "skillStatus", to: "skillStatus" },
  "skill.updated": { fields: "skillFields" },
  "team.appearance_changed": {
    color: "teamColor",
    icon: "teamIcon",
    previousColor: "teamColor",
    previousIcon: "teamIcon",
  },
  "team.created": {},
  "team.updated": { fields: "teamFields" },
  "team.workspace_moved": {
    fromWorkspaceId: "id",
    teamId: "id",
    teamKey: "teamKey",
    toWorkspaceId: "id",
  },
  "view.created": { visibility: "viewVisibility" },
  "view.deleted": { visibility: "viewVisibility" },
  "view.updated": { fields: "viewFields", visibility: "viewVisibility" },
  "member.updated": {},
  "member.joined": { inviteId: "id", role: "workspaceRole" },
  "member.removed": { previousRole: "workspaceRole" },
  "member.role_changed": {
    previousRole: "workspaceRole",
    role: "workspaceRole",
  },
  "member.recovered": {
    previousRole: "workspaceRoleOrNull",
    role: "ownerRole",
  },
  "workspace.created": {},
  "workspace.updated": { fields: "workspaceFields", name: "name" },
  "cycle.deleted": { issuesAffected: "count", teamId: "id" },
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value)
}

function isDate(value: unknown): value is string {
  if (typeof value !== "string" || !DATE.test(value)) return false
  const date = new Date(`${value}T00:00:00.000Z`)
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isIdOrEmpty(value: unknown): value is string {
  return value === "" || isUuid(value)
}

function isIdCsv(value: unknown): value is string {
  if (value === "") return true
  if (typeof value !== "string") return false
  const ids = value.split(",")
  return (
    ids.length <= issueLabelsMax &&
    ids.every(isUuid) &&
    new Set(ids).size === ids.length
  )
}

function canonicalFields(
  value: unknown,
  fields: readonly string[],
): string | null {
  if (typeof value !== "string" || value === "") return null
  const provided = value.split(",")
  if (
    provided.some((field) => !fields.includes(field)) ||
    new Set(provided).size !== provided.length
  ) {
    return null
  }
  return fields.filter((field) => provided.includes(field)).join(",")
}

function isStoredValue(
  field: StoredField,
  value: unknown,
): string | number | null {
  if (field === "workspaceRoleOrNull" && value === null) return null
  if (field === "count") {
    return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0
      ? value
      : null
  }
  if (typeof value !== "string") {
    return (field === "version" || field === "skillVersion") &&
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      (field === "skillVersion" || value <= 1_000_000)
      ? value
      : null
  }
  switch (field) {
    case "date":
      return isDate(value) ? value : null
    case "dateOrEmpty":
      return value === "" || isDate(value) ? value : null
    case "draftKind":
      return draftKindValues.has(value) ? value : null
    case "estimateOrEmpty":
      return isEstimateOrEmpty(value) ? value : null
    case "id":
      return isUuid(value) ? value : null
    case "idCsv":
      return isIdCsv(value) ? value : null
    case "idOrEmpty":
      return isIdOrEmpty(value) ? value : null
    case "initiativeFields":
      return canonicalFields(value, initiativeUpdatedFields)
    case "issueKey":
      return ISSUE_KEY.test(value) ? value : null
    case "issuePriority":
      return issuePriorityValues.has(value) ? value : null
    case "issueStatus":
      return issueStatusValues.has(value) ? value : null
    case "labelColor":
      return labelColorValues.has(value) ? value : null
    case "name":
      return typeof value === "string" && value.length > 0 && value.length <= 80
        ? value
        : null
    case "mentionSource":
      return mentionSources.has(value) ? value : null
    case "milestoneFields":
      return canonicalFields(value, milestoneUpdatedFields)
    case "projectFields":
      return canonicalFields(value, projectUpdatedFields)
    case "projectHealth":
      return projectHealth.has(value) ? value : null
    case "projectPriority":
      return projectPriorityValues.has(value) ? value : null
    case "relationType":
      return relationTypeValues.has(value) ? value : null
    case "skillFields":
      return canonicalFields(value, skillUpdatedFields)
    case "skillScope":
      return skillScopeValues.has(value) && value !== "personal" ? value : null
    case "skillStatus":
      return skillStatusValues.has(value) ? value : null
    case "skillVersion":
      return null
    case "teamColor":
      return teamColorValues.has(value) ? value : null
    case "teamFields":
      return canonicalFields(value, teamUpdatedFields)
    case "teamIcon":
      return teamIconValues.has(value) ? value : null
    case "teamKey":
      return TEAM_KEY.test(value) ? value : null
    case "version":
      return null
    case "viewFields":
      return canonicalFields(value, viewUpdatedFields)
    case "viewVisibility":
      return viewVisibilityValues.has(value) ? value : null
    case "workspaceFields":
      return canonicalFields(value, workspaceUpdatedFields)
    case "workspaceRole":
      return workspaceRoleValues.has(value) ? value : null
    case "workspaceRoleOrNull":
      return workspaceRoleValues.has(value) ? value : null
    case "ownerRole":
      return value === "owner" ? value : null
  }
}

/** Payload keys that the storage projection explicitly declares as scalar ids. */
export function activityPayloadIdKeys(type: string): string[] {
  return Object.entries(storageFieldTable[type] ?? {})
    .filter(([, field]) => field === "id" || field === "idOrEmpty")
    .map(([key]) => key)
}

/** Storage allowlist for new rows. Unknown types and malformed fields fail closed. */
export function projectActivityPayloadForStorage(
  type: string,
  payload: unknown,
): StoredPayload {
  const rules = storageFieldTable[type]
  if (!rules) return {}
  if (!isRecord(payload)) return {}

  const result: StoredPayload = {}
  for (const [key, rule] of Object.entries(rules)) {
    const projected = isStoredValue(rule, payload[key])
    if (
      projected !== null ||
      (rule === "workspaceRoleOrNull" && payload[key] === null)
    ) {
      result[key] = projected
    }
  }
  return result
}

function parseRecord(payload: string): Record<string, unknown> | null {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return null
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

function pickPair(
  value: Record<string, unknown>,
  isValue: (value: unknown) => value is string,
): PublicPayload {
  const result: PublicPayload = {}
  for (const key of ["from", "to"] as const) {
    if (isValue(value[key])) result[key] = value[key]
  }
  return result
}

function pickIdPair(value: Record<string, unknown>): PublicPayload {
  return pickPair(
    value,
    (field): field is string => field === "" || isUuid(field),
  )
}

function isDateOrEmpty(value: unknown): value is string {
  return value === "" || isDate(value)
}

function isEstimateOrEmpty(value: unknown): value is string {
  return (
    value === "" ||
    (typeof value === "string" && /^\d+$/.test(value) && Number(value) <= 100)
  )
}

/** Public, scalar-only projection of an event payload. Unknown types fail closed. */
export function projectActivityPayload(
  type: string,
  payloadString: string,
): PublicPayload {
  const value = parseRecord(payloadString)
  if (!value) return {}

  if (type === "agent_draft.applied" || type === "agent_draft.rejected") {
    return {}
  }
  if (intakeActivityTypes.has(type)) {
    const result: PublicPayload = {}
    for (const key of ["from", "status", "to"] as const) {
      const field = value[key]
      if (typeof field === "string" && intakeStatuses.has(field)) {
        result[key] = field
      }
    }
    if (isUuid(value.teamId)) result.teamId = value.teamId
    return result
  }

  switch (type) {
    case "attachment.cancelled":
    case "attachment.completed": {
      // The audit keeps only the id and the byte count: never the name, the
      // hash, the target name or any byte of the file.
      const result: PublicPayload = {}
      if (isUuid(value.attachmentId)) result.attachmentId = value.attachmentId
      if (
        typeof value.byteSize === "number" &&
        Number.isSafeInteger(value.byteSize) &&
        value.byteSize >= 1 &&
        value.byteSize <= ATTACHMENT_MAX_BYTES
      ) {
        result.byteSize = value.byteSize
      }
      return result
    }
    case "issue.assigned":
      return value.assigneeUserId === "" || isUuid(value.assigneeUserId)
        ? { assigneeUserId: value.assigneeUserId }
        : {}
    case "issue.mentioned":
      return typeof value.source === "string" &&
        mentionSources.has(value.source)
        ? { source: value.source }
        : {}
    case "issue.status_changed":
      return pickPair(
        value,
        (field): field is string =>
          typeof field === "string" && issueStatusValues.has(field),
      )
    case "issue.priority_changed":
      return pickPair(
        value,
        (field): field is string =>
          typeof field === "string" && issuePriorityValues.has(field),
      )
    case "project.priority_changed":
    case "initiative.priority_changed":
      return pickPair(
        value,
        (field): field is string =>
          typeof field === "string" && projectPriorityValues.has(field),
      )
    case "issue.due_date_changed":
    case "project.start_date_changed":
      return pickPair(value, isDateOrEmpty)
    case "issue.estimate_changed": {
      const result: PublicPayload = {}
      for (const key of ["from", "to"] as const) {
        const field = value[key]
        if (isEstimateOrEmpty(field)) {
          result[key] = field
        }
      }
      return result
    }
    case "issue.milestone_changed":
    case "issue.project_changed":
    case "issue.parent_changed":
    case "issue.cycle_changed":
      return pickIdPair(value)
    case "issue.team_changed": {
      const result: PublicPayload = {}
      for (const key of ["fromKey", "toKey"] as const) {
        const field = value[key]
        if (typeof field === "string" && ISSUE_KEY.test(field)) {
          result[key] = field
        }
      }
      for (const key of ["fromTeamId", "toTeamId"] as const) {
        if (isUuid(value[key])) result[key] = value[key]
      }
      return result
    }
    case "milestone.created":
    case "milestone.completed":
    case "milestone.deleted":
    case "milestone.reopened":
      return isUuid(value.milestoneId) ? { milestoneId: value.milestoneId } : {}
    case "milestone.updated": {
      const fields = canonicalFields(value.fields, milestoneUpdatedFields)
      return fields ? { fields } : {}
    }
    case "workspace.updated": {
      const result: PublicPayload = {}
      const fields = canonicalFields(value.fields, workspaceUpdatedFields)
      if (fields) result.fields = fields
      if (
        typeof value.name === "string" &&
        value.name.length > 0 &&
        value.name.length <= 80
      ) {
        result.name = value.name
      }
      return result
    }
    case "cycle.deleted": {
      const result: PublicPayload = {}
      if (isUuid(value.teamId)) result.teamId = value.teamId
      if (
        typeof value.issuesAffected === "number" &&
        Number.isSafeInteger(value.issuesAffected) &&
        value.issuesAffected >= 0
      ) {
        result.issuesAffected = value.issuesAffected
      }
      return result
    }
    case "issue.relation_added":
    case "issue.relation_removed": {
      const result: PublicPayload = {}
      if (isUuid(value.relatedIssueId))
        result.relatedIssueId = value.relatedIssueId
      if (
        typeof value.type === "string" &&
        relationTypeValues.has(value.type)
      ) {
        result.type = value.type
      }
      return result
    }
    case "view.created":
    case "view.deleted":
    case "view.updated": {
      const result: PublicPayload = {}
      if (type === "view.updated") {
        const fields = canonicalFields(value.fields, viewUpdatedFields)
        if (fields) result.fields = fields
      }
      if (
        typeof value.visibility === "string" &&
        viewVisibilityValues.has(value.visibility)
      ) {
        result.visibility = value.visibility
      }
      return result
    }
    case "member.recovered": {
      const result: PublicPayload = {}
      if (
        value.previousRole === null ||
        (typeof value.previousRole === "string" &&
          workspaceRoleValues.has(value.previousRole))
      ) {
        result.previousRole = value.previousRole
      }
      if (value.role === "owner") result.role = value.role
      return result
    }
    case "skill.created":
      return value.scope === "team" || value.scope === "workspace"
        ? { scope: value.scope }
        : {}
    case "skill.version_created":
      return typeof value.version === "number" &&
        Number.isSafeInteger(value.version) &&
        value.version >= 1
        ? { version: value.version }
        : {}
    case "skill.status_changed":
      return pickPair(
        value,
        (field): field is string =>
          typeof field === "string" && skillStatusValues.has(field),
      )
    case "skill.updated": {
      const fields = canonicalFields(value.fields, skillUpdatedFields)
      return fields ? { fields } : {}
    }
    case "project.update_posted":
    case "initiative.update_posted": {
      const result: PublicPayload = {}
      if (typeof value.health === "string" && projectHealth.has(value.health)) {
        result.health = value.health
      }
      if (isUuid(value.updateId)) result.updateId = value.updateId
      return result
    }
    case "intake.promoted": {
      const result: PublicPayload = {}
      for (const key of ["from", "status", "to"] as const) {
        const field = value[key]
        if (typeof field === "string" && intakeStatuses.has(field)) {
          result[key] = field
        }
      }
      if (isUuid(value.teamId)) result.teamId = value.teamId
      if (isUuid(value.targetId)) result.targetId = value.targetId
      if (
        typeof value.targetType === "string" &&
        (INTAKE_PROMOTION_TARGET_TYPES as readonly string[]).includes(
          value.targetType,
        )
      ) {
        result.targetType = value.targetType
      }
      return result
    }
    case "team.workspace_moved": {
      // Scalar-only: the event leaves the team in another workspace, so a
      // consumer of the source workspace cannot join the team back; the key
      // alone keeps the departure readable. The workspace ids are internal
      // and stay out of the public projection.
      return typeof value.teamKey === "string" && TEAM_KEY.test(value.teamKey)
        ? { teamKey: value.teamKey }
        : {}
    }
    default:
      return {}
  }
}

export function isActivityDraftDecision(type: string): boolean {
  return type === "agent_draft.applied" || type === "agent_draft.rejected"
}

/** Draft links use a separate public field; never include the run id in payload. */
export function activityDraftRunId(
  type: string,
  payloadString: string,
): string | null {
  if (!isActivityDraftDecision(type)) return null
  const value = parseRecord(payloadString)
  return value && isUuid(value.runId) ? value.runId : null
}
