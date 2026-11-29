import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createView, listViews } from "@/server/commands/view"
import { favorite } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { VIEW_TOOLS } from "./views"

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
  const item = VIEW_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("favorite_view / unfavorite_view", () => {
  test("favorite_view favorites the view and is idempotent", async () => {
    const { actor, db } = await seedAgent(["views:write", "workspace:read"])
    const viewRow = await createView(db, {
      actor,
      name: "Mine",
      query: {},
      visibility: "personal",
    })
    const first = parseText(
      await runTool(
        byId("favorite_view"),
        { actor, db },
        {
          viewId: viewRow.id,
        },
      ),
    )
    expect(first).toEqual({ favorite: true, id: viewRow.id })
    const second = parseText(
      await runTool(
        byId("favorite_view"),
        { actor, db },
        {
          viewId: viewRow.id,
        },
      ),
    )
    expect(second).toEqual({ favorite: true, id: viewRow.id })
    expect(
      await db.query.favorite.findMany({
        where: and(
          eq(favorite.kind, "view"),
          eq(favorite.targetId, viewRow.id),
          eq(favorite.userId, actor.userId),
        ),
      }),
    ).toHaveLength(1)
    const listed = await listViews(db, actor)
    expect(listed.find((row) => row.id === viewRow.id)?.favorite).toBe(true)
  })

  test("unfavorite_view removes the flag and is idempotent", async () => {
    const { actor, db } = await seedAgent(["views:write", "workspace:read"])
    const viewRow = await createView(db, {
      actor,
      name: "Unfav",
      query: {},
      visibility: "personal",
    })
    await runTool(byId("favorite_view"), { actor, db }, { viewId: viewRow.id })
    const first = parseText(
      await runTool(
        byId("unfavorite_view"),
        { actor, db },
        {
          viewId: viewRow.id,
        },
      ),
    )
    expect(first).toEqual({ favorite: false, id: viewRow.id })
    const second = parseText(
      await runTool(
        byId("unfavorite_view"),
        { actor, db },
        {
          viewId: viewRow.id,
        },
      ),
    )
    expect(second).toEqual({ favorite: false, id: viewRow.id })
    expect(
      await db.query.favorite.findMany({ where: eq(favorite.kind, "view") }),
    ).toEqual([])
  })

  test("a view from another workspace answers not-found", async () => {
    const { actor, db } = await seedAgent(["views:write", "workspace:read"])
    const foreign = await seedOwner(db)
    const foreignView = await createView(db, {
      actor: foreign.actor,
      name: "Private view",
      query: {},
      visibility: "personal",
    })
    for (const id of ["favorite_view", "unfavorite_view"]) {
      const refused = await runTool(
        byId(id),
        { actor, db },
        {
          viewId: foreignView.id,
        },
      )
      expect(refused.isError).toBe(true)
      expect(parseText(refused)).toMatchObject({ key: "errors.view.notFound" })
    }
    // The foreign view stayed unfavored.
    expect(
      await db.query.favorite.findMany({ where: eq(favorite.kind, "view") }),
    ).toEqual([])
  })

  test("the tools stay behind views:write", () => {
    const bare = (scopes: ApiScope[]): McpActor => ({
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "member",
      scopes,
      userId: "u_1",
      workspaceId: "w_1",
    })
    expect(toolNamesForActor(bare(["views:write"]))).toContain("favorite_view")
    expect(toolNamesForActor(bare(["views:write"]))).toContain(
      "unfavorite_view",
    )
    expect(toolNamesForActor(bare(["workspace:read"]))).not.toContain(
      "favorite_view",
    )
    expect(toolNamesForActor(bare(["workspace:read"]))).not.toContain(
      "unfavorite_view",
    )
  })
})
