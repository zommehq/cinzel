/**
 * Wire types, error model and response parsing of the attachments client.
 * The wire shape is the serialized domain `AttachmentDetail` (ISO dates);
 * every response is validated field by field before the panel touches it —
 * a malformed value is refused whole, never half-trusted. This module is
 * import-safe from any client context (no fetch, no server imports).
 */

import {
  ATTACHMENT_CHUNK_BYTES,
  type AttachmentTargetType,
  attachmentChunkCount,
  isAttachmentByteSize,
  isAttachmentFilename,
  isAttachmentIdempotencyKey,
  isAttachmentMediaType,
  isAttachmentSha256,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"

// --- wire types -------------------------------------------------------------

export interface AttachmentTarget {
  id: string
  type: AttachmentTargetType
}

/**
 * The metadata of one attachment, never its bytes. Mirrors the domain
 * `AttachmentDetail` with JSON dates (the HTTP body carries ISO strings;
 * an epoch number is also accepted, both normalize to ISO here).
 */
export interface AttachmentDetail {
  byteSize: number
  chunkBytes: number
  chunkCount: number
  createdAt: string
  createdByUserId: string
  filename: string
  id: string
  idempotencyKey: string | null
  mediaType: string
  receivedChunkIndexes: number[]
  sha256: string
  status: "ready" | "uploading"
  targetId: string
  targetType: AttachmentTargetType
  updatedAt: string
  workspaceId: string
}

export interface AttachmentListPage {
  canUpload: boolean
  items: AttachmentDetail[]
  nextCursor: string | null
}

// --- errors -----------------------------------------------------------------

export type AttachmentClientErrorCode =
  /** The caller's abort: a stop, never an error to display. */
  | "aborted"
  /** The selected file cannot be uploaded (size, name or media type). */
  | "invalid"
  /** The request never reached a server answer (fetch threw). */
  | "network"
  /** The server refused; `key`/`status` carry the `{ code, key }` body. */
  | "http"
  /** The response does not carry the frozen shape (incl. Range headers). */
  | "malformed"
  /** The downloaded bytes do not hash to the stored digest. */
  | "hash"

export class AttachmentClientError extends Error {
  readonly code: AttachmentClientErrorCode
  /** The `errors.*` i18n key from the `{ code, key }` body, when present. */
  readonly key?: string
  readonly status?: number

  constructor(
    code: AttachmentClientErrorCode,
    message: string,
    options: { key?: string; status?: number } = {},
  ) {
    super(message)
    this.name = "AttachmentClientError"
    this.code = code
    this.key = options.key
    this.status = options.status
  }
}

/** True for a caller-initiated abort (DOMException or named Error). */
export function isAttachmentAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  )
}

export function abortError(): DOMException {
  return new DOMException("Aborted", "AbortError")
}

export function invalid(message: string): AttachmentClientError {
  return new AttachmentClientError("invalid", message)
}

export function malformed(message: string): AttachmentClientError {
  return new AttachmentClientError("malformed", message)
}

/** Lowercase hex of a digest; no `Buffer`, no base64 round-trip. */
export function toHex(bytes: Uint8Array): string {
  let hex = ""
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0")
  return hex
}

// --- response parsing ---------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

/**
 * One `createdAt`/`updatedAt` field: the JSON body carries ISO strings
 * (an epoch number is also accepted). Anything else is a drifted contract.
 */
function asIsoDate(value: unknown): string | null {
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString()
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return new Date(value).toISOString()
  }
  return null
}

/**
 * Validates the frozen metadata shape field by field. A single bad field
 * refuses the whole value: the panel must never render a half-trusted row.
 */
export function parseAttachmentDetail(value: unknown): AttachmentDetail {
  if (!isRecord(value)) throw malformed("attachment detail is not an object")
  const id = asString(value.id)
  const status = asString(value.status)
  const filename = value.filename
  const mediaType = value.mediaType
  const sha256Value = value.sha256
  const targetType = asString(value.targetType)
  const targetId = asString(value.targetId)
  const workspaceId = asString(value.workspaceId)
  const createdByUserId = asString(value.createdByUserId)
  const createdAt = asIsoDate(value.createdAt)
  const updatedAt = asIsoDate(value.updatedAt)
  const byteSize = value.byteSize
  const chunkBytes = value.chunkBytes
  const chunkCount = value.chunkCount
  const idempotencyKey =
    value.idempotencyKey === null ? null : asString(value.idempotencyKey)
  const received = value.receivedChunkIndexes
  if (
    id === null ||
    id === "" ||
    (status !== "uploading" && status !== "ready") ||
    !isAttachmentByteSize(byteSize) ||
    chunkBytes !== ATTACHMENT_CHUNK_BYTES ||
    chunkCount !== attachmentChunkCount(byteSize) ||
    !isAttachmentFilename(filename) ||
    !isAttachmentMediaType(mediaType) ||
    !isAttachmentSha256(sha256Value) ||
    targetType === null ||
    !isAttachmentTargetType(targetType) ||
    targetId === null ||
    targetId === "" ||
    workspaceId === null ||
    workspaceId === "" ||
    createdByUserId === null ||
    createdByUserId === "" ||
    createdAt === null ||
    updatedAt === null ||
    (idempotencyKey !== null && !isAttachmentIdempotencyKey(idempotencyKey)) ||
    !Array.isArray(received)
  ) {
    throw malformed("attachment detail is not the frozen shape")
  }
  const indexes = received as unknown[]
  for (let i = 0; i < indexes.length; i += 1) {
    const index = indexes[i]
    if (
      typeof index !== "number" ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= chunkCount ||
      (i > 0 && index <= (indexes[i - 1] as number))
    ) {
      throw malformed("receivedChunkIndexes must be ascending and in range")
    }
  }
  return {
    byteSize,
    chunkBytes: chunkBytes as number,
    chunkCount: chunkCount as number,
    createdAt,
    createdByUserId,
    filename: filename as string,
    id,
    idempotencyKey,
    mediaType: mediaType as string,
    receivedChunkIndexes: indexes as number[],
    sha256: sha256Value as string,
    status,
    targetId,
    targetType: targetType as AttachmentTargetType,
    updatedAt,
    workspaceId,
  }
}

/**
 * Validates the list page: every item, the cursor and the capability flag.
 * One bad item refuses the whole page — the panel keeps the previous page
 * instead of rendering a half-trusted row.
 */
export function parseAttachmentListPage(value: unknown): AttachmentListPage {
  if (!isRecord(value)) throw malformed("attachment list is not an object")
  if (!Array.isArray(value.items))
    throw malformed("attachment list items are missing")
  const nextCursor = value.nextCursor
  if (nextCursor !== null && asString(nextCursor) === null)
    throw malformed("attachment list cursor is not a string")
  if (typeof value.canUpload !== "boolean")
    throw malformed("attachment list capability flag is missing")
  const items = (value.items as unknown[]).map((item) =>
    parseAttachmentDetail(item),
  )
  return {
    canUpload: value.canUpload,
    items,
    nextCursor: nextCursor === null ? null : (nextCursor as string),
  }
}
