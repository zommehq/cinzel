import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNull,
  notInArray,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  type CycleDates,
  cycleNameMax,
  cyclesPerTeamMax,
  isCycleRange,
  suggestNextCycleDates,
  todayIsoDate,
} from "@/lib/cycle-fields"
import { generateId } from "@/server/db/id"
import { activityEvent, cycle, issue, team } from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  activityWhen,
  assertIssueNotDeleted,
  claimEvent,
  loadIssueInWorkspace,
} from "./issue"
import { fanOutEvent, notificationFanOut } from "./notification"
import type { AppDatabase } from "./types"

/** Statuses that stay behind when a cycle is completed. */
const closedStatuses = ["done", "canceled"] as const

function normalizeName(value: string | null | undefined): string | null {
  const name = value?.trim() ?? ""
  if (name.length > cycleNameMax) {
    throw new ValidationError("errors.cycle.nameTooLong")
  }
  return name.length > 0 ? name : null
}

function parseDates(dates: CycleDates): CycleDates {
  if (!isCycleRange(dates)) {
    throw new ValidationError("errors.cycle.datesInvalid")
  }
  return dates
}

type TeamRef = { teamId: string; workspaceId: string }

/**
 * No other cycle of the team meets `[startDate, endDate]`; evaluated by the
 * batch at write time, so two concurrent creates cannot both land. Every
 * cycle predicate carries the workspace beside the team: the pair is what
 * the composite FK guarantees, and nothing is trusted by team id alone.
 */
function noOverlap(ref: TeamRef, dates: CycleDates) {
  return sql`not exists (select 1 from ${cycle} as o where o.teamId = ${ref.teamId} and o.workspaceId = ${ref.workspaceId} and o.startDate <= ${dates.endDate} and o.endDate >= ${dates.startDate})`
}

/** The team is still under its cycle quota (`errors.cycle.tooMany` past it). */
function underCycleQuota(ref: TeamRef) {
  return sql`(select count(*) from ${cycle} as q where q.teamId = ${ref.teamId} and q.workspaceId = ${ref.workspaceId}) < ${cyclesPerTeamMax}`
}

export async function loadCycleInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  cycleId: string,
) {
  const row = await db.query.cycle.findFirst({
    where: and(eq(cycle.id, cycleId), eq(cycle.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.cycle.notFound")
  return row
}

async function loadTeamInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  teamId: string,
) {
  const row = await db.query.team.findFirst({
    columns: { id: true, key: true, name: true },
    where: and(eq(team.id, teamId), eq(team.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.team.notFound")
  return row
}

/** The cycle of the team that ends last, whatever its state. */
async function loadLastCycle(db: AppDatabase, ref: TeamRef) {
  return db.query.cycle.findFirst({
    columns: { endDate: true, id: true },
    orderBy: [desc(cycle.endDate)],
    where: and(
      eq(cycle.teamId, ref.teamId),
      eq(cycle.workspaceId, ref.workspaceId),
    ),
  })
}

async function findOverlap(db: AppDatabase, ref: TeamRef, dates: CycleDates) {
  const rows = await db
    .select({
      endDate: cycle.endDate,
      id: cycle.id,
      startDate: cycle.startDate,
    })
    .from(cycle)
    .where(
      and(
        eq(cycle.teamId, ref.teamId),
        eq(cycle.workspaceId, ref.workspaceId),
        sql`${cycle.startDate} <= ${dates.endDate}`,
        sql`${cycle.endDate} >= ${dates.startDate}`,
      ),
    )
    .limit(1)
  return rows[0] ?? null
}

async function countCycles(db: AppDatabase, ref: TeamRef) {
  const [row] = await db
    .select({ value: count() })
    .from(cycle)
    .where(
      and(eq(cycle.teamId, ref.teamId), eq(cycle.workspaceId, ref.workspaceId)),
    )
  return row?.value ?? 0
}

/**
 * The statements that create one cycle: the team's `cycleSequence` bump and
 * the row (number read from the bumped team), both guarded by "team in the
 * workspace, under quota, no overlapping cycle" plus any caller `guard`, so
 * a concurrent create on the same dates bumps nothing and inserts nothing.
 * Column order follows the table definition (`insertWhen` maps positionally).
 */
function createCycleStatements(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    dates: CycleDates
    /** Extra condition evaluated by the batch (e.g. "the cycle being completed is still open"). */
    guard?: SQL
    id: string
    name: string | null
    now: Date
    teamId: string
  },
) {
  const ref = { teamId: input.teamId, workspaceId: input.actor.workspaceId }
  const guard = and(
    eq(team.id, input.teamId),
    eq(team.workspaceId, input.actor.workspaceId),
    underCycleQuota(ref),
    noOverlap(ref, input.dates),
    input.guard,
  ) as SQL
  return [
    db
      .update(team)
      .set({
        cycleSequence: sql`${team.cycleSequence} + 1`,
        updatedAt: input.now,
      })
      .where(guard),
    insertWhen(
      db,
      cycle,
      {
        completedAt: null,
        createdAt: input.now,
        endDate: input.dates.endDate,
        id: input.id,
        name: input.name,
        number: team.cycleSequence,
        startDate: input.dates.startDate,
        teamId: input.teamId,
        updatedAt: input.now,
        workspaceId: input.actor.workspaceId,
      },
      team,
      guard,
    ).returning({ id: cycle.id, number: cycle.number }),
    activityWhen(
      db,
      {
        actor: input.actor,
        now: input.now,
        payload: {
          endDate: input.dates.endDate,
          startDate: input.dates.startDate,
          teamId: input.teamId,
        },
        target: { id: input.id, type: "cycle" },
        type: "cycle.created",
      },
      cycle,
      eq(cycle.id, input.id),
    ),
  ] as const
}

/**
 * Creates a cycle by hand. Without dates the next Monday-to-Sunday week
 * after the team's last cycle is used (`suggestNextCycleDates`); with dates
 * both are required, `start ≤ end`, and no cycle of the team may overlap.
 */
export async function createCycle(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    endDate?: string | null
    name?: string | null
    now?: Date
    startDate?: string | null
    teamId: string
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  if (!input.teamId) throw new ValidationError("errors.cycle.teamRequired")
  await loadTeamInWorkspace(db, actor, input.teamId)
  const ref = { teamId: input.teamId, workspaceId: actor.workspaceId }
  const name = normalizeName(input.name)
  const now = input.now ?? new Date()
  let dates: CycleDates
  if (input.startDate || input.endDate) {
    if (!input.startDate || !input.endDate) {
      throw new ValidationError("errors.cycle.datesInvalid")
    }
    dates = parseDates({ endDate: input.endDate, startDate: input.startDate })
  } else {
    const last = await loadLastCycle(db, ref)
    dates = suggestNextCycleDates(last ?? null, todayIsoDate(now))
  }
  if ((await countCycles(db, ref)) >= cyclesPerTeamMax) {
    throw new ValidationError("errors.cycle.tooMany")
  }
  if (await findOverlap(db, ref, dates)) {
    throw new ValidationError("errors.cycle.overlap")
  }
  const id = generateId()
  const [, inserted] = await runAtomic(
    db,
    createCycleStatements(db, {
      actor,
      dates,
      id,
      name,
      now,
      teamId: input.teamId,
    }),
  )
  const row = inserted[0]
  if (!row) {
    // Nothing landed: name the guard that failed from the fresh state.
    if (await findOverlap(db, ref, dates)) {
      throw new ValidationError("errors.cycle.overlap")
    }
    if ((await countCycles(db, ref)) >= cyclesPerTeamMax) {
      throw new ValidationError("errors.cycle.tooMany")
    }
    throw new NotFoundError("errors.team.notFound")
  }
  return {
    completedAt: null,
    endDate: dates.endDate,
    id: row.id,
    name,
    number: row.number,
    startDate: dates.startDate,
    teamId: input.teamId,
  }
}

// Aggregates over the cycle's issues, in SQL, one row per cycle whatever the
// page size. Canceled issues leave the scope so `scope - done` is what is
// still open; estimates sum the same rows. Trashed issues leave every
// aggregate (the trash is the only read where they show). The outer
// columns are spelled
// out: without a join drizzle renders `${cycle.id}` as a bare `"id"`, which
// the correlated subquery would resolve against `i`.
const inCycle = sql`i.cycleId = "cycle"."id" and i.workspaceId = "cycle"."workspaceId" and i.deletedAt is null`
const scope = sql<number>`(select count(*) from ${issue} as i where ${inCycle} and i.status <> 'canceled')`
const totalIssues = sql<number>`(select count(*) from ${issue} as i where ${inCycle})`
const done = sql<number>`(select count(*) from ${issue} as i where ${inCycle} and i.status = 'done')`
const estimateScope = sql<number>`(select coalesce(sum(i.estimate), 0) from ${issue} as i where ${inCycle} and i.status <> 'canceled')`
const estimateDone = sql<number>`(select coalesce(sum(i.estimate), 0) from ${issue} as i where ${inCycle} and i.status = 'done')`
// BR-PAR-026, same scan shape as `scope` / `done`: done counts 1,
// in_progress counts 0.25, canceled is outside the denominator.
const successRate = sql<number | null>`(
  select case
    when coalesce(sum(case when i.status <> 'canceled' then 1 else 0 end), 0) = 0 then null
    else (
      sum(case when i.status = 'done' then 1.0 else 0.0 end)
      + 0.25 * sum(case when i.status = 'in_progress' then 1.0 else 0.0 end)
    ) / sum(case when i.status <> 'canceled' then 1.0 else 0.0 end)
  end
  from ${issue} as i
  where ${inCycle}
)`.mapWith((value: unknown) =>
  value === null || value === undefined ? null : Number(value),
)

const cycleView = {
  completedAt: cycle.completedAt,
  createdAt: cycle.createdAt,
  done: done.mapWith(Number),
  endDate: cycle.endDate,
  estimateDone: estimateDone.mapWith(Number),
  estimateScope: estimateScope.mapWith(Number),
  id: cycle.id,
  name: cycle.name,
  number: cycle.number,
  scope: scope.mapWith(Number),
  successRate,
  startDate: cycle.startDate,
  teamId: cycle.teamId,
  totalIssues: totalIssues.mapWith(Number),
  updatedAt: cycle.updatedAt,
}

/** Cycles of one team, newest first, with progress in issues and estimate. */
export async function listCycles(
  db: AppDatabase,
  input: { actor: WorkspaceActor; teamId: string },
) {
  if (!input.teamId) throw new ValidationError("errors.cycle.teamRequired")
  await loadTeamInWorkspace(db, input.actor, input.teamId)
  return db
    .select(cycleView)
    .from(cycle)
    .where(
      and(
        eq(cycle.workspaceId, input.actor.workspaceId),
        eq(cycle.teamId, input.teamId),
      ),
    )
    .orderBy(desc(cycle.startDate), desc(cycle.number))
}

export type CycleView = Awaited<ReturnType<typeof listCycles>>[number]

export async function getCycle(
  db: AppDatabase,
  input: { actor: WorkspaceActor; cycleId: string },
) {
  const rows = await db
    .select({ ...cycleView, teamKey: team.key, teamName: team.name })
    .from(cycle)
    .innerJoin(
      team,
      and(eq(team.id, cycle.teamId), eq(team.workspaceId, cycle.workspaceId)),
    )
    .where(
      and(
        eq(cycle.id, input.cycleId),
        eq(cycle.workspaceId, input.actor.workspaceId),
      ),
    )
    .limit(1)
  const row = rows[0]
  if (!row) throw new NotFoundError("errors.cycle.notFound")
  return row
}

/** Guard: the target cycle still exists, open, in the issue's team. */
function openCycleOfTeam(cycleId: string, workspaceId: string) {
  return sql`exists (select 1 from ${cycle} as c where c.id = ${cycleId} and c.workspaceId = ${workspaceId} and c.teamId = ${issue.teamId} and c.completedAt is null)`
}

/**
 * Moves an issue into a cycle of its own team, or out of any cycle. Entering
 * a cycle promotes `backlog` to `todo` (planned work is no longer backlog);
 * leaving one never touches the status. The cycle event doubles as the
 * claim on the cycle observed at load; the status event only lands when the
 * row was still `backlog` at write time, and the update itself re-checks the
 * target cycle, so the trail never records a move that did not happen.
 */
export async function setIssueCycle(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    cycleId: string | null
    issueId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  let current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (input.cycleId) {
      const target = await loadCycleInWorkspace(db, actor, input.cycleId)
      if (target.teamId !== current.teamId) {
        throw new ValidationError("errors.cycle.teamMismatch")
      }
      if (target.completedAt !== null) {
        throw new ValidationError("errors.cycle.alreadyCompleted")
      }
    }
    const cycleId = input.cycleId
    if (current.cycleId === cycleId) {
      return { cycleId, id: current.id, status: current.status }
    }
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: { from: current.cycleId ?? "", to: cycleId ?? "" },
        type: "issue.cycle_changed",
      },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        current.cycleId === null
          ? isNull(issue.cycleId)
          : eq(issue.cycleId, current.cycleId),
        cycleId === null
          ? undefined
          : openCycleOfTeam(cycleId, actor.workspaceId),
      ) as SQL,
    )
    const promote = cycleId !== null
    // Recorded before the update, while the row still says `backlog`.
    const promoted = claimEvent(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: { from: "backlog", to: "todo" },
        type: "issue.status_changed",
      },
      issue,
      and(
        eq(issue.id, current.id),
        claim.claimed,
        promote ? eq(issue.status, "backlog") : sql`0`,
      ) as SQL,
    )
    const [, , updated] = await runAtomic(db, [
      claim.insert,
      promoted.insert,
      db
        .update(issue)
        .set({
          cycleId,
          status: promote
            ? sql`case when ${issue.status} = 'backlog' then 'todo' else ${issue.status} end`
            : undefined,
          updatedAt: now,
        })
        .where(and(eq(issue.id, current.id), claim.claimed))
        .returning({ status: issue.status }),
      ...claim.notify,
      ...promoted.notify,
    ])
    const row = updated[0]
    if (row) return { cycleId, id: current.id, status: row.status }
    // The claim missed: the cycle or the target moved between the checks
    // above and the batch. Re-read; a trash that won the race is the
    // precise error (the claim itself demands the row still alive), and
    // otherwise the next round names the precise error or retries from the
    // cycle that actually stands.
    current = await loadIssueInWorkspace(db, actor, current.id)
    assertIssueNotDeleted(current)
  }
  throw new ConflictError()
}

export type CycleRollover = "next" | "backlog" | (string & {})

/** The earliest open cycle of the team that starts after `afterDate`. */
async function findNextOpenCycle(
  db: AppDatabase,
  ref: TeamRef,
  afterDate: string,
) {
  return db.query.cycle.findFirst({
    columns: { id: true },
    orderBy: [asc(cycle.startDate)],
    where: and(
      eq(cycle.teamId, ref.teamId),
      eq(cycle.workspaceId, ref.workspaceId),
      isNull(cycle.completedAt),
      gt(cycle.startDate, afterDate),
    ),
  })
}

/**
 * Closes a cycle and rolls its open issues (not done, not canceled) over:
 * to the next open cycle of the team (`"next"`, created after the last
 * cycle when none exists), to a given open cycle of the team, or out of any
 * cycle (`"backlog"`, status untouched).
 *
 * One batch of constant size whatever the number of issues: the completion
 * event is the claim on the still-open cycle (the next cycle, when created
 * here, hangs on that same condition), the issue events come from one
 * `INSERT … SELECT` over the open issues of the cycle, and the move is one
 * `UPDATE` over the same predicate right after it, so audited and moved
 * rows are the same set as of the batch, not as of an earlier read. A
 * failure anywhere leaves the cycle open and every issue where it was.
 *
 * When a planned creation of the next cycle misses its guard because a
 * concurrent create just made that next cycle, the rollover is re-planned
 * once with it as the target; `errors.cycle.tooMany` is only raised when
 * the quota is full and no open next cycle exists.
 */
export async function completeCycle(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    cycleId: string
    now?: Date
    rollover: CycleRollover
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadCycleInWorkspace(db, actor, input.cycleId)
  if (current.completedAt !== null) {
    throw new ValidationError("errors.cycle.alreadyCompleted")
  }
  const ref = { teamId: current.teamId, workspaceId: actor.workspaceId }
  const now = input.now ?? new Date()
  const today = todayIsoDate(now)
  const currentOpen = sql`exists (select 1 from ${cycle} as k where k.id = ${current.id} and k.workspaceId = ${actor.workspaceId} and k.completedAt is null)`

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let targetId: string | null = null
    let creation: ReturnType<typeof createCycleStatements> | null = null
    if (input.rollover === "next") {
      const next = await findNextOpenCycle(db, ref, current.endDate)
      if (next) {
        targetId = next.id
      } else {
        // After the team's last cycle (this one or a later one), so the new
        // week can never overlap an existing cycle. Created only while this
        // cycle is still open: a completion that loses the race creates
        // nothing.
        if ((await countCycles(db, ref)) >= cyclesPerTeamMax) {
          throw new ValidationError("errors.cycle.tooMany")
        }
        const last = await loadLastCycle(db, ref)
        const dates = suggestNextCycleDates(last ?? null, today)
        targetId = generateId()
        creation = createCycleStatements(db, {
          actor,
          dates,
          guard: currentOpen,
          id: targetId,
          name: null,
          now,
          teamId: current.teamId,
        })
      }
    } else if (input.rollover !== "backlog") {
      const target = await loadCycleInWorkspace(db, actor, input.rollover)
      if (target.teamId !== current.teamId) {
        throw new ValidationError("errors.cycle.teamMismatch")
      }
      if (target.completedAt !== null || target.id === current.id) {
        throw new ValidationError("errors.cycle.alreadyCompleted")
      }
      targetId = target.id
    }

    const claim = claimEvent(
      db,
      {
        actor,
        now,
        payload: { rollover: targetId ?? "", teamId: current.teamId },
        target: { id: current.id, type: "cycle" },
        type: "cycle.completed",
      },
      cycle,
      and(
        eq(cycle.id, current.id),
        eq(cycle.workspaceId, actor.workspaceId),
        eq(cycle.teamId, current.teamId),
        isNull(cycle.completedAt),
        targetId === null
          ? undefined
          : sql`exists (select 1 from ${cycle} as c where c.id = ${targetId} and c.teamId = ${cycle.teamId} and c.workspaceId = ${cycle.workspaceId} and c.completedAt is null)`,
      ) as SQL,
    )
    // The rows this batch moves: open issues of this cycle (team and
    // workspace spelled out) once the claim landed. Events and update share
    // it. Trashed issues stay where they are: the trash is not part of the
    // cycle's open work.
    const stillOpen = and(
      eq(issue.cycleId, current.id),
      eq(issue.teamId, current.teamId),
      eq(issue.workspaceId, actor.workspaceId),
      notInArray(issue.status, [...closedStatuses]),
      isNull(issue.deletedAt),
      claim.claimed,
    ) as SQL
    const core = [
      claim.insert,
      db
        .update(cycle)
        .set({ completedAt: now, updatedAt: now })
        .where(and(eq(cycle.id, current.id), claim.claimed)),
      rolloverEvents(db, {
        actor,
        claimId: claim.id,
        from: current.id,
        now,
        to: targetId,
        where: stillOpen,
      }),
      // `returning` is the count: the rows this very statement moved, with
      // no second read over the audit trail.
      db
        .update(issue)
        .set({ cycleId: targetId, updatedAt: now })
        .where(stillOpen)
        .returning({ id: issue.id }),
      // Inbox rows for every `issue.cycle_changed` of this attempt, found
      // by the claim id their payload carries; one statement, no loop.
      ...rolloverFanOut(db, { actor, claimId: claim.id, now }),
    ] as const
    // The target must exist before the claim checks for it.
    const moved = creation
      ? (await runAtomic(db, [...creation, ...core]))[6]
      : (await runAtomic(db, core))[3]
    // This call won only if its own claim row exists: two calls can share a
    // millisecond, so `completedAt` alone cannot tell them apart.
    const won = await db.query.activityEvent.findFirst({
      columns: { id: true },
      where: eq(activityEvent.id, claim.id),
    })
    if (won) {
      return {
        completedAt: now,
        id: current.id,
        rolledOver: moved.length,
        targetId,
      }
    }
    const fresh = await loadCycleInWorkspace(db, actor, current.id)
    if (fresh.completedAt !== null) {
      throw new ValidationError("errors.cycle.alreadyCompleted")
    }
    if (!creation) break
    // The planned creation did not land. If a concurrent create just made
    // the next cycle, the next round rolls over into it; only a full quota
    // with no open next cycle is the permanent cause.
    if (await findNextOpenCycle(db, ref, current.endDate)) continue
    if ((await countCycles(db, ref)) >= cyclesPerTeamMax) {
      throw new ValidationError("errors.cycle.tooMany")
    }
    break
  }
  throw new ConflictError()
}

function rolloverFanOut(
  db: AppDatabase,
  input: { actor: WorkspaceActor; claimId: string; now: Date },
) {
  const fanOut = notificationFanOut(db, {
    actor: input.actor,
    events: sql`${fanOutEvent.type} = 'issue.cycle_changed' and json_extract(${fanOutEvent.payload}, '$.claim') = ${input.claimId}`,
    now: input.now,
  })
  return fanOut.statements
}

/** A v4-shaped UUID minted by SQLite, one per row of an `INSERT … SELECT`. */
const sqlUuid = sql`lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`

/**
 * One `issue.cycle_changed` per issue matched by `where`, written by a
 * single `INSERT … SELECT` so the audited set is exactly what the batch
 * sees. The claim id travels in the payload: it is how the caller counts
 * the rows this attempt moved. Column order follows `activity_event`.
 */
function rolloverEvents(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    claimId: string
    from: string
    now: Date
    to: string | null
    where: SQL
  },
) {
  const payload = sql`json_object('claim', ${input.claimId}, 'from', ${input.from}, 'to', ${input.to ?? ""})`
  return db
    .insert(activityEvent)
    .select(
      sql`select ${input.actor.credentialId ?? null}, ${input.actor.kind}, ${input.actor.userId}, ${input.now.getTime()}, ${sqlUuid}, ${issue.id}, ${payload}, ${issue.id}, 'issue', 'issue.cycle_changed', ${input.actor.workspaceId} from ${issue} where ${input.where}`,
    )
}

export async function deleteCycle(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    cycleId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadCycleInWorkspace(db, actor, input.cycleId)
  if (current.completedAt !== null) {
    throw new ValidationError("errors.cycle.cannotDeleteCompleted")
  }
  const now = input.now ?? new Date()
  const workspaceId = actor.workspaceId

  // Find issues in this cycle (any status) to record per-issue events.
  // Trashed issues are skipped: no rewrite and no event on a trashed row.
  const issues = await db
    .select({ id: issue.id })
    .from(issue)
    .where(
      and(
        eq(issue.cycleId, current.id),
        eq(issue.teamId, current.teamId),
        eq(issue.workspaceId, workspaceId),
        isNull(issue.deletedAt),
      ),
    )

  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { issuesAffected: issues.length, teamId: current.teamId },
      target: { id: current.id, type: "cycle" },
      type: "cycle.deleted",
    },
    cycle,
    and(
      eq(cycle.id, current.id),
      eq(cycle.workspaceId, workspaceId),
      isNull(cycle.completedAt),
    ) as SQL,
  )

  // Per-issue cycle_changed events (from cycle to null), one per affected
  // issue, using the same raw-SQL pattern as `rolloverEvents`. Trashed
  // issues are left in the cycle row untouched: the trash is outside the
  // cycle's open work, and a trashed row takes no rewrites or events.
  const stillInCycle = and(
    eq(issue.cycleId, current.id),
    eq(issue.teamId, current.teamId),
    eq(issue.workspaceId, workspaceId),
    isNull(issue.deletedAt),
    claim.claimed,
  ) as SQL
  const issueEventsSql = db
    .insert(activityEvent)
    .select(
      sql`select ${actor.credentialId ?? null}, ${actor.kind}, ${actor.userId}, ${now.getTime()}, ${sqlUuid}, ${issue.id}, json_object('claim', ${claim.id}, 'from', ${current.id}, 'to', ''), ${issue.id}, 'issue', 'issue.cycle_changed', ${workspaceId} from ${issue} where ${stillInCycle}`,
    )

  const statements = [
    claim.insert,
    issueEventsSql,
    // Clear the cycle from affected issues.
    db.update(issue).set({ cycleId: null, updatedAt: now }).where(stillInCycle),
    // Delete the cycle row.
    db
      .delete(cycle)
      .where(
        and(
          eq(cycle.id, current.id),
          eq(cycle.workspaceId, workspaceId),
          claim.claimed,
        ) as SQL,
      ),
  ] as const

  await runAtomic(db, statements)

  // Verify the claim landed (the delete is the proof).
  const row = await db.query.cycle.findFirst({
    columns: { id: true },
    where: eq(cycle.id, current.id),
  })
  if (row) {
    throw new ConflictError()
  }

  return { deleted: true, id: current.id, issuesAffected: issues.length }
}
