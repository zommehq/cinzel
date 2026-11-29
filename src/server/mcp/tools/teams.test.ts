import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { teamColors, teamIcons } from "@/lib/team-fields"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createTeam, listTeams } from "@/server/commands/workspace"
import { activityEvent } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function agentOf(actor: WorkspaceActor, scopes: ApiScope[]): McpActor {
  return { ...actor, credentialId: "key_1", kind: "ai_agent", scopes }
}

async function seedWorkspace() {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  return { ...seeded, db, teamId: seeded.teamId }
}

describe("teams tools", () => {
  test("teams:write exposes exactly the three team tools, nothing else", () => {
    const actor = agentOf(
      {
        email: "agent@cinzel.local",
        kind: "ai_agent",
        role: "owner",
        userId: "u_1",
        workspaceId: "w_1",
      },
      ["teams:write"],
    )
    expect(toolNamesForActor(actor)).toEqual([
      "create_team",
      "update_team",
      "update_team_appearance",
    ])
    expect(
      toolNamesForActor({ ...actor, scopes: ["issues:read"] }).filter((name) =>
        ["create_team", "update_team", "update_team_appearance"].includes(name),
      ),
    ).toEqual([])
    expect(byId("create_team").scope).toBe("teams:write")
    expect(byId("update_team").scope).toBe("teams:write")
    expect(byId("update_team_appearance").scope).toBe("teams:write")
  })

  test("schemas mirror the commands: trimmed name limits, normalized key, closed color/icon enums", () => {
    const create = byId("create_team").input
    expect(create.safeParse({ key: "PLA", name: "   " }).success).toBe(false)
    expect(
      create.safeParse({ key: "PLA", name: `  ${"n".repeat(80)}  ` }).success,
    ).toBe(true)
    expect(
      create.safeParse({ key: "PLA", name: ` ${"n".repeat(81)} ` }).success,
    ).toBe(false)
    // The command upper-cases the key before checking `^[A-Z][A-Z0-9]{1,5}$`,
    // so a lowercase key is accepted by both and one-character keys by neither.
    expect(create.safeParse({ key: "p", name: "Ops" }).success).toBe(false)
    expect(create.safeParse({ key: "pla", name: "Ops" }).success).toBe(true)
    expect(create.safeParse({ key: "PLA1", name: "Ops" }).success).toBe(true)
    expect(create.safeParse({ key: "PLA1234", name: "Ops" }).success).toBe(
      false,
    )
    expect(
      create.safeParse({ key: "PLA", name: "Ops", surprise: true }).success,
    ).toBe(false)
    const update = byId("update_team").input
    expect(update.safeParse({ teamId: "t", name: "   " }).success).toBe(false)
    expect(update.safeParse({ teamId: "", name: "Ops" }).success).toBe(false)
    const appearance = byId("update_team_appearance").input
    expect(appearance.safeParse({ teamId: "t", color: "gold" }).success).toBe(
      false,
    )
    expect(appearance.safeParse({ teamId: "t", icon: "flame" }).success).toBe(
      false,
    )
    expect(
      appearance.safeParse({ teamId: "t", color: "violet", icon: "rocket" })
        .success,
    ).toBe(true)
    expect(appearance.safeParse({ teamId: "t" }).success).toBe(true)
  })

  test("create_team writes through createTeam and records the ai_agent actor", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const agent = agentOf(actor, ["teams:write"])
    const result = await runTool(
      byId("create_team"),
      { actor: agent, db },
      {
        description: "  Runs the product  ",
        key: "ops",
        name: "  Operations  ",
      },
    )
    expect(result.isError).toBeUndefined()
    const created = parseText(result) as Record<string, unknown>
    expect(created.name).toBe("Operations")
    expect(created.key).toBe("OPS")
    expect(created.description).toBe("Runs the product")
    expect(created.icon).toBe("users")
    expect(created.workspaceId).toBe(workspaceId)
    // Read back through the command the get_workspace tool uses.
    const teams = await listTeams(db, agent)
    expect(teams.map((team) => team.name)).toContain("Operations")
    const events = await db
      .select({ actorKind: activityEvent.actorKind, type: activityEvent.type })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.workspaceId, workspaceId),
          eq(activityEvent.type, "team.created"),
        ),
      )
    expect(events).toEqual([{ actorKind: "ai_agent", type: "team.created" }])
  })

  test("a member key gets FORBIDDEN from every team write, with a positive control", async () => {
    const { actor, db, workspaceId } = await seedWorkspace()
    const member = await seedMember(db, {
      role: "member",
      workspaceId,
    })
    const memberAgent = agentOf(member.actor, ["teams:write"])
    const refused = await runTool(
      byId("create_team"),
      { actor: memberAgent, db },
      {
        key: "OPS",
        name: "Operations",
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "FORBIDDEN",
      key: "errors.workspace.forbidden",
    })
    for (const id of ["update_team", "update_team_appearance"]) {
      const denied = await runTool(
        byId(id),
        { actor: memberAgent, db },
        { teamId: "any", name: "x" },
      )
      expect(denied.isError).toBe(true)
      expect(parseText(denied)).toMatchObject({ code: "FORBIDDEN" })
    }
    // Control: the same write through an owner agent lands.
    const ok = await runTool(
      byId("create_team"),
      { actor: agentOf(actor, ["teams:write"]), db },
      {
        key: "OPS",
        name: "Operations",
      },
    )
    expect(ok.isError).toBeUndefined()
    await expect(
      createTeam(db, { actor: memberAgent, key: "OPS", name: "Again" }),
    ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
  })

  test("update_team and update_team_appearance are workspace-scoped: foreign ids are NOT_FOUND, own ids change", async () => {
    const { actor, db } = await seedWorkspace()
    const agent = agentOf(actor, ["teams:write"])
    const other = await seedOwner(db)
    const created = await createTeam(db, {
      actor: agent,
      key: "OPS",
      name: "Operations",
    })
    const outside = await createTeam(db, {
      actor: other.actor,
      key: "OPS",
      name: "Foreign",
    })
    const foreignUpdate = await runTool(
      byId("update_team"),
      { actor: agent, db },
      { name: "Stolen", teamId: outside.id },
    )
    expect(foreignUpdate.isError).toBe(true)
    expect(parseText(foreignUpdate)).toEqual({
      code: "NOT_FOUND",
      key: "errors.team.notFound",
    })
    const foreignAppearance = await runTool(
      byId("update_team_appearance"),
      { actor: agent, db },
      { color: "violet", icon: "rocket", teamId: outside.id },
    )
    expect(foreignAppearance.isError).toBe(true)
    expect(parseText(foreignAppearance)).toEqual({
      code: "NOT_FOUND",
      key: "errors.team.notFound",
    })
    // Control: the same calls on the own team succeed.
    const renamed = await runTool(
      byId("update_team"),
      { actor: agent, db },
      { description: "New description", name: "Ops", teamId: created.id },
    )
    expect(renamed.isError).toBeUndefined()
    expect(parseText(renamed)).toMatchObject({
      description: "New description",
      name: "Ops",
    })
    const painted = await runTool(
      byId("update_team_appearance"),
      { actor: agent, db },
      { color: "violet", icon: "rocket", teamId: created.id },
    )
    expect(painted.isError).toBeUndefined()
    expect(parseText(painted)).toEqual({
      color: "violet",
      icon: "rocket",
      id: created.id,
    })
    const teams = await listTeams(db, agent)
    const paintedTeam = teams.find((team) => team.id === created.id)
    expect(paintedTeam).toMatchObject({ color: "violet", icon: "rocket" })
    // The foreign team was read back from its own workspace, untouched.
    const foreignTeams = await listTeams(db, other.actor)
    expect(foreignTeams.find((team) => team.id === outside.id)).toMatchObject({
      name: "Foreign",
    })
    expect(teamColors as readonly string[]).toContain(paintedTeam?.color)
    expect(teamIcons as readonly string[]).toContain(paintedTeam?.icon)
  })
})
