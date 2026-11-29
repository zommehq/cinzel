import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm"
import {
  isLabelColor,
  type LabelColor,
  workspaceLabelsMax,
} from "@/lib/issue-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  issue,
  issueLabel,
  label,
  workspace,
} from "@/server/db/schema"
import {
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  activityWhen,
  assertIssueNotDeleted,
  claimEvent,
  loadIssueInWorkspace,
  loadLabelsInWorkspace,
} from "./issue"
import type { AppDatabase } from "./types"

const labelNameIndex = "label_workspace_name_unique"

function normalizeName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.label.nameRequired")
  if (name.length > 40) throw new ValidationError("errors.label.nameTooLong")
  return name
}

function normalizeDescription(value: string) {
  const description = value.trim()
  if (description.length > 500) {
    throw new ValidationError("errors.label.descriptionTooLong")
  }
  return description
}

function parseColor(value: string | undefined): LabelColor {
  if (value === undefined) return "gray"
  if (!isLabelColor(value)) {
    throw new ValidationError("errors.label.colorInvalid")
  }
  return value
}

async function loadLabelInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  labelId: string,
) {
  const row = await db.query.label.findFirst({
    where: and(eq(label.id, labelId), eq(label.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.label.notFound")
  return row
}

/**
 * Names are unique per workspace ignoring case (SQLite `lower()`, the same
 * folding as the `label_workspace_name_unique` index); archived labels keep
 * theirs. The index is the guarantee; this check only produces the domain
 * error before a write, and `nameFree` repeats it inside the batch.
 */
async function assertNameFree(
  db: AppDatabase,
  actor: WorkspaceActor,
  name: string,
  exceptId?: string,
) {
  const existing = await db.query.label.findFirst({
    columns: { id: true },
    where: and(
      eq(label.workspaceId, actor.workspaceId),
      sql`lower(${label.name}) = lower(${name})`,
    ),
  })
  if (existing && existing.id !== exceptId) {
    throw new ValidationError("errors.label.nameTaken")
  }
}

async function countLabels(db: AppDatabase, workspaceId: string) {
  const [row] = await db
    .select({ count: sql<number>`count(*)`.mapWith(Number) })
    .from(label)
    .where(eq(label.workspaceId, workspaceId))
  return row?.count ?? 0
}

/** No other label of the workspace already folds to `name`. */
function nameFree(workspaceId: string, name: string, exceptId: string) {
  return sql`not exists (select 1 from ${label} as o where o.workspaceId = ${workspaceId} and lower(o.name) = lower(${name}) and o.id <> ${exceptId})`
}

/** Runs the batch; a unique-index refusal on the name is the domain error. */
async function runLabelWrite<T>(write: () => Promise<T>) {
  try {
    return await write()
  } catch (error) {
    if (isUniqueViolation(error, labelNameIndex)) {
      throw new ValidationError("errors.label.nameTaken")
    }
    throw error
  }
}

export async function createLabel(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    color?: string
    description?: string
    name: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const name = normalizeName(input.name)
  const color = parseColor(input.color)
  const description = normalizeDescription(input.description ?? "")
  await assertNameFree(db, actor, name)
  const now = input.now ?? new Date()
  const id = generateId()
  // Untargeted on purpose: the id is fresh, so the only conflict left is the
  // case-insensitive name index (a concurrent label with the same name).
  // The catalog quota is claimed by the insert itself (archived labels
  // count: they keep their names), so concurrent creates cannot overshoot.
  const [inserted] = await runLabelWrite(() =>
    runAtomic(db, [
      insertWhen(
        db,
        label,
        {
          archivedAt: null,
          color,
          createdAt: now,
          description,
          id,
          name,
          updatedAt: now,
          workspaceId: actor.workspaceId,
        },
        workspace,
        and(
          eq(workspace.id, actor.workspaceId),
          sql`(select count(*) from ${label} as l where l.workspaceId = ${actor.workspaceId}) < ${workspaceLabelsMax}`,
        ) as SQL,
      )
        .onConflictDoNothing()
        .returning({ id: label.id }),
      activityWhen(
        db,
        {
          actor,
          now,
          payload: { color, name },
          target: { id, type: "label" },
          type: "label.created",
        },
        label,
        eq(label.id, id),
      ),
    ]),
  )
  if (inserted.length === 0) {
    if ((await countLabels(db, actor.workspaceId)) >= workspaceLabelsMax) {
      throw new ValidationError("errors.label.tooMany")
    }
    throw new ValidationError("errors.label.nameTaken")
  }
  return { archivedAt: null, color, description, id, name }
}

export async function updateLabel(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    color?: string
    description?: string
    labelId: string
    name?: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadLabelInWorkspace(db, actor, input.labelId)
  const updates: Partial<typeof label.$inferInsert> = {}
  if (input.name !== undefined) {
    const name = normalizeName(input.name)
    if (name !== current.name) {
      await assertNameFree(db, actor, name, current.id)
      updates.name = name
    }
  }
  if (input.color !== undefined) {
    const color = parseColor(input.color)
    if (color !== current.color) updates.color = color
  }
  if (input.description !== undefined) {
    const description = normalizeDescription(input.description)
    if (description !== current.description) updates.description = description
  }
  if (Object.keys(updates).length === 0) {
    return {
      archivedAt: current.archivedAt,
      color: current.color,
      description: current.description,
      id: current.id,
      name: current.name,
    }
  }
  const now = input.now ?? new Date()
  // The rename is re-checked by the batch itself: a label taking the name in
  // between makes the claim miss and nothing is written or recorded.
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: Object.fromEntries(
        Object.entries(updates).map(([key, value]) => [key, String(value)]),
      ),
      target: { id: current.id, type: "label" },
      type: "label.updated",
    },
    label,
    and(
      eq(label.id, current.id),
      eq(label.workspaceId, actor.workspaceId),
      updates.name === undefined
        ? undefined
        : nameFree(actor.workspaceId, updates.name, current.id),
    ) as SQL,
  )
  const [, updated] = await runLabelWrite(() =>
    runAtomic(db, [
      claim.insert,
      db
        .update(label)
        .set({ ...updates, updatedAt: now })
        .where(and(eq(label.id, current.id), claim.claimed))
        .returning({ id: label.id }),
    ]),
  )
  if (updated.length === 0) {
    if (updates.name !== undefined) {
      await assertNameFree(db, actor, updates.name, current.id)
    }
    throw new NotFoundError("errors.label.notFound")
  }
  return {
    archivedAt: current.archivedAt,
    color: updates.color ?? current.color,
    description: updates.description ?? current.description,
    id: current.id,
    name: updates.name ?? current.name,
  }
}

/**
 * Labels are archived, never deleted: the issues that carry one keep it and
 * only the pickers stop offering it. Archiving twice is a no-op.
 */
export async function archiveLabel(
  db: AppDatabase,
  input: { actor: WorkspaceActor; labelId: string; now?: Date },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadLabelInWorkspace(db, actor, input.labelId)
  if (current.archivedAt) {
    return { archivedAt: current.archivedAt, id: current.id }
  }
  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { name: current.name },
      target: { id: current.id, type: "label" },
      type: "label.archived",
    },
    label,
    and(
      eq(label.id, current.id),
      eq(label.workspaceId, actor.workspaceId),
      isNull(label.archivedAt),
    ) as SQL,
  )
  const [, archived] = await runAtomic(db, [
    claim.insert,
    db
      .update(label)
      .set({ archivedAt: now, updatedAt: now })
      .where(and(eq(label.id, current.id), claim.claimed))
      .returning({ id: label.id }),
  ])
  if (archived.length === 0) {
    // Archived meanwhile: the earlier archive stands, with its own event.
    const latest = await loadLabelInWorkspace(db, actor, current.id)
    return { archivedAt: latest.archivedAt ?? now, id: current.id }
  }
  return { archivedAt: now, id: current.id }
}

/** The catalog, by name; never more than `workspaceLabelsMax` rows (the quota). */
export async function listLabels(
  db: AppDatabase,
  actor: WorkspaceActor,
  options?: { includeArchived?: boolean; limit?: number },
) {
  const limit = Math.min(
    Math.max(1, Math.trunc(options?.limit ?? workspaceLabelsMax)),
    workspaceLabelsMax,
  )
  const conditions = [eq(label.workspaceId, actor.workspaceId)]
  if (!options?.includeArchived) conditions.push(isNull(label.archivedAt))
  return db
    .select({
      archivedAt: label.archivedAt,
      color: label.color,
      description: label.description,
      id: label.id,
      name: label.name,
    })
    .from(label)
    .where(and(...conditions))
    .orderBy(asc(label.name))
    .limit(limit)
}

/**
 * Replaces the label set of an issue and records the diff as one
 * `issue.labels_changed` event. Archived labels already on the issue may
 * stay; adding an archived one is refused.
 *
 * The diff is computed from a snapshot, so the event claims the exact set
 * observed (same count, same ids) and the additions still being active; the
 * removals and additions are conditioned on the claim. A concurrent replace
 * makes the claim miss, the set is re-read and the diff recomputed, so two
 * replaces never merge into a union nobody asked for and the cap holds.
 */
export async function setIssueLabels(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    labelIds: string[]
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  // Deduplicated and capped (`issueLabelsMax`) before any query.
  const wanted = await loadLabelsInWorkspace(db, actor, input.labelIds)
  const wantedIds = new Set(wanted.map((row) => row.id))
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = await db
      .select({ id: label.id, name: label.name })
      .from(issueLabel)
      .innerJoin(
        label,
        and(
          eq(label.id, issueLabel.labelId),
          eq(label.workspaceId, actor.workspaceId),
        ),
      )
      .where(eq(issueLabel.issueId, current.id))
    const existingIds = new Set(existing.map((row) => row.id))
    const added = wanted.filter((row) => !existingIds.has(row.id))
    const removed = existing.filter((row) => !wantedIds.has(row.id))
    if (added.length === 0 && removed.length === 0) {
      return { id: current.id, labelIds: [...existingIds] }
    }
    // Re-read below when the claim misses: an archive landing meanwhile is
    // then reported instead of slipping in. The claim also demands the row
    // still alive: a trash landing meanwhile loses the claim and the fresh
    // re-read below answers `errors.issue.deleted` with nothing written.
    const archived = added.find((row) => row.archivedAt !== null)
    if (archived) throw new ValidationError("errors.label.archived")
    const now = input.now ?? new Date()
    const existingCount = sql`(select count(*) from ${issueLabel} as l where l.issueId = ${current.id})`
    const observedSet = and(
      eq(issue.id, current.id),
      eq(issue.workspaceId, actor.workspaceId),
      isNull(issue.deletedAt),
      sql`${existingCount} = ${existing.length}`,
      existing.length === 0
        ? undefined
        : sql`(select count(*) from ${issueLabel} as l where l.issueId = ${current.id} and l.labelId in ${[...existingIds]}) = ${existing.length}`,
      added.length === 0
        ? undefined
        : sql`not exists (select 1 from ${label} as a where a.id in ${added.map((row) => row.id)} and a.archivedAt is not null)`,
    ) as SQL
    const claim = claimEvent(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: {
          added: added.map((row) => row.id).join(","),
          addedNames: added.map((row) => row.name).join(", "),
          removed: removed.map((row) => row.id).join(","),
          removedNames: removed.map((row) => row.name).join(", "),
        },
        type: "issue.labels_changed",
      },
      issue,
      observedSet,
    )
    const [claimed] = await runAtomic(db, [
      claim.insert.returning({ id: activityEvent.id }),
      ...(removed.length > 0
        ? [
            db.delete(issueLabel).where(
              and(
                eq(issueLabel.issueId, current.id),
                inArray(
                  issueLabel.labelId,
                  removed.map((row) => row.id),
                ),
                claim.claimed,
              ),
            ),
          ]
        : []),
      ...added.map((row) =>
        insertWhen(
          db,
          issueLabel,
          { createdAt: now, issueId: current.id, labelId: row.id },
          issue,
          and(eq(issue.id, current.id), claim.claimed) as SQL,
        ),
      ),
      ...claim.notify,
    ])
    if (claimed.length === 1)
      return { id: current.id, labelIds: [...wantedIds] }
    // Claim lost: re-validate the issue from the fresh state before the next
    // round recomputes the diff — a trash that won the race is the precise
    // refusal, not a silent rewrite or a generic conflict.
    assertIssueNotDeleted(await loadIssueInWorkspace(db, actor, current.id))
    const fresh = await loadLabelsInWorkspace(
      db,
      actor,
      added.map((row) => row.id),
    )
    if (fresh.some((row) => row.archivedAt !== null)) {
      throw new ValidationError("errors.label.archived")
    }
  }
  throw new ConflictError()
}
