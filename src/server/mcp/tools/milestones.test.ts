import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createMilestone, listMilestones } from "@/server/commands/milestone"
import { createProject } from "@/server/commands/project"
import { activityEvent } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { MILESTONE_TOOLS } from "./milestones"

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
  const item = MILESTONE_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("reorder_milestones", () => {
  test("sets the manual order and returns the milestones in it", async () => {
    const { actor, db } = await seedAgent(["projects:write", "workspace:read"])
    const project = await createProject(db, { actor, name: "Alpha" })
    const m1 = await createMilestone(db, {
      actor,
      name: "First",
      projectId: project.id,
    })
    const m2 = await createMilestone(db, {
      actor,
      name: "Second",
      projectId: project.id,
    })
    const m3 = await createMilestone(db, {
      actor,
      name: "Third",
      projectId: project.id,
    })
    const ordered = parseText(
      await runTool(
        byId("reorder_milestones"),
        { actor, db },
        {
          milestoneIds: [m3.id, m1.id, m2.id],
          projectId: project.id,
        },
      ),
    )
    expect(ordered.map((row: { id: string }) => row.id)).toEqual([
      m3.id,
      m1.id,
      m2.id,
    ])
    // The command's own listing agrees with the new order.
    const listed = await listMilestones(db, {
      actor,
      projectId: project.id,
    })
    expect(listed.map((row) => row.id)).toEqual([m3.id, m1.id, m2.id])
    expect(listed.map((row) => row.position)).toEqual([0, 1, 2])
    // The reorder is audited as an AI actor on the project target.
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.targetId, project.id),
        eq(activityEvent.type, "milestone.reordered"),
      ),
    })
    expect(events).toHaveLength(1)
    expect(events.every((event) => event.actorKind === "ai_agent")).toBe(true)
  })

  test("refuses foreign, missing or duplicated ids with the command's key and keeps the order", async () => {
    const { actor, db } = await seedAgent(["projects:write", "workspace:read"])
    const project = await createProject(db, { actor, name: "Alpha" })
    const other = await createProject(db, { actor, name: "Beta" })
    const m1 = await createMilestone(db, {
      actor,
      name: "First",
      projectId: project.id,
    })
    const m2 = await createMilestone(db, {
      actor,
      name: "Second",
      projectId: project.id,
    })
    const foreign = await createMilestone(db, {
      actor,
      name: "Elsewhere",
      projectId: other.id,
    })
    const attempts = [
      // A milestone of another project.
      [foreign.id, m1.id, m2.id],
      // One of the project's milestones missing.
      [m1.id],
      // A duplicated id.
      [m1.id, m1.id],
    ]
    for (const milestoneIds of attempts) {
      const refused = await runTool(
        byId("reorder_milestones"),
        { actor, db },
        {
          milestoneIds,
          projectId: project.id,
        },
      )
      expect(refused.isError).toBe(true)
      expect(parseText(refused)).toMatchObject({
        key: "errors.milestone.orderInvalid",
      })
    }
    const listed = await listMilestones(db, {
      actor,
      projectId: project.id,
    })
    expect(listed.map((row) => row.id)).toEqual([m1.id, m2.id])
  })

  test("stays behind projects:write", () => {
    const bare = (scopes: ApiScope[]): McpActor => ({
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "member",
      scopes,
      userId: "u_1",
      workspaceId: "w_1",
    })
    expect(toolNamesForActor(bare(["projects:write"]))).toContain(
      "reorder_milestones",
    )
    expect(toolNamesForActor(bare(["workspace:read"]))).not.toContain(
      "reorder_milestones",
    )
  })
})
