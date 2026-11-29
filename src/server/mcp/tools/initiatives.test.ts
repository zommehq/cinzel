import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { updateInitiative } from "@/server/commands/initiative"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"
import { type McpActor, runTool } from "../../mcp-tools"
import { INITIATIVE_TOOLS } from "./initiatives"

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
  const item = INITIATIVE_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

describe("card url field", () => {
  test("create_initiative, get_initiative and list_initiatives return <base>/<slug>/initiatives/<id> with a base and a slug in the context", async () => {
    const { actor, db } = await seedAgent([
      "initiatives:write",
      "workspace:read",
    ])
    const created = parseText(
      await runTool(
        byId("create_initiative"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { name: "Initiative with url" },
      ),
    )
    expect(created.id).toBeTruthy()
    expect(created.url).toBe(`${base}/${slug}/initiatives/${created.id}`)
    const detail = parseText(
      await runTool(
        byId("get_initiative"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { initiativeId: created.id },
      ),
    )
    expect(detail.initiative.url).toBe(
      `${base}/${slug}/initiatives/${created.id}`,
    )
    const list = parseText(
      await runTool(
        byId("list_initiatives"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {},
      ),
    )
    expect(list.items).toHaveLength(1)
    expect(list.items[0].url).toBe(`${base}/${slug}/initiatives/${created.id}`)
  })

  test("without appUrl the url field stays out of the payload", async () => {
    const { actor, db } = await seedAgent([
      "initiatives:write",
      "workspace:read",
    ])
    const created = parseText(
      await runTool(
        byId("create_initiative"),
        { actor, db },
        {
          name: "Initiative without base",
        },
      ),
    )
    expect("url" in created).toBe(false)
    const detail = parseText(
      await runTool(
        byId("get_initiative"),
        { actor, db },
        {
          initiativeId: created.id,
        },
      ),
    )
    expect("url" in detail.initiative).toBe(false)
    const list = parseText(
      await runTool(byId("list_initiatives"), { actor, db }, {}),
    )
    expect(list.items).toHaveLength(1)
    expect("url" in list.items[0]).toBe(false)
  })

  test("a base with a trailing slash does not emit //", async () => {
    const { actor, db } = await seedAgent(["initiatives:write"])
    const created = parseText(
      await runTool(
        byId("create_initiative"),
        { actor, appUrl: `${base}/`, db, workspaceSlug: slug },
        { name: "Trailing slash base" },
      ),
    )
    expect(created.url).toBe(`${base}/${slug}/initiatives/${created.id}`)
    expect(created.url).not.toContain(`${base}//`)
  })
})

test("update_initiative maps a lost concurrent write to an MCP CONFLICT", async () => {
  const { actor, db } = await seedAgent(["initiatives:write"])
  const created = parseText(
    await runTool(
      byId("create_initiative"),
      { actor, db },
      { name: "Concurrent initiative" },
    ),
  )
  const raced = beforeFirstBatch(db, async () => {
    await updateInitiative(db, {
      actor,
      initiativeId: created.id,
      name: "Concurrent winner",
    })
  })

  const stale = await runTool(
    byId("update_initiative"),
    { actor, db: raced },
    { initiativeId: created.id, name: "Stale loser" },
  )

  expect(stale.isError).toBe(true)
  expect(stale.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.conflict",
  })
})

test("DJA-530 get_initiative returns descriptionHash and stale update is a CONFLICT", async () => {
  const { actor, db } = await seedAgent(["workspace:read", "initiatives:write"])
  const created = parseText(
    await runTool(
      byId("create_initiative"),
      { actor, db },
      {
        description: "base",
        name: "Hash initiative",
      },
    ),
  )
  const first = parseText(
    await runTool(
      byId("get_initiative"),
      { actor, db },
      {
        initiativeId: created.id,
      },
    ),
  )
  expect(first.initiative.descriptionHash).toMatch(/^[0-9a-f]{64}$/)
  await runTool(
    byId("update_initiative"),
    { actor, db },
    {
      description: "newer",
      initiativeId: created.id,
    },
  )
  const stale = await runTool(
    byId("update_initiative"),
    { actor, db },
    {
      description: "stale",
      expectedDescriptionHash: first.initiative.descriptionHash,
      initiativeId: created.id,
    },
  )
  expect(stale.isError).toBe(true)
  expect(stale.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.staleContent",
  })
})
