import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  beginAttachment,
  cancelAttachmentUpload,
  completeAttachment,
  putAttachmentChunk,
} from "./attachment"
import { createIssue, listActivity } from "./issue"
import { createProject, setIssueProject } from "./project"
import { listProjectActivity } from "./project-activity"

describe("attachment events in parent activity feeds", () => {
  test("issue completion and cancellation appear once in the issue and linked project", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Files",
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Keep the attachment history",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issue.id,
      projectId: project.id,
    })
    const bytes = new Uint8Array([0, 255, 7])
    const input = {
      byteSize: bytes.length,
      filename: "private-name.bin",
      mediaType: "application/octet-stream",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      target: { id: issue.id, type: "issue" as const },
    }
    const pending = await beginAttachment(db, owner.actor, input)
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: pending.id,
      index: 0,
      data: bytes,
    })
    await completeAttachment(db, owner.actor, { attachmentId: pending.id })
    await completeAttachment(db, owner.actor, { attachmentId: pending.id })
    const cancelled = await beginAttachment(db, owner.actor, input)
    await cancelAttachmentUpload(db, owner.actor, {
      attachmentId: cancelled.id,
    })
    const issueFeed = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    const projectFeed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    for (const feed of [issueFeed, projectFeed]) {
      const files = feed.filter((row) => row.type.startsWith("attachment."))
      expect(files.map((row) => row.type).sort()).toEqual([
        "attachment.cancelled",
        "attachment.completed",
      ])
      for (const row of files) {
        expect(Object.keys(JSON.parse(row.payload ?? "{}")).sort()).toEqual([
          "attachmentId",
          "byteSize",
        ])
        expect(row.payload).not.toContain("private-name")
        expect(row.payload).not.toContain(input.sha256)
      }
    }
    const projectFiles = projectFeed.filter((row) =>
      row.type.startsWith("attachment."),
    )
    expect(projectFiles.every((row) => row.issue?.id === issue.id)).toBe(true)
  })

  test("project attachments appear in their project feed and remain isolated", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Project files",
    })
    const unrelated = await createProject(db, {
      actor: owner.actor,
      name: "Unrelated",
    })
    const bytes = new Uint8Array([1, 2, 3])
    const input = {
      byteSize: bytes.length,
      filename: "project.bin",
      mediaType: "application/octet-stream",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      target: { id: project.id, type: "project" as const },
    }
    const completed = await beginAttachment(db, owner.actor, input)
    await putAttachmentChunk(db, owner.actor, {
      attachmentId: completed.id,
      index: 0,
      data: bytes,
    })
    await completeAttachment(db, owner.actor, { attachmentId: completed.id })
    const pending = await beginAttachment(db, owner.actor, input)
    await cancelAttachmentUpload(db, owner.actor, { attachmentId: pending.id })
    const feed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    const files = feed.filter((row) => row.type.startsWith("attachment."))
    expect(files.map((row) => row.type).sort()).toEqual([
      "attachment.cancelled",
      "attachment.completed",
    ])
    expect(files.every((row) => row.issue === null)).toBe(true)
    const unrelatedFeed = await listProjectActivity(db, owner.actor, {
      projectId: unrelated.id,
    })
    expect(
      unrelatedFeed.some((row) => row.type.startsWith("attachment.")),
    ).toBe(false)
    await expect(
      listProjectActivity(db, other.actor, { projectId: project.id }),
    ).rejects.toMatchObject({ name: "NotFoundError" })
  })
})
