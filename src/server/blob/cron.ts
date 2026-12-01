import type { AppDatabase } from "@/server/commands/types"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"
import { collectAttachmentBlobs, expireAbandonedUploads } from "./gc"
import { getAttachmentBlob } from "./runtime"
import type { BlobStore } from "./types"

const PROXY_HEADERS = [
  "cf-connecting-ip",
  "forwarded",
  "x-forwarded-for",
  "x-real-ip",
]

export async function handleAttachmentGcRequest(
  request: Request,
  deps: {
    db?: AppDatabase
    env?: AppEnv
    blob?: BlobStore | null
    now?: Date
  } = {},
): Promise<Response> {
  if (
    request.headers.get("x-edger-internal") !== "true" ||
    PROXY_HEADERS.some((name) => request.headers.has(name))
  )
    return new Response(null, { status: 404 })
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { Allow: "POST" } })
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
  }
  try {
    const env = deps.env ?? getEnv()
    const db = deps.db ?? getDb(env)
    // Expire abandoned uploads first, then sweep objects: the blobs an
    // expired upload leaves behind are orphans this same round can collect
    // once each object itself is past the grace. Both modes run the
    // expiration; only the object sweep needs the bucket.
    const expired = (await expireAbandonedUploads(db, { now: deps.now }))
      .expired
    const blob = deps.blob === undefined ? getAttachmentBlob(env) : deps.blob
    const result = blob
      ? {
          ...(await collectAttachmentBlobs(db, blob, { now: deps.now })),
          expired,
        }
      : { scanned: 0, deleted: 0, pages: 0, expired }
    return new Response(JSON.stringify(result), { status: 200, headers })
  } catch {
    console.warn("cinzel attachment gc failed")
    return new Response('{"status":"error"}', { status: 500, headers })
  }
}
