import { and, eq, inArray, or, sql } from "drizzle-orm"
import type { AppDatabase } from "@/server/commands/types"
import {
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import type { BlobStore } from "./types"

const GRACE_MS = 24 * 60 * 60 * 1000
const PAGE_LIMIT = 10
const REFERENCE_BATCH = 100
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
