import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq, sql } from "drizzle-orm"
import { afterEach, expect, test } from "vitest"
import { createAuth } from "@/server/auth"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import {
  apiKeyAuditEvent,
  apikey,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { handleMcpRequest } from "@/server/mcp-http"
import {
  beforeFirstBatch,
  createFileDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import { acceptPendingInvites, inviteMember, removeMember } from "./membership"
import { createWorkspaceWithOwner } from "./workspace"

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cinzel-member-keys-"))
  const file = join(root, "test.db")
  const fileDb = createFileDb(file)
  cleanups.push(() => {
    fileDb.close()
    rmSync(root, { recursive: true, force: true })
  })
  const db = fileDb.db
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const env = {
    APP_URL: "http://localhost:3358",
    BETTER_AUTH_SECRET: "membership-key-test-secret-0123456789abcdef",
    DATABASE_URL: `file:${file}`,
    ENV: "local",
  }
  const auth = createAuth(env)
  async function issue(
    userId = member.userId,
    workspaceId = owner.workspaceId,
  ) {
    return auth.api.createApiKey({
      body: {
        configId: AGENT_API_KEY_CONFIG_ID,
        metadata: { workspaceId },
        name: "Removal fixture",
        permissions: { issues: ["read"] },
        userId,
      },
    })
  }
  async function mcpStatus(key: string) {
    const response = await handleMcpRequest(
      new Request(`${env.APP_URL}/mcp`, {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "x-api-key": key,
        },
        method: "POST",
      }),
      env,
    )
    await response.text()
    return response.status
  }
  async function keyState(id: string) {
    return db
      .select({ enabled: apikey.enabled, updatedAt: apikey.updatedAt })
      .from(apikey)
      .where(eq(apikey.id, id))
  }
  async function revocations() {
    return db
      .select({ keyId: apiKeyAuditEvent.keyId })
      .from(apiKeyAuditEvent)
      .where(eq(apiKeyAuditEvent.action, "revoked"))
  }
  return { db, issue, keyState, mcpStatus, member, owner, revocations }
}

test("removal revokes only the leaver's workspace keys, audits both, and reinviting cannot restore MCP access", async () => {
  const { db, issue, keyState, mcpStatus, member, owner, revocations } =
    await fixture()
  const other = await createWorkspaceWithOwner(db, {
    teamKey: "OTH",
    teamName: "Other",
    userId: member.userId,
    workspaceName: "Other workspace",
  })
  const first = await issue()
  const second = await issue()
  const elsewhere = await issue(member.userId, other.workspaceId)
  const someoneElse = await issue(owner.userId)
  const disabled = await issue()
  const unchangedAt = new Date(Date.now() - 1000)
  await db
    .update(apikey)
    .set({ enabled: false, updatedAt: unchangedAt })
    .where(eq(apikey.id, disabled.id))
  const otherConfigId = crypto.randomUUID()
  await db.insert(apikey).values({
    configId: "other",
    createdAt: unchangedAt,
    enabled: true,
    id: otherConfigId,
    key: "fixture-hash",
    metadata: JSON.stringify({ workspaceId: owner.workspaceId }),
    referenceId: member.userId,
    updatedAt: unchangedAt,
  })
  const stored = await db
    .select({ metadata: apikey.metadata })
    .from(apikey)
    .where(eq(apikey.id, first.id))
  expect(stored).toEqual([
    { metadata: JSON.stringify({ workspaceId: owner.workspaceId }) },
  ])
  expect(await mcpStatus(first.key)).toBe(200)
  const now = new Date()
  await removeMember(db, { actor: owner.actor, now, userId: member.userId })
  for (const key of [first, second])
    expect(await keyState(key.id)).toEqual([{ enabled: false, updatedAt: now }])
  expect(await keyState(disabled.id)).toEqual([
    { enabled: false, updatedAt: unchangedAt },
  ])
  expect(await keyState(otherConfigId)).toEqual([
    { enabled: true, updatedAt: unchangedAt },
  ])
  for (const key of [elsewhere, someoneElse])
    expect((await keyState(key.id))[0]?.enabled).toBe(true)
  expect((await revocations()).map((row) => row.keyId).sort()).toEqual(
    [first.id, second.id, disabled.id].sort(),
  )
  expect(await mcpStatus(first.key)).toBe(401)
  const [identity] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, member.userId))
  await inviteMember(db, {
    actor: owner.actor,
    email: identity.email,
    role: "member",
  })
  await acceptPendingInvites(db, {
    email: identity.email,
    emailVerified: true,
    userId: member.userId,
  })
  expect(
    await db
      .select({ userId: workspaceMembership.userId })
      .from(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, member.userId),
          eq(workspaceMembership.workspaceId, owner.workspaceId),
        ),
      ),
  ).toEqual([{ userId: member.userId }])
  expect(await mcpStatus(first.key)).toBe(401)
})

test("a failure after key revocation rolls back keys, private audit and membership together", async () => {
  const { db, issue, keyState, member, owner, revocations } = await fixture()
  const key = await issue()
  const before = await keyState(key.id)
  await db.run(
    sql`create trigger fail_member_delete before delete on workspace_membership begin select raise(abort, 'injected removal failure'); end`,
  )
  await expect(
    removeMember(db, { actor: owner.actor, userId: member.userId }),
  ).rejects.toThrow(/injected removal failure/)
  expect(await keyState(key.id)).toEqual(before)
  expect(await revocations()).toEqual([])
  expect(
    await db
      .select({ userId: workspaceMembership.userId })
      .from(workspaceMembership)
      .where(eq(workspaceMembership.userId, member.userId)),
  ).toEqual([{ userId: member.userId }])
  await db.run(sql`drop trigger fail_member_delete`)
  await removeMember(db, { actor: owner.actor, userId: member.userId })
  expect((await keyState(key.id))[0]?.enabled).toBe(false)
})

test("the owner guard inside the batch leaves keys and audit untouched", async () => {
  const { db, issue, keyState, member, owner, revocations } = await fixture()
  await db
    .update(workspaceMembership)
    .set({ role: "owner" })
    .where(eq(workspaceMembership.userId, member.userId))
  const key = await issue()
  const before = await keyState(key.id)
  const raced = beforeFirstBatch(db, async () => {
    await db
      .update(workspaceMembership)
      .set({ role: "member" })
      .where(eq(workspaceMembership.userId, owner.userId))
  })
  await expect(
    removeMember(raced, { actor: owner.actor, userId: member.userId }),
  ).rejects.toMatchObject({ key: "errors.member.lastOwner" })
  expect(await keyState(key.id)).toEqual(before)
  expect(await revocations()).toEqual([])
})

test("a removal losing its claim cannot revoke a key enabled after the winning removal", async () => {
  const { db, issue, keyState, member, owner, revocations } = await fixture()
  const key = await issue()
  const raced = beforeFirstBatch(db, async () => {
    await removeMember(db, { actor: owner.actor, userId: member.userId })
    // A sentinel enabled row makes an unguarded losing update observable.
    await db.update(apikey).set({ enabled: true }).where(eq(apikey.id, key.id))
  })
  await expect(
    removeMember(raced, { actor: owner.actor, userId: member.userId }),
  ).rejects.toMatchObject({ key: "errors.member.notFound" })
  expect((await keyState(key.id))[0]?.enabled).toBe(true)
  expect(await revocations()).toEqual([{ keyId: key.id }])
})
