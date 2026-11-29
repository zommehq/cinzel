import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import { readAttachmentChunk } from "@/server/commands/attachment"
import type { AttachmentDetail } from "@/server/commands/attachment-store"
import type { AppDatabase } from "@/server/commands/types"

/**
 * Content delivery of the private attachment HTTP transport.
 *
 * A response never carries more than `ATTACHMENT_RESPONSE_MAX` bytes, so a
 * 64 MiB file can never occupy the EdgeR process slot with its full body:
 * whole-file GETs are refused for files above the cap (416 with the
 * unsatisfiable `Content-Range` for `TOTAL`, a small error body), and a
 * ranged GET must name ONE closed `bytes=start-end` span of at most the
 * cap. HEAD always answers 200 with the full representation headers and
 * never reads a BLOB (RFC 9110 §14.2: Range applies to GET; it is ignored
 * on HEAD).
 *
 * Only the chunks the range actually covers are read, through the domain
 * command (the single path to the database), and the request signal is
 * checked before and after each read so an abandoned download stops.
 */

/** One response carries at most this many bytes (1 MiB). */
export const ATTACHMENT_RESPONSE_MAX = 1024 * 1024

const CANONICAL_NON_NEGATIVE = /^(0|[1-9][0-9]*)$/

/**
 * ONE closed `bytes=start-end` range (end inclusive) within `[0, total-1]`
 * and at most `ATTACHMENT_RESPONSE_MAX` long. Any other shape — suffix,
 * open, multiple, `*`, non-canonical digits, out of bounds, span over the
 * cap — is refused (null → 416), never clamped or guessed. This is an
 * explicit operational limit, not a claim of full RFC 9110 range support.
 */
export function parseAttachmentRange(
  rangeHeader: string,
  total: number,
): { end: number; start: number } | null {
  const header = rangeHeader.trim()
  if (header === "") return null
  const parts = header.split(",")
  if (parts.length !== 1) return null
  const part = parts[0].trim()
  if (!part.startsWith("bytes=")) return null
  const spec = part.slice("bytes=".length)
  if (spec === "*" || spec === "") return null
  const dash = spec.indexOf("-")
  if (dash <= 0 || dash !== spec.lastIndexOf("-")) return null
  const startRaw = spec.slice(0, dash)
  const endRaw = spec.slice(dash + 1)
  if (!CANONICAL_NON_NEGATIVE.test(startRaw)) return null
  if (!CANONICAL_NON_NEGATIVE.test(endRaw)) return null
  const start = Number(startRaw)
  const end = Number(endRaw)
  if (start > end) return null
  if (start >= total) return null
  if (end >= total) return null
  if (end - start + 1 > ATTACHMENT_RESPONSE_MAX) return null
  return { end, start }
}

/** 416 with the unsatisfiable `Content-Range` for `TOTAL` and a small body. */
export function rangeNotSatisfiable(total: number): Response {
  return Response.json(
    { code: "RANGE_NOT_SATISFIABLE" },
    {
      headers: {
        "Cache-Control": "private, no-store, no-transform",
        "Content-Range": `bytes */${total}`,
      },
      status: 416,
    },
  )
}

/**
 * The safe ASCII rendering of a filename for the `filename` parameter:
 * printable ASCII survives (a quote is escaped so it cannot close the
 * quoted-string), everything else becomes `_`. The domain already refuses
 * control characters and `/` `\`, so this cannot inject a header or a path.
 */
function asciiFilename(filename: string): string {
  let rendered = ""
  for (const code of filename) {
    const unit = code.codePointAt(0) ?? 95
    if (unit >= 0x21 && unit <= 0x7e) {
      rendered += code === '"' ? '\\"' : code === "\\" ? "\\\\" : code
    } else {
      rendered += "_"
    }
  }
  return rendered
}

/** RFC 5987 `UTF-8''` value: attr-chars kept, everything else percented. */
function rfc5987Filename(filename: string): string {
  return encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * `Content-Disposition` for a download: attachment only (never inline), the
 * ASCII-safe `filename` and the exact UTF-8 `filename*`. The stored
 * `mediaType` is metadata only and never becomes the served type.
 */
export function attachmentContentDisposition(filename: string): string {
  return `attachment; filename="${asciiFilename(
    filename,
  )}"; filename*=UTF-8''${rfc5987Filename(filename)}`
}

/**
 * The full representation headers of a ready attachment: octet-stream for
 * safe execution, attachment disposition, private/no-store/no-transform
 * (the amendment: the response must not be transformed or cached), nosniff
 * and the range advertisement. Serves a 200 GET, a HEAD, and a 206 (where
 * the range-specific headers override the range of the full file).
 */
export function downloadRepresentationHeaders(
  detail: AttachmentDetail,
): Record<string, string> {
  return {
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store, no-transform",
    "Content-Disposition": attachmentContentDisposition(detail.filename),
    "Content-Length": String(detail.byteSize),
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
  }
}

/**
 * Reads exactly the bytes `start..end` (inclusive) of a ready attachment:
 * only the covering chunks, each through the domain command, sliced so a
 * range crossing a chunk boundary yields no extra byte. Refuses to continue
 * once the request is aborted (before and after each read).
 */
export async function readAttachmentRange(
  db: AppDatabase,
  actor: WorkspaceActor,
  detail: AttachmentDetail,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const first = Math.floor(start / ATTACHMENT_CHUNK_BYTES)
  const last = Math.floor(end / ATTACHMENT_CHUNK_BYTES)
  const data = new Uint8Array(end - start + 1)
  let written = 0
  for (let index = first; index <= last; index += 1) {
    if (signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError")
    }
    const block = await readAttachmentChunk(db, actor, {
      attachmentId: detail.id,
      index,
    })
    if (signal.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError")
    }
    const from = index === first ? start - first * ATTACHMENT_CHUNK_BYTES : 0
    const toExclusive =
      index === last ? end - last * ATTACHMENT_CHUNK_BYTES + 1 : block.length
    const slice = block.subarray(from, toExclusive)
    data.set(slice, written)
    written += slice.byteLength
  }
  return data
}
