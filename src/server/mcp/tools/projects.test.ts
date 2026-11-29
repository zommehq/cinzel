import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createIssue } from "@/server/commands/issue"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool } from "../../mcp-tools"
import { PROJECT_TOOLS } from "./projects"

const base = "https://cinzel.example"
const slug = "ws-slug"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return {
    actor,
    db,
    teamId: seeded.teamId,
    workspaceId: seeded.workspaceId,
  }
}

function byId(id: string) {
  const item = PROJECT_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("card url field", () => {
  test("create_project, get_project and list_projects return <base>/<slug>/projects/<id> with a base and a slug in the context", async () => {
    const { actor, db } = await seedAgent(["projects:write", "workspace:read"])
    const created = parseText(
      await runTool(
        byId("create_project"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {
          name: "Project with url",
        },
      ),
    )
    expect(created.id).toBeTruthy()
    expect(created.url).toBe(`${base}/${slug}/projects/${created.id}`)
    const detail = parseText(
      await runTool(
        byId("get_project"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { projectId: created.id },
      ),
    )
    expect(detail.project.url).toBe(`${base}/${slug}/projects/${created.id}`)
    const list = parseText(
      await runTool(
        byId("list_projects"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {},
      ),
    )
    expect(list.items).toHaveLength(1)
    expect(list.items[0].url).toBe(`${base}/${slug}/projects/${created.id}`)
  })

  test("without appUrl the url field stays out of the payload", async () => {
    const { actor, db } = await seedAgent(["projects:write", "workspace:read"])
    const created = parseText(
      await runTool(
        byId("create_project"),
        { actor, db },
        {
          name: "Project without base",
        },
      ),
    )
    expect("url" in created).toBe(false)
    const detail = parseText(
      await runTool(
        byId("get_project"),
        { actor, db },
        {
          projectId: created.id,
        },
      ),
    )
    expect("url" in detail.project).toBe(false)
    const list = parseText(
      await runTool(byId("list_projects"), { actor, db }, {}),
    )
    expect(list.items).toHaveLength(1)
    expect("url" in list.items[0]).toBe(false)
  })

  test("get_project links its issues with the issue url when the context has a base and a slug", async () => {
    const { actor, db, teamId } = await seedAgent([
      "projects:write",
      "workspace:read",
      "issues:write",
      "issues:read",
    ])
    const project = parseText(
      await runTool(
        byId("create_project"),
        { actor, db },
        {
          name: "Project with issues",
        },
      ),
    )
    const issue = await createIssue(db, {
      actor: actor as never,
      projectId: project.id,
      teamId,
      title: "Linked issue",
    })
    const detail = parseText(
      await runTool(
        byId("get_project"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { projectId: project.id },
      ),
    )
    expect(detail.project.url).toBe(`${base}/${slug}/projects/${project.id}`)
    expect(detail.issues).toHaveLength(1)
    expect(detail.issues[0].id).toBe(issue.id)
    expect(detail.issues[0].url).toBe(`${base}/${slug}/issues/${issue.id}`)
  })

  test("a base with a trailing slash does not emit //", async () => {
    const { actor, db } = await seedAgent(["projects:write"])
    const created = parseText(
      await runTool(
        byId("create_project"),
        { actor, appUrl: `${base}/`, db, workspaceSlug: slug },
        { name: "Trailing slash base" },
      ),
    )
    expect(created.url).toBe(`${base}/${slug}/projects/${created.id}`)
    expect(created.url).not.toContain(`${base}//`)
  })
})

test("DJA-530 get_project returns descriptionHash and stale update is a CONFLICT", async () => {
  const { actor, db } = await seedAgent(["workspace:read", "projects:write"])
  const created = parseText(
    await runTool(
      byId("create_project"),
      { actor, db },
      {
        description: "base",
        name: "Hash project",
      },
    ),
  )
  const first = parseText(
    await runTool(
      byId("get_project"),
      { actor, db },
      {
        projectId: created.id,
      },
    ),
  )
  expect(first.project.descriptionHash).toMatch(/^[0-9a-f]{64}$/)
  await runTool(
    byId("update_project"),
    { actor, db },
    {
      description: "newer",
      projectId: created.id,
    },
  )
  const stale = await runTool(
    byId("update_project"),
    { actor, db },
    {
      description: "stale",
      expectedDescriptionHash: first.project.descriptionHash,
      projectId: created.id,
    },
  )
  expect(stale.isError).toBe(true)
  expect(stale.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.staleContent",
  })
})
