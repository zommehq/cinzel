import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { ATTACHMENT_CHUNK_BYTES } from "@/lib/attachment-fields"
import { collectAttachmentBlobs } from "@/server/blob/gc"
import { MemoryBlob } from "@/server/blob/memory"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  putAttachmentChunk,
} from "@/server/commands/attachment"
import { createIssue } from "@/server/commands/issue"
import { attachmentBlobChunk, attachmentChunk } from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import {
  BACKFILL_PAGE_BYTES,
  BACKFILL_PAGE_SIZE,
  migrateAttachments,
} from "./attachments-to-blob"

vi.mock("@/server/blob/runtime", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getAttachmentBlob: () => null,
}))
async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issue = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Backfill",
  })
  const data = new Uint8Array([1, 2, 3])
  const row = await beginAttachment(db, owner.actor, {
    byteSize: data.length,
    filename: "a.bin",
    mediaType: "application/octet-stream",
    sha256: createHash("sha256").update(data).digest("hex"),
    target: { id: issue.id, type: "issue" },
  })
  await putAttachmentChunk(db, owner.actor, {
    attachmentId: row.id,
    index: 0,
    data,
  })
  return { db, owner, row, data, blob: new MemoryBlob() }
}
describe("attachments-to-blob", () => {
  test("dry-run não altera nada, copy confirma sem alterar db, flip é retomável e idempotente", async () => {
    const { db, row, data, blob } = await fixture()
    const before = await db.select().from(attachmentChunk)
    expect(await migrateAttachments(db, null, "--dry-run")).toEqual({
      chunks: 1,
      bytes: 3,
      copied: 0,
      overwritten: 0,
      flipped: 0,
    })
    expect(await blob.list({ prefix: "attachments/" })).toEqual({
      items: [],
      cursor: null,
    })
    expect(await migrateAttachments(db, blob, "--copy")).toEqual({
      chunks: 1,
      bytes: 3,
      copied: 1,
      overwritten: 0,
      flipped: 0,
    })
    expect((await blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(data)
    expect(await db.select().from(attachmentChunk)).toEqual(before)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
    expect(await migrateAttachments(db, blob, "--flip")).toEqual({
      chunks: 1,
      bytes: 3,
      copied: 0,
      overwritten: 0,
      flipped: 1,
    })
    expect(await db.select().from(attachmentChunk)).toHaveLength(0)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
    expect(await migrateAttachments(db, blob, "--flip")).toEqual({
      chunks: 0,
      bytes: 0,
      copied: 0,
      overwritten: 0,
      flipped: 0,
    })
  })
  test("flip sem objeto confirmado recusa e preserva bytes", async () => {
    const { db, blob } = await fixture()
    await expect(migrateAttachments(db, blob, "--flip")).rejects.toThrow(
      "ATTACHMENT_BLOB_VERIFY",
    )
    expect(await db.select().from(attachmentChunk)).toHaveLength(1)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  })
  test("flip recusa hash divergente; alteração entre confirmação e batch impede o flip", async () => {
    const { db, row, blob } = await fixture()
    await blob.put(`attachments/${row.id}/0`, new Uint8Array([9, 9, 9]), {
      ifNoneMatch: "*",
    })
    await expect(migrateAttachments(db, blob, "--flip")).rejects.toThrow(
      "ATTACHMENT_BLOB_VERIFY",
    )
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
    await blob.deleteMany([`attachments/${row.id}/0`])
    await migrateAttachments(db, blob, "--copy")
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(attachmentChunk)
        .set({ data: Buffer.from([4, 5, 6]) })
        .where(eq(attachmentChunk.attachmentId, row.id))
    })
    expect(await migrateAttachments(raced, blob, "--flip")).toMatchObject({
      flipped: 0,
    })
    expect((await db.select().from(attachmentChunk))[0].data).toEqual(
      Buffer.from([4, 5, 6]),
    )
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  })
})

test("backfill usa batch transacional do driver libSQL real, sem rede", async () => {
  const { createClient } = await import("@libsql/client")
  const { drizzle } = await import("drizzle-orm/libsql")
  const schema = await import("@/server/db/schema")
  const { loadMigrationSql } = await import("@/server/test/memory-db")
  const client = createClient({ url: "file::memory:" })
  try {
    await client.executeMultiple(loadMigrationSql())
    const db = drizzle(client, { schema })
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Async backfill",
    })
    const data = new Uint8Array([1, 2, 3])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: 3,
      filename: "async.bin",
      mediaType: "application/octet-stream",
      sha256: createHash("sha256").update(data).digest("hex"),
      target: { id: issue.id, type: "issue" },
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    })
    const blob = new MemoryBlob()
    await migrateAttachments(db, blob, "--copy")
    expect(await migrateAttachments(db, blob, "--flip")).toEqual({
      chunks: 1,
      bytes: 3,
      copied: 0,
      overwritten: 0,
      flipped: 1,
    })
    expect(await db.select().from(attachmentChunk)).toHaveLength(0)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
  } finally {
    client.close()
  }
})

// O sqld de produção recusa respostas acima de 10 MB (RESPONSE_TOO_LARGE):
// a página de 128 pedaços cheios (24 MiB) derrubou o primeiro --copy real.
test("uma página de pedaços cheios cabe na resposta do sqld", () => {
  expect(BACKFILL_PAGE_BYTES).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(BACKFILL_PAGE_SIZE).toBeGreaterThanOrEqual(1)
  expect(BACKFILL_PAGE_SIZE * ATTACHMENT_CHUNK_BYTES).toBeLessThanOrEqual(
    BACKFILL_PAGE_BYTES,
  )
})

test("copy e flip atravessam várias páginas e a segunda passada não faz nada", async () => {
  const { db, blob, data } = await fixture()
  const { attachment } = await import("@/server/db/schema")
  const original = await db.query.attachment.findFirst()
  if (!original) throw new Error("missing fixture")
  const ids = Array.from({ length: 130 }, () => crypto.randomUUID())
  await db.insert(attachment).values(ids.map((id) => ({ ...original, id })))
  await db.insert(attachmentChunk).values(
    ids.map((id) => ({
      attachmentId: id,
      index: 0,
      byteSize: 3,
      data: Buffer.from(data),
    })),
  )
  expect(await migrateAttachments(db, blob, "--copy")).toEqual({
    chunks: 131,
    bytes: 393,
    copied: 131,
    overwritten: 0,
    flipped: 0,
  })
  expect(await migrateAttachments(db, blob, "--flip")).toEqual({
    chunks: 131,
    bytes: 393,
    copied: 0,
    overwritten: 0,
    flipped: 131,
  })
  expect(await db.select().from(attachmentChunk)).toHaveLength(0)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(131)
  expect(await migrateAttachments(db, blob, "--flip")).toEqual({
    chunks: 0,
    bytes: 0,
    copied: 0,
    overwritten: 0,
    flipped: 0,
  })
})

test("pedaços do mesmo anexo cruzam a fronteira da página sem pular nem repetir", async () => {
  const { db, blob, row, data } = await fixture()
  const total = BACKFILL_PAGE_SIZE * 2 + 3
  await db.insert(attachmentChunk).values(
    Array.from({ length: total - 1 }, (_, i) => ({
      attachmentId: row.id,
      index: i + 1,
      byteSize: 3,
      data: Buffer.from(data),
    })),
  )
  expect((await migrateAttachments(db, blob, "--copy")).copied).toBe(total)
  expect((await migrateAttachments(db, blob, "--flip")).flipped).toBe(total)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(total)
})

const HOUR = 60 * 60 * 1000
const COPIED_AT = new Date("2026-11-01T00:00:00Z")

/** A finished upload: only the rows protect its object from the GC. */
async function readyFixture() {
  const result = await fixture()
  await completeAttachment(result.db, result.owner.actor, {
    attachmentId: result.row.id,
  })
  return result
}

test("GC não apaga o objeto do copy enquanto o chunk está no banco, e o flip passa dias depois", async () => {
  const { db, row, data } = await readyFixture()
  const blob = new MemoryBlob({ now: () => COPIED_AT })
  await migrateAttachments(db, blob, "--copy")
  expect(
    await collectAttachmentBlobs(db, blob, {
      now: new Date(COPIED_AT.getTime() + 25 * HOUR),
    }),
  ).toEqual({ scanned: 1, deleted: 0, pages: 1 })
  expect(await migrateAttachments(db, blob, "--flip")).toMatchObject({
    flipped: 1,
  })
  expect((await blob.get(`attachments/${row.id}/0`))?.bytes).toEqual(data)
})

test("flip que roda com o GC já decidido a apagar não perde o objeto", async () => {
  const { db, row, data } = await readyFixture()
  const blob = new MemoryBlob({ now: () => COPIED_AT })
  await migrateAttachments(db, blob, "--copy")
  const key = `attachments/${row.id}/0`
  // A real orphan makes the GC reach deleteMany in the same page.
  const orphan = "attachments/00000000-0000-0000-0000-000000000001/0"
  await blob.put(orphan, data, { ifNoneMatch: "*" })
  const remove = blob.deleteMany.bind(blob)
  const deletes: string[][] = []
  let flip: Awaited<ReturnType<typeof migrateAttachments>> | undefined
  blob.deleteMany = async (keys) => {
    deletes.push([...keys])
    // Inside the window: candidates are chosen, nothing is deleted yet.
    flip = await migrateAttachments(db, blob, "--flip")
    await remove(keys)
  }
  const result = await collectAttachmentBlobs(db, blob, {
    now: new Date(COPIED_AT.getTime() + 25 * HOUR),
  })
  expect(flip).toMatchObject({ flipped: 1 })
  expect((await blob.get(key))?.bytes).toEqual(data)
  expect(deletes).toEqual([[orphan]])
  expect(result.deleted).toBe(1)
  expect(await db.select().from(attachmentChunk)).toHaveLength(0)
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(1)
})

test("copy que reaproveita um órfão antigo confere os bytes e só então renova o LastModified", async () => {
  const { db, row, data } = await fixture()
  let clock = COPIED_AT
  const blob = new MemoryBlob({ now: () => clock })
  const key = `attachments/${row.id}/0`
  await blob.put(key, data, { ifNoneMatch: "*" })
  clock = new Date(COPIED_AT.getTime() + 48 * HOUR)
  const calls: string[] = []
  const put = blob.put.bind(blob)
  const get = blob.get.bind(blob)
  blob.put = async (...args) => {
    const outcome = await put(...args)
    calls.push(`put ${Object.keys(args[2]).join()} ${outcome}`)
    return outcome
  }
  blob.get = async (...args) => {
    calls.push("get")
    return get(...args)
  }
  expect(await migrateAttachments(db, blob, "--copy")).toMatchObject({
    copied: 1,
    overwritten: 0,
  })
  expect(calls).toEqual([
    "put ifNoneMatch exists",
    "get",
    "put ifMatch replaced",
    "get",
  ])
  expect(await blob.head(key)).toEqual({ size: 3, uploaded: clock })
  expect((await get(key))?.bytes).toEqual(data)
})

const OTHER = new Uint8Array([9, 9, 9])

/** A chunk still in the database whose key already holds other bytes. */
async function divergentFixture() {
  const result = await fixture()
  const key = `attachments/${result.row.id}/0`
  await result.blob.put(key, OTHER, { ifNoneMatch: "*" })
  return { ...result, key }
}

test("copy sobrescreve o objeto divergente com os bytes do banco, e o flip passa", async () => {
  const { db, blob, data, key } = await divergentFixture()
  const lines = await migrateAttachments(db, blob, "--copy")
  expect(lines).toEqual({
    chunks: 1,
    bytes: 3,
    copied: 1,
    overwritten: 1,
    flipped: 0,
  })
  expect((await blob.get(key))?.bytes).toEqual(data)
  expect(await db.select().from(attachmentChunk)).toHaveLength(1)
  expect(await migrateAttachments(db, blob, "--copy")).toMatchObject({
    copied: 1,
    overwritten: 0,
  })
  expect(await migrateAttachments(db, blob, "--flip")).toMatchObject({
    flipped: 1,
    overwritten: 0,
  })
})

/** Makes another writer replace the object right after each of the first reads. */
function interlope(blob: MemoryBlob, times: number) {
  const put = blob.put.bind(blob)
  const get = blob.get.bind(blob)
  const state = { reads: 0, attempts: [] as string[], last: OTHER }
  blob.get = async (key) => {
    const object = await get(key)
    if (object && state.reads < times) {
      state.reads++
      state.last = new Uint8Array([state.reads, 0, 0])
      await put(key, state.last, { ifMatch: object.etag })
    }
    return object
  }
  blob.put = async (...args) => {
    const outcome = await put(...args)
    if (args[2].ifMatch !== undefined) state.attempts.push(outcome)
    return outcome
  }
  return { state, get }
}

test.each([1, 3])(
  "copy relê depois de %i 412 e então sobrescreve com os bytes do banco",
  async (refusals) => {
    const { db, blob, data, key } = await divergentFixture()
    const { state, get } = interlope(blob, refusals)
    expect(await migrateAttachments(db, blob, "--copy")).toMatchObject({
      copied: 1,
      overwritten: 1,
    })
    expect(state.attempts).toEqual([
      ...Array.from({ length: refusals }, () => "changed"),
      "replaced",
    ])
    expect((await get(key))?.bytes).toEqual(data)
  },
)

test("copy desiste com erro fixo depois de 3 novas tentativas, sem sobrescrever às cegas", async () => {
  const { db, blob, key } = await divergentFixture()
  const { state, get } = interlope(blob, 99)
  await expect(migrateAttachments(db, blob, "--copy")).rejects.toThrow(
    /^ATTACHMENT_BLOB_VERIFY$/,
  )
  expect(state.attempts).toEqual(["changed", "changed", "changed", "changed"])
  expect((await get(key))?.bytes).toEqual(state.last)
})

test.each(["cancelado", "referenciado", "alterado"] as const)(
  "copy não sobrescreve quando o pedaço, depois do GET, foi %s",
  async (change) => {
    const { db, owner, row, blob, key } = await divergentFixture()
    const get = blob.get.bind(blob)
    let fired = false
    blob.get = async (...args) => {
      const object = await get(...args)
      if (!fired) {
        fired = true
        if (change === "cancelado")
          await cancelAttachmentUpload(db, owner.actor, {
            attachmentId: row.id,
          })
        else if (change === "referenciado")
          // Breaks the one-table invariant on purpose.
          await db.insert(attachmentBlobChunk).values({
            attachmentId: row.id,
            chunkIndex: 0,
            byteSize: 3,
            createdAt: new Date(),
          })
        else
          await db
            .update(attachmentChunk)
            .set({ data: Buffer.from([4, 5, 6]) })
            .where(eq(attachmentChunk.attachmentId, row.id))
      }
      return object
    }
    const put = vi.spyOn(blob, "put")
    await expect(migrateAttachments(db, blob, "--copy")).rejects.toThrow(
      /^ATTACHMENT_BLOB_VERIFY$/,
    )
    expect(put.mock.calls.map((call) => call[2])).toEqual([
      { ifNoneMatch: "*" },
    ])
    expect((await get(key))?.bytes).toEqual(OTHER)
  },
)

test("copy recria o objeto que some depois do PUT condicional, sem contar como sobrescrito", async () => {
  const { db, blob, data, key } = await divergentFixture()
  const put = blob.put.bind(blob)
  const get = blob.get.bind(blob)
  blob.put = async (...args) => {
    if (args[2].ifMatch !== undefined) await blob.deleteMany([key])
    return put(...args)
  }
  expect(await migrateAttachments(db, blob, "--copy")).toMatchObject({
    copied: 1,
    overwritten: 0,
  })
  expect((await get(key))?.bytes).toEqual(data)
})

test("copy de objeto novo e flip não regravam o objeto", async () => {
  const { db, blob } = await fixture()
  const put = vi.spyOn(blob, "put")
  await migrateAttachments(db, blob, "--copy")
  await migrateAttachments(db, blob, "--flip")
  expect(put.mock.calls.map((call) => call[2])).toEqual([{ ifNoneMatch: "*" }])
})
