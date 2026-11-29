import { eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import type { ApiScope } from "@/server/api-scopes"
import type { WorkspaceActor } from "@/server/commands/actor"
import { createIssue, updateIssueStatus } from "@/server/commands/issue"
import { webhookDelivery } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  MCP_TOOLS,
  type McpActor,
  runTool,
  toolNamesForActor,
} from "../../mcp-tools"

// `create_webhook` resolves the deployment env through a dynamic import:
// pin it here (the URL policy and the secret key come from it).
vi.mock("@/server/env", () => ({
  getEnv: () => ({
    APP_URL: "https://cinzel.example",
    BETTER_AUTH_SECRET: "mcp-test-auth-secret-0123456789abcdef",
    ENV: "production",
    WEBHOOK_ALLOWED_HOSTS: "hooks.example.com",
  }),
}))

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

describe("webhook MCP tools", () => {
  test("scopes gate the area: read sees reads, write sees writes", () => {
    const actor = agentOf(
      {
        email: "a@cinzel.local",
        kind: "ai_agent",
        role: "owner",
        userId: "u",
        workspaceId: "w",
      },
      ["webhooks:read"],
    )
    expect(toolNamesForActor(actor)).toEqual([
      "list_webhook_deliveries",
      "list_webhooks",
    ])
    expect(toolNamesForActor({ ...actor, scopes: ["webhooks:write"] })).toEqual(
      ["create_webhook", "delete_webhook", "disable_webhook", "enable_webhook"],
    )
    expect(
      toolNamesForActor({ ...actor, scopes: ["issues:write"] }),
    ).not.toContain("create_webhook")
  })

  test("the secret leaves only through create_webhook", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = agentOf(owner.actor, ["webhooks:read", "webhooks:write"])
    const afterWrite = vi.fn()
    const ctx = { actor, afterWrite, db }
    const created = await runTool(byId("create_webhook"), ctx, {
      eventTypes: ["issue.status_changed"],
      url: "https://hooks.example.com/in",
    })
    expect(created.isError).toBeUndefined()
    const { secret, webhook } = parseText(created)
    expect(secret).toMatch(/^whsec_/)
    expect(webhook).toMatchObject({
      eventTypes: ["issue.status_changed"],
      projectId: null,
      url: "https://hooks.example.com/in",
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "x",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      status: "done",
    })
    const outputs = [
      await runTool(byId("list_webhooks"), ctx, {}),
      await runTool(byId("list_webhook_deliveries"), ctx, {
        webhookId: webhook.id,
      }),
      await runTool(byId("disable_webhook"), ctx, { webhookId: webhook.id }),
      await runTool(byId("enable_webhook"), ctx, { webhookId: webhook.id }),
    ]
    for (const output of outputs) {
      expect(output.isError).toBeUndefined()
      expect(JSON.stringify(output)).not.toContain(secret)
      expect(JSON.stringify(output)).not.toContain("secretCiphertext")
    }
    expect(parseText(outputs[1] as never).items).toHaveLength(1)
    // Writes call the delivery hook; reads do not.
    expect(afterWrite).toHaveBeenCalledTimes(3)
    const deleted = await runTool(byId("delete_webhook"), ctx, {
      webhookId: webhook.id,
    })
    expect(parseText(deleted)).toEqual({ id: webhook.id })
    expect(afterWrite).toHaveBeenCalledTimes(4)
  })

  test("refuses a member and an internal host with domain keys", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const asMember = await runTool(
      byId("create_webhook"),
      { actor: agentOf(member.actor, ["webhooks:write"]), db },
      { url: "https://hooks.example.com/in" },
    )
    expect(parseText(asMember)).toEqual({
      code: "FORBIDDEN",
      key: "errors.workspace.forbidden",
    })
    const badHost = await runTool(
      byId("create_webhook"),
      { actor: agentOf(owner.actor, ["webhooks:write"]), db },
      { url: "https://10.0.0.5/in" },
    )
    expect(parseText(badHost)).toEqual({
      code: "VALIDATION",
      key: "errors.webhook.urlInternalHost",
    })

    expect(
      byId("create_webhook").input.safeParse({
        eventTypes: ["issue.created"],
        url: "https://hooks.example.com/in",
      }).success,
    ).toBe(false)
  })

  test("list_webhook_deliveries shows nextAttemptAt only while a row is pending", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = agentOf(owner.actor, ["webhooks:read", "webhooks:write"])
    const ctx = { actor, db }
    const created = await runTool(byId("create_webhook"), ctx, {
      url: "https://hooks.example.com/in",
    })
    const { webhook } = parseText(created)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "x",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      status: "in_progress",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      status: "done",
    })
    // Close one of the two rows as failed: its `nextAttemptAt` then holds
    // the last scheduled retry, a stale value once the row is closed
    // (DJA-612 fix).
    const [first] = await db
      .select()
      .from(webhookDelivery)
      .where(eq(webhookDelivery.webhookId, webhook.id))
    await db
      .update(webhookDelivery)
      .set({ leaseUntil: null, status: "failed" })
      .where(eq(webhookDelivery.id, first.id))
    const listed = parseText(
      await runTool(byId("list_webhook_deliveries"), ctx, {
        webhookId: webhook.id,
      }),
    )
    expect(listed.items).toHaveLength(2)
    const failed = listed.items.find(
      (item: { status: string }) => item.status === "failed",
    )
    const pending = listed.items.find(
      (item: { status: string }) => item.status === "pending",
    )
    // The tool exposes `nextAttemptAt` only while the row is pending: a
    // closed row must not read as if it were scheduled to retry again.
    expect(failed?.nextAttemptAt).toBeNull()
    expect(pending?.nextAttemptAt).not.toBeNull()
  })

  test("list_webhooks returns the disabled reason and enable clears it", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const actor = agentOf(owner.actor, ["webhooks:read", "webhooks:write"])
    const ctx = { actor, db }
    const created = await runTool(byId("create_webhook"), ctx, {
      url: "https://hooks.example.com/in",
    })
    const { webhook } = parseText(created)
    expect(webhook.disabledReason).toBeNull()
    await runTool(byId("disable_webhook"), ctx, { webhookId: webhook.id })
    const disabled = parseText(await runTool(byId("list_webhooks"), ctx, {}))
    expect(disabled.items).toHaveLength(1)
    // The owner disabled it: the reason is `manual` (DJA-612).
    expect(disabled.items[0]).toMatchObject({
      disabledAt: expect.anything(),
      disabledReason: "manual",
    })
    await runTool(byId("enable_webhook"), ctx, { webhookId: webhook.id })
    const enabled = parseText(await runTool(byId("list_webhooks"), ctx, {}))
    expect(enabled.items[0]).toMatchObject({
      disabledAt: null,
      disabledReason: null,
    })
  })
})
