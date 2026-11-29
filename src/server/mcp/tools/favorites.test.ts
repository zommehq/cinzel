import { describe, expect, test } from "vitest"
import { favoritesMax } from "@/lib/favorite-fields"
import type { ApiScope } from "@/server/api-scopes"
import { startAgentRun } from "@/server/commands/agent-run"
import { createCycle } from "@/server/commands/cycle"
import { addFavorite } from "@/server/commands/favorite"
import { createInitiative } from "@/server/commands/initiative"
import { createIntake } from "@/server/commands/intake"
import { createProject } from "@/server/commands/project"
import { generateId } from "@/server/db/id"
import { favorite } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { FAVORITE_TOOLS } from "./favorites"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  // These flows exercise a bar the operator already curated.
  await addFavorite(db, seeded.actor, { kind: "page", targetId: "assistant" })
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return { actor, db, seeded }
}

function byId(id: string) {
  const item = FAVORITE_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("favorite tools", () => {
  test("adds each new record kind through runTool", async () => {
    const { actor, db, seeded } = await seedAgent([
      "preferences:write",
      "workspace:read",
    ])
    const intake = await createIntake(db, {
      actor,
      teamId: seeded.teamId,
      title: "Intake",
    })
    const initiative = await createInitiative(db, {
      actor,
      name: "Initiative",
    })
    const cycle = await createCycle(db, {
      actor,
      name: "Cycle",
      teamId: seeded.teamId,
    })
    const run = await startAgentRun(db, actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Prompt",
      provider: "fake",
    })
    for (const target of [
      { kind: "intake", targetId: intake.id },
      { kind: "initiative", targetId: initiative.id },
      { kind: "cycle", targetId: cycle.id },
      { kind: "agent_run", targetId: run.id },
    ]) {
      const result = await runTool(byId("add_favorite"), { actor, db }, target)
      expect(result.isError).not.toBe(true)
      expect(parseText(result)).toMatchObject(target)
      expect(
        parseText(await runTool(byId("add_favorite"), { actor, db }, target)),
      ).toEqual(parseText(result))
    }
  })

  test("add, list, reorder and remove go through the favorites command", async () => {
    const { actor, db } = await seedAgent([
      "preferences:write",
      "workspace:read",
    ])
    const created = await createProject(db, { actor, name: "Alpha" })

    const added = parseText(
      await runTool(
        byId("add_favorite"),
        { actor, db },
        { kind: "project", targetId: created.id },
      ),
    )
    expect(added).toMatchObject({
      kind: "project",
      position: 1,
      targetId: created.id,
    })
    // Idempotent: the same favorite comes back.
    expect(
      parseText(
        await runTool(
          byId("add_favorite"),
          { actor, db },
          { kind: "project", targetId: created.id },
        ),
      ),
    ).toEqual(added)
    await runTool(
      byId("add_favorite"),
      { actor, db },
      { kind: "page", targetId: "issues" },
    )

    const listed = parseText(
      await runTool(byId("list_favorites"), { actor, db }, {}),
    )
    expect(
      listed.items.map((row: { kind: string; label: string | null }) => [
        row.kind,
        row.label,
      ]),
    ).toEqual([
      ["page", null],
      ["project", "Alpha"],
      ["page", null],
    ])
    expect(listed.items[1]).toMatchObject({ projectId: created.id })

    const ids = listed.items.map((row: { id: string }) => row.id).reverse()
    expect(
      parseText(
        await runTool(byId("reorder_favorites"), { actor, db }, { ids }),
      ),
    ).toEqual({ ids })
    const reordered = parseText(
      await runTool(byId("list_favorites"), { actor, db }, {}),
    )
    expect(reordered.items.map((row: { id: string }) => row.id)).toEqual(ids)

    expect(
      parseText(
        await runTool(
          byId("remove_favorite"),
          { actor, db },
          { kind: "project", targetId: created.id },
        ),
      ),
    ).toEqual({ kind: "project", removed: true, targetId: created.id })
    expect(
      parseText(
        await runTool(
          byId("remove_favorite"),
          { actor, db },
          { kind: "project", targetId: created.id },
        ),
      ),
    ).toMatchObject({ removed: false })
  })

  test("reorder_favorites takes the ids list_favorites returns, hidden pointers apart", async () => {
    const { actor, db, seeded } = await seedAgent([
      "preferences:write",
      "workspace:read",
    ])
    const hidden = generateId()
    await db.insert(favorite).values({
      createdAt: new Date(),
      id: hidden,
      kind: "project",
      position: 5,
      targetId: generateId(),
      userId: seeded.userId,
      workspaceId: seeded.workspaceId,
    })
    await runTool(
      byId("add_favorite"),
      { actor, db },
      { kind: "page", targetId: "issues" },
    )
    const listed = parseText(
      await runTool(byId("list_favorites"), { actor, db }, {}),
    ).items.map((row: { id: string }) => row.id)
    expect(listed).toHaveLength(2)
    const ids = [...listed].reverse()
    expect(
      parseText(
        await runTool(byId("reorder_favorites"), { actor, db }, { ids }),
      ),
    ).toEqual({ ids })
    expect(
      parseText(
        await runTool(byId("list_favorites"), { actor, db }, {}),
      ).items.map((row: { id: string }) => row.id),
    ).toEqual(ids)
    const stored = await db.query.favorite.findMany({
      orderBy: (table, { asc }) => [asc(table.position)],
    })
    expect(stored.map((row) => row.id)).toEqual([...ids, hidden])
  })

  test("domain refusals come back as tool errors with their key", async () => {
    const { actor, db, seeded } = await seedAgent([
      "preferences:write",
      "workspace:read",
    ])
    const refused = async (id: string, input: unknown) => {
      const result = await runTool(byId(id), { actor, db }, input)
      expect(result.isError).toBe(true)
      return parseText(result)
    }
    expect(
      await refused("add_favorite", { kind: "page", targetId: "settings" }),
    ).toMatchObject({ key: "errors.favorite.targetInvalid" })
    expect(
      await refused("add_favorite", {
        kind: "project",
        targetId: generateId(),
      }),
    ).toMatchObject({ key: "errors.favorite.notFound" })
    expect(
      await refused("reorder_favorites", { ids: [generateId()] }),
    ).toMatchObject({ key: "errors.favorite.staleOrder" })
    for (let index = 1; index < favoritesMax; index += 1) {
      await db.insert(favorite).values({
        createdAt: new Date(),
        id: generateId(),
        kind: "issue",
        position: index,
        targetId: generateId(),
        userId: seeded.userId,
        workspaceId: seeded.workspaceId,
      })
    }
    expect(
      await refused("add_favorite", { kind: "page", targetId: "issues" }),
    ).toMatchObject({ key: "errors.favorite.limit" })
  })

  test("an unknown kind and extra fields fail input validation", async () => {
    for (const input of [
      { kind: "unknown_kind", targetId: "x" },
      { kind: "page", targetId: "issues", extra: 1 },
      { kind: "page" },
    ]) {
      expect(byId("add_favorite").input.safeParse(input).success).toBe(false)
    }
    expect(
      byId("reorder_favorites").input.safeParse({
        ids: Array.from({ length: favoritesMax + 1 }, () => "x"),
      }).success,
    ).toBe(false)
  })

  test("a key only ever sees and changes its own user's bar", async () => {
    const { actor, db, seeded } = await seedAgent([
      "preferences:write",
      "workspace:read",
    ])
    const other = await seedMember(db, {
      role: "member",
      workspaceId: seeded.workspaceId,
    })
    const otherActor: McpActor = {
      ...other.actor,
      credentialId: "key_2",
      kind: "ai_agent",
      scopes: ["preferences:write", "workspace:read"],
    }
    await runTool(
      byId("add_favorite"),
      { actor: otherActor, db },
      { kind: "page", targetId: "inbox" },
    )
    const mine = parseText(
      await runTool(byId("list_favorites"), { actor, db }, {}),
    )
    expect(mine.items.map((row: { targetId: string }) => row.targetId)).toEqual(
      ["assistant"],
    )
    // The other user's favorite id is a stranger's: stale for this key.
    const theirs = parseText(
      await runTool(byId("list_favorites"), { actor: otherActor, db }, {}),
    )
    const result = await runTool(
      byId("reorder_favorites"),
      { actor, db },
      { ids: [mine.items[0].id, theirs.items[0].id] },
    )
    expect(result.isError).toBe(true)
    expect(parseText(result)).toMatchObject({
      key: "errors.favorite.staleOrder",
    })
  })
})

describe("favorite tools: scope gates", () => {
  const bare = (scopes: ApiScope[]): McpActor => ({
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent",
    role: "member",
    scopes,
    userId: "u_1",
    workspaceId: "w_1",
  })
  const writeTools = ["add_favorite", "remove_favorite", "reorder_favorites"]

  test("reading needs workspace:read, writing needs preferences:write", () => {
    const readNames = toolNamesForActor(bare(["workspace:read"]))
    expect(readNames).toContain("list_favorites")
    for (const id of writeTools) expect(readNames).not.toContain(id)
    const writeNames = toolNamesForActor(bare(["preferences:write"]))
    for (const id of writeTools) expect(writeNames).toContain(id)
    expect(writeNames).not.toContain("list_favorites")
    const none = toolNamesForActor(bare([]))
    for (const id of [...writeTools, "list_favorites"]) {
      expect(none).not.toContain(id)
    }
  })
})
