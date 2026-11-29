import { readFileSync } from "node:fs"
import { and, eq, inArray, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { generateId } from "@/server/db/id"
import * as schema from "@/server/db/schema"
import { activityEvent, workspaceInvite } from "@/server/db/schema"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import {
  createMemoryDb,
  loadMigrationSql,
  migrationStatements,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import { createAgent } from "./agent-member"
import { assignIssue, createIssue, getIssue, listActivity } from "./issue"
import {
  acceptInviteBatchSize,
  acceptPendingInvites,
  inviteMember,
  listInvites,
  removeMember,
  revokeInvite,
  updateMemberRole,
} from "./membership"
import type { AppDatabase } from "./types"
import {
  listWorkspaceMembers,
  listWorkspacesForUser,
  requireActor,
} from "./workspace"

const now = new Date("2026-09-21T10:00:00Z")
const day = 24 * 60 * 60 * 1000

/** Workspace-level events (members, invites) of one workspace. */
async function workspaceActivity(db: AppDatabase, workspaceId: string) {
  const rows = await db
    .select({
      actorCredentialId: activityEvent.actorCredentialId,
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
      issueId: activityEvent.issueId,
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: activityEvent.targetType,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.workspaceId, workspaceId),
        inArray(activityEvent.targetType, ["member", "invite"]),
      ),
    )
  return rows.map((row) => ({ ...row, payload: JSON.parse(row.payload) }))
}

/**
 * The same database, but every read of pending invites is followed by
 * `interleave` before the caller continues: the hook stands in for a request
 * that lands between `acceptPendingInvites`' read and its claim.
 */
function afterInviteRead(db: AppDatabase, interleave: () => Promise<void>) {
  const invites = db.query.workspaceInvite
  const query = {
    ...db.query,
    workspaceInvite: {
      findMany: async (...args: Parameters<typeof invites.findMany>) => {
        const rows = await invites.findMany(...args)
        await interleave()
        return rows
      },
    },
  }
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") return query
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  }) as AppDatabase
}

describe("inviteMember", () => {
  test("admin invites by normalized e-mail with a 14-day expiry", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })

    const invite = await inviteMember(db, {
      actor: admin.actor,
      email: "  Ana.Silva@Cinzel.LOCAL ",
      now,
      role: "member",
    })

    expect(invite).toMatchObject({
      email: "ana.silva@cinzel.local",
      expiresAt: new Date(now.getTime() + 14 * day),
      invitedByUserId: admin.userId,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const pending = await listInvites(db, owner.actor, { now })
    expect(pending.map((row) => row.id)).toEqual([invite.id])
    expect(pending[0]?.invitedBy).toMatchObject({ id: admin.userId })
  })

  test("member cannot invite", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      inviteMember(db, {
        actor: member.actor,
        email: "x@cinzel.local",
        now,
        role: "member",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })

  test("refuses the reserved break-glass address", async () => {
    // Mutation captured: inviting root@cinzel.local plants a password
    // account that the token later adopts.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "  Root@cinzel.local ",
        now,
        role: "admin",
      }),
    ).rejects.toMatchObject({ key: "errors.invite.emailReserved" })
    await expect(listInvites(db, owner.actor, { now })).resolves.toHaveLength(0)
  })

  test("rejects an invalid e-mail and an owner role", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "not-an-email",
        now,
        role: "member",
      }),
    ).rejects.toMatchObject({ key: "errors.invite.emailInvalid" })
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "x@cinzel.local",
        now,
        // biome-ignore lint/suspicious/noExplicitAny: runtime guard under test
        role: "owner" as any,
      }),
    ).rejects.toMatchObject({ key: "errors.invite.roleInvalid" })
  })

  test("rejects an existing member and a duplicate pending invite", async () => {
    // Mutation captured: skipping the membership check would let an invite
    // shadow a member and later downgrade their role on accept.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      email: "Member@Cinzel.local",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: member.email.toUpperCase(),
        now,
        role: "admin",
      }),
    ).rejects.toMatchObject({ key: "errors.invite.alreadyMember" })

    await inviteMember(db, {
      actor: owner.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "NEW@cinzel.local",
        now,
        role: "admin",
      }),
    ).rejects.toMatchObject({ key: "errors.invite.alreadyInvited" })
    await expect(listInvites(db, owner.actor, { now })).resolves.toHaveLength(1)
  })

  test("re-inviting after expiry replaces the expired invite", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await inviteMember(db, {
      actor: owner.actor,
      email: "late@cinzel.local",
      now,
      role: "member",
    })
    const later = new Date(now.getTime() + 15 * day)
    const second = await inviteMember(db, {
      actor: owner.actor,
      email: "late@cinzel.local",
      now: later,
      role: "admin",
    })
    expect(second.id).not.toBe(first.id)
    const pending = await listInvites(db, owner.actor, { now: later })
    expect(pending.map((row) => row.id)).toEqual([second.id])
  })
})

describe("workspace_invite schema", () => {
  test("the partial unique index blocks a second open invite per e-mail", async () => {
    // Belt and braces for the command's pre-check under concurrent invites.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await inviteMember(db, {
      actor: owner.actor,
      email: "race@cinzel.local",
      now,
      role: "member",
    })
    await expect(
      db.insert(workspaceInvite).values({ ...first, id: "dup" }),
    ).rejects.toThrow(/UNIQUE/)
    const inserted = await db
      .insert(workspaceInvite)
      .values({ ...first, id: "dup" })
      .onConflictDoNothing()
      .returning({ id: workspaceInvite.id })
    expect(inserted).toEqual([])
  })
})

describe("listInvites / revokeInvite", () => {
  test("lists only pending, unexpired invites of the actor workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await inviteMember(db, {
      actor: owner.actor,
      email: "a@cinzel.local",
      now,
      role: "member",
    })
    await inviteMember(db, {
      actor: other.actor,
      email: "b@cinzel.local",
      now,
      role: "member",
    })
    const mine = await listInvites(db, owner.actor, { now })
    expect(mine.map((row) => row.email)).toEqual(["a@cinzel.local"])
    const afterExpiry = await listInvites(db, owner.actor, {
      now: new Date(now.getTime() + 15 * day),
    })
    expect(afterExpiry).toEqual([])
  })

  test("member cannot list invites", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(listInvites(db, member.actor, { now })).rejects.toBeInstanceOf(
      ForbiddenError,
    )
  })

  test("revokes an invite and hides it from the pending list", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "a@cinzel.local",
      now,
      role: "member",
    })
    const revoked = await revokeInvite(db, {
      actor: owner.actor,
      inviteId: invite.id,
      now,
    })
    expect(revoked.revokedAt).toEqual(now)
    await expect(listInvites(db, owner.actor, { now })).resolves.toEqual([])
    // A revoked invite frees the e-mail for a new one.
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "a@cinzel.local",
        now,
        role: "member",
      }),
    ).resolves.toMatchObject({ email: "a@cinzel.local" })
  })

  test("an invite from another workspace is not revocable", async () => {
    // Mutation captured: looking the invite up by id alone would let any admin
    // revoke invites across workspaces.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const invite = await inviteMember(db, {
      actor: other.actor,
      email: "b@cinzel.local",
      now,
      role: "member",
    })
    await expect(
      revokeInvite(db, { actor: owner.actor, inviteId: invite.id, now }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(listInvites(db, other.actor, { now })).resolves.toHaveLength(1)
  })
})

describe("acceptPendingInvites", () => {
  test("verified e-mail joins the workspace with the invited role", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "New@cinzel.local",
      now,
      role: "admin",
    })
    const joiner = await seedOutsider(db, { email: "new@cinzel.local" })

    const accepted = await acceptPendingInvites(db, {
      email: "NEW@cinzel.local",
      emailVerified: true,
      now: new Date(now.getTime() + day),
      userId: joiner.userId,
    })

    expect(accepted).toEqual([
      {
        inviteId: invite.id,
        joined: true,
        role: "admin",
        workspaceId: owner.workspaceId,
      },
    ])
    const workspaces = await listWorkspacesForUser(db, joiner.userId)
    expect(workspaces.map((row) => row.role)).toEqual(["admin"])
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === joiner.userId)).toMatchObject({
      role: "admin",
    })
    await expect(listInvites(db, owner.actor, { now })).resolves.toEqual([])
    // Idempotent: a second pass finds nothing to accept.
    await expect(
      acceptPendingInvites(db, {
        email: "new@cinzel.local",
        emailVerified: true,
        now,
        userId: joiner.userId,
      }),
    ).resolves.toEqual([])
  })

  test("unverified e-mail does not accept", async () => {
    // Mutation captured: accepting on an unverified e-mail lets anyone who
    // signs up with a colleague's address take over their invite.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await inviteMember(db, {
      actor: owner.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "new@cinzel.local" })
    await expect(
      acceptPendingInvites(db, {
        email: "new@cinzel.local",
        emailVerified: false,
        now,
        userId: joiner.userId,
      }),
    ).resolves.toEqual([])
    await expect(listWorkspacesForUser(db, joiner.userId)).resolves.toEqual([])
    await expect(listInvites(db, owner.actor, { now })).resolves.toHaveLength(1)
  })

  test("expired and revoked invites are not accepted", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await inviteMember(db, {
      actor: owner.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    const revoked = await inviteMember(db, {
      actor: other.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    await revokeInvite(db, { actor: other.actor, inviteId: revoked.id, now })
    const joiner = await seedOutsider(db, { email: "new@cinzel.local" })

    await expect(
      acceptPendingInvites(db, {
        email: "new@cinzel.local",
        emailVerified: true,
        now: new Date(now.getTime() + 15 * day),
        userId: joiner.userId,
      }),
    ).resolves.toEqual([])
    await expect(listWorkspacesForUser(db, joiner.userId)).resolves.toEqual([])
  })
})

describe("updateMemberRole", () => {
  test("owner promotes and demotes members", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: member.userId,
      }),
    ).resolves.toMatchObject({ role: "admin", userId: member.userId })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === member.userId)?.role).toBe("admin")
  })

  test("admin demoting an owner is forbidden", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: admin.actor,
        now,
        role: "member",
        userId: owner.userId,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    // Nor can an admin mint owners.
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: admin.actor,
        now,
        role: "owner",
        userId: member.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.cannotChangeOwner" })
  })

  test("the last owner cannot be demoted, a second owner can", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.lastOwner" })

    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: second.actor,
        now,
        role: "member",
        userId: owner.userId,
      }),
    ).resolves.toMatchObject({ role: "member" })
  })

  test("member, unknown user and invalid role are rejected", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const outsider = await seedOutsider(db)
    await expect(
      updateMemberRole(db, {
        actor: member.actor,
        now,
        role: "admin",
        userId: member.userId,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: outsider.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.notFound" })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "superuser",
        userId: member.userId,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })
})

describe("removeMember", () => {
  test("removes the membership, unassigns issues and records activity", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const mine = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Assigned to the leaver",
    })
    const untouched = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Assigned to the owner",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: mine.id,
      now,
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: owner.userId,
      issueId: untouched.id,
      now,
    })

    const removed = await removeMember(db, {
      actor: owner.actor,
      now,
      userId: member.userId,
    })

    expect(removed).toEqual({
      unassignedIssueIds: [mine.id],
      userId: member.userId,
    })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.map((row) => row.id)).toEqual([owner.userId])
    await expect(listWorkspacesForUser(db, member.userId)).resolves.toEqual([])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: mine.id }),
    ).resolves.toMatchObject({ assigneeUserId: null })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: untouched.id }),
    ).resolves.toMatchObject({ assigneeUserId: owner.userId })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: mine.id,
    })
    const last = activity.at(-1)
    expect(last?.type).toBe("issue.assigned")
    expect(JSON.parse(last?.payload ?? "{}")).toEqual({ assigneeUserId: "" })
    expect(last?.payload).not.toContain("previousAssigneeUserId")
    const storedEvents = await db
      .select({ payload: activityEvent.payload })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, mine.id),
          eq(activityEvent.type, "issue.assigned"),
        ),
      )
      .orderBy(activityEvent.createdAt, activityEvent.id)
    expect(
      storedEvents
        .map((row) => JSON.parse(row.payload))
        .find((payload) => payload.previousAssigneeUserId === member.userId),
    ).toEqual({
      assigneeUserId: "",
      previousAssigneeUserId: member.userId,
    })
    // The user record survives: only the membership is gone.
    const user = await db.query.user.findFirst({
      where: (table, { eq }) => eq(table.id, member.userId),
    })
    expect(user?.id).toBe(member.userId)
  })

  test("admin cannot remove an owner; the last owner and self are protected", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    await expect(
      removeMember(db, { actor: admin.actor, now, userId: owner.userId }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    await expect(
      removeMember(db, { actor: owner.actor, now, userId: owner.userId }),
    ).rejects.toMatchObject({ key: "errors.member.selfRemove" })
    await expect(
      removeMember(db, { actor: admin.actor, now, userId: admin.userId }),
    ).rejects.toMatchObject({ key: "errors.member.selfRemove" })
    await expect(listWorkspaceMembers(db, owner.actor)).resolves.toHaveLength(2)
  })

  test("only members of the actor workspace can be removed", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const member = await seedMember(db, {
      role: "member",
      workspaceId: other.workspaceId,
    })
    await expect(
      removeMember(db, { actor: owner.actor, now, userId: member.userId }),
    ).rejects.toMatchObject({ key: "errors.member.notFound" })
    await expect(listWorkspaceMembers(db, other.actor)).resolves.toHaveLength(2)
  })
})

describe("invite acceptance under a concurrent revocation", () => {
  test("a revocation landing after the read wins: no membership, invite stays revoked", async () => {
    // Mutation captured: claiming the invite by id alone (without re-checking
    // it is still open) lets a revoked invite grant access.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "raced@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "raced@cinzel.local" })
    const raced = afterInviteRead(db, async () => {
      await revokeInvite(db, { actor: owner.actor, inviteId: invite.id, now })
    })

    await expect(
      acceptPendingInvites(raced, {
        email: "raced@cinzel.local",
        emailVerified: true,
        now,
        userId: joiner.userId,
      }),
    ).resolves.toEqual([])

    await expect(listWorkspacesForUser(db, joiner.userId)).resolves.toEqual([])
    const row = await db.query.workspaceInvite.findFirst({
      where: eq(workspaceInvite.id, invite.id),
    })
    expect(row).toMatchObject({
      acceptedAt: null,
      acceptedByUserId: null,
      revokedAt: now,
    })
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(events.map((event) => event.type).sort()).toEqual([
      "invite.created",
      "invite.revoked",
    ])
  })

  test("an accept landing after the revoke's read keeps the membership", async () => {
    // The mirror race: revocation re-checks the invite is still open, so a
    // won acceptance is neither undone nor marked revoked.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "raced@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "raced@cinzel.local" })
    // Simulate the stale read: revoke sees the invite open through a snapshot
    // taken before the accept lands.
    const stale = await db.query.workspaceInvite.findFirst({
      where: eq(workspaceInvite.id, invite.id),
    })
    expect(stale?.revokedAt).toBeNull()
    await acceptPendingInvites(db, {
      email: "raced@cinzel.local",
      emailVerified: true,
      now,
      userId: joiner.userId,
    })
    await expect(
      revokeInvite(db, { actor: owner.actor, inviteId: invite.id, now }),
    ).rejects.toMatchObject({ key: "errors.invite.notFound" })
    const row = await db.query.workspaceInvite.findFirst({
      where: eq(workspaceInvite.id, invite.id),
    })
    expect(row).toMatchObject({
      acceptedByUserId: joiner.userId,
      revokedAt: null,
    })
    const workspaces = await listWorkspacesForUser(db, joiner.userId)
    expect(workspaces.map((row) => row.id)).toEqual([owner.workspaceId])
  })

  test("consumes at most a batch of the oldest invites per call", async () => {
    // Mutation captured: an unbounded loop lets anyone pile invites on one
    // address and make every session load of the victim do unbounded writes.
    const db = createMemoryDb()
    const total = acceptInviteBatchSize + 2
    const workspaces: string[] = []
    for (let index = 0; index < total; index += 1) {
      const owner = await seedOwner(db, {
        email: `owner-${index}@cinzel.local`,
      })
      await inviteMember(db, {
        actor: owner.actor,
        email: "flooded@cinzel.local",
        now: new Date(now.getTime() + index * 1000),
        role: "member",
      })
      workspaces.push(owner.workspaceId)
    }
    const joiner = await seedOutsider(db, { email: "flooded@cinzel.local" })
    const later = new Date(now.getTime() + day)

    const first = await acceptPendingInvites(db, {
      email: "flooded@cinzel.local",
      emailVerified: true,
      now: later,
      userId: joiner.userId,
    })
    expect(first.map((row) => row.workspaceId)).toEqual(
      workspaces.slice(0, acceptInviteBatchSize),
    )
    const joined = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "member.joined"))
    expect(joined).toHaveLength(acceptInviteBatchSize)

    const second = await acceptPendingInvites(db, {
      email: "flooded@cinzel.local",
      emailVerified: true,
      now: later,
      userId: joiner.userId,
    })
    expect(second.map((row) => row.workspaceId)).toEqual(
      workspaces.slice(acceptInviteBatchSize),
    )
    await expect(
      listWorkspacesForUser(db, joiner.userId),
    ).resolves.toHaveLength(total)
  })
})

describe("last-owner guard inside the mutation", () => {
  test("with two owners, the second demotion is refused by the update itself", async () => {
    // Mutation captured: a pre-count followed by an unconditional update lets
    // two concurrent demotions both pass the count and leave no owner.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: second.userId,
      }),
    ).resolves.toMatchObject({ role: "admin" })
    await expect(
      updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: owner.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.lastOwner" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === owner.userId)?.role).toBe("owner")
    // The refused update leaves no trace in the trail.
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(
      events.filter((event) => event.type === "member.role_changed"),
    ).toHaveLength(1)
  })

  test("with two owners, the second removal is refused by the delete itself", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    await expect(
      removeMember(db, { actor: owner.actor, now, userId: second.userId }),
    ).resolves.toMatchObject({ userId: second.userId })
    await expect(
      removeMember(db, { actor: second.actor, now, userId: owner.userId }),
    ).rejects.toMatchObject({ key: "errors.member.lastOwner" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.map((row) => row.id)).toEqual([owner.userId])
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(
      events.filter((event) => event.type === "member.removed"),
    ).toHaveLength(1)
  })

  test("a membership deleted meanwhile reads as not found, not as last owner", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "update") {
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        }
        return (...args: Parameters<typeof db.update>) => {
          // Removed between the load and the guarded update.
          db.delete(schema.workspaceMembership)
            .where(eq(schema.workspaceMembership.userId, member.userId))
            .run()
          return db.update(...args)
        }
      },
    }) as AppDatabase
    await expect(
      updateMemberRole(raced, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: member.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.notFound" })
  })
})

describe("membership audit trail", () => {
  test("invite, revoke, join, role change and removal each leave an event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await inviteMember(db, {
      actor: owner.actor,
      email: "dropped@cinzel.local",
      now,
      role: "member",
    })
    await revokeInvite(db, { actor: owner.actor, inviteId: first.id, now })
    const second = await inviteMember(db, {
      actor: { ...owner.actor, credentialId: "key-1", kind: "ai_agent" },
      email: "joiner@cinzel.local",
      now,
      role: "admin",
    })
    const joiner = await seedOutsider(db, { email: "joiner@cinzel.local" })
    await acceptPendingInvites(db, {
      email: "joiner@cinzel.local",
      emailVerified: true,
      now,
      userId: joiner.userId,
    })
    await updateMemberRole(db, {
      actor: owner.actor,
      now,
      role: "member",
      userId: joiner.userId,
    })
    await removeMember(db, { actor: owner.actor, now, userId: joiner.userId })

    const events = await workspaceActivity(db, owner.workspaceId)
    const byType = Object.fromEntries(
      events.map((event) => [event.type, event]),
    )
    expect(Object.keys(byType).sort()).toEqual([
      "invite.created",
      "invite.revoked",
      "member.joined",
      "member.removed",
      "member.role_changed",
    ])
    const invited = events.filter((event) => event.type === "invite.created")
    expect(invited).toHaveLength(2)
    expect(invited).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorCredentialId: null,
          actorKind: "human",
          actorUserId: owner.userId,
          issueId: null,
          payload: { role: "member" },
          targetId: first.id,
          targetType: "invite",
        }),
        expect.objectContaining({
          actorCredentialId: "key-1",
          actorKind: "ai_agent",
          actorUserId: owner.userId,
          payload: { role: "admin" },
          targetId: second.id,
          targetType: "invite",
        }),
      ]),
    )
    expect(byType["invite.revoked"]).toMatchObject({
      actorUserId: owner.userId,
      targetId: first.id,
      targetType: "invite",
    })
    expect(byType["member.joined"]).toMatchObject({
      actorKind: "human",
      actorUserId: joiner.userId,
      payload: { inviteId: second.id, role: "admin" },
      targetId: joiner.userId,
      targetType: "member",
    })
    expect(byType["member.role_changed"]).toMatchObject({
      actorUserId: owner.userId,
      payload: { previousRole: "admin", role: "member" },
      targetId: joiner.userId,
      targetType: "member",
    })
    expect(byType["member.removed"]).toMatchObject({
      actorUserId: owner.userId,
      payload: { previousRole: "member" },
      targetId: joiner.userId,
      targetType: "member",
    })
  })

  test("a rejected duplicate invite records nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await inviteMember(db, {
      actor: owner.actor,
      email: "once@cinzel.local",
      now,
      role: "member",
    })
    await expect(
      inviteMember(db, {
        actor: owner.actor,
        email: "once@cinzel.local",
        now,
        role: "member",
      }),
    ).rejects.toMatchObject({ key: "errors.invite.alreadyInvited" })
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(events.map((event) => event.type)).toEqual(["invite.created"])
  })
})

describe("removeMember atomicity", () => {
  test("a failure mid-batch leaves membership, issues and trail untouched", async () => {
    // Mutation captured: separate statements would leave some issues
    // unassigned (and their events written) while the user stays a member.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const issues = []
    for (const title of ["first", "second"]) {
      const created = await createIssue(db, {
        actor: owner.actor,
        now,
        teamId: owner.teamId,
        title,
      })
      await assignIssue(db, {
        actor: owner.actor,
        assigneeUserId: member.userId,
        issueId: created.id,
        now,
      })
      issues.push(created.id)
    }
    const before = await db.select().from(activityEvent)
    // Injected fault: the second unassignment aborts inside the batch.
    // Triggers take no bound parameters, hence the raw id.
    await db.run(
      sql.raw(`create trigger fail_second_unassign before update of assigneeUserId on issue
        when new.assigneeUserId is null and old.id = '${issues[1]}'
        begin select raise(abort, 'injected'); end`),
    )

    await expect(
      removeMember(db, { actor: owner.actor, now, userId: member.userId }),
    ).rejects.toThrow(/injected/)

    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.map((row) => row.id).sort()).toEqual(
      [owner.userId, member.userId].sort(),
    )
    for (const issueId of issues) {
      await expect(
        getIssue(db, { actor: owner.actor, issueId }),
      ).resolves.toMatchObject({ assigneeUserId: member.userId })
    }
    await expect(db.select().from(activityEvent)).resolves.toEqual(before)

    // Without the fault the same call completes as a whole.
    await db.run(sql`drop trigger fail_second_unassign`)
    const removed = await removeMember(db, {
      actor: owner.actor,
      now,
      userId: member.userId,
    })
    expect(removed.unassignedIssueIds).toEqual(issues)
    await expect(listWorkspaceMembers(db, owner.actor)).resolves.toHaveLength(1)
  })

  test("an issue reassigned meanwhile keeps its new assignee", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Moves on",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: created.id,
      now,
    })
    // Reassigned between the snapshot of the leaver's issues and the batch
    // (the claim event is the batch's first statement).
    await db.run(
      sql.raw(`create trigger reassign_on_leave before insert on activity_event
        when new.type = 'member.removed'
        begin update issue set assigneeUserId = '${owner.userId}' where id = '${created.id}'; end`),
    )
    const removed = await removeMember(db, {
      actor: owner.actor,
      now,
      userId: member.userId,
    })
    expect(removed.unassignedIssueIds).toEqual([])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ assigneeUserId: owner.userId })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.assigned",
    ])
  })
})

describe("invite acceptance atomicity", () => {
  test("a failure inserting the membership leaves the invite pending and acceptable", async () => {
    // Mutation captured: claiming the invite before the grant (autocommit)
    // would leave `acceptedAt` set with no membership, losing the invite.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "fragile@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "fragile@cinzel.local" })
    await db.run(
      sql.raw(`create trigger fail_membership_insert before insert on workspace_membership
        when new.userId = '${joiner.userId}'
        begin select raise(abort, 'injected'); end`),
    )

    await expect(
      acceptPendingInvites(db, {
        email: "fragile@cinzel.local",
        emailVerified: true,
        now,
        userId: joiner.userId,
      }),
    ).rejects.toThrow(/injected/)

    const row = await db.query.workspaceInvite.findFirst({
      where: eq(workspaceInvite.id, invite.id),
    })
    expect(row).toMatchObject({ acceptedAt: null, acceptedByUserId: null })
    await expect(listWorkspacesForUser(db, joiner.userId)).resolves.toEqual([])
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(events.map((event) => event.type)).toEqual(["invite.created"])

    await db.run(sql`drop trigger fail_membership_insert`)
    await expect(
      acceptPendingInvites(db, {
        email: "fragile@cinzel.local",
        emailVerified: true,
        now,
        userId: joiner.userId,
      }),
    ).resolves.toEqual([
      {
        inviteId: invite.id,
        joined: true,
        role: "member",
        workspaceId: owner.workspaceId,
      },
    ])
    const workspaces = await listWorkspacesForUser(db, joiner.userId)
    expect(workspaces.map((row) => row.role)).toEqual(["member"])
  })

  test("an existing member consumes the invite without joining or changing role", async () => {
    // Mutation captured: an unconditional `member.joined` (or returning the
    // invite role) would claim a transition that never happened.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "already@cinzel.local",
      now,
      role: "member",
    })
    // Added another way after the invite went out, with a different role.
    const admin = await seedMember(db, {
      email: "already@cinzel.local",
      role: "admin",
      workspaceId: owner.workspaceId,
    })

    const accepted = await acceptPendingInvites(db, {
      email: "already@cinzel.local",
      emailVerified: true,
      now,
      userId: admin.userId,
    })

    expect(accepted).toEqual([
      {
        inviteId: invite.id,
        joined: false,
        role: "admin",
        workspaceId: owner.workspaceId,
      },
    ])
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === admin.userId)?.role).toBe("admin")
    await expect(listInvites(db, owner.actor, { now })).resolves.toEqual([])
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(events.map((event) => event.type)).toEqual(["invite.created"])
  })
})

describe("concurrent removal of the same member", () => {
  test("the losing removal writes nothing and ends in notFound", async () => {
    // Mutation captured: conditioning the effects on "membership absent"
    // instead of "removed by this batch" lets the loser re-record
    // `issue.assigned` and `member.removed` before failing.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Handed back once",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: created.id,
      now,
    })
    // The admin's removal lands between the owner's load and the owner's
    // batch: the owner's call is the loser.
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "run") {
          const value = Reflect.get(target, prop, receiver)
          return typeof value === "function" ? value.bind(target) : value
        }
        let interleaved = false
        return async (...args: Parameters<typeof db.run>) => {
          if (!interleaved) {
            interleaved = true
            await removeMember(db, {
              actor: admin.actor,
              now,
              userId: member.userId,
            })
          }
          return db.run(...args)
        }
      },
    }) as AppDatabase

    await expect(
      removeMember(raced, { actor: owner.actor, now, userId: member.userId }),
    ).rejects.toMatchObject({ key: "errors.member.notFound" })

    const events = await workspaceActivity(db, owner.workspaceId)
    const removed = events.filter((event) => event.type === "member.removed")
    expect(removed).toHaveLength(1)
    expect(removed[0]).toMatchObject({ actorUserId: admin.userId })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => [row.type, row.actorName])).toEqual([
      ["issue.created", "Owner"],
      ["issue.assigned", "Owner"],
      ["issue.assigned", "Member"],
    ])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ assigneeUserId: null })
  })
})

/**
 * The same database, but `interleave` runs right before the first atomic
 * batch starts (its `BEGIN`): it stands in for a request that lands between
 * a command's load and its write.
 */
function beforeFirstBatch(db: AppDatabase, interleave: () => Promise<void>) {
  let interleaved = false
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        if (!interleaved) {
          interleaved = true
          await interleave()
        }
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

describe("role observed at load is part of the write", () => {
  test("an admin cannot demote a member promoted to owner meanwhile", async () => {
    // Mutation captured: guarding only on "an owner remains" lets an admin
    // demote a freshly promoted owner once a second owner exists.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const target = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "owner",
        userId: target.userId,
      })
    })
    await expect(
      updateMemberRole(raced, {
        actor: admin.actor,
        now,
        role: "admin",
        userId: target.userId,
      }),
    ).rejects.toMatchObject({ key: "errors.member.cannotChangeOwner" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === target.userId)?.role).toBe("owner")
    const events = await workspaceActivity(db, owner.workspaceId)
    const changes = events.filter(
      (event) => event.type === "member.role_changed",
    )
    expect(changes).toHaveLength(1)
    expect(changes[0]?.payload).toEqual({
      previousRole: "member",
      role: "owner",
    })
  })

  test("an admin cannot remove a member promoted to owner meanwhile", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const target = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Stays assigned",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: target.userId,
      issueId: created.id,
      now,
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "owner",
        userId: target.userId,
      })
    })
    await expect(
      removeMember(raced, { actor: admin.actor, now, userId: target.userId }),
    ).rejects.toMatchObject({ key: "errors.member.cannotChangeOwner" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === target.userId)?.role).toBe("owner")
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ assigneeUserId: target.userId })
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(events.map((event) => event.type)).not.toContain("member.removed")
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.assigned",
    ])
  })

  test("an owner retries once against a role changed meanwhile", async () => {
    // The stale write changes nothing; the retry re-validates and applies to
    // the role actually there, recording the real transition.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const target = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateMemberRole(db, {
        actor: owner.actor,
        now,
        role: "owner",
        userId: target.userId,
      })
    })
    await expect(
      updateMemberRole(raced, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: target.userId,
      }),
    ).resolves.toMatchObject({ role: "admin" })
    const members = await listWorkspaceMembers(db, owner.actor)
    expect(members.find((row) => row.id === target.userId)?.role).toBe("admin")
    const events = await workspaceActivity(db, owner.workspaceId)
    expect(
      events
        .filter((event) => event.type === "member.role_changed")
        .map((event) => event.payload),
    ).toEqual(
      expect.arrayContaining([
        { previousRole: "member", role: "owner" },
        { previousRole: "owner", role: "admin" },
      ]),
    )
  })

  test("removal hands back an issue assigned after the load", async () => {
    // Unassignment goes by the current assignee, not by a snapshot of ids.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Assigned late",
    })
    const raced = beforeFirstBatch(db, async () => {
      await assignIssue(db, {
        actor: owner.actor,
        assigneeUserId: member.userId,
        issueId: created.id,
        now,
      })
    })
    const removed = await removeMember(raced, {
      actor: owner.actor,
      now,
      userId: member.userId,
    })
    expect(removed.unassignedIssueIds).toEqual([created.id])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ assigneeUserId: null })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.assigned",
      "issue.assigned",
    ])
    expect(JSON.parse(activity.at(-1)?.payload ?? "{}")).toEqual({
      assigneeUserId: "",
    })
    expect(activity.at(-1)?.payload).not.toContain("previousAssigneeUserId")
    const storedEvents = await db
      .select({ payload: activityEvent.payload })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, created.id),
          eq(activityEvent.type, "issue.assigned"),
        ),
      )
      .orderBy(activityEvent.createdAt, activityEvent.id)
    expect(
      storedEvents
        .map((row) => JSON.parse(row.payload))
        .find((payload) => payload.previousAssigneeUserId === member.userId),
    ).toEqual({
      assigneeUserId: "",
      previousAssigneeUserId: member.userId,
    })
  })
})

describe("events belong to the winning mutation only", () => {
  test("two identical role changes in the same millisecond record one event", async () => {
    // Mutation captured: conditioning the event on `role = next AND
    // updatedAt = now` lets the loser record a second transition (attributed
    // to the wrong actor) whenever both calls share a timestamp.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const second = await seedMember(db, {
      role: "owner",
      workspaceId: owner.workspaceId,
    })
    const target = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await updateMemberRole(db, {
        actor: second.actor,
        now,
        role: "admin",
        userId: target.userId,
      })
    })
    await expect(
      updateMemberRole(raced, {
        actor: owner.actor,
        now,
        role: "admin",
        userId: target.userId,
      }),
    ).resolves.toMatchObject({ role: "admin" })

    const events = await workspaceActivity(db, owner.workspaceId)
    const changes = events.filter(
      (event) => event.type === "member.role_changed",
    )
    expect(changes).toEqual([
      expect.objectContaining({
        actorUserId: second.userId,
        payload: { previousRole: "member", role: "admin" },
      }),
    ])
  })

  test("two revocations in the same millisecond record one event", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const invite = await inviteMember(db, {
      actor: owner.actor,
      email: "twice@cinzel.local",
      now,
      role: "member",
    })
    const raced = beforeFirstBatch(db, async () => {
      await revokeInvite(db, { actor: admin.actor, inviteId: invite.id, now })
    })
    await expect(
      revokeInvite(raced, { actor: owner.actor, inviteId: invite.id, now }),
    ).resolves.toMatchObject({ id: invite.id, revokedAt: now })

    const events = await workspaceActivity(db, owner.workspaceId)
    const revoked = events.filter((event) => event.type === "invite.revoked")
    expect(revoked).toEqual([
      expect.objectContaining({
        actorUserId: admin.userId,
        targetId: invite.id,
      }),
    ])
  })

  test("0004 creates the pending-invite partial index", () => {
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql())
    try {
      const rows = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'workspace_invite' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
      expect(rows.map((row) => row.name)).toEqual([
        "workspace_invite_email_idx",
        "workspace_invite_pending_unique",
      ])
    } finally {
      sqlite.close()
    }
  })

  test("0005 rebuilds activity_event with a nullable issueId and target columns", () => {
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql("0004"))
    try {
      const now = Date.now()
      const ownerId = crypto.randomUUID()
      const workspaceId = crypto.randomUUID()
      const teamId = crypto.randomUUID()
      const issueId = `pre-0005-${crypto.randomUUID()}`
      const eventId = `pre-0005-event-${crypto.randomUUID()}`
      sqlite
        .prepare(
          "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, role) VALUES (?, ?, ?, 1, ?, ?, 'user')",
        )
        .run(
          ownerId,
          "Pre-0005 Owner",
          `owner-${ownerId.slice(0, 8)}@cinzel.local`,
          now,
          now,
        )
      sqlite
        .prepare(
          "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        )
        .run(workspaceId, "Pre-0005 Workspace", now, now)
      sqlite
        .prepare(
          "INSERT INTO team (id, workspaceId, key, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(teamId, workspaceId, "HIS", "Historical", now, now)
      sqlite
        .prepare(
          "INSERT INTO issue (id, workspaceId, teamId, key, number, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(issueId, workspaceId, teamId, "HIS-0", 0, "Pre-0005", 0, 0)
      // One issue event written before `0005`: the rebuild must keep the
      // row and backfill the target columns from `issueId`.
      sqlite
        .prepare(
          "INSERT INTO activity_event (id, workspaceId, issueId, actorUserId, type, payload, createdAt) VALUES (?, ?, ?, ?, ?, '{}', ?)",
        )
        .run(eventId, workspaceId, issueId, ownerId, "issue.created", 0)

      for (const name of [
        "0005_workspace_activity.sql",
        "0006_issue_properties.sql",
      ]) {
        for (const statement of migrationStatements(
          readFileSync(
            new URL(`../../../drizzle/${name}`, import.meta.url),
            "utf8",
          ),
        )) {
          sqlite.exec(statement)
        }
      }

      const indexes = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity_event' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all() as Array<{ name: string }>
      expect(indexes.map((row) => row.name)).toEqual([
        "activity_event_actor_credential_id_idx",
        "activity_event_issue_id_idx",
        "activity_event_target_idx",
      ])
      const columns = sqlite
        .prepare("PRAGMA table_info(activity_event)")
        .all() as Array<{ name: string; notnull: number }>
      expect(columns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "issueId", notnull: 0 }),
          expect.objectContaining({ name: "targetId", notnull: 1 }),
          expect.objectContaining({ name: "targetType", notnull: 1 }),
        ]),
      )
      const rows = sqlite
        .prepare(
          "SELECT issueId, targetId, targetType FROM activity_event WHERE issueId = ?",
        )
        .all(issueId) as Array<{
        issueId: string
        targetId: string
        targetType: string
      }>
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        targetId: rows[0]?.issueId,
        targetType: "issue",
      })
    } finally {
      sqlite.close()
    }
  })
})

async function ownedAgentFixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const human = await seedMember(db, {
    role: "admin",
    workspaceId: owner.workspaceId,
  })
  const agents = await Promise.all(
    ["First", "Second"].map((name) =>
      createAgent(db, { actor: human.actor, name }),
    ),
  )
  const other = await createAgent(db, {
    actor: owner.actor,
    name: "Other owner",
  })
  const elsewhere = await seedOwner(db)
  const foreign = await createAgent(db, {
    actor: elsewhere.actor,
    name: "Other workspace",
  })
  await db
    .update(schema.user)
    .set({ agentOwnerUserId: human.userId })
    .where(eq(schema.user.id, foreign.id))
  for (const agent of [...agents, other, foreign]) {
    await db.insert(schema.apikey).values({
      configId: "agent",
      createdAt: now,
      enabled: true,
      id: generateId(),
      key: generateId(),
      metadata: JSON.stringify({ workspaceId: agent.agentWorkspaceId }),
      referenceId: agent.id,
      updatedAt: now,
    })
  }
  return { agents, db, foreign, human, other, owner }
}

describe("owner departure orphans agents", () => {
  // Mutation captured: omitting revocation, orphaning, events or either ownership scope.
  test("revokes and audits both agents before clearing ownership, preserving other owners and workspaces", async () => {
    const { agents, db, foreign, human, other, owner } =
      await ownedAgentFixture()
    const controls = await db
      .select()
      .from(schema.user)
      .where(inArray(schema.user.id, [other.id, foreign.id]))
    const firstAgent = agents[0]
    if (!firstAgent) throw new Error("Missing agent fixture")
    // A historical extra membership permits issuing a foreign-bound key;
    // authentication still refuses it outside the agent's own workspace.
    const foreignMembershipId = generateId()
    await db.insert(schema.workspaceMembership).values({
      createdAt: now,
      email: firstAgent.email,
      id: foreignMembershipId,
      role: "member",
      updatedAt: now,
      userId: firstAgent.id,
      workspaceId: foreign.agentWorkspaceId ?? "",
    })
    const keyControls = []
    for (const values of [
      { configId: "session", enabled: true, workspaceId: owner.workspaceId },
      {
        configId: "agent",
        enabled: true,
        workspaceId: foreign.agentWorkspaceId,
      },
      { configId: "agent", enabled: false, workspaceId: owner.workspaceId },
    ]) {
      const [key] = await db
        .insert(schema.apikey)
        .values({
          configId: values.configId,
          createdAt: now,
          enabled: values.enabled,
          id: generateId(),
          key: generateId(),
          metadata: JSON.stringify({ workspaceId: values.workspaceId }),
          referenceId: firstAgent.id,
          updatedAt: new Date(now.getTime() - 1000),
        })
        .returning()
      if (!key) throw new Error("Missing key fixture")
      keyControls.push(key)
    }
    await db
      .delete(schema.workspaceMembership)
      .where(eq(schema.workspaceMembership.id, foreignMembershipId))
    await removeMember(db, { actor: owner.actor, now, userId: human.userId })
    expect(
      await db
        .select()
        .from(schema.apikey)
        .where(
          inArray(
            schema.apikey.id,
            keyControls.map((key) => key.id),
          ),
        )
        .orderBy(schema.apikey.id),
    ).toEqual([...keyControls].sort((a, b) => a.id.localeCompare(b.id)))
    for (const agent of agents) {
      expect(
        await db.query.user.findFirst({ where: eq(schema.user.id, agent.id) }),
      ).toMatchObject({ agentOwnerUserId: null, banned: false, updatedAt: now })
      expect(
        await db.query.apikey.findFirst({
          where: eq(schema.apikey.referenceId, agent.id),
        }),
      ).toMatchObject({ enabled: false, updatedAt: now })
      const audit = await db
        .select()
        .from(schema.apiKeyAuditEvent)
        .where(
          and(
            eq(schema.apiKeyAuditEvent.ownerUserId, agent.id),
            eq(schema.apiKeyAuditEvent.action, "revoked"),
          ),
        )
      expect(audit).toHaveLength(1)
      expect(audit[0]).toMatchObject({
        workspaceId: owner.workspaceId,
        createdAt: now,
      })
      await expect(
        requireActor(db, { userId: agent.id, workspaceId: owner.workspaceId }),
      ).rejects.toMatchObject({ key: "errors.workspace.notFound" })
    }
    expect(
      await db
        .select()
        .from(schema.user)
        .where(inArray(schema.user.id, [other.id, foreign.id])),
    ).toEqual(controls)
    for (const agent of [other, foreign]) {
      expect(
        await db.query.apikey.findFirst({
          where: eq(schema.apikey.referenceId, agent.id),
        }),
      ).toMatchObject({ enabled: true })
    }
    const updates = (await workspaceActivity(db, owner.workspaceId)).filter(
      (event) => event.type === "member.updated",
    )
    expect(updates.map((event) => event.targetId).sort()).toEqual(
      agents.map((agent) => agent.id).sort(),
    )
    for (const event of updates) {
      expect(event).toMatchObject({
        actorUserId: owner.userId,
        targetType: "member",
      })
      // Same stored shape as updateAgent: member.updated projects to {}.
      expect(event.payload).toEqual({})
    }
  })

  // Mutation captured: removing runAtomic leaves partial writes after the fault.
  test("a failure after orphaning rolls back agents, keys, audit and events", async () => {
    const { db, human, owner } = await ownedAgentFixture()
    const before = {
      users: await db.select().from(schema.user),
      keys: await db.select().from(schema.apikey),
      audit: await db.select().from(schema.apiKeyAuditEvent),
      events: await db.select().from(activityEvent),
    }
    await db.run(
      sql`create trigger fail_departure before delete on workspace_membership begin select raise(abort, 'injected departure'); end`,
    )
    await expect(
      removeMember(db, { actor: owner.actor, now, userId: human.userId }),
    ).rejects.toThrow(/injected departure/)
    expect({
      users: await db.select().from(schema.user),
      keys: await db.select().from(schema.apikey),
      audit: await db.select().from(schema.apiKeyAuditEvent),
      events: await db.select().from(activityEvent),
    }).toEqual(before)
  })

  // Mutation captured: removing claimed from ownedAgents changes a losing removal.
  test("owner guard and a lost removal claim leave agents, keys and events untouched", async () => {
    for (const race of [false, true]) {
      const { db, human, owner } = await ownedAgentFixture()
      const admin = await seedMember(db, {
        role: "admin",
        workspaceId: owner.workspaceId,
      })
      if (!race)
        await updateMemberRole(db, {
          actor: owner.actor,
          now,
          role: "owner",
          userId: human.userId,
        })
      const before = {
        users: await db.select().from(schema.user),
        keys: await db.select().from(schema.apikey),
        audit: await db.select().from(schema.apiKeyAuditEvent),
        events: await db.select().from(activityEvent),
      }
      const target = race
        ? beforeFirstBatch(db, async () => {
            await db
              .delete(schema.workspaceMembership)
              .where(
                and(
                  eq(schema.workspaceMembership.userId, human.userId),
                  eq(schema.workspaceMembership.workspaceId, owner.workspaceId),
                ),
              )
          })
        : db
      await expect(
        removeMember(target, { actor: admin.actor, now, userId: human.userId }),
      ).rejects.toMatchObject({
        key: race
          ? "errors.member.notFound"
          : "errors.member.cannotChangeOwner",
      })
      expect({
        users: await db.select().from(schema.user),
        keys: await db.select().from(schema.apikey),
        audit: await db.select().from(schema.apiKeyAuditEvent),
        events: await db.select().from(activityEvent),
      }).toEqual(before)
    }
  })
})
