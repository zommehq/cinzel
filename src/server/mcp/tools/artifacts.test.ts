import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import {
  createArtifact,
  trashArtifact,
  updateArtifact,
} from "@/server/commands/artifact"
import { createIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import { activityEvent, artifact, artifactLink } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { ARTIFACT_TOOLS } from "./artifacts"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return { actor, db, teamId: seeded.teamId }
}

function byId(id: string) {
  const item = ARTIFACT_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function notNull<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected ${what} to exist`)
  return value
}

describe("trash_artifact / restore_artifact / get_artifact_version", () => {
  test("trash_artifact moves the document to the trash; a second trash is a not-found", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const document = await createArtifact(db, actor, {
      kind: "spec",
      title: "Trash me",
    })
    const first = parseText(
      await runTool(
        byId("trash_artifact"),
        { actor, db },
        {
          artifactId: document.id,
        },
      ),
    )
    expect(first).toEqual({ artifactId: document.id, deleted: true })
    const row = notNull(
      await db.query.artifact.findFirst({
        where: eq(artifact.id, document.id),
      }),
      "artifact row",
    )
    expect(row.deletedAt).not.toBeNull()
    // The write is audited as an AI actor, like the UI's own trash path.
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.targetId, document.id),
        eq(activityEvent.type, "artifact.deleted"),
      ),
    })
    expect(events).toHaveLength(1)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
    const again = await runTool(
      byId("trash_artifact"),
      { actor, db },
      {
        artifactId: document.id,
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({ key: "errors.artifact.notFound" })
  })

  test("restore_artifact brings it back; a second restore is a not-found", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const document = await createArtifact(db, actor, {
      kind: "spec",
      title: "Restore me",
    })
    await runTool(
      byId("trash_artifact"),
      { actor, db },
      {
        artifactId: document.id,
      },
    )
    const restored = parseText(
      await runTool(
        byId("restore_artifact"),
        { actor, db },
        {
          artifactId: document.id,
        },
      ),
    )
    expect(restored).toEqual({ artifactId: document.id, restored: true })
    const row = notNull(
      await db.query.artifact.findFirst({
        where: eq(artifact.id, document.id),
      }),
      "row",
    )
    expect(row.deletedAt).toBeNull()
    const again = await runTool(
      byId("restore_artifact"),
      { actor, db },
      {
        artifactId: document.id,
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toMatchObject({ key: "errors.artifact.notFound" })
  })

  test("an artifact of another workspace is a not-found for both", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const foreign = await seedOwner(db)
    const foreignDocument = await createArtifact(db, foreign.actor, {
      kind: "spec",
      title: "Foreign document",
    })
    for (const id of ["trash_artifact", "restore_artifact"]) {
      const refused = await runTool(
        byId(id),
        { actor, db },
        {
          artifactId: foreignDocument.id,
        },
      )
      expect(refused.isError).toBe(true)
      expect(parseText(refused)).toMatchObject({
        key: "errors.artifact.notFound",
      })
    }
    expect(
      await db.query.artifact.findFirst({
        where: eq(artifact.id, foreignDocument.id),
      }),
    ).toMatchObject({ deletedAt: null })
  })

  test("list_artifacts with deleted lists only this workspace's trashed documents", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const foreign = await seedOwner(db)
    const kept = await createArtifact(db, actor, {
      kind: "spec",
      title: "Kept",
    })
    const trashed = await createArtifact(db, actor, {
      kind: "spec",
      title: "Trashed",
    })
    const foreignTrashed = await createArtifact(db, foreign.actor, {
      kind: "spec",
      title: "Foreign trashed",
    })
    await trashArtifact(db, actor, { artifactId: trashed.id })
    await trashArtifact(db, foreign.actor, { artifactId: foreignTrashed.id })
    // runTool takes the input as given; the server parses it with the
    // published schema first, so parse it here the same way.
    const list = byId("list_artifacts")
    const ids = async (input: Record<string, unknown>) =>
      (
        parseText(
          await runTool(list, { actor, db }, list.input.parse(input)),
        ) as { items: Array<{ id: string }> }
      ).items.map((item) => item.id)
    expect(await ids({ deleted: true })).toEqual([trashed.id])
    expect(await ids({ deleted: false })).toEqual([kept.id])
    expect(await ids({})).toEqual([kept.id])
    expect(
      byId("list_artifacts").input.safeParse({ deleted: "yes" }).success,
    ).toBe(false)
    const restored = parseText(
      await runTool(
        byId("restore_artifact"),
        { actor, db },
        { artifactId: trashed.id },
      ),
    )
    expect(restored).toEqual({ artifactId: trashed.id, restored: true })
    expect(await ids({ deleted: true })).toEqual([])
  })

  test("get_artifact_version returns the stored snapshot; a missing version is a not-found", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const document = await createArtifact(db, actor, {
      bodyMarkdown: "First body",
      kind: "spec",
      title: "First title",
    })
    const updated = await updateArtifact(db, actor, {
      artifactId: document.id,
      bodyMarkdown: "Second body",
      title: "Second title",
    })
    expect(updated.currentVersion).toBe(2)
    const v1 = parseText(
      await runTool(
        byId("get_artifact_version"),
        { actor, db },
        {
          artifactId: document.id,
          version: 1,
        },
      ),
    )
    expect(v1).toMatchObject({
      artifactId: document.id,
      bodyMarkdown: "First body",
      title: "First title",
      version: 1,
    })
    const v2 = parseText(
      await runTool(
        byId("get_artifact_version"),
        { actor, db },
        {
          artifactId: document.id,
          version: 2,
        },
      ),
    )
    expect(v2).toMatchObject({ bodyMarkdown: "Second body", version: 2 })
    const missing = await runTool(
      byId("get_artifact_version"),
      { actor, db },
      {
        artifactId: document.id,
        version: 99,
      },
    )
    expect(missing.isError).toBe(true)
    expect(parseText(missing)).toMatchObject({
      key: "errors.artifact.notFound",
    })
    // A version of a foreign artifact is refused with the same key.
    const foreign = await seedOwner(db)
    const foreignDocument = await createArtifact(db, foreign.actor, {
      kind: "spec",
      title: "Foreign",
    })
    const foreignRefused = await runTool(
      byId("get_artifact_version"),
      {
        actor,
        db,
      },
      { artifactId: foreignDocument.id, version: 1 },
    )
    expect(foreignRefused.isError).toBe(true)
    expect(parseText(foreignRefused)).toMatchObject({
      key: "errors.artifact.notFound",
    })
  })

  test("each tool stays behind its own artifact scope", () => {
    const bare = (scopes: ApiScope[]): McpActor => ({
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "member",
      scopes,
      userId: "u_1",
      workspaceId: "w_1",
    })
    const read = toolNamesForActor(bare(["artifacts:read"]))
    expect(read).toContain("get_artifact_version")
    expect(read).not.toContain("trash_artifact")
    expect(read).not.toContain("restore_artifact")
    const write = toolNamesForActor(bare(["artifacts:write"]))
    expect(write).toContain("trash_artifact")
    expect(write).toContain("restore_artifact")
    expect(write).not.toContain("get_artifact_version")
  })
})

describe("update_artifact kind and unlink_artifact by target", () => {
  test("update_artifact reclassifies the kind through the same path as a field change", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const document = await createArtifact(db, actor, {
      kind: "spec",
      title: "Reclassify me",
    })
    const updated = parseText(
      await runTool(
        byId("update_artifact"),
        { actor, db },
        {
          artifactId: document.id,
          expectedVersion: document.currentVersion,
          kind: "research",
        },
      ),
    )
    expect(updated).toMatchObject({
      currentVersion: 2,
      kind: "research",
      title: "Reclassify me",
    })
    const event = notNull(
      await db.query.activityEvent.findFirst({
        where: and(
          eq(activityEvent.targetId, document.id),
          eq(activityEvent.type, "artifact.updated"),
        ),
      }),
      "artifact.updated event",
    )
    expect(JSON.parse(event.payload ?? "{}").changed).toEqual(["kind"])
    // A stale expectedVersion is refused even for a kind-only change.
    const stale = await runTool(
      byId("update_artifact"),
      { actor, db },
      { artifactId: document.id, expectedVersion: 1, kind: "doc" },
    )
    expect(stale.isError).toBe(true)
    expect(parseText(stale)).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
    })
    // The schema keeps the command's kind enum and the strict input shape.
    const input = byId("update_artifact").input
    expect(input.safeParse({ artifactId: "a", kind: "research" }).success).toBe(
      true,
    )
    expect(input.safeParse({ artifactId: "a", kind: "bogus" }).success).toBe(
      false,
    )
    expect(
      input.safeParse({ artifactId: "a", expectedVersion: 1.5 }).success,
    ).toBe(false)
    expect(
      input.safeParse({ artifactId: "a", expectedVersion: 2 }).success,
    ).toBe(true)
    expect(input.safeParse({ artifactId: "a", surprise: 1 }).success).toBe(
      false,
    )
  })

  test("unlink_artifact accepts either linkId or target, never both or neither", async () => {
    const { actor, db, teamId } = await seedAgent([
      "artifacts:write",
      "artifacts:read",
    ])
    const document = await createArtifact(db, actor, {
      kind: "doc",
      title: "Unlink forms",
    })
    const issue = await createIssue(db, {
      actor,
      teamId,
      title: "Unlink issue target",
    })
    const link = await runTool(
      byId("link_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: issue.id, type: "issue" },
      },
    )
    const linkId = notNull(parseText(link).id, "link id")

    const input = byId("unlink_artifact").input
    expect(
      input.safeParse({
        artifactId: document.id,
        linkId,
        target: { id: issue.id, type: "issue" },
      }).success,
    ).toBe(false)
    expect(input.safeParse({ artifactId: document.id }).success).toBe(false)
    expect(input.safeParse({ artifactId: document.id, linkId }).success).toBe(
      true,
    )
    expect(
      input.safeParse({
        artifactId: document.id,
        target: { id: issue.id, type: "issue" },
      }).success,
    ).toBe(true)
    // The JSON-schema transport cannot carry the schema's exactly-one
    // refine, so the tool also refuses the malformed shapes at run time
    // instead of guessing.
    const both = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        linkId,
        target: { id: issue.id, type: "issue" },
      },
    )
    expect(both.isError).toBe(true)
    const neither = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: document.id,
      },
    )
    expect(neither.isError).toBe(true)
    // The link survived both refusals.
    expect(
      await db.query.artifactLink.findFirst({
        where: eq(artifactLink.id, linkId),
      }),
    ).not.toBeUndefined()

    const byTarget = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: issue.id, type: "issue" },
      },
    )
    expect(byTarget.isError).toBeUndefined()
    expect(
      await db.query.artifactLink.findFirst({
        where: eq(artifactLink.id, linkId),
      }),
    ).toBeUndefined()
  })

  test("unlink_artifact by target resolves issue, project and masked URL links", async () => {
    const { actor, db, teamId } = await seedAgent([
      "artifacts:write",
      "artifacts:read",
    ])
    const document = await createArtifact(db, actor, {
      kind: "doc",
      title: "Target unlinks",
    })
    const issue = await createIssue(db, {
      actor,
      teamId,
      title: "Unlink issue",
    })
    const project = await createProject(db, {
      actor,
      name: "Unlink project",
    })
    const targets: Array<
      | {
          id: string
          type:
            | "issue"
            | "project"
            | "milestone"
            | "intake"
            | "agent_run"
            | "activity_event"
        }
      | { type: "url"; url: string; label?: string }
    > = [
      { id: issue.id, type: "issue" },
      { id: project.id, type: "project" },
      {
        type: "url",
        url: "https://example.com/notes?token=secret&page=2",
      },
    ]
    for (const target of targets) {
      const linked = await runTool(
        byId("link_artifact"),
        { actor, db },
        {
          artifactId: document.id,
          target,
        },
      )
      expect(linked.isError).toBeUndefined()
    }
    const storedLinks = await db.query.artifactLink.findMany({
      where: eq(artifactLink.artifactId, document.id),
    })
    expect(storedLinks).toHaveLength(targets.length)
    for (const target of targets) {
      const unlinked = await runTool(
        byId("unlink_artifact"),
        { actor, db },
        {
          artifactId: document.id,
          target,
        },
      )
      expect(unlinked.isError).toBeUndefined()
    }
    expect(
      await db.query.artifactLink.findMany({
        where: eq(artifactLink.artifactId, document.id),
      }),
    ).toEqual([])
  })

  test("unlink_artifact by target answers not-found for missing links and foreign artifacts", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const document = await createArtifact(db, actor, {
      kind: "doc",
      title: "Missing link",
    })
    const missing = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: "no-such-issue", type: "issue" },
      },
    )
    expect(missing.isError).toBe(true)
    expect(parseText(missing)).toEqual({
      code: "NOT_FOUND",
      key: "errors.artifact.notFound",
    })
    const invalidUrl = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { type: "url", url: "not a url" },
      },
    )
    expect(invalidUrl.isError).toBe(true)
    expect(parseText(invalidUrl)).toEqual({
      code: "NOT_FOUND",
      key: "errors.artifact.notFound",
    })
    const foreign = await seedOwner(db)
    const foreignDocument = await createArtifact(db, foreign.actor, {
      kind: "doc",
      title: "Foreign document",
    })
    const foreignRefused = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      {
        artifactId: foreignDocument.id,
        target: { type: "url", url: "https://example.com/x" },
      },
    )
    expect(foreignRefused.isError).toBe(true)
    expect(parseText(foreignRefused)).toEqual({
      code: "NOT_FOUND",
      key: "errors.artifact.notFound",
    })
  })
})

describe("card url field", () => {
  const base = "https://cinzel.example"
  const slug = "ws-slug"

  test("create_artifact, get_artifact and list_artifacts return <base>/<slug>/documents/<id> with a base and a slug in the context", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const created = parseText(
      await runTool(
        byId("create_artifact"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {
          kind: "spec",
          title: "Document with url",
        },
      ),
    )
    expect(created.id).toBeTruthy()
    expect(created.url).toBe(`${base}/${slug}/documents/${created.id}`)
    const detail = parseText(
      await runTool(
        byId("get_artifact"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { artifactId: created.id },
      ),
    )
    expect(detail.url).toBe(`${base}/${slug}/documents/${created.id}`)
    const list = parseText(
      await runTool(
        byId("list_artifacts"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {},
      ),
    )
    expect(list.items).toHaveLength(1)
    expect(list.items[0].url).toBe(`${base}/${slug}/documents/${created.id}`)
    // The list page shape is preserved: nextCursor stays a sibling field.
    expect(list.nextCursor).toBeNull()
  })

  test("without appUrl the url field stays out of the payload", async () => {
    const { actor, db } = await seedAgent(["artifacts:write", "artifacts:read"])
    const created = parseText(
      await runTool(
        byId("create_artifact"),
        { actor, db },
        {
          kind: "spec",
          title: "Document without base",
        },
      ),
    )
    expect("url" in created).toBe(false)
    const detail = parseText(
      await runTool(
        byId("get_artifact"),
        { actor, db },
        {
          artifactId: created.id,
        },
      ),
    )
    expect("url" in detail).toBe(false)
    const list = parseText(
      await runTool(byId("list_artifacts"), { actor, db }, {}),
    )
    expect(list.items).toHaveLength(1)
    expect("url" in list.items[0]).toBe(false)
  })

  test("a base with a trailing slash does not emit //", async () => {
    const { actor, db } = await seedAgent(["artifacts:write"])
    const created = parseText(
      await runTool(
        byId("create_artifact"),
        { actor, appUrl: `${base}/`, db, workspaceSlug: slug },
        {
          kind: "spec",
          title: "Trailing slash base",
        },
      ),
    )
    expect(created.url).toBe(`${base}/${slug}/documents/${created.id}`)
    expect(created.url).not.toContain(`${base}//`)
  })
})
