import {
  and,
  asc,
  type Column,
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
import { issueListLimitMax } from "@/lib/issue-query"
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
  telegramPendingCap,
} from "./notification"
import { telegramDecisionSuspended } from "./telegram-delivery"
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
  a: Pick<PendingDecision, "createdAt" | "id" | "kind">,
  b: Pick<PendingDecision, "createdAt" | "id" | "kind">,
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
 * The body for `in (${idList(…)})`: a whole id list as one JSON array
 * bound once, so the statement keeps a constant bind count whatever the
 * page holds — the same pattern `team-workspace-move.ts` and `progress.ts`
 * use, and what keeps the projection inside `issueQueryBindsMax` on a full
 * 500-row page. `json_each('[]')` selects nothing, so an empty list needs
 * no special case. The parentheses are the call site's.
 */
function idList(ids: string[]): SQL {
  return sql`select value from json_each(${JSON.stringify(ids)})`
}

/**
 * The draft source's actor clauses (CIN-141): the queue's own authorization
 * for a draft item — a pending draft of a run the actor requested, in the
 * actor's workspace, whose record the target guard still finds. The queue
 * and the view projection (CIN-141) compose their where from these clauses
 * and their own page condition, so one authorization path feeds both
 * surfaces: a reader who may not open the decision here does not see it
 * there either.
 */
function pendingDraftActorClauses(actor: WorkspaceActor): SQL[] {
  return [
    eq(agentDraft.workspaceId, actor.workspaceId),
    eq(agentDraft.status, "pending"),
    eq(agentRun.actorUserId, actor.userId),
    pendingDraftTargetGuard(sql`${actor.workspaceId}`),
  ]
}

/**
 * The overdue source's actor clauses (CIN-141): projects the actor leads,
 * live and past the cadence — `overdueProjectCondition` is the queue's only
 * statement of the rule, shared verbatim with the view projection.
 */
function pendingOverdueActorClauses(
  actor: WorkspaceActor,
  dueBefore: number,
): SQL[] {
  return [
    eq(project.workspaceId, actor.workspaceId),
    eq(project.leadUserId, actor.userId),
    // The condition's parts are all present; `and` only widens the type.
    overdueProjectCondition(dueBefore) as SQL,
  ]
}

/** One decision projected onto one view row (CIN-141): the queue's own
 * destination, enough to navigate to it independently of the row's own
 * route. Nothing else travels: no draft body, no run prompt, no provider
 * data, no badge counts. */
export interface IssuePendingDecision {
  /** The queue's item id (the draft id, or the project id). */
  id: string
  /** The view row carrying the destination. */
  issueId: string
  /** Queue kind; `intake_clarification` never projects (no issue link). */
  kind: Exclude<PendingDecision["kind"], "intake_clarification">
  /** The detail route the queue opens: the run id, or the project id. */
  targetId: string
}

/**
 * The actor's pending decisions projected onto one authorized view page
 * (CIN-141): for each issue row, the queue destinations that reach it, so a
 * card can offer the decision where the reader already is. The caller owns
 * authorization of the page and passes its ids, up to one list page
 * (`issueListLimitMax`): ids are deduplicated here, an over-long page keeps
 * its first page-worth, and an empty page runs no query.
 *
 * Two of the queue's three sources reach a row, under the queue's own
 * clauses (`pendingDraftActorClauses`, `pendingOverdueActorClauses`) plus a
 * page condition each, so permission parity with the Inbox is structural:
 *
 * 1. An agent draft reaches a row only on an explicit link: its target is
 *    exactly that issue (`targetType = 'issue'`). A draft another member
 *    requested, a decided one, or one whose issue left the workspace (or
 *    stands in another one) stays out exactly as it stays out of the queue
 *    — view visibility never substitutes for the permission to open the
 *    decision. A draft targeting the project (the weekly update draft) is
 *    not an issue link; a targetless or other-target draft is not either.
 * 2. The project-update pending reaches every row whose issue belongs to
 *    the waiting project, under the queue's lead, live-state and cadence
 *    condition. The issue→project association is read from the issue rows
 *    in the actor's workspace (a trashed row, or a page id the actor's
 *    workspace does not hold, associates nothing).
 * 3. Intake clarifications carry no explicit issue link, so they stay in
 *    the Inbox.
 *
 * The page bounds the work: three queries whatever the page size
 * (association, drafts, waiting projects), each carrying the whole page id
 * list as one JSON bind (`idList`) and no source cap — the queue's page cap
 * must not silently drop one row's decision while another row's is on the
 * page, and the statement count and the bind count stay inside the view's
 * own budget (`issueQueryBindsMax`) on a full 500-row page. The result
 * carries only `issueId`, `id`, `kind` and `targetId`, ordered by
 * `issueId`; inside a row, by the queue's total order (the ages read for
 * the sort are not returned).
 */
export async function listPendingDecisionsForIssues(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { issueIds: string[]; now?: Date },
): Promise<IssuePendingDecision[]> {
  const now = input.now ?? new Date()
  const dueBefore = now.getTime() - updateCadenceDays * dayMs
  const issueIds = [...new Set(input.issueIds)].slice(0, issueListLimitMax)
  if (issueIds.length === 0) return []

  // The page's live issues, in the actor's read context: an id the actor's
  // workspace does not hold (or holds trashed) associates nothing.
  const links = await db
    .select({ issueId: issue.id, projectId: issue.projectId })
    .from(issue)
    .where(
      and(
        sql`${issue.id} in (${idList(issueIds)})`,
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
      ),
    )

  // Drafts explicitly targeting a page issue, under the queue's clauses.
  // `createdAt` only orders the result and is not returned.
  const draftRows = await db
    .select({
      createdAt: agentDraft.createdAt,
      id: agentDraft.id,
      issueId: agentDraft.targetId,
      targetId: agentDraft.runId,
    })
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
        ...pendingDraftActorClauses(actor),
        eq(agentDraft.targetType, "issue"),
        sql`${agentDraft.targetId} in (${idList(issueIds)})`,
      ),
    )

  // The page's projects waiting on the actor's update, deduplicated.
  const projectIds = [
    ...new Set(
      links
        .map((link) => link.projectId)
        .filter((id): id is string => id !== null),
    ),
  ]
  const waitingRows =
    projectIds.length === 0
      ? []
      : await db
          .select({ createdAt: project.lastUpdateAt, id: project.id })
          .from(project)
          .where(
            and(
              ...pendingOverdueActorClauses(actor, dueBefore),
              sql`${project.id} in (${idList(projectIds)})`,
            ),
          )

  const projected: (IssuePendingDecision & { createdAt: Date })[] = []
  for (const row of draftRows) {
    // The page condition pins the target to an issue row; the check only
    // narrows the nullable column.
    if (row.issueId === null) continue
    projected.push({
      createdAt: row.createdAt,
      id: row.id,
      issueId: row.issueId,
      kind: "agent_draft",
      targetId: row.targetId,
    })
  }
  const issuesByProject = new Map<string, string[]>()
  for (const link of links) {
    if (!link.projectId) continue
    const rows = issuesByProject.get(link.projectId)
    if (rows) rows.push(link.issueId)
    else issuesByProject.set(link.projectId, [link.issueId])
  }
  for (const waiting of waitingRows) {
    // The same waiting project projects onto every page row that belongs
    // to it, once each (the project ids come from the deduplicated links).
    for (const issueId of issuesByProject.get(waiting.id) ?? []) {
      projected.push({
        // The queue's own condition keeps `lastUpdateAt` non-null.
        createdAt: waiting.createdAt as Date,
        id: waiting.id,
        issueId,
        kind: "project_update",
        targetId: waiting.id,
      })
    }
  }
  // Stable per row: rows by id, inside a row the queue's own total order
  // (overdue rows always carry a `lastUpdateAt` — the queue's condition).
  projected.sort(
    (a, b) =>
      (a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0) ||
      comparePendingDecisions(a, b),
  )
  return projected.map(({ createdAt: _createdAt, ...item }) => item)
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
      // The weekly draft's project name (the target guard in the actor clauses
      // already keeps the row live and in this workspace; the join adds nothing
      // by itself).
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
          ...pendingDraftActorClauses(actor),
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
          ...pendingOverdueActorClauses(actor, dueBefore),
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

/** The project columns the overdue predicate reads (alias-compatible). */
type ProjectRef = Record<
  "archivedAt" | "deletedAt" | "lastUpdateAt" | "leadUserId" | "status",
  Column
>

/** The project predicate of an overdue update: lead, live, past the cadence. */
function overdueProjectCondition(dueBefore: number, p: ProjectRef = project) {
  return and(
    isNotNull(p.leadUserId),
    isNull(p.deletedAt),
    isNull(p.archivedAt),
    notInArray(p.status, [...closedProjectStatuses]),
    // A project that never posted an update is `none`, not `missing_update`
    // (`healthState`): the reminder follows the same line.
    isNotNull(p.lastUpdateAt),
    lt(p.lastUpdateAt, new Date(dueBefore)),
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
const requeueProject = alias(project, "requeue_project")
const markerLink = alias(telegramConnection, "marker_link")
const markerMember = alias(workspaceMembership, "marker_member")

/**
 * The internal queue marker an overdue reminder is BORN with (the events
 * table is append-only, so eligibility is decided in the insert itself):
 * `{"queue": {"authVersion": "<version>"}}` when the announce sees a live
 * link, a current membership and the category opt-in for this occurrence;
 * `"queue": null` otherwise. The key is internal by construction: every
 * public projection of `project.update_overdue` (`projectActivityPayload`,
 * the inbox read, the webhook `change`) whitelists its own keys and
 * answers `{}` for this type, so the marker never reaches a client.
 *
 * A marker on a live link means the fan-out of the same batch considered the
 * occurrence for admission (a queue row, once written, only disappears with the link itself —
 * the one delete of `disconnectTelegramConnection`, whose cascade takes
 * the rows and whose next confirmation carries a new generation), so a
 * later pass reads "marker, same generation, no row" as exactly the quota
 * refusal of the announce pass. An occurrence announced with no live link,
 * no membership, or the category off carries no marker: enabling Telegram
 * later does not resurrect a reminder that was never eligible on the
 * channel, and an event written before the marker existed is never read
 * back as an owed admission.
 */
function overdueEventPayload(
  cycleKey: string,
  userId: string,
  workspaceId: string,
): SQL {
  return sql`json_object(
    'cycleKey', ${cycleKey},
    'recipientUserId', ${userId},
    'queue', (
      select json_object('authVersion', ${markerLink.authVersion})
      from ${telegramConnection} as ${markerLink}
      join ${workspaceMembership} as ${markerMember}
        on ${markerMember.userId} = ${markerLink.userId}
        and ${markerMember.workspaceId} = ${markerLink.workspaceId}
      where ${markerLink.userId} = ${userId}
        and ${markerLink.workspaceId} = ${workspaceId}
        and ${markerLink.chatIdCipher} is not null
        and ${markerLink.authVersion} is not null
        and exists (
          select 1 from ${userPreference}
          where ${userPreference.userId} = ${markerLink.userId}
            and ${userPreference.workspaceId} = ${markerLink.workspaceId}
            and ${userPreference.value} = ${notificationPreferenceOn}
            and ${userPreference.key} = ${preferenceKeyCaseSql(sql`${updateOverdueActivityType}`, "telegram")}
        )))`
}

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
 * The per-link re-offer budget and the owed occurrences ranked against it
 * (review F1). The event carrying the admission debt (F1) is re-gradable on
 * THIS pass only if: the event carries the announce-time marker (it was
 * eligible on the channel and its fan-out hit the quota), the live link
 * still carries the authorization generation the marker recorded (a
 * reconnect or a re-confirmation rotates `authVersion`: the reminder was
 * owed to the old authorization, and a fresh one must not inherit it —
 * least of all after a disconnect cascaded away rows that had already been
 * sent), the recipient is still a member with the category switch on, and
 * the link carries no queue row for the event. On top of that the
 * occurrence must sit within its link's free budget: `requeue_budget`
 * counts pending deliveries for each live link (bounded counts, under the same
 * split the fan-out enforces on the insert — actionable rows under the cap,
 * total pending under twice it) and keeps `min(cap − actionable, 2·cap −
 * total)` free admissions; `requeue_ranked` numbers the owed occurrences of
 * each link by their own cycle age, tie-broken by project id, and only the
 * first `<budget>` rows are candidates. A boolean "a slot is open" is not
 * enough here: with a wall of owed rows on one link, every row would pass
 * the predicate, the insert would fill the single slot on the first one,
 * and the refusals would still have spent the whole `pendingDecisionsBatchMax`
 * window, starving every other link's re-offer and every first announcement
 * out of the pass. The INSERT quotas stay authoritative — the backlog can
 * move between this read and the write, and a row over budget then meets
 * the same refusal. An occurrence outside the budget simply leaves the
 * candidate set and comes back when a slot opens.
 */
function requeueBudgetCtes(db: AppDatabase, dueBefore: number) {
  // The projection is one raw fragment with static alias qualifications:
  // interpolated columns of a single-table CTE projection lose their table
  // prefix, which would rebind the correlated `id` to the inner delivery
  // row (same hand-written alias style as the fan-out's insert-select).
  // The explicit aliases are read back by name below.
  const linkBudget = db.$with("requeue_budget").as(
    db
      .select({
        linkId: sql<string>`requeue_link.id`.as("linkId"),
        slots: sql<number>`min(
          ${telegramPendingCap} - (select count(*) from (select 1 from ${telegramDelivery} as requeue_slot
            where requeue_slot.connectionId = requeue_link.id
              and requeue_slot.status = 'pending'
              and (requeue_slot.lastError is null or requeue_slot.lastError != ${telegramDecisionSuspended})
            limit ${telegramPendingCap})),
          ${telegramPendingCap} * 2 - (select count(*) from (select 1 from ${telegramDelivery} as requeue_slot
            where requeue_slot.connectionId = requeue_link.id
              and requeue_slot.status = 'pending'
            limit ${telegramPendingCap} * 2)))`.as("slots"),
      })
      .from(requeueLink)
      .where(
        and(
          isNotNull(requeueLink.chatIdCipher),
          isNotNull(requeueLink.authVersion),
        ),
      ),
  )
  const ranked = db.$with("requeue_ranked").as(
    db
      .select({
        projectId: sql`${project.id}`.as("projectId"),
        rank: sql<number>`row_number() over (
          partition by ${requeueLink.id}
          order by ${project.lastUpdateAt}, ${project.id})`.as("rank"),
        // The budget is read from the budget CTE by name: a subquery field
        // of a preceding CTE is not usable as a join target or projection
        // field on this builder path. The join on the live link already
        // holds the same row `requeue_budget` emits (its filter is exactly
        // the link predicate above), so the correlated lookup always hits;
        // a miss would read NULL and fall out of every budget, failing
        // closed.
        slots: sql<number>`(select requeue_budget.slots
          from requeue_budget
          where requeue_budget.linkId = requeue_link.id)`.as("slots"),
      })
      .from(project)
      .innerJoin(announcedEvent, announcedOccurrenceMatch)
      .innerJoin(
        requeueLink,
        and(
          sql`${requeueLink.userId} = json_extract(${announcedEvent.payload}, '$.recipientUserId')`,
          eq(requeueLink.workspaceId, announcedEvent.workspaceId),
          isNotNull(requeueLink.chatIdCipher),
          isNotNull(requeueLink.authVersion),
          sql`${requeueLink.authVersion} = json_extract(${announcedEvent.payload}, '$.queue.authVersion')`,
        ),
      )
      .innerJoin(
        requeueMember,
        and(
          eq(requeueMember.userId, requeueLink.userId),
          eq(requeueMember.workspaceId, requeueLink.workspaceId),
        ),
      )
      .where(
        and(
          overdueProjectCondition(dueBefore),
          sql`not exists (
          select 1 from ${telegramDelivery} as ${requeueRow}
          where ${requeueRow.connectionId} = ${requeueLink.id}
            and ${requeueRow.eventId} = ${announcedEvent.id})`,
          sql`exists (
          select 1 from ${userPreference}
          where ${userPreference.userId} = ${requeueLink.userId}
            and ${userPreference.workspaceId} = ${requeueLink.workspaceId}
            and ${userPreference.value} = ${notificationPreferenceOn}
            and ${userPreference.key} = ${preferenceKeyCaseSql(announcedEvent.type, "telegram")})`,
        ),
      ),
  )
  // This project's current occurrence ranks inside its link's budget.
  const owedWithinBudget = sql`exists (
  select 1 from requeue_ranked
  where requeue_ranked.projectId = ${project.id}
    and requeue_ranked.rank <= requeue_ranked.slots)`
  return { ctes: [linkBudget, ranked], owedWithinBudget }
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
 * actor-exclusion never cuts the lead. An announced occurrence whose
 * Telegram row the per-link cap refused — with the channel eligible at the
 * announce, marked by `overdueEventPayload` — stays a
 * candidate for the queue re-admission alone (F1): a later pass re-runs
 * the Telegram fan-out for the same event — no second event, no second
 * notice — while the same authorization generation stands and the row
 * ranks inside the link's free quota budget (see `requeueBudgetCtes`). A
 * reconnected or re-confirmed authorization, a replaced
 * cycle, an opt-out or a filled quota keeps the occurrence out: the debt
 * is to the generation that was owed it, never to a successor, and never
 * at the cost of the batch bound.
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
  const { ctes, owedWithinBudget } = requeueBudgetCtes(db, dueBefore)
  const candidates = await db
    .with(...ctes)
    .select({
      lastUpdateAt: project.lastUpdateAt,
      leadUserId: project.leadUserId,
      projectId: project.id,
      requeue: sql<number>`(${owedWithinBudget})`,
      workspaceId: project.workspaceId,
    })
    .from(project)
    .where(
      and(
        overdueProjectCondition(dueBefore),
        // Cheap pre-filter of announced (cycle, recipient) occurrences: a
        // lead who was already told about this cycle is not re-candidate —
        // unless the occurrence's Telegram admission is still owed (F1) AND
        // inside its link's free budget: the event was written but the
        // per-link queue cap refused its row, and the pass comes back for
        // it below, against the same event — but only for as many rows as
        // the link can actually admit, so a wall of owed rows on one link
        // cannot spend the batch window. The per-write guard below stays
        // authoritative (two crons racing never double-write the same
        // occurrence, and a quota that moved since this read still meets
        // the insert's refusal).
        sql`(not ${announcedOccurrence} or ${owedWithinBudget})`,
      ),
    )
    // Cycle age first; the id keeps the page deterministic when instants
    // tie (the same order the per-link rank uses).
    .orderBy(asc(project.lastUpdateAt), asc(project.id))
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
      // and never overfills the backlog. The candidate read is not enough:
      // the insert re-checks the cycle and lead on a fresh project row, so
      // state that moved between the read and this statement (an update, a
      // reassignment, a close) retires the owed reminder the same way it
      // retires the first pass, and a cycle that moved past the insert
      // still meets the resolver's refusal on claim.
      const retry = directedNotificationFanOut(db, {
        events: and(
          eq(fanOutEvent.workspaceId, candidate.workspaceId),
          eq(fanOutEvent.targetId, candidate.projectId),
          eq(fanOutEvent.type, updateOverdueActivityType),
          sql`json_extract(${fanOutEvent.payload}, '$.cycleKey') = ${cycleKey}`,
          sql`json_extract(${fanOutEvent.payload}, '$.recipientUserId') = ${candidate.leadUserId}`,
          // The generation the candidate read matched is re-checked here,
          // not just in the pre-selection: between the candidate query and
          // this insert a disconnect can delete the link and a fresh
          // confirmation can issue a new generation, and the fan-out would
          // otherwise queue the old occurrence onto the new authorization.
          sql`json_extract(${fanOutEvent.payload}, '$.queue.authVersion') = (
            select ${requeueLink.authVersion}
            from ${telegramConnection} as ${requeueLink}
            where ${requeueLink.userId} = ${candidate.leadUserId}
              and ${requeueLink.workspaceId} = ${candidate.workspaceId}
              and ${requeueLink.chatIdCipher} is not null
              and ${requeueLink.authVersion} is not null
          )`,
          sql`exists (
            select 1 from ${project} as ${requeueProject}
            where ${requeueProject.id} = ${fanOutEvent.targetId}
              and ${requeueProject.workspaceId} = ${fanOutEvent.workspaceId}
              and cast(${requeueProject.lastUpdateAt} as text) = ${cycleKey}
              and ${requeueProject.leadUserId} = ${candidate.leadUserId}
              and ${overdueProjectCondition(dueBefore, requeueProject)}
          )`,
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
      payload: overdueEventPayload(
        cycleKey,
        candidate.leadUserId,
        candidate.workspaceId,
      ),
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
