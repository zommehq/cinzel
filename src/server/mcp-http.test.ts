import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest"
import {
  API_SCOPES,
  type ApiScope,
  toStoredPermissions,
} from "@/server/api-scopes"
import { createAuth } from "@/server/auth"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import { authorizeLiveRoomRpc } from "@/server/collab/live-room-authorization"
import {
  createLiveRoomReplayGuard,
  executeLiveRoomRpc,
  type LiveRoomRpcRequest,
} from "@/server/collab/live-room-rpc"
import { createAgent, updateAgent } from "@/server/commands/agent-member"
import { createIssue } from "@/server/commands/issue"
import {
  acceptPendingInvites,
  inviteMember,
  removeMember,
} from "@/server/commands/membership"
import { createMilestone } from "@/server/commands/milestone"
import { createProject } from "@/server/commands/project"
import {
  createWorkspaceWithOwner,
  requireActor,
  updateTeamAppearance,
} from "@/server/commands/workspace"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"
import { createFileDb, type FileDb } from "@/server/test/memory-db"
import { API_KEY_RATE_LIMIT_MAX } from "./api-key-rate-limit"
import { MCP_TOOLSETS } from "./mcp/toolsets"
import { handleMcpRequest } from "./mcp-http"
import { toolNamesForActor } from "./mcp-tools"

/**
 * The in-memory suites prove the catalog and the SDK wiring; this one proves
 * the whole boundary against the real plugin and the real database: api key
 * issued by the real Better Auth plugin, `Origin` policy, conditional
 * `tools/list`, and a `tools/call` that lands in the database with the
 * `ai_agent` audit trail.
 */
const NOW = new Date("2026-09-21T12:00:00.000Z")
const OWNER_ID = "u_owner_mcp"
const OUTSIDER_ID = "u_outsider_mcp"
const AGENT_OWNER_ID = "u_agent_owner_mcp"
const MCP_URL = "http://localhost:3000/mcp"
const APP_URL = "http://localhost:3000"
const SECRET = "mcp-http-test-secret-0123456789abcdef"

let db: ReturnType<typeof createFileDb>["db"]
let fileDb: FileDb
let env: {
  APP_URL: string
  BETTER_AUTH_SECRET: string
  DATABASE_URL: string
  ENV: string
}
let workspaceId = ""
let teamId = ""

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-mcp-"))
  const file = join(dir, "mcp.db")
  fileDb = createFileDb(file)
  db = fileDb.db
  env = {
    APP_URL,
    BETTER_AUTH_SECRET: SECRET,
    DATABASE_URL: `file:${file}`,
    ENV: "local",
  }

  await db.insert(schema.user).values([
    {
      createdAt: NOW,
      email: "owner@cinzel.local",
      emailVerified: true,
      id: OWNER_ID,
      name: "Owner",
      updatedAt: NOW,
    },
    {
      createdAt: NOW,
      email: "outsider@cinzel.local",
      emailVerified: true,
      id: OUTSIDER_ID,
      name: "Outsider",
      updatedAt: NOW,
    },
    {
      createdAt: NOW,
      email: "agent-owner@cinzel.local",
      emailVerified: true,
      id: AGENT_OWNER_ID,
      name: "Agent owner",
      updatedAt: NOW,
    },
  ])
  const created = await createWorkspaceWithOwner(db, {
    now: NOW,
    teamKey: "PLA",
    teamName: "Platform",
    userId: OWNER_ID,
    workspaceName: "Acme Engineering",
  })
  workspaceId = created.workspaceId
  teamId = created.teamId
  await db.insert(schema.workspaceMembership).values({
    createdAt: NOW,
    email: "agent-owner@cinzel.local",
    id: "mship_agent_owner_mcp",
    role: "admin",
    updatedAt: NOW,
    userId: AGENT_OWNER_ID,
    workspaceId,
  })
})

afterAll(() => {
  fileDb.close()
})

async function issueKey(scopes: ApiScope[], userId = OWNER_ID) {
  const created = await createAuth(env).api.createApiKey({
    body: {
      configId: AGENT_API_KEY_CONFIG_ID,
      metadata: { workspaceId },
      name: "agent",
      permissions: toStoredPermissions(scopes),
      userId,
    },
  })
  return created.key
}

function rpc(
  method: string,
  key?: string,
  params: unknown = {},
  headers: Record<string, string> = {},
) {
  const all: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    ...headers,
  }
  if (key) all["x-api-key"] = key
  return new Request(MCP_URL, {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    headers: all,
    method: "POST",
  })
}

async function readRpc(response: Response) {
  const text = await response.text()
  // Streamable HTTP may answer as SSE; the JSON-RPC payload is in `data:`.
  const line = text.split("\n").find((row) => row.startsWith("data:"))
  return JSON.parse(line ? line.slice("data:".length).trim() : text)
}

async function toolNames(key: string) {
  const payload = await readRpc(
    await handleMcpRequest(rpc("tools/list", key), env),
  )
  return (payload.result?.tools ?? [])
    .map((tool: { name: string }) => tool.name)
    .sort()
}

describe("/mcp on the real plugin and database", () => {
  test("no credential answers 401 with { code, key } and no protocol traffic", async () => {
    const response = await handleMcpRequest(rpc("tools/list"), env)
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
  })

  test("an incomplete live-room bridge cannot turn a content write into a canonical save", async () => {
    const actor = await requireActor(db, { userId: OWNER_ID, workspaceId })
    const project = await createProject(db, {
      actor,
      description: "Stored description",
      name: "Bridge configuration fixture",
    })
    const key = await issueKey(["workspace:read", "projects:write"])
    const config = {
      ...env,
      COLLAB_ENABLED: "true",
      COLLAB_LIVE_RPC_SECRET: "fixture-live-room-rpc-secret-32-bytes",
    }
    const read = () =>
      rpc("tools/call", key, {
        arguments: { projectId: project.id },
        name: "get_project",
      })
    const write = () =>
      rpc("tools/call", key, {
        arguments: {
          description: "New description",
          expectedDescriptionHash: project.descriptionHash,
          name: "New name",
          projectId: project.id,
        },
        name: "update_project",
      })

    for (const request of [read(), write()]) {
      const response = await handleMcpRequest(request, config)
      expect((await readRpc(response)).result).toMatchObject({
        isError: true,
        structuredContent: { code: "TIMEOUT", key: "errors.common.timeout" },
      })
    }
    const stored = await db.query.project.findFirst({
      where: eq(schema.project.id, project.id),
    })
    expect(stored).toMatchObject({
      description: "Stored description",
      name: "Bridge configuration fixture",
    })

    const response = await handleMcpRequest(write(), {
      ...config,
      COLLAB_ENABLED: "false",
    })
    expect((await readRpc(response)).result.structuredContent).toMatchObject({
      description: "New description",
      name: "New name",
    })
  })

  test("signed live-room calls bind the real MCP actor and preserve the hub's outcomes", async () => {
    const actor = await requireActor(db, { userId: OWNER_ID, workspaceId })
    const project = await createProject(db, {
      actor,
      description: "Stored description",
      name: "Signed room fixture",
    })
    const key = await issueKey(["workspace:read", "projects:write"])
    const secret = "fixture-live-room-rpc-secret-32-bytes"
    const config = {
      ...env,
      COLLAB_ENABLED: "true",
      COLLAB_LIVE_RPC_SECRET: secret,
      COLLAB_LIVE_RPC_URL: "http://127.0.0.1:4990",
    }
    const replay = createLiveRoomReplayGuard()
    const observed: LiveRoomRpcRequest[] = []
    let reply: Response
    const fetchBridge = vi.fn(async (input: Request) => {
      expect(input.url).toBe("http://127.0.0.1:4990/live-room")
      expect(input.headers.has("authorization")).toBe(false)
      expect(input.headers.has("x-api-key")).toBe(false)
      expect((await input.clone().text()).includes(key)).toBe(false)
      const verified = await executeLiveRoomRpc(input, {
        handler: async (message) => {
          const authorized = await authorizeLiveRoomRpc(message, db, Date.now)
          expect(authorized).toMatchObject({
            kind: "ai_agent",
            userId: actor.userId,
            workspaceId: actor.workspaceId,
          })
          expect(message.target).toEqual({ id: project.id, kind: "project" })
          observed.push(message)
          return { output: null, status: "ok" }
        },
        nowMs: Date.now,
        replay,
        secret,
      })
      expect(verified.status).toBe("ok")
      return reply.clone()
    })
    vi.stubGlobal("fetch", fetchBridge)

    const liveText = "Description in the room only"
    const liveHash = await contentHash(liveText)
    const read = async (result: Response) => {
      reply = result
      return (
        await readRpc(
          await handleMcpRequest(
            rpc("tools/call", key, {
              arguments: { projectId: project.id },
              name: "get_project",
            }),
            config,
          ),
        )
      ).result
    }
    try {
      const live = await read(
        Response.json({
          content: liveText,
          contentHash: liveHash,
          status: "ok",
        }),
      )
      expect(live.structuredContent.project).toMatchObject({
        description: liveText,
        descriptionHash: liveHash,
        name: project.name,
      })
      const absent = await read(
        Response.json({ status: "room-absent" }, { status: 404 }),
      )
      expect(absent.structuredContent.project).toMatchObject({
        description: project.description,
        descriptionHash: project.descriptionHash,
      })
      for (const [response, code, errorKey] of [
        [
          Response.json({ status: "forbidden" }, { status: 403 }),
          "FORBIDDEN",
          "errors.workspace.forbidden",
        ],
        [
          Response.json({ status: "expired" }, { status: 401 }),
          "TIMEOUT",
          "errors.common.timeout",
        ],
        [
          Response.json({ status: "room-absent" }, { status: 502 }),
          "TIMEOUT",
          "errors.common.timeout",
        ],
      ] as const) {
        expect(await read(response)).toMatchObject({
          isError: true,
          structuredContent: { code, key: errorKey },
        })
      }

      const conflict = { code: "CONFLICT", key: "errors.common.staleContent" }
      reply = Response.json({ ...conflict, status: "error" }, { status: 409 })
      const write = await handleMcpRequest(
        rpc("tools/call", key, {
          arguments: {
            description: "Proposed description",
            expectedDescriptionHash: liveHash,
            name: "Proposed name",
            projectId: project.id,
          },
          name: "update_project",
        }),
        config,
      )
      expect((await readRpc(write)).result).toMatchObject({
        isError: true,
        structuredContent: conflict,
      })
      expect(observed.map((message) => message.action)).toEqual([
        "read",
        "read",
        "read",
        "read",
        "read",
        "write",
      ])
      expect(observed.at(-1)).toMatchObject({
        baseHash: liveHash,
        content: "Proposed description",
        metadata: { name: "Proposed name" },
      })
      expect(
        await db.query.project.findFirst({
          where: eq(schema.project.id, project.id),
        }),
      ).toMatchObject({ description: project.description, name: project.name })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test("invalid, foreign-prefix and bearer-less credentials answer the same 401", async () => {
    const bodies = new Set<string>()
    for (const key of ["tsk_agent_invalid", "sk_other_prefix", "nonsense"]) {
      const response = await handleMcpRequest(rpc("tools/list", key), env)
      expect(response.status).toBe(401)
      bodies.add(await response.text())
    }
    // No oracle: every failure reads identically.
    expect(bodies.size).toBe(1)
  })

  test("an exhausted key is a 429 with Retry-After, never the 401 of a bad credential", async () => {
    const created = await createAuth(env).api.createApiKey({
      body: {
        configId: AGENT_API_KEY_CONFIG_ID,
        metadata: { workspaceId },
        name: "rate limited",
        permissions: toStoredPermissions(["workspace:read"]),
        userId: OWNER_ID,
      },
    })
    // The window is already full at a live start: one request must wait.
    const startedAt = Date.now()
    await db.insert(schema.rateLimit).values({
      count: API_KEY_RATE_LIMIT_MAX,
      id: generateId(),
      key: `api-key:${created.id}`,
      lastRequest: startedAt - 1_000,
    })

    const denied = await handleMcpRequest(rpc("tools/list", created.key), env)
    expect(denied.status).toBe(429)
    await expect(denied.json()).resolves.toEqual({
      code: "RATE_LIMITED",
      key: "errors.common.rateLimited",
    })
    const retryAfter = Number(denied.headers.get("retry-after"))
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThanOrEqual(60)

    // A bad credential stays exactly today's 401, without Retry-After.
    const bad = await handleMcpRequest(rpc("tools/list", "nonsense"), env)
    expect(bad.status).toBe(401)
    await expect(bad.json()).resolves.toEqual({
      code: "UNAUTHORIZED",
      key: "errors.common.unauthorized",
    })
    expect(bad.headers.get("retry-after")).toBeNull()

    // The control: the same exhausted key answers normally once the window
    // frees a slot.
    await db
      .update(schema.rateLimit)
      .set({ count: 1 })
      .where(eq(schema.rateLimit.key, `api-key:${created.id}`))
    const warm = await handleMcpRequest(rpc("tools/list", created.key), env)
    expect(warm.status).toBe(200)
  })

  test("tools/list exposes only the tools of the key scopes", async () => {
    expect(await toolNames(await issueKey(["issues:read"]))).toEqual([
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
    expect(
      await toolNames(await issueKey(["workspace:read", "issues:write"])),
    ).toEqual([
      "add_comment",
      "add_issue_relation",
      "archive_issue",
      "archive_label",
      "assign_issue",
      "count_unread_notifications",
      "create_issue",
      "create_label",
      "delete_comment",
      "delete_issue",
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
      "move_issues_to_team",
      "project_progress_series",
      "project_progress_series_batch",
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
    expect(await toolNames(await issueKey(["projects:write"]))).toEqual([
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
    expect(await toolNames(await issueKey([]))).toEqual([])
  })

  test("tools/call get_workspace mirrors the team color and icon", async () => {
    // VP-037/038 over MCP: read-only, the same values the sidebar paints.
    const key = await issueKey(["workspace:read"])
    const owner = await requireActor(db, { userId: OWNER_ID, workspaceId })
    await updateTeamAppearance(db, {
      actor: owner,
      color: "teal",
      icon: "shield",
      now: NOW,
      teamId,
    })
    const payload = await readRpc(
      await handleMcpRequest(
        rpc("tools/call", key, { arguments: {}, name: "get_workspace" }),
        env,
      ),
    )
    expect(payload.result?.isError).toBeUndefined()
    const data = payload.result.structuredContent as {
      teams: Array<{ color: string; icon: string; id: string }>
    }
    expect(data.teams).toEqual([
      expect.objectContaining({ color: "teal", icon: "shield", id: teamId }),
    ])
  })

  test("tools/call create_project writes the project in the database", async () => {
    const denied = await readRpc(
      await handleMcpRequest(
        rpc("tools/call", await issueKey(["issues:write"]), {
          arguments: { name: "Nope" },
          name: "create_project",
        }),
        env,
      ),
    )
    expect(denied.error ?? denied.result?.isError).toBeTruthy()

    const key = await issueKey(["projects:write"])
    const payload = await readRpc(
      await handleMcpRequest(
        rpc("tools/call", key, {
          arguments: {
            name: "Design System",
            primaryTeamId: teamId,
            priority: "low",
          },
          name: "create_project",
        }),
        env,
      ),
    )
    expect(payload.result?.isError).toBeUndefined()
    const created = payload.result.structuredContent as {
      id: string
      name: string
    }
    expect(created.name).toBe("Design System")
    const row = await db.query.project.findFirst({
      where: eq(schema.project.id, created.id),
    })
    expect(row).toMatchObject({
      name: "Design System",
      primaryTeamId: teamId,
      priority: "low",
      workspaceId,
    })
    const events = await db
      .select()
      .from(schema.activityEvent)
      .where(eq(schema.activityEvent.targetId, created.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "ai_agent",
      actorUserId: OWNER_ID,
      issueId: null,
      targetType: "project",
      type: "project.created",
      workspaceId,
    })
    expect(events[0]?.actorCredentialId).toEqual(expect.any(String))
  })

  test("Authorization: Bearer is accepted like x-api-key", async () => {
    const key = await issueKey(["workspace:read"])
    const response = await handleMcpRequest(
      rpc("tools/list", undefined, {}, { authorization: `Bearer ${key}` }),
      env,
    )
    expect(response.status).toBe(200)
  })

  test("tools/call create_issue writes the issue and an ai_agent activity", async () => {
    const key = await issueKey(["issues:write"])
    const payload = await readRpc(
      await handleMcpRequest(
        rpc("tools/call", key, {
          arguments: { teamId, title: "Created over MCP", kind: "bug" },
          name: "create_issue",
        }),
        env,
      ),
    )
    expect(payload.result?.isError).toBeUndefined()
    const created = payload.result.structuredContent as {
      id: string
      key: string
    }
    expect(created.key).toBe("PLA-1")

    const row = await db.query.issue.findFirst({
      where: eq(schema.issue.id, created.id),
    })
    expect(row).toMatchObject({
      kind: "bug",
      title: "Created over MCP",
      workspaceId,
    })
    const events = await db
      .select()
      .from(schema.activityEvent)
      .where(eq(schema.activityEvent.issueId, created.id))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      actorKind: "ai_agent",
      actorUserId: OWNER_ID,
      type: "issue.created",
    })
    expect(events[0]?.actorCredentialId).toEqual(expect.any(String))
  })

  test("a tool outside the key scopes is not callable and other names never leak", async () => {
    const key = await issueKey(["workspace:read"])
    const payload = await readRpc(
      await handleMcpRequest(
        rpc("tools/call", key, {
          arguments: { teamId, title: "x" },
          name: "create_issue",
        }),
        env,
      ),
    )
    expect(payload.error ?? payload.result?.isError).toBeTruthy()
    const serialized = JSON.stringify(payload)
    for (const hidden of [
      "get_issue",
      "list_issues",
      "list_inbox",
      "add_comment",
      "delete_comment",
      "set_issue_parent",
      "update_comment",
      "update_issue_due_date",
      "update_issue_estimate",
      "create_label",
      "list_labels",
      "list_issue_relations",
    ]) {
      expect(serialized).not.toContain(hidden)
    }
  })

  test("get_project hides issues from a key without issues:read", async () => {
    const writer = await issueKey(["issues:write"])
    const issue = (
      await readRpc(
        await handleMcpRequest(
          rpc("tools/call", writer, {
            arguments: { teamId, title: "Scoped away" },
            name: "create_issue",
          }),
          env,
        ),
      )
    ).result.structuredContent as { id: string }
    const project = await createProject(db, {
      actor: {
        email: "owner@cinzel.local",
        kind: "human",
        role: "owner",
        userId: OWNER_ID,
        workspaceId,
      },
      name: "Scoped project",
    })
    await handleMcpRequest(
      rpc("tools/call", writer, {
        arguments: { issueId: issue.id, projectId: project.id },
        name: "set_issue_project",
      }),
      env,
    )

    async function getProject(key: string) {
      const payload = await readRpc(
        await handleMcpRequest(
          rpc("tools/call", key, {
            arguments: { projectId: project.id },
            name: "get_project",
          }),
          env,
        ),
      )
      expect(payload.result?.isError).toBeUndefined()
      return payload.result.structuredContent as {
        issues?: Array<{ id: string }>
        project: { id: string }
      }
    }

    const full = await getProject(
      await issueKey(["workspace:read", "issues:read"]),
    )
    expect(full.project.id).toBe(project.id)
    expect(full.issues?.map((row) => row.id)).toEqual([issue.id])

    const partial = await getProject(await issueKey(["workspace:read"]))
    expect(partial.project.id).toBe(project.id)
    expect(partial).not.toHaveProperty("issues")
    expect(JSON.stringify(partial)).not.toContain("Scoped away")
  })

  test("list_issues accepts createdBy, milestone and not", async () => {
    // Mutation captured: a shortcut-only input schema rejects this call, and
    // a dropped createdBy predicate would include the member's issue.
    const key = await issueKey(["issues:read", "issues:write"])
    const memberId = "u_milestone_member"
    await db.insert(schema.user).values({
      createdAt: NOW,
      email: "member-milestone@cinzel.local",
      emailVerified: true,
      id: memberId,
      name: "Member",
      updatedAt: NOW,
    })
    await db.insert(schema.workspaceMembership).values({
      createdAt: NOW,
      email: "member-milestone@cinzel.local",
      id: "mship_milestone_member",
      role: "member",
      updatedAt: NOW,
      userId: memberId,
      workspaceId,
    })
    const owner = {
      email: "owner@cinzel.local",
      kind: "human" as const,
      role: "owner" as const,
      userId: OWNER_ID,
      workspaceId,
    }
    const project = await createProject(db, {
      actor: owner,
      name: "Milestone filter",
    })
    const milestone = await createMilestone(db, {
      actor: owner,
      name: "Alpha",
      projectId: project.id,
    })
    const memberIssue = await createIssue(db, {
      actor: {
        email: "member-milestone@cinzel.local",
        kind: "human",
        role: "member",
        userId: memberId,
        workspaceId,
      },
      teamId,
      title: "Member loose",
    })
    async function call(name: string, args: Record<string, unknown>) {
      const payload = await readRpc(
        await handleMcpRequest(
          rpc("tools/call", key, { arguments: args, name }),
          env,
        ),
      )
      expect(payload.result?.isError).toBeUndefined()
      return payload.result.structuredContent as {
        id?: string
        items?: Array<{
          createdByUserId: string
          id: string
          milestoneId: string | null
        }>
      }
    }
    const onMilestone = await call("create_issue", {
      teamId,
      title: "On milestone",
    })
    const offMilestone = await call("create_issue", {
      teamId,
      title: "Off milestone",
    })
    await call("set_issue_project", {
      issueId: onMilestone.id,
      projectId: project.id,
    })
    await call("set_issue_milestone", {
      issueId: onMilestone.id,
      milestoneId: milestone.id,
    })
    const listed = await call("list_issues", {
      createdBy: ["me"],
      milestone: [milestone.id],
      not: ["milestone"],
    })
    const ids = listed.items?.map((row) => row.id) ?? []
    expect(ids).toContain(offMilestone.id)
    expect(ids).not.toContain(onMilestone.id)
    expect(ids).not.toContain(memberIssue.id)
    expect(
      listed.items?.every(
        (row) =>
          row.createdByUserId === OWNER_ID && row.milestoneId !== milestone.id,
      ),
    ).toBe(true)
  })

  test("a key whose owner left the workspace is refused", async () => {
    // The 0026 trigger requires the owner's membership at creation; the
    // refusal under test is the LIVE membership check in resolveApiActor
    // after the membership is gone.
    await db.insert(schema.workspaceMembership).values({
      createdAt: NOW,
      email: "outsider@cinzel.local",
      id: "mship_outsider_mcp",
      role: "member",
      updatedAt: NOW,
      userId: OUTSIDER_ID,
      workspaceId,
    })
    const key = await issueKey(["issues:read"], OUTSIDER_ID)
    await db
      .delete(schema.workspaceMembership)
      .where(eq(schema.workspaceMembership.userId, OUTSIDER_ID))
    const response = await handleMcpRequest(rpc("tools/list", key), env)
    expect(response.status).toBe(401)
  })

  // Mutation captured: keeping the old owner lets a reinvite restore the agent.
  test("an agent key stays refused after its human owner leaves and is re-invited", async () => {
    const owner = await requireActor(db, {
      userId: OWNER_ID,
      workspaceId,
    })
    const agentOwner = await requireActor(db, {
      userId: AGENT_OWNER_ID,
      workspaceId,
    })
    const agent = await createAgent(db, {
      actor: agentOwner,
      name: "Detached worker",
    })
    const key = await issueKey(["workspace:read"], agent.id)
    expect((await handleMcpRequest(rpc("tools/list", key), env)).status).toBe(
      200,
    )

    await removeMember(db, {
      actor: owner,
      now: NOW,
      userId: AGENT_OWNER_ID,
    })
    expect((await handleMcpRequest(rpc("tools/list", key), env)).status).toBe(
      401,
    )

    await inviteMember(db, {
      actor: owner,
      email: "agent-owner@cinzel.local",
      now: new Date(NOW.getTime() + 1_000),
      role: "admin",
    })
    await acceptPendingInvites(db, {
      email: "agent-owner@cinzel.local",
      emailVerified: true,
      now: new Date(NOW.getTime() + 2_000),
      userId: AGENT_OWNER_ID,
    })
    await expect(
      requireActor(db, { userId: agent.id, workspaceId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    expect((await handleMcpRequest(rpc("tools/list", key), env)).status).toBe(
      401,
    )
    expect(
      await updateAgent(db, {
        actor: owner,
        agentId: agent.id,
        banned: false,
      }),
    ).toMatchObject({ agentOwnerUserId: OWNER_ID, banned: false })
    expect((await handleMcpRequest(rpc("tools/list", key), env)).status).toBe(
      401,
    )
  })

  describe("Origin policy", () => {
    test("APP_URL and local wildcard origins pass", async () => {
      const key = await issueKey(["workspace:read"])
      for (const origin of ["http://localhost:3000", "http://localhost:6274"]) {
        const response = await handleMcpRequest(
          rpc("tools/list", key, {}, { origin }),
          env,
        )
        expect(response.status).toBe(200)
      }
    })

    test("a foreign origin is refused before the credential is checked", async () => {
      const key = await issueKey(["workspace:read"])
      const response = await handleMcpRequest(
        rpc("tools/list", key, {}, { origin: "https://attacker.example" }),
        env,
      )
      expect(response.status).toBe(403)
      // Mutation captured: checking the key first would answer 401 here.
      const noKey = await handleMcpRequest(
        rpc(
          "tools/list",
          undefined,
          {},
          { origin: "https://attacker.example" },
        ),
        env,
      )
      expect(noKey.status).toBe(403)
    })
  })

  test("subscriptions/listen is refused with a finite answer, never an open stream", async () => {
    const key = await issueKey(["workspace:read"])
    const request = new Request(MCP_URL, {
      body: JSON.stringify({
        id: 7,
        jsonrpc: "2.0",
        method: "subscriptions/listen",
        params: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
              name: "probe",
              version: "1",
            },
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          },
          notifications: { toolsListChanged: true },
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-method": "subscriptions/listen",
        "mcp-protocol-version": "2026-07-28",
        "x-api-key": key,
      },
      method: "POST",
    })
    const info = vi.spyOn(console, "info")
    const response = await handleMcpRequest(request, env)
    // `text()` resolves only when the body ends: an open listen stream would
    // hang here until the test timeout.
    const payload = await readRpc(response)
    expect(response.headers.get("content-type")).toContain("application/json")
    expect(payload).toMatchObject({ error: { code: -32603 }, id: 7 })

    // The operator can tell which key opened it, without the key itself.
    const lines = info.mock.calls.map((call) => String(call[0]))
    info.mockRestore()
    const line = lines.find((entry) => entry.startsWith("mcp request "))
    expect(line).toMatch(
      /^mcp request method="subscriptions\/listen" tool=- key="([^"]+)" name="agent" client="probe 1" ua=- protocol="2026-07-28" request=-$/,
    )
    const loggedId = line?.match(/ key="([^"]+)"/)?.[1] ?? ""
    const [stored] = await db
      .select({ referenceId: schema.apikey.referenceId })
      .from(schema.apikey)
      .where(eq(schema.apikey.id, loggedId))
    expect(stored?.referenceId).toBe(OWNER_ID)
    expect(lines.join("\n")).not.toContain(key)
  })

  test("GET and DELETE answer 405 in stateless mode", async () => {
    const key = await issueKey(["workspace:read"])
    for (const method of ["GET", "DELETE"]) {
      const response = await handleMcpRequest(
        new Request(MCP_URL, { headers: { "x-api-key": key }, method }),
        env,
      )
      expect(response.status).toBe(405)
    }
  })
})

describe("DJA-464 toolset HTTP boundary", () => {
  function selected(request: Request, query: string) {
    return new Request(`${MCP_URL}?${query}`, request)
  }

  test("issues registers core and issues only, and a hidden call matches an unknown tool", async () => {
    const key = await issueKey([...API_SCOPES])
    const list = await readRpc(
      await handleMcpRequest(
        selected(rpc("tools/list", key), "toolsets=issues"),
        env,
      ),
    )
    expect(await toolNames(key)).toEqual(
      toolNamesForActor({
        credentialId: "test",
        email: "owner@cinzel.local",
        kind: "ai_agent",
        role: "owner",
        scopes: [...API_SCOPES],
        userId: OWNER_ID,
        workspaceId,
      }),
    )
    const normalized = await readRpc(
      await handleMcpRequest(
        selected(rpc("tools/list", key), "toolsets=%20issues%20,issues,core"),
        env,
      ),
    )
    expect(normalized).toEqual(list)
    const expected = MCP_TOOLSETS.filter((item) =>
      ["core", "issues"].includes(item.name),
    )
      .flatMap((item) => [...item.tools])
      .sort()
    expect(
      list.result.tools.map((item: { name: string }) => item.name).sort(),
    ).toEqual(expected)
    const call = async (name: string) =>
      readRpc(
        await handleMcpRequest(
          selected(
            rpc("tools/call", key, { name, arguments: {} }),
            "toolsets=issues",
          ),
          env,
        ),
      )
    const hidden = await call("create_project")
    const unknown = await call("unknown_tool")
    expect(hidden.error).toEqual({
      ...unknown.error,
      message: unknown.error.message.replace("unknown_tool", "create_project"),
    })
    expect(hidden.error).toEqual({
      code: -32602,
      message: "Tool create_project not found",
    })
  })

  test("absent parameter preserves the complete scope catalog, while selection intersects scopes", async () => {
    const scopes: ApiScope[] = ["issues:read"]
    const key = await issueKey(scopes)
    const actor = {
      credentialId: "test",
      email: "owner@cinzel.local",
      kind: "ai_agent" as const,
      role: "owner" as const,
      scopes,
      userId: OWNER_ID,
      workspaceId,
    }
    const all = await toolNames(key)
    expect(all).toEqual(toolNamesForActor(actor))
    const list = await readRpc(
      await handleMcpRequest(
        selected(rpc("tools/list", key), "toolsets=issues"),
        env,
      ),
    )
    const names = list.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(
      all.filter((id: string) =>
        MCP_TOOLSETS.filter((item) =>
          ["core", "issues"].includes(item.name),
        ).some((item) => item.tools.includes(id)),
      ),
    )
    expect(names).not.toContain("create_issue")
    const core = await readRpc(
      await handleMcpRequest(
        selected(rpc("tools/list", key), "toolsets=core"),
        env,
      ),
    )
    expect(
      core.result.tools.map((item: { name: string }) => item.name),
    ).toEqual(["search_issues"])
  })

  test("invalid selectors return 400 only after origin and authentication checks", async () => {
    const key = await issueKey(["issues:read"])
    for (const query of [
      "toolsets=unknown",
      "toolsets=",
      "toolsets=Issues",
      "toolsets=issues&toolsets=documents",
      "toolsets=issues,",
      "toolsets=__proto__",
    ]) {
      const response = await handleMcpRequest(
        selected(rpc("tools/list", key), query),
        env,
      )
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual({
        code: "VALIDATION",
        key: "errors.mcp.toolsetUnknown",
        toolsets: MCP_TOOLSETS.map((item) => item.name),
      })
      expect(
        (await handleMcpRequest(selected(rpc("tools/list"), query), env))
          .status,
      ).toBe(401)
      expect(
        (
          await handleMcpRequest(
            selected(
              rpc(
                "tools/list",
                key,
                {},
                { origin: "https://untrusted.invalid" },
              ),
              query,
            ),
            env,
          )
        ).status,
      ).toBe(403)
    }
  })
})
