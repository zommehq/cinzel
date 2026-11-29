// Namespace import: under `bun --bun` the `{ z }` alias of zod 4 is `undefined`.
import * as z from "zod"
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_IDEMPOTENCY_KEY,
  ATTACHMENT_MAX_NAME,
  ATTACHMENT_PAGE_MAX,
  ATTACHMENT_TARGET_TYPES,
  isAttachmentByteSize,
  isAttachmentFilename,
  isAttachmentIdempotencyKey,
  isAttachmentMediaType,
  isAttachmentSha256,
} from "@/lib/attachment-fields"
import {
  assertAttachmentBaseScope,
  assertAttachmentScope,
} from "@/server/attachment-access"
import {
  ATTACHMENT_BASE64_MAX,
  decodeAttachmentChunk,
  encodeAttachmentChunk,
} from "@/server/attachment-codec"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  getAttachment,
  listAttachments,
  putAttachmentChunk,
  readAttachmentChunk,
} from "@/server/commands/attachment"
import { ValidationError } from "@/server/errors"
import type { McpTool } from "../types"
import { tool } from "./shared"
import { attachmentChunkUrlTemplate } from "./urls"

/**
 * The generic attachment tools (seven) over the frozen attachment commands.
 *
 * Each input is a strict schema AND re-validated at run time: the MCP JSON
 * schema transport does not guarantee that refines survive, and a direct
 * `runTool` call bypasses `tools/list` entirely, so the scope checks run in
 * `run` — never only as catalog hiding. Base + target scope rules live in
 * `attachment-access.ts` (shared with the private HTTP transport); the
 * commands keep the membership, creator and role gates. A scope refusal is a
 * `ForbiddenError`; a foreign/trashed target stays the domain's own
 * `NotFoundError`. No payload ever reaches an error.
 */

const targetInput = z
  .object({
    id: z
      .string()
      .min(1)
      .describe(
        "Record id of the target (not a key such as DJA-12): issue from list_issues, project from list_projects, artifact from list_artifacts, initiative from list_initiatives",
      ),
    type: z
      .enum(ATTACHMENT_TARGET_TYPES)
      .describe(
        "Kind of record the file belongs to: issue, project, artifact (a document) or initiative",
      ),
  })
  .strict()
  .describe("The record the attachment belongs to: { type, id }")

const beginInput = z
  .object({
    byteSize: z
      .number()
      .int()
      .min(1)
      .max(ATTACHMENT_MAX_BYTES)
      .describe(
        "Exact size of the whole file in bytes, 1 to 67,108,864 (64 MiB); reserved against the workspace's 1 GiB attachment quota",
      ),
    filename: z
      .string()
      .min(1)
      .max(ATTACHMENT_MAX_NAME)
      .describe(
        "Display file name, 1 to 255 characters, without / or \\ or control characters (a name, not a path)",
      ),
    idempotencyKey: z
      .string()
      .min(1)
      .max(ATTACHMENT_MAX_IDEMPOTENCY_KEY)
      .optional()
      .describe(
        "Caller-chosen key, 1 to 200 characters, unique per workspace: begin_attachment again with the same key and identical metadata returns the same upload (resume); different metadata is a CONFLICT. Omitted, every call starts a new upload",
      ),
    mediaType: z
      .string()
      .min(1)
      .max(127)
      .describe(
        "Bare MIME type such as image/png or application/pdf, at most 127 characters, without parameters (no ; charset=…)",
      ),
    sha256: z
      .string()
      .length(64)
      .describe(
        "SHA-256 of the whole file as 64 lowercase hex characters; complete_attachment checks the stored bytes against it",
      ),
    target: targetInput,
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

/** One bounded block: at most `ATTACHMENT_BASE64_MAX` base64 characters. */
const base64BlockInput = z
  .string()
  .min(1)
  .max(ATTACHMENT_BASE64_MAX)
  .describe(
    `Canonical padded base64 of one block (at most ${ATTACHMENT_BASE64_MAX} characters for a 192 KiB block); the decoded bytes must be exactly the size of the block at index: 196,608 bytes, the last block byteSize minus the full blocks`,
  )

const putInput = z
  .object({
    attachmentId: z
      .string()
      .min(1)
      .describe("Upload id returned by begin_attachment"),
    dataBase64: base64BlockInput,
    index: z
      .number()
      .int()
      .min(0)
      .describe(
        "Zero-based block position: block i holds bytes i*196608 up to the next block; at most chunkCount - 1 from begin_attachment",
      ),
  })
  .strict()

const attachmentIdInput = z
  .object({
    attachmentId: z
      .string()
      .min(1)
      .describe(
        "Attachment id from begin_attachment or list_attachments items[].id",
      ),
  })
  .strict()

const readInput = z
  .object({
    attachmentId: z
      .string()
      .min(1)
      .describe("Id of a ready attachment, from list_attachments items[].id"),
    index: z
      .number()
      .int()
      .min(0)
      .describe(
        "Zero-based block position, 0 to chunkCount - 1 (chunkCount from get_attachment)",
      ),
  })
  .strict()

const listInput = z
  .object({
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe(
        "nextCursor from the previous list_attachments page; omit for the first page",
      ),
    idempotencyKey: z
      .string()
      .min(1)
      .max(ATTACHMENT_MAX_IDEMPOTENCY_KEY)
      .optional()
      .describe(
        "Only the ready upload begun with this idempotencyKey (1 to 200 characters); omitted lists every ready attachment of the target",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ATTACHMENT_PAGE_MAX)
      .optional()
      .describe("Page size, 1 to 100; default 100"),
    target: targetInput,
  })
  .strict()
  .refine(
    (value) =>
      value.idempotencyKey === undefined ||
      isAttachmentIdempotencyKey(value.idempotencyKey),
    { message: "idempotencyKey out of bounds" },
  )

/** Strict re-validation at run time (the JSON schema transport is not a gate). */
function strictParse<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
): z.infer<TSchema> {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new ValidationError("errors.common.unknown")
  return parsed.data
}

export const ATTACHMENT_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Step 1 of a file upload to an issue, project, artifact (document) or initiative: reserves byteSize against the workspace quota and returns the upload detail (id, status, chunkBytes 196608, chunkCount, receivedChunkIndexes): status is uploading for a new upload, or ready when an idempotent retry finds the upload already completed, and then there is nothing left to send. Then send blocks 0..chunkCount-1 either (a) with put_attachment_chunk as base64, or (b) for a local or large file, without base64 in the context: HTTP PUT /attachments/<id>/chunks/<index> on the same origin as the MCP endpoint (for an endpoint at https://cinzel.app/mcp: https://cinzel.app/attachments/<id>/chunks/<index>), raw bytes, Content-Type: application/octet-stream, the same API key as Authorization: Bearer <key> or x-api-key (answers { attachmentId, index }). Use chunkUrlTemplate from this response when present, replacing {index} with 0..chunkCount-1. Finish with complete_attachment. To resume, call again with the same idempotencyKey and metadata (or get_attachment) and send only the indexes missing from receivedChunkIndexes. Errors: VALIDATION errors.common.unknown (bad metadata, quota full or target not writable), CONFLICT errors.common.conflict (same key, different metadata), NOT_FOUND for an unknown target.",
    id: "begin_attachment",
    input: beginInput,
    run: async ({ actor, appUrl, db }, input) => {
      const body = strictParse(beginInput, input)
      assertAttachmentScope(actor, body.target.type, "write")
      const detail = await beginAttachment(db, actor, { ...body })
      const chunkUrlTemplate = attachmentChunkUrlTemplate(appUrl, detail.id)
      return {
        ...detail,
        ...(chunkUrlTemplate === undefined ? {} : { chunkUrlTemplate }),
      }
    },
    scope: "artifacts:write",
    title: "Begin attachment upload",
  }),
  tool({
    description:
      "Step 2 of an upload begun with begin_attachment: stores one immutable block, as base64, at its zero-based index and returns the upload detail with receivedChunkIndexes. A block is 192 KiB (196,608 bytes) except the last, which is shorter, and must be exactly the size of its index. Only the upload's creator may send blocks (FORBIDDEN otherwise). Resending identical bytes is a no-op; different bytes at the same index, or an upload already ready, are CONFLICT errors.common.conflict; a wrong size, index or base64 is VALIDATION errors.common.unknown. For large or local files send raw bytes over HTTP instead (see begin_attachment). Then complete_attachment.",
    id: "put_attachment_chunk",
    input: putInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(putInput, input)
      assertAttachmentBaseScope(actor, "write")
      // The codec enforces the size bound, the alphabet, the padding and the
      // canonical round-trip before any byte is decoded.
      const data = decodeAttachmentChunk(body.dataBase64)
      const detail = await getAttachment(db, actor, body.attachmentId)
      assertAttachmentScope(actor, detail.targetType, "write")
      return await putAttachmentChunk(db, actor, {
        attachmentId: body.attachmentId,
        data,
        index: body.index,
      })
    },
    scope: "artifacts:write",
    title: "Store attachment block",
  }),
  tool({
    description:
      "Step 3 of an upload: finalizes an uploading attachment once every block is stored: re-verifies the stored bytes against the declared SHA256 and flips the attachment to ready with one audit event on the target, returning its detail. Incomplete uploads or a hash mismatch are a conflict (CONFLICT errors.common.conflict). For missing blocks, check receivedChunkIndexes with get_attachment, send the missing indexes and retry. Stored blocks cannot be replaced, so if every block is present and the hash still mismatches, call cancel_attachment_upload and begin a new upload with the correct bytes and metadata. Completing an already-ready upload returns its detail. Only the creator may complete it.",
    id: "complete_attachment",
    input: attachmentIdInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(attachmentIdInput, input)
      assertAttachmentBaseScope(actor, "write")
      const detail = await getAttachment(db, actor, body.attachmentId)
      assertAttachmentScope(actor, detail.targetType, "write")
      return await completeAttachment(db, actor, {
        attachmentId: body.attachmentId,
      })
    },
    scope: "artifacts:write",
    title: "Complete attachment upload",
  }),
  tool({
    description:
      "Returns one attachment's metadata, never its bytes: status (uploading or ready), target, filename, byteSize, mediaType, sha256, chunkBytes, chunkCount and receivedChunkIndexes (the stored block positions; the missing ones are what to resend when resuming). Ready attachments are visible to the workspace; an uploading one only to its creator (FORBIDDEN for others). Requires the target's read scope in addition to artifacts:read. Read the bytes with read_attachment_chunk.",
    id: "get_attachment",
    input: attachmentIdInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(attachmentIdInput, input)
      assertAttachmentBaseScope(actor, "read")
      // Resolved only to check the target scope; nothing is returned before
      // that check passes.
      const detail = await getAttachment(db, actor, body.attachmentId)
      assertAttachmentScope(actor, detail.targetType, "read")
      return detail
    },
    scope: "artifacts:read",
    title: "Get attachment metadata",
  }),
  tool({
    description:
      "Lists the ready attachments of one target (issue, project, artifact or initiative) newest first, keyset-paginated at up to 100 per page: { items (attachment details), nextCursor } (pass nextCursor back as cursor; null on the last page). An idempotencyKey narrows the page to that exact upload. Pending uploads never appear here; use get_attachment with the id from begin_attachment for those.",
    id: "list_attachments",
    input: listInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(listInput, input)
      assertAttachmentScope(actor, body.target.type, "read")
      return await listAttachments(db, actor, { ...body })
    },
    scope: "artifacts:read",
    title: "List attachments",
  }),
  tool({
    description:
      "Reads one stored block of a ready attachment as base64 and returns { attachmentId, index, dataBase64 }; blocks are 192 KiB except the last. Read indexes 0..chunkCount-1 (from get_attachment) and concatenate them to rebuild the file. Pending uploads are not readable by anyone, creator included (CONFLICT errors.common.conflict); an index out of range is VALIDATION errors.common.unknown.",
    id: "read_attachment_chunk",
    input: readInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(readInput, input)
      assertAttachmentBaseScope(actor, "read")
      const detail = await getAttachment(db, actor, body.attachmentId)
      assertAttachmentScope(actor, detail.targetType, "read")
      const data = await readAttachmentChunk(db, actor, {
        attachmentId: body.attachmentId,
        index: body.index,
      })
      return {
        attachmentId: body.attachmentId,
        dataBase64: encodeAttachmentChunk(data),
        index: body.index,
      }
    },
    scope: "artifacts:read",
    title: "Read attachment block",
  }),
  tool({
    description:
      "Cancels an uploading attachment started by the caller: removes the upload and its stored blocks, frees the reserved quota, records one audit event on the target and returns { id }. Use it to abandon an upload instead of resuming it. Only the creator of a pending upload may cancel it (FORBIDDEN otherwise); ready attachments are never cancelled (CONFLICT errors.common.conflict: a refusal, not a delete).",
    id: "cancel_attachment_upload",
    input: attachmentIdInput,
    run: async ({ actor, db }, input) => {
      const body = strictParse(attachmentIdInput, input)
      assertAttachmentBaseScope(actor, "write")
      const detail = await getAttachment(db, actor, body.attachmentId)
      assertAttachmentScope(actor, detail.targetType, "write")
      return await cancelAttachmentUpload(db, actor, {
        attachmentId: body.attachmentId,
      })
    },
    scope: "artifacts:write",
    title: "Cancel attachment upload",
  }),
]
