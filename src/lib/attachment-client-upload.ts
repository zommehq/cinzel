/**
 * The upload transport of the attachments client: the deterministic
 * idempotency key, the incremental file hash, and begin→chunks→complete.
 * Bytes stream in bounded blocks — one `File.slice` per hash block, one
 * `slice` per chunk PUT — so a 64 MiB file never exists as one buffer, and
 * the server's `receivedChunkIndexes` is the only source of truth for what
 * was already ACKed (a resume never trusts client-side block indices).
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { endpoint, requestJson } from "@/lib/attachment-client-http"
import {
  AttachmentClientError,
  type AttachmentDetail,
  type AttachmentTarget,
  abortError,
  invalid,
  isAttachmentAbort,
  malformed,
  parseAttachmentDetail,
  toHex,
} from "@/lib/attachment-client-metadata"
import {
  ATTACHMENT_CHUNK_BYTES,
  attachmentChunkSize,
  isAttachmentByteSize,
  isAttachmentFilename,
  isAttachmentMediaType,
  isAttachmentSha256,
  isAttachmentTargetType,
} from "@/lib/attachment-fields"

/**
 * The deterministic idempotency key of one upload: `ui-attachment:` plus the
 * SHA-256 of the canonical serialization of the identities the server binds
 * the key to (workspace + target + digest + name + size + media type). The
 * same file reselected after a failure resolves the same row; a renamed or
 * changed file is a different upload.
 */
export function buildAttachmentIdempotencyKey(input: {
  byteSize: number
  filename: string
  mediaType: string
  sha256: string
  target: AttachmentTarget
  workspaceId: string
}): string {
  if (
    !isAttachmentByteSize(input.byteSize) ||
    !isAttachmentFilename(input.filename) ||
    !isAttachmentMediaType(input.mediaType) ||
    !isAttachmentSha256(input.sha256) ||
    !isAttachmentTargetType(input.target.type) ||
    typeof input.target.id !== "string" ||
    input.target.id === "" ||
    typeof input.workspaceId !== "string" ||
    input.workspaceId === ""
  ) {
    throw invalid("attachment identity is invalid")
  }
  const canonical = JSON.stringify({
    b: input.byteSize,
    f: input.filename,
    m: input.mediaType,
    s: input.sha256,
    t: { i: input.target.id, ty: input.target.type },
    w: input.workspaceId,
  })
  const digest = sha256(new TextEncoder().encode(canonical))
  return `ui-attachment:${toHex(digest)}`
}

/**
 * Incremental SHA-256 of a file in `ATTACHMENT_CHUNK_BYTES` blocks: one
 * `slice` per block, one `update` per block, an abort check around every
 * await, and progress on every block. No whole-file buffer ever exists.
 */
export async function hashAttachmentBlob(
  blob: Blob,
  options: {
    onProgress?: (bytes: number, total: number) => void
    signal?: AbortSignal
  } = {},
): Promise<string> {
  if (!isAttachmentByteSize(blob.size))
    throw invalid("attachment size is out of bounds")
  const hash = sha256.create()
  const total = blob.size
  let offset = 0
  while (offset < total) {
    if (options.signal?.aborted) throw abortError()
    const end = Math.min(offset + ATTACHMENT_CHUNK_BYTES, total)
    const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer())
    if (options.signal?.aborted) throw abortError()
    hash.update(chunk)
    offset = end
    options.onProgress?.(offset, total)
  }
  return toHex(hash.digest())
}

export interface UploadProgress {
  /** Real byte progress: 0..1 of the file as the server ACKs it. */
  fraction: number
  phase: "beginning" | "completing" | "preparing" | "uploading"
}

/**
 * The bounded wait for the begin answer. The server commits the reservation
 * before it answers, so the wait is a network bound (refuse a hung begin),
 * not the user's cancel intent — a cancel before the answer must still
 * learn the row's id and reconcile it.
 */
export const ATTACHMENT_BEGIN_TIMEOUT_MS = 10_000

export interface UploadResult {
  detail: AttachmentDetail
  /** True when this call resumed a row with server-ACKed blocks. */
  resumed: boolean
}

export async function uploadAttachment(input: {
  /** The bounded wait for the begin answer (default: 10 s). */
  beginTimeoutMs?: number
  fetchImpl?: typeof fetch
  file: File
  onBegin?: (detail: AttachmentDetail) => void
  onHashComplete?: (sha256: string) => void
  onProgress?: (progress: UploadProgress) => void
  signal?: AbortSignal
  target: AttachmentTarget
  workspaceId: string
}): Promise<UploadResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const file = input.file
  const signal = input.signal
  const onProgress = input.onProgress
  const total = file.size
  if (!isAttachmentByteSize(total))
    throw invalid("attachment size is out of bounds")
  if (!isAttachmentFilename(file.name))
    throw invalid("attachment filename is invalid")
  const declared = file.type
  const mediaType = declared === "" ? "application/octet-stream" : declared
  if (!isAttachmentMediaType(mediaType))
    throw invalid("attachment media type is invalid")

  const sha = await hashAttachmentBlob(file, {
    onProgress: (bytes) =>
      onProgress?.({ fraction: bytes / total, phase: "preparing" }),
    signal,
  })
  input.onHashComplete?.(sha)
  const idempotencyKey = buildAttachmentIdempotencyKey({
    byteSize: total,
    filename: file.name,
    mediaType,
    sha256: sha,
    target: input.target,
    workspaceId: input.workspaceId,
  })
  onProgress?.({ fraction: 0, phase: "beginning" })
  // The begin is detached from the caller's signal: the server commits the
  // reservation before answering, so a cancel before the answer must still
  // learn the row's id and reconcile it (aborting the begin would orphan the
  // committed row forever). A network timeout bounds the wait instead; the
  // caller's signal still governs the chunks and the complete.
  const beginTimeoutMs = input.beginTimeoutMs ?? ATTACHMENT_BEGIN_TIMEOUT_MS
  if (!Number.isSafeInteger(beginTimeoutMs) || beginTimeoutMs <= 0) {
    throw invalid("begin timeout is out of bounds")
  }
  const beginController = new AbortController()
  const beginTimer = setTimeout(() => beginController.abort(), beginTimeoutMs)
  let begin: AttachmentDetail
  try {
    begin = (await requestJson(
      fetchImpl,
      "/attachments",
      {
        body: JSON.stringify({
          byteSize: total,
          filename: file.name,
          idempotencyKey,
          mediaType,
          sha256: sha,
          target: input.target,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: beginController.signal,
      },
      (value) => parseAttachmentDetail(value),
    )) as AttachmentDetail
  } catch (error) {
    if (signal?.aborted) throw abortError()
    if (isAttachmentAbort(error))
      // The watchdog fired: a bounded network refusal (the reservation may
      // still exist server-side, under the deterministic key).
      throw new AttachmentClientError("network", "attachment.request-failed")
    throw error
  } finally {
    clearTimeout(beginTimer)
  }

  input.onBegin?.(begin)
  if (signal?.aborted) throw abortError()
  if (begin.status === "ready") return { detail: begin, resumed: true }

  const received = new Set(begin.receivedChunkIndexes)
  let ackedBytes = 0
  for (const index of begin.receivedChunkIndexes) {
    ackedBytes += attachmentChunkSize(total, index)
  }
  for (let index = 0; index < begin.chunkCount; index += 1) {
    if (signal?.aborted) throw abortError()
    if (received.has(index)) continue
    const start = index * begin.chunkBytes
    const chunk = file.slice(start, Math.min(start + begin.chunkBytes, total))
    await requestJson(
      fetchImpl,
      endpoint(begin.id, `/chunks/${index}`),
      {
        body: chunk,
        headers: { "content-type": "application/octet-stream" },
        method: "PUT",
        signal,
      },
      (value) => {
        if (
          typeof value !== "object" ||
          value === null ||
          Array.isArray(value)
        ) {
          throw malformed("chunk answer is not an object")
        }
        const record = value as { attachmentId?: unknown; index?: unknown }
        if (
          typeof record.attachmentId !== "string" ||
          record.attachmentId !== begin.id ||
          record.index !== index
        ) {
          throw malformed("chunk answer does not name this block")
        }
        return record
      },
    )
    received.add(index)
    ackedBytes += attachmentChunkSize(total, index)
    onProgress?.({
      fraction: ackedBytes / total,
      phase: "uploading",
    })
  }
  onProgress?.({ fraction: ackedBytes / total, phase: "completing" })
  const done = (await requestJson(
    fetchImpl,
    endpoint(begin.id, "/complete"),
    { method: "POST", signal },
    (value) => parseAttachmentDetail(value),
  )) as AttachmentDetail
  if (done.status !== "ready")
    throw malformed("complete did not return a ready attachment")
  // A fresh begin answers with an empty resume map; a non-empty one means
  // this call resumed a row the server had already confirmed blocks for.
  return {
    detail: done,
    resumed: begin.receivedChunkIndexes.length > 0,
  }
}
