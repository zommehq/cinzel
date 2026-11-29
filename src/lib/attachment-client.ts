/**
 * Public API of the attachments client transport (cookie session,
 * `/attachments`). The implementation is decomposed by natural
 * responsibility — each module below is production-sized and one thing:
 *
 * - `attachment-client-metadata.ts`: wire types, the error model and the
 *   frozen-shape response parsing (client-safe, no fetch);
 * - `attachment-client-http.ts`: the shared `fetch` plumbing and the
 *   list / metadata / cancel-reconcile operations;
 * - `attachment-client-upload.ts`: the deterministic idempotency key, the
 *   incremental file hash and begin→chunks→complete;
 * - `attachment-client-download.ts`: the verified ranged download.
 *
 * This module re-exports the whole public surface, so tests and the panel
 * keep importing from `@/lib/attachment-client`. Behavior is the same
 * contract the tests pin: a malformed page is refused whole, a download
 * that does not hash to the stored digest is never delivered, and a
 * cancelled upload is never reported as success. Bytes stream in bounded
 * blocks on the hash and on the download — a file is never buffered whole.
 */

export {
  ATTACHMENT_DOWNLOAD_RANGE_BYTES,
  downloadAttachment,
} from "@/lib/attachment-client-download"
export {
  getAttachmentDetail,
  listAttachments,
  reconcileAttachmentCancel,
} from "@/lib/attachment-client-http"
export {
  AttachmentClientError,
  type AttachmentClientErrorCode,
  type AttachmentDetail,
  type AttachmentListPage,
  type AttachmentTarget,
  isAttachmentAbort,
  parseAttachmentDetail,
  parseAttachmentListPage,
} from "@/lib/attachment-client-metadata"
export {
  buildAttachmentIdempotencyKey,
  hashAttachmentBlob,
  type UploadProgress,
  type UploadResult,
  uploadAttachment,
} from "@/lib/attachment-client-upload"
