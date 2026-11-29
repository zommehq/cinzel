import { and, eq } from "drizzle-orm"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { AGENT_API_KEY_PREFIX } from "@/server/auth/api-key-config"
import type { WorkspaceActor } from "@/server/commands/actor"
import { type ApiKeyIssuer, createApiKeyFor } from "@/server/commands/api-key"
import { completeCycle, createCycle } from "@/server/commands/cycle"
import type { AppDatabase } from "@/server/commands/types"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import { listWorkspaceActivity } from "@/server/commands/workspace-activity"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  apikey,
  cycle as cycleTable,
  team,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

const NOW = new Date("2026-10-02T12:00:00.000Z")

/**
 * The `create_workspace` tool (M7): the key's user becomes the owner of the
 * new workspace, and the calling key stays bound to its own workspace.
 */

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

function agentOf(
  actor: WorkspaceActor,
  credentialId: string,
  scopes: ApiScope[],
): McpActor {
  return { ...actor, credentialId, kind: "ai_agent", scopes }
}

function fakeIssuer(db: AppDatabase, now = NOW) {
  const issuer: ApiKeyIssuer = {
    api: {
      async createApiKey({ body }) {
        const id = generateId()
        const key = `${AGENT_API_KEY_PREFIX}${id}${generateId()}`
        const expiresAt = new Date(now.getTime() + body.expiresIn * 1000)
        await db.insert(apikey).values({
          configId: body.configId,
          createdAt: now,
          enabled: true,
          expiresAt,
          id,
          key: `hash:${id}`,
          metadata: JSON.stringify(body.metadata),
          name: body.name,
          permissions: JSON.stringify(body.permissions),
          prefix: AGENT_API_KEY_PREFIX,
          referenceId: body.userId,
          requestCount: 0,
          start: key.slice(0, 14),
          updatedAt: now,
        })
        return {
          createdAt: now,
          expiresAt,
          id,
          key,
          name: body.name,
          start: key.slice(0, 14),
        }
      },
    },
  }
  return issuer
}

async function seedCaller() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const issuer = fakeIssuer(db)
  // The actor's scopes are the calling key's scopes, exactly as
  // `resolveApiActor` builds them.
  const scopes: ApiScope[] = ["issues:read", "workspaces:write"]
  const caller = await createApiKeyFor(db, issuer, {
    expiresInDays: 30,
    name: "Caller",
    scopes,
    userId: owner.userId,
    workspaceId: owner.workspaceId,
  })
  const actor = agentOf(owner.actor, caller.id, scopes)
  return {
    actor,
    caller,
    db,
    issuer,
    owner,
    workspaceId: owner.workspaceId,
  }
}

describe("workspaces tools", () => {
  // The caller's key is seeded at NOW + 30 days and the commands read the
  // wall clock: without a fixed clock the remaining-days clamp shrinks as
  // the real date passes NOW and refuses the 5-day child.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(NOW)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test("get_workspace reports the workspace slug the card urls use", async () => {
    const { actor, db } = await seedCaller()
    const result = parseText(
      await runTool(byId("get_workspace"), { actor, db }, {}),
    )
    expect(result.workspace.id).toBe(actor.workspaceId)
    // `seedOwner` names the workspace "Acme Engineering"; the slug
    // is its deterministic slugify.
    expect(result.workspace.slug).toBe("acme-engineering")
  })

  test("create_workspace names the new workspace's slug from its name", async () => {
    const { actor, db, issuer } = await seedCaller()
    await runTool(
      byId("create_workspace"),
      { actor, auth: issuer, db },
      { workspaceName: "Design Ops" },
    )
    // The new workspace is a fresh row for the key's user; the slug is its
    // deterministic slugify, and the unique index keeps it separate from
    // the caller's own workspace.
    const rows = await db
      .select({ slug: workspace.slug })
      .from(workspace)
      .where(eq(workspace.name, "Design Ops"))
    expect(rows).toEqual([{ slug: "design-ops" }])
  })
  test("workspaces:write exposes only create_workspace and update_workspace", () => {
    const base: McpActor = {
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "owner",
      userId: "u_1",
      workspaceId: "w_1",
      scopes: [],
    }
    expect(
      toolNamesForActor({ ...base, scopes: ["workspaces:write"] }),
    ).toEqual(["create_workspace", "update_workspace"])
    expect(
      toolNamesForActor({
        ...base,
        scopes: ["api_keys:write", "issues:write"],
      }).filter((name) => name === "create_workspace"),
    ).toEqual([])
    expect(byId("create_workspace").scope).toBe("workspaces:write")
  })

  test("create_workspace makes the key's user the owner and leaves the calling key bound to its own workspace", async () => {
    const { actor, caller, db, issuer, owner, workspaceId } = await seedCaller()
    const result = await runTool(
      byId("create_workspace"),
      { actor, db },
      { teamKey: "ops", teamName: "  Ops  ", workspaceName: "  Second  " },
    )
    expect(result.isError).toBeUndefined()
    const created = parseText(result) as {
      teamId: string
      teamKey: string
      workspaceId: string
    }
    expect(created.teamKey).toBe("OPS")

    // The key's user is the owner of the new workspace.
    const membership = await db.query.workspaceMembership.findFirst({
      where: and(
        eq(workspaceMembership.userId, owner.userId),
        eq(workspaceMembership.workspaceId, created.workspaceId),
      ),
    })
    expect(membership?.role).toBe("owner")
    const teamRow = await db.query.team.findFirst({
      where: eq(team.id, created.teamId),
    })
    expect(teamRow).toMatchObject({
      key: "OPS",
      name: "Ops",
      workspaceId: created.workspaceId,
    })
    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "workspace.created"),
          eq(activityEvent.targetId, created.workspaceId),
        ),
      )
    expect(events).toHaveLength(1)

    // The calling key stays bound to its own workspace: its metadata is
    // untouched, and a default issuance still targets the original one.
    const row = await db.query.apikey.findFirst({
      where: eq(apikey.id, caller.id),
    })
    expect(row?.metadata).toBe(JSON.stringify({ workspaceId }))
    const child = parseText(
      await runTool(
        byId("create_api_key"),
        { actor, auth: issuer, db },
        {
          expiresInDays: 5,
          name: "Child",
          scopes: ["issues:read"],
        },
      ),
    ) as { workspaceId: string }
    expect(child.workspaceId).toBe(workspaceId)
    expect(await db.select().from(workspace)).toHaveLength(2)
  })

  test("create_workspace refuses an empty name and a malformed team key without creating anything", async () => {
    const { actor, db } = await seedCaller()
    expect(
      parseText(
        await runTool(
          byId("create_workspace"),
          { actor, db },
          {
            workspaceName: "   ",
          },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.workspace.nameRequired" })
    expect(
      parseText(
        await runTool(
          byId("create_workspace"),
          { actor, db },
          {
            teamKey: "!!",
            workspaceName: "Second",
          },
        ),
      ),
    ).toEqual({ code: "VALIDATION", key: "errors.team.keyFormat" })
    expect(await db.select().from(workspace)).toHaveLength(1)
  })

  test("create_workspace by a keyed agent records the agent in the workspace activity", async () => {
    // Mutation captured: recording a hardcoded human actor (or dropping the
    // credentialId) loses the accountable identity on the feed (review F3).
    const { actor, caller, db, owner } = await seedCaller()
    const result = await runTool(
      byId("create_workspace"),
      { actor, db },
      { workspaceName: "Created by agent" },
    )
    expect(result.isError).toBeUndefined()
    const created = parseText(result) as { workspaceId: string }

    const event = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.targetId, created.workspaceId),
        eq(activityEvent.type, "workspace.created"),
      ),
    })
    expect(event?.actorKind).toBe("ai_agent")
    expect(event?.actorCredentialId).toBe(caller.id)
    expect(event?.actorUserId).toBe(owner.userId)

    // The public feed agrees: the same event is surfaced as an agent.
    const feed = await listWorkspaceActivity(
      db,
      { ...owner.actor, workspaceId: created.workspaceId },
      {},
    )
    expect(
      feed.items.find((item) => item.targetId === created.workspaceId)?.actor
        .kind,
    ).toBe("ai_agent")
  })

  test("the default path of createWorkspaceWithOwner still records a human actor", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createWorkspaceWithOwner(db, {
      userId: owner.userId,
      workspaceName: "Onboarding",
    })
    const event = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.targetId, created.workspaceId),
        eq(activityEvent.type, "workspace.created"),
      ),
    })
    expect(event?.actorKind).toBe("human")
    expect(event?.actorCredentialId).toBeNull()
  })

  test("update_workspace renames and records ai_agent", async () => {
    const { actor, db, owner, workspaceId } = await seedCaller()
    const result = await runTool(
      byId("update_workspace"),
      { actor, db },
      { name: "New Name" },
    )
    expect(result.isError).toBeUndefined()
    const body = parseText(result) as { id: string; name: string }
    expect(body.name).toBe("New Name")
    const ws = await db.query.workspace.findFirst({
      where: eq(workspace.id, workspaceId),
    })
    expect(ws?.name).toBe("New Name")
    const event = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.targetId, workspaceId),
        eq(activityEvent.type, "workspace.updated"),
      ),
    })
    expect(event?.actorKind).toBe("ai_agent")
    expect(event?.actorCredentialId).toBe(actor.credentialId)
  })

  test("update_workspace is refused for members", async () => {
    const { actor, db, workspaceId } = await seedCaller()
    // Build a member actor from the same user.
    const memberActor = { ...actor, role: "member" as const }
    const result = await runTool(
      byId("update_workspace"),
      { actor: memberActor, db },
      { name: "Nope" },
    )
    expect(result.isError).toBe(true)
  })

  test("delete_cycle deletes and records ai_agent", async () => {
    const { actor, db, owner, workspaceId } = await seedCaller()
    // Create a cycle as the owner (human).
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-12-31",
      now: new Date("2026-10-01T00:00:00Z"),
      startDate: "2026-10-01",
      teamId: owner.teamId!,
    })
    const result = await runTool(
      byId("delete_cycle"),
      { actor, db },
      { cycleId: cycle.id },
    )
    expect(result.isError).toBeUndefined()
    const body = parseText(result) as { deleted: boolean }
    expect(body.deleted).toBe(true)
    const [gone] = await db
      .select({ id: cycleTable.id })
      .from(cycleTable)
      .where(eq(cycleTable.id, cycle.id))
      .limit(1)
    expect(gone).toBeUndefined()
    const event = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.targetId, cycle.id),
        eq(activityEvent.type, "cycle.deleted"),
      ),
    })
    expect(event?.actorKind).toBe("ai_agent")
    expect(event?.actorCredentialId).toBe(actor.credentialId)
  })

  test("delete_cycle is refused for completed cycles", async () => {
    const { actor, db, owner, workspaceId } = await seedCaller()
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2026-10-15",
      now: new Date("2026-10-01T00:00:00Z"),
      startDate: "2026-10-01",
      teamId: owner.teamId!,
    })
    await completeCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      now: new Date("2026-10-01T00:00:00Z"),
      rollover: "backlog",
    })
    const result = await runTool(
      byId("delete_cycle"),
      { actor, db },
      { cycleId: cycle.id },
    )
    expect(result.isError).toBe(true)
  })
})

describe("update_workspace schema trimming (F8)", () => {
  test("accepts a padded 80-character name in the schema", () => {
    const tool = byId("update_workspace")
    const name = `a${"b".repeat(78)}c`
    expect(name.length).toBe(80)
    const padded = `  ${name}  `
    const parsed = (tool.input as { parse: (v: unknown) => unknown }).parse({
      name: padded,
    }) as { name: string }
    expect(parsed.name).toBe(name)
  })

  test("refuses 81 characters after trim in the schema", () => {
    const tool = byId("update_workspace")
    const name = "a".repeat(81)
    expect(
      (
        tool.input as { safeParse: (v: unknown) => { success: boolean } }
      ).safeParse({ name }).success,
    ).toBe(false)
  })

  test("refuses whitespace-only name in the schema", () => {
    const tool = byId("update_workspace")
    expect(
      (
        tool.input as { safeParse: (v: unknown) => { success: boolean } }
      ).safeParse({ name: "   " }).success,
    ).toBe(false)
  })
})
