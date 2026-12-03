import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { defaultInitiativeStatus } from "@/lib/initiative-fields"
import {
  INTAKE_CLARIFICATION_TEXT_MAX,
  INTAKE_DECLINE_REASON_MAX,
  INTAKE_MARKDOWN_MAX,
  INTAKE_TITLE_MAX,
  type IntakeOrigin,
  type IntakePromotionTargetType,
  type IntakeStatus,
} from "@/lib/intake-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  initiative,
  intake,
  intakeClarification,
  intakeClarificationResponse,
  intakePromotion,
  issue,
  milestone,
  project,
  team,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import {
  assertInitiativeOwnerInWorkspace,
  normalizeInitiativeDescription,
  normalizeInitiativeName,
} from "./initiative"
import { normalizeIssueDescription, normalizeIssueTitle } from "./issue"
import {
  normalizeMilestoneDescription,
  normalizeMilestoneName,
} from "./milestone"
import { directedNotificationFanOut, fanOutEvent } from "./notification"
import { normalizeProjectDescription, normalizeProjectName } from "./project"
import { assertProjectLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

export type IntakeRecord = typeof intake.$inferSelect

export type IntakePromotionDetail = typeof intakePromotion.$inferSelect & {
  navigationPath: string | null
}

export type IntakeClarification = {
  id: string
  question: string
  requestedAt: Date
  requestedByUserId: string | null
  response: string | null
  respondedAt: Date | null
  respondedByUserId: string | null
}

export type IntakeDetail = IntakeRecord & {
  agentSource: { draftId: string; runId: string } | null
  // The actor that captured the intake, read from the intake.created
  // activity event: a direct capture by a keyed API-key agent keeps
  // origin `human` (the 0023 CHECK) and is only visible here. Legacy rows
  // without the event fall back to origin.
  capturedBy: { kind: IntakeOrigin }
  clarifications: IntakeClarification[]
  promotion: IntakePromotionDetail | null
  snoozeExpired: boolean
}

export interface PromoteIntakeInput {
  actor: WorkspaceActor
  description?: string
  intakeId: string
  name?: string
  now?: Date
  projectId?: string
  title?: string
  targetType: IntakePromotionTargetType
}

export interface IntakePromotionResult {
  navigationPath: string
  targetId: string
  targetType: IntakePromotionTargetType
}

export type IntakeListItem = IntakeRecord & { snoozeExpired: boolean }

export interface CreateIntakeInput {
  actor: WorkspaceActor
  context?: string
  expectedOutcome?: string
  now?: Date
  teamId: string
  title: string
}

export interface ApplyIntakeDraftInput {
  actor: WorkspaceActor
  appliedPayload: string
  draftId: string
  edited: boolean
  now?: Date
  payload: {
    context?: string
    expectedOutcome?: string
    teamId: string
    title: string
  }
  runId: string
}

export interface GetIntakeInput {
  actor: WorkspaceActor
  intakeId: string
  now?: Date
}

export interface ListIntakesInput {
  actor: WorkspaceActor
  now?: Date
  teamId: string
}

type TransitionClaim = {
  claimed: SQL
  eventId: string
  where: SQL
  write: AtomicStatement
}

function intakeConflict() {
  return new ConflictError()
}

function normalizeTitle(value: string) {
  const title = value.trim()
  if (!title) throw new ValidationError("errors.issue.titleRequired")
  if (title.length > INTAKE_TITLE_MAX) {
    throw new ValidationError("errors.issue.titleTooLong")
  }
  return title
}

function normalizeCreateFields(input: {
  context?: string
  expectedOutcome?: string
  title: string
}) {
  return {
    context: validateMarkdown(input.context ?? ""),
    expectedOutcome: validateMarkdown(input.expectedOutcome ?? ""),
    title: normalizeTitle(input.title),
  }
}

async function assertTeamInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  teamId: string,
) {
  const [teamRow] = await db
    .select({ id: team.id })
    .from(team)
    .where(and(eq(team.id, teamId), eq(team.workspaceId, actor.workspaceId)))
    .limit(1)
  if (!teamRow) throw new NotFoundError("errors.common.notFound")
}

function validateMarkdown(value: string) {
  if (value.length > INTAKE_MARKDOWN_MAX) {
    throw new ValidationError("errors.intake.textTooLong")
  }
  return value
}

function requiredDecisionText(value: string, maxLength: number) {
  const normalized = value.trim()
  if (!normalized) throw new ValidationError("errors.intake.inputRequired")
  if (normalized.length > maxLength) {
    throw new ValidationError("errors.intake.textTooLong")
  }
  return normalized
}

function promotionDescription(current: IntakeRecord, override?: string) {
  return (
    override ??
    [current.context, current.expectedOutcome].filter(Boolean).join("\n\n")
  )
}

function snoozeDate(value: Date, now: Date) {
  const time = value.getTime()
  if (!Number.isFinite(time) || time <= now.getTime()) {
    throw new ValidationError("errors.intake.snoozeMustBeFuture")
  }
  return value
}

function assertStatus(record: IntakeRecord, expected: readonly IntakeStatus[]) {
  if (!expected.includes(record.status)) throw intakeConflict()
}

function snoozeExpired(record: IntakeRecord, now: Date) {
  return (
    record.status === "snoozed" &&
    record.snoozedUntil !== null &&
    record.snoozedUntil.getTime() <= now.getTime()
  )
}

async function loadIntakeInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  intakeId: string,
) {
  const [row] = await db
    .select()
    .from(intake)
    .where(
      and(eq(intake.id, intakeId), eq(intake.workspaceId, actor.workspaceId)),
    )
    .limit(1)
  if (!row) throw new NotFoundError("errors.common.notFound")
  return row
}

function claimTransition(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    extraGuard?: SQL
    /**
     * Internal ids added to the event payload beyond the status pair (the
     * clarification under `requestIntakeClarification`). Keys not in the
     * public projection (`activity-payload.ts`) stay server-side: they pin
     * the notice to the exact occurrence it announces (CIN-140).
     */
    extraPayload?: Record<string, string>
    from: IntakeStatus
    intakeId: string
    now: Date
    to: IntakeStatus
    type: string
  },
): TransitionClaim {
  const recordGuard = and(
    eq(intake.id, input.intakeId),
    eq(intake.workspaceId, input.actor.workspaceId),
    eq(intake.status, input.from),
    input.extraGuard,
  ) as SQL
  const eventId = generateId()
  const event = {
    actorCredentialId: input.actor.credentialId ?? null,
    actorKind: input.actor.kind,
    actorUserId: input.actor.userId,
    createdAt: input.now,
    id: eventId,
    issueId: null,
    payload: JSON.stringify({
      from: input.from,
      to: input.to,
      ...input.extraPayload,
    }),
    targetId: input.intakeId,
    targetType: "intake",
    type: input.type,
    workspaceId: input.actor.workspaceId,
  }
  return {
    claimed: exists(
      db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.id, eventId)),
    ),
    eventId,
    where: recordGuard,
    write: insertWhen(db, activityEvent, event, intake, recordGuard),
  }
}

async function transitionIntake(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    extraGuard?: SQL
    intakeId: string
    now?: Date
    from: readonly IntakeStatus[]
    set: Partial<typeof intake.$inferInsert>
    to: IntakeStatus
    type: string
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, input.from)
  const now = input.now ?? new Date()
  const claim = claimTransition(db, {
    actor,
    extraGuard: input.extraGuard,
    from: current.status,
    intakeId: current.id,
    now,
    to: input.to,
    type: input.type,
  })
  const [, updated] = await runAtomic(db, [
    claim.write,
    db
      .update(intake)
      .set({ ...input.set, updatedAt: now })
      .where(and(claim.where, claim.claimed))
      .returning({ id: intake.id }),
  ])
  if (updated.length !== 1) throw intakeConflict()
  return getIntake(db, { actor, intakeId: current.id, now })
}

export async function createIntake(
  db: AppDatabase,
  input: CreateIntakeInput,
): Promise<IntakeDetail> {
  assertAccountableActor(input.actor)
  const actor = assertWorkspaceWrite(input.actor)
  await assertTeamInWorkspace(db, actor, input.teamId)

  const { context, expectedOutcome, title } = normalizeCreateFields(input)
  const now = input.now ?? new Date()
  const id = generateId()
  const eventId = generateId()

  await runAtomic(db, [
    db.insert(intake).values({
      context,
      createdAt: now,
      createdByUserId: actor.userId,
      expectedOutcome,
      id,
      // Provenance, not executor: a direct capture is always `human`-origin
      // (the 0023 CHECK ties `ai_agent` to a sourceAgentDraftId, which only
      // applyIntakeDraft sets). The acting API-key agent is audited on the
      // activity event via actorKind / actorCredentialId.
      origin: "human",
      sourceAgentDraftId: null,
      status: "open",
      teamId: input.teamId,
      title,
      updatedAt: now,
      workspaceId: actor.workspaceId,
    }),
    db.insert(activityEvent).values({
      actorCredentialId: actor.credentialId ?? null,
      actorKind: actor.kind,
      actorUserId: actor.userId,
      createdAt: now,
      id: eventId,
      issueId: null,
      payload: JSON.stringify({ status: "open", teamId: input.teamId }),
      targetId: id,
      targetType: "intake",
      type: "intake.created",
      workspaceId: actor.workspaceId,
    }),
  ])

  return {
    context,
    createdAt: now,
    createdByUserId: actor.userId,
    declineReason: null,
    duplicateOfIntakeId: null,
    expectedOutcome,
    id,
    origin: "human",
    sourceAgentDraftId: null,
    snoozedUntil: null,
    status: "open",
    teamId: input.teamId,
    title,
    updatedAt: now,
    workspaceId: actor.workspaceId,
    agentSource: null,
    // The caller just wrote the intake.created event with actorKind
    // actor.kind, so the capture kind is known without re-reading it.
    capturedBy: { kind: actor.kind === "ai_agent" ? "ai_agent" : "human" },
    clarifications: [],
    promotion: null,
    snoozeExpired: false,
  }
}

/**
 * Intake draft application is a separate transaction path because its record,
 * creation event, draft decision and decision event must commit together.
 */
export async function applyIntakeDraft(
  db: AppDatabase,
  input: ApplyIntakeDraftInput,
) {
  assertAccountableActor(input.actor)
  const actor = assertWorkspaceWrite(input.actor)
  const { context, expectedOutcome, title } = normalizeCreateFields(
    input.payload,
  )
  await assertTeamInWorkspace(db, actor, input.payload.teamId)

  const [draft] = await db
    .select()
    .from(agentDraft)
    .where(
      and(
        eq(agentDraft.id, input.draftId),
        eq(agentDraft.kind, "intake.create"),
        eq(agentDraft.runId, input.runId),
        eq(agentDraft.status, "applying"),
        eq(agentDraft.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  if (!draft) throw new AppError("errors.draft.alreadyDecided", "CONFLICT", 409)
  const [run] = await db
    .select({ id: agentRun.id })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.id, draft.runId),
        eq(agentRun.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  if (!run) throw new NotFoundError("errors.agentRun.notFound")

  const now = input.now ?? new Date()
  const intakeId = generateId()
  const intakeEvent = {
    actorCredentialId: actor.credentialId ?? null,
    actorKind: actor.kind,
    actorUserId: actor.userId,
    createdAt: now,
    id: generateId(),
    issueId: null,
    payload: JSON.stringify({
      origin: "ai_agent",
      sourceAgentDraftId: draft.id,
      status: "open",
      teamId: input.payload.teamId,
    }),
    targetId: intakeId,
    targetType: "intake",
    type: "intake.created",
    workspaceId: actor.workspaceId,
  }
  const decisionEvent = {
    actorCredentialId: actor.credentialId ?? null,
    actorKind: actor.kind,
    actorUserId: actor.userId,
    createdAt: now,
    id: generateId(),
    issueId: null,
    payload: JSON.stringify({
      draftId: draft.id,
      kind: draft.kind,
      runId: draft.runId,
    }),
    targetId: intakeId,
    targetType: "intake",
    type: "agent_draft.applied",
    workspaceId: actor.workspaceId,
  }
  const decisionGuard = sql`
    ${agentDraft.id} = ${draft.id}
    and ${agentDraft.appliedRecordId} = ${intakeId}
    and ${agentDraft.appliedRecordType} = 'intake'
    and ${agentDraft.status} = 'applied'
    and ${agentDraft.workspaceId} = ${actor.workspaceId}
  `
  const [createdRows, , appliedRows] = await runAtomic(db, [
    db
      .insert(intake)
      .values({
        context,
        createdAt: now,
        createdByUserId: actor.userId,
        expectedOutcome,
        id: intakeId,
        origin: "ai_agent",
        sourceAgentDraftId: draft.id,
        status: "open",
        teamId: input.payload.teamId,
        title,
        updatedAt: now,
        workspaceId: actor.workspaceId,
      })
      .returning(),
    db.insert(activityEvent).values(intakeEvent),
    db
      .update(agentDraft)
      .set({
        appliedPayload: input.appliedPayload,
        appliedRecordId: intakeId,
        appliedRecordType: "intake",
        decidedAt: now,
        decidedByUserId: actor.userId,
        edited: input.edited,
        rejectReason: null,
        status: "applied",
      })
      .where(
        and(
          eq(agentDraft.id, draft.id),
          eq(agentDraft.kind, "intake.create"),
          eq(agentDraft.runId, run.id),
          eq(agentDraft.status, "applying"),
          eq(agentDraft.workspaceId, actor.workspaceId),
        ),
      )
      .returning(),
    insertWhen(db, activityEvent, decisionEvent, agentDraft, decisionGuard),
  ])
  if (!createdRows[0] || !appliedRows[0]) throw intakeConflict()
  return appliedRows[0]
}

export async function listIntakes(
  db: AppDatabase,
  input: ListIntakesInput,
): Promise<IntakeListItem[]> {
  const now = input.now ?? new Date()
  const rows = await db
    .select()
    .from(intake)
    .where(
      and(
        eq(intake.workspaceId, input.actor.workspaceId),
        eq(intake.teamId, input.teamId),
      ),
    )
    .orderBy(desc(intake.createdAt), desc(intake.id))
  return rows.map((row) => ({ ...row, snoozeExpired: snoozeExpired(row, now) }))
}

export async function getIntake(
  db: AppDatabase,
  input: GetIntakeInput,
): Promise<IntakeDetail> {
  const actor = input.actor
  const now = input.now ?? new Date()
  const row = await loadIntakeInWorkspace(db, actor, input.intakeId)
  let agentSource: IntakeDetail["agentSource"] = null
  if (row.sourceAgentDraftId) {
    const [source] = await db
      .select({ draftId: agentDraft.id, runId: agentDraft.runId })
      .from(agentDraft)
      .innerJoin(
        agentRun,
        and(
          eq(agentRun.id, agentDraft.runId),
          eq(agentRun.workspaceId, actor.workspaceId),
        ),
      )
      .where(
        and(
          eq(agentDraft.id, row.sourceAgentDraftId),
          eq(agentDraft.kind, "intake.create"),
          eq(agentDraft.appliedRecordId, row.id),
          eq(agentDraft.appliedRecordType, "intake"),
          eq(agentDraft.status, "applied"),
          eq(agentDraft.workspaceId, actor.workspaceId),
        ),
      )
      .limit(1)
    if (!source) throw new NotFoundError("errors.common.notFound")
    agentSource = source
  } else if (row.origin === "ai_agent") {
    throw new NotFoundError("errors.common.notFound")
  }
  // The capturing actor from the intake.created event: a direct capture by
  // a keyed API-key agent keeps origin `human` (the 0023 CHECK), so the
  // agent authorship is only visible in the activity data. Rows without
  // the event (legacy) fall back to origin.
  const [capture] = await db
    .select({ actorKind: activityEvent.actorKind })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.targetId, row.id),
        eq(activityEvent.targetType, "intake"),
        eq(activityEvent.type, "intake.created"),
        eq(activityEvent.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(asc(activityEvent.createdAt), asc(activityEvent.id))
    .limit(1)
  const capturedBy: { kind: IntakeOrigin } = capture
    ? { kind: capture.actorKind === "ai_agent" ? "ai_agent" : "human" }
    : { kind: row.origin }
  const clarifications = await db
    .select({
      id: intakeClarification.id,
      question: intakeClarification.question,
      requestedAt: intakeClarification.createdAt,
      requestedByUserId: intakeClarification.createdByUserId,
      response: intakeClarificationResponse.response,
      respondedAt: intakeClarificationResponse.createdAt,
      respondedByUserId: intakeClarificationResponse.createdByUserId,
    })
    .from(intakeClarification)
    .leftJoin(
      intakeClarificationResponse,
      eq(intakeClarificationResponse.clarificationId, intakeClarification.id),
    )
    .where(
      and(
        eq(intakeClarification.intakeId, row.id),
        eq(intakeClarification.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(intakeClarification.createdAt, intakeClarification.id)
  const [promotion] = await db
    .select()
    .from(intakePromotion)
    .where(
      and(
        eq(intakePromotion.intakeId, row.id),
        eq(intakePromotion.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  let promotionDetail: IntakePromotionDetail | null = null
  if (promotion) {
    if (promotion.targetType === "milestone") {
      const [milestoneTarget] = await db
        .select({ projectId: project.id })
        .from(milestone)
        .innerJoin(
          project,
          and(
            eq(project.id, milestone.projectId),
            eq(project.workspaceId, milestone.workspaceId),
            isNull(project.deletedAt),
          ),
        )
        .where(
          and(
            eq(milestone.id, promotion.targetId),
            eq(milestone.workspaceId, actor.workspaceId),
          ),
        )
        .limit(1)
      promotionDetail = {
        ...promotion,
        navigationPath: milestoneTarget
          ? `/projects/${milestoneTarget.projectId}`
          : null,
      }
    } else {
      const section =
        promotion.targetType === "initiative"
          ? "initiatives"
          : promotion.targetType === "project"
            ? "projects"
            : "issues"
      const target =
        promotion.targetType === "project"
          ? await db.query.project.findFirst({
              columns: { id: true },
              where: and(
                eq(project.id, promotion.targetId),
                eq(project.workspaceId, actor.workspaceId),
                isNull(project.deletedAt),
              ),
            })
          : true
      promotionDetail = {
        ...promotion,
        navigationPath: target ? `/${section}/${promotion.targetId}` : null,
      }
    }
  }
  return {
    ...row,
    agentSource,
    capturedBy,
    clarifications,
    promotion: promotionDetail,
    snoozeExpired: snoozeExpired(row, now),
  }
}

/** Initiative, project and milestone names hold at most 80 characters. */
const PROMOTED_NAME_MAX = 80
const PROMOTED_NAME_WORD_WINDOW = 20

/**
 * An intake title holds up to INTAKE_TITLE_MAX characters, so the default
 * name is cut to PROMOTED_NAME_MAX: at the last space within the final
 * PROMOTED_NAME_WORD_WINDOW characters when there is one, ending in "…".
 */
function defaultPromotedName(title: string) {
  const trimmed = title.trim()
  if (trimmed.length <= PROMOTED_NAME_MAX) return trimmed
  const head = trimmed.slice(0, PROMOTED_NAME_MAX)
  const space = head.search(/\s\S*$/)
  let cut =
    space >= PROMOTED_NAME_MAX - PROMOTED_NAME_WORD_WINDOW
      ? head.slice(0, space).trimEnd()
      : trimmed.slice(0, PROMOTED_NAME_MAX - 1)
  // Never leave half of a surrogate pair before the ellipsis.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return `${cut}…`
}

export async function promoteIntake(
  db: AppDatabase,
  input: PromoteIntakeInput,
): Promise<IntakePromotionResult> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["open"])
  const now = input.now ?? new Date()
  const targetId = generateId()
  const openGuard = and(
    eq(intake.id, current.id),
    eq(intake.workspaceId, actor.workspaceId),
    eq(intake.status, "open"),
  ) as SQL
  const promotionGuard = and(
    openGuard,
    not(
      exists(
        db
          .select({ id: intakePromotion.intakeId })
          .from(intakePromotion)
          .where(eq(intakePromotion.intakeId, intake.id)),
      ),
    ),
  ) as SQL
  const statements: AtomicStatement[] = []
  let targetGuard: SQL

  if (input.targetType === "initiative") {
    const name = normalizeInitiativeName(
      input.name ?? defaultPromotedName(current.title),
    )
    const description = normalizeInitiativeDescription(
      promotionDescription(current, input.description),
    )
    await assertInitiativeOwnerInWorkspace(db, actor.workspaceId, actor.userId)
    statements.push(
      insertWhen(
        db,
        initiative,
        {
          createdAt: now,
          description,
          health: "none",
          id: targetId,
          lastUpdateAt: null,
          name,
          ownerUserId: actor.userId,
          priority: "none",
          status: defaultInitiativeStatus,
          targetDate: null,
          updatedAt: now,
          workspaceId: actor.workspaceId,
        },
        intake,
        promotionGuard,
      ),
    )
    targetGuard = exists(
      db
        .select({ id: initiative.id })
        .from(initiative)
        .where(
          and(
            eq(initiative.id, targetId),
            eq(initiative.workspaceId, actor.workspaceId),
          ),
        ),
    )
  } else if (input.targetType === "project") {
    const name = normalizeProjectName(
      input.name ?? defaultPromotedName(current.title),
    )
    const description = normalizeProjectDescription(
      promotionDescription(current, input.description),
    )
    statements.push(
      insertWhen(
        db,
        project,
        {
          archivedAt: null,
          deletedAt: null,
          deletedByUserId: null,
          createdAt: now,
          description,
          health: "none",
          id: targetId,
          lastUpdateAt: null,
          leadUserId: null,
          name,
          primaryTeamId: current.teamId,
          priority: "none",
          startDate: null,
          status: "planned",
          targetDate: null,
          updatedAt: now,
          workspaceId: actor.workspaceId,
        },
        intake,
        promotionGuard,
      ),
    )
    targetGuard = exists(
      db
        .select({ id: project.id })
        .from(project)
        .where(
          and(
            eq(project.id, targetId),
            eq(project.workspaceId, actor.workspaceId),
            isNull(project.deletedAt),
            eq(project.primaryTeamId, current.teamId),
          ),
        ),
    )
  } else if (input.targetType === "milestone") {
    if (!input.projectId) {
      throw new ValidationError("errors.milestone.projectRequired")
    }
    const name = normalizeMilestoneName(
      input.name ?? defaultPromotedName(current.title),
    )
    await assertProjectLive(db, actor, input.projectId)
    // Answers NOT_FOUND for an unknown or foreign project; the batch keeps
    // its own project guard for a project removed after this read.
    const [parent] = await db
      .select({ id: project.id })
      .from(project)
      .where(
        and(
          eq(project.id, input.projectId),
          eq(project.workspaceId, actor.workspaceId),
          isNull(project.deletedAt),
        ),
      )
      .limit(1)
    if (!parent) throw new NotFoundError("errors.project.notFound")
    const description = normalizeMilestoneDescription(
      promotionDescription(current, input.description),
    )
    const projectGuard = exists(
      db
        .select({ id: project.id })
        .from(project)
        .where(
          and(
            eq(project.id, input.projectId),
            eq(project.workspaceId, actor.workspaceId),
            isNull(project.deletedAt),
          ),
        ),
    )
    const milestoneSourceGuard = and(promotionGuard, projectGuard) as SQL
    statements.push(
      insertWhen(
        db,
        milestone,
        {
          completedAt: null,
          createdAt: now,
          description,
          id: targetId,
          name,
          position: sql`(select coalesce(max(${milestone.position}), -1) + 1 from ${milestone} where ${milestone.projectId} = ${input.projectId} and ${milestone.workspaceId} = ${actor.workspaceId})`,
          projectId: input.projectId,
          targetDate: null,
          updatedAt: now,
          workspaceId: actor.workspaceId,
        },
        intake,
        milestoneSourceGuard,
      ),
    )
    targetGuard = exists(
      db
        .select({ id: milestone.id })
        .from(milestone)
        .where(
          and(
            eq(milestone.id, targetId),
            eq(milestone.workspaceId, actor.workspaceId),
            eq(milestone.projectId, input.projectId),
          ),
        ),
    )
  } else {
    const title = normalizeIssueTitle(input.title ?? current.title)
    const description = normalizeIssueDescription(
      promotionDescription(current, input.description),
    )
    statements.push(
      db
        .update(team)
        .set({ issueSequence: sql`${team.issueSequence} + 1`, updatedAt: now })
        .where(
          and(
            eq(team.id, current.teamId),
            eq(team.workspaceId, actor.workspaceId),
            exists(
              db.select({ id: intake.id }).from(intake).where(promotionGuard),
            ),
          ),
        ),
      insertWhen(
        db,
        issue,
        {
          archivedAt: null,
          assigneeUserId: null,
          createdAt: now,
          createdByUserId: actor.userId,
          cycleId: null,
          deletedAt: null,
          deletedByUserId: null,
          description,
          dueDate: null,
          estimate: null,
          id: targetId,
          key: sql`${team.key} || '-' || ${team.issueSequence}`,
          kind: "task",
          milestoneId: null,
          number: team.issueSequence,
          parentId: null,
          projectId: null,
          priority: "none",
          status: "todo",
          teamId: current.teamId,
          title,
          updatedAt: now,
          workspaceId: actor.workspaceId,
        },
        team,
        and(
          eq(team.id, current.teamId),
          eq(team.workspaceId, actor.workspaceId),
          exists(
            db.select({ id: intake.id }).from(intake).where(promotionGuard),
          ),
        ) as SQL,
      ),
    )
    targetGuard = exists(
      db
        .select({ id: issue.id })
        .from(issue)
        .where(
          and(
            eq(issue.id, targetId),
            eq(issue.workspaceId, actor.workspaceId),
            eq(issue.teamId, current.teamId),
          ),
        ),
    )
  }

  const linkGuard = and(promotionGuard, targetGuard) as SQL
  const eventId = generateId()
  statements.push(
    insertWhen(
      db,
      intakePromotion,
      {
        createdAt: now,
        intakeId: current.id,
        targetId,
        targetType: input.targetType,
        workspaceId: actor.workspaceId,
      },
      intake,
      linkGuard,
    ),
    insertWhen(
      db,
      activityEvent,
      {
        actorCredentialId: actor.credentialId ?? null,
        actorKind: actor.kind,
        actorUserId: actor.userId,
        createdAt: now,
        id: eventId,
        issueId: null,
        payload: JSON.stringify({ targetId, targetType: input.targetType }),
        targetId: current.id,
        targetType: "intake",
        type: "intake.promoted",
        workspaceId: actor.workspaceId,
      },
      intake,
      and(
        openGuard,
        exists(
          db
            .select({ id: intakePromotion.intakeId })
            .from(intakePromotion)
            .where(
              and(
                eq(intakePromotion.intakeId, current.id),
                eq(intakePromotion.targetId, targetId),
                eq(intakePromotion.targetType, input.targetType),
              ),
            ),
        ),
      ) as SQL,
    ),
    db
      .update(intake)
      .set({ status: "promoted", updatedAt: now })
      .where(
        and(
          openGuard,
          exists(
            db
              .select({ id: activityEvent.id })
              .from(activityEvent)
              .where(eq(activityEvent.id, eventId)),
          ),
        ),
      )
      .returning({ id: intake.id }),
  )
  const results = await runAtomic(db, statements)
  const statusWrite = results.at(-1)
  if (!Array.isArray(statusWrite) || statusWrite.length !== 1) {
    if (input.targetType === "milestone" && input.projectId) {
      try {
        await assertProjectLive(db, actor, input.projectId)
      } catch (error) {
        // A vanished parent keeps the existing conflict; a trashed one names the refusal.
        if (!(error instanceof NotFoundError)) throw error
      }
    }
    throw intakeConflict()
  }
  return {
    navigationPath:
      input.targetType === "milestone"
        ? `/projects/${input.projectId}`
        : `/${input.targetType === "initiative" ? "initiatives" : input.targetType === "project" ? "projects" : "issues"}/${targetId}`,
    targetId,
    targetType: input.targetType,
  }
}

export async function requestIntakeClarification(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    intakeId: string
    now?: Date
    question: string
  },
): Promise<IntakeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["open"])
  const question = requiredDecisionText(
    input.question,
    INTAKE_CLARIFICATION_TEXT_MAX,
  )
  const now = input.now ?? new Date()
  const clarificationId = generateId()
  const claim = claimTransition(db, {
    actor,
    // The notice is pinned to this question (CIN-140): a later question on
    // the same intake cannot revive the old delivery, and the consumer
    // checks this occurrence (unanswered, latest) before sending. Internal
    // key: the public payload projection never carries it out.
    extraPayload: { clarificationId },
    from: "open",
    intakeId: current.id,
    now,
    to: "needs_info",
    type: "intake.clarification_requested",
  })
  const clarificationWritten = insertWhen(
    db,
    intakeClarification,
    {
      createdAt: now,
      createdByUserId: actor.userId,
      id: clarificationId,
      intakeId: current.id,
      question,
      workspaceId: actor.workspaceId,
    },
    intake,
    and(claim.where, claim.claimed) as SQL,
  ).returning({ id: intakeClarification.id })
  const clarificationExists = exists(
    db
      .select({ id: intakeClarification.id })
      .from(intakeClarification)
      .where(
        and(
          eq(intakeClarification.id, clarificationId),
          eq(intakeClarification.intakeId, current.id),
          eq(intakeClarification.workspaceId, actor.workspaceId),
        ),
      ),
  )
  const [, , updated] = await runAtomic(db, [
    claim.write,
    clarificationWritten,
    db
      .update(intake)
      .set({ status: "needs_info", updatedAt: now })
      .where(and(claim.where, claim.claimed, clarificationExists))
      .returning({ id: intake.id }),
    // The creator hears about the question (CIN-133), while the intake is
    // still theirs to answer. Correlated on the event's intake, read inside
    // the batch: a lost claim notifies nobody, and a creator who is no
    // longer a member (or who silenced `intake_clarification`) gets no row.
    // Answering, promoting, declining or deleting moves the intake out of
    // `needs_info` — the queue drops it then; a new question claims again
    // with a fresh event and re-notifies.
    ...directedNotificationFanOut(db, {
      events: eq(fanOutEvent.id, claim.eventId),
      now,
      recipients: sql`select i.createdByUserId from ${intake} as i
        where i.id = ${fanOutEvent.targetId}
          and i.workspaceId = ${fanOutEvent.workspaceId}
          and i.createdByUserId is not null`,
      workspaceId: actor.workspaceId,
    }).statements,
  ])
  if (updated.length !== 1) throw intakeConflict()
  return getIntake(db, { actor, intakeId: current.id, now })
}

export async function respondToIntakeClarification(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    clarificationId: string
    intakeId: string
    now?: Date
    response: string
  },
): Promise<IntakeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["needs_info"])
  const response = requiredDecisionText(
    input.response,
    INTAKE_CLARIFICATION_TEXT_MAX,
  )

  const [question] = await db
    .select({
      createdAt: intakeClarification.createdAt,
      id: intakeClarification.id,
    })
    .from(intakeClarification)
    .where(
      and(
        eq(intakeClarification.id, input.clarificationId),
        eq(intakeClarification.intakeId, current.id),
        eq(intakeClarification.workspaceId, actor.workspaceId),
      ),
    )
    .limit(1)
  if (!question) throw new NotFoundError("errors.common.notFound")

  const [latest] = await db
    .select({
      id: intakeClarification.id,
      responseId: intakeClarificationResponse.id,
    })
    .from(intakeClarification)
    .leftJoin(
      intakeClarificationResponse,
      eq(intakeClarificationResponse.clarificationId, intakeClarification.id),
    )
    .where(
      and(
        eq(intakeClarification.intakeId, current.id),
        eq(intakeClarification.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(desc(intakeClarification.createdAt), desc(intakeClarification.id))
    .limit(1)
  if (!latest || latest.id !== question.id || latest.responseId !== null) {
    throw intakeConflict()
  }

  const now = input.now ?? new Date()
  const newerQuestion = alias(intakeClarification, "newer_intake_clarification")
  const claim = claimTransition(db, {
    actor,
    extraGuard: and(
      exists(
        db
          .select({ id: intakeClarification.id })
          .from(intakeClarification)
          .where(
            and(
              eq(intakeClarification.id, question.id),
              eq(intakeClarification.intakeId, current.id),
              eq(intakeClarification.workspaceId, actor.workspaceId),
            ),
          ),
      ),
      not(
        exists(
          db
            .select({ id: intakeClarificationResponse.id })
            .from(intakeClarificationResponse)
            .where(
              eq(intakeClarificationResponse.clarificationId, question.id),
            ),
        ),
      ),
      not(
        exists(
          db
            .select({ id: newerQuestion.id })
            .from(newerQuestion)
            .where(
              and(
                eq(newerQuestion.intakeId, current.id),
                eq(newerQuestion.workspaceId, actor.workspaceId),
                or(
                  gt(newerQuestion.createdAt, question.createdAt),
                  and(
                    eq(newerQuestion.createdAt, question.createdAt),
                    gt(newerQuestion.id, question.id),
                  ),
                ),
              ),
            ),
        ),
      ),
    ),
    from: "needs_info",
    intakeId: current.id,
    now,
    to: "open",
    type: "intake.clarification_answered",
  })
  const responseId = generateId()
  const responseWritten = insertWhen(
    db,
    intakeClarificationResponse,
    {
      clarificationId: question.id,
      createdAt: now,
      createdByUserId: actor.userId,
      id: responseId,
      response,
    },
    intake,
    and(claim.where, claim.claimed) as SQL,
  ).returning({ id: intakeClarificationResponse.id })
  const responseExists = exists(
    db
      .select({ id: intakeClarificationResponse.id })
      .from(intakeClarificationResponse)
      .where(
        and(
          eq(intakeClarificationResponse.id, responseId),
          eq(intakeClarificationResponse.clarificationId, question.id),
        ),
      ),
  )
  const [, , updated] = await runAtomic(db, [
    claim.write,
    responseWritten,
    db
      .update(intake)
      .set({ status: "open", updatedAt: now })
      .where(
        and(
          eq(intake.id, current.id),
          eq(intake.workspaceId, actor.workspaceId),
          eq(intake.status, "needs_info"),
          claim.claimed,
          responseExists,
        ),
      )
      .returning({ id: intake.id }),
  ])
  if (updated.length !== 1) throw intakeConflict()
  return getIntake(db, { actor, intakeId: current.id, now })
}

export async function snoozeIntake(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    intakeId: string
    now?: Date
    snoozedUntil: Date
  },
): Promise<IntakeDetail> {
  const now = input.now ?? new Date()
  const snoozedUntil = snoozeDate(input.snoozedUntil, now)
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["open"])
  return transitionIntake(db, {
    actor,
    from: ["open"],
    intakeId: current.id,
    now,
    set: { snoozedUntil, status: "snoozed" },
    to: "snoozed",
    type: "intake.snoozed",
  })
}

export async function resumeIntake(
  db: AppDatabase,
  input: { actor: WorkspaceActor; intakeId: string; now?: Date },
): Promise<IntakeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["snoozed"])
  return transitionIntake(db, {
    actor,
    from: ["snoozed"],
    intakeId: current.id,
    now: input.now,
    set: { snoozedUntil: null, status: "open" },
    to: "open",
    type: "intake.resumed",
  })
}

export async function declineIntake(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    intakeId: string
    now?: Date
    reason: string
  },
): Promise<IntakeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const reason = requiredDecisionText(input.reason, INTAKE_DECLINE_REASON_MAX)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["open", "needs_info"])
  return transitionIntake(db, {
    actor,
    from: ["open", "needs_info"],
    intakeId: current.id,
    now: input.now,
    set: {
      declineReason: reason,
      snoozedUntil: null,
      status: "declined",
    },
    to: "declined",
    type: "intake.declined",
  })
}

export async function markIntakeDuplicate(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    duplicateOfIntakeId: string
    intakeId: string
    now?: Date
  },
): Promise<IntakeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIntakeInWorkspace(db, actor, input.intakeId)
  assertStatus(current, ["open"])
  if (current.id === input.duplicateOfIntakeId) {
    throw new ValidationError("errors.intake.duplicateSelf")
  }
  const target = alias(intake, "duplicate_target")
  const [canonical] = await db
    .select({ id: target.id, status: target.status })
    .from(target)
    .where(
      and(
        eq(target.id, input.duplicateOfIntakeId),
        eq(target.workspaceId, actor.workspaceId),
        eq(target.teamId, current.teamId),
      ),
    )
    .limit(1)
  if (!canonical) throw new NotFoundError("errors.common.notFound")
  if (canonical.status === "duplicate") throw intakeConflict()

  const targetExists = exists(
    db
      .select({ id: target.id })
      .from(target)
      .where(
        and(
          eq(target.id, canonical.id),
          eq(target.workspaceId, actor.workspaceId),
          eq(target.teamId, current.teamId),
          not(eq(target.status, "duplicate")),
        ),
      ),
  )
  return transitionIntake(db, {
    actor,
    extraGuard: targetExists,
    from: ["open"],
    intakeId: current.id,
    now: input.now,
    set: {
      duplicateOfIntakeId: canonical.id,
      snoozedUntil: null,
      status: "duplicate",
    },
    to: "duplicate",
    type: "intake.duplicate",
  })
}
