import { expect, test, vi } from "vitest"
import { beginAttachment } from "@/server/commands/attachment"
import { createIssue } from "@/server/commands/issue"
import {
  attachment,
  attachmentBlobChunk,
  attachmentChunk,
} from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { handleAttachmentGcRequest } from "./cron"
import { collectAttachmentBlobs } from "./gc"
import { MemoryBlob } from "./memory"
import { attachmentBlobKey } from "./runtime"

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
  expect(await response.json()).toEqual({ scanned: 0, deleted: 0, pages: 1 })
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
