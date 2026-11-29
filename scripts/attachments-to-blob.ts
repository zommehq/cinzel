/** Explicit opt-in backfill. --flip requires an operator-approved backup first. */
import { createClient } from "@libsql/client"
import { sha256 } from "@noble/hashes/sha2.js"
import { and, asc, eq, gt, or, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/libsql"
import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import { readBlobEnv, resolveBlobConfig } from "@/server/blob/config"
import { attachmentBlobKey } from "@/server/blob/runtime"
import { S3Blob } from "@/server/blob/s3"
import type { BlobStore } from "@/server/blob/types"
import { bytesEqual } from "@/server/commands/attachment-store"
import type { AppDatabase } from "@/server/commands/types"
import * as schema from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"

export type MigrationMode = "--dry-run" | "--copy" | "--flip"
/**
 * Bytes one page of full chunks may carry. The production sqld refuses a
 * response above 10 MB (`RESPONSE_TOO_LARGE`), and each row brings its `data`.
 */
export const BACKFILL_PAGE_BYTES = 4 * 1024 * 1024
export const BACKFILL_PAGE_SIZE = Math.max(
  1,
  Math.floor(BACKFILL_PAGE_BYTES / ATTACHMENT_CHUNK_BYTES),
)
/** New tries after a refused `If-Match`, besides the first one. */
const REPLACE_RETRIES = 3

type SourceChunk = typeof schema.attachmentChunk.$inferSelect

/** Still the database row that was read, with no blob reference. */
async function isUnflippedSource(
  db: AppDatabase,
  row: SourceChunk,
): Promise<boolean> {
  const { attachmentChunk: source, attachmentBlobChunk: reference } = schema
  const found = await db
    .select({ index: source.index })
    .from(source)
    .where(
      and(
        eq(source.attachmentId, row.attachmentId),
        eq(source.index, row.index),
        sql`${source.data} = ${new Uint8Array(row.data)}`,
        sql`not exists (select 1 from ${reference} where ${reference.attachmentId} = ${row.attachmentId} and ${reference.chunkIndex} = ${row.index})`,
      ),
    )
    .limit(1)
  return found.length === 1
}

/**
 * `--copy` over an object that already existed. The database bytes rule while
 * the chunk has no blob reference. Every replacement is bound by `If-Match` to
 * the object that was read; equal bytes are rewritten to restart the GC grace.
 * Answers whether different bytes were overwritten.
 */
async function rewriteFromSource(
  db: AppDatabase,
  blob: BlobStore,
  key: string,
  row: SourceChunk,
): Promise<boolean> {
  for (let retry = 0; retry <= REPLACE_RETRIES; retry++) {
    const existing = await blob.get(key)
    if (existing === null) {
      const created = await blob.put(key, row.data, { ifNoneMatch: "*" })
      if (created === "created") return false
      continue
    }
    const divergent = !bytesEqual(existing.bytes, row.data)
    // Asked after the GET: a later change of the object fails the `If-Match`.
    if (divergent && !(await isUnflippedSource(db, row))) break
    const outcome = await blob.put(key, row.data, { ifMatch: existing.etag })
    if (outcome === "replaced") return divergent
  }
  throw new Error("ATTACHMENT_BLOB_VERIFY")
}

export async function migrateAttachments(
  db: AppDatabase,
  blob: BlobStore | null,
  mode: MigrationMode,
) {
  if (mode !== "--dry-run" && !blob) throw new Error("BLOB_CONFIG")
  const { attachmentChunk: source, attachmentBlobChunk: reference } = schema
  const counts = {
    chunks: 0,
    bytes: 0,
    copied: 0,
    overwritten: 0,
    flipped: 0,
  }
  if (mode === "--dry-run") {
    const [total] = await db
      .select({
        chunks: sql<number>`count(*)`,
        bytes: sql<number>`coalesce(sum(${source.byteSize}),0)`,
      })
      .from(source)
    return { ...counts, ...total }
  }
  let cursor: { id: string; index: number } | undefined
  for (;;) {
    const page = await db
      .select()
      .from(source)
      .where(
        cursor
          ? or(
              gt(source.attachmentId, cursor.id),
              and(
                eq(source.attachmentId, cursor.id),
                gt(source.index, cursor.index),
              ),
            )
          : undefined,
      )
      .orderBy(asc(source.attachmentId), asc(source.index))
      .limit(BACKFILL_PAGE_SIZE)
    if (!page.length) break
    for (const row of page) {
      counts.chunks++
      counts.bytes += row.byteSize
      if (blob) {
        const key = attachmentBlobKey(row.attachmentId, row.index)
        const overwritten =
          mode === "--copy" &&
          (await blob.put(key, row.data, { ifNoneMatch: "*" })) === "exists" &&
          (await rewriteFromSource(db, blob, key, row))
        const stored = (await blob.get(key))?.bytes
        if (
          stored === undefined ||
          stored.length !== row.byteSize ||
          !bytesEqual(sha256(stored), sha256(row.data))
        )
          throw new Error("ATTACHMENT_BLOB_VERIFY")
        if (mode === "--copy") counts.copied++
        if (overwritten) counts.overwritten++
        if (mode === "--flip") {
          // SQLite has no built-in SHA256: after comparing the source digest
          // with GET, byte equality against that exact snapshot is the atomic
          // hash guard. A changed source cannot pass it, even inside the race
          // between the GET and this batch. No blob bytes are deleted here.
          const sameHashSnapshot = sql`${source.data} = ${new Uint8Array(row.data)}`
          const guard = and(
            eq(source.attachmentId, row.attachmentId),
            eq(source.index, row.index),
            sameHashSnapshot,
            sql`not exists (select 1 from ${reference} where ${reference.attachmentId} = ${row.attachmentId} and ${reference.chunkIndex} = ${row.index})`,
          )
          const result = await runAtomic(db, [
            insertWhen(
              db,
              reference,
              {
                attachmentId: row.attachmentId,
                chunkIndex: row.index,
                byteSize: row.byteSize,
                createdAt: new Date(),
              },
              source,
              guard as NonNullable<typeof guard>,
            ).returning({ id: reference.attachmentId }),
            db
              .delete(source)
              .where(
                and(
                  eq(source.attachmentId, row.attachmentId),
                  eq(source.index, row.index),
                  sql`changes() = 1`,
                ),
              ),
          ])
          if ((result[0] as unknown[]).length) counts.flipped++
        }
      }
      cursor = { id: row.attachmentId, index: row.index }
    }
  }
  return counts
}

async function main() {
  const args = process.argv.slice(2)
  const mode = args[0] ?? "--dry-run"
  if (args.length > 1 || !["--dry-run", "--copy", "--flip"].includes(mode))
    throw new Error("ATTACHMENT_BLOB_USAGE")
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL_REQUIRED")
  const config = resolveBlobConfig(readBlobEnv())
  const blob = config ? new S3Blob(config) : null
  const client = createClient({
    url,
    authToken: process.env.DATABASE_AUTH_TOKEN?.trim() || undefined,
  })
  try {
    const counts = await migrateAttachments(
      drizzle(client, { schema }),
      blob,
      mode as MigrationMode,
    )
    console.log(JSON.stringify(counts))
  } finally {
    client.close()
  }
}

// Bun is the CLI runtime; importing this module from vitest never runs it.
if (process.argv[1]?.endsWith("/attachments-to-blob.ts")) {
  main().catch(() => {
    console.error("ATTACHMENT_BLOB_MIGRATION_FAILED")
    process.exitCode = 1
  })
}
