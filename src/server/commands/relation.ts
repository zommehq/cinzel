import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm"
import {
  isRelationType,
  issueRelationsMax,
  type RelationType,
} from "@/lib/issue-fields"
import { generateId } from "@/server/db/id"
import { activityEvent, issue, issueRelation } from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  assertIssueNotDeleted,
  claimEvent,
  loadIssueInWorkspace,
  loadRelationsForIssue,
  sqlNowMs,
} from "./issue"
import type { AppDatabase } from "./types"

function parseType(value: string): RelationType {
  if (!isRelationType(value)) {
    throw new ValidationError("errors.issue.relationInvalid")
  }
  return value
}

/** Rows of the workspace touching `issueId` from either side. */
function relationsOf(workspaceId: string, issueId: string) {
  return sql`select count(*) from ${issueRelation} as r where r.workspaceId = ${workspaceId} and (r.issueId = ${issueId} or r.relatedIssueId = ${issueId})`
}

/** The pairs (from, to) that make `type` between the two issues already exist. */
function pairsFor(type: RelationType, issueId: string, relatedIssueId: string) {
  return type === "related"
    ? [
        [issueId, relatedIssueId],
        [relatedIssueId, issueId],
      ]
    : [[issueId, relatedIssueId]]
}

async function findExisting(
  db: AppDatabase,
  workspaceId: string,
  type: RelationType,
  pairs: string[][],
) {
  return db.query.issueRelation.findFirst({
    columns: { id: true },
    where: and(
      eq(issueRelation.workspaceId, workspaceId),
      eq(issueRelation.type, type),
      inArray(
        issueRelation.issueId,
        pairs.map(([from]) => from ?? ""),
      ),
      inArray(
        issueRelation.relatedIssueId,
        pairs.map(([, to]) => to ?? ""),
      ),
    ),
  })
}

/**
 * Adds a directed relation from `issueId` to `relatedIssueId`. `related` is
 * symmetric, so the reverse row counts as existing too. `duplicate` also
 * cancels `issueId` (the duplicate) unless it is already closed. The row,
 * its event, the cancellation and its event are one batch: the insert is
 * conditioned on the pair still being free and both issues under
 * `issueRelationsMax`, and every later statement on the row having landed.
 */
export async function addIssueRelation(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    now?: Date
    relatedIssueId: string
    type: string
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const type = parseType(input.type)
  if (input.issueId === input.relatedIssueId) {
    throw new ValidationError("errors.issue.relationSelf")
  }
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  const related = await db.query.issue.findFirst({
    columns: { deletedAt: true, id: true, key: true },
    where: and(
      eq(issue.id, input.relatedIssueId),
      eq(issue.workspaceId, actor.workspaceId),
    ),
  })
  if (!related) throw new NotFoundError("errors.issue.notFound")
  // A relation touching a trashed issue is a write on it: refused in both
  // directions, and the existing rows stay untouched until the issue is
  // restored (removeIssueRelation guards the same ends).
  if (related.deletedAt !== null) {
    throw new ValidationError("errors.issue.deleted")
  }
  const pairs = pairsFor(type, current.id, related.id)
  if (await findExisting(db, actor.workspaceId, type, pairs)) {
    throw new ValidationError("errors.issue.relationExists")
  }
  const now = input.now ?? new Date()
  // Stamped by SQLite when the batch runs unless a test injects `now`: the
  // cancel decides on the status it finds inside the batch, so its event
  // (and the relation) must sort after the transition it observed.
  const stamp = input.now ?? sqlNowMs
  const stamped = input.now ? {} : { createdAt: sqlNowMs }
  const id = generateId()
  const workspaceId = actor.workspaceId
  const pairFree = sql`not exists (select 1 from ${issueRelation} as e where e.workspaceId = ${workspaceId} and e.type = ${type} and (${sql.join(
    pairs.map(
      ([from, to]) => sql`(e.issueId = ${from} and e.relatedIssueId = ${to})`,
    ),
    sql` or `,
  )}))`
  const guard = and(
    eq(issue.id, current.id),
    eq(issue.workspaceId, workspaceId),
    // Both ends must still be alive at write time: a relation touching a
    // trashed issue is a write on it, so a trash landing after the pre-read
    // loses the whole batch (no row, no cancel, no events).
    isNull(issue.deletedAt),
    sql`exists (select 1 from ${issue} as o where o.id = ${related.id} and o.workspaceId = ${workspaceId} and o.deletedAt is null)`,
    pairFree,
    sql`(${relationsOf(workspaceId, current.id)}) < ${issueRelationsMax}`,
    sql`(${relationsOf(workspaceId, related.id)}) < ${issueRelationsMax}`,
  ) as SQL
  const landed = eq(issueRelation.id, id)
  // The cancel decides on the status in force inside the batch, not on the
  // one observed at load: any transition that still leaves the issue open
  // (todo → in_progress, say) is cancelled and the event names it as `from`;
  // only `done`/`canceled` landing meanwhile are preserved, with no event.
  const cancel = claimEvent(
    db,
    {
      actor,
      issueId: current.id,
      now,
      type: "issue.status_changed",
    },
    issue,
    and(
      eq(issue.id, current.id),
      isNull(issue.deletedAt),
      sql`${issue.status} not in ('done', 'canceled')`,
      sql`exists (select 1 from ${issueRelation} where ${landed})`,
    ) as SQL,
    {
      ...stamped,
      payload: sql`json_object('from', ${issue.status}, 'to', 'canceled')`,
    },
  )
  // The `issue.relation_added` event, conditioned on the relation row landing.
  const added = claimEvent(
    db,
    {
      actor,
      issueId: current.id,
      now,
      payload: {
        relatedIssueId: related.id,
        relatedIssueKey: related.key,
        type,
      },
      type: "issue.relation_added",
    },
    issueRelation,
    landed,
    stamped,
  )
  const [inserted] = await runAtomic(db, [
    // Column order follows the table definition (`insertWhen` maps positionally).
    insertWhen(
      db,
      issueRelation,
      {
        createdAt: stamp,
        id,
        issueId: current.id,
        relatedIssueId: related.id,
        type,
        workspaceId,
      },
      issue,
      guard,
    ).returning({ id: issueRelation.id }),
    added.insert,
    ...(type === "duplicate"
      ? ([
          cancel.insert,
          db
            .update(issue)
            .set({ status: "canceled", updatedAt: stamp })
            .where(and(eq(issue.id, current.id), cancel.claimed)),
        ] as const)
      : []),
    ...added.notify,
    ...(type === "duplicate" ? cancel.notify : []),
  ])
  if (inserted.length === 0) {
    // The guard failed at write time: name the reason from the fresh state.
    if (await findExisting(db, workspaceId, type, pairs)) {
      throw new ValidationError("errors.issue.relationExists")
    }
    // A trashed end loses the atomic alive guard: the fresh refusal, and the
    // row (if any landed earlier) stays until the issue is restored. A
    // missing end is NOT trashed: only an existing, trashed row answers
    // `errors.issue.deleted`; absence falls through to the pre-existing
    // workspace refusals below.
    const freshEnds = await Promise.all(
      [current.id, related.id].map((issueId) =>
        db.query.issue.findFirst({
          columns: { deletedAt: true, id: true },
          where: and(eq(issue.id, issueId), eq(issue.workspaceId, workspaceId)),
        }),
      ),
    )
    if (freshEnds.some((row) => row && row.deletedAt !== null)) {
      throw new ValidationError("errors.issue.deleted")
    }
    await loadIssueInWorkspace(db, actor, related.id)
    await loadIssueInWorkspace(db, actor, current.id)
    throw new ValidationError("errors.issue.tooManyRelations")
  }
  return { id, issueId: current.id, relatedIssueId: related.id, type }
}

export async function removeIssueRelation(
  db: AppDatabase,
  input: { actor: WorkspaceActor; now?: Date; relationId: string },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await db.query.issueRelation.findFirst({
    where: and(
      eq(issueRelation.id, input.relationId),
      eq(issueRelation.workspaceId, actor.workspaceId),
    ),
  })
  if (!current) throw new NotFoundError("errors.common.notFound")
  // Removing the row would still be a write on either end; a trashed end
  // keeps its relations untouched until it is restored.
  const from = await loadIssueInWorkspace(db, actor, current.issueId)
  assertIssueNotDeleted(from)
  const to = await loadIssueInWorkspace(db, actor, current.relatedIssueId)
  assertIssueNotDeleted(to)
  const now = input.now ?? new Date()
  // The event claims the row while it still exists and both ends are still
  // alive; the delete is conditioned on the claim, so a concurrent removal
  // records once and a trash that wins the race keeps the row untouched.
  const claim = claimEvent(
    db,
    {
      actor,
      issueId: current.issueId,
      now,
      payload: { relatedIssueId: current.relatedIssueId, type: current.type },
      type: "issue.relation_removed",
    },
    issueRelation,
    and(
      eq(issueRelation.id, current.id),
      eq(issueRelation.workspaceId, actor.workspaceId),
      sql`exists (select 1 from ${issue} as a where a.id = ${current.issueId} and a.workspaceId = ${actor.workspaceId} and a.deletedAt is null)`,
      sql`exists (select 1 from ${issue} as b where b.id = ${current.relatedIssueId} and b.workspaceId = ${actor.workspaceId} and b.deletedAt is null)`,
    ) as SQL,
  )
  const [claimed] = await runAtomic(db, [
    claim.insert.returning({ id: activityEvent.id }),
    db
      .delete(issueRelation)
      .where(and(eq(issueRelation.id, current.id), claim.claimed)),
    ...claim.notify,
  ])
  if (claimed.length === 0) {
    // The row still exists but one end went to the trash between the pre-read
    // and the batch: the precise refusal, and the row stays until restore.
    // (A row that vanished to a concurrent removal is the recorded-once
    // no-op of the double-remove race.)
    const freshEnds = await Promise.all(
      [current.issueId, current.relatedIssueId].map((issueId) =>
        loadIssueInWorkspace(db, actor, issueId),
      ),
    )
    if (freshEnds.some((row) => row.deletedAt !== null)) {
      throw new ValidationError("errors.issue.deleted")
    }
  }
  return { id: current.id }
}

export async function listIssueRelations(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string },
) {
  const current = await loadIssueInWorkspace(db, input.actor, input.issueId)
  return loadRelationsForIssue(db, input.actor.workspaceId, current.id)
}
