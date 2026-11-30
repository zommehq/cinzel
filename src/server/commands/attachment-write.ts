import { and, eq, type SQL, sql } from "drizzle-orm"
import {
  ATTACHMENT_WORKSPACE_BYTES,
  attachmentChunkCount,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import { attachmentBlobKey, getAttachmentBlob } from "@/server/blob/runtime"
import type { BlobStore } from "@/server/blob/types"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import {
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import { ForbiddenError, NotFoundError } from "@/server/errors"
import { projectActivityPayloadForStorage } from "./activity-payload"
import {
  assertAccountableActor,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import {
  type AttachmentDetail,
  type AttachmentRow,
  bytesEqual,
  detailOf,
  loadAttachmentInWorkspace,
  noOtherChunkSql,
  quotaFreeSql,
  readChunkData,
  sameUpload,
  verifyStoredFile,
  workspaceUsedBytes,
} from "./attachment-store"
import type { AttachmentTarget } from "./attachment-target"
import {
  loadAttachmentTarget,
  targetAccessibleSql,
  targetOf,
} from "./attachment-target"
import {
  assertBeginInput,
  conflictError,
  validationError,
} from "./attachment-validation"
import type { AppDatabase } from "./types"

/** New tries after a refused `If-Match`, besides the first one. */
const REWRITE_RETRIES = 3

/**
 * Leaves `data` at `key` without ever writing over other bytes. An existing
 * object holding the same bytes, maybe an old orphan, is rewritten under
 * `If-Match`, which restarts the GC grace; if it changed since the read, it is
 * read and compared again.
 */
async function storeChunkObject(
  blob: BlobStore,
  key: string,
  data: Uint8Array,
): Promise<void> {
  if ((await blob.put(key, data, { ifNoneMatch: "*" })) === "created") return
  for (let retry = 0; retry <= REWRITE_RETRIES; retry++) {
    const existing = await blob.get(key)
    if (existing === null || !bytesEqual(existing.bytes, data))
      throw conflictError()
    const outcome = await blob.put(key, data, { ifMatch: existing.etag })
    if (outcome === "replaced") return
  }
  throw conflictError()
}

/**
 * Resolves an existing (workspace, idempotencyKey) row on a begin retry.
 * The target is revalidated live even on an idempotent hit (a retry must
 * never bypass the target's live/scoping/trash state), a `uploading` row is
 * the creator's alone (a retry by another user is a forbidden read of the
 * pending state), and only equal metadata/target/hash return the row.
 */
async function beginExisting(
  db: AppDatabase,
  actor: WorkspaceActor,
  row: AttachmentRow,
  input: {
    byteSize: number
    filename: string
    mediaType: string
    sha256: string
  },
  target: AttachmentTarget,
): Promise<AttachmentDetail> {
  await loadAttachmentTarget(db, actor.workspaceId, target)
  if (row.status === "uploading" && row.createdByUserId !== actor.userId) {
    throw new ForbiddenError()
  }
  if (!sameUpload(row, input, target)) throw conflictError()
  return detailOf(db, row)
}

/**
 * Registers one upload. The quota reservation and the target recheck happen
 * inside the single conditional `INSERT … SELECT`, so two concurrent
 * connections cannot both pass the quota and a target that stops being
 * accessible lands nothing. With an `idempotencyKey`, equal
 * metadata/target/hash return the same row and a divergence is a conflict;
 * the unique index decides the concurrent same-key race.
 */
export async function beginAttachment(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: {
    byteSize: number
    filename: string
    idempotencyKey?: string
    mediaType: string
    now?: Date
    sha256: string
    target: AttachmentTarget
  },
): Promise<AttachmentDetail> {
  const actor = assertWorkspaceWrite(actorInput)
  assertAccountableActor(actor)
  const target = assertBeginInput(input)
  const key = input.idempotencyKey
  const workspaceId = actor.workspaceId

  if (key !== undefined) {
    const existing = await db.query.attachment.findFirst({
      where: and(
        eq(attachment.workspaceId, workspaceId),
        eq(attachment.idempotencyKey, key),
      ),
    })
    if (existing) {
      return beginExisting(db, actor, existing, input, target)
    }
  }

  // Prechecks name the precise error; the conditional insert below re-checks
  // both at write time, so a change that lands in between leaves nothing.
  await loadAttachmentTarget(db, workspaceId, target)
  if (
    (await workspaceUsedBytes(db, workspaceId)) + input.byteSize >
    ATTACHMENT_WORKSPACE_BYTES
  ) {
    throw validationError()
  }

  const now = input.now ?? new Date()
  const id = generateId()
  const values = [
    input.byteSize, // byteSize
    now.getTime(), // createdAt
    actor.userId, // createdByUserId
    input.filename, // filename
    id, // id
    key ?? null, // idempotencyKey
    input.mediaType, // mediaType
    input.sha256, // sha256
    "uploading", // status
    target.id, // targetId
    target.type, // targetType
    now.getTime(), // updatedAt
    workspaceId, // workspaceId
  ]
  let inserted: { id: string }[]
  try {
    // Positional: drizzle emits `insert into "attachment" (<schema order>)
    // select …`, so the values follow the schema column order, not the
    // migration's.
    inserted = await db
      .insert(attachment)
      .select(
        sql`select ${sql.join(
          values.map((value) => sql`${value}`),
          sql`, `,
        )} where ${quotaFreeSql(workspaceId, input.byteSize)} and ${targetAccessibleSql(target, workspaceId)}`,
      )
      .returning({ id: attachment.id })
  } catch (error) {
    if (!isUniqueViolation(error) || key === undefined) throw error
    // A concurrent begin won the (workspace, idempotencyKey) slot.
    const existing = await db.query.attachment.findFirst({
      where: and(
        eq(attachment.workspaceId, workspaceId),
        eq(attachment.idempotencyKey, key),
      ),
    })
    if (!existing) throw error
    return beginExisting(db, actor, existing, input, target)
  }
  if (inserted.length === 0) {
    // The write-time guard failed after the prechecks: name the real reason.
    await loadAttachmentTarget(db, workspaceId, target)
    throw validationError()
  }
  const row = await loadAttachmentInWorkspace(db, workspaceId, id)
  return detailOf(db, row)
}

/**
 * Stores one immutable block. Only the creator of an uploading upload may
 * write it; the exact size of the position is enforced (full blocks except
 * the last), an identical resend is a no-op, and different bytes at the
 * same position are a conflict. The write-time claim re-checks that the row
 * is still uploading and the target still accessible in the same statement.
 * Bodies over the limits are refused before anything is persisted, and the
 * payload never appears in an error.
 */
export async function putAttachmentChunk(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: { attachmentId: string; data: Uint8Array; index: number },
): Promise<AttachmentDetail> {
  const actor = assertWorkspaceWrite(actorInput)
  assertAccountableActor(actor)
  if (
    typeof input.attachmentId !== "string" ||
    input.attachmentId.length === 0 ||
    typeof input.index !== "number" ||
    !Number.isSafeInteger(input.index)
  ) {
    throw validationError()
  }
  const data = input.data
  if (!(data instanceof Uint8Array) || data.length === 0) {
    throw validationError()
  }

  const row = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    input.attachmentId,
  )
  if (row.status !== "uploading") throw conflictError()
  if (row.createdByUserId !== actor.userId) throw new ForbiddenError()
  const chunkCount = attachmentChunkCount(row.byteSize)
  if (input.index < 0 || input.index >= chunkCount) throw validationError()
  if (data.length !== attachmentChunkSize(row.byteSize, input.index)) {
    throw validationError()
  }
  const target = targetOf(row)
  await loadAttachmentTarget(db, actor.workspaceId, target)

  const stored = await readChunkData(db, row.id, input.index)
  if (stored !== null) {
    if (bytesEqual(stored, data)) return detailOf(db, row)
    throw conflictError()
  }

  const blob = getAttachmentBlob()
  if (blob) {
    const key = attachmentBlobKey(row.id, input.index)
    await storeChunkObject(blob, key, data)
  }

  const claim = and(
    eq(attachment.id, row.id),
    eq(attachment.workspaceId, actor.workspaceId),
    eq(attachment.status, "uploading"),
    targetAccessibleSql(target, actor.workspaceId),
    noOtherChunkSql(row.id, input.index, blob ? "blob" : "db"),
  ) as SQL
  // The persistent progress marker a chunk write leaves behind: the newest
  // blob reference of this exact position, or the database chunk of it. The
  // update below runs only when such a row exists, so a refused, conflicting
  // or invalid write never protects a stale row, and a late clock can never
  // move the marker back.
  const landedChunk = blob
    ? sql`exists (select 1 from ${attachmentBlobChunk} where ${attachmentBlobChunk.attachmentId} = ${row.id} and ${attachmentBlobChunk.chunkIndex} = ${input.index})`
    : sql`exists (select 1 from ${attachmentChunk} where ${attachmentChunk.attachmentId} = ${row.id} and ${attachmentChunk.index} = ${input.index})`
  const written = new Date()
  try {
    // Positional per the schema column order (see insertWhen). The marker
    // update joins the chunk insert in the same atomic batch: the write and
    // the activity it marks are decided together.
    await runAtomic(db, [
      blob
        ? insertWhen(
            db,
            attachmentBlobChunk,
            {
              attachmentId: row.id,
              chunkIndex: input.index,
              byteSize: data.length,
              createdAt: written,
            },
            attachment,
            claim,
          )
        : insertWhen(
            db,
            attachmentChunk,
            {
              attachmentId: row.id,
              byteSize: data.length,
              data,
              index: input.index,
            },
            attachment,
            claim,
          ),
      db
        .update(attachment)
        .set({
          updatedAt: sql`max(${attachment.updatedAt}, ${written.getTime()})`,
        })
        .where(and(eq(attachment.id, row.id), landedChunk)),
    ])
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    // A concurrent put of the same block won the primary key.
    const after = await readChunkData(db, row.id, input.index)
    if (after !== null && bytesEqual(after, data))
      return detailOf(
        db,
        await loadAttachmentInWorkspace(db, actor.workspaceId, row.id),
      )
    throw conflictError()
  }

  const landed = await readChunkData(db, row.id, input.index)
  if (landed !== null) {
    if (bytesEqual(landed, data))
      // The accepted write moved the row's `updatedAt`: report the fresh row,
      // not the pre-write snapshot.
      return detailOf(
        db,
        await loadAttachmentInWorkspace(db, actor.workspaceId, row.id),
      )
    throw conflictError()
  }
  // The write-time claim failed after the prechecks: name the real reason.
  const fresh = await loadAttachmentInWorkspace(
    db,
    actor.workspaceId,
    row.id,
  ).catch(() => null)
  if (!fresh) throw new NotFoundError("errors.common.notFound")
  if (fresh.status !== "uploading") throw conflictError()
  await loadAttachmentTarget(db, actor.workspaceId, targetOf(fresh))
  throw conflictError()
}

/**
 * Flips an uploading upload to `ready` exactly once, with one
 * `attachment.completed` audit event on the target in the same atomic unit.
 * The event claim and the flip both require the row still uploading and the
 * target still accessible at batch time; the flip follows only a landed
 * event, so concurrent completes (even in the same millisecond) leave one
 * change and one event. The stored bytes are verified first, block by block,
 * and cannot change: chunks are immutable and no writer acts on a ready row.
 */
export async function completeAttachment(
  db: AppDatabase,
  actorInput: WorkspaceActor,
  input: { attachmentId: string; now?: Date },
): Promise<AttachmentDetail> {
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
  const target = targetOf(row)
  await loadAttachmentTarget(db, actor.workspaceId, target)
  if (row.status === "ready") return detailOf(db, row)
  if (row.createdByUserId !== actor.userId) throw new ForbiddenError()

  await verifyStoredFile(db, row)

  const now = input.now ?? new Date()
  const eventId = generateId()
  const guard = and(
    eq(attachment.id, row.id),
    eq(attachment.workspaceId, actor.workspaceId),
    eq(attachment.status, "uploading"),
    targetAccessibleSql(target, actor.workspaceId),
  ) as SQL
  const claimed = sql`exists (select 1 from ${activityEvent} where ${activityEvent.id} = ${eventId})`
  const payload = JSON.stringify(
    projectActivityPayloadForStorage("attachment.completed", {
      attachmentId: row.id,
      byteSize: row.byteSize,
    }),
  )
  await runAtomic(db, [
    // The event lands only while the claim holds at batch time… Positional
    // per the activity_event schema order (see activityEventRow).
    db
      .insert(activityEvent)
      .select(
        sql`select ${actor.credentialId ?? null}, ${actor.kind}, ${actor.userId}, ${now.getTime()}, ${eventId}, ${target.type === "issue" ? target.id : null}, ${payload}, ${target.id}, ${target.type}, 'attachment.completed', ${actor.workspaceId} from ${attachment} where ${guard}`,
      ),
    // …and the flip follows only the landed event.
    db
      .update(attachment)
      .set({ status: "ready", updatedAt: now })
      .where(
        and(
          eq(attachment.id, row.id),
          eq(attachment.workspaceId, actor.workspaceId),
          claimed,
        ),
      ),
  ])
  // The flip is tied to the landed event, so after the atomic batch the new
  // row state is the answer: ready (winner) or the refusal the guard named.
  const fresh = await loadAttachmentInWorkspace(db, actor.workspaceId, row.id)
  await loadAttachmentTarget(db, actor.workspaceId, targetOf(fresh))
  if (fresh.status === "ready") return detailOf(db, fresh)
  throw conflictError()
}
