import {
  and,
  desc,
  eq,
  isNull,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  closedProjectStatuses,
  isClosedProjectStatus,
  isProjectUpdateHealth,
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
} from "@/lib/project-fields"
import { generateId } from "@/server/db/id"
import { project, projectUpdate, user } from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { type ActivityTargetType, claimEvent } from "./issue"
import type { PreparedWrite } from "./prepared-write"
import type { AppDatabase } from "./types"

/** Activity events about a project (`issueId` null). */
const projectTargetType: ActivityTargetType = "project"

export const projectUpdateListMax = 100

function normalizeBody(value: string) {
  const body = value.trim()
  if (!body) throw new ValidationError("errors.projectUpdate.bodyRequired")
  if (body.length > projectUpdateBodyMax) {
    throw new ValidationError("errors.projectUpdate.bodyTooLong")
  }
  return body
}

function parseHealth(value: string): ProjectUpdateHealth {
  if (!isProjectUpdateHealth(value)) {
    throw new ValidationError("errors.projectUpdate.healthInvalid")
  }
  return value
}

export async function loadProjectInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
) {
  const row = await db.query.project.findFirst({
    columns: { id: true, name: true, status: true, deletedAt: true },
    where: and(
      eq(project.id, projectId),
      eq(project.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.project.notFound")
  if (row.deletedAt !== null)
    throw new ValidationError("errors.project.deleted")
  return row
}

export type ProjectUpdateView = {
  author: {
    id: string
    image: string | null
    kind: "human" | "agent"
    name: string
  } | null
  body: string
  createdAt: Date
  health: string
  id: string
  projectId: string
}

const updateView = {
  authorId: user.id,
  authorImage: user.image,
  authorKind: user.kind,
  authorName: user.name,
  body: projectUpdate.body,
  createdAt: projectUpdate.createdAt,
  health: projectUpdate.health,
  id: projectUpdate.id,
  projectId: projectUpdate.projectId,
}

function toView(row: {
  authorId: string | null
  authorImage: string | null
  authorKind: "human" | "agent" | null
  authorName: string | null
  body: string
  createdAt: Date
  health: string
  id: string
  projectId: string
}): ProjectUpdateView {
  const { authorId, authorImage, authorKind, authorName, ...rest } = row
  return {
    ...rest,
    author: authorId
      ? {
          id: authorId,
          image: authorImage,
          kind: authorKind ?? "human",
          name: authorName ?? "",
        }
      : null,
  }
}

/**
 * Prepares one project update as a `PreparedWrite`: the same claim, guarded
 * insert and project copy `postProjectUpdate` runs, built lazily so a draft
 * application can execute it together with its decision in one batch. The
 * caller executes `statements`; `finish` names the guard that refused the
 * write from the fresh state, and `succeeded` lets a caller condition its own
 * statement on the update landing.
 */
export async function prepareProjectUpdate(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: {
    body: string
    health: string
    now?: Date
    projectId: string
  },
): Promise<PreparedWrite<ProjectUpdateView>> {
  const actor = assertWorkspaceWrite(actorInput)
  const health = parseHealth(input.health)
  const body = normalizeBody(input.body)
  const current = await loadProjectInWorkspace(db, actor, input.projectId)
  if (isClosedProjectStatus(current.status)) {
    throw new ValidationError("errors.projectUpdate.projectClosed")
  }
  const now = input.now ?? new Date()
  const id = generateId()
  const open = and(
    eq(project.id, current.id),
    eq(project.workspaceId, actor.workspaceId),
    notInArray(project.status, [...closedProjectStatuses]),
  ) as SQL
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { health, updateId: id },
      target: { id: current.id, type: projectTargetType },
      type: "project.update_posted",
    },
    project,
    open,
  )
  const statements: AtomicStatement[] = [
    claim.insert,
    insertWhen(
      db,
      projectUpdate,
      {
        authorUserId: actor.userId,
        body,
        createdAt: now,
        health,
        id,
        projectId: current.id,
        workspaceId: actor.workspaceId,
      },
      project,
      and(eq(project.id, current.id), claim.claimed) as SQL,
    ).returning({ id: projectUpdate.id }),
    // The copy only moves forward: a post stamped earlier that reaches the
    // database after a newer one still lands as a row (append-only) but
    // leaves the project describing the newest update. `<=` lets a same-
    // millisecond post win, matching the rowid tie-break of the reads.
    // `updatedAt` only moves forward too: an edit that committed meanwhile
    // with a later stamp keeps the project where `listProjects` (ordered by
    // `updatedAt desc`) already put it.
    db
      .update(project)
      .set({
        health,
        lastUpdateAt: now,
        updatedAt: sql`max(${project.updatedAt}, ${now.getTime()})`,
      })
      .where(
        and(
          eq(project.id, current.id),
          claim.claimed,
          or(isNull(project.lastUpdateAt), lte(project.lastUpdateAt, now)),
        ),
      ),
    // The project lead (if still a member and not the author) hears about it.
    ...claim.notify,
  ]
  /** Name the guard that refused the write, from the state after the batch. */
  const diagnose = async (): Promise<never> => {
    const fresh = await loadProjectInWorkspace(db, actor, current.id)
    if (isClosedProjectStatus(fresh.status)) {
      throw new ValidationError("errors.projectUpdate.projectClosed")
    }
    throw new ConflictError()
  }
  return {
    id,
    statements,
    succeeded: sql`exists (select 1 from ${projectUpdate} where ${projectUpdate.id} = ${id})`,
    diagnose,
    rethrow: async (error) => {
      throw error
    },
    finish: async () => {
      // The claim's guarded insert is statement 1: one row only when the
      // project was still open and live when the batch reached it.
      const [row] = await db
        .select(updateView)
        .from(projectUpdate)
        .leftJoin(user, eq(user.id, projectUpdate.authorUserId))
        .where(eq(projectUpdate.id, id))
      if (!row) {
        await diagnose()
      }
      return toView(row)
    },
  }
}

/**
 * Posts one update and makes the project reflect it: `health` and
 * `lastUpdateAt` are copied inside the same batch as the row and its
 * `project.update_posted` event, which fans out to the project lead's inbox.
 * The event doubles as the claim, guarded by "project still in the workspace
 * and not closed" at write time, so a project completed between the read
 * and the batch takes nothing.
 * Updates are append-only: there is no edit or delete command.
 */
export async function postProjectUpdate(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    body: string
    health: string
    now?: Date
    projectId: string
  },
): Promise<ProjectUpdateView> {
  const plan = await prepareProjectUpdate(db, input.actor, input)
  const inserted = await runAtomic(db, plan.statements)
  // The guard failed at write time when the guarded insert landed nothing.
  if ((inserted[1] as { id: string }[]).length !== 1) {
    await plan.diagnose()
  }
  return plan.finish(inserted)
}

/**
 * Updates of one project, newest first, with their author; one statement.
 * `limit` clamps to `[1, projectUpdateListMax]`.
 */
export async function listProjectUpdates(
  db: AppDatabase,
  input: { actor: WorkspaceActor; limit?: number; projectId: string },
): Promise<ProjectUpdateView[]> {
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? projectUpdateListMax)),
    projectUpdateListMax,
  )
  const rows = await db
    .select(updateView)
    .from(projectUpdate)
    .leftJoin(user, eq(user.id, projectUpdate.authorUserId))
    .where(
      and(
        eq(projectUpdate.projectId, input.projectId),
        eq(projectUpdate.workspaceId, input.actor.workspaceId),
      ),
    )
    // rowid breaks same-millisecond ties in insertion order.
    .orderBy(desc(projectUpdate.createdAt), sql`${projectUpdate}.rowid desc`)
    .limit(limit)
  return rows.map(toView)
}
