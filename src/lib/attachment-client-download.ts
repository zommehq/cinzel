/**
 * The download transport of the attachments client. The complete file is
 * read verified: at most 1 MiB per response (a closed `Range` above that, a
 * single un-ranged GET at or under it), every `206` checked against its
 * `Content-Range` and exact length, the digest updated incrementally and
 * compared with the stored SHA-256 before a Blob is built. A wrong status,
 * a wrong header, a short body or a digest mismatch refuses the download —
 * the file is never delivered silent.
 */

import { sha256 } from "@noble/hashes/sha2.js"
import { endpoint, readError } from "@/lib/attachment-client-http"
import {
  AttachmentClientError,
  abortError,
  invalid,
  isAttachmentAbort,
  malformed,
  toHex,
} from "@/lib/attachment-client-metadata"
import {
  isAttachmentByteSize,
  isAttachmentSha256,
} from "@/lib/attachment-fields"

/** One bounded read of the content endpoint (the server's own cap). */
export const ATTACHMENT_DOWNLOAD_RANGE_BYTES = 1024 * 1024

export async function downloadAttachment(input: {
  detail: {
    byteSize: number
    id: string
    mediaType: string
    sha256: string
  }
  fetchImpl?: typeof fetch
  onProgress?: (bytes: number, total: number) => void
  signal?: AbortSignal
}): Promise<Blob> {
  const fetchImpl = input.fetchImpl ?? fetch
  const { detail } = input
  const signal = input.signal
  if (!isAttachmentByteSize(detail.byteSize))
    throw invalid("attachment size is out of bounds")
  if (!isAttachmentSha256(detail.sha256))
    throw invalid("attachment digest is invalid")
  const total = detail.byteSize
  const ranged = total > ATTACHMENT_DOWNLOAD_RANGE_BYTES
  const step = ranged ? ATTACHMENT_DOWNLOAD_RANGE_BYTES : total
  const hash = sha256.create()
  const parts: Uint8Array[] = []
  let offset = 0
  while (offset < total) {
    if (signal?.aborted) throw abortError()
    const end = Math.min(offset + step, total) - 1
    const headers: Record<string, string> = {}
    if (ranged) headers.range = `bytes=${offset}-${end}`
    let response: Response
    try {
      response = await fetchImpl(endpoint(detail.id, "/content"), {
        credentials: "same-origin",
        headers,
        method: "GET",
        redirect: "error",
        signal,
      })
    } catch (error) {
      if (isAttachmentAbort(error)) throw error
      throw new AttachmentClientError("network", "attachment.request-failed")
    }
    if (signal?.aborted) throw abortError()
    const expectedStatus = ranged ? 206 : 200
    if (response.status !== expectedStatus) {
      if (response.status === 416 && !ranged)
        throw malformed("the server refused the un-ranged read of a large file")
      throw await readError(response)
    }
    const expectedLength = end - offset + 1
    if (ranged) {
      const header = response.headers.get("content-range")
      const match =
        header === null ? null : /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header)
      if (
        match === null ||
        Number(match[1]) !== offset ||
        Number(match[2]) !== end ||
        Number(match[3]) !== total
      ) {
        throw malformed("content-range does not match the requested range")
      }
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength !== expectedLength)
      throw malformed("the response body is not the requested length")
    if (signal?.aborted) throw abortError()
    hash.update(bytes)
    parts.push(bytes)
    offset += bytes.byteLength
    input.onProgress?.(offset, total)
  }
  const digest = toHex(hash.digest())
  if (digest !== detail.sha256)
    throw new AttachmentClientError("hash", "attachment.digest-mismatch")
  return new Blob(parts as BlobPart[], { type: detail.mediaType })
}
