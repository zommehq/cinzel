import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lt,
  notInArray,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import { notificationPreferenceOn } from "@/lib/notification-fields"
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
  telegramConnection,
  telegramDelivery,
  user,
  userPreference,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import {
  directedNotificationFanOut,
  fanOutEvent,
  preferenceKeyCaseSql,
} from "./notification"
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

/** One page of the queue (CIN-136): a slice of the total order, and where
 * the next slice starts. `nextCursor` is opaque — a position, never a
 * filter the client may build or read.
 */
export interface PendingDecisionPage {
  items: PendingDecision[]
  nextCursor: string | null
}

/**
 * The page size and cap the inbox list already practices for notifications
 * (`notificationListMax`): the queue ships the same bounds.
 */
export const pendingDecisionsListMax = 100

/** The decoded position of a page in the queue's total order. */
interface PendingDecisionCursor {
  createdAt: number
  id: string
  kind: PendingDecision["kind"]
}

// The three parts of the total order joined by dots. Opaque to the client,
// fully re-validated here before use: a malformed cursor is refused, never
// ignored (a wrong shape silently read as the first page would duplicate or
// drop rows on a stale screen). The id charset is what `generateId` and the
// queue's own targets produce; the timestamp stays a safe integer, so the
// compared position is the emitted one exactly (every emitted cursor comes
// back through this same check).
const cursorPattern =
  /^(0|[1-9][0-9]{0,15})\.(agent_draft|intake_clarification|project_update)\.([a-z0-9-]{1,64})$/

function parsePendingDecisionCursor(value: string): PendingDecisionCursor {
  const match = cursorPattern.exec(value)
  const createdAt = match ? Number(match[1]) : Number.NaN
  if (!match || !Number.isSafeInteger(createdAt)) {
    throw new ValidationError("errors.pendingDecision.cursorInvalid")
  }
  return {
    createdAt,
    id: match[3],
    kind: match[2] as PendingDecision["kind"],
  }
}

function cursorAfter(row: PendingDecision): string {
  return `${row.createdAt.getTime()}.${row.kind}.${row.id}`
}

/**
 * The rows of one source strictly after the cursor in the queue's order.
 * The source's kind is a constant of this call, so the comparison against
 * the cursor's kind is decided per source, and the id separates only rows
 * of the very same instant and kind — which makes the order total across
 * the sources even when two of them carry the same id.
 */
function afterCursor(
  createdAt: SQLWrapper,
  id: SQLWrapper,
  kind: PendingDecision["kind"],
  cursor: PendingDecisionCursor,
): SQL {
  return sql`(${createdAt} > ${cursor.createdAt} or (${createdAt} = ${cursor.createdAt} and (${kind} > ${cursor.kind} or (${kind} = ${cursor.kind} and ${id} > ${cursor.id}))))`
}

/**
 * The queue's total order: oldest wait first; the kind (its natural text
 * order, the one the SQL predicates compare with) then the id separate
 * equal instants. Matches the per-source `order by createdAt, id` because
 * the kind is constant inside a source.
 */
function comparePendingDecisions(
  a: PendingDecision,
  b: PendingDecision,
): number {
  const byAge = a.createdAt.getTime() - b.createdAt.getTime()
  if (byAge !== 0) return byAge
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * The decision queue's draft-target guard, correlated with the draft table
 * and a workspace value or column (same shape as
 * `listPendingAgentDraftRuns`' target guard): a draft whose record left
 * this workspace (or its trash) hides from the decision surfaces; unknown
 * target types and targetless drafts stay. Exported for the delivery
 * resolver (CIN-140), which re-checks a queued draft notice at send time
 * under exactly the queue's terms — one predicate, two consumers.
 */
export function pendingDraftTargetGuard(workspaceId: SQLWrapper): SQL {
  return sql`(
    ${agentDraft.targetId} is null
    or ${agentDraft.targetType} is null
    or ${agentDraft.targetType} not in ('issue', 'artifact', 'team', 'project', 'initiative')
    or (${agentDraft.targetType} = 'issue' and exists (
      select 1 from ${issue} where ${issue.id} = ${agentDraft.targetId}
        and ${issue.workspaceId} = ${workspaceId} and ${issue.deletedAt} is null))
    or (${agentDraft.targetType} = 'artifact' and exists (
      select 1 from ${artifact} where ${artifact.id} = ${agentDraft.targetId}
        and ${artifact.workspaceId} = ${workspaceId} and ${artifact.deletedAt} is null))
    or (${agentDraft.targetType} = 'project' and exists (
      select 1 from ${project} where ${project.id} = ${agentDraft.targetId}
        and ${project.workspaceId} = ${workspaceId} and ${project.deletedAt} is null))
    or (${agentDraft.targetType} = 'initiative' and exists (
      select 1 from ${initiative} where ${initiative.id} = ${agentDraft.targetId}
        and ${initiative.workspaceId} = ${workspaceId}))
    or (${agentDraft.targetType} = 'team' and exists (
      select 1 from ${team} where ${team.id} = ${agentDraft.targetId}
        and ${team.workspaceId} = ${workspaceId}))
  )`
}

/**
 * The actor's pending decisions, oldest wait first, in pages (CIN-136).
 * Nothing here writes: reading the queue — or reading a notice, or any
 * page — never resolves an item.
 *
 * The page is assembled from the three sources, each queried for its own
 * slice after the cursor (`limit + 1` rows: one page plus the continuation
 * proof, so the backlog never loads to be cut in JS). The merged slice is
 * the global order: each source's slice is that order restricted to the
 * source, so the first `limit` merged rows are exactly the next page, and
 * anything left over is the proof that one more page exists.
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
  input: { cursor?: string; limit?: number; now?: Date } = {},
): Promise<PendingDecisionPage> {
  const now = input.now ?? new Date()
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? pendingDecisionsListMax)),
    pendingDecisionsListMax,
  )
  const dueBefore = now.getTime() - updateCadenceDays * dayMs
  const cursor =
    input.cursor === undefined
      ? undefined
      : parsePendingDecisionCursor(input.cursor)
  // One row past the page, per source: the continuation proof.
  const probeLimit = limit + 1

  const targetStillHere = pendingDraftTargetGuard(sql`${actor.workspaceId}`)

  const draftRows = (
    await db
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
          cursor
            ? afterCursor(
                agentDraft.createdAt,
                agentDraft.id,
                "agent_draft",
                cursor,
              )
            : undefined,
        ),
      )
      // Per-source order: the merge's order restricted to this source, so the
      // cursor and the database agree on the same total order.
      .orderBy(asc(agentDraft.createdAt), asc(agentDraft.id))
      .limit(probeLimit)
  ).map((row) => ({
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
  }))

  const clarificationRows = (
    await db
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
          cursor
            ? afterCursor(
                intake.updatedAt,
                intake.id,
                "intake_clarification",
                cursor,
              )
            : undefined,
        ),
      )
      .orderBy(asc(intake.updatedAt), asc(intake.id))
      .limit(probeLimit)
  ).map((row) => ({
    createdAt: row.createdAt,
    id: row.id,
    kind: "intake_clarification" as const,
    leadName: null,
    recommendation: null,
    targetId: row.targetId,
    targetTitle: row.targetTitle,
  }))

  const overdueRows = (
    await db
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
          cursor
            ? afterCursor(
                project.lastUpdateAt,
                project.id,
                "project_update",
                cursor,
              )
            : undefined,
        ),
      )
      .orderBy(asc(project.lastUpdateAt), asc(project.id))
      .limit(probeLimit)
  ).map((row) => ({
    createdAt: row.createdAt as Date,
    id: row.id,
    kind: "project_update" as const,
    leadName: row.leadName,
    recommendation: null,
    targetId: row.targetId,
    targetTitle: row.targetTitle,
  }))

  const merged = [...draftRows, ...clarificationRows, ...overdueRows].sort(
    comparePendingDecisions,
  )
  const hasMore = merged.length > limit
  const items = merged.slice(0, limit)
  const last = items.at(-1)
  return {
    items,
    nextCursor: hasMore && last ? cursorAfter(last) : null,
  }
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

/** The already-written announcement of one (cycle, recipient) occurrence. */
const announcedEvent = alias(activityEvent, "announced_event")
const requeueLink = alias(telegramConnection, "requeue_link")
const requeueMember = alias(workspaceMembership, "requeue_member")
const requeueRow = alias(telegramDelivery, "requeue_row")

/** The event that already announced this project's current cycle to its lead. */
const announcedOccurrenceMatch = and(
  eq(announcedEvent.workspaceId, project.workspaceId),
  eq(announcedEvent.targetId, project.id),
  eq(announcedEvent.type, updateOverdueActivityType),
  sql`json_extract(${announcedEvent.payload}, '$.cycleKey') = cast(${project.lastUpdateAt} as text)`,
  sql`json_extract(${announcedEvent.payload}, '$.recipientUserId') = ${project.leadUserId}`,
)
const announcedOccurrence = sql`exists (
  select 1 from ${activityEvent} as ${announcedEvent}
  where ${announcedOccurrenceMatch})`

/**
 * A queued reminder of an announced occurrence whose Telegram admission is
 * still owed (F1): the event stands for this exact (cycle, recipient) pair,
 * the recipient is still a member with a live link and the category switch
 * on, and that link carries no queue row for the event — the per-link
 * admission quota refused the fan-out in the batch that wrote the event.
 * The next pass re-offers the admission against the same event; the row
 * (whatever the worker later makes of it) settles the debt, so the alert
 * is durable, returns when a slot opens, and never duplicates the event or
 * the queue row.
 */
const pendingTelegramAdmission = sql`exists (
  select 1 from ${activityEvent} as ${announcedEvent}
  join ${telegramConnection} as ${requeueLink} on ${requeueLink.userId} = json_extract(${announcedEvent.payload}, '$.recipientUserId')
    and ${requeueLink.workspaceId} = ${announcedEvent.workspaceId}
    and ${requeueLink.chatIdCipher} is not null
    and ${requeueLink.authVersion} is not null
  join ${workspaceMembership} as ${requeueMember} on ${requeueMember.userId} = ${requeueLink.userId}
    and ${requeueMember.workspaceId} = ${requeueLink.workspaceId}
  where ${announcedOccurrenceMatch}
    and not exists (
      select 1 from ${telegramDelivery} as ${requeueRow}
      where ${requeueRow.connectionId} = ${requeueLink.id}
        and ${requeueRow.eventId} = ${announcedEvent.id}
    )
    and exists (
      select 1 from ${userPreference}
      where ${userPreference.userId} = ${requeueLink.userId}
        and ${userPreference.workspaceId} = ${requeueLink.workspaceId}
        and ${userPreference.value} = ${notificationPreferenceOn}
        and ${userPreference.key} = ${preferenceKeyCaseSql(announcedEvent.type, "telegram")}
    ))`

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
 * actor-exclusion never cuts the lead. An announced occurrence whose
 * Telegram row the per-link cap refused stays a candidate for the queue
 * re-admission alone (F1): a later pass re-runs the Telegram fan-out for
 * the same event — no second event, no second notice — until the row lands
 * or the recipient's eligibility ends.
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
      requeue: sql<number>`(${pendingTelegramAdmission})`,
      workspaceId: project.workspaceId,
    })
    .from(project)
    .where(
      and(
        overdueProjectCondition(dueBefore),
        // Cheap pre-filter of announced (cycle, recipient) occurrences: a
        // lead who was already told about this cycle is not re-candidate —
        // unless the occurrence's Telegram admission is still owed (F1):
        // the event was written but the per-link queue cap refused its
        // row, and the pass must come back for it below, against the same
        // event. The per-write guard below stays authoritative (two crons
        // racing never double-write the same occurrence).
        sql`(not ${announcedOccurrence} or ${pendingTelegramAdmission})`,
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
    if (candidate.requeue > 0) {
      // The event stands; only its queue row is owed (F1): re-run the
      // Telegram fan-out for the occurrence's own event. No event insert,
      // no inbox insert (the notice went with the first pass), no prune.
      // The (link, event) exclusion and the admission quotas are the same
      // ones the first pass met, so a re-offer never duplicates the alert
      // and never overfills the backlog; a cycle that moved meanwhile
      // still meets the resolver's refusal on claim.
      const retry = directedNotificationFanOut(db, {
        events: and(
          eq(fanOutEvent.workspaceId, candidate.workspaceId),
          eq(fanOutEvent.targetId, candidate.projectId),
          eq(fanOutEvent.type, updateOverdueActivityType),
          sql`json_extract(${fanOutEvent.payload}, '$.cycleKey') = ${cycleKey}`,
          sql`json_extract(${fanOutEvent.payload}, '$.recipientUserId') = ${candidate.leadUserId}`,
        ) as SQL,
        now,
        recipients: sql`select ${candidate.leadUserId}`,
        workspaceId: candidate.workspaceId,
      })
      await runAtomic(db, [retry.telegram])
      continue
    }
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
