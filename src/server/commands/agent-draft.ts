import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm"
import { z } from "zod"
import type { AgentDraftKind } from "@/lib/agent-fields"
import { ARTIFACT_KINDS } from "@/lib/artifact-fields"
import { INTAKE_MARKDOWN_MAX, INTAKE_TITLE_MAX } from "@/lib/intake-fields"
import { issuePriorities } from "@/lib/issue-fields"
import {
  WEEKLY_UPDATE_DRAFT_KIND,
  type WeeklyProjectUpdateDraftPayload,
  weeklyProjectUpdateDraftSchema,
} from "@/lib/weekly-update-fields"
import { redactForAudit, truncateForAudit } from "@/server/ai/redact"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  agentRunSkill,
  artifact,
  initiative,
  issue,
  project,
  skill,
  skillVersion,
  team,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import { AppError, NotFoundError, ValidationError } from "@/server/errors"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import {
  type ArtifactLinkInput,
  prepareArtifactCreate,
  prepareArtifactUpdate,
} from "./artifact"
import { applyIntakeDraft } from "./intake"
import {
  type ActivityTargetType,
  activityEventRow,
  prepareIssueCreate,
} from "./issue"
import { directedNotificationFanOut, fanOutEvent } from "./notification"
import type { PreparedWrite } from "./prepared-write"
import { prepareProjectUpdate } from "./project-update"
import type { AppDatabase } from "./types"

const MAX_DRAFTS_PER_RUN = 5
const MAX_REJECT_REASON_LENGTH = 500

const artifactCreateSchema = z
  .object({
    bodyMarkdown: z.string().max(200_000),
    kind: z.enum(ARTIFACT_KINDS),
    title: z.string().trim().min(1).max(200),
  })
  .strict()

const artifactUpdateSchema = z
  .object({
    artifactId: z.string().trim().min(1),
    /**
     * The body base the server read when the draft was proposed (CIN-89).
     * Stored, never model- or approval-chosen: `proposeDraft` overwrites it
     * with the value read from the artifact row, and `applyEdits` refuses
     * the key in approval edits. A draft stored before it keeps applying
     * against the body its recorded version publishes.
     */
    baseMarkdownHash: z.string().length(64).optional(),
    bodyMarkdown: z.string().max(200_000).optional(),
    title: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine(
    (payload) =>
      payload.title !== undefined || payload.bodyMarkdown !== undefined,
  )

const issueCreateSchema = z
  .object({
    description: z.string().max(20_000).optional(),
    priority: z.enum(issuePriorities).optional(),
    teamId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(200),
  })
  .strict()

const intakeCreateSchema = z
  .object({
    context: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
    expectedOutcome: z.string().max(INTAKE_MARKDOWN_MAX).optional(),
    teamId: z.string().trim().min(1),
    title: z.string().trim().min(1).max(INTAKE_TITLE_MAX),
  })
  .strict()

export const AGENT_DRAFT_PAYLOAD_SCHEMAS = {
  "artifact.create": artifactCreateSchema,
  "artifact.update": artifactUpdateSchema,
  "intake.create": intakeCreateSchema,
  "issue.create": issueCreateSchema,
  "project.update": weeklyProjectUpdateDraftSchema,
} as const

type AgentDraftPayload = {
  [Kind in AgentDraftKind]: z.infer<(typeof AGENT_DRAFT_PAYLOAD_SCHEMAS)[Kind]>
}[AgentDraftKind]

type RunRecord = typeof agentRun.$inferSelect
type DraftRecord = typeof agentDraft.$inferSelect

function draftNotFound() {
  return new NotFoundError("errors.draft.notFound")
}

function runNotFound() {
  return new NotFoundError("errors.agentRun.notFound")
}

function invalidPayload() {
  return new ValidationError("errors.draft.invalidPayload")
}

function invalidTarget() {
  return new NotFoundError("errors.draft.invalidTarget")
}

/**
 * The draft's recorded target is gone from this workspace: a team move can
 * take the artifact, issue, project, initiative or team away between the
 * proposal and the decision, leaving a pending draft the workspace can no
 * longer act on. A draft without a target, or of an unknown target type,
 * stays decidable; trashed records count as gone.
 */
async function draftTargetGone(
  db: AppDatabase,
  workspaceId: string,
  targetType: string | null,
  targetId: string | null,
): Promise<boolean> {
  if (targetId === null || targetType === null) return false
  switch (targetType) {
    case "issue":
    case "artifact": {
      const table = targetType === "issue" ? issue : artifact
      const [row] = await db
        .select({ id: table.id })
        .from(table)
        .where(
          and(
            eq(table.id, targetId),
            eq(table.workspaceId, workspaceId),
            isNull(table.deletedAt),
          ),
        )
        .limit(1)
      return row === undefined
    }
    case "team":
    case "project":
    case "initiative": {
      const table =
        targetType === "team"
          ? team
          : targetType === "project"
            ? project
            : initiative
      const [row] = await db
        .select({ id: table.id })
        .from(table)
        .where(
          and(
            eq(table.id, targetId),
            eq(table.workspaceId, workspaceId),
            targetType === "project" ? isNull(project.deletedAt) : undefined,
          ),
        )
        .limit(1)
      return row === undefined
    }
    default:
      return false
  }
}

function alreadyDecided() {
  return new AppError("errors.draft.alreadyDecided", "CONFLICT", 409)
}

function asKind(value: string): value is AgentDraftKind {
  return Object.hasOwn(AGENT_DRAFT_PAYLOAD_SCHEMAS, value)
}

function parsePayload(kind: string, value: unknown): AgentDraftPayload {
  if (!asKind(kind)) throw invalidPayload()
  const parsed = AGENT_DRAFT_PAYLOAD_SCHEMAS[kind].safeParse(value)
  if (!parsed.success) throw invalidPayload()
  return parsed.data as AgentDraftPayload
}

function parseStoredPayload(draft: DraftRecord): AgentDraftPayload {
  let value: unknown
  try {
    value = JSON.parse(draft.payload)
  } catch {
    throw invalidPayload()
  }
  return parsePayload(draft.kind, value)
}

/**
 * The draft payload is the record a human applies later, so it is stored
 * whole (redacted, never truncated): the Zod schemas already cap each
 * field, and a cut JSON could never be parsed back.
 */
function draftJson(value: unknown) {
  return JSON.stringify(redactForAudit(value)) ?? "null"
}

async function getRunForDraft(
  db: AppDatabase,
  runId: string,
  workspaceId: string,
) {
  const [run] = await db
    .select()
    .from(agentRun)
    .where(and(eq(agentRun.id, runId), eq(agentRun.workspaceId, workspaceId)))
    .limit(1)
  if (!run) throw runNotFound()
  return run
}

async function getDraft(db: AppDatabase, draftId: string, workspaceId: string) {
  const [draft] = await db
    .select()
    .from(agentDraft)
    .where(
      and(eq(agentDraft.id, draftId), eq(agentDraft.workspaceId, workspaceId)),
    )
    .limit(1)
  if (!draft) throw draftNotFound()
  return draft
}

async function updateReviewStatus(
  db: AppDatabase,
  runId: string,
  workspaceId: string,
) {
  const [pendingCount] = await db
    .select({ value: count() })
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.runId, runId),
        eq(agentDraft.workspaceId, workspaceId),
        inArray(agentDraft.status, ["pending", "applying"]),
      ),
    )
  return db
    .update(agentRun)
    .set({
      reviewStatus: (pendingCount?.value ?? 0) > 0 ? "pending" : "reviewed",
    })
    .where(and(eq(agentRun.id, runId), eq(agentRun.workspaceId, workspaceId)))
}

async function skillSource(db: AppDatabase, run: RunRecord) {
  const [first] = await db
    .select({ id: skill.id, version: skillVersion.version })
    .from(agentRunSkill)
    .innerJoin(skillVersion, eq(skillVersion.id, agentRunSkill.skillVersionId))
    .innerJoin(skill, eq(skill.id, skillVersion.skillId))
    .where(
      and(
        eq(agentRunSkill.runId, run.id),
        eq(agentRunSkill.workspaceId, run.workspaceId),
        eq(skillVersion.workspaceId, run.workspaceId),
        eq(skill.workspaceId, run.workspaceId),
      ),
    )
    .orderBy(asc(agentRunSkill.position))
    .limit(1)
  return first
    ? {
        sourceTemplate: `skill:${first.id}`,
        templateVersion: String(first.version),
      }
    : { sourceTemplate: "assistant", templateVersion: run.id }
}

function isActivityTargetType(
  value: string | null,
): value is ActivityTargetType {
  switch (value) {
    case "artifact":
    case "cycle":
    case "initiative":
    case "intake":
    case "invite":
    case "issue":
    case "label":
    case "member":
    case "milestone":
    case "project":
    case "team":
    case "workspace":
      return true
    default:
      return false
  }
}

function rejectedTarget(draft: DraftRecord, workspaceId: string) {
  return draft.targetId && isActivityTargetType(draft.targetType)
    ? { id: draft.targetId, type: draft.targetType }
    : { id: workspaceId, type: "workspace" as const }
}

function artifactContextLinks(run: RunRecord): ArtifactLinkInput[] {
  if (!run.contextId) return []
  switch (run.contextType) {
    case "initiative":
    case "issue":
    case "project":
      return [{ target: { id: run.contextId, type: run.contextType } }]
    default:
      return []
  }
}

type DecisionInput =
  | {
      appliedPayload: string
      appliedRecordId: string
      appliedRecordType: ActivityTargetType
      edited: boolean
      now: Date
      status: "applied"
    }
  | { now: Date; rejectReason: string | null; status: "rejected" }

export async function proposeDraft(
  db: AppDatabase,
  input: { kind: AgentDraftKind; payload: unknown; run: RunRecord },
) {
  const run = await getRunForDraft(db, input.run.id, input.run.workspaceId)
  let payload = parsePayload(input.kind, input.payload)
  let targetId = run.contextId
  let targetType = run.contextId ? run.contextType : null
  let baseVersion: number | null = null

  if (input.kind === "artifact.update") {
    const updatePayload = payload as z.infer<typeof artifactUpdateSchema>
    const [target] = await db
      .select({
        bodyMarkdown: artifact.bodyMarkdown,
        currentVersion: artifact.currentVersion,
        id: artifact.id,
      })
      .from(artifact)
      .where(
        and(
          eq(artifact.id, updatePayload.artifactId),
          eq(artifact.workspaceId, run.workspaceId),
          isNull(artifact.deletedAt),
        ),
      )
      .limit(1)
    if (!target) throw invalidTarget()
    targetId = target.id
    targetType = "artifact"
    baseVersion = target.currentVersion
    // The draft's body base is read here, from the artifact row, and wins
    // over anything the model proposed under the same key (CIN-89).
    payload = {
      ...updatePayload,
      baseMarkdownHash: await contentHash(target.bodyMarkdown),
    }
  }

  if (input.kind === "issue.create") {
    const issuePayload = payload as z.infer<typeof issueCreateSchema>
    const [targetTeam] = await db
      .select({ id: team.id })
      .from(team)
      .where(
        and(
          eq(team.id, issuePayload.teamId),
          eq(team.workspaceId, run.workspaceId),
        ),
      )
      .limit(1)
    if (!targetTeam) throw invalidTarget()
  }

  if (input.kind === "intake.create") {
    const intakePayload = intakeCreateSchema.parse(payload)
    const [targetTeam] = await db
      .select({ id: team.id })
      .from(team)
      .where(
        and(
          eq(team.id, intakePayload.teamId),
          eq(team.workspaceId, run.workspaceId),
        ),
      )
      .limit(1)
    if (!targetTeam) throw invalidTarget()
    targetId = targetTeam.id
    targetType = "team"
  }

  // A weekly update draft is always the run's own project: the payload's
  // `projectId` is server-fixed, never model- or client-chosen.
  const weeklyPayload =
    input.kind === WEEKLY_UPDATE_DRAFT_KIND
      ? (payload as WeeklyProjectUpdateDraftPayload)
      : undefined
  if (weeklyPayload) {
    if (
      run.contextType !== "project" ||
      !run.contextId ||
      run.contextId !== weeklyPayload.projectId
    ) {
      throw invalidTarget()
    }
    targetId = run.contextId
    targetType = "project"
  }

  const countRows = await db
    .select({ value: count() })
    .from(agentDraft)
    .where(eq(agentDraft.runId, run.id))
  if ((countRows[0]?.value ?? 0) >= MAX_DRAFTS_PER_RUN) {
    throw new ValidationError("errors.draft.limitReached")
  }
  // At most one weekly draft per project is decidable at a time: the guard
  // lives in the insert itself, so two generations racing for the same
  // project cannot both land a pending draft.
  const weeklySlotGuard = weeklyPayload
    ? sql`and not exists (
        select 1 from ${agentDraft}
        where ${agentDraft.kind} = ${WEEKLY_UPDATE_DRAFT_KIND}
          and ${agentDraft.targetType} = 'project'
          and ${agentDraft.targetId} = ${weeklyPayload.projectId}
          and ${agentDraft.workspaceId} = ${run.workspaceId}
          and ${agentDraft.status} in ('pending', 'applying')
      )`
    : sql``

  const now = new Date()
  const row = {
    appliedPayload: null,
    appliedRecordId: null,
    appliedRecordType: null,
    baseVersion,
    createdAt: now,
    decidedAt: null,
    decidedByUserId: null,
    edited: false,
    id: generateId(),
    kind: input.kind,
    payload: draftJson(payload),
    rejectReason: null,
    runId: run.id,
    status: "pending",
    targetId,
    targetType,
    workspaceId: run.workspaceId,
  }
  // The draft proposal is one audit event with the member who requested the
  // run as its inbox audience (CIN-133). The actor is always the agent
  // executing the run (`ai_agent`), whose `actorUserId` is that member;
  // `directedNotificationFanOut` therefore does not exclude them the way
  // human-actor writes do. The event is correlated to the run through its
  // payload because `targetId` already names the run (the record the
  // decision happens on is the draft's run page).
  const eventId = generateId()
  const eventRow = {
    actorCredentialId: run.actorCredentialId,
    actorKind: "ai_agent",
    actorUserId: run.actorUserId,
    createdAt: now,
    id: eventId,
    issueId: null,
    payload: JSON.stringify({ draftId: row.id, runId: run.id }),
    targetId: run.id,
    targetType: "agent_run",
    type: "agent_draft.proposed",
    workspaceId: run.workspaceId,
  }
  const draftInsert = db
    .insert(agentDraft)
    .select(sql`
      select
        ${row.appliedPayload}, ${row.appliedRecordId}, ${row.appliedRecordType},
        ${row.baseVersion}, ${row.createdAt.getTime()}, ${row.decidedAt},
        ${row.decidedByUserId}, ${row.edited ? 1 : 0}, ${row.id}, ${row.kind},
        ${row.payload}, ${row.rejectReason}, ${row.runId}, ${row.status},
        ${row.targetId}, ${row.targetType}, ${row.workspaceId}
      from ${agentRun}
      where ${agentRun.id} = ${run.id}
        and ${agentRun.workspaceId} = ${run.workspaceId}
        and (select count(*) from ${agentDraft} where ${agentDraft.runId} = ${run.id}) < ${MAX_DRAFTS_PER_RUN}
        ${weeklySlotGuard}
    `)
    .returning()
  // The rest of the batch follows the draft: if the insert above matched no
  // row (the per-run cap), nothing below it writes either.
  const draftLanded = sql`exists (select 1 from ${agentDraft} where ${agentDraft.id} = ${row.id})`
  const fanOut = directedNotificationFanOut(db, {
    events: eq(fanOutEvent.id, eventId),
    now,
    recipients: sql`select ar.actorUserId from ${agentRun} as ar
      where ar.id = json_extract(${fanOutEvent.payload}, '$.runId')
        and ar.workspaceId = ${fanOutEvent.workspaceId}
        and ar.actorUserId is not null`,
    workspaceId: run.workspaceId,
  })
  const [created] = await runAtomic(db, [
    draftInsert,
    db
      .update(agentRun)
      .set({ reviewStatus: "pending" })
      .where(
        and(
          eq(agentRun.id, run.id),
          eq(agentRun.workspaceId, run.workspaceId),
          draftLanded,
        ),
      ),
    insertWhen(
      db,
      activityEvent,
      eventRow,
      agentDraft,
      eq(agentDraft.id, row.id),
    ),
    ...fanOut.statements,
  ])
  if (!created[0]) {
    if (weeklyPayload) {
      throw new AppError(
        "errors.weeklyProjectUpdate.pendingExists",
        "CONFLICT",
        409,
      )
    }
    throw new ValidationError("errors.draft.limitReached")
  }
  return created[0]
}

function applyEdits(
  kind: AgentDraftKind,
  payload: AgentDraftPayload,
  edits: unknown,
) {
  if (edits === undefined) {
    return { edited: false, payload }
  }
  if (edits === null || typeof edits !== "object" || Array.isArray(edits)) {
    throw invalidPayload()
  }
  if (Object.keys(edits).length === 0) return { edited: false, payload }
  const allowed =
    kind === "artifact.create" || kind === "artifact.update"
      ? new Set(["title", "bodyMarkdown"])
      : kind === "intake.create"
        ? new Set(["context", "expectedOutcome", "teamId", "title"])
        : kind === WEEKLY_UPDATE_DRAFT_KIND
          ? // The project, the window and the source trail are server-fixed;
            // the reviewer edits only the text and the health it suggests.
            new Set(["body", "health"])
          : new Set(["title", "description"])
  if (Object.keys(edits).some((key) => !allowed.has(key)))
    throw invalidPayload()
  const merged = { ...payload, ...edits }
  return { edited: true, payload: parsePayload(kind, merged) }
}

async function recordDecision(
  db: AppDatabase,
  actor: WorkspaceActor,
  draft: DraftRecord,
  input: DecisionInput,
) {
  const target =
    input.status === "applied"
      ? { id: input.appliedRecordId, type: input.appliedRecordType }
      : rejectedTarget(draft, actor.workspaceId)
  const activity = activityEventRow({
    actor,
    issueId: target.type === "issue" ? target.id : undefined,
    now: input.now,
    payload: { draftId: draft.id, kind: draft.kind, runId: draft.runId },
    target,
    type: `agent_draft.${input.status}`,
  })
  const [claimed] = await runAtomic(db, [
    db
      .update(agentDraft)
      .set({
        appliedPayload:
          input.status === "applied" ? input.appliedPayload : null,
        appliedRecordId:
          input.status === "applied" ? input.appliedRecordId : null,
        appliedRecordType:
          input.status === "applied" ? input.appliedRecordType : null,
        decidedAt: input.now,
        decidedByUserId: actor.userId,
        edited: input.status === "applied" ? input.edited : false,
        rejectReason: input.status === "rejected" ? input.rejectReason : null,
        status: input.status,
      })
      .where(
        and(
          eq(agentDraft.id, draft.id),
          eq(agentDraft.workspaceId, actor.workspaceId),
          eq(
            agentDraft.status,
            input.status === "applied" ? "applying" : "pending",
          ),
        ),
      )
      .returning(),
    insertWhen(
      db,
      activityEvent,
      activity,
      agentDraft,
      sql`${agentDraft.id} = ${draft.id} and ${agentDraft.workspaceId} = ${actor.workspaceId} and ${agentDraft.status} = ${input.status}`,
    ),
  ])
  if (!claimed[0]) throw alreadyDecided()
  await updateReviewStatus(db, draft.runId, actor.workspaceId)
  return claimed[0]
}

/** Only this mandatory insert's cardinality assertion may become a decision conflict. */
function isDecisionAssertion(error: unknown) {
  let current = error
  for (let depth = 0; current instanceof Error && depth < 5; depth++) {
    if (
      "code" in current &&
      current.code === "SQLITE_CONSTRAINT_NOTNULL" &&
      /^(?:SQLITE_CONSTRAINT_NOTNULL: )?NOT NULL constraint failed: activity_event.createdAt$/.test(
        current.message,
      )
    )
      return true
    current = current.cause
  }
  return false
}

class DecisionEventFailure extends Error {
  constructor(cause: unknown) {
    super("Draft decision event cardinality assertion", { cause })
  }
}

async function applyPreparedDecision(
  db: AppDatabase,
  actor: WorkspaceActor,
  draft: DraftRecord,
  input: Extract<DecisionInput, { status: "applied" }>,
  plan: PreparedWrite<unknown>,
) {
  const activity = activityEventRow({
    actor,
    now: input.now,
    issueId:
      input.appliedRecordType === "issue" ? input.appliedRecordId : undefined,
    target: { id: input.appliedRecordId, type: input.appliedRecordType },
    payload: { draftId: draft.id, kind: draft.kind, runId: draft.runId },
    type: "agent_draft.applied",
  })
  const decision = db
    .update(agentDraft)
    .set({
      appliedPayload: input.appliedPayload,
      appliedRecordId: input.appliedRecordId,
      appliedRecordType: input.appliedRecordType,
      decidedAt: input.now,
      decidedByUserId: actor.userId,
      edited: input.edited,
      rejectReason: null,
      status: "applied",
    })
    .where(
      and(
        eq(agentDraft.id, draft.id),
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.runId, draft.runId),
        eq(agentDraft.kind, draft.kind),
        eq(agentDraft.status, "applying"),
        plan.succeeded,
      ),
    )
    .returning()
  // The sync fallback awaits execute(); batch drivers expose the failing
  // statement index instead. Both identify this insert, not an unrelated constraint.
  const decisionEvent = db.insert(activityEvent).values({
    ...activity,
    createdAt: sql`case when changes() = 1 then ${input.now.getTime()} else null end`,
  })
  const executeEvent = decisionEvent.execute.bind(decisionEvent)
  decisionEvent.execute = async () => {
    try {
      return await executeEvent()
    } catch (error) {
      if (isDecisionAssertion(error)) throw new DecisionEventFailure(error)
      throw error
    }
  }
  let domainFailure: { error: unknown } | undefined
  for (const statement of plan.statements) {
    // Only the sync fallback invokes execute(); batch errors carry an index.
    const executable = statement as unknown as { execute(): Promise<unknown> }
    const execute = executable.execute.bind(executable)
    executable.execute = async () => {
      try {
        return await execute()
      } catch (error) {
        domainFailure = { error }
        throw error
      }
    }
  }
  try {
    const results = await runAtomic(db, [
      ...plan.statements,
      decision,
      // No write may separate this VALUES insert from the decision UPDATE.
      decisionEvent,
      db
        .update(agentRun)
        .set({
          reviewStatus: sql`case when exists (select 1 from ${agentDraft} where ${agentDraft.runId} = ${draft.runId} and ${agentDraft.workspaceId} = ${actor.workspaceId} and ${agentDraft.status} in ('pending', 'applying')) then 'pending' else 'reviewed' end`,
        })
        .where(
          and(
            eq(agentRun.id, draft.runId),
            eq(agentRun.workspaceId, actor.workspaceId),
          ),
        ),
    ])
    return (results[plan.statements.length] as DraftRecord[])[0]
  } catch (error) {
    const failedDecisionEvent =
      error instanceof DecisionEventFailure ||
      (error instanceof Error &&
        "statementIndex" in error &&
        error.statementIndex === plan.statements.length + 1)
    if (failedDecisionEvent && isDecisionAssertion(error)) {
      await plan.diagnose()
      throw alreadyDecided()
    }
    const failedDomainStatement =
      (domainFailure !== undefined && domainFailure.error === error) ||
      (error instanceof Error &&
        "statementIndex" in error &&
        typeof error.statementIndex === "number" &&
        error.statementIndex >= 0 &&
        error.statementIndex < plan.statements.length)
    if (failedDomainStatement) return plan.rethrow(error)
    throw error
  }
}

export async function applyDraft(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { draftId: string; edits?: unknown; now?: Date },
) {
  assertAccountableActor(actor)
  assertWorkspaceWrite(actor)
  const [draft] = await db
    .update(agentDraft)
    .set({ status: "applying" })
    .where(
      and(
        eq(agentDraft.id, input.draftId),
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.status, "pending"),
      ),
    )
    .returning()
  if (!draft) {
    // The claim cannot tell a missing draft from a decided one: read it to
    // answer NOT_FOUND for an unknown or foreign id, as rejectDraft does.
    await getDraft(db, input.draftId, actor.workspaceId)
    throw alreadyDecided()
  }

  try {
    // A target that left the workspace (a team moved it) makes the draft
    // undecidable here: refuse with the draft's own NOT_FOUND before any
    // write; the catch below keeps the draft pending for the audit.
    if (
      await draftTargetGone(
        db,
        actor.workspaceId,
        draft.targetType,
        draft.targetId,
      )
    ) {
      throw new NotFoundError("errors.draft.notFound")
    }
    const run = await getRunForDraft(db, draft.runId, actor.workspaceId)
    const payload = parseStoredPayload(draft)
    const edited = applyEdits(
      draft.kind as AgentDraftKind,
      payload,
      input.edits,
    )
    const now = input.now ?? new Date()
    let plan: PreparedWrite<unknown>
    let appliedRecordId: string
    let appliedRecordType: ActivityTargetType

    if (draft.kind === "artifact.create") {
      const createPayload = edited.payload as z.infer<
        typeof artifactCreateSchema
      >
      const source = await skillSource(db, run)
      const created = await prepareArtifactCreate(db, actor, {
        bodyMarkdown: createPayload.bodyMarkdown,
        kind: createPayload.kind,
        links: artifactContextLinks(run),
        now,
        sourceTemplate: source.sourceTemplate,
        status: "draft",
        templateVersion: source.templateVersion,
        title: createPayload.title,
      })
      plan = created
      appliedRecordId = created.id
      appliedRecordType = "artifact"
    } else if (draft.kind === "artifact.update") {
      const updatePayload = edited.payload as z.infer<
        typeof artifactUpdateSchema
      >
      if (draft.baseVersion === null) throw invalidPayload()
      try {
        plan = await prepareArtifactUpdate(db, actor, {
          artifactId: updatePayload.artifactId,
          bodyMarkdown: updatePayload.bodyMarkdown,
          // The stored (server-read at propose) base rides the apply, never
          // a value from the approval edits (CIN-89). A draft stored before
          // the base existed carries `undefined` and is judged against the
          // body its recorded version publishes.
          expectedBodyMarkdownHash: updatePayload.baseMarkdownHash,
          expectedVersion: draft.baseVersion,
          now,
          title: updatePayload.title,
        })
      } catch (error) {
        if (
          error instanceof AppError &&
          error.key === "errors.artifact.versionConflict"
        ) {
          throw new AppError("errors.draft.stale", "CONFLICT", 409)
        }
        throw error
      }
      appliedRecordId = updatePayload.artifactId
      appliedRecordType = "artifact"
    } else if (draft.kind === "issue.create") {
      const issuePayload = edited.payload as z.infer<typeof issueCreateSchema>
      const [targetTeam] = await db
        .select({ id: team.id })
        .from(team)
        .where(
          and(
            eq(team.id, issuePayload.teamId),
            eq(team.workspaceId, actor.workspaceId),
          ),
        )
        .limit(1)
      if (!targetTeam) throw invalidTarget()
      const created = await prepareIssueCreate(db, {
        actor,
        description: issuePayload.description,
        now,
        priority: issuePayload.priority,
        projectId: run.contextType === "project" ? run.contextId : undefined,
        teamId: issuePayload.teamId,
        title: issuePayload.title,
      })
      plan = created
      appliedRecordId = created.id
      appliedRecordType = "issue"
    } else if (draft.kind === "intake.create") {
      const intakePayload = intakeCreateSchema.parse(edited.payload)
      const applied = await applyIntakeDraft(db, {
        actor,
        appliedPayload: draftJson(edited.payload),
        draftId: draft.id,
        edited: edited.edited,
        now,
        payload: intakePayload,
        runId: run.id,
      })
      await updateReviewStatus(db, draft.runId, actor.workspaceId)
      return applied
    } else if (draft.kind === WEEKLY_UPDATE_DRAFT_KIND) {
      const weekly = edited.payload as WeeklyProjectUpdateDraftPayload
      // The decision publishes through the normal update domain. Both the
      // draft target and the run context must agree with the payload: a
      // stored payload aimed at another project never posts there.
      if (
        draft.targetType !== "project" ||
        draft.targetId !== weekly.projectId ||
        run.contextType !== "project" ||
        run.contextId !== weekly.projectId
      ) {
        throw invalidTarget()
      }
      plan = await prepareProjectUpdate(db, actor, {
        body: weekly.body,
        health: weekly.health,
        now,
        projectId: weekly.projectId,
      })
      appliedRecordId = weekly.projectId
      appliedRecordType = "project"
    } else {
      throw invalidPayload()
    }

    return await applyPreparedDecision(
      db,
      actor,
      draft,
      {
        appliedPayload: draftJson(edited.payload),
        appliedRecordId,
        appliedRecordType,
        edited: edited.edited,
        now,
        status: "applied",
      },
      plan,
    )
  } catch (error) {
    await db
      .update(agentDraft)
      .set({ status: "pending" })
      .where(
        and(
          eq(agentDraft.id, draft.id),
          eq(agentDraft.workspaceId, actor.workspaceId),
          eq(agentDraft.status, "applying"),
        ),
      )
    await updateReviewStatus(db, draft.runId, actor.workspaceId)
    if (
      error instanceof AppError &&
      error.key === "errors.artifact.versionConflict"
    ) {
      throw new AppError("errors.draft.stale", "CONFLICT", 409)
    }
    throw error
  }
}

export async function rejectDraft(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { draftId: string; now?: Date; reason?: string },
) {
  assertAccountableActor(actor)
  assertWorkspaceWrite(actor)
  const draft = await getDraft(db, input.draftId, actor.workspaceId)
  if (draft.status !== "pending") throw alreadyDecided()
  const reason =
    input.reason === undefined
      ? null
      : (() => {
          const safe = redactForAudit(input.reason)
          return truncateForAudit(
            typeof safe === "string" ? safe : "",
            MAX_REJECT_REASON_LENGTH,
          )
        })()
  return recordDecision(db, actor, draft, {
    now: input.now ?? new Date(),
    rejectReason: reason,
    status: "rejected",
  })
}

export async function rejectAgentRun(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { now?: Date; reason?: string; runId: string },
) {
  assertAccountableActor(actor)
  assertWorkspaceWrite(actor)
  const run = await getRunForDraft(db, input.runId, actor.workspaceId)
  const pending = await db
    .select()
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.runId, run.id),
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.status, "pending"),
      ),
    )
  const now = input.now ?? new Date()
  const safeReason =
    input.reason === undefined
      ? null
      : (() => {
          const safe = redactForAudit(input.reason)
          return truncateForAudit(
            typeof safe === "string" ? safe : "",
            MAX_REJECT_REASON_LENGTH,
          )
        })()
  const statements = pending.flatMap<AtomicStatement>((draft) => {
    const target = rejectedTarget(draft, actor.workspaceId)
    const activity = activityEventRow({
      actor,
      issueId: target.type === "issue" ? target.id : undefined,
      now,
      payload: { draftId: draft.id, kind: draft.kind, runId: run.id },
      target,
      type: "agent_draft.rejected",
    })
    return [
      db
        .update(agentDraft)
        .set({
          decidedAt: now,
          decidedByUserId: actor.userId,
          rejectReason: safeReason,
          status: "rejected",
        })
        .where(
          and(
            eq(agentDraft.id, draft.id),
            eq(agentDraft.workspaceId, actor.workspaceId),
            eq(agentDraft.status, "pending"),
          ),
        ),
      insertWhen(
        db,
        activityEvent,
        activity,
        agentDraft,
        sql`${agentDraft.id} = ${draft.id} and ${agentDraft.workspaceId} = ${actor.workspaceId} and ${agentDraft.status} = 'rejected'`,
      ),
    ]
  })
  if (statements.length > 0) {
    const firstStatement = statements.shift()
    if (firstStatement) {
      const batch: [AtomicStatement, ...AtomicStatement[]] = [
        firstStatement,
        ...statements,
      ]
      await runAtomic(db, batch)
    }
  }
  await updateReviewStatus(db, run.id, actor.workspaceId)
  return getRunForDraft(db, run.id, actor.workspaceId)
}
