import { and, eq, isNull, type SQL, sql } from "drizzle-orm"
import type { AttachmentTargetType } from "@/lib/attachment-fields"
import { artifact, initiative, issue, project } from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import type { AppDatabase } from "./types"

export interface AttachmentTarget {
  id: string
  type: AttachmentTargetType
}

/** The target carried by a row. */
export function targetOf(row: {
  targetId: string
  targetType: AttachmentTargetType
}): AttachmentTarget {
  return { id: row.targetId, type: row.targetType }
}

/**
 * The target, per the real commands: it must exist in this workspace and be
 * readable. `issue.getIssue` distinguishes trash from archive —
 * `assertIssueNotDeleted` only refuses `deletedAt`, so an archived issue
 * stays fully accessible (its historical attachments keep working); a
 * trashed one is the same `NotFoundError` as a foreign or missing target.
 * `artifact` and `project` have the same trash-only semantics;
 * initiatives remain readable.
 */
export async function loadAttachmentTarget(
  db: AppDatabase,
  workspaceId: string,
  target: AttachmentTarget,
): Promise<void> {
  switch (target.type) {
    case "issue": {
      const row = await db.query.issue.findFirst({
        columns: { deletedAt: true, id: true },
        where: and(eq(issue.id, target.id), eq(issue.workspaceId, workspaceId)),
      })
      if (!row || row.deletedAt !== null) {
        throw new NotFoundError("errors.issue.notFound")
      }
      return
    }
    case "artifact": {
      const row = await db.query.artifact.findFirst({
        columns: { id: true },
        where: and(
          eq(artifact.id, target.id),
          eq(artifact.workspaceId, workspaceId),
          isNull(artifact.deletedAt),
        ),
      })
      if (!row) throw new NotFoundError("errors.artifact.notFound")
      return
    }
    case "project": {
      const row = await db.query.project.findFirst({
        columns: { id: true },
        where: and(
          eq(project.id, target.id),
          and(eq(project.workspaceId, workspaceId), isNull(project.deletedAt)),
        ),
      })
      if (!row) throw new NotFoundError("errors.project.notFound")
      return
    }
    case "initiative": {
      const row = await db.query.initiative.findFirst({
        columns: { id: true },
        where: and(
          eq(initiative.id, target.id),
          eq(initiative.workspaceId, workspaceId),
        ),
      })
      if (!row) throw new NotFoundError("errors.initiative.notFound")
      return
    }
  }
}

/**
 * Write-time claim that the target is still accessible, evaluated by the
 * batch at statement time: an asynchronous precheck does not prove the
 * target survived between the read and the write. Same trash-only
 * semantics as `loadAttachmentTarget` (archive never removes access).
 */
export function targetAccessibleSql(
  target: AttachmentTarget,
  workspaceId: string,
): SQL {
  switch (target.type) {
    case "issue":
      return sql`exists (select 1 from ${issue} as t where t.id = ${target.id} and t.workspaceId = ${workspaceId} and t.deletedAt is null)`
    case "artifact":
      return sql`exists (select 1 from ${artifact} as t where t.id = ${target.id} and t.workspaceId = ${workspaceId} and t.deletedAt is null)`
    case "project":
      return sql`exists (select 1 from ${project} as t where t.id = ${target.id} and t.workspaceId = ${workspaceId} and t.deletedAt is null)`
    case "initiative":
      return sql`exists (select 1 from ${initiative} as t where t.id = ${target.id} and t.workspaceId = ${workspaceId})`
  }
}
