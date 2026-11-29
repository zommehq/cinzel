import { createMcpHandler } from "@modelcontextprotocol/server"
import { describe, expect, test } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { MCP_TOOLSET_NAMES } from "./mcp/toolsets"
import {
  createCinzelMcpServer,
  SERVER_INSTRUCTIONS,
  toolNamesForActor,
} from "./mcp-server"
import type { McpActor } from "./mcp-tools"

/**
 * Drives the real SDK handler in-process (no HTTP, no auth): proves that the
 * conditional registration reaches the wire and that zod inputs validate.
 */
async function setup(scopes: ApiScope[], toolsets?: readonly string[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  const handler = createMcpHandler(() =>
    createCinzelMcpServer(actor, db, undefined, { toolsets }),
  )
  async function rpc(method: string, params: unknown = {}, id = 1) {
    const response = await handler.fetch(
      new Request("http://localhost:3000/mcp", {
        body: JSON.stringify({ id, jsonrpc: "2.0", method, params }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    )
    const text = await response.text()
    const line = text.split("\n").find((row) => row.startsWith("data:"))
    return JSON.parse(line ? line.slice("data:".length).trim() : text)
  }
  return { actor, db, rpc, teamId: seeded.teamId }
}

describe("createCinzelMcpServer", () => {
  test("identifies the MCP server as Cinzel", async () => {
    const { rpc } = await setup(["issues:read"])
    const payload = await rpc("initialize", {
      capabilities: {},
      clientInfo: { name: "integration-test", version: "1.0.0" },
      protocolVersion: "2025-06-18",
    })

    expect(payload.result.serverInfo.name).toBe("cinzel")
  })

  test("initialize tells the agent where to start and how calls fail", async () => {
    const { rpc } = await setup(["issues:read"])
    const payload = await rpc("initialize", {
      capabilities: {},
      clientInfo: { name: "integration-test", version: "1.0.0" },
      protocolVersion: "2025-06-18",
    })

    const instructions: string = payload.result.instructions
    expect(instructions).toBe(SERVER_INSTRUCTIONS)
    expect(instructions).toContain("?toolsets=issues,documents")
    expect(instructions).toContain(MCP_TOOLSET_NAMES.join(", "))
    const selected = await setup(["issues:read"], ["core"])
    expect(
      (
        await selected.rpc("initialize", {
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
          protocolVersion: "2025-06-18",
        })
      ).result.instructions,
    ).toBe(instructions)
    expect(instructions).toContain("get_workspace")
    expect(instructions).toContain("YYYY-MM-DD")
    expect(instructions).toContain("nextCursor")
    expect(instructions).toContain("expectedVersion")
    expect(instructions).toContain("{ code, key }")
    expect(instructions).toContain("watch_issue")
    expect(instructions).toContain("unwatch_issue")
    expect(instructions).toContain("list_agents")
  })

  test("agent member tools require agents:write while members can list agents", async () => {
    const reader = await setup(["workspace:read"])
    const readerNames = (await reader.rpc("tools/list")).result.tools.map(
      (item: { name: string }) => item.name,
    )
    expect(readerNames).toContain("list_agents")
    expect(readerNames).not.toContain("create_agent")
    const writer = await setup(["agents:write"])
    const names = (await writer.rpc("tools/list")).result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual([
      "create_agent",
      "create_agent_api_key",
      "list_agent_api_keys",
      "revoke_agent_api_key",
      "update_agent",
    ])
  })

  test("agent management tools execute workspace commands with role checks", async () => {
    const { actor, rpc } = await setup(["agents:write", "workspace:read"])
    const created = await rpc("tools/call", {
      name: "create_agent",
      arguments: { name: "Hermes" },
    })
    expect(created.result.isError).toBeUndefined()
    const agent = created.result.structuredContent
    expect(agent).toMatchObject({
      kind: "agent",
      name: "Hermes",
      agentOwnerUserId: actor.userId,
    })
    const listed = await rpc("tools/call", {
      name: "list_agents",
      arguments: {},
    })
    expect(JSON.parse(listed.result.content[0].text)).toEqual([
      expect.objectContaining({ id: agent.id, kind: "agent" }),
    ])
    const workspace = await rpc("tools/call", {
      name: "get_workspace",
      arguments: {},
    })
    expect(workspace.result.structuredContent.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: agent.id, kind: "agent", banned: false }),
      ]),
    )
    const updated = await rpc("tools/call", {
      name: "update_agent",
      arguments: { agentId: agent.id, banned: true, name: "Host" },
    })
    expect(updated.result.structuredContent).toMatchObject({
      banned: true,
      name: "Host",
    })
    const keys = await rpc("tools/call", {
      name: "list_agent_api_keys",
      arguments: { agentId: agent.id },
    })
    expect(JSON.parse(keys.result.content[0].text)).toEqual([])
    const foreign = await setup(["agents:write"])
    const denied = await foreign.rpc("tools/call", {
      name: "update_agent",
      arguments: { agentId: agent.id, name: "denied" },
    })
    expect(denied.result.structuredContent.code).toBe("NOT_FOUND")
    actor.role = "member"
    const forbidden = await rpc("tools/call", {
      name: "create_agent",
      arguments: { name: "denied" },
    })
    expect(forbidden.result.structuredContent.code).toBe("FORBIDDEN")
    const stillListed = await rpc("tools/call", {
      name: "list_agents",
      arguments: {},
    })
    expect(JSON.parse(stillListed.result.content[0].text)).toHaveLength(1)
  })

  test("agent key schema requires expiry and rejects unknown update fields", async () => {
    const { rpc } = await setup(["agents:write"])
    const missingExpiry = await rpc("tools/call", {
      name: "create_agent_api_key",
      arguments: { agentId: "agent", name: "key", scopes: ["issues:read"] },
    })
    expect(missingExpiry.result.isError).toBe(true)
    expect(missingExpiry.result.content[0].text).toContain("expiresInDays")
    const unknown = await rpc("tools/call", {
      name: "update_agent",
      arguments: { agentId: "agent", role: "owner" },
    })
    expect(unknown.result.isError).toBe(true)
  })

  test("tools/list only carries the tools of the key's scopes", async () => {
    const { actor, rpc } = await setup(["issues:read"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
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
    // Every tool ships an input schema so clients can validate before calling.
    for (const item of payload.result.tools) {
      expect(item.inputSchema.type).toBe("object")
      expect(item.description).toContain("(scope:")
    }
  })

  test("tools/list includes only artifact tools allowed by artifact scopes", async () => {
    const { actor, rpc } = await setup(["artifacts:read"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
      "get_artifact",
      "get_artifact_version",
      "get_attachment",
      "list_artifacts",
      "list_attachments",
      "read_attachment_chunk",
    ])
  })

  test("tools/list adds artifact write tools only for artifacts:write", async () => {
    const { actor, rpc } = await setup(["artifacts:write"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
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
  })

  test("tools/list exposes the initiative writes only with initiatives:write", async () => {
    const { actor, rpc } = await setup(["initiatives:write"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
      "create_initiative",
      "link_initiative_project",
      "post_initiative_update",
      "unlink_initiative_project",
      "update_initiative",
    ])
    // The project update stays behind projects:write, not initiatives:write.
    expect(names).not.toContain("post_project_update")
    expect(names).not.toContain("list_initiative_updates")
  })

  test("tools/list exposes the agent reads and writes only with their scopes", async () => {
    const { actor, rpc } = await setup(["agent:read"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
      "get_agent_run",
      "list_agent_runs",
      "list_pending_agent_runs",
    ])
    expect(names).not.toContain("apply_agent_draft")
    expect(names).not.toContain("set_agent_run_feedback")
    const { actor: writer, rpc: writerRpc } = await setup(["agent:write"])
    const writerPayload = await writerRpc("tools/list")
    const writerNames = writerPayload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(writerNames).toEqual(toolNamesForActor(writer))
    expect(writerNames).toEqual([
      "apply_agent_draft",
      "reject_agent_draft",
      "reject_agent_run",
      "set_agent_run_feedback",
    ])
    expect(writerNames).not.toContain("get_agent_run")
  })

  test("tools/list exposes watch_issue and unwatch_issue only with preferences:write", async () => {
    const { actor, rpc } = await setup(["preferences:write"])
    const payload = await rpc("tools/list")
    const names = payload.result.tools
      .map((item: { name: string }) => item.name)
      .sort()
    expect(names).toEqual(toolNamesForActor(actor))
    expect(names).toEqual([
      "add_favorite",
      "remove_favorite",
      "reorder_favorites",
      "set_notification_preference",
      "set_preference",
      "unwatch_issue",
      "watch_issue",
    ])
    const { rpc: readerRpc } = await setup(["issues:read", "issues:write"])
    const readerNames = (await readerRpc("tools/list")).result.tools.map(
      (item: { name: string }) => item.name,
    )
    expect(readerNames).toContain("get_issue")
    expect(readerNames).not.toContain("watch_issue")
    expect(readerNames).not.toContain("unwatch_issue")
  })

  test("tools/call runs the command and returns text + structuredContent", async () => {
    const { rpc, teamId } = await setup(["issues:write"])
    const payload = await rpc("tools/call", {
      arguments: { teamId, title: "From MCP" },
      name: "create_issue",
    })
    expect(payload.result.isError).toBeUndefined()
    expect(payload.result.structuredContent).toMatchObject({ key: "PLA-1" })
    expect(JSON.parse(payload.result.content[0].text).key).toBe("PLA-1")
  })

  test("invalid enum input is rejected before the command runs", async () => {
    const { rpc, teamId } = await setup(["issues:write"])
    const payload = await rpc("tools/call", {
      arguments: { teamId, title: "x", priority: "asap" },
      name: "create_issue",
    })
    expect(payload.result.isError).toBe(true)
    expect(payload.result.content[0].text).toContain("Input validation error")
  })

  test("an oversized comment body is rejected by the schema before the command", async () => {
    const { rpc, teamId } = await setup(["issues:write"])
    const created = await rpc("tools/call", {
      arguments: { teamId, title: "x" },
      name: "create_issue",
    })
    const issueId = created.result.structuredContent.id
    const payload = await rpc("tools/call", {
      arguments: { body: "x".repeat(20_001), issueId },
      name: "add_comment",
    })
    expect(payload.result.isError).toBe(true)
    expect(payload.result.content[0].text).toContain("Input validation error")
    const ok = await rpc("tools/call", {
      arguments: { body: "x".repeat(20_000), issueId },
      name: "add_comment",
    })
    expect(ok.result.isError).toBeUndefined()
    // REG-F23-01: the ceiling is measured after trim on the wire too, so the
    // transport accepts exactly what the command accepts.
    const padded = await rpc("tools/call", {
      arguments: { body: `  ${"x".repeat(20_000)}  `, issueId },
      name: "add_comment",
    })
    expect(padded.result.isError).toBeUndefined()
    const blank = await rpc("tools/call", {
      arguments: { body: "   ", issueId },
      name: "add_comment",
    })
    expect(blank.result.isError).toBe(true)
    expect(blank.result.content[0].text).toContain("Input validation error")
  })

  test("a tool outside the scopes is not callable and its name never leaks", async () => {
    const { rpc } = await setup(["workspace:read"])
    const payload = await rpc("tools/call", {
      arguments: {},
      name: "list_inbox",
    })
    // Absence, not 403: the SDK answers "not found" for an unregistered tool.
    expect(payload.error).toMatchObject({ code: -32602 })
    expect(payload.error.message).toContain("not found")
    const message = JSON.stringify(payload)
    for (const hidden of ["create_issue", "get_issue", "list_issues"]) {
      expect(message).not.toContain(hidden)
    }
  })
})
