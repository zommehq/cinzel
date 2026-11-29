import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import * as z from "zod"
import { teamColor } from "@/lib/team-fields"
import { API_SCOPES, type ApiScope } from "@/server/api-scopes"
import { startAgentRun } from "@/server/commands/agent-run"
import { createArtifact } from "@/server/commands/artifact"
import { createCycle } from "@/server/commands/cycle"
import {
  createInitiative,
  linkInitiativeProject,
  postInitiativeUpdate,
} from "@/server/commands/initiative"
import { createIntake } from "@/server/commands/intake"
import { createIssue } from "@/server/commands/issue"
import { archiveLabel, createLabel } from "@/server/commands/label"
import { createMilestone } from "@/server/commands/milestone"
import { createProject, setIssueProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import { addIssueRelation } from "@/server/commands/relation"
import { createView } from "@/server/commands/view"
import { createTeam } from "@/server/commands/workspace"
import { activityEvent, artifactVersion } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "./mcp-tools"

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
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("catalog integrity", () => {
  test("ids are unique and descriptions carry real guidance", () => {
    const ids = MCP_TOOLS.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const item of MCP_TOOLS) {
      expect(item.description.length).toBeGreaterThan(40)
      expect(item.title.length).toBeGreaterThan(0)
    }
    expect(byId("list_projects").description).toContain("priority")
    expect(byId("list_projects").description).toContain("start date")
    expect(byId("get_project").description).toContain("priority")
    expect(byId("get_project").description).toContain("start date")
    expect(byId("list_initiatives").description).toContain("priority")
    expect(byId("get_initiative").description).toContain("priority")
  })

  test("add_comment mirrors the command ceiling in its schema, measured after trim", () => {
    // The command is the source of truth (errors.comment.bodyTooLong); the
    // schema repeats the limit so the transport rejects before running it.
    // REG-F23-01: both sides measure the trimmed body, so a comment at the
    // ceiling with surrounding whitespace passes both, never just one.
    const input = byId("add_comment").input
    const parse = (body: string) => input.safeParse({ body, issueId: "i" })
    expect(parse("x".repeat(20_001)).success).toBe(false)
    expect(parse("x".repeat(20_000)).success).toBe(true)
    const padded = parse(`  ${"x".repeat(20_000)}  `)
    expect(padded.success).toBe(true)
    expect((padded.data as { body: string }).body).toHaveLength(20_000)
    expect(parse("   ").success).toBe(false)
  })

  test("move_issues_to_team bounds its ids at 128 characters, like its siblings", () => {
    // A 129-character id cannot be a real issue or team id: the schema
    // refuses it before the command runs, at the same boundary as the
    // sibling id fields.
    const input = byId("move_issues_to_team").input
    expect(
      input.safeParse({ issueIds: ["i".repeat(129)], teamId: "i" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ issueIds: ["i"], teamId: "i".repeat(129) }).success,
    ).toBe(false)
    expect(
      input.safeParse({
        issueIds: ["i".repeat(128)],
        teamId: "i".repeat(128),
      }).success,
    ).toBe(true)
  })

  test("name and title schemas trim before limits, mirroring the commands", async () => {
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "issues:read",
      "issues:write",
      "projects:write",
      "initiatives:write",
    ])
    // A whitespace-only name or title is refused by the schema itself: the
    // commands measure after trim (normalizeInitiativeName /
    // normalizeProjectName / normalizeIssueTitle), so the schema must not
    // accept what they would refuse.
    expect(
      byId("create_initiative").input.safeParse({ name: "   " }).success,
    ).toBe(false)
    expect(
      byId("update_initiative").input.safeParse({
        initiativeId: "i",
        name: "   ",
      }).success,
    ).toBe(false)
    expect(
      byId("create_project").input.safeParse({ name: "   " }).success,
    ).toBe(false)
    expect(
      byId("create_issue").input.safeParse({ teamId, title: "   " }).success,
    ).toBe(false)
    expect(
      byId("update_issue_content").input.safeParse({
        issueId: "i",
        title: "   ",
      }).success,
    ).toBe(false)

    // A name at the command's limit, padded at the edges, is accepted by the
    // schema and stored without the padding.
    const initiativeName = `  ${"n".repeat(80)}  `
    expect(
      byId("create_initiative").input.safeParse({ name: initiativeName })
        .success,
    ).toBe(true)
    const createdInitiative = parseText(
      await runTool(
        byId("create_initiative"),
        { actor, db },
        {
          name: initiativeName,
        },
      ),
    )
    expect(createdInitiative.name).toBe("n".repeat(80))
    const updatedInitiative = parseText(
      await runTool(
        byId("update_initiative"),
        { actor, db },
        {
          initiativeId: createdInitiative.id,
          name: initiativeName,
        },
      ),
    )
    expect(updatedInitiative.name).toBe("n".repeat(80))

    const projectName = `  ${"p".repeat(80)}  `
    expect(
      byId("create_project").input.safeParse({ name: projectName }).success,
    ).toBe(true)
    const createdProject = parseText(
      await runTool(
        byId("create_project"),
        { actor, db },
        {
          name: projectName,
        },
      ),
    )
    expect(createdProject.name).toBe("p".repeat(80))

    const issueTitle = `  ${"t".repeat(200)}  `
    expect(
      byId("create_issue").input.safeParse({ teamId, title: issueTitle })
        .success,
    ).toBe(true)
    const createdIssue = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: issueTitle,
        },
      ),
    )
    const readIssue = parseText(
      await runTool(
        byId("get_issue"),
        { actor, db },
        {
          issueId: createdIssue.id,
        },
      ),
    )
    expect(readIssue.issue.title).toBe("t".repeat(200))
    const content = parseText(
      await runTool(
        byId("update_issue_content"),
        { actor, db },
        {
          issueId: createdIssue.id,
          title: issueTitle,
        },
      ),
    )
    expect(content.title).toBe("t".repeat(200))
  })

  test("list_issues accepts the issue query plus the old shortcuts, with the same id cap", () => {
    // Mutation captured: a private filter object would reject milestone/not,
    // and dropping the id refine would let 31 ids reach D1.
    const input = byId("list_issues").input
    const ids = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => `${prefix}${index}`)
    expect(input.safeParse({}).success).toBe(true)
    expect(input.safeParse({ mine: true, teamId: "t1" }).success).toBe(true)
    expect(input.safeParse({ assigneeUserId: "u1" }).success).toBe(true)
    expect(
      input.safeParse({
        createdBy: ["me"],
        milestone: ["m1"],
        not: ["milestone"],
        status: ["todo"],
      }).success,
    ).toBe(true)
    expect(input.safeParse({ milestone: ids(21, "m") }).success).toBe(false)
    expect(
      input.safeParse({
        label: ids(20, "l"),
        milestone: ids(10, "m"),
      }).success,
    ).toBe(true)
    expect(
      input.safeParse({
        label: ids(20, "l"),
        milestone: ids(10, "m"),
        mine: true,
      }).success,
    ).toBe(false)
    expect(input.safeParse({ not: ["title"] }).success).toBe(false)
    expect(input.safeParse({ surprise: true }).success).toBe(false)
  })

  test("every scope enables at least one tool and scopes only add up", () => {
    // A scope that enables nothing is dead: it shows in the issuing UI and
    // changes nothing, which is worse than not existing. The reserved
    // scopes are the exception by design (S0 of mcp-full-parity): each
    // later slice adds its tools and drops the scope from this list,
    // re-arming the check below for it.
    const reserved: ApiScope[] = []
    for (const scope of API_SCOPES) {
      if (reserved.includes(scope)) continue
      expect(toolNamesForActor(actorWith([scope])).length).toBeGreaterThan(0)
    }
    for (const scope of reserved) {
      expect(toolNamesForActor(actorWith([scope]))).toEqual([])
    }
    expect(toolNamesForActor(actorWith([]))).toEqual([])
    expect(toolNamesForActor(actorWith(["workspace:read"]))).toEqual([
      "count_unread_notifications",
      "get_ai_status",
      "get_initiative",
      "get_notification",
      "get_notification_preferences",
      "get_preferences",
      "get_project",
      "get_view",
      "get_workspace",
      "list_activity_link_options",
      "list_agents",
      "list_favorites",
      "list_initiative_updates",
      "list_initiatives",
      "list_milestones",
      "list_my_activity",
      "list_notifications",
      "list_project_activity",
      "list_project_updates",
      "list_projects",
      "list_views",
      "list_workspace_activity",
      "project_progress_series",
      "project_progress_series_batch",
    ])
    expect(toolNamesForActor(actorWith(["issues:read"]))).toEqual([
      "cycle_burnup",
      "get_comment",
      "get_cycle",
      "get_issue",
      "list_cycles",
      "list_inbox",
      "list_issue_relations",
      "list_issues",
      "list_labels",
      "search_issues",
    ])
    expect(toolNamesForActor(actorWith(["issues:write"]))).toEqual([
      "add_comment",
      "add_issue_relation",
      "archive_issue",
      "archive_label",
      "assign_issue",
      "create_issue",
      "create_label",
      "delete_comment",
      "delete_issue",
      "move_issues_to_team",
      "remove_issue_relation",
      "restore_issue",
      "set_issue_cycle",
      "set_issue_labels",
      "set_issue_milestone",
      "set_issue_parent",
      "set_issue_project",
      "unarchive_issue",
      "update_comment",
      "update_issue_content",
      "update_issue_due_date",
      "update_issue_estimate",
      "update_issue_priority",
      "update_issue_status",
      "update_label",
    ])
    expect(toolNamesForActor(actorWith(["projects:write"]))).toEqual([
      "archive_project",
      "complete_cycle",
      "complete_milestone",
      "create_cycle",
      "create_milestone",
      "create_project",
      "delete_cycle",
      "delete_milestone",
      "post_project_update",
      "reopen_milestone",
      "reorder_milestones",
      "restore_project",
      "trash_project",
      "unarchive_project",
      "update_milestone",
      "update_project",
    ])
    expect(toolNamesForActor(actorWith(["initiatives:write"]))).toEqual([
      "create_initiative",
      "link_initiative_project",
      "post_initiative_update",
      "unlink_initiative_project",
      "update_initiative",
    ])
    expect(toolNamesForActor(actorWith(["artifacts:read"]))).toEqual([
      "get_artifact",
      "get_artifact_version",
      "get_attachment",
      "list_artifacts",
      "list_attachments",
      "read_attachment_chunk",
    ])
    expect(toolNamesForActor(actorWith(["artifacts:write"]))).toEqual([
      "begin_attachment",
      "cancel_attachment_upload",
      "complete_attachment",
      "create_artifact",
      "link_artifact",
      "put_attachment_chunk",
      "restore_artifact",
      "trash_artifact",
      "unlink_artifact",
      "update_artifact",
    ])
    expect(toolNamesForActor(actorWith(["views:write"]))).toEqual([
      "create_view",
      "delete_view",
      "favorite_view",
      "unfavorite_view",
      "update_view",
    ])
    expect(byId("create_project").scope).toBe("projects:write")
    expect(byId("create_milestone").scope).toBe("projects:write")
    expect(byId("update_milestone").scope).toBe("projects:write")
    expect(byId("complete_milestone").scope).toBe("projects:write")
    expect(byId("reopen_milestone").scope).toBe("projects:write")
    expect(byId("delete_milestone").scope).toBe("projects:write")
    expect(byId("list_cycles").scope).toBe("issues:read")
    expect(byId("create_cycle").scope).toBe("projects:write")
    expect(byId("complete_cycle").scope).toBe("projects:write")
    expect(byId("set_issue_cycle").scope).toBe("issues:write")
    expect(byId("update_comment").scope).toBe("issues:write")
    expect(byId("delete_comment").scope).toBe("issues:write")
    expect(byId("create_initiative").scope).toBe("initiatives:write")
    expect(byId("update_initiative").scope).toBe("initiatives:write")
    expect(byId("link_initiative_project").scope).toBe("initiatives:write")
    expect(byId("unlink_initiative_project").scope).toBe("initiatives:write")
    expect(byId("post_initiative_update").scope).toBe("initiatives:write")
    expect(byId("list_initiative_updates").scope).toBe("workspace:read")
    expect(byId("post_project_update").scope).toBe("projects:write")
    expect(byId("list_project_updates").scope).toBe("workspace:read")
    expect(byId("update_project").scope).toBe("projects:write")
    expect(byId("list_views").scope).toBe("workspace:read")
    expect(byId("create_view").scope).toBe("views:write")
    expect(byId("update_view").scope).toBe("views:write")
    expect(byId("delete_view").scope).toBe("views:write")
    expect(byId("favorite_view").scope).toBe("views:write")
    expect(byId("unfavorite_view").scope).toBe("views:write")
    expect(byId("mark_notifications_read").scope).toBe("inbox:write")
    expect(byId("mark_notifications_unread").scope).toBe("inbox:write")
    expect(byId("mark_all_notifications_read").scope).toBe("inbox:write")
    expect(byId("delete_notifications").scope).toBe("inbox:write")
    expect(byId("set_preference").scope).toBe("preferences:write")
    expect(byId("set_notification_preference").scope).toBe("preferences:write")
    expect(byId("list_favorites").scope).toBe("workspace:read")
    expect(byId("add_favorite").scope).toBe("preferences:write")
    expect(byId("remove_favorite").scope).toBe("preferences:write")
    expect(byId("reorder_favorites").scope).toBe("preferences:write")
    expect(byId("watch_issue").scope).toBe("preferences:write")
    expect(byId("unwatch_issue").scope).toBe("preferences:write")
    expect(byId("trash_artifact").scope).toBe("artifacts:write")
    expect(byId("restore_artifact").scope).toBe("artifacts:write")
    expect(byId("get_artifact_version").scope).toBe("artifacts:read")
    expect(byId("begin_attachment").scope).toBe("artifacts:write")
    expect(byId("put_attachment_chunk").scope).toBe("artifacts:write")
    expect(byId("complete_attachment").scope).toBe("artifacts:write")
    expect(byId("cancel_attachment_upload").scope).toBe("artifacts:write")
    expect(byId("get_attachment").scope).toBe("artifacts:read")
    expect(byId("list_attachments").scope).toBe("artifacts:read")
    expect(byId("read_attachment_chunk").scope).toBe("artifacts:read")
    expect(byId("reorder_milestones").scope).toBe("projects:write")
    expect(byId("get_view").scope).toBe("workspace:read")
    expect(byId("get_cycle").scope).toBe("issues:read")
    expect(byId("search_issues").scope).toBe("issues:read")
    expect(byId("cycle_burnup").scope).toBe("issues:read")
    expect(byId("list_skills").scope).toBe("skills:read")
    expect(byId("get_skill").scope).toBe("skills:read")
    expect(byId("create_skill").scope).toBe("skills:write")
    expect(byId("create_skill_version").scope).toBe("skills:write")
    expect(byId("set_skill_status").scope).toBe("skills:write")
    expect(byId("update_skill_meta").scope).toBe("skills:write")
    expect(toolNamesForActor(actorWith([...API_SCOPES]))).toHaveLength(
      MCP_TOOLS.length,
    )
  })
})

function actorWith(scopes: ApiScope[]): McpActor {
  return {
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent",
    role: "member",
    scopes,
    userId: "u_1",
    workspaceId: "w_1",
  }
}

describe("tools run through the commands", () => {
  test("artifact read scope does not expose write tools", async () => {
    const { actor } = await seedAgent(["artifacts:read"])
    expect(toolNamesForActor(actor)).toEqual([
      "get_artifact",
      "get_artifact_version",
      "get_attachment",
      "list_artifacts",
      "list_attachments",
      "read_attachment_chunk",
    ])
    expect(
      [
        "create_artifact",
        "update_artifact",
        "link_artifact",
        "unlink_artifact",
        "begin_attachment",
        "put_attachment_chunk",
        "complete_attachment",
        "cancel_attachment_upload",
      ].some((id) => toolNamesForActor(actor).includes(id)),
    ).toBe(false)
  })

  test("artifact tools create and update audited versions and serialize conflicts", async () => {
    const { actor, db } = await seedAgent(["artifacts:read", "artifacts:write"])
    const createdResult = await runTool(
      byId("create_artifact"),
      { actor, db },
      { bodyMarkdown: "Draft body", kind: "spec", title: "MCP document" },
    )
    expect(createdResult.isError).toBeUndefined()
    const created = parseText(createdResult)
    expect(created).toMatchObject({ currentVersion: 1, title: "MCP document" })
    const listed = parseText(
      await runTool(
        byId("list_artifacts"),
        { actor, db },
        { kind: "spec", query: "MCP" },
      ),
    )
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual([
      created.id,
    ])

    const updatedResult = await runTool(
      byId("update_artifact"),
      { actor, db },
      {
        artifactId: created.id,
        bodyMarkdown: "Published body",
        expectedVersion: created.currentVersion,
        title: "Updated document",
      },
    )
    expect(updatedResult.isError).toBeUndefined()
    expect(parseText(updatedResult)).toMatchObject({
      bodyMarkdown: "Published body",
      currentVersion: 2,
      title: "Updated document",
    })

    const versions = await db
      .select()
      .from(artifactVersion)
      .where(eq(artifactVersion.artifactId, created.id))
    expect(versions).toHaveLength(2)
    expect(versions.map((version) => version.actorKind)).toEqual([
      "ai_agent",
      "ai_agent",
    ])
    expect(versions.map((version) => version.actorCredentialId)).toEqual([
      actor.credentialId,
      actor.credentialId,
    ])
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
    expect(
      events.every((event) => event.actorCredentialId === actor.credentialId),
    ).toBe(true)

    const detail = parseText(
      await runTool(
        byId("get_artifact"),
        { actor, db },
        { artifactId: created.id },
      ),
    )
    expect(detail).toMatchObject({
      bodyMarkdown: "Published body",
      currentVersion: 2,
      versions: [
        { title: "Updated document", version: 2 },
        { title: "MCP document", version: 1 },
      ],
    })
    expect(detail.versions[1]).not.toHaveProperty("bodyMarkdown")
    expect(detail.versions[1]).not.toHaveProperty("fields")

    const stale = await runTool(
      byId("update_artifact"),
      { actor, db },
      { artifactId: created.id, expectedVersion: 1, title: "Stale save" },
    )
    expect(stale.isError).toBe(true)
    expect(parseText(stale)).toEqual({
      code: "CONFLICT",
      key: "errors.artifact.versionConflict",
    })
  })

  test("list_artifacts filters exact scalar fields and keeps strict read input", async () => {
    const { actor, db } = await seedAgent(["artifacts:read"])
    const outside = await seedOwner(db)
    const key = `custom 'key" ] $.x --`
    const matching = await createArtifact(db, actor, {
      fields: { [key]: 1 },
      kind: "spec",
      title: "Matching document",
    })
    await createArtifact(db, actor, {
      fields: { [key]: "1" },
      kind: "spec",
      title: "Different JSON type",
    })
    await createArtifact(db, outside.actor, {
      fields: { [key]: 1 },
      kind: "spec",
      title: "Foreign workspace document",
    })

    const listed = parseText(
      await runTool(
        byId("list_artifacts"),
        { actor, db },
        { field: { key, value: 1 }, kind: "spec" },
      ),
    )
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual([
      matching.id,
    ])
    expect(toolNamesForActor(actor)).toEqual([
      "get_artifact",
      "get_artifact_version",
      "get_attachment",
      "list_artifacts",
      "list_attachments",
      "read_attachment_chunk",
    ])

    const schema = byId("list_artifacts").input
    expect(
      schema.safeParse({ field: { key, value: 1, extra: true } }).success,
    ).toBe(false)
    expect(
      schema.safeParse({ field: { key, value: { nested: true } } }).success,
    ).toBe(false)
    expect(
      schema.safeParse({ field: { key: "k".repeat(16_384), value: "value" } })
        .success,
    ).toBe(false)
  })

  test("artifact links redact query secrets and hide another workspace document", async () => {
    const { actor, db } = await seedAgent(["artifacts:read", "artifacts:write"])
    const created = parseText(
      await runTool(
        byId("create_artifact"),
        { actor, db },
        { kind: "spec", title: "Linked document" },
      ),
    )
    const linked = await runTool(
      byId("link_artifact"),
      { actor, db },
      {
        artifactId: created.id,
        target: {
          type: "url",
          url: "https://example.com/doc?token=secret&view=full",
        },
      },
    )
    expect(linked.isError).toBeUndefined()
    expect(parseText(linked).url).toBe(
      "https://example.com/doc?token=REDACTED&view=full",
    )
    expect(linked.content[0]?.text).not.toContain("secret")
    const unlinked = await runTool(
      byId("unlink_artifact"),
      { actor, db },
      { artifactId: created.id, linkId: parseText(linked).id },
    )
    expect(unlinked.isError).toBeUndefined()
    const detail = parseText(
      await runTool(
        byId("get_artifact"),
        { actor, db },
        { artifactId: created.id },
      ),
    )
    expect(detail.links).toEqual([])

    const other = await seedOwner(db, { email: "other-artifact@cinzel.local" })
    const otherArtifact = await createArtifact(db, other.actor, {
      kind: "spec",
      title: "Another workspace",
    })
    const hidden = await runTool(
      byId("get_artifact"),
      { actor, db },
      { artifactId: otherArtifact.id },
    )
    expect(hidden.isError).toBe(true)
    expect(parseText(hidden)).toEqual({
      code: "NOT_FOUND",
      key: "errors.artifact.notFound",
    })
  })

  test("artifact MCP links and filters accept intake and agent run targets", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor: McpActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["artifacts:read", "artifacts:write"],
    }
    const document = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "MCP target links",
    })
    const [activity] = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.targetId, document.id))
      .limit(1)
    const intake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "MCP intake target",
    })
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Review Bearer mcp-test-secret",
      provider: "fake",
    })
    if (!activity) throw new Error("artifact activity fixture missing")

    const intakeLink = await runTool(
      byId("link_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: intake.id, type: "intake" },
      },
    )
    const runLink = await runTool(
      byId("link_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: run.id, type: "agent_run" },
      },
    )
    const activityLink = await runTool(
      byId("link_artifact"),
      { actor, db },
      {
        artifactId: document.id,
        target: { id: activity.id, type: "activity_event" },
      },
    )
    expect(intakeLink.isError).toBeUndefined()
    expect(parseText(intakeLink)).toMatchObject({
      targetType: "intake",
      title: "MCP intake target",
    })
    expect(runLink.isError).toBeUndefined()
    expect(parseText(runLink)).toMatchObject({
      targetType: "agent_run",
      title: "Review Bearer [redacted]",
    })
    expect(runLink.content[0]?.text).not.toContain("mcp-test-secret")
    expect(activityLink.isError).toBeUndefined()
    expect(parseText(activityLink)).toMatchObject({
      targetId: activity.id,
      targetType: "activity_event",
      title: "artifact.created",
    })

    for (const filter of [{ intakeId: intake.id }, { agentRunId: run.id }]) {
      const listed = parseText(
        await runTool(byId("list_artifacts"), { actor, db }, filter),
      )
      expect(listed.items.map((item: { id: string }) => item.id)).toContain(
        document.id,
      )
    }
  })

  test("list_initiatives and get_initiative stay inside the workspace", async () => {
    const { actor, db } = await seedAgent(["workspace:read"])
    const created = await createInitiative(db, { actor, name: "MVP" })
    const project = await createProject(db, {
      actor,
      name: "Core",
      status: "in_progress",
    })
    await linkInitiativeProject(db, {
      actor,
      initiativeId: created.id,
      projectId: project.id,
    })
    await postInitiativeUpdate(db, {
      actor,
      body: "Week 1",
      health: "on_track",
      initiativeId: created.id,
    })
    const other = await seedOwner(db, { email: "other-mcp@cinzel.local" })
    await createInitiative(db, { actor: other.actor, name: "Hidden" })

    const listed = parseText(
      await runTool(byId("list_initiatives"), { actor, db }, {}),
    )
    expect(listed.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])
    expect(listed.items[0]).toMatchObject({
      activeProjectCount: 1,
      health: "on_track",
      healthState: "on_track",
      totalProjectCount: 1,
    })
    const detail = parseText(
      await runTool(
        byId("get_initiative"),
        { actor, db },
        { initiativeId: created.id },
      ),
    )
    expect(
      detail.initiative.projects.map((row: { id: string }) => row.id),
    ).toEqual([project.id])
    expect(detail.initiative.latestUpdate.body).toBe("Week 1")
    const missing = await runTool(
      byId("get_initiative"),
      { actor, db },
      { initiativeId: "missing" },
    )
    expect(missing.isError).toBe(true)
    expect(parseText(missing)).toEqual({
      code: "NOT_FOUND",
      key: "errors.initiative.notFound",
    })
    expect(listed.items[0]).toMatchObject({ priority: "none" })
    expect(detail.initiative).toMatchObject({ priority: "none" })
  })

  test("initiative and update tools write through the commands and reads confirm the state", async () => {
    const { actor, db } = await seedAgent([
      "workspace:read",
      "initiatives:write",
      "projects:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_initiative"),
        { actor, db },
        {
          description: "Ship local-first",
          name: "Local-first MVP",
          priority: "high",
          status: "active",
          targetDate: "2026-12-15",
        },
      ),
    )
    expect(created).toMatchObject({
      description: "Ship local-first",
      name: "Local-first MVP",
      priority: "high",
      status: "active",
      targetDate: "2026-12-15",
      totalProjectCount: 0,
    })
    expect(created.ownerUserId).toBe(actor.userId)
    expect(created.projects).toEqual([])
    expect(created.latestUpdate).toBeNull()

    const listed = parseText(
      await runTool(byId("list_initiatives"), { actor, db }, {}),
    )
    expect(listed.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])

    const updated = parseText(
      await runTool(
        byId("update_initiative"),
        { actor, db },
        { initiativeId: created.id, priority: "urgent" },
      ),
    )
    expect(updated).toMatchObject({
      name: "Local-first MVP",
      priority: "urgent",
    })

    const project = await createProject(db, { actor, name: "Core" })
    const linked = parseText(
      await runTool(
        byId("link_initiative_project"),
        { actor, db },
        { initiativeId: created.id, projectId: project.id },
      ),
    )
    expect(linked.projects.map((row: { id: string }) => row.id)).toEqual([
      project.id,
    ])
    expect(linked).toMatchObject({
      activeProjectCount: 1,
      totalProjectCount: 1,
    })
    // Linking the same pair again is a no-op, per the command.
    const relinked = await runTool(
      byId("link_initiative_project"),
      { actor, db },
      { initiativeId: created.id, projectId: project.id },
    )
    expect(relinked.isError).toBeUndefined()

    const posted = parseText(
      await runTool(
        byId("post_initiative_update"),
        { actor, db },
        {
          body: "Week 1 status",
          health: "at_risk",
          initiativeId: created.id,
        },
      ),
    )
    expect(posted).toMatchObject({
      body: "Week 1 status",
      health: "at_risk",
      initiativeId: created.id,
    })
    expect(posted.author).toMatchObject({ id: actor.userId })
    const detail = parseText(
      await runTool(
        byId("get_initiative"),
        { actor, db },
        { initiativeId: created.id },
      ),
    )
    expect(detail.initiative).toMatchObject({ health: "at_risk" })
    expect(detail.initiative.latestUpdate.body).toBe("Week 1 status")
    expect(typeof detail.initiative.lastUpdateAt).toBe("string")

    const initiativeUpdates = parseText(
      await runTool(
        byId("list_initiative_updates"),
        { actor, db },
        { initiativeId: created.id },
      ),
    )
    expect(
      initiativeUpdates.items.map((row: { id: string }) => row.id),
    ).toEqual([posted.id])
    const limited = parseText(
      await runTool(
        byId("list_initiative_updates"),
        { actor, db },
        { initiativeId: created.id, limit: 1 },
      ),
    )
    expect(limited.items).toHaveLength(1)

    const projectPosted = parseText(
      await runTool(
        byId("post_project_update"),
        { actor, db },
        {
          body: "Project week 1",
          health: "on_track",
          projectId: project.id,
        },
      ),
    )
    expect(projectPosted).toMatchObject({
      body: "Project week 1",
      health: "on_track",
      projectId: project.id,
    })
    const projectRead = parseText(
      await runTool(
        byId("get_project"),
        { actor, db },
        { projectId: project.id },
      ),
    )
    expect(projectRead.project).toMatchObject({ health: "on_track" })
    const projectUpdates = parseText(
      await runTool(
        byId("list_project_updates"),
        { actor, db },
        { projectId: project.id },
      ),
    )
    expect(projectUpdates.items.map((row: { id: string }) => row.id)).toEqual([
      projectPosted.id,
    ])

    // Mutation captured: a tool bypassing recordActivity or dropping `kind`
    // would leave these writes unaudited or human-shaped.
    const initiativeEvents = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetId, created.id),
          eq(activityEvent.targetType, "initiative"),
        ),
      )
    expect(initiativeEvents.map((event) => event.type)).toEqual([
      "initiative.created",
      "initiative.priority_changed",
      "initiative.project_linked",
      "initiative.update_posted",
    ])
    expect(
      initiativeEvents.every((event) => event.actorKind === "ai_agent"),
    ).toBe(true)
    expect(
      initiativeEvents.every((event) => event.actorCredentialId === "key_1"),
    ).toBe(true)
    const projectEvents = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetId, project.id),
          eq(activityEvent.targetType, "project"),
        ),
      )
    expect(projectEvents.map((event) => event.type)).toEqual([
      "project.created",
      "project.update_posted",
    ])
    expect(projectEvents.every((event) => event.actorKind === "ai_agent")).toBe(
      true,
    )
    // Re-reading the initiative after the no-op relink: still exactly one
    // link, no duplicate row.
    const afterRelink = parseText(
      await runTool(
        byId("get_initiative"),
        { actor, db },
        { initiativeId: created.id },
      ),
    )
    expect(afterRelink.initiative.totalProjectCount).toBe(1)
    // Unlinking leaves the initiative with no projects and records the event.
    const unlinked = parseText(
      await runTool(
        byId("unlink_initiative_project"),
        { actor, db },
        { initiativeId: created.id, projectId: project.id },
      ),
    )
    expect(unlinked.projects).toEqual([])
    expect(unlinked).toMatchObject({
      activeProjectCount: 0,
      totalProjectCount: 0,
    })
    const finalEvents = await db
      .select({ type: activityEvent.type })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetId, created.id),
          eq(activityEvent.targetType, "initiative"),
        ),
      )
    expect(finalEvents.map((event) => event.type)).toContain(
      "initiative.project_unlinked",
    )
  })

  test("initiative and update tools mirror the command validation and stay in the workspace", async () => {
    const { actor, db } = await seedAgent([
      "workspace:read",
      "initiatives:write",
      "projects:write",
    ])
    // Schema edge: the same enums and ceilings the commands apply.
    const createInput = byId("create_initiative").input
    expect(createInput.safeParse({ status: "active" }).success).toBe(false)
    expect(createInput.safeParse({ name: "x".repeat(81) }).success).toBe(false)
    expect(
      createInput.safeParse({ name: "x", status: "canceled" }).success,
    ).toBe(false)
    expect(createInput.safeParse({ name: "x", priority: "asap" }).success).toBe(
      false,
    )
    expect(
      createInput.safeParse({ name: "x", targetDate: "2026-02-30" }).success,
    ).toBe(false)
    expect(
      createInput.safeParse({ name: "x", description: "x".repeat(20_001) })
        .success,
    ).toBe(false)
    const postInput = byId("post_initiative_update").input
    expect(
      postInput.safeParse({
        body: "   ",
        health: "on_track",
        initiativeId: "i",
      }).success,
    ).toBe(false)
    expect(
      postInput.safeParse({
        body: "x".repeat(20_001),
        health: "on_track",
        initiativeId: "i",
      }).success,
    ).toBe(false)
    expect(
      postInput.safeParse({ body: "x", health: "sick", initiativeId: "i" })
        .success,
    ).toBe(false)
    expect(
      byId("post_project_update").input.safeParse({
        body: "x",
        health: "sick",
        projectId: "p",
      }).success,
    ).toBe(false)
    expect(
      byId("list_initiative_updates").input.safeParse({
        initiativeId: "i",
        limit: 0,
      }).success,
    ).toBe(false)
    expect(
      byId("list_project_updates").input.safeParse({
        limit: 101,
        projectId: "p",
      }).success,
    ).toBe(false)

    // The command stays the authority: schema-valid inputs it refuses.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    const ownedByOther = await createInitiative(db, {
      actor,
      name: "Member-owned",
      ownerUserId: member.userId,
    })
    expect(
      parseText(
        await runTool(
          byId("post_initiative_update"),
          { actor, db },
          {
            body: "Too early",
            health: "on_track",
            initiativeId: ownedByOther.id,
          },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.initiativeUpdate.ownerFirst" })
    const closed = await createInitiative(db, {
      actor,
      name: "Done",
      status: "completed",
    })
    expect(
      parseText(
        await runTool(
          byId("post_initiative_update"),
          { actor, db },
          {
            body: "No more",
            health: "on_track",
            initiativeId: closed.id,
          },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.initiativeUpdate.closed" })
    const closedProject = await createProject(db, {
      actor,
      name: "Shipped",
      status: "completed",
    })
    expect(
      parseText(
        await runTool(
          byId("post_project_update"),
          { actor, db },
          {
            body: "No more",
            health: "on_track",
            projectId: closedProject.id,
          },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.projectUpdate.projectClosed" })
    expect(
      parseText(
        await runTool(
          byId("create_initiative"),
          { actor, db },
          { name: "Wrong owner", ownerUserId: "missing" },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.initiative.ownerNotMember" })
    // A whitespace-only name passes the schema and is the command's
    // nameRequired: the authority stays on the command.
    expect(
      parseText(
        await runTool(
          byId("create_initiative"),
          { actor, db },
          { name: "   " },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.initiative.nameRequired" })

    // Duplicate link, per the command: a project already in another
    // initiative is refused, not moved.
    const first = await createInitiative(db, { actor, name: "First" })
    const second = await createInitiative(db, { actor, name: "Second" })
    const sharedProject = await createProject(db, { actor, name: "Shared" })
    await runTool(
      byId("link_initiative_project"),
      { actor, db },
      {
        initiativeId: first.id,
        projectId: sharedProject.id,
      },
    )
    expect(
      parseText(
        await runTool(
          byId("link_initiative_project"),
          { actor, db },
          {
            initiativeId: second.id,
            projectId: sharedProject.id,
          },
        ),
      ),
    ).toEqual({
      code: "VALIDATION",
      key: "errors.initiative.projectAlreadyLinked",
    })
    expect(
      parseText(
        await runTool(
          byId("unlink_initiative_project"),
          { actor, db },
          {
            initiativeId: second.id,
            projectId: sharedProject.id,
          },
        ),
      ),
    ).toEqual({
      code: "NOT_FOUND",
      key: "errors.initiative.projectNotLinked",
    })

    // Isolation: another workspace's initiative and project are refused,
    // and its updates stay out of the lists.
    const outside = await seedOwner(db, {
      email: "mcp-init-other@cinzel.local",
    })
    const foreignInitiative = await createInitiative(db, {
      actor: outside.actor,
      name: "Hidden initiative",
    })
    const foreignProject = await createProject(db, {
      actor: outside.actor,
      name: "Hidden project",
    })
    // Real updates in the foreign workspace: the foreign actor reads them
    // back through the tools, and the local actor must not see them.
    const foreignInitiativeUpdate = await postInitiativeUpdate(db, {
      actor: outside.actor,
      body: "Foreign initiative update",
      health: "on_track",
      initiativeId: foreignInitiative.id,
    })
    const foreignProjectUpdate = await postProjectUpdate(db, {
      actor: outside.actor,
      body: "Foreign project update",
      health: "on_track",
      projectId: foreignProject.id,
    })
    const foreignReader: McpActor = {
      ...outside.actor,
      credentialId: "key_foreign",
      kind: "ai_agent",
      scopes: ["workspace:read"],
    }
    const foreignInitiativeUpdates = parseText(
      await runTool(
        byId("list_initiative_updates"),
        { actor: foreignReader, db },
        {
          initiativeId: foreignInitiative.id,
        },
      ),
    )
    expect(
      foreignInitiativeUpdates.items.map((row: { id: string }) => row.id),
    ).toEqual([foreignInitiativeUpdate.id])
    const foreignProjectUpdates = parseText(
      await runTool(
        byId("list_project_updates"),
        { actor: foreignReader, db },
        {
          projectId: foreignProject.id,
        },
      ),
    )
    expect(
      foreignProjectUpdates.items.map((row: { id: string }) => row.id),
    ).toEqual([foreignProjectUpdate.id])
    const local = await createInitiative(db, { actor, name: "Local" })
    expect(
      parseText(
        await runTool(
          byId("update_initiative"),
          { actor, db },
          {
            initiativeId: foreignInitiative.id,
            name: "Stolen",
          },
        ),
      ),
    ).toEqual({ code: "NOT_FOUND", key: "errors.initiative.notFound" })
    expect(
      parseText(
        await runTool(
          byId("post_initiative_update"),
          { actor, db },
          {
            body: "Spy",
            health: "on_track",
            initiativeId: foreignInitiative.id,
          },
        ),
      ),
    ).toEqual({ code: "NOT_FOUND", key: "errors.initiative.notFound" })
    expect(
      parseText(
        await runTool(
          byId("link_initiative_project"),
          { actor, db },
          {
            initiativeId: local.id,
            projectId: foreignProject.id,
          },
        ),
      ),
    ).toEqual({ code: "NOT_FOUND", key: "errors.project.notFound" })
    expect(
      parseText(
        await runTool(
          byId("post_project_update"),
          { actor, db },
          {
            body: "Spy",
            health: "on_track",
            projectId: foreignProject.id,
          },
        ),
      ),
    ).toEqual({ code: "NOT_FOUND", key: "errors.project.notFound" })
    expect(
      parseText(
        await runTool(
          byId("list_initiative_updates"),
          { actor, db },
          {
            initiativeId: foreignInitiative.id,
          },
        ),
      ),
    ).toEqual({ items: [] })
    expect(
      parseText(
        await runTool(
          byId("list_project_updates"),
          { actor, db },
          {
            projectId: foreignProject.id,
          },
        ),
      ),
    ).toEqual({ items: [] })
  })

  test("list_projects and get_project expose priority and startDate", async () => {
    const { actor, db } = await seedAgent(["workspace:read"])
    const created = await createProject(db, {
      actor,
      name: "Core",
      priority: "high",
      startDate: "2026-09-01",
      targetDate: "2026-12-31",
    })
    const listed = parseText(
      await runTool(byId("list_projects"), { actor, db }, {}),
    )
    expect(listed.items).toEqual([
      expect.objectContaining({
        id: created.id,
        priority: "high",
        startDate: "2026-09-01",
      }),
    ])
    const detail = parseText(
      await runTool(
        byId("get_project"),
        { actor, db },
        { projectId: created.id },
      ),
    )
    expect(detail.project).toMatchObject({
      priority: "high",
      startDate: "2026-09-01",
    })
    expect(detail.issues).toBeUndefined()
  })

  test("list_milestones and set_issue_milestone stay on the issue's project", async () => {
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "issues:read",
      "issues:write",
    ])
    const project = await createProject(db, { actor, name: "Core" })
    const otherProject = await createProject(db, { actor, name: "Other" })
    const milestone = await createMilestone(db, {
      actor,
      name: "Alpha",
      projectId: project.id,
    })
    const foreign = await createMilestone(db, {
      actor,
      name: "Elsewhere",
      projectId: otherProject.id,
    })
    const outside = await seedOwner(db, { email: "mcp-ms-other@cinzel.local" })
    const hiddenProject = await createProject(db, {
      actor: outside.actor,
      name: "Hidden",
    })
    await createMilestone(db, {
      actor: outside.actor,
      name: "Secret",
      projectId: hiddenProject.id,
    })
    const issue = await createIssue(db, {
      actor,
      teamId,
      title: "Linked",
    })
    await setIssueProject(db, {
      actor,
      issueId: issue.id,
      projectId: project.id,
    })

    const listed = parseText(
      await runTool(
        byId("list_milestones"),
        { actor, db },
        { projectId: project.id },
      ),
    )
    expect(listed.items.map((row: { id: string }) => row.id)).toEqual([
      milestone.id,
    ])
    const linked = parseText(
      await runTool(
        byId("set_issue_milestone"),
        { actor, db },
        { issueId: issue.id, milestoneId: milestone.id },
      ),
    )
    expect(linked).toMatchObject({ id: issue.id, milestoneId: milestone.id })
    const issues = parseText(
      await runTool(byId("list_issues"), { actor, db }, {}),
    )
    expect(
      issues.items.find((row: { id: string }) => row.id === issue.id),
    ).toMatchObject({ milestoneId: milestone.id, milestoneName: "Alpha" })
    const mismatch = await runTool(
      byId("set_issue_milestone"),
      { actor, db },
      { issueId: issue.id, milestoneId: foreign.id },
    )
    expect(mismatch.isError).toBe(true)
    expect(parseText(mismatch)).toEqual({
      code: "VALIDATION",
      key: "errors.milestone.projectMismatch",
    })
    const hidden = await runTool(
      byId("list_milestones"),
      { actor, db },
      { projectId: hiddenProject.id },
    )
    expect(hidden.isError).toBe(true)
    expect(parseText(hidden)).toEqual({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
  })

  test("create_project accepts the strict input and writes through createProject", async () => {
    const input = byId("create_project").input
    expect(input.safeParse({ name: "Design System" }).success).toBe(true)
    expect(
      input.safeParse({
        description: "Pilot",
        name: "Design System",
        primaryTeamId: "team_1",
        priority: "low",
        startDate: "2026-01-01",
        targetDate: "2026-06-01",
      }).success,
    ).toBe(true)
    expect(
      input.safeParse({ name: "Design System", extra: true }).success,
    ).toBe(false)
    expect(input.safeParse({}).success).toBe(false)

    const { actor, db, teamId } = await seedAgent(["projects:write"])
    const result = await runTool(
      byId("create_project"),
      { actor, db },
      {
        description: "Pilot",
        name: "Design System",
        primaryTeamId: teamId,
        priority: "low",
      },
    )
    expect(result.isError).toBeUndefined()
    const created = parseText(result)
    expect(created.name).toBe("Design System")
    expect(created.primaryTeamId).toBe(teamId)
    expect(created.priority).toBe("low")
    expect(created.description).toBe("Pilot")
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorCredentialId: "key_1",
      actorKind: "ai_agent",
      actorUserId: actor.userId,
      issueId: null,
      targetType: "project",
      type: "project.created",
      workspaceId: actor.workspaceId,
    })

    const invalid = await runTool(
      byId("create_project"),
      { actor, db },
      {
        name: "Dates",
        startDate: "2026-06-01",
        targetDate: "2026-01-01",
      },
    )
    expect(invalid.isError).toBe(true)
    expect(parseText(invalid)).toEqual({
      code: "VALIDATION",
      key: "errors.project.startDateAfterTarget",
    })
  })

  test("create_project enforces the project planning date window in the input", async () => {
    const input = byId("create_project").input
    // The planning window the command enforces (`isProjectPlanningDate`):
    // a real civil date from 2000-01-01 up to the UTC day of now plus 20
    // years. The command also accepts `null`, so the schema does too.
    expect(
      input.safeParse({ name: "Dates", startDate: "1999-12-31" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ name: "Dates", targetDate: "2047-01-01" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ name: "Dates", targetDate: "2026-02-31" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ name: "Dates", startDate: "next week" }).success,
    ).toBe(false)
    expect(input.safeParse({ name: "Dates", startDate: null }).success).toBe(
      true,
    )
    expect(
      input.safeParse({
        name: "Dates",
        startDate: "2026-11-05",
        targetDate: "2027-06-01",
      }).success,
    ).toBe(true)

    const { actor, db } = await seedAgent(["projects:write"])
    const created = parseText(
      await runTool(
        byId("create_project"),
        { actor, db },
        {
          name: "Windowed Dates",
          startDate: "2026-11-05",
          targetDate: "2027-06-01",
        },
      ),
    )
    expect(created).toMatchObject({
      startDate: "2026-11-05",
      targetDate: "2027-06-01",
    })
  })

  test("update_project changes status and lead and clears a date through updateProject", async () => {
    const input = byId("update_project").input
    expect(input.safeParse({ projectId: "p1" }).success).toBe(true)
    expect(
      input.safeParse({
        description: "Pilot",
        leadUserId: "u2",
        name: "Renamed",
        projectId: "p1",
        priority: "low",
        startDate: "2027-01-04",
        status: "in_progress",
        targetDate: "2027-06-01",
      }).success,
    ).toBe(true)
    expect(input.safeParse({ projectId: "p1", status: "asap" }).success).toBe(
      false,
    )
    expect(
      input.safeParse({ projectId: "p1", targetDate: "2026-02-31" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ projectId: "p1", health: "on_track" }).success,
    ).toBe(false)
    expect(input.safeParse({}).success).toBe(false)

    // The command measures name/description after trim
    // (`normalizeProjectName`/`normalizeProjectDescription`), so the schema
    // does too: a name/description padded at the normalized limit passes and
    // is stored trimmed; a blank name does not.
    expect(input.safeParse({ projectId: "p1", name: "   " }).success).toBe(
      false,
    )
    expect(
      input.safeParse({ projectId: "p1", name: `  ${"x".repeat(80)}  ` })
        .success,
    ).toBe(true)
    expect(
      input.safeParse({ projectId: "p1", name: ` ${"x".repeat(81)} ` }).success,
    ).toBe(false)
    expect(
      input.safeParse({
        projectId: "p1",
        description: `  ${"x".repeat(20_000)}  `,
      }).success,
    ).toBe(true)
    // The planning window the command enforces (`isProjectPlanningDate`):
    expect(
      input.safeParse({ projectId: "p1", startDate: "1999-12-31" }).success,
    ).toBe(false)
    expect(
      input.safeParse({ projectId: "p1", targetDate: "2047-01-01" }).success,
    ).toBe(false)
    expect(
      input.safeParse({
        projectId: "p1",
        startDate: "2027-01-04",
        targetDate: "2027-06-01",
      }).success,
    ).toBe(true)

    const { actor, db } = await seedAgent(["workspace:read", "projects:write"])
    const created = parseText(
      await runTool(
        byId("create_project"),
        { actor, db },
        {
          name: "Import Release",
          priority: "none",
          targetDate: "2027-06-01",
        },
      ),
    )
    const paddedName = `  ${"x".repeat(80)}  `
    const updated = await runTool(
      byId("update_project"),
      { actor, db },
      {
        leadUserId: actor.userId,
        name: paddedName,
        projectId: created.id,
        status: "in_progress",
        targetDate: null,
      },
    )
    expect(updated.isError).toBeUndefined()
    expect(parseText(updated)).toMatchObject({
      leadUserId: actor.userId,
      name: "x".repeat(80),
      status: "in_progress",
      targetDate: null,
    })
    const read = parseText(
      await runTool(
        byId("get_project"),
        { actor, db },
        { projectId: created.id },
      ),
    )
    expect(read.project).toMatchObject({
      leadUserId: actor.userId,
      name: "x".repeat(80),
      status: "in_progress",
      targetDate: null,
    })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "project.updated",
    ])
    expect(events[1]).toMatchObject({
      actorCredentialId: "key_1",
      actorKind: "ai_agent",
      type: "project.updated",
    })

    const invalid = await runTool(
      byId("update_project"),
      { actor, db },
      { projectId: created.id, status: "asap" },
    )
    expect(invalid.isError).toBe(true)
    expect(parseText(invalid)).toEqual({
      code: "VALIDATION",
      key: "errors.project.statusInvalid",
    })
  })

  test("view tools create, list, update and delete through the commands with the human query validator", async () => {
    const createInput = byId("create_view").input
    expect(
      createInput.safeParse({
        name: "Open bugs",
        query: { priority: ["high"], status: ["todo"] },
        visibility: "workspace",
      }).success,
    ).toBe(true)
    expect(
      createInput.safeParse({ name: "x", query: {}, visibility: "team" })
        .success,
    ).toBe(true)
    expect(
      createInput.safeParse({
        name: "x",
        query: { status: ["asap"] },
        visibility: "workspace",
      }).success,
    ).toBe(false)
    expect(
      createInput.safeParse({
        name: "x".repeat(61),
        query: {},
        visibility: "workspace",
      }).success,
    ).toBe(false)
    expect(
      createInput.safeParse({
        name: "x",
        query: {},
        visibility: "public",
      }).success,
    ).toBe(false)
    expect(createInput.safeParse({}).success).toBe(false)

    const { actor, db } = await seedAgent(["workspace:read", "views:write"])
    const created = parseText(
      await runTool(
        byId("create_view"),
        { actor, db },
        {
          description: "Bugs to pick",
          name: "Open bugs",
          query: { priority: ["high"], status: ["todo"] },
          visibility: "workspace",
        },
      ),
    )
    expect(created).toMatchObject({
      description: "Bugs to pick",
      name: "Open bugs",
      query: { priority: ["high"], status: ["todo"] },
      visibility: "workspace",
    })
    const viewEvents = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(viewEvents).toHaveLength(1)
    expect(viewEvents[0]).toMatchObject({
      actorCredentialId: "key_1",
      actorKind: "ai_agent",
      type: "view.created",
    })
    const listed = parseText(
      await runTool(byId("list_views"), { actor, db }, {}),
    )
    expect(listed.items.map((item: { id: string }) => item.id)).toEqual([
      created.id,
    ])

    const updated = parseText(
      await runTool(
        byId("update_view"),
        { actor, db },
        {
          name: "Open high bugs",
          query: { status: ["todo"] },
          viewId: created.id,
        },
      ),
    )
    expect(updated).toMatchObject({
      name: "Open high bugs",
      query: { status: ["todo"] },
    })
    const reread = parseText(
      await runTool(byId("list_views"), { actor, db }, {}),
    )
    expect(reread.items[0]).toMatchObject({
      name: "Open high bugs",
      query: { status: ["todo"] },
    })

    const deleted = await runTool(
      byId("delete_view"),
      { actor, db },
      { viewId: created.id },
    )
    expect(deleted.isError).toBeUndefined()
    expect(parseText(deleted)).toEqual({ id: created.id })
    const after = parseText(
      await runTool(byId("list_views"), { actor, db }, {}),
    )
    expect(after.items).toEqual([])
    const audit = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.targetId, created.id))
    expect(audit.map((event) => event.type)).toEqual([
      "view.created",
      "view.updated",
      "view.deleted",
    ])
    for (const event of audit) {
      expect(event).toMatchObject({
        actorCredentialId: "key_1",
        actorKind: "ai_agent",
      })
    }

    // The transport defers to the same validator the human path runs:
    const invalid = await runTool(
      byId("create_view"),
      { actor, db },
      { name: "Bad", query: { status: ["asap"] }, visibility: "workspace" },
    )
    expect(invalid.isError).toBe(true)
    expect(parseText(invalid)).toEqual({
      code: "VALIDATION",
      key: "errors.view.queryInvalid",
    })
  })

  test("another member's personal view is invisible and other workspaces are out of reach", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const colleague = await seedMember(db, {
      email: "view-colleague@cinzel.local",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const actor: McpActor = {
      ...colleague.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["projects:write", "views:write", "workspace:read"],
    }

    const personal = await createView(db, {
      actor: owner.actor,
      name: "Colleague's private view",
      query: { status: ["backlog"] },
      visibility: "personal",
    })
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Team triage",
      query: {},
      teamId: owner.teamId,
      visibility: "team",
    })

    const listed = parseText(
      await runTool(byId("list_views"), { actor, db }, {}),
    )
    const names = listed.items.map((item: { name: string }) => item.name)
    expect(names).not.toContain("Colleague's private view")
    expect(names).toContain("Team triage")

    const hiddenUpdate = await runTool(
      byId("update_view"),
      { actor, db },
      { name: "Stolen", viewId: personal.id },
    )
    expect(hiddenUpdate.isError).toBe(true)
    expect(parseText(hiddenUpdate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.view.notFound",
    })
    const hiddenDelete = await runTool(
      byId("delete_view"),
      { actor, db },
      { viewId: personal.id },
    )
    expect(hiddenDelete.isError).toBe(true)
    expect(parseText(hiddenDelete)).toEqual({
      code: "NOT_FOUND",
      key: "errors.view.notFound",
    })

    // Visible but owned by someone else and the actor cannot administer:
    const sharedUpdate = await runTool(
      byId("update_view"),
      { actor, db },
      { name: "Not yours", viewId: shared.id },
    )
    expect(sharedUpdate.isError).toBe(true)
    expect(parseText(sharedUpdate)).toEqual({
      code: "FORBIDDEN",
      key: "errors.view.forbidden",
    })

    const other = await seedOwner(db, { email: "other-workspace@cinzel.local" })
    const otherProject = await createProject(db, {
      actor: other.actor,
      name: "Foreign project",
    })
    const refusedProject = await runTool(
      byId("update_project"),
      { actor, db },
      { projectId: otherProject.id, status: "completed" },
    )
    expect(refusedProject.isError).toBe(true)
    expect(parseText(refusedProject)).toEqual({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
    const otherView = await createView(db, {
      actor: other.actor,
      name: "Foreign view",
      query: {},
      visibility: "workspace",
    })
    const refusedView = await runTool(
      byId("delete_view"),
      { actor, db },
      { viewId: otherView.id },
    )
    expect(refusedView.isError).toBe(true)
    expect(parseText(refusedView)).toEqual({
      code: "NOT_FOUND",
      key: "errors.view.notFound",
    })
  })

  test("create_issue writes through createIssue and audits the ai_agent actor", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const result = await runTool(
      byId("create_issue"),
      { actor, db },
      { teamId, title: "Via MCP", kind: "bug", priority: "high" },
    )
    expect(result.isError).toBeUndefined()
    const created = parseText(result)
    expect(created.key).toBe("PLA-1")
    expect(result.structuredContent).toMatchObject({ key: "PLA-1" })

    // Mutation captured: a tool bypassing recordActivity or dropping
    // `kind`/`credentialId` from the actor would leave the audit trail human.
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.issueId, created.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorCredentialId: "key_1",
      actorKind: "ai_agent",
      actorUserId: actor.userId,
      type: "issue.created",
    })
  })

  test("get_issue resolves by key and returns comments and activity", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "T" },
      ),
    )
    await runTool(
      byId("add_comment"),
      { actor, db },
      { issueId: created.id, body: "hello" },
    )
    const result = await runTool(
      byId("get_issue"),
      { actor, db },
      { key: "pla-1" },
    )
    const data = parseText(result)
    expect(data.issue.id).toBe(created.id)
    expect(data.comments.map((row: { body: string }) => row.body)).toEqual([
      "hello",
    ])
    expect(data.activity.map((row: { type: string }) => row.type)).toEqual([
      "issue.created",
      "issue.commented",
    ])
  })

  test("update_comment edits through the command and audits the ai_agent actor", async () => {
    // Mutation captured: a tool that bypasses editComment or drops the audit
    // fields would leave the trail without the credential or the no-body rule.
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Comentários MCP" },
      ),
    )
    const added = parseText(
      await runTool(
        byId("add_comment"),
        { actor, db },
        { body: "primeira versão", issueId: created.id },
      ),
    )
    const result = await runTool(
      byId("update_comment"),
      { actor, db },
      { body: "segunda versão", commentId: added.id },
    )
    expect(result.isError).toBeUndefined()
    expect(parseText(result)).toEqual({ edited: true, id: added.id })
    // get_issue now carries updatedAt/deletedAt per comment.
    const detail = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: created.id }),
    )
    expect(detail.comments).toHaveLength(1)
    expect(detail.comments[0]).toMatchObject({
      body: "segunda versão",
      deletedAt: null,
      id: added.id,
    })
    expect(detail.comments[0].updatedAt).toBeTruthy()
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "comment.updated"))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorCredentialId: "key_1",
      actorKind: "ai_agent",
      actorUserId: actor.userId,
    })
    expect(JSON.parse(events[0].payload)).toEqual({})
  })

  test("delete_comment follows the author/admin rule and wipes the body", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "T" },
      ),
    )
    const added = parseText(
      await runTool(
        byId("add_comment"),
        { actor, db },
        { body: "texto secreto", issueId: created.id },
      ),
    )
    // A plain member key is neither the author nor an admin: refused.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    const memberActor: McpActor = {
      ...member.actor,
      credentialId: "key_2",
      kind: "ai_agent",
      scopes: ["issues:write"],
    }
    const refused = await runTool(
      byId("delete_comment"),
      { actor: memberActor, db },
      { commentId: added.id },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "FORBIDDEN",
      key: "errors.workspace.forbidden",
    })
    // The author's own key deletes: the body is emptied and the event is
    // recorded without it.
    const result = await runTool(
      byId("delete_comment"),
      { actor, db },
      { commentId: added.id },
    )
    expect(result.isError).toBeUndefined()
    expect(parseText(result)).toEqual({ deleted: true, id: added.id })
    const detail = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: created.id }),
    )
    expect(detail.comments[0]).toMatchObject({
      body: "",
      deletedAt: expect.anything(),
      id: added.id,
    })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "comment.deleted"))
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0].payload)).toEqual({})
  })

  test("get_project only carries issues when the key also has issues:read", async () => {
    // Review P1: `get_project` is a workspace:read tool, so returning the
    // linked issues unconditionally let a key without issues:read enumerate
    // issue data the catalog otherwise hides (get_issue/list_issues absent).
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "issues:read",
      "issues:write",
    ])
    // No MCP tool creates projects yet; seed one through the command.
    const project = await createProject(db, { actor, name: "Core" })
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Linked" },
      ),
    )
    await runTool(
      byId("set_issue_project"),
      { actor, db },
      { issueId: created.id, projectId: project.id },
    )

    const withIssues = parseText(
      await runTool(
        byId("get_project"),
        { actor, db },
        { projectId: project.id },
      ),
    )
    expect(withIssues.project.id).toBe(project.id)
    expect(withIssues.issues.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])

    const readOnly = { ...actor, scopes: ["workspace:read" as const] }
    const result = await runTool(
      byId("get_project"),
      { actor: readOnly, db },
      { projectId: project.id },
    )
    expect(result.isError).toBeUndefined()
    const withoutIssues = parseText(result)
    expect(withoutIssues.project.id).toBe(project.id)
    expect(withoutIssues).not.toHaveProperty("issues")
    expect(result.content[0]?.text).not.toContain("Linked")
    expect(result.content[0]?.text).not.toContain(created.id)
  })

  test("get_workspace returns the bound workspace, role, teams and members", async () => {
    const { actor, db } = await seedAgent(["workspace:read"])
    const data = parseText(
      await runTool(byId("get_workspace"), { actor, db }, {}),
    )
    expect(data.workspace).toEqual({
      id: actor.workspaceId,
      name: "Acme Engineering",
      slug: "acme-engineering",
    })
    expect(data.role).toBe("owner")
    expect(data.teams.map((row: { key: string }) => row.key)).toEqual(["PLA"])
    // Read-only mirror of `team.color`/`team.icon` (VP-037/038).
    expect(data.teams[0]).toMatchObject({
      color: teamColor(data.teams[0].id),
      icon: "users",
    })
    expect(data.members.map((row: { id: string }) => row.id)).toEqual([
      actor.userId,
    ])
  })

  test("list_issues mine filters by the key owner", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const a = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "A" },
      ),
    )
    await runTool(byId("create_issue"), { actor, db }, { teamId, title: "B" })
    await runTool(
      byId("assign_issue"),
      { actor, db },
      { issueId: a.id, assigneeUserId: actor.userId },
    )
    const mine = parseText(
      await runTool(byId("list_issues"), { actor, db }, { mine: true }),
    )
    expect(mine.items.map((row: { id: string }) => row.id)).toEqual([a.id])
    const all = parseText(await runTool(byId("list_issues"), { actor, db }, {}))
    expect(all.items).toHaveLength(2)
    // The same row aggregates the list and the board read (read-only).
    expect(mine.items[0]).toMatchObject({
      assigneeName: "Owner",
      assigneeUserId: actor.userId,
      blockedByCount: 0,
      cycleName: null,
      cycleNumber: null,
      labels: [],
      milestoneId: null,
      milestoneName: null,
      parentKey: null,
      projectName: null,
      subIssueCount: 0,
      subIssueDoneCount: 0,
    })
    expect(typeof mine.items[0].createdAt).toBe("string")
  })

  test("list_issues filters by createdBy, milestone and not, and keeps assigneeUserId", async () => {
    // Mutation captured: ignoring `not` would return the issue on the
    // milestone; ignoring createdBy would return the member's issue.
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const member = await seedMember(db, {
      role: "member",
      workspaceId: actor.workspaceId,
    })
    const project = await createProject(db, { actor, name: "Core" })
    const milestone = await createMilestone(db, {
      actor,
      name: "Alpha",
      projectId: project.id,
    })
    const onIt = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "On milestone" },
      ),
    )
    const offIt = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Off milestone" },
      ),
    )
    const memberIssue = await createIssue(db, {
      actor: member.actor,
      teamId,
      title: "Member loose",
    })
    await runTool(
      byId("set_issue_project"),
      { actor, db },
      { issueId: onIt.id, projectId: project.id },
    )
    await runTool(
      byId("set_issue_milestone"),
      { actor, db },
      { issueId: onIt.id, milestoneId: milestone.id },
    )

    const excluded = parseText(
      await runTool(
        byId("list_issues"),
        { actor, db },
        {
          createdBy: ["me"],
          milestone: [milestone.id],
          not: ["milestone"],
        },
      ),
    )
    const excludedIds = excluded.items.map((row: { id: string }) => row.id)
    expect(excludedIds).toContain(offIt.id)
    expect(excludedIds).not.toContain(onIt.id)
    expect(excludedIds).not.toContain(memberIssue.id)
    expect(
      excluded.items.every(
        (row: { createdByUserId: string; milestoneId: string | null }) =>
          row.createdByUserId === actor.userId &&
          row.milestoneId !== milestone.id,
      ),
    ).toBe(true)

    const included = parseText(
      await runTool(
        byId("list_issues"),
        { actor, db },
        { milestone: [milestone.id] },
      ),
    )
    expect(included.items.map((row: { id: string }) => row.id)).toEqual([
      onIt.id,
    ])

    await runTool(
      byId("assign_issue"),
      { actor, db },
      { assigneeUserId: actor.userId, issueId: offIt.id },
    )
    const viaShortcut = parseText(
      await runTool(
        byId("list_issues"),
        { actor, db },
        { assigneeUserId: actor.userId, teamId },
      ),
    )
    expect(viaShortcut.items.map((row: { id: string }) => row.id)).toEqual([
      offIt.id,
    ])
  })

  test("update_issue_due_date, update_issue_estimate and set_issue_parent write through the commands", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const issue = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Dated" },
      ),
    )
    const parent = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Parent" },
      ),
    )

    const dated = parseText(
      await runTool(
        byId("update_issue_due_date"),
        { actor, db },
        {
          dueDate: "2026-10-15",
          issueId: issue.id,
        },
      ),
    )
    expect(dated).toEqual({ dueDate: "2026-10-15", id: issue.id })
    const estimated = parseText(
      await runTool(
        byId("update_issue_estimate"),
        { actor, db },
        {
          estimate: 13,
          issueId: issue.id,
        },
      ),
    )
    expect(estimated).toEqual({ estimate: 13, id: issue.id })
    const nested = parseText(
      await runTool(
        byId("set_issue_parent"),
        { actor, db },
        {
          issueId: issue.id,
          parentId: parent.id,
        },
      ),
    )
    expect(nested).toEqual({ id: issue.id, parentId: parent.id })

    // The transfer reads the destination back through get_issue.
    const fetched = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: issue.id }),
    )
    expect(fetched.issue).toMatchObject({
      dueDate: "2026-10-15",
      estimate: 13,
      parent: { id: parent.id, key: parent.key, title: "Parent" },
      parentId: parent.id,
    })

    // Mutation captured: a tool bypassing recordActivity or dropping `kind`
    // would leave these writes unaudited or human-shaped.
    const written = (
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, issue.id))
    ).filter((row) => row.type !== "issue.created")
    expect(written.map((row) => row.type)).toEqual([
      "issue.due_date_changed",
      "issue.estimate_changed",
      "issue.parent_changed",
    ])
    expect(written.every((row) => row.actorKind === "ai_agent")).toBe(true)
    expect(written.every((row) => row.actorCredentialId === "key_1")).toBe(true)

    // Clearing with null goes through the same commands.
    const clearedDate = parseText(
      await runTool(
        byId("update_issue_due_date"),
        { actor, db },
        {
          dueDate: null,
          issueId: issue.id,
        },
      ),
    )
    expect(clearedDate).toEqual({ dueDate: null, id: issue.id })
    const clearedEstimate = parseText(
      await runTool(
        byId("update_issue_estimate"),
        { actor, db },
        {
          estimate: null,
          issueId: issue.id,
        },
      ),
    )
    expect(clearedEstimate).toEqual({ estimate: null, id: issue.id })
    const unparented = parseText(
      await runTool(
        byId("set_issue_parent"),
        { actor, db },
        {
          issueId: issue.id,
          parentId: null,
        },
      ),
    )
    expect(unparented).toEqual({ id: issue.id, parentId: null })
    const cleared = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: issue.id }),
    )
    expect(cleared.issue).toMatchObject({
      dueDate: null,
      estimate: null,
      parent: null,
      parentId: null,
    })
  })

  test("the new issue property tools mirror the command validation and defer to it", async () => {
    const dueDate = byId("update_issue_due_date").input
    expect(
      dueDate.safeParse({ dueDate: "2026-10-15", issueId: "i" }).success,
    ).toBe(true)
    expect(dueDate.safeParse({ dueDate: null, issueId: "i" }).success).toBe(
      true,
    )
    // `2026-02-31` matches the shape but is not a calendar day, exactly like
    // parseDueDate refuses it.
    expect(
      dueDate.safeParse({ dueDate: "2026-02-31", issueId: "i" }).success,
    ).toBe(false)
    expect(
      dueDate.safeParse({ dueDate: "01/10/2026", issueId: "i" }).success,
    ).toBe(false)
    expect(dueDate.safeParse({ dueDate: 20261015, issueId: "i" }).success).toBe(
      false,
    )

    const estimate = byId("update_issue_estimate").input
    expect(estimate.safeParse({ estimate: 0, issueId: "i" }).success).toBe(true)
    expect(estimate.safeParse({ estimate: 100, issueId: "i" }).success).toBe(
      true,
    )
    expect(estimate.safeParse({ estimate: null, issueId: "i" }).success).toBe(
      true,
    )
    expect(estimate.safeParse({ estimate: -1, issueId: "i" }).success).toBe(
      false,
    )
    expect(estimate.safeParse({ estimate: 1.5, issueId: "i" }).success).toBe(
      false,
    )
    expect(estimate.safeParse({ estimate: 101, issueId: "i" }).success).toBe(
      false,
    )

    const parent = byId("set_issue_parent").input
    expect(parent.safeParse({ issueId: "i", parentId: "p" }).success).toBe(true)
    expect(parent.safeParse({ issueId: "i", parentId: null }).success).toBe(
      true,
    )
    expect(parent.safeParse({ issueId: "i", parentId: "" }).success).toBe(false)
    expect(
      parent.safeParse({ issueId: "i", parentId: "p", extra: true }).success,
    ).toBe(false)

    // runTool does not parse the schema, so the command stays the authority:
    // the AppError key, not the schema message, comes back.
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const issue = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Invalid" },
      ),
    )
    const badDate = await runTool(
      byId("update_issue_due_date"),
      { actor, db },
      {
        dueDate: "2026-02-31",
        issueId: issue.id,
      },
    )
    expect(badDate.isError).toBe(true)
    expect(parseText(badDate)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.dueDateInvalid",
    })
    const badEstimate = await runTool(
      byId("update_issue_estimate"),
      { actor, db },
      {
        estimate: -1,
        issueId: issue.id,
      },
    )
    expect(badEstimate.isError).toBe(true)
    expect(parseText(badEstimate)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.estimateInvalid",
    })
  })

  test("set_issue_parent refuses self-reference, cycles and another workspace", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const a = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "A" },
      ),
    )
    const b = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "B" },
      ),
    )

    const self = await runTool(
      byId("set_issue_parent"),
      { actor, db },
      {
        issueId: a.id,
        parentId: a.id,
      },
    )
    expect(self.isError).toBe(true)
    expect(parseText(self)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.parentSelf",
    })

    await runTool(
      byId("set_issue_parent"),
      { actor, db },
      {
        issueId: b.id,
        parentId: a.id,
      },
    )
    const cycle = await runTool(
      byId("set_issue_parent"),
      { actor, db },
      {
        issueId: a.id,
        parentId: b.id,
      },
    )
    expect(cycle.isError).toBe(true)
    expect(parseText(cycle)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.parentCycle",
    })

    const outside = await seedOwner(db, {
      email: "mcp-parent-other@cinzel.local",
    })
    const foreign = await createIssue(db, {
      actor: outside.actor,
      teamId: outside.teamId,
      title: "Foreign",
    })
    const hiddenParent = await runTool(
      byId("set_issue_parent"),
      { actor, db },
      {
        issueId: a.id,
        parentId: foreign.id,
      },
    )
    expect(hiddenParent.isError).toBe(true)
    expect(parseText(hiddenParent)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.parentInvalid",
    })

    // The other two tools see another workspace's issue as not found too.
    const hiddenDate = await runTool(
      byId("update_issue_due_date"),
      {
        actor,
        db,
      },
      {
        dueDate: "2026-10-15",
        issueId: foreign.id,
      },
    )
    expect(hiddenDate.isError).toBe(true)
    expect(parseText(hiddenDate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
    const hiddenEstimate = await runTool(
      byId("update_issue_estimate"),
      { actor, db },
      { estimate: 3, issueId: foreign.id },
    )
    expect(hiddenEstimate.isError).toBe(true)
    expect(parseText(hiddenEstimate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
  })

  test("milestone tools create, update, complete, reopen and delete through the commands", async () => {
    const { actor, db } = await seedAgent(["workspace:read", "projects:write"])
    const project = await createProject(db, { actor, name: "Milestones" })

    const created = parseText(
      await runTool(
        byId("create_milestone"),
        { actor, db },
        {
          description: "Phase one",
          name: "Alpha",
          projectId: project.id,
          targetDate: "2026-12-31",
        },
      ),
    )
    expect(created).toMatchObject({
      current: true,
      description: "Phase one",
      name: "Alpha",
      position: 0,
      projectId: project.id,
      status: "current",
      targetDate: "2026-12-31",
    })

    const updated = parseText(
      await runTool(
        byId("update_milestone"),
        { actor, db },
        {
          milestoneId: created.id,
          name: "Alpha revised",
          targetDate: null,
        },
      ),
    )
    expect(updated).toMatchObject({
      description: "Phase one",
      name: "Alpha revised",
      targetDate: null,
    })

    const completed = parseText(
      await runTool(
        byId("complete_milestone"),
        { actor, db },
        {
          milestoneId: created.id,
        },
      ),
    )
    expect(completed.completedAt).toBeTruthy()
    expect(completed).toMatchObject({ current: false, status: "completed" })

    // Completion is a fact, not a toggle: a second call changes nothing.
    const noop = parseText(
      await runTool(
        byId("complete_milestone"),
        { actor, db },
        {
          milestoneId: created.id,
        },
      ),
    )
    expect(noop.completedAt).toBe(completed.completedAt)

    const reopened = parseText(
      await runTool(
        byId("reopen_milestone"),
        { actor, db },
        {
          milestoneId: created.id,
        },
      ),
    )
    expect(reopened).toMatchObject({
      completedAt: null,
      current: true,
      status: "current",
    })

    const second = parseText(
      await runTool(
        byId("create_milestone"),
        { actor, db },
        {
          name: "Beta",
          projectId: project.id,
        },
      ),
    )
    // Alpha (reopened) is still the first open row, so Beta is upcoming.
    expect(second).toMatchObject({ position: 1, status: "upcoming" })

    const deleted = parseText(
      await runTool(
        byId("delete_milestone"),
        { actor, db },
        {
          milestoneId: created.id,
        },
      ),
    )
    expect(deleted).toEqual({ id: created.id })

    const listed = parseText(
      await runTool(
        byId("list_milestones"),
        { actor, db },
        {
          projectId: project.id,
        },
      ),
    )
    expect(
      listed.items.map((row: { id: string; status: string }) => [
        row.id,
        row.status,
      ]),
    ).toEqual([[second.id, "current"]])
  })

  test("cycle tools create the natural sequence, complete with rollover and clear the issue cycle", async () => {
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "projects:write",
      "issues:read",
      "issues:write",
    ])

    const one = parseText(
      await runTool(byId("create_cycle"), { actor, db }, { teamId }),
    )
    const two = parseText(
      await runTool(byId("create_cycle"), { actor, db }, { teamId }),
    )
    const three = parseText(
      await runTool(
        byId("create_cycle"),
        { actor, db },
        {
          endDate: "2027-06-28",
          name: "Summer",
          startDate: "2027-06-22",
          teamId,
        },
      ),
    )
    // The destination team is empty, so the natural sequence is 1, 2, 3.
    expect(one).toMatchObject({ completedAt: null, number: 1, teamId })
    expect(two).toMatchObject({ number: 2, teamId })
    expect(three).toMatchObject({ name: "Summer", number: 3, teamId })

    const listed = parseText(
      await runTool(byId("list_cycles"), { actor, db }, { teamId }),
    )
    // Newest first: the explicit June 2027 range, then the two suggested weeks.
    expect(listed.items.map((row: { number: number }) => row.number)).toEqual([
      3, 2, 1,
    ])
    expect(listed.items[0]).toMatchObject({
      completedAt: null,
      done: 0,
      endDate: "2027-06-28",
      name: "Summer",
      number: 3,
      scope: 0,
      startDate: "2027-06-22",
      teamId,
    })

    const issue = await createIssue(db, { actor, teamId, title: "In cycle" })
    const entered = parseText(
      await runTool(
        byId("set_issue_cycle"),
        { actor, db },
        {
          cycleId: one.id,
          issueId: issue.id,
        },
      ),
    )
    // The issue starts at todo, so entering a cycle does not promote it.
    expect(entered).toMatchObject({
      cycleId: one.id,
      id: issue.id,
      status: "todo",
    })

    const completed = parseText(
      await runTool(
        byId("complete_cycle"),
        { actor, db },
        {
          cycleId: one.id,
          rollover: "next",
        },
      ),
    )
    expect(completed.completedAt).toBeTruthy()
    expect(completed).toMatchObject({
      id: one.id,
      rolledOver: 1,
      targetId: two.id,
    })
    const moved = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: issue.id }),
    )
    expect(moved.issue).toMatchObject({ cycleId: two.id })

    const again = await runTool(
      byId("complete_cycle"),
      { actor, db },
      {
        cycleId: one.id,
        rollover: "backlog",
      },
    )
    expect(again.isError).toBe(true)
    expect(parseText(again)).toEqual({
      code: "VALIDATION",
      key: "errors.cycle.alreadyCompleted",
    })

    const cleared = parseText(
      await runTool(
        byId("set_issue_cycle"),
        { actor, db },
        {
          cycleId: null,
          issueId: issue.id,
        },
      ),
    )
    expect(cleared).toMatchObject({ cycleId: null, id: issue.id })
    const afterClear = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: issue.id }),
    )
    expect(afterClear.issue).toMatchObject({ cycleId: null })
  })

  test("milestone and cycle inputs mirror the command validation and defer to it", async () => {
    const milestoneName = byId("create_milestone").input
    // Whitespace-only and 81-character names are refused after trim, exactly
    // like normalizeMilestoneName; 80 passes both sides.
    expect(
      milestoneName.safeParse({ name: "   ", projectId: "p" }).success,
    ).toBe(false)
    expect(
      milestoneName.safeParse({ name: "x".repeat(81), projectId: "p" }).success,
    ).toBe(false)
    expect(
      milestoneName.safeParse({ name: "x".repeat(80), projectId: "p" }).success,
    ).toBe(true)
    expect(
      milestoneName.safeParse({
        description: "x".repeat(20_001),
        name: "A",
        projectId: "p",
      }).success,
    ).toBe(false)
    // Right shape, impossible day: the same isProjectTargetDate the command
    // uses in parseTargetDate.
    expect(
      milestoneName.safeParse({
        name: "A",
        projectId: "p",
        targetDate: "2026-02-31",
      }).success,
    ).toBe(false)
    expect(
      milestoneName.safeParse({ name: "A", projectId: "p", extra: true })
        .success,
    ).toBe(false)

    const cycleDates = byId("create_cycle").input
    // Inverted range, and a single date without its pair: refused like the
    // command's datesInvalid, while a valid pair and no dates both pass.
    expect(
      cycleDates.safeParse({
        endDate: "2026-10-11",
        startDate: "2026-10-18",
        teamId: "t",
      }).success,
    ).toBe(false)
    expect(
      cycleDates.safeParse({ startDate: "2026-10-12", teamId: "t" }).success,
    ).toBe(false)
    expect(
      cycleDates.safeParse({ endDate: "2026-10-11", teamId: "t" }).success,
    ).toBe(false)
    expect(
      cycleDates.safeParse({
        endDate: "2026-10-18",
        startDate: "2026-10-12",
        teamId: "t",
      }).success,
    ).toBe(true)
    expect(cycleDates.safeParse({ teamId: "t" }).success).toBe(true)

    // runTool does not parse the schema, so the command stays the authority:
    // the AppError key, not the schema message, comes back.
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "projects:write",
    ])
    const project = await createProject(db, { actor, name: "Invalid" })
    const badDate = await runTool(
      byId("create_milestone"),
      { actor, db },
      {
        name: "A",
        projectId: project.id,
        targetDate: "2026-02-31",
      },
    )
    expect(badDate.isError).toBe(true)
    expect(parseText(badDate)).toEqual({
      code: "VALIDATION",
      key: "errors.milestone.targetDateInvalid",
    })

    const first = parseText(
      await runTool(byId("create_cycle"), { actor, db }, { teamId }),
    )
    const overlap = await runTool(
      byId("create_cycle"),
      { actor, db },
      {
        endDate: first.endDate,
        startDate: first.startDate,
        teamId,
      },
    )
    expect(overlap.isError).toBe(true)
    expect(parseText(overlap)).toEqual({
      code: "VALIDATION",
      key: "errors.cycle.overlap",
    })
  })

  test("milestone and cycle tools refuse another workspace's records", async () => {
    const { actor, db, teamId } = await seedAgent([
      "workspace:read",
      "projects:write",
      "issues:read",
      "issues:write",
    ])
    const project = await createProject(db, { actor, name: "Mine" })
    const milestone = await createMilestone(db, {
      actor,
      name: "Mine",
      projectId: project.id,
    })
    const cycle = parseText(
      await runTool(byId("create_cycle"), { actor, db }, { teamId }),
    )
    const issue = await createIssue(db, { actor, teamId, title: "Mine" })

    // Control: the actor's own records pass.
    const own = parseText(
      await runTool(
        byId("complete_milestone"),
        { actor, db },
        {
          milestoneId: milestone.id,
        },
      ),
    )
    expect(own).toMatchObject({ id: milestone.id, status: "completed" })

    const outside = await seedOwner(db, {
      email: "mcp-cycle-other@cinzel.local",
    })
    const hiddenProject = await createProject(db, {
      actor: outside.actor,
      name: "Hidden",
    })
    const hiddenMilestone = await createMilestone(db, {
      actor: outside.actor,
      name: "Hidden",
      projectId: hiddenProject.id,
    })
    const hiddenCycle = await createCycle(db, {
      actor: outside.actor,
      teamId: outside.teamId,
    })
    const hiddenIssue = await createIssue(db, {
      actor: outside.actor,
      teamId: outside.teamId,
      title: "Hidden",
    })

    const hiddenProjectCreate = await runTool(
      byId("create_milestone"),
      {
        actor,
        db,
      },
      {
        name: "X",
        projectId: hiddenProject.id,
      },
    )
    expect(hiddenProjectCreate.isError).toBe(true)
    expect(parseText(hiddenProjectCreate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })

    const hiddenMilestoneUpdate = await runTool(
      byId("update_milestone"),
      {
        actor,
        db,
      },
      {
        milestoneId: hiddenMilestone.id,
        name: "X",
      },
    )
    expect(hiddenMilestoneUpdate.isError).toBe(true)
    expect(parseText(hiddenMilestoneUpdate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.milestone.notFound",
    })

    const hiddenTeamList = await runTool(
      byId("list_cycles"),
      { actor, db },
      {
        teamId: outside.teamId,
      },
    )
    expect(hiddenTeamList.isError).toBe(true)
    expect(parseText(hiddenTeamList)).toEqual({
      code: "NOT_FOUND",
      key: "errors.team.notFound",
    })

    const hiddenCycleComplete = await runTool(
      byId("complete_cycle"),
      {
        actor,
        db,
      },
      {
        cycleId: hiddenCycle.id,
        rollover: "backlog",
      },
    )
    expect(hiddenCycleComplete.isError).toBe(true)
    expect(parseText(hiddenCycleComplete)).toEqual({
      code: "NOT_FOUND",
      key: "errors.cycle.notFound",
    })

    // A foreign cycle never enters the issue...
    const foreignCycle = await runTool(
      byId("set_issue_cycle"),
      { actor, db },
      {
        cycleId: hiddenCycle.id,
        issueId: issue.id,
      },
    )
    expect(foreignCycle.isError).toBe(true)
    expect(parseText(foreignCycle)).toEqual({
      code: "NOT_FOUND",
      key: "errors.cycle.notFound",
    })

    // ...and a foreign issue never moves into this cycle.
    const foreignIssue = await runTool(
      byId("set_issue_cycle"),
      { actor, db },
      {
        cycleId: cycle.id,
        issueId: hiddenIssue.id,
      },
    )
    expect(foreignIssue.isError).toBe(true)
    expect(parseText(foreignIssue)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
  })

  test("label tools write through the commands and list_labels reads the state back", async () => {
    const { actor, db } = await seedAgent(["issues:read", "issues:write"])
    const created = parseText(
      await runTool(
        byId("create_label"),
        { actor, db },
        {
          color: "green",
          description: "MCP label",
          name: "Grotesco",
        },
      ),
    )
    expect(created).toEqual({
      archivedAt: null,
      color: "green",
      description: "MCP label",
      id: expect.any(String),
      name: "Grotesco",
    })

    // The transfer reads the destination back through the read tool.
    const listed = parseText(
      await runTool(byId("list_labels"), { actor, db }, {}),
    )
    expect(listed.items).toEqual([
      expect.objectContaining({
        archivedAt: null,
        color: "green",
        description: "MCP label",
        id: created.id,
        name: "Grotesco",
      }),
    ])

    const updated = parseText(
      await runTool(
        byId("update_label"),
        { actor, db },
        {
          color: "blue",
          labelId: created.id,
          name: "Grotesco",
        },
      ),
    )
    expect(updated).toMatchObject({
      color: "blue",
      id: created.id,
      name: "Grotesco",
    })

    const archived = parseText(
      await runTool(
        byId("archive_label"),
        { actor, db },
        {
          labelId: created.id,
        },
      ),
    )
    expect(archived).toEqual({
      archivedAt: expect.any(String),
      id: created.id,
    })

    // Archived labels leave the default list and only return with
    // includeArchived; archiving again is a no-op that returns the same row.
    const without = parseText(
      await runTool(byId("list_labels"), { actor, db }, {}),
    )
    expect(without.items).toEqual([])
    const withArchived = parseText(
      await runTool(
        byId("list_labels"),
        { actor, db },
        { includeArchived: true },
      ),
    )
    expect(withArchived.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])
    expect(withArchived.items[0]).toMatchObject({
      archivedAt: expect.any(String),
      name: "Grotesco",
    })
    const rearchived = parseText(
      await runTool(
        byId("archive_label"),
        { actor, db },
        {
          labelId: created.id,
        },
      ),
    )
    expect(rearchived).toEqual(archived)

    // Mutation captured: a tool bypassing recordActivity or dropping `kind`
    // would leave these writes unaudited or human-shaped.
    const events = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.targetId, created.id),
          eq(activityEvent.targetType, "label"),
        ),
      )
    expect(events.map((event) => event.type)).toEqual([
      "label.created",
      "label.updated",
      "label.archived",
    ])
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
    expect(events.every((event) => event.actorCredentialId === "key_1")).toBe(
      true,
    )
  })

  test("set_issue_labels replaces the issue's set and get_issue reads it back", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const issue = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: "Labeled",
        },
      ),
    )
    const a = await createLabel(db, { actor, name: "Alpha" })
    const b = await createLabel(db, { actor, name: "Beta" })
    const set = parseText(
      await runTool(
        byId("set_issue_labels"),
        { actor, db },
        {
          issueId: issue.id,
          labelIds: [a.id, b.id],
        },
      ),
    )
    expect(set.id).toBe(issue.id)
    expect([...set.labelIds].sort()).toEqual([a.id, b.id].sort())
    const fetched = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: issue.id }),
    )
    expect(
      fetched.issue.labels.map((row: { id: string }) => row.id).sort(),
    ).toEqual([a.id, b.id].sort())

    // An empty set clears the labels; both replacements land as audited
    // issue events, one per replacement.
    const cleared = parseText(
      await runTool(
        byId("set_issue_labels"),
        { actor, db },
        {
          issueId: issue.id,
          labelIds: [],
        },
      ),
    )
    expect(cleared).toEqual({ id: issue.id, labelIds: [] })
    const events = (
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, issue.id))
    ).filter((event) => event.type === "issue.labels_changed")
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
  })

  test("relation tools write through the commands and list reads both directions", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const a = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "A" },
      ),
    )
    const b = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "B" },
      ),
    )
    const added = parseText(
      await runTool(
        byId("add_issue_relation"),
        { actor, db },
        {
          issueId: a.id,
          relatedIssueId: b.id,
          type: "blocks",
        },
      ),
    )
    expect(added).toEqual({
      id: expect.any(String),
      issueId: a.id,
      relatedIssueId: b.id,
      type: "blocks",
    })

    const outgoing = parseText(
      await runTool(
        byId("list_issue_relations"),
        { actor, db },
        {
          issueId: a.id,
        },
      ),
    )
    expect(outgoing.items).toEqual([
      {
        direction: "outgoing",
        id: added.id,
        issue: { id: b.id, key: b.key, status: "todo", title: "B" },
        type: "blocks",
      },
    ])
    const incoming = parseText(
      await runTool(
        byId("list_issue_relations"),
        { actor, db },
        {
          issueId: b.id,
        },
      ),
    )
    expect(incoming.items).toEqual([
      {
        direction: "incoming",
        id: added.id,
        issue: { id: a.id, key: a.key, status: "todo", title: "A" },
        type: "blocks",
      },
    ])

    const removed = parseText(
      await runTool(
        byId("remove_issue_relation"),
        { actor, db },
        {
          relationId: added.id,
        },
      ),
    )
    expect(removed).toEqual({ id: added.id })
    const after = parseText(
      await runTool(
        byId("list_issue_relations"),
        { actor, db },
        {
          issueId: a.id,
        },
      ),
    )
    expect(after.items).toEqual([])

    // duplicate also cancels the issue: the command's documented side
    // effect, so the agent sees it through the same read.
    const c = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "C" },
      ),
    )
    const d = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "D" },
      ),
    )
    await runTool(
      byId("add_issue_relation"),
      { actor, db },
      {
        issueId: c.id,
        relatedIssueId: d.id,
        type: "duplicate",
      },
    )
    const cancelled = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: c.id }),
    )
    expect(cancelled.issue.status).toBe("canceled")

    const events = (
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, a.id))
    ).filter((event) =>
      ["issue.relation_added", "issue.relation_removed"].includes(event.type),
    )
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
    expect(events.every((event) => event.actorCredentialId === "key_1")).toBe(
      true,
    )
  })

  test("label and relation tools mirror the command validation and stay in the workspace", async () => {
    const createInput = byId("create_label").input
    expect(createInput.safeParse({ name: "" }).success).toBe(false)
    expect(createInput.safeParse({ name: "   " }).success).toBe(false)
    expect(createInput.safeParse({ name: "x".repeat(41) }).success).toBe(false)
    expect(
      createInput.safeParse({ color: "magenta", name: "Ok" }).success,
    ).toBe(false)
    expect(
      createInput.safeParse({ description: "d".repeat(501), name: "Ok" })
        .success,
    ).toBe(false)

    const relationInput = byId("add_issue_relation").input
    expect(
      relationInput.safeParse({
        issueId: "i",
        relatedIssueId: "j",
        type: "blocks",
      }).success,
    ).toBe(true)
    expect(
      relationInput.safeParse({
        issueId: "i",
        relatedIssueId: "j",
        type: "weird",
      }).success,
    ).toBe(false)
    expect(
      relationInput.safeParse({
        issueId: "i",
        relatedIssueId: "i",
        type: "blocks",
      }).success,
    ).toBe(false)
    expect(
      relationInput.safeParse({
        issueId: "i",
        relatedIssueId: "j",
        type: "blocks",
        extra: true,
      }).success,
    ).toBe(false)

    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const issue = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "T" },
      ),
    )

    // runTool does not parse the schema, so the command stays the authority.
    const badName = await runTool(
      byId("create_label"),
      { actor, db },
      {
        name: "",
      },
    )
    expect(badName.isError).toBe(true)
    expect(parseText(badName)).toEqual({
      code: "VALIDATION",
      key: "errors.label.nameRequired",
    })
    const badColor = await runTool(
      byId("create_label"),
      { actor, db },
      {
        color: "magenta",
        name: "Ok",
      },
    )
    expect(parseText(badColor)).toEqual({
      code: "VALIDATION",
      key: "errors.label.colorInvalid",
    })
    const badType = await runTool(
      byId("add_issue_relation"),
      { actor, db },
      {
        issueId: issue.id,
        relatedIssueId: "missing",
        type: "weird",
      },
    )
    expect(parseText(badType)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.relationInvalid",
    })
    const selfRelation = await runTool(
      byId("add_issue_relation"),
      {
        actor,
        db,
      },
      {
        issueId: issue.id,
        relatedIssueId: issue.id,
        type: "blocks",
      },
    )
    expect(parseText(selfRelation)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.relationSelf",
    })

    // Duplicate pair: related is symmetric, so the reverse row is refused.
    const other = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "O" },
      ),
    )
    await runTool(
      byId("add_issue_relation"),
      { actor, db },
      {
        issueId: issue.id,
        relatedIssueId: other.id,
        type: "related",
      },
    )
    const duplicate = await runTool(
      byId("add_issue_relation"),
      { actor, db },
      {
        issueId: other.id,
        relatedIssueId: issue.id,
        type: "related",
      },
    )
    expect(parseText(duplicate)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.relationExists",
    })

    // Adding an archived label is refused by the command.
    const fresh = await createLabel(db, { actor, name: "Fresh" })
    await archiveLabel(db, { actor, labelId: fresh.id })
    const archivedAdd = await runTool(
      byId("set_issue_labels"),
      { actor, db },
      {
        issueId: issue.id,
        labelIds: [fresh.id],
      },
    )
    expect(parseText(archivedAdd)).toEqual({
      code: "VALIDATION",
      key: "errors.label.archived",
    })

    const outside = await seedOwner(db, {
      email: "mcp-label-other@cinzel.local",
    })
    const foreignLabel = await createLabel(db, {
      actor: outside.actor,
      name: "Foreign",
    })
    const hiddenUpdate = await runTool(
      byId("update_label"),
      { actor, db },
      {
        labelId: foreignLabel.id,
        name: "Nope",
      },
    )
    expect(hiddenUpdate.isError).toBe(true)
    expect(parseText(hiddenUpdate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.label.notFound",
    })
    const hiddenArchive = await runTool(
      byId("archive_label"),
      { actor, db },
      {
        labelId: foreignLabel.id,
      },
    )
    expect(parseText(hiddenArchive)).toEqual({
      code: "NOT_FOUND",
      key: "errors.label.notFound",
    })

    const foreign = await createIssue(db, {
      actor: outside.actor,
      teamId: outside.teamId,
      title: "Foreign issue",
    })
    const hiddenSet = await runTool(
      byId("set_issue_labels"),
      { actor, db },
      {
        issueId: foreign.id,
        labelIds: [],
      },
    )
    expect(parseText(hiddenSet)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
    const hiddenRelation = await runTool(
      byId("add_issue_relation"),
      {
        actor,
        db,
      },
      {
        issueId: issue.id,
        relatedIssueId: foreign.id,
        type: "blocks",
      },
    )
    expect(parseText(hiddenRelation)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })
    // A real relation in another workspace (created by the foreign actor) is
    // the generic not-found for the local actor, not an issue-specific one,
    // and the refusal leaves the relation in place.
    const foreignOther = await createIssue(db, {
      actor: outside.actor,
      teamId: outside.teamId,
      title: "Foreign other",
    })
    const foreignRelation = await addIssueRelation(db, {
      actor: outside.actor,
      issueId: foreign.id,
      relatedIssueId: foreignOther.id,
      type: "blocks",
    })
    const hiddenRemove = await runTool(
      byId("remove_issue_relation"),
      {
        actor,
        db,
      },
      {
        relationId: foreignRelation.id,
      },
    )
    expect(hiddenRemove.isError).toBe(true)
    expect(parseText(hiddenRemove)).toEqual({
      code: "NOT_FOUND",
      key: "errors.common.notFound",
    })
    // Read it back with the foreign workspace's own key: the relation
    // survived the refused removal.
    const foreignReader: McpActor = {
      ...outside.actor,
      credentialId: "key_foreign",
      kind: "ai_agent",
      scopes: ["issues:read"],
    }
    const stillThere = parseText(
      await runTool(
        byId("list_issue_relations"),
        { actor: foreignReader, db },
        {
          issueId: foreign.id,
        },
      ),
    )
    expect(stillThere.items.map((row: { id: string }) => row.id)).toEqual([
      foreignRelation.id,
    ])
  })

  test("AppError becomes isError with { code, key }; other errors hide the message", async () => {
    const { actor, db } = await seedAgent(["issues:read"])
    const notFound = await runTool(
      byId("get_issue"),
      { actor, db },
      { issueId: "missing" },
    )
    expect(notFound.isError).toBe(true)
    expect(parseText(notFound)).toEqual({
      code: "NOT_FOUND",
      key: "errors.issue.notFound",
    })

    const broken = {
      ...byId("list_inbox"),
      run: async () => {
        throw new Error("D1_ERROR: secret detail")
      },
    }
    const internal = await runTool(broken, { actor, db }, {})
    expect(internal.isError).toBe(true)
    expect(parseText(internal)).toEqual({ code: "INTERNAL" })
    expect(internal.content[0]?.text).not.toContain("secret")
  })

  test("move_issues_to_team moves the batch, aliases the old keys and answers its errors", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    // No MCP tool creates teams; seed the destination through the command.
    const dest = await createTeam(db, {
      actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const first = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "First to move" },
      ),
    )
    const second = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Second to move" },
      ),
    )

    const moved = parseText(
      await runTool(
        byId("move_issues_to_team"),
        { actor, db },
        { issueIds: [first.id, second.id], teamId: dest.id },
      ),
    )
    expect(moved.items).toEqual([
      { id: first.id, key: "AIE-1", number: 1, previousKey: "PLA-1" },
      { id: second.id, key: "AIE-2", number: 2, previousKey: "PLA-2" },
    ])

    // The old key answers through its permanent alias with the current key.
    const byOldKey = parseText(
      await runTool(byId("get_issue"), { actor, db }, { key: "PLA-1" }),
    )
    expect(byOldKey.issue.id).toBe(first.id)
    expect(byOldKey.issue.key).toBe("AIE-1")

    const badTeam = await runTool(
      byId("move_issues_to_team"),
      { actor, db },
      { issueIds: [first.id], teamId: "missing-team" },
    )
    expect(badTeam.isError).toBe(true)
    expect(parseText(badTeam)).toEqual({
      code: "NOT_FOUND",
      key: "errors.team.notFound",
    })

    const tooMany = await runTool(
      byId("move_issues_to_team"),
      { actor, db },
      {
        issueIds: Array.from({ length: 201 }, (_, index) => `id-${index}`),
        teamId: dest.id,
      },
    )
    expect(tooMany.isError).toBe(true)
    expect(parseText(tooMany)).toEqual({
      code: "VALIDATION",
      key: "errors.issue.tooManyIssues",
    })
  })
})

describe("the request deadline", () => {
  // A tool that never settles held its SSE response (and an EdgeR process
  // slot) open until the client gave up; two of them took production down
  // on 2026-10-10. The deadline must end the call with TIMEOUT.
  const stuck = {
    description:
      "A tool whose work never settles, standing in for a hung call.",
    id: "stuck_tool",
    input: z.object({}),
    run: () => new Promise<never>(() => undefined),
    scope: "issues:read",
    title: "Stuck",
  } as unknown as Parameters<typeof runTool>[0]

  test("a call that never settles answers TIMEOUT when the deadline aborts", async () => {
    const { actor, db } = await seedAgent([...API_SCOPES])
    const controller = new AbortController()
    const pending = runTool(stuck, { actor, db, signal: controller.signal }, {})
    controller.abort()
    const result = await pending
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toEqual({
      code: "TIMEOUT",
      key: "errors.common.timeout",
    })
  })

  test("an already expired deadline answers TIMEOUT without waiting", async () => {
    const { actor, db } = await seedAgent([...API_SCOPES])
    const result = await runTool(
      stuck,
      { actor, db, signal: AbortSignal.abort() },
      {},
    )
    expect(result.structuredContent).toEqual({
      code: "TIMEOUT",
      key: "errors.common.timeout",
    })
  })

  test("a call that settles before the deadline keeps its result", async () => {
    const { actor, db } = await seedAgent([...API_SCOPES])
    const controller = new AbortController()
    const result = await runTool(
      { ...stuck, run: async () => ({ ok: true }) },
      { actor, db, signal: controller.signal },
      {},
    )
    controller.abort()
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual({ ok: true })
  })
})
