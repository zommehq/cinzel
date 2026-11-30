import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_WORKSPACE_BYTES,
  attachmentChunkCount,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import {
  collectAttachmentBlobs,
  expireAbandonedUploads,
} from "@/server/blob/gc"
import { MemoryBlob } from "@/server/blob/memory"
import {
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
  workspace,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  putAttachmentChunk,
  readAttachmentChunk,
} from "./attachment"
import {
  createIssue,
  deleteIssue,
  moveIssuesToTeam,
  restoreIssue,
} from "./issue"
import { createTeam } from "./workspace"

const state = vi.hoisted(() => ({ blob: null as MemoryBlob | null }))
vi.mock("@/server/blob/runtime", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAttachmentBlob: () => state.blob,
}))
afterEach(() => {
  state.blob = null
})
const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex")
async function setup() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issue = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Blob target",
  })
  return { db, owner, target: { id: issue.id, type: "issue" as const } }
}

describe("anexos em blob", () => {
  test("upload, retry igual, conflito diferente, leitura e referência exclusiva", async () => {
    state.blob = new MemoryBlob()
    const { db, owner, target } = await setup()
    const data = new Uint8Array([1, 2, 3])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: data.length,
      filename: "a.bin",
      mediaType: "application/octet-stream",
      sha256: digest(data),
      target,
    })
    const input = { attachmentId: row.id, index: 0, data }
    await Promise.all([
      putAttachmentChunk(db, owner.actor, input),
      putAttachmentChunk(db, owner.actor, input),
    ])
    await expect(
      putAttachmentChunk(db, owner.actor, {
        ...input,
        data: new Uint8Array([9, 8, 7]),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await db.select().from(attachmentChunk)).toHaveLength(0)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
    expect(
      await completeAttachment(db, owner.actor, { attachmentId: row.id }),
    ).toMatchObject({ status: "ready" })
    expect(
      await readAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 0,
      }),
    ).toEqual(data)
    await state.blob.deleteMany([`attachments/${row.id}/0`])
    await expect(
      readAttachmentChunk(db, owner.actor, { attachmentId: row.id, index: 0 }),
    ).rejects.toThrow("ATTACHMENT_BLOB_MISSING")
  })
  test("verificação e mapa combinam db e blob, incluindo último bloco menor", async () => {
    const { db, owner, target } = await setup()
    const data = new Uint8Array(ATTACHMENT_CHUNK_BYTES + 3).fill(7)
    const row = await beginAttachment(db, owner.actor, {
      byteSize: data.length,
      filename: "mixed.bin",
      mediaType: "application/octet-stream",
      sha256: digest(data),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data: data.slice(0, ATTACHMENT_CHUNK_BYTES),
    })
    state.blob = new MemoryBlob()
    const result = await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 1,
      data: data.slice(ATTACHMENT_CHUNK_BYTES),
    })
    expect(result.receivedChunkIndexes).toEqual([0, 1])
    expect(await db.select().from(attachmentChunk)).toHaveLength(1)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
    await completeAttachment(db, owner.actor, { attachmentId: row.id })
    expect(
      new Uint8Array(
        await readAttachmentChunk(db, owner.actor, {
          attachmentId: row.id,
          index: 0,
        }),
      ),
    ).toEqual(data.slice(0, ATTACHMENT_CHUNK_BYTES))
    expect(
      await readAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 1,
      }),
    ).toEqual(new Uint8Array([7, 7, 7]))
    await expect(
      putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 2,
        data: new Uint8Array([7]),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
  })
  test("GC preserva referência e upload recente, e recolhe cancelado somente após 24h", async () => {
    const start = new Date("2026-11-01T00:00:00Z")
    state.blob = new MemoryBlob({ now: () => start, pageSize: 1 })
    const { db, owner, target } = await setup()
    const data = new Uint8Array([1])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename: "gc.bin",
      mediaType: "application/octet-stream",
      sha256: digest(data),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    })
    await collectAttachmentBlobs(db, state.blob, {
      now: new Date(start.getTime() + 86400001),
    })
    expect((await state.blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(
      data,
    )
    await cancelAttachmentUpload(db, owner.actor, { attachmentId: row.id })
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
    await collectAttachmentBlobs(db, state.blob, {
      now: new Date(start.getTime() + 86400000),
    })
    expect((await state.blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(
      data,
    )
    await collectAttachmentBlobs(db, state.blob, {
      now: new Date(start.getTime() + 86400001),
    })
    expect(await state.blob.get(`attachments/${row.id}/0`)).toBeNull()
  })
})

test("retry do objeto sem referência compara bytes, e hash inválido não completa", async () => {
  state.blob = new MemoryBlob()
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1, 2, 3])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 3,
    filename: "retry.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  await state.blob.put(`attachments/${row.id}/0`, new Uint8Array([9, 8, 7]), {
    ifNoneMatch: "*",
  })
  const put = vi.spyOn(state.blob, "put")
  await expect(
    putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  // Divergent bytes are refused without ever being overwritten.
  expect(put.mock.calls.map((call) => call[2])).toEqual([{ ifNoneMatch: "*" }])
  expect((await state.blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(
    new Uint8Array([9, 8, 7]),
  )
  put.mockRestore()
  await state.blob.deleteMany([`attachments/${row.id}/0`])
  const wrong = new Uint8Array([3, 2, 1])
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: row.id,
    index: 0,
    data: wrong,
  })
  await expect(
    completeAttachment(db, owner.actor, { attachmentId: row.id }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
})

test("dois providers intercalados nunca gravam a mesma posição nas duas tabelas", async () => {
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 1,
    filename: "race.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  const memory = new MemoryBlob()
  const originalPut = memory.put.bind(memory)
  memory.put = async (...args) => {
    const result = await originalPut(...args)
    state.blob = null
    try {
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 0,
        data: new Uint8Array([2]),
      })
    } finally {
      state.blob = memory
    }
    return result
  }
  state.blob = memory
  await expect(
    putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(await db.select().from(attachmentChunk)).toHaveLength(1)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
})

test("trash não apaga bytes restauráveis; CASCADE do workspace seguido de GC recolhe", async () => {
  const old = new Date("2026-10-01T00:00:00Z")
  state.blob = new MemoryBlob({ now: () => old })
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 1,
    filename: "lifetime.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: row.id,
    index: 0,
    data,
  })
  await completeAttachment(db, owner.actor, { attachmentId: row.id })
  await deleteIssue(db, { actor: owner.actor, issueId: target.id })
  await expect(
    readAttachmentChunk(db, owner.actor, { attachmentId: row.id, index: 0 }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(
    (
      await collectAttachmentBlobs(db, state.blob, {
        now: new Date("2026-11-01"),
      })
    ).deleted,
  ).toBe(0)
  await restoreIssue(db, { actor: owner.actor, issueId: target.id })
  expect(
    await readAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
    }),
  ).toEqual(data)
  const team = await createTeam(db, {
    actor: owner.actor,
    key: "BLB",
    name: "Blob destination",
  })
  await moveIssuesToTeam(db, {
    actor: owner.actor,
    issueIds: [target.id],
    teamId: team.id,
  })
  expect(
    await readAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
    }),
  ).toEqual(data)
  const outsider = await seedOwner(db)
  const get = vi.spyOn(state.blob, "get")
  get.mockClear()
  await expect(
    readAttachmentChunk(db, outsider.actor, { attachmentId: row.id, index: 0 }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(get).not.toHaveBeenCalled()
  // A workspace without append-only activity can be deleted at SQL level.
  // The application's audit trigger otherwise refuses workspace deletion;
  // this fixture exercises the FK cascade without disabling that trigger.
  const workspaceId = crypto.randomUUID()
  const attachmentId = crypto.randomUUID()
  await db.insert(workspace).values({
    id: workspaceId,
    name: "Cascade fixture",
    createdAt: old,
    updatedAt: old,
  })
  await db.insert(attachment).values({ ...row, id: attachmentId, workspaceId })
  await db
    .insert(attachmentBlobChunk)
    .values({ attachmentId, chunkIndex: 0, byteSize: 1, createdAt: old })
  await state.blob.put(`attachments/${attachmentId}/0`, data, {
    ifNoneMatch: "*",
  })
  await db.delete(workspace).where(eq(workspace.id, workspaceId))
  expect(
    await db
      .select()
      .from(attachmentBlobChunk)
      .where(eq(attachmentBlobChunk.attachmentId, attachmentId)),
  ).toHaveLength(0)
  expect(
    (
      await collectAttachmentBlobs(db, state.blob, {
        now: new Date("2026-11-01"),
      })
    ).deleted,
  ).toBe(1)
  expect((await state.blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(data)
})

test("objeto sem linha de um upload em andamento fica até o cancelamento, mesmo antigo", async () => {
  const start = new Date("2026-10-01")
  state.blob = new MemoryBlob({ now: () => start })
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 1,
    filename: "orphan.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  const blob = state.blob
  const put = blob.put.bind(blob)
  blob.put = async (...args) => {
    const result = await put(...args)
    expect(
      (await collectAttachmentBlobs(db, blob, { now: start })).deleted,
    ).toBe(0)
    await deleteIssue(db, { actor: owner.actor, issueId: target.id })
    return result
  }
  await expect(
    putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  expect((await blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(data)
  const later = new Date(start.getTime() + 86400001)
  expect((await collectAttachmentBlobs(db, blob, { now: later })).deleted).toBe(
    0,
  )
  await restoreIssue(db, { actor: owner.actor, issueId: target.id })
  await cancelAttachmentUpload(db, owner.actor, { attachmentId: row.id })
  expect((await collectAttachmentBlobs(db, blob, { now: later })).deleted).toBe(
    1,
  )
})

test("64 MiB verificados por páginas de 16, cota exata inclui anexos db e blob", async () => {
  const queries: string[] = []
  const db = createMemoryDb({
    onQuery: (q) => {
      if (q.startsWith("select") && q.includes("attachment_chunk"))
        queries.push(q)
    },
  })
  const owner = await seedOwner(db)
  const issue = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Quota",
  })
  const target = { id: issue.id, type: "issue" as const }
  const base = {
    byteSize: ATTACHMENT_MAX_BYTES,
    filename: "64.bin",
    mediaType: "application/octet-stream",
    sha256: "08fc7f5f33ae0938ae102cce12411f3cb1771056331da72a62fddaeedfa633cb",
    target,
  }
  // One database chunk then all remaining positions in blob: a mixed 64 MiB file.
  const row = await beginAttachment(db, owner.actor, base)
  const full = new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(7)
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: row.id,
    index: 0,
    data: full,
  })
  state.blob = new MemoryBlob()
  const count = attachmentChunkCount(base.byteSize)
  for (let index = 1; index < count; index++)
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index,
      data:
        index === count - 1
          ? new Uint8Array(attachmentChunkSize(base.byteSize, index)).fill(7)
          : full,
    })
  await expect(
    putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: count,
      data: new Uint8Array([7]),
    }),
  ).rejects.toMatchObject({ code: "VALIDATION" })
  const before = queries.length
  await completeAttachment(db, owner.actor, { attachmentId: row.id })
  expect(queries.length - before).toBe(1 + Math.ceil(count / 16))
  for (let i = 1; i < ATTACHMENT_WORKSPACE_BYTES / ATTACHMENT_MAX_BYTES; i++)
    await beginAttachment(db, owner.actor, {
      ...base,
      filename: `reserved-${i}.bin`,
    })
  await expect(
    beginAttachment(db, owner.actor, { ...base, byteSize: 1 }),
  ).rejects.toMatchObject({ code: "VALIDATION" })
}, 30000)

test("destino db também recusa referência blob surgida entre leitura e insert", async () => {
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 1,
    filename: "db-race.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  let fired = false
  // The blob write lands after the command's reads and before its first
  // guarded batch: the claim inside the insert re-reads the exclusion there.
  const raced = beforeFirstBatch(db, async () => {
    fired = true
    state.blob = new MemoryBlob()
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data: new Uint8Array([2]),
    })
  })
  await expect(
    putAttachmentChunk(raced, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(fired).toBe(true)
  expect(await db.select().from(attachmentChunk)).toHaveLength(0)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
})

test("troca de workspace mantém a chave e os bytes, e revoga leitura no workspace antigo", async () => {
  const { createWorkspaceWithOwner } = await import("./workspace")
  const { previewTeamWorkspaceMove, moveTeamToWorkspace } = await import(
    "./team-workspace-move"
  )
  state.blob = new MemoryBlob()
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1, 2, 3])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 3,
    filename: "move.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: row.id,
    index: 0,
    data,
  })
  await completeAttachment(db, owner.actor, { attachmentId: row.id })
  const destination = await createWorkspaceWithOwner(db, {
    userId: owner.userId,
    workspaceName: "Destination",
    teamKey: "DST",
    teamName: "Destination",
  })
  const input = {
    userId: owner.userId,
    teamId: owner.teamId,
    targetWorkspaceId: destination.workspaceId,
  }
  const preview = await previewTeamWorkspaceMove(db, input)
  expect(preview.refusals).toHaveLength(0)
  await moveTeamToWorkspace(db, {
    ...input,
    expectedPreviewHash: preview.previewHash,
  })
  expect(
    await readAttachmentChunk(
      db,
      { ...owner.actor, workspaceId: destination.workspaceId },
      { attachmentId: row.id, index: 0 },
    ),
  ).toEqual(data)
  await expect(
    readAttachmentChunk(db, owner.actor, { attachmentId: row.id, index: 0 }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(
    (await state.blob.list({ prefix: "attachments/" })).items.map((x) => x.key),
  ).toEqual([`attachments/${row.id}/0`])
})

async function oldOrphan() {
  const uploadedAt = new Date("2026-10-01T00:00:00Z")
  const reusedAt = new Date("2026-10-03T00:00:00Z")
  const clock = { now: uploadedAt }
  const blob = new MemoryBlob({ now: () => clock.now })
  state.blob = blob
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1, 2, 3])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: 3,
    filename: "reuse.bin",
    mediaType: "application/octet-stream",
    sha256: digest(data),
    target,
  })
  const key = `attachments/${row.id}/0`
  await blob.put(key, data, { ifNoneMatch: "*" })
  clock.now = reusedAt
  return {
    blob,
    db,
    owner,
    target,
    key,
    reusedAt,
    input: { attachmentId: row.id, index: 0, data },
  }
}

test("upload que reaproveita um órfão antigo confere os bytes e renova o LastModified com If-Match", async () => {
  const { blob, db, owner, key, reusedAt, input } = await oldOrphan()
  const calls: string[] = []
  const put = blob.put.bind(blob)
  const get = blob.get.bind(blob)
  blob.put = async (...args) => {
    if (args[2].ifMatch !== undefined)
      expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
    const outcome = await put(...args)
    calls.push(`put ${Object.keys(args[2]).join()} ${outcome}`)
    return outcome
  }
  blob.get = async (...args) => {
    calls.push("get")
    return get(...args)
  }
  await putAttachmentChunk(db, owner.actor, input)
  expect(calls.slice(0, 3)).toEqual([
    "put ifNoneMatch exists",
    "get",
    "put ifMatch replaced",
  ])
  expect(await blob.head(key)).toEqual({ size: 3, uploaded: reusedAt })
  expect((await get(key))?.bytes).toEqual(input.data)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
})

test("órfão antigo reaproveitado por upload recusado volta a ter 24h de carência", async () => {
  const { blob, db, owner, target, key, reusedAt, input } = await oldOrphan()
  const get = blob.get.bind(blob)
  blob.get = async (...args) => {
    const object = await get(...args)
    await deleteIssue(db, { actor: owner.actor, issueId: target.id })
    return object
  }
  await expect(
    putAttachmentChunk(db, owner.actor, input),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  // Only the age protects it once the upload is cancelled.
  await restoreIssue(db, { actor: owner.actor, issueId: target.id })
  await cancelAttachmentUpload(db, owner.actor, {
    attachmentId: input.attachmentId,
  })
  const day = 24 * 60 * 60 * 1000
  expect(
    (
      await collectAttachmentBlobs(db, blob, {
        now: new Date(reusedAt.getTime() + day),
      })
    ).deleted,
  ).toBe(0)
  expect((await get(key))?.bytes).toEqual(input.data)
  expect(
    (
      await collectAttachmentBlobs(db, blob, {
        now: new Date(reusedAt.getTime() + day + 1),
      })
    ).deleted,
  ).toBe(1)
})

test("upload que reaproveita um órfão antigo durante o GC não perde o objeto", async () => {
  const { blob, db, owner, key, reusedAt, input } = await oldOrphan()
  // A real orphan makes the GC reach deleteMany in the same page.
  const orphan = "attachments/00000000-0000-0000-0000-000000000001/0"
  await blob.put(orphan, input.data, { ifNoneMatch: "*" })
  const remove = blob.deleteMany.bind(blob)
  let uploaded: Awaited<ReturnType<typeof putAttachmentChunk>> | undefined
  const deletes: string[][] = []
  blob.deleteMany = async (keys) => {
    deletes.push([...keys])
    // The upload runs after the last read of the GC and before the delete.
    uploaded = await putAttachmentChunk(db, owner.actor, input)
    await remove(keys)
  }
  await collectAttachmentBlobs(db, blob, {
    now: new Date(reusedAt.getTime() + 2 * 24 * 60 * 60 * 1000),
  })
  expect(uploaded?.receivedChunkIndexes).toEqual([0])
  expect(await blob.head(key)).not.toBeNull()
  expect((await blob.get(key))?.bytes).toEqual(input.data)
  expect(deletes).toEqual([[orphan]])
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
})

test("GC protege qualquer objeto de anexo em upload; pronto, cancelado e inexistente seguem as 24h", async () => {
  const old = new Date("2026-10-01T00:00:00Z")
  const blob = new MemoryBlob({ now: () => old })
  state.blob = blob
  const { db, owner, target } = await setup()
  const data = new Uint8Array([1])
  const begin = (filename: string) =>
    beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename,
      mediaType: "application/octet-stream",
      sha256: digest(data),
      target,
    })
  const uploading = await begin("uploading.bin")
  const ready = await begin("ready.bin")
  const cancelled = await begin("cancelled.bin")
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: ready.id,
    index: 0,
    data,
  })
  await completeAttachment(db, owner.actor, { attachmentId: ready.id })
  await cancelAttachmentUpload(db, owner.actor, { attachmentId: cancelled.id })
  const missing = "00000000-0000-0000-0000-000000000001"
  const strays = [
    `attachments/${uploading.id}/0`,
    `attachments/${uploading.id}/341`,
    `attachments/${ready.id}/1`,
    `attachments/${cancelled.id}/0`,
    `attachments/${missing}/0`,
  ]
  for (const key of strays) await blob.put(key, data, { ifNoneMatch: "*" })
  expect(
    await collectAttachmentBlobs(db, blob, { now: new Date("2027-10-01") }),
  ).toEqual({ scanned: 6, deleted: 3, pages: 1 })
  expect(
    (await blob.list({ prefix: "attachments/" })).items
      .map((item) => item.key)
      .sort(),
  ).toEqual([strays[0], strays[1], `attachments/${ready.id}/0`].sort())
})

test("re-PUT não sobrescreve bytes gravados entre o GET e o PUT", async () => {
  const { blob, db, owner, key, input } = await oldOrphan()
  // The old orphan holds the bytes of the late request (A); B sends the bytes
  // the sha256 declares.
  const late = new Uint8Array([7, 7, 7])
  await blob.deleteMany([key])
  await blob.put(key, late, { ifNoneMatch: "*" })
  const get = blob.get.bind(blob)
  let fired = false
  blob.get = async (...args) => {
    const object = await get(...args)
    if (!fired) {
      fired = true
      await blob.deleteMany([key])
      await putAttachmentChunk(db, owner.actor, input)
      await completeAttachment(db, owner.actor, {
        attachmentId: input.attachmentId,
      })
    }
    return object
  }
  await expect(
    putAttachmentChunk(db, owner.actor, { ...input, data: late }),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect((await get(key))?.bytes).toEqual(input.data)
  expect(
    await readAttachmentChunk(db, owner.actor, {
      attachmentId: input.attachmentId,
      index: 0,
    }),
  ).toEqual(input.data)
})

test.each([
  { refusals: 1, outcome: "stored" },
  { refusals: 3, outcome: "stored" },
  { refusals: 4, outcome: "conflict" },
])(
  "412 com os mesmos bytes relê e tenta de novo, no máximo 3 vezes ($refusals)",
  async ({ refusals, outcome }) => {
    const { blob, db, owner, input } = await oldOrphan()
    const put = blob.put.bind(blob)
    const get = blob.get.bind(blob)
    const calls: string[] = []
    let refused = 0
    blob.put = async (...args) => {
      if (args[2].ifMatch === undefined) return put(...args)
      calls.push("put")
      if (refused < refusals) {
        refused++
        return "changed"
      }
      return put(...args)
    }
    blob.get = async (...args) => {
      calls.push("get")
      return get(...args)
    }
    const upload = putAttachmentChunk(db, owner.actor, input)
    if (outcome === "stored") await upload
    else await expect(upload).rejects.toMatchObject({ code: "CONFLICT" })
    const attempts = Math.min(refusals + 1, 4)
    expect(calls.slice(0, attempts * 2)).toEqual(
      Array.from({ length: attempts }, () => ["get", "put"]).flat(),
    )
    expect(calls.filter((call) => call === "put")).toHaveLength(attempts)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(
      outcome === "stored" ? 1 : 0,
    )
  },
)

test("objeto que some depois do 412 é conflito, e o reenvio o recria", async () => {
  const { blob, db, owner, key, input } = await oldOrphan()
  const put = blob.put.bind(blob)
  blob.put = async (...args) => {
    if (args[2].ifMatch !== undefined) await blob.deleteMany([key])
    return put(...args)
  }
  await expect(
    putAttachmentChunk(db, owner.actor, input),
  ).rejects.toMatchObject({ code: "CONFLICT" })
  expect(await blob.get(key)).toBeNull()
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  await putAttachmentChunk(db, owner.actor, input)
  expect((await blob.get(key))?.bytes).toEqual(input.data)
})

const DAY_MS = 24 * 60 * 60 * 1000

describe("expiração de uploads abandonados (modo blob)", () => {
  async function rowTimes(db: ReturnType<typeof createMemoryDb>, id: string) {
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

  test("o put em blob renova o marcador da linha e o upload ativo sobrevive à expiração", async () => {
    const start = new Date("2026-11-01T00:00:00.000Z")
    const clock = { now: start }
    state.blob = new MemoryBlob({ now: () => clock.now })
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    try {
      const { db, owner, target } = await setup()
      const data = new Uint8Array([1, 2, 3])
      const row = await beginAttachment(db, owner.actor, {
        byteSize: 3,
        filename: "marcador-blob.bin",
        mediaType: "application/octet-stream",
        sha256: digest(data),
        target,
      })
      const writeAt = new Date(start.getTime() + 5 * 60 * 60 * 1000)
      vi.setSystemTime(writeAt)
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 0,
        data,
      })
      // Row marker and reference agree on the write instant.
      expect(await rowTimes(db, row.id)).toEqual({
        createdAt: start.getTime(),
        updatedAt: writeAt.getTime(),
      })
      const [ref] = await db
        .select({ createdAt: attachmentBlobChunk.createdAt })
        .from(attachmentBlobChunk)
      expect(ref.createdAt.getTime()).toBe(writeAt.getTime())
      // Creation is old, the write is recent: the upload is active and stays.
      expect(
        await expireAbandonedUploads(db, {
          now: new Date(start.getTime() + DAY_MS + 1),
        }),
      ).toEqual({ expired: 0 })
      expect((await state.blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(
        data,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  test("referências antigas do código pré-marcador protegem o upload pelo createdAt delas", async () => {
    const start = new Date("2026-11-01T00:00:00.000Z")
    const clock = { now: start }
    state.blob = new MemoryBlob({ now: () => clock.now })
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    try {
      const { db, owner, target } = await setup()
      const data = new Uint8Array([1, 2, 3])
      const row = await beginAttachment(db, owner.actor, {
        byteSize: 3,
        filename: "legado-blob.bin",
        mediaType: "application/octet-stream",
        sha256: digest(data),
        target,
      })
      const writeAt = new Date(start.getTime() + 23 * 60 * 60 * 1000)
      vi.setSystemTime(writeAt)
      clock.now = writeAt
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 0,
        data,
      })
      // The pre-marker build wrote the reference without touching the row:
      // only the reference's own createdAt can date that progress.
      await db
        .update(attachment)
        .set({ updatedAt: start })
        .where(eq(attachment.id, row.id))
      expect(
        await expireAbandonedUploads(db, {
          now: new Date(start.getTime() + DAY_MS + 1),
        }),
      ).toEqual({ expired: 0 })
      // Once the reference itself passes the grace, the row expires and the
      // object collector follows it.
      expect(
        await expireAbandonedUploads(db, {
          now: new Date(start.getTime() + 2 * DAY_MS),
        }),
      ).toEqual({ expired: 1 })
      expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
      expect(
        (
          await collectAttachmentBlobs(db, state.blob, {
            now: new Date(start.getTime() + 2 * DAY_MS),
          })
        ).deleted,
      ).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test("um complete entre a seleção e a exclusão deixa a linha pronta intacta", async () => {
    const start = new Date("2026-11-01T00:00:00.000Z")
    state.blob = new MemoryBlob({ now: () => start })
    vi.useFakeTimers({ now: start, toFake: ["Date"] })
    try {
      const { db, owner, target } = await setup()
      const data = new Uint8Array([1, 2, 3])
      const row = await beginAttachment(db, owner.actor, {
        byteSize: 3,
        filename: "completou.bin",
        mediaType: "application/octet-stream",
        sha256: digest(data),
        target,
      })
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 0,
        data,
      })
      const cronNow = new Date(start.getTime() + DAY_MS + 1)
      // The complete lands after the candidate was selected and before the
      // first guarded delete: the status re-check inside the delete stays out.
      const raced = beforeFirstBatch(db, async () => {
        vi.setSystemTime(cronNow)
        await completeAttachment(db, owner.actor, { attachmentId: row.id })
      })
      expect(await expireAbandonedUploads(raced, { now: cronNow })).toEqual({
        expired: 0,
      })
      expect((await rowTimes(db, row.id)).updatedAt).toBe(cronNow.getTime())
      expect(
        await readAttachmentChunk(db, owner.actor, {
          attachmentId: row.id,
          index: 0,
        }),
      ).toEqual(data)
    } finally {
      vi.useRealTimers()
    }
  })
})
