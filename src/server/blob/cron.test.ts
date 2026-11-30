import { createHash } from "node:crypto"
import { eq, sql } from "drizzle-orm"
import { afterEach, expect, test, vi } from "vitest"
import {
  ATTACHMENT_CHUNK_BYTES,
  attachmentChunkSize,
} from "@/lib/attachment-fields"
import {
  beginAttachment,
  completeAttachment,
  putAttachmentChunk,
} from "@/server/commands/attachment"
import { workspaceUsedBytes } from "@/server/commands/attachment-store"
import { createIssue } from "@/server/commands/issue"
import type { AppDatabase } from "@/server/commands/types"
import {
  activityEvent,
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import { handleAttachmentGcRequest } from "./cron"
import { collectAttachmentBlobs, expireAbandonedUploads } from "./gc"
import { MemoryBlob } from "./memory"
import { attachmentBlobKey } from "./runtime"

// `putAttachmentChunk` resolves the store through the runtime; tests that
// write in blob mode put their MemoryBlob here (mirrors attachment-blob).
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

const env = {
  APP_URL: "http://localhost",
  BETTER_AUTH_SECRET: "fixture",
  ENV: "local",
}
test("cron GC exige header interno, recusa proxies e métodos, e retorna só contagens", async () => {
  const db = createMemoryDb()
  const blob = new MemoryBlob()
  const base = { db, blob, env }
  const url = "http://localhost/_internal/attachments/gc"
  expect(
    (
      await handleAttachmentGcRequest(
        new Request(url, { method: "POST" }),
        base,
      )
    ).status,
  ).toBe(404)
  for (const header of [
    "cf-connecting-ip",
    "forwarded",
    "x-forwarded-for",
    "x-real-ip",
  ]) {
    expect(
      (
        await handleAttachmentGcRequest(
          new Request(url, {
            method: "POST",
            headers: { "x-edger-internal": "true", [header]: "spoof" },
          }),
          base,
        )
      ).status,
    ).toBe(404)
  }
  expect(
    (
      await handleAttachmentGcRequest(
        new Request(url, { headers: { "x-edger-internal": "true" } }),
        base,
      )
    ).status,
  ).toBe(405)
  const response = await handleAttachmentGcRequest(
    new Request(url, {
      method: "POST",
      headers: { "x-edger-internal": "true" },
    }),
    base,
  )
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({
    scanned: 0,
    deleted: 0,
    pages: 1,
    expired: 0,
  })
  expect(response.headers.get("cache-control")).toBe("no-store")
  const fail = vi.spyOn(blob, "list").mockRejectedValue(new Error("secret"))
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const error = await handleAttachmentGcRequest(
      new Request(url, {
        method: "POST",
        headers: { "x-edger-internal": "true" },
      }),
      base,
    )
    expect(error.status).toBe(500)
    expect(await error.text()).toBe('{"status":"error"}')
    expect(warn).toHaveBeenCalledWith("cinzel attachment gc failed")
  } finally {
    fail.mockRestore()
    warn.mockRestore()
  }
})

test("GC pagina, limita execução e preserva chaves malformadas", async () => {
  const db = createMemoryDb()
  const date = new Date("2026-01-01")
  const blob = new MemoryBlob({ now: () => date, pageSize: 1 })
  const first = attachmentBlobKey("00000000-0000-0000-0000-000000000001", 0)
  const second = attachmentBlobKey("00000000-0000-0000-0000-000000000002", 0)
  for (const key of [first, second, "attachments/malformed/0"])
    await blob.put(key, new Uint8Array([1]), { ifNoneMatch: "*" })
  expect(
    await collectAttachmentBlobs(db, blob, {
      now: new Date("2026-02-01"),
      pageLimit: 1,
    }),
  ).toEqual({ pages: 1, scanned: 1, deleted: 1 })
  expect(await blob.get(first)).toBeNull()
  expect(await blob.get(second)).not.toBeNull()
  expect(
    await collectAttachmentBlobs(db, blob, { now: new Date("2026-02-01") }),
  ).toEqual({ pages: 2, scanned: 2, deleted: 1 })
  expect(await blob.get("attachments/malformed/0")).not.toBeNull()
  for (const [id, index] of [
    ["../secret", 0],
    ["00000000-0000-0000-0000-000000000001", -1],
    ["00000000-0000-0000-0000-000000000001", 342],
  ] as const)
    expect(() => attachmentBlobKey(id, index)).toThrow("BLOB_KEY")
})

test.each(["attachment_blob_chunk", "attachment_chunk"] as const)(
  "GC confere de novo as duas tabelas antes de cada deleteMany, em lotes de até 100 (%s)",
  async (table) => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "GC recheck",
    })
    const seeded = await beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename: "late.bin",
      mediaType: "application/octet-stream",
      sha256: "0".repeat(64),
      target: { id: issue.id, type: "issue" },
    })
    const original = await db.query.attachment.findFirst()
    if (!original || original.id !== seeded.id) throw new Error("fixture")
    // Sorts after every orphan, so it lands in the second batch. It is `ready`
    // so that only the rows protect it. No app path writes a row for a ready
    // attachment: this pins the second read itself.
    const id = "ffffffff-ffff-4fff-bfff-ffffffffffff"
    await db.insert(attachment).values({ ...original, id, status: "ready" })
    const blob = new MemoryBlob({ now: () => new Date("2026-01-01") })
    const orphans = Array.from({ length: 101 }, (_, i) =>
      attachmentBlobKey(
        `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
        0,
      ),
    )
    const late = attachmentBlobKey(id, 0)
    for (const key of [...orphans, late])
      await blob.put(key, new Uint8Array([1]), { ifNoneMatch: "*" })
    const remove = blob.deleteMany.bind(blob)
    const deletes: string[][] = []
    blob.deleteMany = async (keys) => {
      deletes.push([...keys])
      // A reference appears after the candidates were chosen.
      if (deletes.length === 1) {
        if (table === "attachment_blob_chunk")
          await db.insert(attachmentBlobChunk).values({
            attachmentId: id,
            chunkIndex: 0,
            byteSize: 1,
            createdAt: new Date(),
          })
        else
          await db.insert(attachmentChunk).values({
            attachmentId: id,
            index: 0,
            byteSize: 1,
            data: Buffer.from([1]),
          })
      }
      await remove(keys)
    }
    queries.length = 0
    const result = await collectAttachmentBlobs(db, blob, {
      now: new Date("2026-02-01"),
    })
    expect(await blob.get(late)).not.toBeNull()
    expect(deletes.map((keys) => keys.length)).toEqual([100, 1])
    expect(deletes.flat().sort()).toEqual([...orphans].sort())
    expect(result).toEqual({ scanned: 102, deleted: 101, pages: 1 })
    // Every reference read covers both chunk tables and the attachment state in
    // one statement.
    const reads = queries.filter(
      (query) =>
        query.startsWith("select") && /attachment_\w*chunk/.test(query),
    )
    expect(reads.length).toBeGreaterThan(0)
    for (const query of reads) {
      expect(query).toContain('"attachment_blob_chunk"')
      expect(query).toContain('"attachment_chunk"')
      expect(query).toContain('from "attachment" where')
    }
  },
)

const DAY = 24 * 60 * 60 * 1000

async function gcPost(base: {
  db: AppDatabase
  blob: MemoryBlob | null
  now: Date
}) {
  const response = await handleAttachmentGcRequest(
    new Request("http://localhost/_internal/attachments/gc", {
      method: "POST",
      headers: { "x-edger-internal": "true" },
    }),
    { ...base, env },
  )
  return { status: response.status, body: await response.json() }
}

async function eventCount(db: AppDatabase, workspaceId: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(activityEvent)
    .where(eq(activityEvent.workspaceId, workspaceId))
  return row.n
}

test("cron expira upload abandonado no modo só banco, libera a cota e não fabrica evento", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  try {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Expira db",
    })
    const target = { id: issue.id, type: "issue" as const }
    const data = new Uint8Array([1])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename: "abandonado.bin",
      mediaType: "application/octet-stream",
      sha256: "0".repeat(64),
      target,
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    })
    expect(await workspaceUsedBytes(db, owner.workspaceId)).toBe(1)
    const eventsBefore = await eventCount(db, owner.workspaceId)
    const result = await gcPost({
      db,
      blob: null,
      now: new Date(start.getTime() + DAY + 1),
    })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      scanned: 0,
      deleted: 0,
      pages: 0,
      expired: 1,
    })
    expect(await db.select().from(attachment)).toHaveLength(0)
    expect(await db.select().from(attachmentChunk)).toHaveLength(0)
    expect(await workspaceUsedBytes(db, owner.workspaceId)).toBe(0)
    // The system removed the upload: no audit event was fabricated for anyone.
    expect(await eventCount(db, owner.workspaceId)).toBe(eventsBefore)
    // A second round converges: nothing left to expire.
    expect(
      (
        await gcPost({
          db,
          blob: null,
          now: new Date(start.getTime() + 2 * DAY),
        })
      ).body.expired,
    ).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test("a mesma rodada expira o upload e recolhe os objetos que a expiração liberou", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  try {
    const blob = new MemoryBlob({ now: () => start })
    state.blob = blob
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Expira blob",
    })
    const data = new Uint8Array([1])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename: "abandonado.bin",
      mediaType: "application/octet-stream",
      sha256: "0".repeat(64),
      target: { id: issue.id, type: "issue" },
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    })
    const result = await gcPost({
      db,
      blob,
      now: new Date(start.getTime() + DAY + 1),
    })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      scanned: 1,
      deleted: 1,
      pages: 1,
      expired: 1,
    })
    expect(await blob.get(attachmentBlobKey(row.id, 0))).toBeNull()
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
  } finally {
    vi.useRealTimers()
  }
})

test("o cron preserva uploads prontos, ativos e no limite exato das 24h", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  try {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Preserva",
    })
    const target = { id: issue.id, type: "issue" as const }
    const data = new Uint8Array([1])
    const begin = (filename: string) =>
      beginAttachment(db, owner.actor, {
        byteSize: 1,
        filename,
        mediaType: "application/octet-stream",
        sha256: digest(data),
        target,
      })
    const boundary = await begin("limite.bin") // created exactly at the cutoff
    const stale = await begin("parado.bin")
    const active = await begin("ativo.bin")
    vi.setSystemTime(new Date(start.getTime() + 23 * 60 * 60 * 1000))
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: active.id,
      index: 0,
      data,
    })
    const ready = await begin("pronto.bin")
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: ready.id,
      index: 0,
      data,
    })
    await completeAttachment(db, owner.actor, { attachmentId: ready.id })
    // At exactly 24h of inactivity nothing expires; one millisecond later the
    // two rows that sat at the cutoff go, while the 23h write and the ready
    // row stay.
    const atBoundary = await gcPost({
      db,
      blob: null,
      now: new Date(start.getTime() + DAY),
    })
    expect(atBoundary.body).toEqual({
      scanned: 0,
      deleted: 0,
      pages: 0,
      expired: 0,
    })
    const after = await gcPost({
      db,
      blob: null,
      now: new Date(start.getTime() + DAY + 1),
    })
    expect(after.body).toEqual({ scanned: 0, deleted: 0, pages: 0, expired: 2 })
    const ids = (await db.select({ id: attachment.id }).from(attachment)).map(
      (row) => row.id,
    )
    expect(ids).toEqual(expect.arrayContaining([active.id, ready.id]))
    expect(ids).not.toContain(stale.id)
    expect(ids).not.toContain(boundary.id)
    expect(
      await db
        .select()
        .from(attachmentChunk)
        .where(eq(attachmentChunk.attachmentId, active.id)),
    ).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

test("falha na limpeza do objeto após expirar deixa linha, referência e cota coerentes, e a rodada seguinte converge", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const blob = new MemoryBlob({ now: () => start })
    state.blob = blob
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Crash",
    })
    const data = new Uint8Array([1])
    const row = await beginAttachment(db, owner.actor, {
      byteSize: 1,
      filename: "quase.bin",
      mediaType: "application/octet-stream",
      sha256: "0".repeat(64),
      target: { id: issue.id, type: "issue" },
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data,
    })
    const failing = vi
      .spyOn(blob, "deleteMany")
      .mockRejectedValue(new Error("bucket down"))
    const crashed = await handleAttachmentGcRequest(
      new Request("http://localhost/_internal/attachments/gc", {
        method: "POST",
        headers: { "x-edger-internal": "true" },
      }),
      { db, blob, env, now: new Date(start.getTime() + DAY + 1) },
    )
    failing.mockRestore()
    expect(crashed.status).toBe(500)
    // Expiration itself committed: row, reference and quota are consistent,
    // and only the object outlives the failed round as a collectable orphan.
    expect(await db.select().from(attachment)).toHaveLength(0)
    expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
    expect(await workspaceUsedBytes(db, owner.workspaceId)).toBe(0)
    expect((await blob.get(attachmentBlobKey(row.id, 0)))?.bytes).toEqual(data)
    const retried = await gcPost({
      db,
      blob,
      now: new Date(start.getTime() + DAY + 2),
    })
    expect(retried.status).toBe(200)
    expect(retried.body).toEqual({
      scanned: 1,
      deleted: 1,
      pages: 1,
      expired: 0,
    })
    expect(await blob.get(attachmentBlobKey(row.id, 0))).toBeNull()
  } finally {
    warn.mockRestore()
    vi.useRealTimers()
  }
})

test("gravação efetiva entre a seleção e a exclusão salva o upload e preserva seus chunks", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  try {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Corrida",
    })
    const byteSize = ATTACHMENT_CHUNK_BYTES + 1
    const row = await beginAttachment(db, owner.actor, {
      byteSize,
      filename: "acordou.bin",
      mediaType: "application/octet-stream",
      sha256: "0".repeat(64),
      target: { id: issue.id, type: "issue" },
    })
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: row.id,
      index: 0,
      data: new Uint8Array(ATTACHMENT_CHUNK_BYTES).fill(1),
    })
    const cronNow = new Date(start.getTime() + DAY + 1)
    // The write lands after the candidate was selected and before the first
    // guarded delete batch opens: the delete re-validates age and stays out.
    const raced = beforeFirstBatch(db, async () => {
      vi.setSystemTime(cronNow)
      await putAttachmentChunk(db, owner.actor, {
        attachmentId: row.id,
        index: 1,
        data: new Uint8Array(attachmentChunkSize(byteSize, 1)).fill(2),
      })
    })
    const result = await gcPost({ db: raced, blob: null, now: cronNow })
    expect(result.body).toEqual({
      scanned: 0,
      deleted: 0,
      pages: 0,
      expired: 0,
    })
    expect(await db.select().from(attachment)).toHaveLength(1)
    expect(await db.select().from(attachmentChunk)).toHaveLength(2)
  } finally {
    vi.useRealTimers()
  }
})

test("a expiração é limitada e determinística por rodada", async () => {
  const start = new Date("2026-11-01T00:00:00Z")
  vi.useFakeTimers({ now: start, toFake: ["Date"] })
  try {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Paginação",
    })
    const ids: string[] = []
    for (let minute = 0; minute < 11; minute++) {
      vi.setSystemTime(new Date(start.getTime() + minute * 60_000))
      const row = await beginAttachment(db, owner.actor, {
        byteSize: 1,
        filename: `lote-${minute}.bin`,
        mediaType: "application/octet-stream",
        sha256: "0".repeat(64),
        target: { id: issue.id, type: "issue" },
      })
      ids.push(row.id)
    }
    await expect(
      expireAbandonedUploads(db, { now: start, pageLimit: 0 }),
    ).rejects.toThrow("UPLOAD_EXPIRE_LIMIT")
    await expect(
      expireAbandonedUploads(db, { now: start, pageLimit: 11 }),
    ).rejects.toThrow("UPLOAD_EXPIRE_LIMIT")
    // Eleven candidates, one page of ten: the ten oldest go first.
    const cronNow = new Date(start.getTime() + DAY + 12 * 60_000)
    expect(
      await expireAbandonedUploads(db, {
        now: cronNow,
        pageLimit: 1,
      }),
    ).toEqual({ expired: 10 })
    expect(
      (await db.select({ id: attachment.id }).from(attachment)).map(
        (row) => row.id,
      ),
    ).toEqual([ids[10]])
    expect(await expireAbandonedUploads(db, { now: cronNow })).toEqual({
      expired: 1,
    })
    expect(await db.select().from(attachment)).toHaveLength(0)
  } finally {
    vi.useRealTimers()
  }
})
