import { and, asc, eq, gt, inArray, lt, or, type SQL, sql } from "drizzle-orm"
import { uploadDeleteStatements } from "@/server/commands/attachment-read"
import type { AppDatabase } from "@/server/commands/types"
import {
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import type { BlobStore } from "./types"

const GRACE_MS = 24 * 60 * 60 * 1000
const PAGE_LIMIT = 10
const REFERENCE_BATCH = 100
/** Upload expiry reads its candidates in fixed pages of this size… */
const EXPIRE_PAGE_SIZE = 10
/** …and never touches more than 10 pages (100 rows) in one round. */
const EXPIRE_PAGE_LIMIT = 10
/** Marks a row that protects every chunk position of its attachment. */
const EVERY_INDEX = -1

type Candidate = { key: string; attachmentId: string; index: number }

function batches(items: Candidate[]): Candidate[][] {
  return Array.from(
    { length: Math.ceil(items.length / REFERENCE_BATCH) },
    (_, i) => items.slice(i * REFERENCE_BATCH, (i + 1) * REFERENCE_BATCH),
  )
}

/**
 * The candidates nothing uses: no chunk row in either table and no attachment
 * still `uploading`, which may write a row for any of its positions. A row in
 * `attachment_chunk` counts too: its object is what `--copy` wrote for the
 * `--flip`. One statement reads all three, so a flip (reference inserted and
 * source row deleted in one batch) or a completion is never seen halfway.
 * `candidates` must not be empty: an empty `or` would drop the filter.
 */
async function unreferenced(
  db: AppDatabase,
  candidates: Candidate[],
): Promise<Candidate[]> {
  const rows = await db
    .select({
      attachmentId: attachmentBlobChunk.attachmentId,
      index: attachmentBlobChunk.chunkIndex,
    })
    .from(attachmentBlobChunk)
    .where(
      or(
        ...candidates.map((item) =>
          and(
            eq(attachmentBlobChunk.attachmentId, item.attachmentId),
            eq(attachmentBlobChunk.chunkIndex, item.index),
          ),
        ),
      ),
    )
    .unionAll(
      db
        .select({
          attachmentId: attachmentChunk.attachmentId,
          index: attachmentChunk.index,
        })
        .from(attachmentChunk)
        .where(
          or(
            ...candidates.map((item) =>
              and(
                eq(attachmentChunk.attachmentId, item.attachmentId),
                eq(attachmentChunk.index, item.index),
              ),
            ),
          ),
        ),
    )
    .unionAll(
      db
        .select({
          attachmentId: attachment.id,
          index: sql<number>`${EVERY_INDEX}`,
        })
        .from(attachment)
        .where(
          and(
            inArray(
              attachment.id,
              candidates.map((item) => item.attachmentId),
            ),
            eq(attachment.status, "uploading"),
          ),
        ),
    )
  const used = new Set(rows.map((row) => `${row.attachmentId}/${row.index}`))
  return candidates.filter(
    (item) =>
      !used.has(`${item.attachmentId}/${item.index}`) &&
      !used.has(`${item.attachmentId}/${EVERY_INDEX}`),
  )
}

/**
 * A row whose newest blob reference is newer than the cutoff was written
 * effectively, even if an older build never reflected that write in the
 * upload's `updatedAt`. In a candidate `SELECT` and in the delete guard
 * alike, `attachment.id` is the row under evaluation.
 */
function noFreshChunkRef(cutoffMs: number): SQL {
  return sql`not exists (select 1 from ${attachmentBlobChunk} where ${attachmentBlobChunk.attachmentId} = ${attachment.id} and ${attachmentBlobChunk.createdAt} >= ${cutoffMs})`
}

/**
 * Expires abandoned uploads: an `uploading` row whose last effective chunk
 * write (its `updatedAt`, refreshed monotonically by every accepted write, or
 * the newest blob reference an older build left unreflected) sits strictly
 * more than the GC grace behind `now` loses its row and its chunks, exactly as
 * a cancel does, but without an audit event — the system removes the upload,
 * nobody did. Ready rows survive: their bytes belong to the target now.
 *
 * The round is bounded (≤10 pages of 10, keyset-ordered by `(updatedAt, id)`)
 * and every delete re-validates status and age inside its own statement: a
 * writer that lands between the page read and the delete keeps its row and
 * its chunks, and a concurrent complete keeps the ready row. Blob objects
 * freed here are collected by the same round's `collectAttachmentBlobs`, or
 * by a later one once the object itself is old enough.
 */
export async function expireAbandonedUploads(
  db: AppDatabase,
  options: { now?: Date; pageLimit?: number } = {},
): Promise<{ expired: number }> {
  const cutoffMs = (options.now ?? new Date()).getTime() - GRACE_MS
  const cutoff = new Date(cutoffMs)
  const limit = options.pageLimit ?? EXPIRE_PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > EXPIRE_PAGE_LIMIT)
    throw new Error("UPLOAD_EXPIRE_LIMIT")
  const stale = and(
    eq(attachment.status, "uploading"),
    lt(attachment.updatedAt, cutoff),
    noFreshChunkRef(cutoffMs),
  ) as SQL
  let expired = 0
  let pages = 0
  let cursor: { updatedAt: Date; id: string } | undefined
  while (pages < limit) {
    const rows = await db
      .select({ id: attachment.id, updatedAt: attachment.updatedAt })
      .from(attachment)
      .where(
        and(
          stale,
          cursor
            ? (or(
                gt(attachment.updatedAt, cursor.updatedAt),
                and(
                  eq(attachment.updatedAt, cursor.updatedAt),
                  gt(attachment.id, cursor.id),
                ),
              ) as SQL)
            : undefined,
        ),
      )
      .orderBy(asc(attachment.updatedAt), asc(attachment.id))
      .limit(EXPIRE_PAGE_SIZE)
    pages++
    if (rows.length === 0) break
    // The guard re-reads status and age at delete time; the chunk deletes
    // follow only the landed row delete (see uploadDeleteStatements).
    for (const row of rows)
      await runAtomic(db, uploadDeleteStatements(db, row.id, stale))
    const last = rows[rows.length - 1]
    cursor = { updatedAt: last.updatedAt, id: last.id }
    const left = await db
      .select({ id: attachment.id })
      .from(attachment)
      .where(
        inArray(
          attachment.id,
          rows.map((row) => row.id),
        ),
      )
    expired += rows.length - left.length
    if (rows.length < EXPIRE_PAGE_SIZE) break
  }
  return { expired }
}

export async function collectAttachmentBlobs(
  db: AppDatabase,
  blob: BlobStore,
  options: { now?: Date; pageLimit?: number } = {},
): Promise<{ scanned: number; deleted: number; pages: number }> {
  const cutoff = (options.now ?? new Date()).getTime() - GRACE_MS
  const limit = options.pageLimit ?? PAGE_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMIT)
    throw new Error("BLOB_GC_LIMIT")
  let cursor: string | undefined
  let scanned = 0
  let deleted = 0
  let pages = 0
  const seen = new Set<string>()
  while (pages < limit) {
    const page = await blob.list({ prefix: "attachments/", cursor })
    pages++
    const candidates: Candidate[] = []
    for (const item of page.items) {
      scanned++
      const match =
        /^attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(0|[1-9][0-9]{0,2})$/i.exec(
          item.key,
        )
      // Never interpret a malformed object key as an authorized deletion.
      if (
        !match ||
        Number(match[2]) > 341 ||
        !Number.isFinite(item.uploaded.getTime()) ||
        item.uploaded.getTime() >= cutoff
      )
        continue
      candidates.push({
        key: item.key,
        attachmentId: match[1],
        index: Number(match[2]),
      })
    }
    const orphans: Candidate[] = []
    for (const batch of batches(candidates))
      orphans.push(...(await unreferenced(db, batch)))
    for (const batch of batches(orphans)) {
      // Read again right before this delete. After it, no app path can add a
      // row for a key it returns: that takes an `uploading` attachment or a
      // row of `attachment_chunk`, and either would have kept the key here.
      const still = await unreferenced(db, batch)
      if (!still.length) continue
      await blob.deleteMany(still.map((item) => item.key))
      deleted += still.length
    }
    if (page.cursor === null) break
    if (seen.has(page.cursor)) throw new Error("BLOB_RESPONSE")
    seen.add(page.cursor)
    cursor = page.cursor
  }
  return { scanned, deleted, pages }
}
