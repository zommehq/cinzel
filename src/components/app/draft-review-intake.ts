import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"

export const INTAKE_DRAFT_KIND = "intake.create"

export interface DraftPayload {
  bodyMarkdown?: string
  context?: string
  description?: string
  expectedOutcome?: string
  teamId?: string
  title?: string
}

/** The four fields a human may change before applying an intake draft. */
export interface IntakeDraftEdits {
  teamId: string
  title: string
  context: string
  expectedOutcome: string
}

export interface IntakeApplyData {
  draftId: string
  edits?: Record<string, unknown>
}

export type IntakeTeamAvailability = "available" | "missing" | "unspecified"

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

export function parseDraftPayload(value: string): DraftPayload {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {}
    }
    const record = parsed as Record<string, unknown>
    return {
      bodyMarkdown: readString(record, "bodyMarkdown"),
      context: readString(record, "context"),
      description: readString(record, "description"),
      expectedOutcome: readString(record, "expectedOutcome"),
      teamId: readString(record, "teamId"),
      title: readString(record, "title"),
    }
  } catch {
    return {}
  }
}

/** A team id is usable only when it is one of the session workspace teams. */
export function sessionTeamId(
  teamId: string | undefined,
  teams: readonly { id: string }[],
): string | undefined {
  if (!teamId) return undefined
  return teams.some((team) => team.id === teamId) ? teamId : undefined
}

export function teamOptionLabel(team: { key: string; name: string }): string {
  return `${team.key} · ${team.name}`
}

export function intakeTeamAvailability(
  teamId: string | undefined,
  teams: readonly { id: string }[],
): IntakeTeamAvailability {
  if (sessionTeamId(teamId, teams)) return "available"
  if (teamId) return "missing"
  return "unspecified"
}

/**
 * Apply without edits sends only the draft id, so the server uses the
 * proposed payload. An edit sends exactly the four intake fields, and only
 * with a team that belongs to the session workspace.
 */
export function intakeApplyRequest(
  draftId: string,
  edited: boolean,
  fields: IntakeDraftEdits,
  teams: readonly { id: string }[],
): IntakeApplyData | undefined {
  if (!edited) return { draftId }
  const teamId = sessionTeamId(fields.teamId, teams)
  const title = fields.title.trim()
  if (!teamId || !title || title.length > INTAKE_TITLE_MAX) return undefined
  if (
    fields.context.length > INTAKE_MARKDOWN_MAX ||
    fields.expectedOutcome.length > INTAKE_MARKDOWN_MAX
  ) {
    return undefined
  }
  const edits: Record<string, unknown> = {
    teamId,
    title,
    context: fields.context,
    expectedOutcome: fields.expectedOutcome,
  }
  return { draftId, edits }
}

/** Link team comes from the applied payload, and only if it is a session team. */
export function intakeLinkTeamId(input: {
  appliedPayload: string | null
  teams: readonly { id: string }[]
}): string | undefined {
  if (!input.appliedPayload) return undefined
  return sessionTeamId(
    parseDraftPayload(input.appliedPayload).teamId,
    input.teams,
  )
}

export function intakeEditError(
  fields: IntakeDraftEdits,
  teams: readonly { id: string }[],
): string {
  if (!sessionTeamId(fields.teamId, teams)) return "errors.intake.teamRequired"
  const title = fields.title.trim()
  if (!title) return "errors.issue.titleRequired"
  if (title.length > INTAKE_TITLE_MAX) return "errors.issue.titleTooLong"
  return "errors.intake.textTooLong"
}
