import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lt,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  closedProjectStatuses,
  isProjectUpdateHealth,
  type ProjectUpdateHealth,
  updateCadenceDays,
} from "@/lib/project-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentDraft,
  agentRun,
  artifact,
  initiative,
  intake,
  issue,
  project,
  team,
  user,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import type { WorkspaceActor } from "./actor"
import { directedNotificationFanOut, fanOutEvent } from "./notification"
import type { AppDatabase } from "./types"

const dayMs = 86_400_000

/** Projects one cron cycle may examine (bounded, like every other cron). */
export const pendingDecisionsBatchMax = 50

/** Activity type of the overdue-update reminder (CIN-133). */
export const updateOverdueActivityType = "project.update_overdue"

/**
 * One row of the personal "pending decisions" queue (CIN-133). The queue is
 * derived: every item reflects live state, so resolving the item through the
 * normal command (approving a draft, answering a clarification, posting an
 * update, or losing access to the record) removes it on the next read. The
 * `id` is stable per waiting thing (draft id, intake id, project id).
 */
export interface PendingDecision {
  /** The moment the decision started to wait (proposal, question, update). */
  createdAt: Date
  /** Stable per waiting thing: draft id, intake id or project id. */
  id: string
  /** Inbox preference that silences this item's notice, for the UI grouping. */
  kind: "agent_draft" | "intake_clarification" | "project_update"
  /** Detail route: `/assistant/runs/{id}`, `/intakes/{id}`, `/projects/{id}`. */
  targetId: string
  targetTitle: string
  /** Project lead's name, only for `project_update`. */
  leadName: string | null
  /**
   * The validated suggestion that accompanies the action (card acceptance):
   * today only the weekly project-update draft carries one — the health in
   * its payload, accepted only when it is a `ProjectUpdateHealth`, never the
   * draft body or any other payload content. Null on every other row.
   */
  recommendation: ProjectUpdateHealth | null
}

/**
 * The actor's pending decisions, oldest wait first. Nothing here writes:
 * reading the queue — or reading a notice — never resolves an item.
 *
 * Three sources, each derived the same way its own surface derives it:
 *
 * 1. AI drafts awaiting a decision that belong to a run the actor requested
 *    (`agent_run.actorUserId`): the requester is who the draft is waiting
 *    on, whatever created the run — CIN-132's scheduled weekly-report run
 *    included, because a scheduled run carries the user id it was created
 *    for. A draft whose target left the actor's reach (trashed issue,
 *    deleted project, moved team) hides exactly as it does in
 *    `listPendingAgentDraftRuns`.
 * 2. Intakes the actor created that are `needs_info`: the question is
 *    answerable while that status stands, so that status is the condition.
 * 3. Projects the actor leads whose last update passed
 *    `updateCadenceDays` — the same age that turns the project's health
 *    `missing_update` (`lib/project-fields.ts`). Closed, trashed and
 *    archived projects drop out, and posting an update moves
 *    `lastUpdateAt`, which ends the wait until a future occurrence.
 */
export async function listPendingDecisions(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { now?: Date } = {},
): Promise<PendingDecision[]> {
  const now = input.now ?? new Date()
  const dueBefore = now.getTime() - updateCadenceDays * dayMs

  // Same shape as `listPendingAgentDraftRuns`' target guard: a draft whose
  // record left this workspace (or its trash) hides from the decision
  // surfaces; unknown target types and targetless drafts stay.
  const targetStillHere = sql`(
    ${agentDraft.targetId} is null
    or ${agentDraft.targetType} is null
    or ${agentDraft.targetType} not in ('issue', 'artifact', 'team', 'project', 'initiative')
    or (${agentDraft.targetType} = 'issue' and exists (
      select 1 from ${issue} where ${issue.id} = ${agentDraft.targetId}
        and ${issue.workspaceId} = ${actor.workspaceId} and ${issue.deletedAt} is null))
    or (${agentDraft.targetType} = 'artifact' and exists (
      select 1 from ${artifact} where ${artifact.id} = ${agentDraft.targetId}
        and ${artifact.workspaceId} = ${actor.workspaceId} and ${artifact.deletedAt} is null))
    or (${agentDraft.targetType} = 'project' and exists (
      select 1 from ${project} where ${project.id} = ${agentDraft.targetId}
        and ${project.workspaceId} = ${actor.workspaceId} and ${project.deletedAt} is null))
    or (${agentDraft.targetType} = 'initiative' and exists (
      select 1 from ${initiative} where ${initiative.id} = ${agentDraft.targetId}
        and ${initiative.workspaceId} = ${actor.workspaceId}))
    or (${agentDraft.targetType} = 'team' and exists (
      select 1 from ${team} where ${team.id} = ${agentDraft.targetId}
        and ${team.workspaceId} = ${actor.workspaceId}))
  )`

  const drafts = await db
    .select({
      createdAt: agentDraft.createdAt,
      id: agentDraft.id,
      // The weekly report draft (CIN-132's kind) carries its suggestion as a
      // health in the payload and its record as the project target. Project the
      // health raw and validate it in TS below (an unexpected value, JSON type
      // or null yields no recommendation); scope both projections to the weekly
      // kind so a stray `$.health` on another draft kind stays ignored.
      recommendationHealth: sql<
        string | null
      >`case when ${agentDraft.kind} = 'project.update' and ${agentDraft.targetType} = 'project'
        then cast(json_extract(${agentDraft.payload}, '$.health') as text) end`,
      targetId: agentDraft.runId,
      targetTitle: sql<string>`coalesce(
        case when ${agentDraft.kind} = 'project.update' and ${agentDraft.targetType} = 'project'
          then ${project.name} end,
        json_extract(${agentDraft.payload}, '$.title'),
        ${agentDraft.kind}
      )`,
    })
    .from(agentDraft)
    .innerJoin(
      agentRun,
      and(
        eq(agentRun.id, agentDraft.runId),
        eq(agentRun.workspaceId, actor.workspaceId),
      ),
    )
    // The weekly draft's project name (the target guard below already keeps
    // the row live and in this workspace; the join adds nothing by itself).
    .leftJoin(
      project,
      and(
        eq(agentDraft.targetType, "project"),
        eq(project.id, agentDraft.targetId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(agentDraft.workspaceId, actor.workspaceId),
        eq(agentDraft.status, "pending"),
        eq(agentRun.actorUserId, actor.userId),
        targetStillHere,
      ),
    )

  const clarifications = await db
    .select({
      createdAt: intake.updatedAt,
      id: intake.id,
      targetId: intake.id,
      targetTitle: intake.title,
    })
    .from(intake)
    .where(
      and(
        eq(intake.workspaceId, actor.workspaceId),
        eq(intake.createdByUserId, actor.userId),
        eq(intake.status, "needs_info"),
      ),
    )

  const overdueProjects = await db
    .select({
      createdAt: project.lastUpdateAt,
      id: project.id,
      leadName: user.name,
      targetId: project.id,
      targetTitle: project.name,
    })
    .from(project)
    .leftJoin(user, eq(user.id, project.leadUserId))
    .where(
      and(
        eq(project.workspaceId, actor.workspaceId),
        eq(project.leadUserId, actor.userId),
        overdueProjectCondition(dueBefore),
      ),
    )

  return [
    ...drafts.map((row) => ({
      createdAt: row.createdAt,
      id: row.id,
      kind: "agent_draft" as const,
      leadName: null,
      recommendation:
        row.recommendationHealth !== null &&
        isProjectUpdateHealth(row.recommendationHealth)
          ? row.recommendationHealth
          : null,
      targetId: row.targetId,
      targetTitle: row.targetTitle,
    })),
    ...clarifications.map((row) => ({
      createdAt: row.createdAt,
      id: row.id,
      kind: "intake_clarification" as const,
      leadName: null,
      recommendation: null,
      targetId: row.targetId,
      targetTitle: row.targetTitle,
    })),
    ...overdueProjects.map((row) => ({
      createdAt: row.createdAt as Date,
      id: row.id,
      kind: "project_update" as const,
      leadName: row.leadName,
      recommendation: null,
      targetId: row.targetId,
      targetTitle: row.targetTitle,
    })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
}

/** The project predicate of an overdue update: lead, live, past the cadence. */
function overdueProjectCondition(dueBefore: number) {
  return and(
    isNotNull(project.leadUserId),
    isNull(project.deletedAt),
    isNull(project.archivedAt),
    notInArray(project.status, [...closedProjectStatuses]),
    // A project that never posted an update is `none`, not `missing_update`
    // (`healthState`): the reminder follows the same line.
    isNotNull(project.lastUpdateAt),
    lt(project.lastUpdateAt, new Date(dueBefore)),
  )
}

/** The reminder of one waiting cycle, once per project per `lastUpdateAt`. */
export interface OverdueCycleCandidate {
  lastUpdateAt: Date
  leadUserId: string
  projectId: string
  workspaceId: string
}

/**
 * One bounded cron cycle (CIN-133): projects waiting past the cadence get
 * one `project.update_overdue` event and its inbox row for the lead. The
 * occurrence is **(cycle, authorized recipient)**: the cycle is `lastUpdateAt`
 * itself and the recipient is the lead the reminder is for, both kept in the
 * event payload (`cycleKey`, `recipientUserId`). The event only lands when
 * the project is still overdue, still led by the member being notified, and
 * that member has not been told about this cycle yet. A retry re-runs the
 * guard and writes nothing; a reassignment mid-cycle announces the same
 * cycle exactly once to the new lead (a new occurrence), never a second time
 * to whoever already received it — and returning to a lead who was already
 * told writes nothing. Posting an update moves `lastUpdateAt`, which retires
 * the queue row and opens a future cycle the next cron can announce. The
 * event is written by the scheduler (`ai_agent`, no user), so the
 * actor-exclusion never cuts the lead.
 */
export async function emitOverdueUpdateReminders(
  db: AppDatabase,
  input: { limit?: number; now?: Date } = {},
): Promise<{ emitted: number; examined: number }> {
  const now = input.now ?? new Date()
  const limit = Math.max(
    1,
    Math.min(
      pendingDecisionsBatchMax,
      Math.floor(input.limit ?? pendingDecisionsBatchMax),
    ),
  )
  const dueBefore = now.getTime() - updateCadenceDays * dayMs
  const candidates = await db
    .select({
      lastUpdateAt: project.lastUpdateAt,
      leadUserId: project.leadUserId,
      projectId: project.id,
      workspaceId: project.workspaceId,
    })
    .from(project)
    .where(
      and(
        overdueProjectCondition(dueBefore),
        // Cheap pre-filter of announced (cycle, recipient) occurrences: a
        // lead who was already told about this cycle is not re-candidate.
        // The per-write guard below stays authoritative (two crons racing
        // never double-write the same occurrence).
        sql`not exists (
          select 1 from ${activityEvent} as done
          where done.workspaceId = ${project.workspaceId}
            and done.targetId = ${project.id}
            and done.type = ${updateOverdueActivityType}
            and json_extract(done.payload, '$.cycleKey') = cast(${project.lastUpdateAt} as text)
            and json_extract(done.payload, '$.recipientUserId') = ${project.leadUserId}
        )`,
      ),
    )
    .orderBy(asc(project.lastUpdateAt))
    .limit(limit)

  let emitted = 0
  for (const candidate of candidates) {
    // The query filters `lastUpdateAt`/`leadUserId` non-null, but the column
    // types are nullable, so narrow them before using them as cycle identity.
    if (!candidate.lastUpdateAt || !candidate.leadUserId) continue
    const cycleKey = String(candidate.lastUpdateAt.getTime())
    const eventId = generateId()
    const eventRow = {
      actorCredentialId: null,
      actorKind: "ai_agent",
      actorUserId: null,
      createdAt: now,
      id: eventId,
      issueId: null,
      payload: JSON.stringify({
        cycleKey,
        recipientUserId: candidate.leadUserId,
      }),
      targetId: candidate.projectId,
      targetType: "project",
      type: updateOverdueActivityType,
      workspaceId: candidate.workspaceId,
    }
    const guard = and(
      eq(project.id, candidate.projectId),
      eq(project.workspaceId, candidate.workspaceId),
      // Still the same cycle: state moved (an update landed, the lead
      // changed, the project closed) and the cycle this pass read is gone.
      eq(project.lastUpdateAt, candidate.lastUpdateAt),
      eq(project.leadUserId, candidate.leadUserId),
      overdueProjectCondition(dueBefore),
      sql`not exists (
        select 1 from ${activityEvent} as done
        where done.workspaceId = ${project.workspaceId}
          and done.targetId = ${project.id}
          and done.type = ${updateOverdueActivityType}
          and json_extract(done.payload, '$.cycleKey') = ${cycleKey}
          and json_extract(done.payload, '$.recipientUserId') = ${candidate.leadUserId}
      )`,
    ) as SQL
    const fanOut = directedNotificationFanOut(db, {
      events: eq(fanOutEvent.id, eventId),
      now,
      recipients: sql`select p.leadUserId from ${project} as p
        where p.id = ${fanOutEvent.targetId}
          and p.workspaceId = ${fanOutEvent.workspaceId}
          and p.leadUserId is not null`,
      workspaceId: candidate.workspaceId,
    })
    const [event] = await runAtomic(db, [
      insertWhen(db, activityEvent, eventRow, project, guard).returning({
        id: activityEvent.id,
      }),
      ...fanOut.statements,
    ])
    if (event.length > 0) emitted += 1
  }
  return { emitted, examined: candidates.length }
}
