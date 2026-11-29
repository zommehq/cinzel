/**
 * Pure constants and predicates for native binary attachments. Client-safe:
 * no drizzle, no server imports. The command layer re-checks everything at
 * every read/write; these helpers keep the rules in one place.
 */

/**
 * One resumable block: 192 KiB raw (≈256 KiB base64, inside the 4 MiB request
 * frame confirmed for the EdgeR runtime).
 */
export const ATTACHMENT_CHUNK_BYTES = 192 * 1024

/** Hard cap for one file. */
export const ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024

/** Quota reserved per workspace over every uploading + ready row. */
export const ATTACHMENT_WORKSPACE_BYTES = 1024 * 1024 * 1024

/** `filename` is a display name, never a path or a URL. */
export const ATTACHMENT_MAX_NAME = 255

/** Optional idempotency key, bound to the workspace. */
export const ATTACHMENT_MAX_IDEMPOTENCY_KEY = 200

/** One `listAttachments` page. */
export const ATTACHMENT_PAGE_MAX = 100

/**
 * `completeAttachment` verifies the file by re-reading the immutable chunks
 * in pages this large (16 blocks = 3 MiB in flight) while updating the SHA256
 * incrementally; the whole file is never held in memory at once.
 */
export const ATTACHMENT_VERIFY_PAGE_CHUNKS = 16

export const ATTACHMENT_TARGET_TYPES = [
  "issue",
  "project",
  "artifact",
  "initiative",
] as const
export type AttachmentTargetType = (typeof ATTACHMENT_TARGET_TYPES)[number]

export const ATTACHMENT_STATUSES = ["uploading", "ready"] as const
export type AttachmentStatus = (typeof ATTACHMENT_STATUSES)[number]

export function isAttachmentTargetType(
  value: string,
): value is AttachmentTargetType {
  return (ATTACHMENT_TARGET_TYPES as readonly string[]).includes(value)
}

/** Lowercase 64-hex digest. */
const SHA256 = /^[0-9a-f]{64}$/

export function isAttachmentSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value)
}

/** RFC 2045 token characters; a leading digit/letter is required per part. */
const MEDIA_TYPE_TOKEN = /^[a-zA-Z0-9!#$&^_.+-]+$/

/**
 * A bare `type/subtype` with token characters only. Parameters
 * (e.g. `; charset=...`) are refused: the declared type never enables inline
 * execution, and every future download is served as
 * attachment/nosniff/private regardless of it.
 */
export function isAttachmentMediaType(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 127) return false
  const slash = value.indexOf("/")
  if (slash <= 0) return false
  return (
    MEDIA_TYPE_TOKEN.test(value.slice(0, slash)) &&
    MEDIA_TYPE_TOKEN.test(value.slice(slash + 1))
  )
}

export function isAttachmentFilename(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false
  if (value.length > ATTACHMENT_MAX_NAME) return false
  // A control character or a path/URL separator: never part of a filename.
  for (const code of value) {
    const unit = code.codePointAt(0) ?? 0
    if (unit <= 0x1f || unit === 0x7f || unit === 0x2f || unit === 0x5c) {
      return false
    }
  }
  return true
}

export function isAttachmentIdempotencyKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= ATTACHMENT_MAX_IDEMPOTENCY_KEY
  )
}

/** Positive integer, within the per-file cap. */
export function isAttachmentByteSize(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= ATTACHMENT_MAX_BYTES
  )
}

/** How many blocks a `byteSize` file occupies; the last one may be short. */
export function attachmentChunkCount(byteSize: number): number {
  return Math.ceil(byteSize / ATTACHMENT_CHUNK_BYTES)
}

/** The exact size of block `index` of a `byteSize` file. */
export function attachmentChunkSize(byteSize: number, index: number): number {
  const count = attachmentChunkCount(byteSize)
  if (index < 0 || index >= count) return 0
  const fullBlocks = count - 1
  return index < fullBlocks
    ? ATTACHMENT_CHUNK_BYTES
    : byteSize - fullBlocks * ATTACHMENT_CHUNK_BYTES
}
