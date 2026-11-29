import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import { proposeDraft } from "@/server/commands/agent-draft"
import { startAgentRun } from "@/server/commands/agent-run"
import { createArtifact, getArtifact } from "@/server/commands/artifact"
import { createMilestone, deleteMilestone } from "@/server/commands/milestone"
import {
  archiveProject,
  createProject,
  trashProject,
} from "@/server/commands/project"
import { activityEvent, artifactLink } from "@/server/db/schema"
import { MCP_TOOLS, type McpActor, runTool } from "@/server/mcp-tools"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"

const byId = (id: string) => {
  const t = MCP_TOOLS.find((t) => t.id === id)
  if (!t) throw new Error(id)
  return t
}
test("MCP lifecycle follows API-key owner roles and get_project supplies confirmed liveIssueCount", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const p = await createProject(db, { actor: owner.actor, name: "MCP" })
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const actor: McpActor = {
    ...owner.actor,
    kind: "ai_agent",
    credentialId: "key",
    scopes: ["workspace:read", "projects:write"],
  }
  const denied: McpActor = {
    ...member.actor,
    kind: "ai_agent",
    credentialId: "member-key",
    scopes: ["projects:write"],
  }
  for (const id of [
    "archive_project",
    "unarchive_project",
    "trash_project",
    "restore_project",
  ]) {
    const input = {
      projectId: p.id,
      ...(id === "trash_project" ? { expectedIssueCount: 0 } : {}),
    }
    expect(await runTool(byId(id), { db, actor: denied }, input)).toMatchObject(
      {
        isError: true,
        structuredContent: {
          code: "FORBIDDEN",
          key: "errors.workspace.forbidden",
        },
      },
    )
  }
  const detail = JSON.parse(
    (await runTool(byId("get_project"), { db, actor }, { projectId: p.id }))
      .content[0]?.text ?? "null",
  )
  expect(detail.project.liveIssueCount).toBe(0)
  for (const id of [
    "archive_project",
    "unarchive_project",
    "archive_project",
    "trash_project",
    "restore_project",
  ]) {
    const result = await runTool(
      byId(id),
      { db, actor },
      {
        projectId: p.id,
        ...(id === "trash_project"
          ? { expectedIssueCount: detail.project.liveIssueCount }
          : {}),
      },
    )
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({ id: p.id })
  }
})

test("MCP refuses apply_agent_draft and unlink_artifact in project trash", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const p = await createProject(db, { actor: owner.actor, name: "MCP trash" })
  const run = await startAgentRun(db, owner.actor, {
    contextType: "project",
    contextId: p.id,
    provider: "fake",
    model: "fake",
    prompt: "Draft",
  })
  const draft = await proposeDraft(db, {
    run,
    kind: "issue.create",
    payload: { teamId: owner.teamId, title: "MCP issue" },
  })
  const doc = await createArtifact(db, owner.actor, {
    kind: "spec",
    title: "MCP doc",
    links: [{ target: { type: "project", id: p.id } }],
  })
  const link = (await getArtifact(db, owner.actor, doc.id)).links[0]
  if (!link) throw new Error("Missing fixture link")
  await archiveProject(db, { actor: owner.actor, projectId: p.id })
  await trashProject(db, {
    actor: owner.actor,
    projectId: p.id,
    expectedIssueCount: 0,
  })
  const member = await seedMember(db, {
    workspaceId: owner.workspaceId,
    role: "member",
  })
  const actor: McpActor = {
    ...member.actor,
    kind: "ai_agent",
    credentialId: "synthetic-key",
    scopes: ["agent:write", "artifacts:write"],
  }
  for (const [id, input, key] of [
    ["apply_agent_draft", { draftId: draft.id }, "errors.draft.notFound"],
    [
      "unlink_artifact",
      { artifactId: doc.id, linkId: link.id },
      "errors.project.deleted",
    ],
  ] as const)
    expect(await runTool(byId(id), { db, actor }, input)).toMatchObject({
      isError: true,
      structuredContent: { key },
    })
})

test("MCP unlink_artifact by target removes an orphan milestone link", async () => {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const p = await createProject(db, { actor: owner.actor, name: "MCP orphan" })
  const m = await createMilestone(db, {
    actor: owner.actor,
    projectId: p.id,
    name: "Deleted milestone",
  })
  const target = { type: "milestone" as const, id: m.id }
  const doc = await createArtifact(db, owner.actor, {
    kind: "spec",
    title: "Orphan doc",
    links: [{ target }],
  })
  await deleteMilestone(db, { actor: owner.actor, milestoneId: m.id })
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const actor: McpActor = {
    ...member.actor,
    kind: "ai_agent",
    credentialId: "synthetic-key",
    scopes: ["artifacts:write"],
  }
  expect(await db.select().from(artifactLink)).toHaveLength(1)
  const result = await runTool(
    byId("unlink_artifact"),
    { db, actor },
    { artifactId: doc.id, target },
  )
  expect(result.isError).not.toBe(true)
  expect(await db.select().from(artifactLink)).toEqual([])
  expect(
    await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "artifact.unlinked")),
  ).toEqual([expect.objectContaining({ targetId: doc.id })])
})
