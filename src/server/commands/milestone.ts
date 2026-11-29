import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm"
import {
  type MilestoneStatus,
  withMilestoneState,
} from "@/lib/milestone-fields"
import { isProjectTargetDate } from "@/lib/project-fields"
import { generateId } from "@/server/db/id"
import { activityEvent, issue, milestone, project } from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { claimEvent } from "./issue"
import { fanOutEvent, notificationFanOut } from "./notification"
import { assertProjectLive, projectIsLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

export function normalizeMilestoneName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.milestone.nameRequired")
  if (name.length > 80) throw new ValidationError("errors.common.nameTooLong")
  return name
}

export function normalizeMilestoneDescription(value: string) {
  const description = value.trim()
  if (description.length > 20_000) {
    throw new ValidationError("errors.milestone.descriptionTooLong")
  }
  return description
}

function parseTargetDate(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (!isProjectTargetDate(value)) {
    throw new ValidationError("errors.milestone.targetDateInvalid")
  }
  return value
}

async function loadProjectInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
) {
  const row = await db.query.project.findFirst({
    columns: { id: true },
    where: and(
      eq(project.id, projectId),
      eq(project.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.project.notFound")
  return row
}

async function loadMilestoneInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  milestoneId: string,
) {
  const row = await db.query.milestone.findFirst({
    where: and(
      eq(milestone.id, milestoneId),
      eq(milestone.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.milestone.notFound")
  return row
}

// Counts stay in SQL, one row per milestone. Canceled issues leave the
// scope, so doneCount / totalCount is the progress (BR-PAR-016). Quoted
// table names: without a join drizzle renders the outer id as a bare "id",
// which the subquery would resolve against `i`.
const inMilestone = sql`i.milestoneId = "milestone"."id" and i.workspaceId = "milestone"."workspaceId" and i.deletedAt is null`
const totalCount = sql<number>`(select count(*) from ${issue} as i where ${inMilestone} and i.status <> 'canceled')`
const doneCount = sql<number>`(select count(*) from ${issue} as i where ${inMilestone} and i.status = 'done')`

const milestoneColumns = {
  completedAt: milestone.completedAt,
  createdAt: milestone.createdAt,
  description: milestone.description,
  doneCount: doneCount.mapWith(Number),
  id: milestone.id,
  name: milestone.name,
  position: milestone.position,
  projectId: milestone.projectId,
  targetDate: milestone.targetDate,
  totalCount: totalCount.mapWith(Number),
  updatedAt: milestone.updatedAt,
  workspaceId: milestone.workspaceId,
}

export type MilestoneView = {
  completedAt: Date | null
  createdAt: Date
  current: boolean
  description: string
  doneCount: number
  id: string
  name: string
  position: number
  projectId: string
  status: MilestoneStatus
  targetDate: string | null
  totalCount: number
  updatedAt: Date
  workspaceId: string
}

/**
 * Milestones of one project, in manual order, with progress and the derived
 * current flag (first still-open row). The project must be in the workspace.
 */
export async function listMilestones(
  db: AppDatabase,
  input: { actor: WorkspaceActor; projectId: string },
): Promise<MilestoneView[]> {
  if (!input.projectId) throw new NotFoundError("errors.project.notFound")
  await loadProjectInWorkspace(db, input.actor, input.projectId)
  const rows = await db
    .select(milestoneColumns)
    .from(milestone)
    .where(
      and(
        eq(milestone.workspaceId, input.actor.workspaceId),
        eq(milestone.projectId, input.projectId),
      ),
    )
    .orderBy(asc(milestone.position), asc(milestone.id))
  return withMilestoneState(rows)
}

async function viewOf(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
  milestoneId: string,
) {
  const rows = await listMilestones(db, { actor, projectId })
  const row = rows.find((item) => item.id === milestoneId)
  if (!row) throw new NotFoundError("errors.milestone.notFound")
  return row
}

/**
 * Appends a milestone at the end of the project's manual order (BR-PAR-014,
 * BR-PAR-017). The position is chosen in the insert itself, so two creates
 * cannot take the same slot.
 */
export async function createMilestone(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    name: string
    now?: Date
    projectId: string
    targetDate?: string | null
  },
): Promise<MilestoneView> {
  const actor = assertWorkspaceWrite(input.actor)
  const linked = await assertProjectLive(db, actor, input.projectId)
  const name = normalizeMilestoneName(input.name)
  const description = normalizeMilestoneDescription(input.description ?? "")
  const targetDate = parseTargetDate(input.targetDate)
  const now = input.now ?? new Date()
  const id = generateId()
  const created = insertWhen(
    db,
    milestone,
    {
      completedAt: null,
      createdAt: now,
      description,
      id,
      name,
      position: sql`(select coalesce(max(${milestone.position}), -1) + 1 from ${milestone} where ${milestone.projectId} = ${linked.id} and ${milestone.workspaceId} = ${actor.workspaceId})`,
      projectId: linked.id,
      targetDate,
      updatedAt: now,
      workspaceId: actor.workspaceId,
    },
    project,
    and(
      eq(project.id, linked.id),
      projectIsLive(actor.workspaceId, linked.id),
    ) as SQL,
  ).returning({ id: milestone.id })
  const event = claimEvent(
    db,
    {
      actor,
      now,
      payload: { milestoneId: id },
      target: { id: linked.id, type: projectTargetType },
      type: "milestone.created",
    },
    milestone,
    and(
      eq(milestone.id, id),
      eq(milestone.workspaceId, actor.workspaceId),
    ) as SQL,
  )
  const [inserted] = await runAtomic(db, [created, event.insert])
  if (inserted.length !== 1) {
    await assertProjectLive(db, actor, linked.id)
    throw new ConflictError()
  }
  return viewOf(db, actor, linked.id, id)
}

/** Edits name, description and target date. Order and completion have their own commands. */
export async function updateMilestone(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    milestoneId: string
    name?: string
    now?: Date
    targetDate?: string | null
  },
): Promise<MilestoneView> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadMilestoneInWorkspace(db, actor, input.milestoneId)
  await assertProjectLive(db, actor, current.projectId)
  const updates: Partial<typeof milestone.$inferInsert> = {}
  if (input.name !== undefined) {
    const value = normalizeMilestoneName(input.name)
    if (value !== current.name) updates.name = value
  }
  if (input.description !== undefined) {
    const value = normalizeMilestoneDescription(input.description)
    if (value !== current.description) updates.description = value
  }
  if (input.targetDate !== undefined) {
    const value = parseTargetDate(input.targetDate)
    if (value !== current.targetDate) updates.targetDate = value
  }
  if (Object.keys(updates).length > 0) {
    const changedFields = ["name", "description", "targetDate"].filter(
      (field) => field in updates,
    )
    const now = input.now ?? new Date()
    updates.updatedAt = now
    const observed = [eq(milestone.updatedAt, current.updatedAt)]
    if ("name" in updates) observed.push(eq(milestone.name, current.name))
    if ("description" in updates) {
      observed.push(eq(milestone.description, current.description))
    }
    if ("targetDate" in updates) {
      observed.push(
        current.targetDate === null
          ? sql`${milestone.targetDate} is null`
          : eq(milestone.targetDate, current.targetDate),
      )
    }
    const event = claimEvent(
      db,
      {
        actor,
        now,
        payload: { fields: changedFields.join(",") },
        target: { id: current.projectId, type: projectTargetType },
        type: "milestone.updated",
      },
      milestone,
      and(
        eq(milestone.id, current.id),
        eq(milestone.workspaceId, actor.workspaceId),
        ...observed,
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      event.insert,
      db
        .update(milestone)
        .set(updates)
        .where(
          and(
            eq(milestone.id, current.id),
            eq(milestone.workspaceId, actor.workspaceId),
            event.claimed,
          ),
        )
        .returning({ id: milestone.id }),
    ])
    if (updated.length !== 1) {
      await assertProjectLive(db, actor, current.projectId)
      throw new ConflictError()
    }
  }
  return viewOf(db, actor, current.projectId, current.id)
}

/**
 * Replaces the manual order (BR-PAR-017). `milestoneIds` must be exactly the
 * project's milestones, once each. Positions are parked negative first so the
 * unique `(projectId, position)` index never sees a collision mid-update.
 */
export async function reorderMilestones(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    milestoneIds: readonly string[]
    now?: Date
    projectId: string
  },
): Promise<MilestoneView[]> {
  const actor = assertWorkspaceWrite(input.actor)
  const linked = await assertProjectLive(db, actor, input.projectId)
  const existing = await db
    .select({ id: milestone.id, position: milestone.position })
    .from(milestone)
    .where(
      and(
        eq(milestone.workspaceId, actor.workspaceId),
        eq(milestone.projectId, linked.id),
      ),
    )
    .orderBy(asc(milestone.position), asc(milestone.id))
  const ids = [...input.milestoneIds]
  const expected = new Set(existing.map((row) => row.id))
  if (
    ids.length !== expected.size ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !expected.has(id))
  ) {
    throw new ValidationError("errors.milestone.orderInvalid")
  }
  if (existing.every((row, index) => row.id === ids[index])) {
    return listMilestones(db, { actor, projectId: linked.id })
  }
  const now = input.now ?? new Date()
  const event = claimEvent(
    db,
    {
      actor,
      now,
      payload: {},
      target: { id: linked.id, type: projectTargetType },
      type: "milestone.reordered",
    },
    project,
    and(
      eq(project.id, linked.id),
      eq(project.workspaceId, actor.workspaceId),
      sql`(select count(*) from ${milestone} where ${milestone.projectId} = ${linked.id} and ${milestone.workspaceId} = ${actor.workspaceId}) = ${existing.length}`,
      ...existing.map(
        (row) =>
          sql`exists (select 1 from ${milestone} as observed where observed.id = ${row.id} and observed.projectId = ${linked.id} and observed.workspaceId = ${actor.workspaceId} and observed.position = ${row.position})`,
      ),
    ) as SQL,
  )
  const park = (id: string, slot: number) =>
    db
      .update(milestone)
      .set({ position: -(slot + 1), updatedAt: now })
      .where(
        and(
          eq(milestone.id, id),
          eq(milestone.projectId, linked.id),
          eq(milestone.workspaceId, actor.workspaceId),
          event.claimed,
        ),
      )
      .returning({ id: milestone.id })
  const place = (id: string, slot: number) =>
    db
      .update(milestone)
      .set({ position: slot, updatedAt: now })
      .where(
        and(
          eq(milestone.id, id),
          eq(milestone.projectId, linked.id),
          eq(milestone.workspaceId, actor.workspaceId),
          event.claimed,
        ),
      )
      .returning({ id: milestone.id })
  const statements = [
    ...ids.map((id, index) => park(id, index)),
    ...ids.map((id, index) => place(id, index)),
  ]
  const results = await runAtomic(db, [
    event.insert,
    ...statements,
  ] as unknown as [AtomicStatement, ...AtomicStatement[]])
  const parked = results.slice(1, ids.length + 1) as Array<unknown[]>
  const placed = results.slice(ids.length + 1, ids.length * 2 + 1) as Array<
    unknown[]
  >
  if (
    parked.some((rows) => rows.length !== 1) ||
    placed.some((rows) => rows.length !== 1)
  ) {
    await assertProjectLive(db, actor, linked.id)
    throw new ConflictError()
  }
  return listMilestones(db, { actor, projectId: linked.id })
}

/**
 * Marks the milestone completed (BR-PAR-016). Open issues stay linked.
 * A second call is a no-op: completion is a fact, not a toggle.
 */
export async function completeMilestone(
  db: AppDatabase,
  input: { actor: WorkspaceActor; milestoneId: string; now?: Date },
): Promise<MilestoneView> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadMilestoneInWorkspace(db, actor, input.milestoneId)
  await assertProjectLive(db, actor, current.projectId)
  if (current.completedAt === null) {
    const now = input.now ?? new Date()
    const event = claimEvent(
      db,
      {
        actor,
        now,
        payload: { milestoneId: current.id },
        target: { id: current.projectId, type: projectTargetType },
        type: "milestone.completed",
      },
      milestone,
      and(
        eq(milestone.id, current.id),
        eq(milestone.workspaceId, actor.workspaceId),
        sql`${milestone.completedAt} is null`,
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      event.insert,
      db
        .update(milestone)
        .set({ completedAt: now, updatedAt: now })
        .where(
          and(
            eq(milestone.id, current.id),
            eq(milestone.workspaceId, actor.workspaceId),
            sql`${milestone.completedAt} is null`,
            event.claimed,
          ),
        )
        .returning({ id: milestone.id }),
    ])
    if (updated.length !== 1) {
      await assertProjectLive(db, actor, current.projectId)
      const persisted = await loadMilestoneInWorkspace(db, actor, current.id)
      if (persisted.completedAt === null) {
        throw new ConflictError()
      }
    }
  }
  return viewOf(db, actor, current.projectId, current.id)
}

/**
 * Clears `completedAt`. An already-open milestone is unchanged and records
 * nothing. The activity catalog already has project-scoped events
 * (`project.update_posted`), so a real reopen also writes `milestone.reopened`
 * against the project. The claim is the event: a concurrent reopen cannot
 * record twice.
 */
export async function reopenMilestone(
  db: AppDatabase,
  input: { actor: WorkspaceActor; milestoneId: string; now?: Date },
): Promise<MilestoneView> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadMilestoneInWorkspace(db, actor, input.milestoneId)
  await assertProjectLive(db, actor, current.projectId)
  if (current.completedAt !== null) {
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      {
        actor,
        now,
        payload: { milestoneId: current.id },
        target: { id: current.projectId, type: projectTargetType },
        type: "milestone.reopened",
      },
      milestone,
      and(
        eq(milestone.id, current.id),
        eq(milestone.workspaceId, actor.workspaceId),
        sql`${milestone.completedAt} is not null`,
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(milestone)
        .set({ completedAt: null, updatedAt: now })
        .where(and(eq(milestone.id, current.id), claim.claimed))
        .returning({ id: milestone.id }),
      ...claim.notify,
    ])
    if (updated.length !== 1) {
      await assertProjectLive(db, actor, current.projectId)
      const persisted = await loadMilestoneInWorkspace(db, actor, current.id)
      if (persisted.completedAt !== null) throw new ConflictError()
    }
  }
  return viewOf(db, actor, current.projectId, current.id)
}

/**
 * Deletes the milestone. Each issue still linked to it records
 * `issue.milestone_changed` (`to: ""`) in the same batch, before the delete.
 * `ON DELETE SET NULL` remains the net that clears `milestoneId`.
 */
export async function deleteMilestone(
  db: AppDatabase,
  input: { actor: WorkspaceActor; milestoneId: string; now?: Date },
): Promise<{ id: string }> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadMilestoneInWorkspace(db, actor, input.milestoneId)
  await assertProjectLive(db, actor, current.projectId)
  const now = input.now ?? new Date()
  const event = claimEvent(
    db,
    {
      actor,
      now,
      payload: { milestoneId: current.id },
      target: { id: current.projectId, type: projectTargetType },
      type: "milestone.deleted",
    },
    milestone,
    and(
      eq(milestone.id, current.id),
      eq(milestone.workspaceId, actor.workspaceId),
      eq(milestone.projectId, current.projectId),
      eq(milestone.name, current.name),
      eq(milestone.description, current.description),
      eq(milestone.position, current.position),
      eq(milestone.updatedAt, current.updatedAt),
      current.targetDate === null
        ? sql`${milestone.targetDate} is null`
        : eq(milestone.targetDate, current.targetDate),
      current.completedAt === null
        ? sql`${milestone.completedAt} is null`
        : eq(milestone.completedAt, current.completedAt),
    ) as SQL,
  )
  const results = await writeMilestoneClears(
    db,
    actor,
    now,
    { milestoneId: current.id },
    [
      db
        .delete(milestone)
        .where(
          and(
            eq(milestone.id, current.id),
            eq(milestone.workspaceId, actor.workspaceId),
            event.claimed,
          ),
        )
        .returning({ id: milestone.id }),
    ],
    [event.insert],
    event.claimed,
  )
  // The delete is the only `after` statement: always the batch's last result.
  const deleted = results[results.length - 1] as Array<{ id: string }>
  if (deleted.length !== 1) {
    await assertProjectLive(db, actor, current.projectId)
    throw new ConflictError()
  }
  return { id: current.id }
}

/**
 * Project rows have no delete command: removing one cascades to its
 * milestones, and `issue.milestoneId` drops by FK. Call this first, while
 * those links are still visible, so each linked issue records
 * `issue.milestone_changed` (`to: ""`). The FK clear stays the net.
 */
export async function recordProjectMilestoneClears(
  db: AppDatabase,
  input: { actor: WorkspaceActor; now?: Date; projectId: string },
): Promise<void> {
  const actor = assertWorkspaceWrite(input.actor)
  const linked = await assertProjectLive(db, actor, input.projectId)
  const live = projectIsLive(actor.workspaceId, linked.id)
  const results = await writeMilestoneClears(
    db,
    actor,
    input.now ?? new Date(),
    {
      projectId: linked.id,
    },
    [],
    [
      db
        .select({ id: project.id })
        .from(project)
        .where(and(eq(project.id, linked.id), live)),
    ],
    live,
  )
  if ((results[0] as Array<{ id: string }>).length !== 1) {
    await assertProjectLive(db, actor, linked.id)
    throw new ConflictError()
  }
}

const projectTargetType = "project"

/** A v4-shaped UUID minted by SQLite, one per row of an `INSERT … SELECT`. */
const sqlUuid = sql`lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`

type MilestoneClearScope = { milestoneId: string } | { projectId: string }

function clearScopeWhere(
  actor: WorkspaceActor,
  scope: MilestoneClearScope,
): SQL {
  // Trashed issues are not rewritten here (and get no `issue.milestone_changed`
  // for it): the FK clear of their `milestoneId` stays the net.
  const trashed = isNull(issue.deletedAt)
  const linked =
    "milestoneId" in scope
      ? and(
          eq(issue.milestoneId, scope.milestoneId),
          trashed,
          sql`exists (select 1 from ${milestone} where ${milestone.id} = ${scope.milestoneId} and ${milestone.workspaceId} = ${actor.workspaceId})`,
        )
      : sql`${issue.milestoneId} in (select ${milestone.id} from ${milestone} where ${milestone.projectId} = ${scope.projectId} and ${milestone.workspaceId} = ${actor.workspaceId}) and ${issue.deletedAt} is null`
  return and(eq(issue.workspaceId, actor.workspaceId), linked) as SQL
}

function clearedFromMatch(
  actor: WorkspaceActor,
  scope: MilestoneClearScope,
): SQL {
  if ("milestoneId" in scope) {
    return sql`json_extract(${fanOutEvent.payload}, '$.from') = ${scope.milestoneId}`
  }
  return sql`json_extract(${fanOutEvent.payload}, '$.from') in (select ${milestone.id} from ${milestone} where ${milestone.projectId} = ${scope.projectId} and ${milestone.workspaceId} = ${actor.workspaceId})`
}

/**
 * One `issue.milestone_changed` per issue the scope still links, then the
 * inbox fan-out of those rows, then `after` (the milestone delete). Column
 * order of the insert follows `activity_event`. The payload's `from` is the
 * milestone id read before the FK clear.
 */
function writeMilestoneClears(
  db: AppDatabase,
  actor: WorkspaceActor,
  now: Date,
  scope: MilestoneClearScope,
  after: AtomicStatement[] = [],
  before: AtomicStatement[] = [],
  guard?: SQL,
) {
  const payload = sql`json_object('from', ${issue.milestoneId}, 'to', '')`
  const scopeWhere = guard
    ? and(clearScopeWhere(actor, scope), guard)
    : clearScopeWhere(actor, scope)
  const events = db
    .insert(activityEvent)
    .select(
      sql`select ${actor.credentialId ?? null}, ${actor.kind}, ${actor.userId}, ${now.getTime()}, ${sqlUuid}, ${issue.id}, ${payload}, ${issue.id}, 'issue', 'issue.milestone_changed', ${actor.workspaceId} from ${issue} where ${scopeWhere}`,
    )
  const fanOut = notificationFanOut(db, {
    actor,
    events: sql`${fanOutEvent.workspaceId} = ${actor.workspaceId} and ${fanOutEvent.type} = 'issue.milestone_changed' and ${fanOutEvent.actorUserId} = ${actor.userId} and ${fanOutEvent.createdAt} = ${now.getTime()} and json_extract(${fanOutEvent.payload}, '$.to') = '' and ${clearedFromMatch(actor, scope)} and (${guard ?? sql`1`})`,
    now,
  })
  const statements = [...before, events, ...fanOut.statements, ...after]
  return runAtomic(
    db,
    statements as unknown as [AtomicStatement, ...AtomicStatement[]],
  )
}
