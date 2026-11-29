import { and, eq, isNull, type SQL, sql } from "drizzle-orm"
import type { ErrorKey } from "@/lib/i18n/error-keys"
import { issue, project, workspaceMembership } from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { activityWhen, claimEvent } from "./issue"
import type { AppDatabase } from "./types"

type Input = { actor: WorkspaceActor; projectId: string; now?: Date }
type Action = "archive" | "unarchive" | "trash" | "restore"

export function projectIsLive(
  workspaceId: string,
  projectId: string | SQL,
): SQL {
  return sql`exists (select 1 from ${project} as p where p.id = ${projectId} and p.workspaceId = ${workspaceId} and p.deletedAt is null)`
}

export async function assertProjectLive(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
  notFoundKey: ErrorKey = "errors.project.notFound",
) {
  const row = await db.query.project.findFirst({
    where: and(
      eq(project.id, projectId),
      eq(project.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError(notFoundKey)
  if (row.deletedAt !== null)
    throw new ValidationError("errors.project.deleted")
  return row
}

async function change(
  db: AppDatabase,
  input: Input & { expectedIssueCount?: number },
  action: Action,
): Promise<{ id: string }> {
  const actor = assertWorkspaceWrite(input.actor)
  const load = async () => {
    const current = await db.query.project.findFirst({
      where: and(
        eq(project.id, input.projectId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    })
    if (!current) throw new NotFoundError("errors.project.notFound")
    const membership = await db.query.workspaceMembership.findFirst({
      where: and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        eq(workspaceMembership.userId, actor.userId),
      ),
    })
    if (!membership || !["owner", "admin"].includes(membership.role))
      throw new ForbiddenError("errors.workspace.forbidden")
    return current
  }
  const current = await load()
  const check = (row: typeof current) => {
    if (action === "archive" || action === "unarchive") {
      if (row.deletedAt !== null)
        throw new ValidationError("errors.project.deleted")
      return (row.archivedAt !== null) === (action === "archive")
    }
    if (action === "restore") return row.deletedAt === null
    if (row.deletedAt !== null) return true
    if (row.archivedAt === null)
      throw new ValidationError("errors.project.notArchived")
    return false
  }
  if (check(current)) return { id: current.id }
  if (
    action === "trash" &&
    (!Number.isSafeInteger(input.expectedIssueCount) ||
      (input.expectedIssueCount ?? -1) < 0)
  )
    throw new ConflictError("errors.project.issueCountChanged")
  const now = input.now ?? new Date()
  let stamp = now
  if (action === "trash") {
    const [latest] = await db
      .select({ deletedAt: sql<number | null>`max(${issue.deletedAt})` })
      .from(issue)
      .where(
        and(
          eq(issue.projectId, current.id),
          eq(issue.workspaceId, actor.workspaceId),
        ),
      )
    stamp = new Date(
      Math.max(
        now.getTime(),
        latest.deletedAt === null
          ? Number.NEGATIVE_INFINITY
          : Number(latest.deletedAt) + 1,
      ),
    )
  }
  const field =
    action === "archive" || action === "unarchive" ? "archivedAt" : "deletedAt"
  const observed =
    current[field] === null
      ? isNull(project[field])
      : eq(project[field], current[field])
  const countMatches = sql`(select count(*) from ${issue} as i where i.projectId = ${current.id} and i.workspaceId = ${actor.workspaceId} and i.deletedAt is null) = ${input.expectedIssueCount ?? 0}`
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      target: { id: current.id, type: "project" },
      type:
        action === "trash"
          ? "project.deleted"
          : action === "restore"
            ? "project.restored"
            : action === "archive"
              ? "project.archived"
              : "project.unarchived",
    },
    project,
    and(
      eq(project.id, current.id),
      eq(project.workspaceId, actor.workspaceId),
      observed,
      sql`exists (select 1 from ${workspaceMembership} as m where m.workspaceId = ${actor.workspaceId} and m.userId = ${actor.userId} and m.role in ('owner','admin'))`,
      action === "restore" ? undefined : isNull(project.deletedAt),
      action === "trash" ? sql`${project.archivedAt} is not null` : undefined,
      action === "trash" ? countMatches : undefined,
      action === "trash"
        ? sql`not exists (select 1 from ${issue} as i where i.projectId = ${current.id} and i.workspaceId = ${actor.workspaceId} and i.deletedAt = ${stamp.getTime()})`
        : undefined,
    ) as SQL,
  )
  const affected = and(
    eq(issue.projectId, current.id),
    eq(issue.workspaceId, actor.workspaceId),
    claim.claimed,
    action === "trash"
      ? isNull(issue.deletedAt)
      : eq(issue.deletedAt, current.deletedAt as Date),
  ) as SQL
  const cascades =
    action === "trash" || action === "restore"
      ? [
          activityWhen(
            db,
            {
              actor,
              now,
              type: action === "trash" ? "issue.deleted" : "issue.restored",
              issueId: current.id,
              payload: { projectId: current.id },
            },
            issue,
            affected,
            {
              id: sql`lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`,
              issueId: sql`${issue.id}`,
              targetId: sql`${issue.id}`,
            },
          ),
          db
            .update(issue)
            .set({
              deletedAt: action === "trash" ? stamp : null,
              deletedByUserId: action === "trash" ? actor.userId : null,
              updatedAt: now,
            })
            .where(affected),
        ]
      : []
  const set =
    field === "archivedAt"
      ? { archivedAt: action === "archive" ? now : null, updatedAt: now }
      : {
          deletedAt: action === "trash" ? stamp : null,
          deletedByUserId: action === "trash" ? actor.userId : null,
          updatedAt: now,
        }
  // Project claim authorizes the whole set. Cascade events are feed-only: no per-issue inbox or webhook fan-out.
  const results = await runAtomic(db, [
    claim.insert,
    ...cascades,
    db
      .update(project)
      .set(set)
      .where(and(eq(project.id, current.id), claim.claimed))
      .returning({ id: project.id }),
  ])
  if ((results[results.length - 1] as { id: string }[]).length === 1)
    return { id: current.id }
  const fresh = await load()
  if (check(fresh)) return { id: current.id }
  if (action === "trash") {
    const [count] = await db
      .select({ value: sql<number>`count(*)` })
      .from(issue)
      .where(
        and(
          eq(issue.projectId, current.id),
          eq(issue.workspaceId, actor.workspaceId),
          isNull(issue.deletedAt),
        ),
      )
    if (count.value !== input.expectedIssueCount)
      throw new ConflictError("errors.project.issueCountChanged")
  }
  throw new ConflictError()
}
export function archiveProject(db: AppDatabase, input: Input) {
  return change(db, input, "archive")
}
export function unarchiveProject(db: AppDatabase, input: Input) {
  return change(db, input, "unarchive")
}
export function trashProject(
  db: AppDatabase,
  input: Input & { expectedIssueCount: number },
) {
  return change(db, input, "trash")
}
export function restoreProject(db: AppDatabase, input: Input) {
  return change(db, input, "restore")
}
