import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { afterAll, describe, expect, test, vi } from "vitest"
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_WORKSPACE_BYTES,
  attachmentChunkCount,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import { expireAbandonedUploads } from "@/server/blob/gc"
import { activityEvent, attachment, attachmentChunk } from "@/server/db/schema"
import {
  beforeFirstBatch,
  createFileDb,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  projectActivityPayload,
  projectActivityPayloadForStorage,
} from "./activity-payload"
import type { WorkspaceActor } from "./actor"
import { createArtifact, trashArtifact } from "./artifact"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  getAttachment,
  listAttachments,
  putAttachmentChunk,
  readAttachmentChunk,
} from "./attachment"
import { createInitiative } from "./initiative"
import {
  archiveIssue,
  createIssue,
  deleteIssue,
  restoreIssue,
  unarchiveIssue,
} from "./issue"
import { createProject } from "./project"

type Db = ReturnType<typeof createMemoryDb>

const ORACLE_64MIB_BYTE_7 =
  "08fc7f5f33ae0938ae102cce12411f3cb1771056331da72a62fddaeedfa633cb"

async function setupWorkspace() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const outsiderOwner = await seedOwner(db)
  return { db, owner, member, outsiderOwner }
}

async function makeIssue(
  db: Db,
  actor: WorkspaceActor,
  teamId: string,
  title = "Attachment target",
) {
  const row = await createIssue(db, { actor, teamId, title })
  return { id: row.id, type: "issue" as const }
}

/** Independent digest oracle (node:crypto, not @noble/hashes). */
function hashOf(...blocks: Uint8Array[]): string {
  const digest = createHash("sha256")
  for (const block of blocks) digest.update(block)
  return digest.digest("hex")
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => b[i] === byte)
}

async function counts(db: Db, workspaceId: string) {
  // Aggregates always return one row, even over empty tables.
  const [a] = await db
    .select({ n: sql<number>`count(*)` })
    .from(attachment)
    .where(eq(attachment.workspaceId, workspaceId))
  const [c] = await db
    .select({ n: sql<number>`count(*)` })
    .from(attachmentChunk)
  const [e] = await db
    .select({ n: sql<number>`count(*)` })
    .from(activityEvent)
    .where(eq(activityEvent.workspaceId, workspaceId))
  return { attachments: a.n, chunks: c.n, events: e.n }
}

async function eventsForTarget(db: Db, targetId: string) {
  return db
    .select({
      id: activityEvent.id,
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(eq(activityEvent.targetId, targetId))
}

async function attachmentRows(db: Db) {
  return db.select({ id: attachment.id }).from(attachment)
}

async function completedOneChunkFile(
  db: Db,
  actor: WorkspaceActor,
  target: { id: string; type: "issue" | "project" | "initiative" | "artifact" },
  input: {
    byteSize?: number
    fill?: number
    filename?: string
    idempotencyKey?: string
    sha256?: string
  } = {},
) {
  const byteSize = input.byteSize ?? ATTACHMENT_CHUNK_BYTES + 3
  const count = attachmentChunkCount(byteSize)
  const blocks: Uint8Array[] = []
  for (let index = 0; index < count; index += 1) {
    blocks.push(
      new Uint8Array(attachmentChunkSize(byteSize, index)).fill(
        input.fill ?? 0xab,
      ),
    )
  }
  const sha256 = input.sha256 ?? hashOf(...blocks)
  const detail = await beginAttachment(db, actor, {
    byteSize,
    filename: input.filename ?? "arquivo.bin",
    idempotencyKey: input.idempotencyKey,
    mediaType: "application/octet-stream",
    sha256,
    target,
  })
  for (let index = 0; index < count; index += 1) {
    await putAttachmentChunk(db, actor, {
      attachmentId: detail.id,
      data: blocks[index],
      index,
    })
  }
  return {
    blocks,
    byteSize,
    detail: await completeAttachment(db, actor, { attachmentId: detail.id }),
  }
}

describe("attachment commands (memory sqlite)", () => {
  test("round-trips a multi-block file byte for byte and audits the target", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xab)
    const block1 = new Uint8Array([1, 2, 3])
    const before = await counts(db, owner.workspaceId)

    const detail = await beginAttachment(db, owner.actor, {
      byteSize: block0.length + block1.length,
      filename: "relatorio.pdf",
      idempotencyKey: "roundtrip-1",
      mediaType: "application/pdf",
      sha256: hashOf(block0, block1),
      target,
    })
    expect(detail.status).toBe("uploading")
    expect(detail.chunkBytes).toBe(ATTACHMENT_CHUNK_BYTES)
    expect(detail.chunkCount).toBe(2)
    expect(detail.receivedChunkIndexes).toEqual([])

    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: block0,
      index: 0,
    })
    const resumed = await getAttachment(db, owner.actor, detail.id)
    expect(resumed.receivedChunkIndexes).toEqual([0])

    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: block1,
      index: 1,
    })

    const done = await completeAttachment(db, owner.actor, {
      attachmentId: detail.id,
    })
    expect(done.status).toBe("ready")
    expect(done.receivedChunkIndexes).toEqual([0, 1])

    expect(
      bytesEqual(
        await readAttachmentChunk(db, owner.actor, {
          attachmentId: detail.id,
          index: 0,
        }),
        block0,
      ),
    ).toBe(true)
    expect(
      bytesEqual(
        await readAttachmentChunk(db, owner.actor, {
          attachmentId: detail.id,
          index: 1,
        }),
        block1,
      ),
    ).toBe(true)

    const page = await listAttachments(db, owner.actor, { target })
    expect(page.items.map((row) => row.id)).toEqual([detail.id])
    expect(page.items[0]?.filename).toBe("relatorio.pdf")

    const events = (await eventsForTarget(db, target.id)).filter(
      (row) => row.type === "attachment.completed",
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.targetType).toBe("issue")
    expect(events[0]?.targetId).toBe(target.id)
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      attachmentId: detail.id,
      byteSize: detail.byteSize,
    })

    const after = await counts(db, owner.workspaceId)
    expect(after).toEqual({
      attachments: before.attachments + 1,
      chunks: before.chunks + 2,
      events: before.events + 1,
    })
  })

  test("refuses a file above the 64 MiB cap before persisting", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const before = await counts(db, owner.workspaceId)
    await expect(
      beginAttachment(db, owner.actor, {
        byteSize: ATTACHMENT_MAX_BYTES + 1,
        filename: "grande.bin",
        mediaType: "application/octet-stream",
        sha256: "a".repeat(64),
        target,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION", status: 400 })
    const after = await counts(db, owner.workspaceId)
    expect(after).toEqual(before)
    expect((await attachmentRows(db)).length).toBe(0)
  })

  test("refuses to complete without every block, leaving no ready or audit", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: ATTACHMENT_CHUNK_BYTES,
      filename: "incompleto.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x11)),
      target,
    })
    const before = await counts(db, owner.workspaceId)

    await expect(
      completeAttachment(db, owner.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ code: "CONFLICT", status: 409 })

    const fresh = await getAttachment(db, owner.actor, detail.id)
    expect(fresh.status).toBe("uploading")
    const after = await counts(db, owner.workspaceId)
    expect(after).toEqual(before)
    expect(
      (await eventsForTarget(db, target.id)).filter(
        (row) => row.type === "attachment.completed",
      ),
    ).toHaveLength(0)
  })

  test("refuses a wrong index and wrong block sizes, then accepts the exact ones", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x22)
    const short = new Uint8Array(ATTACHMENT_CHUNK_BYTES - 1).fill(0x22)
    const long = new Uint8Array(ATTACHMENT_CHUNK_BYTES + 1).fill(0x22)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: ATTACHMENT_CHUNK_BYTES,
      filename: "tamanho.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    const before = await counts(db, owner.workspaceId)

    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: full,
        index: 1,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: short,
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: long,
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    const rejected = await counts(db, owner.workspaceId)
    expect(rejected).toEqual(before)

    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    const done = await completeAttachment(db, owner.actor, {
      attachmentId: detail.id,
    })
    expect(done.status).toBe("ready")
  })

  test("refuses a divergent declared hash without ready or audit, then recovers", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x33)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "hash-errado.bin",
      mediaType: "application/octet-stream",
      sha256: "f".repeat(64),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    const before = await counts(db, owner.workspaceId)

    await expect(
      completeAttachment(db, owner.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await getAttachment(db, owner.actor, detail.id)).status).toBe(
      "uploading",
    )
    const after = await counts(db, owner.workspaceId)
    expect(after).toEqual(before)

    // The creator recovers by cancelling and starting over.
    await cancelAttachmentUpload(db, owner.actor, { attachmentId: detail.id })
    const afterCancel = await counts(db, owner.workspaceId)
    expect(afterCancel.attachments).toBe(0)
    expect(afterCancel.chunks).toBe(0)
    const again = await completedOneChunkFile(db, owner.actor, target)
    expect(again.detail.status).toBe("ready")
  })

  test("keeps a second writer out of an uploading upload; a member reads ready", async () => {
    const { db, owner, member } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x44)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "segundo-writer.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    const before = await counts(db, owner.workspaceId)

    await expect(
      putAttachmentChunk(db, member.actor, {
        attachmentId: detail.id,
        data: full,
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 })
    await expect(
      completeAttachment(db, member.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      cancelAttachmentUpload(db, member.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      getAttachment(db, member.actor, detail.id),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    })
    await expect(
      readAttachmentChunk(db, member.actor, {
        attachmentId: detail.id,
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    const untouched = await counts(db, owner.workspaceId)
    expect(untouched).toEqual(before)

    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    await completeAttachment(db, owner.actor, { attachmentId: detail.id })

    // Ready is readable by another member (the "viewer" case).
    const read = await getAttachment(db, member.actor, detail.id)
    expect(read.status).toBe("ready")
    expect(
      bytesEqual(
        await readAttachmentChunk(db, member.actor, {
          attachmentId: detail.id,
          index: 0,
        }),
        full,
      ),
    ).toBe(true)
  })

  test("refuses foreign, missing and trashed targets with the real errors", async () => {
    const { db, owner, outsiderOwner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x55)
    const before = await counts(db, owner.workspaceId)

    // A target in another workspace is the same error as a missing one.
    const foreignIssue = await makeIssue(
      db,
      outsiderOwner.actor,
      outsiderOwner.teamId,
      "Foreign target",
    )
    await expect(
      beginAttachment(db, owner.actor, {
        byteSize: full.length,
        filename: "externo.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(full),
        target: { id: foreignIssue.id, type: "issue" },
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      beginAttachment(db, owner.actor, {
        byteSize: full.length,
        filename: "faltante.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(full),
        target: { id: crypto.randomUUID(), type: "issue" },
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })

    // Archive and trash, aligned with the real getters: archiving hides the
    // issue from default views but never removes access (writes, the
    // creator's read and — once ready — the download keep working); trash
    // refuses everything at the source key.
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "na-lixeira.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    await archiveIssue(db, { actor: owner.actor, issueId: target.id })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    expect((await getAttachment(db, owner.actor, detail.id)).status).toBe(
      "uploading",
    )

    // A trashed issue refuses writes and reads of its attachments.
    await deleteIssue(db, { actor: owner.actor, issueId: target.id })
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: full,
        index: 0,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      completeAttachment(db, owner.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      getAttachment(db, owner.actor, detail.id),
    ).rejects.toMatchObject({
      key: "errors.issue.notFound",
    })
    await restoreIssue(db, { actor: owner.actor, issueId: target.id })
    await completeAttachment(db, owner.actor, { attachmentId: detail.id })

    // An archived ready target stays readable and downloadable by the team.
    await archiveIssue(db, { actor: owner.actor, issueId: target.id })
    expect((await getAttachment(db, owner.actor, detail.id)).status).toBe(
      "ready",
    )
    const downloaded = await readAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      index: 0,
    })
    expect(downloaded.length).toBe(full.length)
    expect(downloaded.every((byte) => byte === 0x55)).toBe(true)
    await unarchiveIssue(db, { actor: owner.actor, issueId: target.id })

    // A trashed artifact is not found for attachment reads and writes.
    const artifact = await createArtifact(db, owner.actor, {
      kind: "doc",
      title: "Documento alvo",
    })
    const artifactTarget = { id: artifact.id, type: "artifact" as const }
    const artifactUpload = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "documento.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target: artifactTarget,
    })
    await trashArtifact(db, owner.actor, { artifactId: artifact.id })
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: artifactUpload.id,
        data: full,
        index: 0,
      }),
    ).rejects.toMatchObject({ key: "errors.artifact.notFound" })
    const after = await counts(db, owner.workspaceId)
    expect(after.chunks).toBe(before.chunks + 1)
  })

  test("idempotency: same key and metadata returns the same row, divergence is a conflict", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x66)
    const sha = hashOf(full)
    const input = {
      byteSize: full.length,
      filename: "idempotente.bin",
      idempotencyKey: "same-key",
      mediaType: "application/octet-stream",
      sha256: sha,
      target,
    }

    const first = await beginAttachment(db, owner.actor, input)
    const repeated = await beginAttachment(db, owner.actor, input)
    expect(repeated.id).toBe(first.id)
    expect((await attachmentRows(db)).length).toBe(1)

    await expect(
      beginAttachment(db, owner.actor, { ...input, sha256: "0".repeat(64) }),
    ).rejects.toMatchObject({ code: "CONFLICT" })

    const withoutKey = await beginAttachment(db, owner.actor, {
      ...input,
      idempotencyKey: undefined,
    })
    expect(withoutKey.id).not.toBe(first.id)
    await cancelAttachmentUpload(db, owner.actor, {
      attachmentId: withoutKey.id,
    })

    await putAttachmentChunk(db, owner.actor, {
      attachmentId: first.id,
      data: full,
      index: 0,
    })
    const before = await counts(db, owner.workspaceId)
    const retried = await putAttachmentChunk(db, owner.actor, {
      attachmentId: first.id,
      data: full,
      index: 0,
    })
    expect(retried.id).toBe(first.id)
    expect(await counts(db, owner.workspaceId)).toEqual(before)

    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: first.id,
        data: new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x99),
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    // The stored bytes are the first ones: the original hash completes.
    const done = await completeAttachment(db, owner.actor, {
      attachmentId: first.id,
    })
    expect(done.status).toBe("ready")

    const beforeEvents = (await eventsForTarget(db, target.id)).filter(
      (row) => row.type === "attachment.completed",
    )
    const again = await completeAttachment(db, owner.actor, {
      attachmentId: first.id,
    })
    expect(again.status).toBe("ready")
    const afterEvents = (await eventsForTarget(db, target.id)).filter(
      (row) => row.type === "attachment.completed",
    )
    expect(afterEvents).toHaveLength(beforeEvents.length + 0)
    expect(afterEvents).toHaveLength(1)
  })

  test("retries respect the live target and the creator gate", async () => {
    const { db, owner, member } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xbb)
    const input = {
      byteSize: full.length,
      filename: "retry-contrato.bin",
      idempotencyKey: "retry-key",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    }

    const detail = await beginAttachment(db, owner.actor, input)

    // An idempotent retry by the creator returns the same row…
    const retry = await beginAttachment(db, owner.actor, input)
    expect(retry.id).toBe(detail.id)

    // …but a retry by another user of the same pending upload is refused
    // (it would leak the pending state), even with identical metadata.
    await expect(
      beginAttachment(db, member.actor, input),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 })
    await expect(
      getAttachment(db, member.actor, detail.id),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })

    // The target is now trashed: every entry point names not-found, and an
    // idempotent retry must NOT return the cached row.
    await deleteIssue(db, { actor: owner.actor, issueId: target.id })
    await expect(beginAttachment(db, owner.actor, input)).rejects.toMatchObject(
      {
        key: "errors.issue.notFound",
      },
    )
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: full,
        index: 0,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      completeAttachment(db, owner.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      getAttachment(db, owner.actor, detail.id),
    ).rejects.toMatchObject({
      key: "errors.issue.notFound",
    })
    await expect(
      cancelAttachmentUpload(db, owner.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    const untouched = await counts(db, owner.workspaceId)
    expect(untouched.attachments).toBe(1)
    expect(untouched.chunks).toBe(0)

    // Restoring the target revives the same row for the creator only.
    await restoreIssue(db, { actor: owner.actor, issueId: target.id })
    const revived = await beginAttachment(db, owner.actor, input)
    expect(revived.id).toBe(detail.id)
    expect(revived.status).toBe("uploading")
    await expect(
      beginAttachment(db, member.actor, input),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  test("a ready retry revalidates the target before returning the row", async () => {
    const { db, owner, member } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xcc)
    const input = {
      byteSize: full.length,
      filename: "retry-ready.bin",
      idempotencyKey: "ready-key",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    }
    const detail = await beginAttachment(db, owner.actor, input)
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    await completeAttachment(db, owner.actor, { attachmentId: detail.id })

    // Ready: an idempotent retry (creator or member) revalidates the target
    // and returns the row; a divergence on the same key is still a conflict.
    const byCreator = await beginAttachment(db, owner.actor, input)
    expect(byCreator.id).toBe(detail.id)
    const byMember = await beginAttachment(db, member.actor, input)
    expect(byMember.id).toBe(detail.id)
    await expect(
      beginAttachment(db, owner.actor, { ...input, filename: "outra.bin" }),
    ).rejects.toMatchObject({ code: "CONFLICT" })

    // …but once the target is trashed, even a ready retry is not-found.
    await deleteIssue(db, { actor: owner.actor, issueId: target.id })
    await expect(beginAttachment(db, owner.actor, input)).rejects.toMatchObject(
      { key: "errors.issue.notFound" },
    )
    await expect(
      beginAttachment(db, member.actor, input),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      getAttachment(db, member.actor, detail.id),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
  })

  test("cancel removes a pending upload, frees the quota, and never touches ready", async () => {
    const { db, owner, member } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x77)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "cancelado.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    await expect(
      cancelAttachmentUpload(db, member.actor, { attachmentId: detail.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })

    const before = await counts(db, owner.workspaceId)
    await cancelAttachmentUpload(db, owner.actor, { attachmentId: detail.id })
    const after = await counts(db, owner.workspaceId)
    expect(after.attachments).toBe(0)
    expect(after.chunks).toBe(0)
    const cancelled = (await eventsForTarget(db, target.id)).filter(
      (row) => row.type === "attachment.cancelled",
    )
    expect(cancelled).toHaveLength(1)
    expect(JSON.parse(cancelled[0]?.payload ?? "{}")).toEqual({
      attachmentId: detail.id,
      byteSize: detail.byteSize,
    })
    expect(after.events).toBe(before.events + 1)

    // The reserved quota is back: the same size fits again.
    const refit = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "reaprovei.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    expect(refit.id).not.toBe(detail.id)

    // Ready rows are never cancelled.
    const { detail: ready } = await completedOneChunkFile(
      db,
      owner.actor,
      target,
    )
    await expect(
      cancelAttachmentUpload(db, owner.actor, { attachmentId: ready.id }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect((await getAttachment(db, owner.actor, ready.id)).status).toBe(
      "ready",
    )
  })

  test("list pages ready attachments, hides pending, filters by idempotency key", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x88)
    const now = new Date("2026-10-06T12:00:00.000Z")

    for (let i = 0; i < 5; i += 1) {
      const detail = await beginAttachment(db, owner.actor, {
        byteSize: full.length,
        filename: `pagina-${i}.bin`,
        idempotencyKey: `key-${i}`,
        mediaType: "application/octet-stream",
        now: new Date(now.getTime() + i),
        sha256: hashOf(full),
        target,
      })
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: full,
        index: 0,
      })
      await completeAttachment(db, owner.actor, {
        attachmentId: detail.id,
        now: new Date(now.getTime() + i + 1),
      })
    }
    const pending = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "pendente.bin",
      idempotencyKey: "key-pending",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })

    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    for (;;) {
      const page = await listAttachments(db, owner.actor, {
        cursor,
        limit: 2,
        target,
      })
      pages += 1
      for (const item of page.items) {
        expect(item.status).toBe("ready")
        expect(item.id).not.toBe(pending.id)
        seen.push(item.id)
      }
      if (page.nextCursor === null) break
      cursor = page.nextCursor
      if (pages > 10) throw new Error("pagination did not terminate")
    }
    expect(seen).toHaveLength(5)
    expect(new Set(seen).size).toBe(5)
    expect(pages).toBe(3)

    const filtered = await listAttachments(db, owner.actor, {
      idempotencyKey: "key-2",
      target,
    })
    expect(filtered.items).toHaveLength(1)
    expect(filtered.items[0]?.filename).toBe("pagina-2.bin")

    await expect(
      listAttachments(db, owner.actor, { limit: 101, target }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    await expect(
      listAttachments(db, owner.actor, { cursor: "!!!not-base64!!!", target }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
  })

  test("metadata validation refuses hostile names, types and digests before writing", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const base = {
      byteSize: ATTACHMENT_CHUNK_BYTES,
      filename: "padrao.bin",
      mediaType: "application/octet-stream",
      sha256: "a".repeat(64),
      target,
    }
    const before = await counts(db, owner.workspaceId)
    const cases: Array<Record<string, unknown>> = [
      { filename: "a/b.bin" },
      { filename: "a\\b.bin" },
      { filename: "a\rb.bin" },
      { filename: "a\nb.bin" },
      { filename: "a\0b.bin" },
      { filename: "" },
      { filename: "x".repeat(256) },
      { mediaType: "text/plain; charset=utf-8" },
      { mediaType: "application/" },
      { mediaType: "/pdf" },
      { mediaType: "application/pdf".padEnd(128, "x") },
      { mediaType: "app lication/pdf" },
      { sha256: "A".repeat(64) },
      { sha256: "a".repeat(63) },
      { sha256: "g".repeat(64) },
      { byteSize: 0 },
      { byteSize: -1 },
      { byteSize: 1.5 },
      { idempotencyKey: "k".repeat(201) },
      { target: { id: target.id, type: "milestone" } },
      { target: { id: "", type: "issue" } },
    ]
    for (const caseOverride of cases) {
      const input = { ...base, ...caseOverride } as typeof base
      await expect(
        beginAttachment(db, owner.actor, input),
      ).rejects.toMatchObject({ code: "VALIDATION" })
    }
    expect(await counts(db, owner.workspaceId)).toEqual(before)
    expect((await attachmentRows(db)).length).toBe(0)
  })

  test("project and initiative targets complete with the audit on the target", async () => {
    const { db, owner } = await setupWorkspace()
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Projeto alvo",
    })
    const { detail: onProject } = await completedOneChunkFile(
      db,
      owner.actor,
      { id: project.id, type: "project" },
      { fill: 0x99 },
    )
    expect(onProject.targetType).toBe("project")
    const projectEvents = (await eventsForTarget(db, project.id)).filter(
      (row) => row.type === "attachment.completed",
    )
    expect(projectEvents).toHaveLength(1)

    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "Iniciativa alvo",
    })
    const { detail: onInitiative } = await completedOneChunkFile(
      db,
      owner.actor,
      { id: initiative.id, type: "initiative" },
      { fill: 0x99 },
    )
    expect(onInitiative.targetType).toBe("initiative")
    const initiativeEvents = (await eventsForTarget(db, initiative.id)).filter(
      (row) => row.type === "attachment.completed",
    )
    expect(initiativeEvents).toHaveLength(1)
  })

  test("readChunk is refused for pending uploads, even for the creator", async () => {
    const { db, owner } = await setupWorkspace()
    const target = await makeIssue(db, owner.actor, owner.teamId)
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xaa)
    const detail = await beginAttachment(db, owner.actor, {
      byteSize: full.length,
      filename: "pendente-read.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(full),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: full,
      index: 0,
    })
    // Pending: refused even for the creator, in and out of range (the status
    // guard precedes the range check).
    await expect(
      readAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 0,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(
      readAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    // Ready: an out-of-range index is a validation error.
    await completeAttachment(db, owner.actor, { attachmentId: detail.id })
    await expect(
      readAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 1,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
  })

  test("an attachment from another workspace is not found across the boundary", async () => {
    const { db, owner, outsiderOwner } = await setupWorkspace()
    const mine = await makeIssue(db, owner.actor, owner.teamId)
    const { detail } = await completedOneChunkFile(db, owner.actor, mine)
    await expect(
      getAttachment(db, outsiderOwner.actor, detail.id),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    await expect(
      readAttachmentChunk(db, outsiderOwner.actor, {
        attachmentId: detail.id,
        index: 0,
      }),
    ).rejects.toMatchObject({ key: "errors.common.notFound" })
    const theirIssue = await makeIssue(
      db,
      outsiderOwner.actor,
      outsiderOwner.teamId,
      "Their target",
    )
    const page = await listAttachments(db, outsiderOwner.actor, {
      target: theirIssue,
    })
    expect(page.items).toHaveLength(0)
  })

  test("the payload projections keep only the safe scalars", async () => {
    const id = crypto.randomUUID()
    const stored = projectActivityPayloadForStorage("attachment.completed", {
      attachmentId: id,
      byteSize: 1234,
      filename: "secreto.bin",
      sha256: "a".repeat(64),
      mediaType: "application/x-malicious",
    })
    expect(stored).toEqual({ attachmentId: id, byteSize: 1234 })

    const publicView = projectActivityPayload(
      "attachment.completed",
      JSON.stringify({ attachmentId: id, byteSize: 1234 }),
    )
    expect(publicView).toEqual({ attachmentId: id, byteSize: 1234 })

    expect(
      projectActivityPayload(
        "attachment.completed",
        JSON.stringify({ attachmentId: "no-uuid", byteSize: -1 }),
      ),
    ).toEqual({})
    expect(
      projectActivityPayload(
        "attachment.completed",
        JSON.stringify({ attachmentId: id, byteSize: 2 ** 31 }),
      ),
    ).toEqual({ attachmentId: id })
    expect(
      projectActivityPayload(
        "attachment.cancelled",
        JSON.stringify({ attachmentId: id, byteSize: 1 }),
      ),
    ).toEqual({ attachmentId: id, byteSize: 1 })
    expect(projectActivityPayload("attachment.completed", "not-json")).toEqual(
      {},
    )
  })
})

// Each test migrates a file database and opens a second connection; on a
// loaded CI runner that passed the default 5 s test timeout while the file
// takes ~3 s locally. The ceiling is raised, the assertions are unchanged.
describe("attachment concurrency (two real connections over one file)", {
  timeout: 30_000,
}, () => {
  const scratch = mkdtempSync(join(tmpdir(), "cinzel-attachment-core-"))
  const quotaPath = join(scratch, "quota.sqlite")
  const finalizePath = join(scratch, "finalize.sqlite")

  afterAll(() => {
    // This exact directory belongs to this test run; parallel copies have
    // their own directories and never delete each other's databases.
    rmSync(scratch, { recursive: true })
  })

  test("two concurrent connections cannot pass the workspace quota", async () => {
    const first = createFileDb(quotaPath)
    const second = createFileDb(quotaPath, { skipMigrations: true })
    try {
      const owner = await seedOwner(first.db)
      const issue = await createIssue(first.db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Quota target",
      })
      const target = { id: issue.id, type: "issue" as const }
      const big = ATTACHMENT_MAX_BYTES
      const sha = "b".repeat(64)
      const input = {
        byteSize: big,
        filename: "cota.bin",
        mediaType: "application/octet-stream",
        sha256: sha,
        target,
      }
      for (let i = 0; i < 15; i += 1) {
        await beginAttachment(first.db, owner.actor, {
          ...input,
          filename: `cota-${i}.bin`,
        })
      }
      const [a, b] = await Promise.all([
        beginAttachment(first.db, owner.actor, input).then(
          (row) => row.id,
          (error) => error,
        ),
        beginAttachment(second.db, owner.actor, input).then(
          (row) => row.id,
          (error) => error,
        ),
      ])
      const outcomes = [a, b] as const
      const winners = outcomes.filter(
        (out): out is string => typeof out === "string",
      )
      expect(winners).toHaveLength(1)
      const loser = outcomes.find((out) => out instanceof Error)
      expect(loser).toMatchObject({ code: "VALIDATION", status: 400 })

      const used = await first.db
        .select({
          used: sql<number>`coalesce(sum(${attachment.byteSize}), 0)`,
        })
        .from(attachment)
        .where(eq(attachment.workspaceId, owner.workspaceId))
      expect(used[0]?.used).toBe(ATTACHMENT_WORKSPACE_BYTES)

      await expect(
        beginAttachment(first.db, owner.actor, input),
      ).rejects.toMatchObject({ code: "VALIDATION" })
    } finally {
      first.close()
      second.close()
    }
  })

  test("two concurrent completes write exactly one audit event", async () => {
    const first = createFileDb(finalizePath)
    const second = createFileDb(finalizePath, { skipMigrations: true })
    try {
      const owner = await seedOwner(first.db)
      const issue = await createIssue(first.db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: "Finalize target",
      })
      const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0xbb)
      const block1 = new Uint8Array([9, 8, 7])
      const detail = await beginAttachment(first.db, owner.actor, {
        byteSize: block0.length + block1.length,
        filename: "finalizado.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(block0, block1),
        target: { id: issue.id, type: "issue" },
      })
      await putAttachmentChunk(first.db, owner.actor, {
        attachmentId: detail.id,
        data: block0,
        index: 0,
      })
      await putAttachmentChunk(first.db, owner.actor, {
        attachmentId: detail.id,
        data: block1,
        index: 1,
      })
      const now = new Date()
      // The driver is synchronous, so two open write transactions cannot
      // overlap in one process: the second handle wins the race right before
      // the first handle's guarded batch begins (the repo's established
      // beforeFirstBatch pattern). The first handle's claim then sees the
      // row already ready and must leave no second event behind.
      const secondDone = completeAttachment(second.db, owner.actor, {
        attachmentId: detail.id,
        now,
      })
      const firstDone = await completeAttachment(
        beforeFirstBatch(first.db, async () => {
          await secondDone
        }),
        owner.actor,
        { attachmentId: detail.id, now },
      )
      const secondResult = await secondDone
      expect(firstDone.status).toBe("ready")
      expect(secondResult.status).toBe("ready")
      const events = await first.db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.targetId, issue.id),
            eq(activityEvent.type, "attachment.completed"),
          ),
        )
      expect(events).toHaveLength(1)
    } finally {
      first.close()
      second.close()
    }
  })
})

test("a finalize retry cannot reveal a ready file after its target is trashed", async () => {
  const { db, owner } = await setupWorkspace()
  const target = await makeIssue(db, owner.actor, owner.teamId)
  const data = new Uint8Array([1, 2, 3])
  const detail = await beginAttachment(db, owner.actor, {
    byteSize: data.length,
    filename: "retry.bin",
    mediaType: "application/octet-stream",
    sha256: hashOf(data),
    target,
  })
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: detail.id,
    data,
    index: 0,
  })
  await completeAttachment(db, owner.actor, { attachmentId: detail.id })
  await deleteIssue(db, { actor: owner.actor, issueId: target.id })
  const before = await counts(db, owner.workspaceId)

  await expect(
    completeAttachment(db, owner.actor, { attachmentId: detail.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND", key: "errors.issue.notFound" })
  expect(await counts(db, owner.workspaceId)).toEqual(before)
})

describe("attachment 64 MiB incremental verification (oracle: Python hashlib)", () => {
  test("completes and re-reads a 64 MiB constant file without a whole-file buffer", async () => {
    const byteSize = ATTACHMENT_MAX_BYTES
    const chunkCount = attachmentChunkCount(byteSize)
    expect(chunkCount).toBe(342)
    const lastSize = attachmentChunkSize(byteSize, chunkCount - 1)
    expect(lastSize).toBe(65536)

    // Track the chunk queries so the bounded paging is proved on the data
    // path: complete must run one structural count plus 16-block pages only.
    const chunkQueries: string[] = []
    const db = createMemoryDb({
      onQuery: (query) => {
        // Only SELECTs count: the claim's INSERT...SELECT EXISTS guard also
        // touches the table but is not a data read.
        const lower = query.trimStart().toLowerCase()
        if (lower.startsWith("select") && lower.includes("attachment_chunk")) {
          chunkQueries.push(query)
        }
      },
    })
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Oracle target",
    })
    const detail = await beginAttachment(db, owner.actor, {
      byteSize,
      filename: "oracle-64mib.bin",
      idempotencyKey: "oracle-64mib",
      mediaType: "application/octet-stream",
      sha256: ORACLE_64MIB_BYTE_7,
      target: { id: issue.id, type: "issue" },
    })

    // Reuse one 192 KiB block for every full position; never build a
    // 64 MiB buffer.
    const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(7)
    const last = new Uint8Array(lastSize).fill(7)
    for (let index = 0; index < chunkCount - 1; index += 1) {
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        data: full,
        index,
      })
    }
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      data: last,
      index: chunkCount - 1,
    })

    const beforeComplete = chunkQueries.length
    const done = await completeAttachment(db, owner.actor, {
      attachmentId: detail.id,
    })
    expect(done.status).toBe("ready")
    expect(done.chunkCount).toBe(chunkCount)
    expect(done.receivedChunkIndexes).toHaveLength(chunkCount)

    // Bounded paging: one structural count + one 16-block page per 16
    // blocks; no query ever selects the 64 MiB at once.
    const verificationQueries = chunkQueries.slice(beforeComplete)
    expect(verificationQueries).toHaveLength(1 + Math.ceil(chunkCount / 16))

    // Byte-level re-read of the first, a middle and the last block.
    const firstBlock = await readAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      index: 0,
    })
    expect(firstBlock.length).toBe(ATTACHMENT_CHUNK_BYTES)
    expect(firstBlock[0]).toBe(7)
    expect(firstBlock[firstBlock.length - 1]).toBe(7)
    const middleIndex = Math.floor(chunkCount / 2)
    const middle = await readAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      index: middleIndex,
    })
    expect(middle.length).toBe(ATTACHMENT_CHUNK_BYTES)
    expect(middle.every((byte) => byte === 7)).toBe(true)
    const tail = await readAttachmentChunk(db, owner.actor, {
      attachmentId: detail.id,
      index: chunkCount - 1,
    })
    expect(tail.length).toBe(lastSize)
    expect(tail.every((byte) => byte === 7)).toBe(true)

    const page = await listAttachments(db, owner.actor, {
      target: { id: issue.id, type: "issue" },
    })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]?.sha256).toBe(ORACLE_64MIB_BYTE_7)
  }, 180_000)
})

const DAY_MS = 24 * 60 * 60 * 1000

describe("expiração de uploads abandonados (modo banco)", () => {
  async function rowTimes(db: Db, id: string) {
    const [row] = await db
      .select({
        createdAt: attachment.createdAt,
        updatedAt: attachment.updatedAt,
      })
      .from(attachment)
      .where(eq(attachment.id, id))
    return {
      createdAt: row.createdAt.getTime(),
      updatedAt: row.updatedAt.getTime(),
    }
  }

  test("o put renova o marcador; reenvio igual, conflito e recusa não renovam e relógio atrasado não o atrasa", async () => {
    const start = new Date("2026-10-01T00:00:00.000Z")
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    try {
      const { db, owner } = await setupWorkspace()
      const target = await makeIssue(db, owner.actor, owner.teamId)
      const byteSize = ATTACHMENT_CHUNK_BYTES + 1
      const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(1)
      const tail = new Uint8Array(attachmentChunkSize(byteSize, 1)).fill(2)
      const detail = await beginAttachment(db, owner.actor, {
        byteSize,
        filename: "marcador.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(full, tail),
        target,
      })
      expect(await rowTimes(db, detail.id)).toEqual({
        createdAt: start.getTime(),
        updatedAt: start.getTime(),
      })

      // An accepted write moves the marker to its own instant, not to creation.
      vi.setSystemTime(new Date(start.getTime() + 5 * 60 * 60 * 1000))
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 0,
        data: full,
      })
      expect(await rowTimes(db, detail.id)).toEqual({
        createdAt: start.getTime(),
        updatedAt: start.getTime() + 5 * 60 * 60 * 1000,
      })

      // An identical resend stays a no-op for the marker.
      vi.setSystemTime(new Date(start.getTime() + 6 * 60 * 60 * 1000))
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 0,
        data: full,
      })
      expect((await rowTimes(db, detail.id)).updatedAt).toBe(
        start.getTime() + 5 * 60 * 60 * 1000,
      )

      // Conflicting bytes are refused without protecting the row.
      vi.setSystemTime(new Date(start.getTime() + 7 * 60 * 60 * 1000))
      await expect(
        putAttachmentChunk(db, owner.actor, {
          attachmentId: detail.id,
          index: 0,
          data: new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(9),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect((await rowTimes(db, detail.id)).updatedAt).toBe(
        start.getTime() + 5 * 60 * 60 * 1000,
      )

      // An out-of-range index is refused without protecting the row either.
      vi.setSystemTime(new Date(start.getTime() + 8 * 60 * 60 * 1000))
      await expect(
        putAttachmentChunk(db, owner.actor, {
          attachmentId: detail.id,
          index: 2,
          data: new Uint8Array(1),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION" })
      expect((await rowTimes(db, detail.id)).updatedAt).toBe(
        start.getTime() + 5 * 60 * 60 * 1000,
      )

      // A late clock stores its chunk but never moves the marker back, and
      // the detail reports the marker, not the write instant.
      vi.setSystemTime(new Date(start.getTime() + 2 * 60 * 60 * 1000))
      const skewed = await putAttachmentChunk(db, owner.actor, {
        attachmentId: detail.id,
        index: 1,
        data: tail,
      })
      expect(skewed.updatedAt.getTime()).toBe(
        start.getTime() + 5 * 60 * 60 * 1000,
      )
      expect(await rowTimes(db, detail.id)).toEqual({
        createdAt: start.getTime(),
        updatedAt: start.getTime() + 5 * 60 * 60 * 1000,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  test("a expiração remove a linha abandonada com seus chunks e a cota, e preserva o recente, o pronto e o retry do begin", async () => {
    const start = new Date("2026-10-01T00:00:00.000Z")
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    try {
      const { db, owner } = await setupWorkspace()
      const target = await makeIssue(db, owner.actor, owner.teamId)
      const data = new Uint8Array([1])
      const input = {
        byteSize: 1,
        mediaType: "application/octet-stream",
        sha256: hashOf(data),
        target,
      }
      const abandoned = await beginAttachment(db, owner.actor, {
        ...input,
        filename: "parado.bin",
      })
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: abandoned.id,
        index: 0,
        data,
      })
      // An idempotent begin retry lands on the stale row and changes nothing:
      // a re-send of the same request cannot protect a stalled upload.
      const retried = await beginAttachment(db, owner.actor, {
        ...input,
        filename: "parado.bin",
        idempotencyKey: "k-parado",
      })
      const active = await beginAttachment(db, owner.actor, {
        ...input,
        filename: "recente.bin",
      })
      vi.setSystemTime(new Date(start.getTime() + 23 * 60 * 60 * 1000))
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: active.id,
        index: 0,
        data,
      })
      const ready = await beginAttachment(db, owner.actor, {
        ...input,
        filename: "pronto.bin",
        idempotencyKey: "k-ready",
      })
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: ready.id,
        index: 0,
        data,
      })
      await completeAttachment(db, owner.actor, { attachmentId: ready.id })
      const again = await beginAttachment(db, owner.actor, {
        ...input,
        filename: "parado.bin",
        idempotencyKey: "k-parado",
      })
      expect(again.id).toBe(retried.id)
      expect((await rowTimes(db, retried.id)).updatedAt).toBe(start.getTime())

      const before = await counts(db, owner.workspaceId)
      expect(
        await expireAbandonedUploads(db, {
          now: new Date(start.getTime() + DAY_MS + 1),
        }),
      ).toEqual({ expired: 2 }) // abandoned and retried, both stale at the cutoff
      const after = await counts(db, owner.workspaceId)
      expect(after.attachments).toBe(before.attachments - 2)
      expect(after.chunks).toBe(before.chunks - 1) // the abandoned row's chunk went with it
      expect(after.events).toBe(before.events) // no audit event was fabricated
      const ids = (await attachmentRows(db)).map((row) => row.id)
      expect(ids).toEqual(expect.arrayContaining([active.id, ready.id]))
      expect(ids).not.toContain(abandoned.id)
      expect(ids).not.toContain(retried.id)
      expect(
        await db
          .select()
          .from(attachmentChunk)
          .where(eq(attachmentChunk.attachmentId, active.id)),
      ).toHaveLength(1)
      // The quota is free again: the same reservation fits.
      await beginAttachment(db, owner.actor, {
        ...input,
        filename: "coube-outra-vez.bin",
      })
      // A second round at the same instant converges: the survivors of the
      // first round are protected, nothing new was freed.
      expect(
        await expireAbandonedUploads(db, {
          now: new Date(start.getTime() + DAY_MS + 1),
        }),
      ).toEqual({ expired: 0 })
    } finally {
      vi.useRealTimers()
    }
  })
})
