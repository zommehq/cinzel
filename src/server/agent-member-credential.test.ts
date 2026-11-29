import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { expect, test } from "vitest"
import { resolveApiActor } from "./api-actor"
import { createAuth } from "./auth"
import {
  createAgent,
  createAgentApiKey,
  listAgents,
  revokeAgentApiKey,
  updateAgent,
} from "./commands/agent-member"
import { addComment, createIssue, listComments } from "./commands/issue"
import {
  activityEvent,
  apikey,
  comment,
  user,
  workspaceMembership,
} from "./db/schema"
import { createFileDb, seedMember, seedOwner } from "./test/memory-db"

test("real agent credentials act as member and refuse deactivation, revocation, expiry and a second workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-agent-key-"))
  const file = join(dir, "agent.db")
  const fileDb = createFileDb(file)
  const env = {
    APP_URL: "http://localhost:3287",
    BETTER_AUTH_SECRET: "agent-key-test-secret-0123456789abcdef",
    DATABASE_URL: `file:${file}`,
    ENV: "local",
  }
  try {
    const owner = await seedOwner(fileDb.db)
    const foreign = await seedOwner(fileDb.db)
    const auth = createAuth(env)
    const agent = await createAgent(fileDb.db, {
      actor: owner.actor,
      name: "Hermes",
    })
    const key = await createAgentApiKey(fileDb.db, auth, {
      actor: owner.actor,
      agentId: agent.id,
      expiresInDays: 1,
      name: "Hermes fixture",
      scopes: ["issues:read", "issues:write"],
    })
    const request = () =>
      new Request(`${env.APP_URL}/mcp`, {
        headers: { authorization: `Bearer ${key.key}` },
        method: "POST",
      })
    expect(await resolveApiActor(request(), env)).toMatchObject({
      credentialId: key.id,
      kind: "ai_agent",
      role: "member",
      scopes: ["issues:read", "issues:write"],
      userId: agent.id,
      workspaceId: owner.workspaceId,
    })
    await updateAgent(fileDb.db, {
      actor: owner.actor,
      agentId: agent.id,
      banned: true,
    })
    await expect(resolveApiActor(request(), env)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    })
    await updateAgent(fileDb.db, {
      actor: owner.actor,
      agentId: agent.id,
      banned: false,
    })
    expect((await resolveApiActor(request(), env)).userId).toBe(agent.id)
    await fileDb.db.insert(workspaceMembership).values({
      createdAt: new Date(),
      email: agent.email,
      id: crypto.randomUUID(),
      role: "member",
      updatedAt: new Date(),
      userId: agent.id,
      workspaceId: foreign.workspaceId,
    })
    await fileDb.db
      .update(apikey)
      .set({ metadata: JSON.stringify({ workspaceId: foreign.workspaceId }) })
      .where(eq(apikey.id, key.id))
    await expect(resolveApiActor(request(), env)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    })
    await fileDb.db
      .update(apikey)
      .set({ metadata: JSON.stringify({ workspaceId: owner.workspaceId }) })
      .where(eq(apikey.id, key.id))
    expect((await resolveApiActor(request(), env)).userId).toBe(agent.id)
    const expiring = await createAgentApiKey(fileDb.db, auth, {
      actor: owner.actor,
      agentId: agent.id,
      expiresInDays: 1,
      name: "Expiry fixture",
      scopes: ["issues:read"],
    })
    await fileDb.db
      .update(apikey)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(apikey.id, expiring.id))
    await expect(
      resolveApiActor(
        new Request(`${env.APP_URL}/mcp`, {
          headers: { authorization: `Bearer ${expiring.key}` },
          method: "POST",
        }),
        env,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" })
    await revokeAgentApiKey(fileDb.db, {
      actor: owner.actor,
      agentId: agent.id,
      keyId: key.id,
    })
    await expect(resolveApiActor(request(), env)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    })
  } finally {
    fileDb.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("creator deletion denies a real agent key, retains history, and explicit reactivation transfers ownership", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-orphan-key-"))
  const file = join(dir, "agent.db")
  const fileDb = createFileDb(file)
  const env = {
    APP_URL: "http://localhost:3289",
    BETTER_AUTH_SECRET: "orphan-key-test-secret-0123456789abcdef",
    DATABASE_URL: `file:${file}`,
    ENV: "local",
  }
  try {
    const owner = await seedOwner(fileDb.db)
    const admin = await seedMember(fileDb.db, {
      workspaceId: owner.workspaceId,
      role: "admin",
    })
    const auth = createAuth(env)
    const agent = await createAgent(fileDb.db, {
      actor: owner.actor,
      name: "Historical agent",
    })
    const key = await createAgentApiKey(fileDb.db, auth, {
      actor: owner.actor,
      agentId: agent.id,
      expiresInDays: 1,
      name: "Orphan fixture",
      scopes: ["issues:read"],
    })
    const request = () =>
      new Request(`${env.APP_URL}/mcp`, {
        headers: { authorization: `Bearer ${key.key}` },
        method: "POST",
      })
    const actor = await resolveApiActor(request(), env)
    const issue = await createIssue(fileDb.db, {
      actor: admin.actor,
      teamId: owner.teamId,
      title: "Retained history",
    })
    await addComment(fileDb.db, {
      actor,
      issueId: issue.id,
      body: "Agent historical comment",
    })
    await fileDb.db.delete(user).where(eq(user.id, owner.userId))
    expect(
      (await fileDb.db.select().from(user).where(eq(user.id, agent.id)))[0]
        ?.agentOwnerUserId,
    ).toBeNull()
    await expect(resolveApiActor(request(), env)).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      status: 401,
    })
    expect(
      (await listAgents(fileDb.db, admin.actor)).find(
        (row) => row.id === agent.id,
      ),
    ).toMatchObject({ banned: true, agentOwnerUserId: null })
    expect(
      await listComments(fileDb.db, { actor: admin.actor, issueId: issue.id }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: "Agent historical comment" }),
      ]),
    )
    expect(
      await fileDb.db
        .select()
        .from(comment)
        .where(eq(comment.authorUserId, agent.id)),
    ).toHaveLength(1)
    expect(
      (await fileDb.db.select().from(activityEvent)).some(
        (row) => row.actorUserId === agent.id,
      ),
    ).toBe(true)
    // Editing the name is not authorization to adopt or reactivate an orphan.
    await updateAgent(fileDb.db, {
      actor: admin.actor,
      agentId: agent.id,
      name: "Still inactive",
    })
    await expect(resolveApiActor(request(), env)).rejects.toMatchObject({
      status: 401,
    })
    const reactivated = await updateAgent(fileDb.db, {
      actor: admin.actor,
      agentId: agent.id,
      banned: false,
    })
    expect(reactivated).toMatchObject({
      banned: false,
      agentOwnerUserId: admin.userId,
    })
    expect((await resolveApiActor(request(), env)).userId).toBe(agent.id)
  } finally {
    fileDb.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
