import { createHash } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_BYTES,
} from "@/lib/attachment-fields"
import type { ApiScope } from "@/server/api-scopes"
import { ATTACHMENT_BASE64_MAX } from "@/server/attachment-codec"
import { createArtifact } from "@/server/commands/artifact"
import { createInitiative } from "@/server/commands/initiative"
import { createIssue, deleteIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import { activityEvent, attachment, attachmentChunk } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { runTool, toolNamesForActor } from "../../mcp-tools"
import type { McpActor, McpTool } from "../types"
import { ATTACHMENT_TOOLS } from "./attachments"

type Db = ReturnType<typeof createMemoryDb>

/** Independent digest oracle (node:crypto, not @noble/hashes). */
function hashOf(...blocks: Uint8Array[]): string {
  const digest = createHash("sha256")
  for (const block of blocks) digest.update(block)
  return digest.digest("hex")
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const fromB64 = (value: string) => new Uint8Array(Buffer.from(value, "base64"))

function tool(id: string) {
  const item = ATTACHMENT_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

async function counts(db: Db, workspaceId: string) {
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

interface Ctx {
  actor: McpActor
  appUrl?: string
  db: Db
}

function actorOf(
  seed: {
    actor: import("@/server/commands/actor").WorkspaceActor
    userId: string
  },
  scopes: ApiScope[],
): McpActor {
  return {
    ...seed.actor,
    credentialId: `key_${seed.userId.slice(0, 8)}`,
    kind: "ai_agent",
    scopes,
  }
}

/** The workspace's full-privilege agent: base + every target scope. */
const FULL_SCOPES: ApiScope[] = [
  "artifacts:read",
  "artifacts:write",
  "issues:read",
  "issues:write",
  "workspace:read",
  "projects:write",
  "initiatives:write",
]

async function makeWorkspace() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const full = actorOf(owner, FULL_SCOPES)
  const writer = actorOf(owner, ["artifacts:write", "issues:write"])
  const reader = actorOf(member, ["artifacts:read", "issues:read"])
  const wrongTarget = actorOf(owner, ["artifacts:write", "projects:write"])
  const baseOnly = actorOf(owner, ["artifacts:write"])
  const targetOnly = actorOf(owner, ["issues:write"])
  const none = actorOf(owner, [])
  const writerUser = actorOf(member, ["artifacts:write", "issues:write"])
  return {
    db,
    member,
    none,
    owner,
    ownerFull: full,
    reader,
    teamId: owner.teamId,
    writer,
    writerUser,
    wrongTarget,
    baseOnly,
    targetOnly,
    workspaceId: owner.workspaceId,
  }
}

/** Begins a real two-block upload and returns the id plus its blocks. */
async function begun(
  ctx: Ctx,
  target: { id: string; type: "issue" | "project" | "initiative" | "artifact" },
  filename = "relatorio.pdf",
) {
  const block0 = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(0x5a)
  const block1 = new Uint8Array([1, 2, 3, 4, 5])
  const sha256 = hashOf(block0, block1)
  const result = await callTool(tool("begin_attachment"), ctx, {
    byteSize: block0.length + block1.length,
    filename,
    idempotencyKey: `mcp-${target.id.slice(0, 8)}-${filename}`,
    mediaType: "application/pdf",
    sha256,
    target,
  })
  const detail = structured(result)
  return { blocks: [block0, block1] as const, detail, sha256 }
}

async function callTool(item: McpTool<unknown>, ctx: Ctx, input: unknown) {
  return await runTool(item, ctx, input)
}

function structured(result: {
  content: Array<{ text?: string }>
  structuredContent?: Record<string, unknown>
}) {
  return JSON.parse(result.content[0]?.text ?? "null") as Record<
    string,
    unknown
  >
}

function errorOf(result: {
  content: Array<{ text?: string }>
  isError?: boolean
  structuredContent?: Record<string, unknown>
}) {
  expect(result.isError).toBe(true)
  const body = JSON.parse(result.content[0]?.text ?? "{}") as {
    code?: string
    key?: string
  }
  return body
}

describe("mcp attachment catalog", () => {
  test("exposes exactly the seven generic tools with the base scopes", () => {
    expect(ATTACHMENT_TOOLS.map((item) => item.id).sort()).toEqual([
      "begin_attachment",
      "cancel_attachment_upload",
      "complete_attachment",
      "get_attachment",
      "list_attachments",
      "put_attachment_chunk",
      "read_attachment_chunk",
    ])
    expect(tool("begin_attachment").scope).toBe("artifacts:write")
    expect(tool("put_attachment_chunk").scope).toBe("artifacts:write")
    expect(tool("complete_attachment").scope).toBe("artifacts:write")
    expect(tool("cancel_attachment_upload").scope).toBe("artifacts:write")
    expect(tool("get_attachment").scope).toBe("artifacts:read")
    expect(tool("list_attachments").scope).toBe("artifacts:read")
    expect(tool("read_attachment_chunk").scope).toBe("artifacts:read")
  })

  test("hides the tools by base scope in the catalog listing", async () => {
    const setup = await makeWorkspace()
    const names = toolNamesForActor(setup.reader)
    expect(names).toContain("get_attachment")
    expect(names).toContain("list_attachments")
    expect(names).toContain("read_attachment_chunk")
    expect(names).not.toContain("begin_attachment")
    expect(names).not.toContain("put_attachment_chunk")
    expect(names).not.toContain("complete_attachment")
    expect(names).not.toContain("cancel_attachment_upload")
    expect(toolNamesForActor(setup.none)).not.toContain("begin_attachment")
    expect(toolNamesForActor(setup.ownerFull)).toContain("begin_attachment")
  })
})

describe("mcp attachment lifecycle (memory sqlite)", () => {
  test.each(["https://cinzel.example/", undefined, "///"])(
    "begin devolve o template apenas com APP_URL, inclusive no retry (%s)",
    async (appUrl) => {
      const setup = await makeWorkspace()
      const issue = await createIssue(setup.db, {
        actor: setup.owner.actor,
        teamId: setup.teamId,
        title: "Canonical upload URL",
      })
      const ctx = { actor: setup.ownerFull, appUrl, db: setup.db }
      const first = await begun(ctx, { id: issue.id, type: "issue" })
      const retry = structured(
        await callTool(tool("begin_attachment"), ctx, {
          byteSize: 196613,
          filename: "relatorio.pdf",
          idempotencyKey: `mcp-${issue.id.slice(0, 8)}-relatorio.pdf`,
          mediaType: "application/pdf",
          sha256: first.sha256,
          target: { id: issue.id, type: "issue" },
        }),
      )
      expect(retry.id).toBe(first.detail.id)
      for (const detail of [first.detail, retry]) {
        if (appUrl === "https://cinzel.example/") {
          expect(detail.chunkUrlTemplate).toBe(
            `https://cinzel.example/attachments/${detail.id}/chunks/{index}`,
          )
        } else {
          expect(detail).not.toHaveProperty("chunkUrlTemplate")
        }
      }
      const got = structured(
        await callTool(tool("get_attachment"), ctx, {
          attachmentId: String(first.detail.id),
        }),
      )
      expect(got).not.toHaveProperty("chunkUrlTemplate")
    },
  )

  test("round-trips a multi-block file through the tools and verifies the sha256", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Attachment target",
    })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const { blocks, detail, sha256 } = await begun(ctx, {
      id: issue.id,
      type: "issue",
    })
    expect(detail.status).toBe("uploading")
    expect(detail.chunkCount).toBe(2)
    expect(detail.receivedChunkIndexes).toEqual([])

    for (let index = 0; index < 2; index += 1) {
      const put = await callTool(tool("put_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        dataBase64: b64(blocks[index]),
        index,
      })
      expect(errorOfGuard(put)).toBeNull()
    }

    const done = await callTool(tool("complete_attachment"), ctx, {
      attachmentId: String(detail.id),
    })
    const ready = structured(done)
    expect(ready.status).toBe("ready")

    const got = await callTool(tool("get_attachment"), ctx, {
      attachmentId: String(detail.id),
    })
    const meta = structured(got)
    expect(meta.sha256).toBe(sha256)
    expect(meta.byteSize).toBe(blocks[0].length + blocks[1].length)
    expect(meta.filename).toBe("relatorio.pdf")

    const list = await callTool(tool("list_attachments"), ctx, {
      target: { id: issue.id, type: "issue" },
    })
    const page = structured(list)
    expect(page.items).toHaveLength(1)
    expect((page.items as Array<Record<string, unknown>>)[0].id).toBe(detail.id)
    expect(page.nextCursor).toBeNull()

    for (let index = 0; index < 2; index += 1) {
      const read = await callTool(tool("read_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        index,
      })
      const block = structured(read)
      expect(block.attachmentId).toBe(detail.id)
      expect(block.index).toBe(index)
      expect(Array.from(fromB64(String(block.dataBase64)))).toEqual(
        Array.from(blocks[index]),
      )
    }
  })

  test("idempotent begin returns the same upload once; a divergent retry conflicts", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Idempotency target",
    })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const first = await begun(ctx, { id: issue.id, type: "issue" })
    const again = await callTool(tool("begin_attachment"), ctx, {
      byteSize: 196613,
      filename: "relatorio.pdf",
      idempotencyKey: `mcp-${issue.id.slice(0, 8)}-relatorio.pdf`,
      mediaType: "application/pdf",
      sha256: first.sha256,
      target: { id: issue.id, type: "issue" },
    })
    expect(structured(again).id).toBe(first.detail.id)

    const divergent = await callTool(tool("begin_attachment"), ctx, {
      byteSize: 2,
      filename: "relatorio.pdf",
      idempotencyKey: `mcp-${issue.id.slice(0, 8)}-relatorio.pdf`,
      mediaType: "application/pdf",
      sha256: first.sha256,
      target: { id: issue.id, type: "issue" },
    })
    expect(errorOf(divergent)).toEqual({
      code: "CONFLICT",
      key: "errors.common.conflict",
    })
    const after = await counts(setup.db, setup.workspaceId)
    expect(after.attachments).toBe(1)
  })

  test("strict inputs refuse unknown keys, bad hashes, oversized sizes and foreign targets before any write", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Strict input target",
    })
    const baseline = await counts(setup.db, setup.workspaceId)
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const sha = hashOf(new Uint8Array([9]))
    const valid = {
      byteSize: 1,
      filename: "a.bin",
      mediaType: "application/octet-stream",
      sha256: sha,
      target: { id: issue.id, type: "issue" as const },
    }
    const badBegin: unknown[] = [
      { ...valid, extra: true },
      { ...valid, sha256: sha.slice(0, 63) },
      { ...valid, sha256: `${sha}0` },
      { ...valid, byteSize: ATTACHMENT_MAX_BYTES + 1 },
      { ...valid, byteSize: 0 },
      { ...valid, filename: "x".repeat(256) },
      { ...valid, mediaType: "text/html; event=1" },
      { ...valid, target: { id: issue.id, type: "milestone" } },
      { ...valid, idempotencyKey: "x".repeat(201) },
    ]
    for (const input of badBegin) {
      const result = await callTool(tool("begin_attachment"), ctx, input)
      expect(errorOf(result), JSON.stringify(input)).toEqual({
        code: "VALIDATION",
        key: "errors.common.unknown",
      })
    }
    const after = await counts(setup.db, setup.workspaceId)
    // The issue creation's own events remain; nothing else landed.
    expect(after).toEqual({
      attachments: 0,
      chunks: 0,
      events: baseline.events,
    })

    // put chunk: the block size is canonical per index; a too-long base64 or
    // non-canonical payload is a validation refusal with zero writes.
    const { detail } = await begun(ctx, { id: issue.id, type: "issue" })
    const oversized = "A".repeat(ATTACHMENT_BASE64_MAX + 1)
    const badPut: unknown[] = [
      { attachmentId: String(detail.id), dataBase64: oversized, index: 0 },
      { attachmentId: String(detail.id), dataBase64: "QUJD RA==", index: 0 },
      {
        attachmentId: String(detail.id),
        dataBase64: b64(new Uint8Array(3)),
        index: 1,
      },
      {
        attachmentId: String(detail.id),
        dataBase64: b64(new Uint8Array(ATTACHMENT_CHUNK_BYTES)),
        index: -1,
      },
      {
        attachmentId: String(detail.id),
        dataBase64: b64(new Uint8Array(ATTACHMENT_CHUNK_BYTES)),
      },
    ]
    for (const input of badPut) {
      const result = await callTool(tool("put_attachment_chunk"), ctx, input)
      expect(errorOf(result), JSON.stringify(input)).toEqual({
        code: "VALIDATION",
        key: "errors.common.unknown",
      })
    }
    const afterPut = await counts(setup.db, setup.workspaceId)
    expect(afterPut.chunks).toBe(0)
    expect(afterPut.events).toBe(baseline.events)
    expect(afterPut.attachments).toBe(1)
  })

  test("completing an incomplete upload conflicts; a ready one is returned, not duplicated", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Incomplete target",
    })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const { blocks, detail } = await begun(ctx, { id: issue.id, type: "issue" })
    await callTool(tool("put_attachment_chunk"), ctx, {
      attachmentId: String(detail.id),
      dataBase64: b64(blocks[0]),
      index: 0,
    })
    const premature = await callTool(tool("complete_attachment"), ctx, {
      attachmentId: String(detail.id),
    })
    expect(errorOf(premature)).toEqual({
      code: "CONFLICT",
      key: "errors.common.conflict",
    })
    await callTool(tool("put_attachment_chunk"), ctx, {
      attachmentId: String(detail.id),
      dataBase64: b64(blocks[1]),
      index: 1,
    })
    const done = await callTool(tool("complete_attachment"), ctx, {
      attachmentId: String(detail.id),
    })
    expect(structured(done).status).toBe("ready")
    const again = await callTool(tool("complete_attachment"), ctx, {
      attachmentId: String(detail.id),
    })
    expect(structured(again).id).toBe(detail.id)
    expect(structured(again).status).toBe("ready")
    const after = await counts(setup.db, setup.workspaceId)
    expect(after.attachments).toBe(1)
  })

  test("a pending upload is invisible to another user and unreadable by everyone", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Pending target",
    })
    // The creator (the owner user, full scopes) starts the upload.
    const creator = { actor: setup.ownerFull, db: setup.db }
    const { detail } = await begun(creator, { id: issue.id, type: "issue" })

    // A different user cannot even see the pending upload.
    const foreign = await callTool(
      tool("get_attachment"),
      { actor: setup.reader, db: setup.db },
      {
        attachmentId: String(detail.id),
      },
    )
    expect(errorOf(foreign)).toEqual({
      code: "FORBIDDEN",
      key: "errors.common.forbidden",
    })

    // The creator sees their own pending upload…
    const creatorGet = await callTool(tool("get_attachment"), creator, {
      attachmentId: String(detail.id),
    })
    expect(structured(creatorGet).status).toBe("uploading")

    // …but its bytes are unreadable by everyone, creator included.
    const creatorRead = await callTool(tool("read_attachment_chunk"), creator, {
      attachmentId: String(detail.id),
      index: 0,
    })
    expect(errorOf(creatorRead)).toEqual({
      code: "CONFLICT",
      key: "errors.common.conflict",
    })

    // Cancel removes the upload and frees the reservation; ready is refused.
    const cancelled = await callTool(
      tool("cancel_attachment_upload"),
      creator,
      {
        attachmentId: String(detail.id),
      },
    )
    expect(structured(cancelled).id).toBe(detail.id)
    const after = await counts(setup.db, setup.workspaceId)
    expect(after.attachments).toBe(0)
    expect(after.chunks).toBe(0)
  })

  test("cross-workspace ids are the same not-found as missing ones", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Cross target",
    })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const { detail } = await begun(ctx, { id: issue.id, type: "issue" })

    const otherOwner = await seedOwner(setup.db)
    const other = actorOf(otherOwner, FULL_SCOPES)
    const otherCtx = { actor: other, db: setup.db }

    const foreignBegin = await callTool(tool("begin_attachment"), otherCtx, {
      byteSize: 10,
      filename: "foreign.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(new Uint8Array(10)),
      target: { id: issue.id, type: "issue" },
    })
    expect(errorOf(foreignBegin)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
    const foreignGet = await callTool(tool("get_attachment"), otherCtx, {
      attachmentId: String(detail.id),
    })
    expect(errorOf(foreignGet).code).toBe("NOT_FOUND")
    const foreignList = await callTool(tool("list_attachments"), otherCtx, {
      target: { id: issue.id, type: "issue" },
    })
    expect(errorOf(foreignList).code).toBe("NOT_FOUND")
  })

  test("a trashed target is refused as not-found for begin and list", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Trashed target",
    })
    await deleteIssue(setup.db, { actor: setup.owner.actor, issueId: issue.id })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    const begin = await callTool(tool("begin_attachment"), ctx, {
      byteSize: 10,
      filename: "trash.bin",
      mediaType: "application/octet-stream",
      sha256: hashOf(new Uint8Array(10)),
      target: { id: issue.id, type: "issue" },
    })
    expect(errorOf(begin)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
    const list = await callTool(tool("list_attachments"), ctx, {
      target: { id: issue.id, type: "issue" },
    })
    expect(errorOf(list)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
  })

  test("every target type round-trips through the generic tools", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "All types issue",
    })
    const project = await createProject(setup.db, {
      actor: setup.owner.actor,
      name: "All types project",
      primaryTeamId: setup.teamId,
    })
    const initiative = await createInitiative(setup.db, {
      actor: setup.owner.actor,
      name: "All types initiative",
    })
    const artifact = await createArtifact(setup.db, setup.owner.actor, {
      kind: "doc",
      title: "All types artifact",
    })
    const ctx = { actor: setup.ownerFull, db: setup.db }
    for (const target of [
      { id: issue.id, type: "issue" as const },
      { id: project.id, type: "project" as const },
      { id: initiative.id, type: "initiative" as const },
      { id: artifact.id, type: "artifact" as const },
    ]) {
      const { blocks, detail } = await begun(
        ctx,
        target,
        `target-${target.type}.bin`,
      )
      await callTool(tool("put_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        dataBase64: b64(blocks[0]),
        index: 0,
      })
      await callTool(tool("put_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        dataBase64: b64(blocks[1]),
        index: 1,
      })
      const done = await callTool(tool("complete_attachment"), ctx, {
        attachmentId: String(detail.id),
      })
      expect(structured(done).status, target.type).toBe("ready")
    }
    const page = structured(
      await callTool(tool("list_attachments"), ctx, {
        limit: 10,
        target: { id: issue.id, type: "issue" },
      }),
    )
    expect(page.items).toHaveLength(1)
  })
})

describe("mcp attachment scope contract", () => {
  async function pendingUpload(
    setup: Awaited<ReturnType<typeof makeWorkspace>>,
  ) {
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Scope matrix target",
    })
    const upload = await begun(
      { actor: setup.ownerFull, db: setup.db },
      { id: issue.id, type: "issue" },
    )
    return {
      blocks: upload.blocks,
      detail: upload.detail,
      issue,
      sha256: upload.sha256,
    }
  }

  test("a write key on the target can upload but never read (write does not imply read)", async () => {
    const setup = await makeWorkspace()
    const { detail } = await pendingUpload(setup)
    const ctx = { actor: setup.writer, db: setup.db }

    // The writer may store a block on its own pending upload…
    const before = await counts(setup.db, setup.workspaceId)
    const put = await callTool(tool("put_attachment_chunk"), ctx, {
      attachmentId: String(detail.id),
      dataBase64: b64(new Uint8Array(ATTACHMENT_CHUNK_BYTES)),
      index: 0,
    })
    expect(put.isError).toBeFalsy()

    // …but cannot read metadata or blocks (no artifacts:read / issues:read).
    for (const item of [
      await callTool(tool("get_attachment"), ctx, {
        attachmentId: String(detail.id),
      }),
      await callTool(tool("read_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        index: 0,
      }),
    ]) {
      expect(errorOf(item)).toEqual({
        code: "FORBIDDEN",
        key: "errors.common.forbidden",
      })
    }
    const after = await counts(setup.db, setup.workspaceId)
    expect(after.events).toBe(before.events)
  })

  test("a read key on the target can read a ready file but never write", async () => {
    const setup = await makeWorkspace()
    const { blocks, issue, detail } = await pendingUpload(setup)
    // The full key finishes the upload with the declared bytes so the
    // reader has a ready file.
    const full = { actor: setup.ownerFull, db: setup.db }
    await callTool(tool("put_attachment_chunk"), full, {
      attachmentId: String(detail.id),
      dataBase64: b64(blocks[0]),
      index: 0,
    })
    await callTool(tool("put_attachment_chunk"), full, {
      attachmentId: String(detail.id),
      dataBase64: b64(blocks[1]),
      index: 1,
    })
    const done = await callTool(tool("complete_attachment"), full, {
      attachmentId: String(detail.id),
    })
    expect(structured(done).status).toBe("ready")

    const readerCtx = { actor: setup.reader, db: setup.db }
    const meta = await callTool(tool("get_attachment"), readerCtx, {
      attachmentId: String(detail.id),
    })
    expect(structured(meta).status).toBe("ready")
    const list = await callTool(tool("list_attachments"), readerCtx, {
      target: { id: issue.id, type: "issue" },
    })
    expect(structured(list).items).toHaveLength(1)

    const before = await counts(setup.db, setup.workspaceId)
    for (const item of [
      await callTool(tool("begin_attachment"), readerCtx, {
        byteSize: 10,
        filename: "reader.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(new Uint8Array(10)),
        target: { id: issue.id, type: "issue" },
      }),
      await callTool(tool("put_attachment_chunk"), readerCtx, {
        attachmentId: String(detail.id),
        dataBase64: b64(new Uint8Array(ATTACHMENT_CHUNK_BYTES)),
        index: 0,
      }),
      await callTool(tool("complete_attachment"), readerCtx, {
        attachmentId: String(detail.id),
      }),
      await callTool(tool("cancel_attachment_upload"), readerCtx, {
        attachmentId: String(detail.id),
      }),
    ]) {
      expect(errorOf(item)).toEqual({
        code: "FORBIDDEN",
        key: "errors.common.forbidden",
      })
    }
    const after = await counts(setup.db, setup.workspaceId)
    expect(after).toEqual(before)
  })

  test("a key with the wrong target's write scope is refused, with zero database delta", async () => {
    const setup = await makeWorkspace()
    const { issue, detail } = await pendingUpload(setup)
    const ctx = { actor: setup.wrongTarget, db: setup.db }
    const before = await counts(setup.db, setup.workspaceId)
    const results = [
      await callTool(tool("begin_attachment"), ctx, {
        byteSize: 10,
        filename: "wrong.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(new Uint8Array(10)),
        target: { id: issue.id, type: "issue" },
      }),
      await callTool(tool("put_attachment_chunk"), ctx, {
        attachmentId: String(detail.id),
        dataBase64: b64(new Uint8Array(ATTACHMENT_CHUNK_BYTES)),
        index: 0,
      }),
      await callTool(tool("complete_attachment"), ctx, {
        attachmentId: String(detail.id),
      }),
      await callTool(tool("cancel_attachment_upload"), ctx, {
        attachmentId: String(detail.id),
      }),
    ]
    for (const item of results) {
      expect(errorOf(item)).toEqual({
        code: "FORBIDDEN",
        key: "errors.common.forbidden",
      })
    }
    const after = await counts(setup.db, setup.workspaceId)
    expect(after).toEqual(before)
  })

  test("base-only and target-only keys are both refused", async () => {
    const setup = await makeWorkspace()
    const { issue, detail } = await pendingUpload(setup)
    const before = await counts(setup.db, setup.workspaceId)
    const results = [
      await callTool(
        tool("begin_attachment"),
        { actor: setup.baseOnly, db: setup.db },
        {
          byteSize: 10,
          filename: "base-only.bin",
          mediaType: "application/octet-stream",
          sha256: hashOf(new Uint8Array(10)),
          target: { id: issue.id, type: "issue" },
        },
      ),
      await callTool(
        tool("get_attachment"),
        { actor: setup.targetOnly, db: setup.db },
        {
          attachmentId: String(detail.id),
        },
      ),
    ]
    for (const item of results) {
      expect(errorOf(item)).toEqual({
        code: "FORBIDDEN",
        key: "errors.common.forbidden",
      })
    }
    const after = await counts(setup.db, setup.workspaceId)
    expect(after).toEqual(before)
  })

  test("a direct runTool call bypasses the catalog hiding and is still refused by run", async () => {
    const setup = await makeWorkspace()
    const { issue } = await pendingUpload(setup)
    const before = await counts(setup.db, setup.workspaceId)
    // `none` sees no attachment tools in tools/list, yet calling the tool
    // object directly must still refuse at run — the scope check is not the
    // catalog.
    expect(toolNamesForActor(setup.none)).not.toContain("begin_attachment")
    const result = await callTool(
      tool("begin_attachment"),
      { actor: setup.none, db: setup.db },
      {
        byteSize: 10,
        filename: "no-scope.bin",
        mediaType: "application/octet-stream",
        sha256: hashOf(new Uint8Array(10)),
        target: { id: issue.id, type: "issue" },
      },
    )
    expect(errorOf(result)).toEqual({
      code: "FORBIDDEN",
      key: "errors.common.forbidden",
    })
    const after = await counts(setup.db, setup.workspaceId)
    expect(after).toEqual(before)
  })

  test("a different member with full issue write scope can upload to the same target", async () => {
    const setup = await makeWorkspace()
    const issue = await createIssue(setup.db, {
      actor: setup.owner.actor,
      teamId: setup.teamId,
      title: "Shared target",
    })
    const ctx = { actor: setup.writerUser, db: setup.db }
    const { detail } = await begun(ctx, { id: issue.id, type: "issue" })
    expect(detail.status).toBe("uploading")
    // The owner's full key can see the member's pending upload? No — pending
    // is the creator's alone.
    const foreign = await callTool(
      tool("get_attachment"),
      { actor: setup.ownerFull, db: setup.db },
      {
        attachmentId: String(detail.id),
      },
    )
    expect(errorOf(foreign)).toEqual({
      code: "FORBIDDEN",
      key: "errors.common.forbidden",
    })
    const read = await callTool(
      tool("list_attachments"),
      { actor: setup.ownerFull, db: setup.db },
      {
        target: { id: issue.id, type: "issue" },
      },
    )
    // Pending uploads never appear in the list.
    expect(structured(read).items).toHaveLength(0)
  })
})

// Returns the error body when the result is an error, null when it succeeded.
function errorOfGuard(result: {
  content: Array<{ text?: string }>
  isError?: boolean
}): { code: string; key: string } | null {
  if (result.isError) {
    const body = JSON.parse(result.content[0]?.text ?? "{}") as {
      code?: string
      key?: string
    }
    return { code: String(body.code), key: String(body.key) }
  }
  return null
}
