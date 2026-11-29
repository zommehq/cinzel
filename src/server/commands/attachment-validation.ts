import {
  isAttachmentByteSize,
  isAttachmentFilename,
  isAttachmentIdempotencyKey,
  isAttachmentMediaType,
  isAttachmentSha256,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"
import { ConflictError, ValidationError } from "@/server/errors"
import type { AttachmentTarget } from "./attachment-target"

export function conflictError(): ConflictError {
  return new ConflictError()
}

export function validationError(): ValidationError {
  // Dedicated `errors.attachment.*` keys need an i18n catalog change, which
  // this slice does not own; the key below is the existing generic one.
  return new ValidationError("errors.common.unknown")
}

/** Input validation for a `begin`, before anything is persisted. */
export function assertBeginInput(input: {
  byteSize: number
  filename: string
  idempotencyKey?: string
  mediaType: string
  sha256: string
  target: AttachmentTarget
}): AttachmentTarget {
  if (!isAttachmentByteSize(input.byteSize)) throw validationError()
  if (!isAttachmentFilename(input.filename)) throw validationError()
  if (!isAttachmentMediaType(input.mediaType)) throw validationError()
  if (!isAttachmentSha256(input.sha256)) throw validationError()
  if (
    input.idempotencyKey !== undefined &&
    !isAttachmentIdempotencyKey(input.idempotencyKey)
  ) {
    throw validationError()
  }
  return assertTargetInput(input.target)
}

/** Target shape shared by `begin` and `list`. */
export function assertTargetInput(target: AttachmentTarget): AttachmentTarget {
  if (
    !isAttachmentTargetType(target.type) ||
    typeof target.id !== "string" ||
    target.id.length === 0
  ) {
    throw validationError()
  }
  return { id: target.id, type: target.type }
}

/** Keyset cursor over (createdAt desc, id desc), base64url. */
export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.getTime()}:${id}`).toString("base64url")
}

export function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  let value: { createdAt: Date; id: string }
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8")
    const separator = raw.indexOf(":")
    if (separator < 0) throw new Error("no separator")
    const ms = Number(raw.slice(0, separator))
    const id = raw.slice(separator + 1)
    if (!Number.isSafeInteger(ms) || ms < 0 || id.length === 0) {
      throw new Error("malformed")
    }
    value = { createdAt: new Date(ms), id }
  } catch {
    throw validationError()
  }
  return value
}
