import { and, desc, eq, inArray } from "drizzle-orm"
import { isClosedProjectStatus } from "@/lib/project-fields"
import {
  WEEKLY_UPDATE_DRAFT_KIND,
  type WeeklyDraftSource,
  type WeeklyMissingField,
  weeklyUpdatePromptItemsMax,
  weeklyUpdateSourcesMax,
  weeklyWindowStart,
} from "@/lib/weekly-update-fields"
import { redactForAudit } from "@/server/ai/redact"
import { agentDraft } from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import { listIssues } from "./issue"
import { listMilestones } from "./milestone"
import { listProjectActivity } from "./project-activity"
import { listProjectUpdates, loadProjectInWorkspace } from "./project-update"
import type { AppDatabase } from "./types"

/** The whole model-facing source summary is capped like the run context. */
const SUMMARY_MAX_CHARS = 6_000
const LINE_TITLE_MAX = 300
const LINE_SHORT_MAX = 160
const ACTIVITY_WINDOW_LIMIT = 50

function limitText(value: string, max: number) {
  const single = value.replace(/\s+/g, " ").trim()
  return single.length <= max ? single : `${single.slice(0, max - 1)}…`
}

export interface WeeklyProjectUpdateContext {
  /** Data classes the window had nothing for; shown to the reviewer too. */
  missing: WeeklyMissingField[]
  /** The gate-checked project the draft will target. */
  projectId: string
  /** The redacted, bounded source summary handed to the model as context. */
  prompt: string
  /** Authorized source references: ids and display fields the server read. */
  sources: WeeklyDraftSource[]
  windowEnd: Date
  windowStart: Date
}

/**
 * Collects the seven-day sources of a weekly update through the same scoped
 * reads the product pages use: the project, issues updated in the window,
 * activity, milestones and posted updates. Every read carries the actor's
 * workspace, so a project the actor cannot read refuses with the normal
 * project 404 and no foreign card enters the source set. The gate is the
 * update gate: a closed project takes no weekly draft, exactly as it takes
 * no manual update.
 */
export async function collectWeeklyProjectUpdateContext(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: { now?: Date; projectId: string },
): Promise<WeeklyProjectUpdateContext> {
  assertAccountableActor(actorInput)
  const actor = assertWorkspaceWrite(actorInput)
  const now = input.now ?? new Date()
  const project = await loadProjectInWorkspace(db, actor, input.projectId)
  if (isClosedProjectStatus(project.status)) {
    throw new ValidationError("errors.projectUpdate.projectClosed")
  }
  const windowStart = weeklyWindowStart(now)
  const windowStartMs = windowStart.getTime()

  const [issueRows, milestoneRows, activityRows, updateRows] =
    await Promise.all([
      listIssues(
        db,
        actor,
        { order: "updated", project: [input.projectId] },
        { limit: weeklyUpdateSourcesMax },
      ),
      listMilestones(db, { actor, projectId: input.projectId }),
      listProjectActivity(db, actor, {
        limit: ACTIVITY_WINDOW_LIMIT,
        projectId: input.projectId,
      }),
      listProjectUpdates(db, { actor, projectId: input.projectId }),
    ])

  const issues = issueRows
    .filter((row) => row.updatedAt.getTime() >= windowStartMs)
    .slice(0, weeklyUpdatePromptItemsMax)
  const milestones = milestoneRows.slice(0, weeklyUpdatePromptItemsMax)
  const activity = activityRows
    .filter((item) => item.createdAt.getTime() >= windowStartMs)
    .slice(0, weeklyUpdatePromptItemsMax)
  const updates = updateRows
    .filter((row) => row.createdAt.getTime() >= windowStartMs)
    .slice(0, weeklyUpdatePromptItemsMax)

  const missing: WeeklyMissingField[] = []
  if (issues.length === 0) missing.push("issues")
  if (activity.length === 0) missing.push("activity")
  if (milestoneRows.length === 0) missing.push("milestones")
  if (updates.length === 0) missing.push("updates")

  // Redaction per line, before the fit measures them: every dynamic field
  // went through `limitText`, so no content line carries a line break the
  // redactor could fold, and whole lines stay what the cap counts.
  const redactedLine = (line: string) => {
    const redacted = redactForAudit(line)
    return typeof redacted === "string" ? redacted : ""
  }

  const projectSource: WeeklyDraftSource = {
    id: project.id,
    ref: "project",
    title: limitText(project.name, LINE_TITLE_MAX),
    type: "project",
  }
  const issueCandidates = issues.map((row) => ({
    line: redactedLine(
      `- ${row.key}: ${limitText(row.title, LINE_SHORT_MAX)} (${row.status})`,
    ),
    source: {
      id: row.id,
      ref: row.key,
      title: limitText(row.title, LINE_TITLE_MAX),
      type: "issue" as const,
    },
  }))
  const milestoneCandidates = milestones.map((row) => ({
    line: redactedLine(
      `- ${limitText(row.name, LINE_SHORT_MAX)} (${row.status}, ${row.doneCount}/${row.totalCount} issues done)`,
    ),
    source: {
      id: row.id,
      ref: row.status,
      title: limitText(row.name, LINE_TITLE_MAX),
      type: "milestone" as const,
    },
  }))
  const activityCandidates = activity.map((item) => ({
    line: redactedLine(
      `- ${item.type}${item.issue ? ` on ${item.issue.key}` : ""} by ${limitText(item.actor?.name ?? "someone", LINE_SHORT_MAX)}`,
    ),
  }))
  const updateCandidates = updates.map((row) => ({
    line: redactedLine(
      `- ${row.createdAt.toISOString().slice(0, 10)} (${row.health}): ${limitText(row.body, LINE_SHORT_MAX)}`,
    ),
    source: {
      id: row.id,
      ref: row.createdAt.toISOString().slice(0, 10),
      title: limitText(row.body, LINE_TITLE_MAX),
      type: "update" as const,
    },
  }))

  const projectLine = redactedLine(
    `Project: ${limitText(project.name, LINE_TITLE_MAX)}`,
  )
  const statusLine = redactedLine(`Status: ${project.status}`)
  const headers = [
    "Issues updated in the last 7 days:",
    "Milestones:",
    "Activity in the last 7 days:",
    "Posted updates in the last 7 days:",
  ]
  const missingLine =
    missing.length > 0 ? `Missing data: ${missing.join(", ")}` : null
  // One joining newline per line is part of each line's cost.
  const lineCost = (line: string) => line.length + 1
  // The fixed cost holds the project and status lines, the four section
  // headers, the missing-data line, and a `- none` line per section. Every
  // content line is bounded near 280 chars by the limits above, so the
  // per-section share computed from the rest stays well above one line: a
  // non-empty section always keeps at least its first record, and a section
  // with no records says its honest `- none`.
  const fixedLines = [
    projectLine,
    statusLine,
    ...headers,
    ...(missingLine ? [missingLine] : []),
  ]
  const reserved =
    fixedLines.reduce((total, line) => total + lineCost(line), 0) +
    lineCost("- none") * headers.length
  const sectionShare = Math.max(
    0,
    Math.floor((SUMMARY_MAX_CHARS - reserved) / headers.length),
  )

  // The source trail is fixed from the records the fit really includes: the
  // project is always there, and any other reference joins exactly when its
  // whole line entered the prompt — the reviewer's list is then the same set
  // the model saw. The published trail cap keeps the payload within its
  // schema, and the sections walk in display order.
  const sources: WeeklyDraftSource[] = [projectSource]
  const fitSection = (
    candidates: { line: string; source?: WeeklyDraftSource }[],
  ): string[] => {
    if (candidates.length === 0) return ["- none"]
    const kept: string[] = []
    let used = 0
    for (const candidate of candidates) {
      // Whole lines only: a candidate that does not fit ends the section —
      // it neither enters the prompt nor the trail, and no kept line is cut.
      if (used + lineCost(candidate.line) > sectionShare) break
      if (candidate.source && sources.length + 1 > weeklyUpdateSourcesMax) break
      kept.push(candidate.line)
      used += lineCost(candidate.line)
      if (candidate.source) sources.push(candidate.source)
    }
    // Unreachable under the bound above (the share always exceeds one line);
    // kept honest anyway: records exist, none of them shown.
    return kept.length > 0
      ? kept
      : [`- (${candidates.length} records not shown)`]
  }

  const lines = [
    projectLine,
    statusLine,
    headers[0],
    ...fitSection(issueCandidates),
    headers[1],
    ...fitSection(milestoneCandidates),
    headers[2],
    ...fitSection(activityCandidates),
    headers[3],
    ...fitSection(updateCandidates),
    ...(missingLine ? [missingLine] : []),
  ]
  // The fit holds the whole prompt under the cap by construction (fixed +
  // four section shares ≤ cap); the slice remains as the published backstop.
  const prompt = lines.join("\n").slice(0, SUMMARY_MAX_CHARS)

  return {
    missing,
    projectId: project.id,
    prompt,
    sources,
    windowEnd: now,
    windowStart,
  }
}

/**
 * The pending (or mid-apply) weekly draft of one project — the stable read
 * CIN-133 uses to find, remind and deep-link a weekly draft. Workspace-
 * scoped: another workspace's id answers like an absent draft.
 */
export async function getPendingWeeklyProjectUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { projectId: string },
): Promise<typeof agentDraft.$inferSelect | null> {
  const [row] = await db
    .select()
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.kind, WEEKLY_UPDATE_DRAFT_KIND),
        eq(agentDraft.targetType, "project"),
        eq(agentDraft.targetId, input.projectId),
        inArray(agentDraft.status, ["pending", "applying"]),
      ),
    )
    .orderBy(desc(agentDraft.createdAt), desc(agentDraft.id))
    .limit(1)
  return row ?? null
}
