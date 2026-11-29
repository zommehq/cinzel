import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import { toStoredPermissions } from "@/server/api-scopes"
import { generateId } from "@/server/db/id"
import {
  account,
  activityEvent,
  apikey,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { ISSUE_TOOLS } from "@/server/mcp/tools/issues"
import { type McpActor, runTool } from "@/server/mcp-tools"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  createAgent,
  createAgentApiKey,
  listAgentApiKeys,
  listAgents,
  revokeAgentApiKey,
  updateAgent,
} from "./agent-member"
import type { ApiKeyIssuer } from "./api-key"
import { createIssue } from "./issue"
import { watchIssue } from "./issue-subscription"
import {
  acceptPendingInvites,
  inviteMember,
  removeMember,
  updateMemberRole,
} from "./membership"
import { listNotifications } from "./notification"
import type { AppDatabase } from "./types"
import {
  createWorkspaceWithOwner,
  listWorkspaceMembers,
  requireActor,
} from "./workspace"

function issuer(
  db: AppDatabase,
  after?: (id: string) => Promise<void>,
  clock?: Date,
): ApiKeyIssuer {
  return {
    api: {
      async createApiKey({ body }) {
        const now = clock ?? new Date()
        const id = generateId()
        const expiresAt = new Date(now.getTime() + body.expiresIn * 1000)
        await db.insert(apikey).values({
          configId: body.configId,
          createdAt: now,
          enabled: true,
          expiresAt,
          id,
          key: `hash-${id}`,
          metadata: JSON.stringify(body.metadata),
          name: body.name,
          permissions: JSON.stringify(body.permissions),
          referenceId: body.userId,
          start: "cnz_agent_test",
          updatedAt: now,
        })
        if (after) await after(id)
        return {
          createdAt: now,
          expiresAt,
          id,
          key: `test-only-${id}`,
          name: body.name,
          start: "cnz_agent_test",
        }
      },
    },
  }
}

async function setup() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const admin = await seedMember(db, {
    role: "admin",
    workspaceId: owner.workspaceId,
  })
  return { admin, db, member, owner }
}

const keyInput = {
  expiresInDays: 1,
  name: "Worker key",
  scopes: ["issues:read", "issues:write"],
}

describe("agent members", () => {
  test("owner and admin create agent users atomically as member without an account", async () => {
    const { admin, db, member, owner } = await setup()
    for (const actor of [owner.actor, admin.actor]) {
      const agent = await createAgent(db, { actor, name: "  Hermes  " })
      expect(agent).toMatchObject({
        agentOwnerUserId: actor.userId,
        agentWorkspaceId: owner.workspaceId,
        banned: false,
        email: `agent-${agent.id}@agents.cinzel.invalid`,
        emailVerified: true,
        image: null,
        kind: "agent",
        name: "Hermes",
      })
      expect(
        await db.select().from(account).where(eq(account.userId, agent.id)),
      ).toEqual([])
      expect(
        await requireActor(db, {
          userId: agent.id,
          workspaceId: owner.workspaceId,
        }),
      ).toMatchObject({ role: "member", userId: agent.id })
      expect(
        await db.query.activityEvent.findFirst({
          where: and(
            eq(activityEvent.targetId, agent.id),
            eq(activityEvent.type, "member.joined"),
          ),
        }),
      ).toMatchObject({
        actorUserId: actor.userId,
        workspaceId: owner.workspaceId,
      })
    }
    expect(await listAgents(db, member.actor)).toHaveLength(2)
  })

  test.each(["", " ", "x".repeat(81)])(
    "rejects invalid agent names without writes: %s",
    async (name) => {
      const { db, owner } = await setup()
      await expect(
        createAgent(db, { actor: owner.actor, name }),
      ).rejects.toMatchObject({ code: "VALIDATION" })
      expect(await listAgents(db, owner.actor)).toEqual([])
    },
  )

  test("a member cannot manage or mint keys, while foreign agent ids are not found", async () => {
    const { db, member, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const foreign = await seedOwner(db)
    const auth = issuer(db)
    for (const actor of [member.actor, foreign.actor]) {
      const code = actor === member.actor ? "FORBIDDEN" : "NOT_FOUND"
      if (actor === member.actor)
        await expect(
          createAgent(db, { actor, name: "denied" }),
        ).rejects.toMatchObject({ code })
      await expect(
        updateAgent(db, { actor, agentId: agent.id, name: "denied" }),
      ).rejects.toMatchObject({ code })
      await expect(
        updateAgent(db, { actor, agentId: agent.id, banned: true }),
      ).rejects.toMatchObject({ code })
      await expect(
        createAgentApiKey(db, auth, { ...keyInput, actor, agentId: agent.id }),
      ).rejects.toMatchObject({ code })
      await expect(
        listAgentApiKeys(db, { actor, agentId: agent.id }),
      ).rejects.toMatchObject({ code })
      await expect(
        revokeAgentApiKey(db, { actor, agentId: agent.id, keyId: "missing" }),
      ).rejects.toMatchObject({ code })
    }
    expect(
      await listAgentApiKeys(db, { actor: owner.actor, agentId: agent.id }),
    ).toEqual([])
  })

  test("renames, deactivates and reactivates without removing historical membership", async () => {
    const { admin, db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    await updateAgent(db, {
      actor: admin.actor,
      agentId: agent.id,
      banned: true,
      image: "https://example.invalid/robot.png",
      name: "Host",
    })
    expect((await listAgents(db, owner.actor))[0]).toMatchObject({
      banned: true,
      image: "https://example.invalid/robot.png",
      name: "Host",
    })
    expect(
      (await listWorkspaceMembers(db, owner.actor)).find(
        (row) => row.id === agent.id,
      ),
    ).toMatchObject({ banned: true, kind: "agent", name: "Host" })
    await expect(
      createAgentApiKey(db, issuer(db), {
        ...keyInput,
        actor: owner.actor,
        agentId: agent.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await updateAgent(db, {
      actor: owner.actor,
      agentId: agent.id,
      banned: false,
      image: null,
    })
    expect((await listAgents(db, owner.actor))[0]).toMatchObject({
      banned: false,
      image: null,
    })
  })

  test("agents cannot own a workspace, be promoted to owner or accept an invite", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const foreign = await seedOwner(db)
    await expect(
      createWorkspaceWithOwner(db, {
        userId: agent.id,
        workspaceName: "denied",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        role: "owner",
        userId: agent.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      updateMemberRole(db, {
        actor: foreign.actor,
        role: "owner",
        userId: agent.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      inviteMember(db, {
        actor: foreign.actor,
        email: agent.email,
        role: "member",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    expect(
      await acceptPendingInvites(db, {
        email: agent.email,
        emailVerified: true,
        userId: agent.id,
      }),
    ).toEqual([])
    expect(
      await db
        .select()
        .from(workspaceMembership)
        .where(eq(workspaceMembership.userId, agent.id)),
    ).toHaveLength(1)
  })

  test("issues a key to the agent and revokes only that agent's key", async () => {
    const { admin, db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const other = await createAgent(db, { actor: owner.actor, name: "Other" })
    const created = await createAgentApiKey(db, issuer(db), {
      ...keyInput,
      actor: admin.actor,
      agentId: agent.id,
    })
    expect(created).toMatchObject({
      scopes: keyInput.scopes,
      workspaceId: owner.workspaceId,
    })
    expect(
      await db.query.apikey.findFirst({ where: eq(apikey.id, created.id) }),
    ).toMatchObject({ referenceId: agent.id })
    const listed = await listAgentApiKeys(db, {
      actor: owner.actor,
      agentId: agent.id,
    })
    expect(listed).toHaveLength(1)
    expect(listed[0]).not.toHaveProperty("key")
    await expect(
      revokeAgentApiKey(db, {
        actor: owner.actor,
        agentId: other.id,
        keyId: created.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await revokeAgentApiKey(db, {
      actor: admin.actor,
      agentId: agent.id,
      keyId: created.id,
    })
    expect(
      await listAgentApiKeys(db, { actor: owner.actor, agentId: agent.id }),
    ).toEqual([])
    expect(
      await db.query.apikey.findFirst({ where: eq(apikey.id, created.id) }),
    ).toMatchObject({ enabled: false })
  })

  test.each([0, 366, Number.NaN, 1.5])(
    "requires a valid explicit expiry: %s",
    async (expiresInDays) => {
      const { db, owner } = await setup()
      const agent = await createAgent(db, {
        actor: owner.actor,
        name: "Hermes",
      })
      await expect(
        createAgentApiKey(db, issuer(db), {
          ...keyInput,
          actor: owner.actor,
          agentId: agent.id,
          expiresInDays,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION" })
      expect(
        await listAgentApiKeys(db, { actor: owner.actor, agentId: agent.id }),
      ).toEqual([])
    },
  )

  test("a caller key bounds the child's stored scopes and absolute expiry", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const now = new Date()
    const deadline = new Date(now.getTime() + 2 * 86_400_000)
    const parentId = generateId()
    await db.insert(apikey).values({
      configId: "agent",
      createdAt: now,
      enabled: true,
      expiresAt: deadline,
      id: parentId,
      key: "hash-parent",
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      permissions: JSON.stringify(
        toStoredPermissions(["agents:write", "issues:read"]),
      ),
      referenceId: owner.userId,
      updatedAt: now,
    })
    const actor = {
      ...owner.actor,
      credentialId: parentId,
      kind: "ai_agent" as const,
    }
    await expect(
      createAgentApiKey(db, issuer(db), {
        ...keyInput,
        actor,
        agentId: agent.id,
        callerScopes: ["agents:write", "issues:read"],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    // Stored permissions prevail even if an adapter supplies a wider list.
    await expect(
      createAgentApiKey(db, issuer(db), {
        ...keyInput,
        actor,
        agentId: agent.id,
        callerScopes: ["agents:write", ...keyInput.scopes],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      createAgentApiKey(db, issuer(db), {
        ...keyInput,
        actor,
        agentId: agent.id,
        callerScopes: ["agents:write", "issues:read"],
        expiresInDays: 3,
        scopes: ["issues:read"],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    const created = await createAgentApiKey(db, issuer(db), {
      ...keyInput,
      actor,
      agentId: agent.id,
      callerScopes: ["agents:write", "issues:read"],
      scopes: ["issues:read"],
    })
    expect(created.expiresAt?.getTime()).toBeLessThanOrEqual(deadline.getTime())
    expect(created.scopes).toEqual(["issues:read"])
  })

  test("revoking a parent while the issuer persists the child refuses without returning its secret", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const now = new Date()
    const parentId = generateId()
    await db.insert(apikey).values({
      configId: "agent",
      createdAt: now,
      enabled: true,
      expiresAt: new Date(now.getTime() + 3 * 86_400_000),
      id: parentId,
      key: "hash-parent",
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      permissions: JSON.stringify(
        toStoredPermissions(["agents:write", "issues:read"]),
      ),
      referenceId: owner.userId,
      updatedAt: now,
    })
    const auth = issuer(db, async () => {
      await db
        .update(apikey)
        .set({ enabled: false })
        .where(eq(apikey.id, parentId))
    })
    await expect(
      createAgentApiKey(db, auth, {
        ...keyInput,
        actor: { ...owner.actor, credentialId: parentId, kind: "ai_agent" },
        agentId: agent.id,
        callerScopes: ["agents:write", "issues:read"],
        scopes: ["issues:read"],
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    expect(
      await listAgentApiKeys(db, { actor: owner.actor, agentId: agent.id }),
    ).toEqual([])
  })

  test("a manager demoted between validation and the create batch leaves no agent or activity", async () => {
    const { admin, db, owner } = await setup()
    const before = await db.select().from(activityEvent)
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(workspaceMembership)
        .set({ role: "member" })
        .where(eq(workspaceMembership.userId, admin.userId))
    })
    await expect(
      createAgent(raced, { actor: admin.actor, name: "Denied" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await listAgents(db, owner.actor)).toEqual([])
    expect(await db.select().from(activityEvent)).toEqual(before)
    expect(await db.select().from(user).where(eq(user.name, "Denied"))).toEqual(
      [],
    )
  })

  test("a manager demoted before the update batch cannot rename or deactivate an agent", async () => {
    const { admin, db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(workspaceMembership)
        .set({ role: "member" })
        .where(eq(workspaceMembership.userId, admin.userId))
    })
    await expect(
      updateAgent(raced, {
        actor: admin.actor,
        agentId: agent.id,
        banned: true,
        name: "Denied",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
    expect((await listAgents(db, owner.actor))[0]).toMatchObject({
      banned: false,
      name: "Hermes",
    })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.type, "member.updated")),
    ).toEqual([])
  })

  test("a child's expiry is clamped to the parent's absolute persisted deadline", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const now = new Date()
    const deadline = new Date(now.getTime() + 3 * 86_400_000)
    const parentId = generateId()
    await db.insert(apikey).values({
      configId: "agent",
      createdAt: now,
      enabled: true,
      expiresAt: deadline,
      id: parentId,
      key: "hash-parent",
      metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
      permissions: JSON.stringify(
        toStoredPermissions(["agents:write", "issues:read"]),
      ),
      referenceId: owner.userId,
      updatedAt: now,
    })
    const created = await createAgentApiKey(
      db,
      issuer(db, undefined, deadline),
      {
        ...keyInput,
        actor: { ...owner.actor, credentialId: parentId, kind: "ai_agent" },
        agentId: agent.id,
        callerScopes: ["agents:write", "issues:read"],
        scopes: ["issues:read"],
      },
    )
    expect(created.expiresAt).toEqual(deadline)
    expect(
      await db.query.apikey.findFirst({ where: eq(apikey.id, created.id) }),
    ).toMatchObject({ expiresAt: deadline })
  })

  test("deactivating an agent inside key persistence disables the child without returning its secret", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const auth = issuer(db, async () => {
      await updateAgent(db, {
        actor: owner.actor,
        agentId: agent.id,
        banned: true,
      })
    })
    await expect(
      createAgentApiKey(db, auth, {
        ...keyInput,
        actor: owner.actor,
        agentId: agent.id,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    const children = await db
      .select()
      .from(apikey)
      .where(eq(apikey.referenceId, agent.id))
    expect(children).toHaveLength(1)
    expect(children[0]?.enabled).toBe(false)
  })

  test("both the supplied role and the live membership must authorize management", async () => {
    const { db, member, owner } = await setup()
    await expect(
      createAgent(db, {
        actor: { ...owner.actor, role: "member" },
        name: "Denied",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(
      createAgent(db, {
        actor: { ...member.actor, role: "owner" },
        name: "Denied",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(await listAgents(db, owner.actor)).toEqual([])
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    for (const actor of [
      { ...owner.actor, role: "member" as const },
      { ...member.actor, role: "owner" as const },
    ]) {
      await expect(
        listAgentApiKeys(db, { actor, agentId: agent.id }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" })
    }
  })

  test.each([
    "javascript:alert(1)",
    "data:image/png;base64,abc",
    "https://user:password@example.invalid/image.png",
    "not a URL",
  ])("refuses hostile avatar URLs without a user write: %s", async (image) => {
    const { db, owner } = await setup()
    await expect(
      createAgent(db, { actor: owner.actor, name: "Denied", image }),
    ).rejects.toMatchObject({ code: "VALIDATION" })
    expect(await listAgents(db, owner.actor)).toEqual([])
  })

  test("MCP agent author notifies the operator on a mention and watched priority update", async () => {
    const { db, owner } = await setup()
    const agent = await createAgent(db, { actor: owner.actor, name: "Hermes" })
    const created = await createAgentApiKey(db, issuer(db), {
      ...keyInput,
      actor: owner.actor,
      agentId: agent.id,
    })
    const membership = await requireActor(db, {
      userId: agent.id,
      workspaceId: owner.workspaceId,
    })
    const actor: McpActor = {
      ...membership,
      credentialId: created.id,
      kind: "ai_agent",
      scopes: ["issues:read", "issues:write"],
    }
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Agent acceptance",
    })
    await watchIssue(db, owner.actor, { issueId: issue.id })
    const commentTool = ISSUE_TOOLS.find((tool) => tool.id === "add_comment")
    const priorityTool = ISSUE_TOOLS.find(
      (tool) => tool.id === "update_issue_priority",
    )
    if (!commentTool || !priorityTool) throw new Error("MCP tool missing")
    expect(
      await runTool(
        commentTool,
        { actor, db },
        {
          body: formatMention({ name: "Owner", userId: owner.userId }),
          issueId: issue.id,
        },
      ),
    ).not.toHaveProperty("isError")
    expect(
      await runTool(
        priorityTool,
        { actor, db },
        { issueId: issue.id, priority: "urgent" },
      ),
    ).not.toHaveProperty("isError")
    const inbox = await listNotifications(db, owner.actor)
    expect(inbox.items.map((item) => item.event.type).sort()).toEqual([
      "issue.mentioned",
      "issue.priority_changed",
    ])
    for (const item of inbox.items)
      expect(item.actor).toMatchObject({ id: agent.id, name: "Hermes" })
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.actorUserId, agent.id))
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining([
        "issue.commented",
        "issue.mentioned",
        "issue.priority_changed",
      ]),
    )
    expect(
      events.every(
        (event) =>
          event.actorKind === "ai_agent" &&
          event.actorCredentialId === created.id,
      ),
    ).toBe(true)
  })
})

test("generic member removal refuses an agent without side effects and still removes a human", async () => {
  const { db, owner, member } = await setup()
  const agent = await createAgent(db, {
    actor: owner.actor,
    name: "Retained agent",
  })
  const before = await db.select().from(activityEvent)
  await expect(
    removeMember(db, { actor: owner.actor, userId: agent.id }),
  ).rejects.toMatchObject({
    code: "VALIDATION",
    key: "errors.member.agentRemove",
  })
  expect(await db.select().from(activityEvent)).toEqual(before)
  expect(
    await requireActor(db, {
      userId: agent.id,
      workspaceId: owner.workspaceId,
    }),
  ).toMatchObject({ userId: agent.id })
  await removeMember(db, { actor: owner.actor, userId: member.userId })
  expect(
    await db
      .select()
      .from(workspaceMembership)
      .where(eq(workspaceMembership.userId, member.userId)),
  ).toEqual([])
})

test("orphan reactivation adopts only explicitly and refuses a manager lost before the batch", async () => {
  const { db, owner, admin } = await setup()
  const agent = await createAgent(db, { actor: owner.actor, name: "Orphan" })
  await db.delete(user).where(eq(user.id, owner.userId))
  await updateAgent(db, {
    actor: admin.actor,
    agentId: agent.id,
    name: "Edited orphan",
  })
  expect((await listAgents(db, admin.actor))[0]).toMatchObject({
    banned: true,
    agentOwnerUserId: null,
  })
  const raced = beforeFirstBatch(db, async () => {
    await db
      .update(workspaceMembership)
      .set({ role: "member" })
      .where(eq(workspaceMembership.userId, admin.userId))
  })
  await expect(
    updateAgent(raced, {
      actor: admin.actor,
      agentId: agent.id,
      banned: false,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    key: "errors.common.conflict",
    status: 409,
  })
  expect(
    (await db.select().from(user).where(eq(user.id, agent.id)))[0],
  ).toMatchObject({ banned: true, agentOwnerUserId: null })
  await db
    .update(workspaceMembership)
    .set({ role: "admin" })
    .where(eq(workspaceMembership.userId, admin.userId))
  expect(
    await updateAgent(db, {
      actor: admin.actor,
      agentId: agent.id,
      banned: false,
    }),
  ).toMatchObject({ banned: false, agentOwnerUserId: admin.userId })
})

// Mutation captured: checking only a non-null agentOwnerUserId lets an owner
// who lost membership authenticate and keeps key issuance enabled.
test("treats an agent whose owner lost membership as orphaned", async () => {
  const { admin, db, owner } = await setup()
  const agent = await createAgent(db, { actor: owner.actor, name: "Detached" })
  await db
    .delete(workspaceMembership)
    .where(
      and(
        eq(workspaceMembership.workspaceId, owner.workspaceId),
        eq(workspaceMembership.userId, owner.userId),
      ),
    )

  await expect(
    requireActor(db, {
      userId: agent.id,
      workspaceId: owner.workspaceId,
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" })
  expect((await listAgents(db, admin.actor))[0]).toMatchObject({
    agentOwnerUserId: owner.userId,
    banned: true,
  })
  expect(
    (await listWorkspaceMembers(db, admin.actor)).find(
      (row) => row.id === agent.id,
    ),
  ).toMatchObject({ banned: true, kind: "agent" })

  let issuerCalls = 0
  await expect(
    createAgentApiKey(
      db,
      issuer(db, async () => {
        issuerCalls += 1
      }),
      { ...keyInput, actor: admin.actor, agentId: agent.id },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(issuerCalls).toBe(0)

  await expect(
    updateAgent(db, {
      actor: admin.actor,
      agentId: agent.id,
      banned: false,
    }),
  ).resolves.toMatchObject({
    agentOwnerUserId: admin.userId,
    banned: false,
  })
})

test("owner deletion between agent read and update cannot resurrect the stale owner", async () => {
  const { db, owner, admin } = await setup()
  const agent = await createAgent(db, {
    actor: owner.actor,
    name: "Racing owner",
  })
  const raced = beforeFirstBatch(db, async () => {
    await db.delete(user).where(eq(user.id, owner.userId))
  })
  await expect(
    updateAgent(raced, {
      actor: admin.actor,
      agentId: agent.id,
      name: "Stale write",
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    key: "errors.common.conflict",
    status: 409,
  })
  expect(
    (await db.select().from(user).where(eq(user.id, agent.id)))[0],
  ).toMatchObject({ name: "Racing owner", agentOwnerUserId: null })
})

test("orphan key issuance refuses before the issuer and revokes a key orphaned during issuance", async () => {
  const { db, owner, admin } = await setup()
  const agent = await createAgent(db, {
    actor: owner.actor,
    name: "Key boundary",
  })
  await db
    .update(user)
    .set({ agentOwnerUserId: null })
    .where(eq(user.id, agent.id))
  let calls = 0
  const auth = issuer(db, async () => {
    calls += 1
    await db.delete(user).where(eq(user.id, owner.userId))
  })
  const input = { actor: admin.actor, agentId: agent.id, ...keyInput }
  await expect(createAgentApiKey(db, auth, input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  })
  expect(calls).toBe(0)
  expect(await db.select().from(apikey)).toEqual([])
  await db
    .update(user)
    .set({ agentOwnerUserId: owner.userId })
    .where(eq(user.id, agent.id))
  await expect(createAgentApiKey(db, auth, input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  })
  expect(calls).toBe(1)
  expect(await db.select().from(apikey)).toEqual([
    expect.objectContaining({ enabled: false }),
  ])
})

// Mutation captured: skipping the live owner-membership check after issuer
// persistence returns a key for an agent whose owner left mid-request.
test("revokes a child key when its owner leaves during issuance", async () => {
  const { admin, db, owner } = await setup()
  const agent = await createAgent(db, {
    actor: admin.actor,
    name: "Racing owner membership",
  })
  let calls = 0
  const auth = issuer(db, async () => {
    calls += 1
    // Simulate the legacy data state: the owner loses membership without the
    // new removeMember sweep clearing the agent owner or its existing keys.
    await db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.workspaceId, owner.workspaceId),
          eq(workspaceMembership.userId, admin.userId),
        ),
      )
  })

  await expect(
    createAgentApiKey(db, auth, {
      ...keyInput,
      actor: owner.actor,
      agentId: agent.id,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" })
  expect(calls).toBe(1)
  expect(
    await db.select().from(apikey).where(eq(apikey.referenceId, agent.id)),
  ).toEqual([expect.objectContaining({ enabled: false })])
})
