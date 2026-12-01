import { and, desc, eq, lt, or, type SQL, sql } from "drizzle-orm"
import {
  ATTACHMENT_PAGE_MAX,
  attachmentChunkCount,
  isAttachmentIdempotencyKey,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import { type AtomicStatement, runAtomic } from "@/server/db/transaction"
import { ForbiddenError, NotFoundError } from "@/server/errors"
import { projectActivityPayloadForStorage } from "./activity-payload"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import {
  type AttachmentDetail,
  detailFromRow,
  detailOf,
  fullIndexes,
  loadAttachmentInWorkspace,
  readChunkData,
} from "./attachment-store"
import type { AttachmentTarget } from "./attachment-target"
import {
  loadAttachmentTarget,
  targetAccessibleSql,
  targetOf,
} from "./attachment-target"
import {
  assertTargetInput,
  conflictError,
  decodeCursor,
  encodeCursor,
  validationError,
} from "./attachment-validation"
import type { AppDatabase } from "./types"

/**
 * Metadata read. `ready` rows are visible to every member of the workspace
 * (the target must still be accessible); an `uploading` row is visible only
 * to its creator, for resume. No bytes are returned.
 */
export async function getAttachment(
  db: AppDatabase,
  actor: WorkspaceActor,
  attachmentId: string,
): Promise<AttachmentDetail> {
  if (typeof attachmentId !== "string" || attachmentId.length === 0) {
    throw validationError()
  }
  const row = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    attachmentId,
  )
  await loadAttachmentTarget(db, actor.workspaceId, targetOf(row))
  if (row.status === "uploading" && row.createdByUserId !== actor.userId) {
    throw new ForbiddenError()
  }
  return detailOf(db, row)
}

/**
 * One page (≤100) of the `ready` attachments of a target, newest first,
 * keyset-paginated over (createdAt, id). Pending uploads never appear here;
 * they are reachable only through the creator's `getAttachment`. An
 * `idempotencyKey` narrows the page to that exact key.
 */
export async function listAttachments(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: {
    cursor?: string
    idempotencyKey?: string
    limit?: number
    target: AttachmentTarget
  },
): Promise<{ items: AttachmentDetail[]; nextCursor: string | null }> {
  if (!isAttachmentTargetType(input.target.type)) {
    throw validationError()
  }
  if (
    input.idempotencyKey !== undefined &&
    !isAttachmentIdempotencyKey(input.idempotencyKey)
  ) {
    throw validationError()
  }
  const limit = input.limit === undefined ? ATTACHMENT_PAGE_MAX : input.limit
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > ATTACHMENT_PAGE_MAX
  ) {
    throw validationError()
  }

  const target = assertTargetInput(input.target)
  await loadAttachmentTarget(db, actor.workspaceId, target)
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor)

  const conditions = [
    eq(attachment.workspaceId, actor.workspaceId),
    eq(attachment.targetType, target.type),
    eq(attachment.targetId, target.id),
    eq(attachment.status, "ready"),
  ]
  if (input.idempotencyKey !== undefined) {
    conditions.push(eq(attachment.idempotencyKey, input.idempotencyKey))
  }
  if (cursor !== null) {
    conditions.push(
      or(
        lt(attachment.createdAt, cursor.createdAt),
        and(
          eq(attachment.createdAt, cursor.createdAt),
          lt(attachment.id, cursor.id),
        ),
      ) as SQL,
    )
  }

  const rows = await db
    .select({
      byteSize: attachment.byteSize,
      createdAt: attachment.createdAt,
      createdByUserId: attachment.createdByUserId,
      filename: attachment.filename,
      id: attachment.id,
      idempotencyKey: attachment.idempotencyKey,
      mediaType: attachment.mediaType,
      sha256: attachment.sha256,
      status: attachment.status,
      targetId: attachment.targetId,
      targetType: attachment.targetType,
      updatedAt: attachment.updatedAt,
      workspaceId: attachment.workspaceId,
    })
    .from(attachment)
    .where(and(...conditions))
    .orderBy(desc(attachment.createdAt), desc(attachment.id))
    .limit(limit + 1)

  const page = rows.slice(0, limit)
  const hasMore = rows.length > limit
  const last = page[page.length - 1]
  return {
    items: page.map((row) =>
      detailFromRow(
        row as Parameters<typeof detailFromRow>[0],
        fullIndexes(attachmentChunkCount(row.byteSize)),
      ),
    ),
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
  }
}

/**
 * Reads one stored block as bytes. Only `ready` rows are readable — pending
 * bytes are refused for everyone, creator included — and the target must
 * still be accessible.
 */
export async function readAttachmentChunk(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { attachmentId: string; index: number },
): Promise<Uint8Array> {
  if (
    typeof input.attachmentId !== "string" ||
    input.attachmentId.length === 0 ||
    typeof input.index !== "number" ||
    !Number.isSafeInteger(input.index)
  ) {
    throw validationError()
  }
  const row = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    input.attachmentId,
  )
  await loadAttachmentTarget(db, actor.workspaceId, targetOf(row))
  if (row.status !== "ready") throw conflictError()
  if (input.index < 0 || input.index >= attachmentChunkCount(row.byteSize)) {
    throw validationError()
  }
  const data = await readChunkData(db, row.id, input.index)
  if (data === null) throw new NotFoundError("errors.common.notFound")
  return data
}

/**
 * Removes one upload's rows as the tail of an atomic batch: the metadata row
 * under `guard`, then the chunk rows of both storages only once the row is
 * genuinely gone. The cancel passes its audit claim, the cron's expiry its
 * status-and-age revalidation; either way a guard that stops holding leaves
 * the chunks untouched, and no chunk table is ever emptied on its own.
 */
export function uploadDeleteStatements(
  db: AppDatabase,
  attachmentId: string,
  guard: SQL,
): AtomicStatement[] {
  const gone = sql`not exists (select 1 from ${attachment} where ${attachment.id} = ${attachmentId})`
  return [
    db.delete(attachment).where(and(eq(attachment.id, attachmentId), guard)),
    db
      .delete(attachmentBlobChunk)
      .where(and(eq(attachmentBlobChunk.attachmentId, attachmentId), gone)),
    db
      .delete(attachmentChunk)
      .where(and(eq(attachmentChunk.attachmentId, attachmentId), gone)),
  ]
}

/**
 * Removes an uploading upload (metadata row + its chunks) in one unit and
 * frees its reserved quota; ready rows are never deleted by this slice.
 * Only the creator may cancel, and one `attachment.cancelled` audit event on
 * the target lands with the removal, exactly once.
 */
export async function cancelAttachmentUpload(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: { attachmentId: string; now?: Date },
): Promise<{ id: string }> {
  const actor = assertWorkspaceWrite(actorInput)
  assertAccountableActor(actor)
  if (
    typeof input.attachmentId !== "string" ||
    input.attachmentId.length === 0
  ) {
    throw validationError()
  }
  const row = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    input.attachmentId,
  )
  if (row.status === "ready") throw conflictError()
  if (row.createdByUserId !== actor.userId) throw new ForbiddenError()

  const now = input.now ?? new Date()
  const target = targetOf(row)
  const eventId = generateId()
  const guard = and(
    eq(attachment.id, row.id),
    eq(attachment.workspaceId, actor.workspaceId),
    eq(attachment.status, "uploading"),
    targetAccessibleSql(target, actor.workspaceId),
  ) as SQL
  const claimed = sql`exists (select 1 from ${activityEvent} where ${activityEvent.id} = ${eventId})`
  const payload = JSON.stringify(
    projectActivityPayloadForStorage("attachment.cancelled", {
      attachmentId: row.id,
      byteSize: row.byteSize,
    }),
  )
  await runAtomic(db, [
    // The event claim first: it lands only while the row is still uploading
    // and the target still accessible at batch time… Positional per the
    // activity_event schema order (see activityEventRow).
    db
      .insert(activityEvent)
      .select(
        sql`select ${actor.credentialId ?? null}, ${actor.kind}, ${actor.userId}, ${now.getTime()}, ${eventId}, ${target.type === "issue" ? target.id : null}, ${payload}, ${target.id}, ${target.type}, 'attachment.cancelled', ${actor.workspaceId} from ${attachment} where ${guard}`,
      ),
    // …then the row and its chunks follow only the landed event: the row
    // delete keeps the claim, and the chunk deletes keep the landed row.
    ...uploadDeleteStatements(
      db,
      row.id,
      and(eq(attachment.workspaceId, actor.workspaceId), claimed) as SQL,
    ),
  ])
  // The delete is tied to the landed event; after the atomic batch the row's
  // new state is the answer: gone (winner) or the refusal the guard named.
  const fresh = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    row.id,
  ).catch(() => null)
  if (!fresh) return { id: row.id }
  if (fresh.status === "ready") throw conflictError()
  await loadAttachmentTarget(db, actor.workspaceId, target)
  throw conflictError()
}
