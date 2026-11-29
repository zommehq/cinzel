import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import { ValidationError } from "./errors"

/** A single bounded attachment block in the MCP's JSON transport. */
export const ATTACHMENT_BASE64_MAX = 4 * Math.ceil(ATTACHMENT_CHUNK_BYTES / 3)

const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

function invalidBlock(): ValidationError {
  return new ValidationError("errors.common.unknown")
}

/** Portable to Deno/Workerd: no Node Buffer and no argument-spread of a block. */
export function encodeAttachmentChunk(data: Uint8Array): string {
  if (data.byteLength === 0 || data.byteLength > ATTACHMENT_CHUNK_BYTES) {
    throw invalidBlock()
  }
  let binary = ""
  for (const byte of data) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/** Reject size and alphabet before decoding; round-trip also checks pad bits. */
export function decodeAttachmentChunk(value: unknown): Uint8Array {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > ATTACHMENT_BASE64_MAX ||
    !BASE64.test(value)
  ) {
    throw invalidBlock()
  }
  const binary = atob(value)
  if (binary.length > ATTACHMENT_CHUNK_BYTES || btoa(binary) !== value) {
    throw invalidBlock()
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}
