// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_IDEMPOTENCY_KEY,
  ATTACHMENT_MAX_NAME,
  ATTACHMENT_PAGE_MAX,
  ATTACHMENT_TARGET_TYPES,
  type AttachmentTargetType,
  attachmentChunkCount,
  isAttachmentByteSize,
  isAttachmentFilename,
  isAttachmentIdempotencyKey,
  isAttachmentMediaType,
  isAttachmentSha256,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"
import { NotFoundError, ValidationError } from "@/server/errors"

/**
 * Input boundary of the private attachment HTTP transport: the closed path
 * set under `/attachments`, the list query and the bounded request bodies.
 *
 * The parser never guesses: an id that is not the exact shape the commands
 * generate, an escaped or percent-encoded segment, a trailing slash, an
 * unexpected segment or a query parameter outside the closed set is refused,
 * not reinterpreted. Bodies are read while streaming with a hard cap, so an
 * oversized or aborted upload is refused before any byte reaches the
 * database and the request stream is cancelled.
 */

export const ATTACHMENT_PATH_PREFIX = "/attachments"

/** One closed path under the prefix; nothing else exists. */
export type AttachmentRoute =
  | { kind: "cancel"; id: string }
  | { kind: "chunk"; id: string; index: number }
  | { kind: "complete"; id: string }
  | { kind: "content"; id: string }
  | { kind: "index" }
  | { kind: "metadata"; id: string }

/** The methods each closed path answers; anything else is a 405 with Allow. */
export const ROUTE_METHODS: Record<AttachmentRoute["kind"], readonly string[]> =
  {
    index: ["GET", "POST"],
    cancel: ["DELETE"],
    chunk: ["PUT"],
    complete: ["POST"],
    content: ["GET", "HEAD"],
    metadata: ["GET"],
  }

/** Write methods: for cookie (human) actors these demand a trusted Origin. */
export const WRITE_METHODS: ReadonlySet<string> = new Set([
  "DELETE",
  "POST",
  "PUT",
])

/**
 * Attachment ids are `crypto.randomUUID()` at generation; a segment that is
 * not exactly that shape is refused here instead of guessed as an id.
 */
const ATTACHMENT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Canonical non-negative integer: no sign, no leading zero, no decimal. */
const CANONICAL_NON_NEGATIVE = /^(0|[1-9][0-9]*)$/
/** No file has more blocks than the 64 MiB cap does; beyond it, no index. */
const MAX_CHUNK_INDEX = attachmentChunkCount(ATTACHMENT_MAX_BYTES) - 1

function unknown(): NotFoundError {
  return new NotFoundError("errors.common.notFound")
}

export function isAttachmentPath(pathname: string): boolean {
  return (
    pathname === ATTACHMENT_PATH_PREFIX ||
    pathname.startsWith(`${ATTACHMENT_PATH_PREFIX}/`)
  )
}

/**
 * Resolves one closed path; every other shape under the prefix is an
 * unknown route. Query strings are not part of the path and are handled
 * per route.
 */
export function parseAttachmentRoute(url: URL): AttachmentRoute {
  const pathname = url.pathname
  if (!isAttachmentPath(pathname)) throw unknown()
  const rest = pathname.slice(ATTACHMENT_PATH_PREFIX.length)
  if (rest === "" || rest === "/") return { kind: "index" }
  const segments = rest.slice(1).split("/")
  for (const segment of segments) {
    // An empty segment is a trailing or doubled slash: refused, not guessed.
    if (segment === "") throw unknown()
  }
  const id = segments[0]
  if (!ATTACHMENT_ID.test(id)) throw unknown()
  if (segments.length === 1) return { kind: "cancel", id }
  if (segments.length === 2) {
    const part = segments[1]
    if (part === "metadata") return { kind: "metadata", id }
    if (part === "complete") return { kind: "complete", id }
    if (part === "content") return { kind: "content", id }
    throw unknown()
  }
  if (segments.length === 3) {
    if (segments[1] !== "chunks") throw unknown()
    const rawIndex = segments[2]
    if (!CANONICAL_NON_NEGATIVE.test(rawIndex)) throw unknown()
    const index = Number(rawIndex)
    if (index > MAX_CHUNK_INDEX) throw unknown()
    return { kind: "chunk", id, index }
  }
  throw unknown()
}

export interface AttachmentListQuery {
  cursor?: string
  idempotencyKey?: string
  limit?: number
  target: { id: string; type: AttachmentTargetType }
}

const LIST_PARAMS = [
  "cursor",
  "idempotencyKey",
  "limit",
  "targetId",
  "targetType",
] as const

/**
 * The strict query of `GET /attachments`. The bounds mirror the command:
 * `targetType` one of the four, `targetId` a real id shape, `limit` 1..100,
 * `idempotencyKey` ≤ 200, `cursor` opaque and non-empty. A duplicated or
 * unknown parameter is refused, never silently dropped or defaulted.
 */
export function parseAttachmentListQuery(url: URL): AttachmentListQuery {
  const params = url.searchParams
  const names = [...new Set(params.keys())]
  for (const name of names) {
    if (!(LIST_PARAMS as readonly string[]).includes(name)) {
      throw new ValidationError("errors.common.unknown")
    }
  }
  for (const name of LIST_PARAMS) {
    if (params.getAll(name).length > 1) {
      throw new ValidationError("errors.common.unknown")
    }
  }
  const targetType = params.get("targetType")
  if (targetType === null || !isAttachmentTargetType(targetType)) {
    throw new ValidationError("errors.common.unknown")
  }
  const targetId = params.get("targetId")
  if (targetId === null || !ATTACHMENT_ID.test(targetId)) {
    throw new ValidationError("errors.common.unknown")
  }
  let limit: number | undefined
  const rawLimit = params.get("limit")
  if (rawLimit !== null) {
    if (!CANONICAL_NON_NEGATIVE.test(rawLimit)) {
      throw new ValidationError("errors.common.unknown")
    }
    limit = Number(rawLimit)
    if (limit < 1 || limit > ATTACHMENT_PAGE_MAX) {
      throw new ValidationError("errors.common.unknown")
    }
  }
  const cursor = params.get("cursor")
  if (cursor !== null && cursor.length === 0) {
    throw new ValidationError("errors.common.unknown")
  }
  const idempotencyKey = params.get("idempotencyKey")
  if (
    idempotencyKey !== null &&
    (idempotencyKey.length === 0 ||
      idempotencyKey.length > ATTACHMENT_MAX_IDEMPOTENCY_KEY)
  ) {
    throw new ValidationError("errors.common.unknown")
  }
  return {
    target: { id: targetId, type: targetType },
    ...(cursor !== null ? { cursor } : {}),
    ...(idempotencyKey !== null ? { idempotencyKey } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

/** `GET /attachments` begin body: metadata only, bounded at 16 KiB. */
export const BEGIN_BODY_MAX_BYTES = 16 * 1024
/** `POST …/complete` body: empty or `{}`, bounded at 1 KiB. */
export const COMPLETE_BODY_MAX_BYTES = 1024

/**
 * The strict shape of a begin body: metadata only, every field re-checked
 * against the same pure validators the command applies, nothing extra.
 * `target` is a closed pair — the command takes no other target shape.
 */
export const beginBodyInput = z
  .object({
    byteSize: z.number().int().min(1).max(ATTACHMENT_MAX_BYTES),
    filename: z.string().min(1).max(ATTACHMENT_MAX_NAME),
    idempotencyKey: z
      .string()
      .min(1)
      .max(ATTACHMENT_MAX_IDEMPOTENCY_KEY)
      .optional(),
    mediaType: z.string().min(1).max(127),
    sha256: z.string().length(64),
    target: z
      .object({
        id: z.string().min(1),
        type: z.enum(ATTACHMENT_TARGET_TYPES),
      })
      .strict(),
  })
  .strict()
  .refine(
    (value) =>
      isAttachmentByteSize(value.byteSize) &&
      isAttachmentFilename(value.filename) &&
      isAttachmentMediaType(value.mediaType) &&
      isAttachmentSha256(value.sha256) &&
      (value.idempotencyKey === undefined ||
        isAttachmentIdempotencyKey(value.idempotencyKey)),
    { message: "attachment metadata out of bounds" },
  )

/** Strictly parses a begin body; a malformed shape is a validation error. */
export function parseBeginBody(
  bytes: Uint8Array,
): z.infer<typeof beginBodyInput> {
  if (bytes.length === 0) throw new ValidationError("errors.common.unknown")
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new ValidationError("errors.common.unknown")
  }
  const parsed = beginBodyInput.safeParse(value)
  if (!parsed.success) throw new ValidationError("errors.common.unknown")
  return parsed.data
}

export function assertAttachmentNotAborted(request: Request): void {
  if (request.signal.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError")
  }
}

/**
 * Reads the request body while streaming, refusing it as soon as it would
 * pass `maxBytes` (or the request is aborted). Nothing is returned for a
 * refused body, so no oversized byte is ever held, written or echoed.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  assertAttachmentNotAborted(request)
  const body = request.body
  if (body === null) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const cancel = () => {
    void reader.cancel().catch(() => undefined)
  }
  request.signal.addEventListener("abort", cancel, { once: true })
  try {
    for (;;) {
      assertAttachmentNotAborted(request)
      const { done, value } = await reader.read()
      assertAttachmentNotAborted(request)
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        throw new ValidationError("errors.common.unknown")
      }
      chunks.push(value)
    }
  } catch (error) {
    // Release the stream: the client is told to stop sending.
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    request.signal.removeEventListener("abort", cancel)
    reader.releaseLock()
  }
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    data.set(chunk, offset)
    offset += chunk.byteLength
  }
  return data
}

/** Strict JSON value: a plain object with exactly no keys. */
export function isStrictEmptyJsonObject(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return true
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return false
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false
  }
  return Object.keys(value).length === 0
}
