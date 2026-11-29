/**
 * Native binary attachments: the resumable-upload foundation. A `begin`
 * reserves workspace quota in one conditional `INSERT … SELECT` (no
 * precheck race); immutable 192 KiB chunks land one block at a time (a
 * retry resends the identical bytes, different bytes are a conflict); a
 * `complete` re-reads the stored chunks in bounded pages with an
 * incremental SHA256 and flips the row to `ready` plus one audit event on
 * the target, atomically and exactly once. `cancel` removes an uploading
 * upload (row + chunks) in one unit; ready rows are never deleted by this
 * slice. No HTTP/MCP/UI surface exists yet, and no URL or file payload is
 * ever stored outside the chunk BLOBs or leaked into activity payloads.
 *
 * This module is the public API; the implementation lives beside it:
 * `attachment-target` (target liveness and write-time claims),
 * `attachment-validation` (input validation, cursors and error helpers),
 * `attachment-store` (rows, immutable chunks, quota and the incremental
 * hash verification) and `attachment-write`/`attachment-read` (the
 * commands).
 */

export {
  cancelAttachmentUpload,
  getAttachment,
  listAttachments,
  readAttachmentChunk,
} from "./attachment-read"
export type { AttachmentDetail } from "./attachment-store"
export type { AttachmentTarget } from "./attachment-target"
export {
  beginAttachment,
  completeAttachment,
  putAttachmentChunk,
} from "./attachment-write"
