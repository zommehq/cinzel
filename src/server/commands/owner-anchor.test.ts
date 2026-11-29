import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import {
  account,
  activityEvent,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { createAuth } from "../auth"
import {
  beforeFirstBatch,
  createFileDb,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "../test/memory-db"
import { createAgent, updateAgent } from "./agent-member"
import { removeMember, updateMemberRole } from "./membership"
import { listWorkspaceMembers } from "./workspace"

const now = new Date("2026-10-21T04:00:00Z")
const authAppUrl = "https://cinzel.example"

async function authScenario() {
  const dir = mkdtempSync(join(tmpdir(), "cinzel-owner-anchor-"))
  const file = join(dir, "auth.db")
  const fileDb = createFileDb(file)
  try {
    const auth = createAuth({
      APP_URL: authAppUrl,
      AUTH_SIGNUP: "open",
      BETTER_AUTH_SECRET: "owner-anchor-test-secret-0123456789abcdef",
      DATABASE_URL: `file:${file}`,
      ENV: "production",
    })
    const owner = await seedOwner(fileDb.db, {
      email: "owner@cinzel.local",
      name: "Human owner",
      now,
    })
    const context = await auth.$context
    const password = "owner-anchor-fixture-password-123"
    const passwordHash = await context.password.hash(password)
    await fileDb.db.insert(account).values({
      accountId: owner.userId,
      createdAt: now,
      id: owner.userId,
      password: passwordHash,
      providerId: "credential",
      updatedAt: now,
      userId: owner.userId,
    })
    const signIn = await auth.handler(
      new Request(`${authAppUrl}/auth/sign-in/email`, {
        body: JSON.stringify({
          email: owner.actor.email,
          password,
        }),
        headers: {
          "content-type": "application/json",
          origin: authAppUrl,
        },
        method: "POST",
      }),
    )
    if (signIn.status !== 200)
      throw new Error(
        `test fixture could not sign in: ${signIn.status} ${await signIn.text()}`,
      )
    const cookie = signIn.headers
      .getSetCookie()
      .map((line) => line.split(";")[0])
      .filter(
        (part) =>
          part.startsWith("cinzel.session_token=") ||
          part.startsWith("__Secure-cinzel.session_token="),
      )
      .join("; ")
    return {
      auth,
      cookie,
      dir,
      fileDb,
      owner,
    }
  } catch (error) {
    fileDb.close()
    rmSync(dir, { force: true, recursive: true })
    throw error
  }
}

async function ownerSnapshot(
  db: ReturnType<typeof createMemoryDb>,
  owner: { userId: string; workspaceId: string },
) {
  return {
    members: await db
      .select()
      .from(workspaceMembership)
      .where(eq(workspaceMembership.workspaceId, owner.workspaceId)),
    users: await db.select().from(user).where(eq(user.id, owner.userId)),
  }
}

function synchronizeMembershipReads(
  db: ReturnType<typeof createMemoryDb>,
  expectedReads: number,
) {
  let reads = 0
  let release!: () => void
  const bothRead = new Promise<void>((resolve) => {
    release = resolve
  })
  const memberships = db.query.workspaceMembership
  const query = {
    ...db.query,
    workspaceMembership: {
      ...memberships,
      findFirst: async (...args: Parameters<typeof memberships.findFirst>) => {
        const row = await memberships.findFirst(...args)
        reads += 1
        if (reads === expectedReads) release()
        if (reads <= expectedReads) await bothRead
        return row
      },
    },
  }
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") return query
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

const authMutationRoutes = [
  "/auth/delete-user",
  "/auth/admin/ban-user",
  "/auth/admin/remove-user",
] as const

describe("workspace owner anchors", () => {
  test.each(authMutationRoutes)(
    "o handler autenticado real preserva o dono em %s",
    async (path) => {
      const scenario = await authScenario()
      try {
        const before = await ownerSnapshot(scenario.fileDb.db, scenario.owner)
        const sessionResponse = await scenario.auth.handler(
          new Request(`${authAppUrl}/auth/get-session`, {
            headers: { cookie: scenario.cookie, origin: authAppUrl },
          }),
        )
        expect(sessionResponse.status).toBe(200)
        await expect(sessionResponse.json()).resolves.toMatchObject({
          user: { id: scenario.owner.userId },
        })

        const response = await scenario.auth.handler(
          new Request(`${authAppUrl}${path}`, {
            body: JSON.stringify({ userId: scenario.owner.userId }),
            headers: {
              "content-type": "application/json",
              cookie: scenario.cookie,
              origin: authAppUrl,
            },
            method: "POST",
          }),
        )

        expect(response.status).toBe(404)
        await expect(
          ownerSnapshot(scenario.fileDb.db, scenario.owner),
        ).resolves.toEqual(before)
      } finally {
        scenario.fileDb.close()
        rmSync(scenario.dir, { force: true, recursive: true })
      }
    },
  )

  test("updateAgent não pode banir o dono humano e não grava nada", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const before = await ownerSnapshot(db, owner)

    await expect(
      updateAgent(db, {
        actor: owner.actor,
        agentId: owner.userId,
        banned: true,
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      key: "errors.member.notFound",
    })
    await expect(ownerSnapshot(db, owner)).resolves.toEqual(before)
  })

  test("createAgent cria somente membro e recusa promoção a dono", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const agent = await createAgent(db, {
      actor: owner.actor,
      name: "Host",
    })
    const membership = await db.query.workspaceMembership.findFirst({
      where: and(
        eq(workspaceMembership.userId, agent.id),
        eq(workspaceMembership.workspaceId, owner.workspaceId),
      ),
    })
    expect(membership?.role).toBe("member")

    const before = await ownerSnapshot(db, {
      userId: agent.id,
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        role: "owner",
        userId: agent.id,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      key: "errors.member.cannotChangeOwner",
    })
    await expect(
      ownerSnapshot(db, { userId: agent.id, workspaceId: owner.workspaceId }),
    ).resolves.toEqual(before)
  })

  test("leitura obsoleta da despromoção não remove o dono final", async () => {
    // Mutação capturada: remover keepsAnOwner da atualização deixa zero donos.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateMemberRole(db, {
        actor: second.actor,
        now,
        role: "admin",
        userId: owner.userId,
      })
    })

    await expect(
      updateMemberRole(raced, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: second.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.lastOwner" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((member) => member.id === owner.userId)?.role).toBe(
      "admin",
    )
    expect(members.find((member) => member.id === second.userId)?.role).toBe(
      "owner",
    )
  })

  test("leitura obsoleta da remoção não remove o dono final", async () => {
    // Mutação capturada: remover keepsAnOwner da remoção deixa zero donos.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await removeMember(db, {
        actor: second.actor,
        now,
        userId: owner.userId,
      })
    })

    await expect(
      removeMember(raced, {
        actor: owner.actor,
        now,
        userId: second.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.lastOwner" })
    const members = await listWorkspaceMembers(db, second.actor)
    expect(members.map((member) => member.id)).toEqual([second.userId])
    expect(members[0]?.role).toBe("owner")
  })

  test("duas despromoções concorrentes deixam um dono", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    const concurrent = synchronizeMembershipReads(db, 2)
    const results = await Promise.allSettled([
      updateMemberRole(concurrent, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: second.userId,
      }),
      updateMemberRole(concurrent, {
        actor: second.actor,
        now,
        role: "admin",
        userId: owner.userId,
      }),
    ])
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({
      key: "errors.member.lastOwner",
    })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.filter((member) => member.role === "owner")).toHaveLength(1)
    const changes = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "member.role_changed"),
          eq(activityEvent.workspaceId, owner.workspaceId),
        ),
      )
    expect(changes).toHaveLength(1)
  })

  test("duas remoções concorrentes deixam um dono", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    const concurrent = synchronizeMembershipReads(db, 2)
    const results = await Promise.allSettled([
      removeMember(concurrent, {
        actor: owner.actor,
        now,
        userId: second.userId,
      }),
      removeMember(concurrent, {
        actor: second.actor,
        now,
        userId: owner.userId,
      }),
    ])
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    expect(rejected).toHaveLength(1)
    expect(rejected[0]?.reason).toMatchObject({
      key: "errors.member.lastOwner",
    })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members).toHaveLength(1)
    expect(members[0]?.role).toBe("owner")
    const removals = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "member.removed"),
          eq(activityEvent.workspaceId, owner.workspaceId),
        ),
      )
    expect(removals).toHaveLength(1)
  })
})
