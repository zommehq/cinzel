import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import { beginAttachment } from "@/server/commands/attachment"
import { createIssue } from "@/server/commands/issue"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { attachment, attachmentBlobChunk } from "./schema"

test("journal inteiro cria referências com CHECK, PK e CASCADE reais, sem hash por pedaço", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issue = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Schema",
  })
  const upload = await beginAttachment(db, owner.actor, {
    byteSize: 1,
    filename: "a.bin",
    mediaType: "application/octet-stream",
    sha256: "a".repeat(64),
    target: { id: issue.id, type: "issue" },
  })
  const base = {
    attachmentId: upload.id,
    chunkIndex: 0,
    byteSize: 1,
    createdAt: new Date(),
  }
  for (const override of [
    { chunkIndex: -1 },
    { byteSize: 0 },
    { byteSize: 196609 },
  ])
    await expect(
      db.insert(attachmentBlobChunk).values({ ...base, ...override }),
    ).rejects.toThrow()
  await expect(
    db
      .insert(attachmentBlobChunk)
      .values({ ...base, attachmentId: crypto.randomUUID() }),
  ).rejects.toThrow()
  await db.insert(attachmentBlobChunk).values(base)
  await expect(db.insert(attachmentBlobChunk).values(base)).rejects.toThrow()
  expect(
    Object.keys((await db.select().from(attachmentBlobChunk))[0]).sort(),
  ).toEqual(["attachmentId", "byteSize", "chunkIndex", "createdAt"])
  await db.delete(attachment).where(eq(attachment.id, upload.id))
  expect(await db.select().from(attachmentBlobChunk)).toHaveLength(0)
})
