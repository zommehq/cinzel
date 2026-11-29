import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { ROOT_USER_EMAIL } from "@/server/auth/root-token"
import * as schema from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import { recoverWorkspaceOwner } from "./recover-owner"
import type { AppDatabase } from "./types"
import { createWorkspaceWithOwner } from "./workspace"

const now = new Date("2026-10-21T05:00:00Z")

async function snapshot(db: AppDatabase) {
  const tables = await db.all<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' order by name`,
  )
  return Promise.all(
    tables.map(async ({ name }) => ({
      name,
      rows: await db.all(sql.raw(`select * from "${name}" order by rowid`)),
    })),
  )
}

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now })
  const target = await seedMember(db, {
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const workspace = await db.query.workspace.findFirst({
    where: eq(schema.workspace.id, owner.workspaceId),
  })
  if (!workspace?.slug) throw new Error("Missing fixture workspace slug")
  return { db, owner, target, workspace }
}

describe("recuperação offline de owner", () => {
  // Mutation captured: resolving the approved id as a slug recovers another workspace.
  test("recusa apply quando A some após preview e B assume seu id como slug", async () => {
    const { db: previewDb, target, workspace: a } = await fixture()
    const preview = await recoverWorkspaceOwner(previewDb, {
      email: target.email,
      workspace: a.id,
    })
    // A replaced database keeps the target e-mail, but contains only workspace B.
    const db = createMemoryDb()
    await seedOutsider(db, { email: target.email })
    const bOwner = await seedOutsider(db)
    const b = await createWorkspaceWithOwner(db, {
      userId: bOwner.userId,
      workspaceName: a.id,
    })
    expect(
      await db.query.workspace.findFirst({
        where: eq(schema.workspace.id, b.workspaceId),
      }),
    ).toMatchObject({ slug: a.id })
    const before = await snapshot(db)
    await expect(
      recoverWorkspaceOwner(db, {
        apply: true,
        email: target.email,
        workspaceId: preview.workspaceId,
      }),
    ).rejects.toThrow("Workspace not found")
    expect(await snapshot(db)).toEqual(before)
    expect(
      await recoverWorkspaceOwner(db, {
        apply: true,
        email: target.email,
        workspaceId: b.workspaceId,
      }),
    ).toMatchObject({ applied: true, workspaceId: b.workspaceId })
  })
  // Mutation captured: findFirst over id OR slug chooses the wrong tenant.
  test.each([false, true])(
    "recusa colisão normal de slug com id antes de escrever (apply=%s)",
    async (apply) => {
      const db = createMemoryDb()
      const a = await seedOwner(db, { now })
      const bOwner = await seedOutsider(db, { now })
      const b = await createWorkspaceWithOwner(db, {
        now,
        userId: bOwner.userId,
        workspaceName: a.workspaceId,
      })
      const target = await seedOutsider(db, { now })
      expect(
        await db.query.workspace.findFirst({
          where: eq(schema.workspace.id, b.workspaceId),
        }),
      ).toMatchObject({ slug: a.workspaceId })
      const before = await snapshot(db)
      await expect(
        recoverWorkspaceOwner(db, {
          apply,
          email: target.email,
          now,
          workspace: a.workspaceId,
        }),
      ).rejects.toThrow("Workspace selector is ambiguous; use the workspace id")
      expect(await snapshot(db)).toEqual(before)
      expect(
        await db.query.user.findMany({
          where: eq(schema.user.email, ROOT_USER_EMAIL),
        }),
      ).toEqual([])
      expect(
        await db.query.activityEvent.findMany({
          where: eq(schema.activityEvent.type, "member.recovered"),
        }),
      ).toEqual([])
      expect(
        await db.query.workspaceMembership.findMany({
          where: eq(schema.workspaceMembership.userId, target.userId),
        }),
      ).toEqual([])
      // An unambiguous canonical id still recovers B and never A.
      const control = await recoverWorkspaceOwner(db, {
        apply,
        email: target.email,
        now,
        workspace: b.workspaceId,
      })
      expect(control.workspaceId).toBe(b.workspaceId)
      expect(control.applied).toBe(apply)
    },
  )

  // Mutation captured: removing workspace scoping mistakes another workspace's owner for this one.
  test("ownership em outro workspace não impede nem altera a recuperação do alvo", async () => {
    const { db, target, workspace } = await fixture()
    const other = await seedOwner(db, { now })
    await db.insert(schema.workspaceMembership).values({
      createdAt: now,
      email: target.email,
      id: crypto.randomUUID(),
      role: "owner",
      updatedAt: now,
      userId: target.userId,
      workspaceId: other.workspaceId,
    })
    const otherBefore = await db.query.workspaceMembership.findMany({
      where: eq(schema.workspaceMembership.workspaceId, other.workspaceId),
    })
    expect(
      await recoverWorkspaceOwner(db, {
        apply: true,
        email: target.email,
        now,
        workspace: workspace.id,
      }),
    ).toMatchObject({
      applied: true,
      previousRole: "member",
      workspaceId: workspace.id,
    })
    expect(
      await db.query.workspaceMembership.findMany({
        where: eq(schema.workspaceMembership.workspaceId, other.workspaceId),
      }),
    ).toEqual(otherBefore)
    const events = await db.query.activityEvent.findMany({
      where: eq(schema.activityEvent.type, "member.recovered"),
    })
    expect(events).toHaveLength(1)
    expect(events[0]?.workspaceId).toBe(workspace.id)
  })

  // Mutation captured: skipping the membership write or root audit breaks recovery.
  test("recupera workspace sem owner e reutiliza o root em outra recuperação", async () => {
    const { db, owner, target, workspace } = await fixture()
    await db
      .delete(schema.workspaceMembership)
      .where(eq(schema.workspaceMembership.userId, owner.userId))
    await db.insert(schema.account).values({
      accountId: target.userId,
      createdAt: now,
      id: crypto.randomUUID(),
      password: "fixture-password-hash",
      providerId: "credential",
      updatedAt: now,
      userId: target.userId,
    })
    await db.insert(schema.session).values({
      createdAt: now,
      expiresAt: new Date(now.getTime() + 60000),
      id: crypto.randomUUID(),
      token: crypto.randomUUID(),
      updatedAt: now,
      userId: target.userId,
    })
    await db.insert(schema.apikey).values({
      createdAt: now,
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      referenceId: target.userId,
      updatedAt: now,
    })
    const privateBefore = {
      accounts: await db.query.account.findMany(),
      keys: await db.query.apikey.findMany(),
      sessions: await db.query.session.findMany(),
    }
    const targetBefore = await db.query.user.findFirst({
      where: eq(schema.user.id, target.userId),
    })
    const result = await recoverWorkspaceOwner(db, {
      apply: true,
      email: ` ${target.email.toUpperCase()} `,
      now,
      workspace: workspace.slug ?? "",
    })
    expect(result).toMatchObject({
      applied: true,
      previousRole: "member",
      role: "owner",
      userId: target.userId,
      workspaceId: workspace.id,
    })
    expect(
      await db.query.workspaceMembership.findFirst({
        where: eq(schema.workspaceMembership.userId, target.userId),
      }),
    ).toMatchObject({ role: "owner" })
    expect(
      await db.query.user.findFirst({
        where: eq(schema.user.id, target.userId),
      }),
    ).toEqual(targetBefore)
    const root = await db.query.user.findFirst({
      where: eq(schema.user.email, ROOT_USER_EMAIL),
    })
    expect(root).toMatchObject({
      emailVerified: true,
      kind: "human",
      name: "Root",
      role: "user",
    })
    const event = await db.query.activityEvent.findFirst({
      where: eq(schema.activityEvent.type, "member.recovered"),
    })
    expect(event).toMatchObject({
      actorCredentialId: null,
      actorKind: "root",
      actorUserId: root?.id,
      issueId: null,
      targetId: target.userId,
      targetType: "member",
      workspaceId: workspace.id,
    })
    expect(JSON.parse(event?.payload ?? "null")).toEqual({
      previousRole: "member",
      role: "owner",
    })
    const outsider = await seedOutsider(db, { now })
    await recoverWorkspaceOwner(db, {
      apply: true,
      email: outsider.email,
      now,
      workspace: workspace.id,
    })
    const events = await db.query.activityEvent.findMany({
      where: eq(schema.activityEvent.type, "member.recovered"),
    })
    expect(events).toHaveLength(2)
    expect(events.every((row) => row.actorUserId === root?.id)).toBe(true)
    expect(JSON.parse(events[1]?.payload ?? "null")).toEqual({
      previousRole: null,
      role: "owner",
    })
    expect({
      accounts: await db.query.account.findMany(),
      keys: await db.query.apikey.findMany(),
      sessions: await db.query.session.findMany(),
    }).toEqual(privateBefore)
    expect(
      await db.query.account.findMany({
        where: eq(schema.account.userId, root?.id ?? ""),
      }),
    ).toEqual([])
    expect(
      await db.query.workspaceMembership.findMany({
        where: eq(schema.workspaceMembership.userId, root?.id ?? ""),
      }),
    ).toEqual([])
    expect(
      await db.query.user.findMany({
        where: eq(schema.user.email, ROOT_USER_EMAIL),
      }),
    ).toHaveLength(1)
  })

  // Mutation captured: writing root, audit, or membership during preview/no-op.
  test("dry-run e usuário já owner não alteram nenhuma linha", async () => {
    const { db, owner, target, workspace } = await fixture()
    const before = await snapshot(db)
    expect(
      await recoverWorkspaceOwner(db, {
        email: target.email,
        workspace: workspace.id,
      }),
    ).toMatchObject({ applied: false, previousRole: "member" })
    expect(await snapshot(db)).toEqual(before)
    expect(
      await recoverWorkspaceOwner(db, {
        apply: true,
        email: owner.actor.email,
        workspace: workspace.id,
      }),
    ).toMatchObject({ applied: false, previousRole: "owner" })
    expect(await snapshot(db)).toEqual(before)
  })

  // Mutation captured: removing any eligibility refusal writes a root/audit/membership.
  test.each([
    ["workspace", "Workspace not found"],
    ["email", "User e-mail not found"],
    ["agent", "An agent cannot be recovered"],
    ["root", "The root account cannot be recovered"],
    ["banned", "The target user is banned or disabled"],
  ])("recusa %s sem alterar nenhuma tabela", async (kind, reason) => {
    const { db, target, workspace } = await fixture()
    let email = target.email
    let workspaceInput = workspace.id
    if (kind === "workspace") workspaceInput = "missing"
    if (kind === "email") email = "missing@example.invalid"
    if (kind === "root") {
      await db
        .update(schema.user)
        .set({ email: ROOT_USER_EMAIL })
        .where(eq(schema.user.id, target.userId))
      email = ROOT_USER_EMAIL.toUpperCase()
    }
    if (kind === "agent")
      await db
        .update(schema.user)
        .set({ kind: "agent" })
        .where(eq(schema.user.id, target.userId))
    if (kind === "banned")
      await db
        .update(schema.user)
        .set({ banned: true })
        .where(eq(schema.user.id, target.userId))
    const before = await snapshot(db)
    await expect(
      recoverWorkspaceOwner(db, {
        apply: true,
        email,
        workspace: workspaceInput,
      }),
    ).rejects.toThrow(reason)
    expect(await snapshot(db)).toEqual(before)
  })

  // Mutation captured: dropping runAtomic leaves a root behind after the event fails.
  test("falha de auditoria reverte root e membership no mesmo batch", async () => {
    const { db, target, workspace } = await fixture()
    await db.run(
      sql`create trigger reject_recovery before insert on activity_event when NEW.type = 'member.recovered' begin select raise(abort, 'fixture audit failure'); end`,
    )
    const before = await snapshot(db)
    await expect(
      recoverWorkspaceOwner(db, {
        apply: true,
        email: target.email,
        workspace: workspace.id,
      }),
    ).rejects.toThrow()
    expect(await snapshot(db)).toEqual(before)
  })

  // Mutation captured: trusting the pre-batch read recovers a newly banned user.
  test.each(["banned", "agent"])(
    "alvo torna-se %s entre leitura e batch sem criar root nem evento",
    async (change) => {
      const { db, target, workspace } = await fixture()
      let afterBan: Awaited<ReturnType<typeof snapshot>> = []
      const interleaved = beforeFirstBatch(db, async () => {
        await db
          .update(schema.user)
          .set(change === "banned" ? { banned: true } : { kind: "agent" })
          .where(eq(schema.user.id, target.userId))
        afterBan = await snapshot(db)
      })
      await expect(
        recoverWorkspaceOwner(interleaved, {
          apply: true,
          email: target.email,
          workspace: workspace.id,
        }),
      ).rejects.toThrow(
        change === "banned"
          ? "The target user is banned or disabled"
          : "An agent cannot be recovered",
      )
      expect(await snapshot(db)).toEqual(afterBan)
    },
  )

  // Mutation captured: checking idempotency only before the batch emits a duplicate.
  test("promoção concorrente antes do batch vira no-op sem criar root", async () => {
    const { db, target, workspace } = await fixture()
    let afterPromotion: Awaited<ReturnType<typeof snapshot>> = []
    const interleaved = beforeFirstBatch(db, async () => {
      await db
        .update(schema.workspaceMembership)
        .set({ role: "owner" })
        .where(eq(schema.workspaceMembership.userId, target.userId))
      afterPromotion = await snapshot(db)
    })
    expect(
      await recoverWorkspaceOwner(interleaved, {
        apply: true,
        email: target.email,
        workspace: workspace.id,
      }),
    ).toMatchObject({ applied: false, previousRole: "owner" })
    expect(await snapshot(db)).toEqual(afterPromotion)
  })
})
