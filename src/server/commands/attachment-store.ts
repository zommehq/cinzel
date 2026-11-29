import { sha256 } from "@noble/hashes/sha2.js"
import { and, asc, eq, gte, inArray, lt, type SQL, sql } from "drizzle-orm"
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_VERIFY_PAGE_CHUNKS,
  ATTACHMENT_WORKSPACE_BYTES,
  type AttachmentStatus,
  type AttachmentTargetType,
  attachmentChunkCount,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import { attachmentBlobKey, getAttachmentBlob } from "@/server/blob/runtime"
import type { BlobStore } from "@/server/blob/types"
import {
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import type { AttachmentTarget } from "./attachment-target"
import { conflictError } from "./attachment-validation"
import type { AppDatabase } from "./types"

type AttachmentRow = {
  byteSize: number
  createdAt: Date
  createdByUserId: string
  filename: string
  id: string
  idempotencyKey: string | null
  mediaType: string
  sha256: string
  status: AttachmentStatus
  targetId: string
  targetType: AttachmentTargetType
  updatedAt: Date
  workspaceId: string
}

/** Metadata of one attachment, never its bytes. */
export interface AttachmentDetail {
  byteSize: number
  /** Always `ATTACHMENT_CHUNK_BYTES`. */
  chunkBytes: number
  /** `ceil(byteSize / chunkBytes)`. */
  chunkCount: number
  createdAt: Date
  createdByUserId: string
  filename: string
  id: string
  idempotencyKey: string | null
  mediaType: string
  /**
   * Block positions already stored, ascending. For `uploading` this is the
   * resume map; for `ready` it is `0..chunkCount-1`.
   */
  receivedChunkIndexes: number[]
  sha256: string
  status: AttachmentStatus
  targetId: string
  targetType: AttachmentTargetType
  updatedAt: Date
  workspaceId: string
}

export type { AttachmentRow }

export function fullIndexes(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i)
}

export function detailFromRow(
  row: AttachmentRow,
  received: number[],
): AttachmentDetail {
  return {
    byteSize: row.byteSize,
    chunkBytes: ATTACHMENT_CHUNK_BYTES,
    chunkCount: attachmentChunkCount(row.byteSize),
    createdAt: row.createdAt,
    createdByUserId: row.createdByUserId,
    filename: row.filename,
    id: row.id,
    idempotencyKey: row.idempotencyKey,
    mediaType: row.mediaType,
    receivedChunkIndexes: received,
    sha256: row.sha256,
    status: row.status,
    targetId: row.targetId,
    targetType: row.targetType,
    updatedAt: row.updatedAt,
    workspaceId: row.workspaceId,
  }
}

async function receivedIndexes(
  db: AppDatabase,
  attachmentId: string,
): Promise<number[]> {
  const rows = await db
    .select({ index: attachmentChunk.index })
    .from(attachmentChunk)
    .where(eq(attachmentChunk.attachmentId, attachmentId))
    .unionAll(
      db
        .select({ index: attachmentBlobChunk.chunkIndex })
        .from(attachmentBlobChunk)
        .where(eq(attachmentBlobChunk.attachmentId, attachmentId)),
    )
    .orderBy(asc(sql`"index"`))
  return rows.map((row) => row.index)
}

/** The detail of a known row; `ready` rows skip the chunk index re-read. */
export async function detailOf(
  db: AppDatabase,
  row: AttachmentRow,
): Promise<AttachmentDetail> {
  if (row.status === "ready") {
    return detailFromRow(row, fullIndexes(attachmentChunkCount(row.byteSize)))
  }
  return detailFromRow(row, await receivedIndexes(db, row.id))
}

export async function loadAttachmentInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  attachmentId: string,
): Promise<AttachmentRow> {
  const row = await db.query.attachment.findFirst({
    where: and(
      eq(attachment.id, attachmentId),
      eq(attachment.workspaceId, workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.common.notFound")
  return row
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export async function readChunkData(
  db: AppDatabase,
  attachmentId: string,
  index: number,
): Promise<Uint8Array | null> {
  const reference = await db.query.attachmentBlobChunk.findFirst({
    where: and(
      eq(attachmentBlobChunk.attachmentId, attachmentId),
      eq(attachmentBlobChunk.chunkIndex, index),
    ),
  })
  if (reference)
    return readBlobChunk(
      getAttachmentBlob(),
      attachmentId,
      index,
      reference.byteSize,
    )
  const rows = await db
    .select({ data: attachmentChunk.data })
    .from(attachmentChunk)
    .where(
      and(
        eq(attachmentChunk.attachmentId, attachmentId),
        eq(attachmentChunk.index, index),
      ),
    )
    .limit(1)
  return rows.length === 1 ? rows[0].data : null
}

export async function readBlobChunk(
  blob: BlobStore | null,
  id: string,
  index: number,
  byteSize: number,
): Promise<Uint8Array> {
  if (!blob) throw new Error("ATTACHMENT_BLOB_UNAVAILABLE")
  const object = await blob.get(attachmentBlobKey(id, index))
  if (object === null) throw new Error("ATTACHMENT_BLOB_MISSING")
  if (object.bytes.length !== byteSize)
    throw new Error("ATTACHMENT_BLOB_CORRUPT")
  return object.bytes
}

/** Write-time cross-table exclusion, in the same statement as each insert. */
export function noOtherChunkSql(
  id: string,
  index: number,
  destination: "db" | "blob",
): SQL {
  return destination === "blob"
    ? sql`not exists (select 1 from ${attachmentChunk} where ${attachmentChunk.attachmentId} = ${id} and ${attachmentChunk.index} = ${index})`
    : sql`not exists (select 1 from ${attachmentBlobChunk} where ${attachmentBlobChunk.attachmentId} = ${id} and ${attachmentBlobChunk.chunkIndex} = ${index})`
}

/** Equal metadata, target and hash: an idempotent retry of the same upload. */
export function sameUpload(
  row: AttachmentRow,
  input: {
    byteSize: number
    filename: string
    mediaType: string
    sha256: string
  },
  target: AttachmentTarget,
): boolean {
  return (
    row.byteSize === input.byteSize &&
    row.filename === input.filename &&
    row.mediaType === input.mediaType &&
    row.sha256 === input.sha256 &&
    row.targetType === target.type &&
    row.targetId === target.id
  )
}

/** Quota still admits `byteSize` more reserved bytes in the workspace. */
export function quotaFreeSql(workspaceId: string, byteSize: number): SQL {
  // No table alias here: the statement is evaluated inside the begin's
  // INSERT…SELECT WHERE clause, and an aliased self-reference would dangle.
  return sql`(select coalesce(sum(${attachment.byteSize}), 0) from ${attachment} where ${attachment.workspaceId} = ${workspaceId} and ${attachment.status} in ('uploading', 'ready')) + ${byteSize} <= ${ATTACHMENT_WORKSPACE_BYTES}`
}

export async function workspaceUsedBytes(
  db: AppDatabase,
  workspaceId: string,
): Promise<number> {
  const [row] = await db
    .select({
      used: sql<number>`coalesce(sum(${attachment.byteSize}), 0)`,
    })
    .from(attachment)
    .where(
      and(
        eq(attachment.workspaceId, workspaceId),
        inArray(attachment.status, ["uploading", "ready"]),
      ),
    )
  return row.used
}

/**
 * Re-reads the stored blocks (no BLOB is loaded more than
 * `ATTACHMENT_VERIFY_PAGE_CHUNKS` at a time) and proves them: every position
 * present at its exact size, the total equals the declared byte size, and
 * the incremental SHA256 matches the declared digest. Throws a conflict
 * otherwise; never loads another upload's bytes in the same command.
 */
export async function verifyStoredFile(
  db: AppDatabase,
  row: AttachmentRow,
): Promise<void> {
  const chunkCount = attachmentChunkCount(row.byteSize)
  const positions = db
    .select({ index: attachmentChunk.index })
    .from(attachmentChunk)
    .where(eq(attachmentChunk.attachmentId, row.id))
    .unionAll(
      db
        .select({ index: attachmentBlobChunk.chunkIndex })
        .from(attachmentBlobChunk)
        .where(eq(attachmentBlobChunk.attachmentId, row.id)),
    )
    .as("positions")
  const [stats] = await db
    .select({
      count: sql<number>`count(*)`,
      distinctCount: sql<number>`count(distinct ${positions.index})`,
      minIndex: sql<number | null>`min(${positions.index})`,
      maxIndex: sql<number | null>`max(${positions.index})`,
    })
    .from(positions)
  // Distinct positions by primary key: count + span pin down the exact set.
  if (
    stats.count !== chunkCount ||
    stats.distinctCount !== chunkCount ||
    stats.minIndex !== 0 ||
    stats.maxIndex !== chunkCount - 1
  ) {
    throw conflictError()
  }

  const hash = sha256.create()
  let total = 0
  for (
    let start = 0;
    start < chunkCount;
    start += ATTACHMENT_VERIFY_PAGE_CHUNKS
  ) {
    const end = Math.min(start + ATTACHMENT_VERIFY_PAGE_CHUNKS, chunkCount)
    const page = await db
      .select({
        data: attachmentChunk.data,
        index: attachmentChunk.index,
        byteSize: attachmentChunk.byteSize,
        isBlob: sql<number>`0`.as("isBlob"),
      })
      .from(attachmentChunk)
      .where(
        and(
          eq(attachmentChunk.attachmentId, row.id),
          gte(attachmentChunk.index, start),
          lt(attachmentChunk.index, end),
        ),
      )
      .unionAll(
        db
          .select({
            data: sql<Buffer>`x''`,
            index: attachmentBlobChunk.chunkIndex,
            byteSize: attachmentBlobChunk.byteSize,
            isBlob: sql<number>`1`,
          })
          .from(attachmentBlobChunk)
          .where(
            and(
              eq(attachmentBlobChunk.attachmentId, row.id),
              gte(attachmentBlobChunk.chunkIndex, start),
              lt(attachmentBlobChunk.chunkIndex, end),
            ),
          ),
      )
      .orderBy(asc(sql`"index"`))
    if (page.length !== end - start) throw conflictError()
    for (const block of page) {
      const data = block.isBlob
        ? await readBlobChunk(
            getAttachmentBlob(),
            row.id,
            block.index,
            block.byteSize,
          )
        : block.data
      if (data.length !== attachmentChunkSize(row.byteSize, block.index)) {
        throw conflictError()
      }
      hash.update(data)
      total += data.length
    }
  }
  if (total !== row.byteSize) throw conflictError()

  let digest = ""
  const bytes = hash.digest()
  for (let i = 0; i < bytes.length; i += 1) {
    digest += bytes[i].toString(16).padStart(2, "0")
  }
  if (digest !== row.sha256) throw conflictError()
}
