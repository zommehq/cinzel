import type { AppDatabase } from "@/server/commands/types"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"
import { collectAttachmentBlobs } from "./gc"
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
    const blob = deps.blob === undefined ? getAttachmentBlob(env) : deps.blob
    const result = blob
      ? await collectAttachmentBlobs(deps.db ?? getDb(env), blob, {
          now: deps.now,
        })
      : { scanned: 0, deleted: 0, pages: 0 }
    return new Response(JSON.stringify(result), { status: 200, headers })
  } catch {
    console.warn("cinzel attachment gc failed")
    return new Response('{"status":"error"}', { status: 500, headers })
  }
}
