import { and, asc, eq, gt, isNull, ne, or, type SQL, sql } from "drizzle-orm"
import { isWorkspaceRole, type WorkspaceRole } from "@/lib/roles"
import { isAgentEmail } from "@/server/auth/agent-auth"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import { ROOT_USER_EMAIL } from "@/server/auth/root-token"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  apikey,
  issue,
  user,
  workspaceInvite,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceAdmin, type WorkspaceActor } from "./actor"
import { activityEventRow, activityWhen, claimEvent } from "./issue"
import { fanOutEvent, notificationFanOut } from "./notification"
import type { AppDatabase } from "./types"

export const inviteRoles = ["admin", "member"] as const
export type InviteRole = (typeof inviteRoles)[number]

export const inviteTtlMs = 14 * 24 * 60 * 60 * 1000

/** Invites consumed per session load; the rest wait for the next request. */
export const acceptInviteBatchSize = 10

function isInviteRole(value: string): value is InviteRole {
  return (inviteRoles as readonly string[]).includes(value)
}

/** Lower-cased and trimmed: the invite matches the user's e-mail case-free. */
export function normalizeInviteEmail(value: string) {
  return value.trim().toLowerCase()
}

function validateInviteEmail(value: string) {
  const email = normalizeInviteEmail(value)
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ValidationError("errors.invite.emailInvalid")
  }
  if (email === ROOT_USER_EMAIL || isAgentEmail(email)) {
    throw new ValidationError("errors.invite.emailReserved")
  }
  return email
}

/**
 * The `issue.assigned` events `removeMember` wrote in this attempt: same
 * actor, stamp and leaver in the payload. The claim guards the batch, so no
 * other removal of the same member can share those three.
 */
function unassignmentFanOut(
  db: AppDatabase,
  input: { actor: WorkspaceActor; leaverId: string; now: Date },
) {
  const fanOut = notificationFanOut(db, {
    actor: input.actor,
    events: sql`${fanOutEvent.type} = 'issue.assigned' and ${fanOutEvent.actorUserId} = ${input.actor.userId} and ${fanOutEvent.createdAt} = ${input.now.getTime()} and json_extract(${fanOutEvent.payload}, '$.previousAssigneeUserId') = ${input.leaverId}`,
    now: input.now,
  })
  return fanOut.statements
}

/** A v4 UUID minted by SQLite, for rows an `INSERT … SELECT` creates per match. */
const sqlRandomUuid = sql.raw(
  "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
)

function pendingInviteWhere(workspaceId: string, email: string) {
  return and(
    eq(workspaceInvite.workspaceId, workspaceId),
    eq(workspaceInvite.email, email),
    isNull(workspaceInvite.acceptedAt),
    isNull(workspaceInvite.revokedAt),
  )
}

async function findMembershipByEmail(
  db: AppDatabase,
  input: { email: string; workspaceId: string },
) {
  const [row] = await db
    .select({ userId: workspaceMembership.userId })
    .from(workspaceMembership)
    .innerJoin(user, eq(user.id, workspaceMembership.userId))
    .where(
      and(
        eq(workspaceMembership.workspaceId, input.workspaceId),
        eq(sql`lower(${user.email})`, input.email),
      ),
    )
    .limit(1)
  return row ?? null
}

export async function inviteMember(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    email: string
    now?: Date
    role: InviteRole
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const email = validateInviteEmail(input.email)
  const invitee = await db.query.user.findFirst({
    columns: { kind: true },
    where: eq(sql`lower(${user.email})`, email),
  })
  if (invitee?.kind === "agent")
    throw new ValidationError("errors.invite.emailReserved")
  if (!isInviteRole(input.role)) {
    throw new ValidationError("errors.invite.roleInvalid")
  }
  const now = input.now ?? new Date()

  if (
    await findMembershipByEmail(db, { email, workspaceId: actor.workspaceId })
  ) {
    throw new ValidationError("errors.invite.alreadyMember")
  }

  const open = await db.query.workspaceInvite.findFirst({
    where: pendingInviteWhere(actor.workspaceId, email),
  })
  if (open) {
    if (open.expiresAt > now) {
      throw new ValidationError("errors.invite.alreadyInvited")
    }
    // An expired invite still holds the partial unique slot: retire it so the
    // new one can take its place with a fresh expiry.
    await db
      .update(workspaceInvite)
      .set({ revokedAt: now })
      .where(eq(workspaceInvite.id, open.id))
  }

  const created = {
    acceptedAt: null,
    acceptedByUserId: null,
    createdAt: now,
    email,
    expiresAt: new Date(now.getTime() + inviteTtlMs),
    id: generateId(),
    invitedByUserId: actor.userId,
    revokedAt: null,
    role: input.role,
    workspaceId: actor.workspaceId,
  }
  // Untargeted on purpose: drizzle emits the partial-index `where` after `do
  // nothing`, which SQLite rejects. The id is fresh, so the only conflict left
  // is the pending-invite index (a concurrent invite for the same e-mail).
  const [inserted] = await runAtomic(db, [
    db
      .insert(workspaceInvite)
      .values(created)
      .onConflictDoNothing()
      .returning({ id: workspaceInvite.id }),
    activityWhen(
      db,
      {
        actor,
        now,
        payload: { role: input.role },
        target: { id: created.id, type: "invite" },
        type: "invite.created",
      },
      workspaceInvite,
      eq(workspaceInvite.id, created.id),
    ),
  ])
  if (inserted.length === 0) {
    throw new ValidationError("errors.invite.alreadyInvited")
  }
  return created
}

/** A pending invite for this e-mail in any workspace: open and unexpired. */
export async function hasPendingInviteForEmail(
  db: AppDatabase,
  email: string,
  now: Date = new Date(),
) {
  const normalized = normalizeInviteEmail(email)
  if (!normalized) return false
  const [row] = await db
    .select({ id: workspaceInvite.id })
    .from(workspaceInvite)
    .where(
      and(
        eq(workspaceInvite.email, normalized),
        isNull(workspaceInvite.acceptedAt),
        isNull(workspaceInvite.revokedAt),
        gt(workspaceInvite.expiresAt, now),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** Open invites of the actor workspace: not accepted, not revoked, not expired. */
export async function listInvites(
  db: AppDatabase,
  actor: WorkspaceActor,
  input?: { now?: Date },
) {
  assertWorkspaceAdmin(actor)
  const now = input?.now ?? new Date()
  const rows = await db
    .select({
      createdAt: workspaceInvite.createdAt,
      email: workspaceInvite.email,
      expiresAt: workspaceInvite.expiresAt,
      id: workspaceInvite.id,
      invitedById: user.id,
      invitedByName: user.name,
      role: workspaceInvite.role,
    })
    .from(workspaceInvite)
    .leftJoin(user, eq(user.id, workspaceInvite.invitedByUserId))
    .where(
      and(
        eq(workspaceInvite.workspaceId, actor.workspaceId),
        isNull(workspaceInvite.acceptedAt),
        isNull(workspaceInvite.revokedAt),
        gt(workspaceInvite.expiresAt, now),
      ),
    )
    .orderBy(asc(workspaceInvite.createdAt))
  return rows.map((row) => ({
    createdAt: row.createdAt,
    email: row.email,
    expiresAt: row.expiresAt,
    id: row.id,
    invitedBy:
      row.invitedById && row.invitedByName
        ? { id: row.invitedById, name: row.invitedByName }
        : null,
    role: row.role,
  }))
}

export async function revokeInvite(
  db: AppDatabase,
  input: { actor: WorkspaceActor; inviteId: string; now?: Date },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const current = await db.query.workspaceInvite.findFirst({
    where: and(
      eq(workspaceInvite.id, input.inviteId),
      eq(workspaceInvite.workspaceId, actor.workspaceId),
    ),
  })
  if (!current || current.acceptedAt) {
    throw new NotFoundError("errors.invite.notFound")
  }
  if (current.revokedAt) return current
  const revokedAt = input.now ?? new Date()
  // Conditional on still being open: an accept that won the race in between
  // keeps its membership and the invite stays accepted, not revoked.
  const claim = claimEvent(
    db,
    {
      actor,
      now: revokedAt,
      target: { id: current.id, type: "invite" },
      type: "invite.revoked",
    },
    workspaceInvite,
    and(
      eq(workspaceInvite.id, current.id),
      isNull(workspaceInvite.acceptedAt),
      isNull(workspaceInvite.revokedAt),
    ) as SQL,
  )
  const [, revoked] = await runAtomic(db, [
    claim.insert,
    db
      .update(workspaceInvite)
      .set({ revokedAt })
      .where(and(eq(workspaceInvite.id, current.id), claim.claimed))
      .returning({ id: workspaceInvite.id }),
  ])
  if (revoked.length === 0) {
    const latest = await db.query.workspaceInvite.findFirst({
      where: eq(workspaceInvite.id, current.id),
    })
    if (!latest || latest.acceptedAt) {
      throw new NotFoundError("errors.invite.notFound")
    }
    return latest
  }
  return { ...current, revokedAt }
}

/**
 * Turns open invites addressed to `email` into memberships. Runs on session
 * load, so it takes no actor: the user is joining, not administering. Only a
 * verified e-mail proves the address is theirs; an unverified sign-up with a
 * colleague's address must not take over their invite.
 *
 * Each invite is consumed by one atomic batch whose statements are all
 * conditioned on the invite still being open at that moment: the membership
 * insert, the claim (`acceptedAt`) and the `member.joined` event either all
 * land or none does, and a revocation that lands after the read wins and
 * grants nothing. At most `acceptInviteBatchSize` invites are consumed per
 * call, oldest first, which caps the writes a request can be made to do by
 * piling invites on one address.
 */
export async function acceptPendingInvites(
  db: AppDatabase,
  input: { email: string; emailVerified: boolean; now?: Date; userId: string },
) {
  if (!input.emailVerified || isAgentEmail(input.email)) return []
  const identity = await db.query.user.findFirst({
    columns: { kind: true },
    where: eq(user.id, input.userId),
  })
  if (identity?.kind === "agent") return []
  const email = normalizeInviteEmail(input.email)
  const now = input.now ?? new Date()
  const pending = await db.query.workspaceInvite.findMany({
    limit: acceptInviteBatchSize,
    orderBy: (table, { asc: byCreated }) => [byCreated(table.createdAt)],
    where: and(
      eq(workspaceInvite.email, email),
      isNull(workspaceInvite.acceptedAt),
      isNull(workspaceInvite.revokedAt),
      gt(workspaceInvite.expiresAt, now),
    ),
  })

  const accepted: {
    inviteId: string
    /** False when the user was already a member: the invite is consumed, the existing role stands. */
    joined: boolean
    role: string
    workspaceId: string
  }[] = []
  for (const invite of pending) {
    const stillOpen = and(
      eq(workspaceInvite.id, invite.id),
      isNull(workspaceInvite.acceptedAt),
      isNull(workspaceInvite.revokedAt),
      gt(workspaceInvite.expiresAt, now),
    ) as SQL
    const membershipId = generateId()
    const [inserted, claimed] = await runAtomic(db, [
      // The user may already be inside (invited twice, or added another way):
      // the conflict makes this a no-op and the invite is still consumed
      // below without touching their existing role.
      insertWhen(
        db,
        workspaceMembership,
        {
          createdAt: now,
          email: input.email,
          id: membershipId,
          role: workspaceInvite.role,
          updatedAt: now,
          userId: input.userId,
          workspaceId: workspaceInvite.workspaceId,
        },
        workspaceInvite,
        stillOpen,
      )
        .onConflictDoNothing({
          target: [workspaceMembership.workspaceId, workspaceMembership.userId],
        })
        .returning({ role: workspaceMembership.role }),
      db
        .update(workspaceInvite)
        .set({ acceptedAt: now, acceptedByUserId: input.userId })
        .where(stillOpen)
        .returning({ id: workspaceInvite.id }),
      // Only a membership created by this batch is a join: the fresh id
      // exists nowhere else.
      activityWhen(
        db,
        {
          actor: {
            kind: "human",
            userId: input.userId,
            workspaceId: invite.workspaceId,
          },
          now,
          payload: { inviteId: invite.id, role: invite.role },
          target: { id: input.userId, type: "member" },
          type: "member.joined",
        },
        workspaceMembership,
        eq(workspaceMembership.id, membershipId),
      ),
    ])
    if (claimed.length !== 1) continue
    const joined = inserted.length === 1
    const role = joined
      ? invite.role
      : ((
          await db.query.workspaceMembership.findFirst({
            columns: { role: true },
            where: and(
              eq(workspaceMembership.workspaceId, invite.workspaceId),
              eq(workspaceMembership.userId, input.userId),
            ),
          })
        )?.role ?? invite.role)
    accepted.push({
      inviteId: invite.id,
      joined,
      role,
      workspaceId: invite.workspaceId,
    })
  }
  return accepted
}

async function loadMembership(
  db: AppDatabase,
  actor: WorkspaceActor,
  userId: string,
) {
  const row = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, actor.workspaceId),
      eq(workspaceMembership.userId, userId),
    ),
  })
  if (!row) throw new NotFoundError("errors.member.notFound")
  return row
}

/**
 * Row predicate that keeps at least one owner: a non-owner row always passes;
 * an owner row passes only while another owner exists. Evaluated by the
 * mutation itself, so two concurrent demotions cannot both slip past a stale
 * count.
 */
function keepsAnOwner(workspaceId: string) {
  return or(
    ne(workspaceMembership.role, "owner"),
    gt(
      sql`(select count(*) from ${workspaceMembership} where ${workspaceMembership.workspaceId} = ${workspaceId} and ${workspaceMembership.role} = 'owner')`,
      1,
    ),
  ) as SQL
}

/** Only an owner may touch ownership: demote an owner or promote to owner. */
function assertOwnerChangeAllowed(
  actor: WorkspaceActor,
  targetRole: string,
  nextRole?: WorkspaceRole,
) {
  if (actor.role === "owner") return
  if (targetRole === "owner" || nextRole === "owner") {
    throw new ForbiddenError("errors.member.cannotChangeOwner")
  }
}

/**
 * A guarded mutation changed nothing. Re-read the target to tell why: gone
 * → not found; same role as observed → the owner guard held it back; role
 * changed meanwhile → return the fresh row so the caller re-validates and
 * retries once against what is there now.
 */
async function reloadAfterGuardedNoop(
  db: AppDatabase,
  observed: { id: string; role: string },
) {
  const latest = await db.query.workspaceMembership.findFirst({
    where: eq(workspaceMembership.id, observed.id),
  })
  if (!latest) throw new NotFoundError("errors.member.notFound")
  if (latest.role === observed.role) {
    throw new ForbiddenError("errors.member.lastOwner")
  }
  return latest
}

/** Two tries: the observed state, then once more against a concurrent change. */
const mutationAttempts = 2

export async function updateMemberRole(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    now?: Date
    role: string
    userId: string
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  if (!isWorkspaceRole(input.role)) {
    throw new ValidationError("errors.member.roleInvalid")
  }
  const now = input.now ?? new Date()
  let current = await loadMembership(db, actor, input.userId)
  const identity = await db.query.user.findFirst({
    columns: { kind: true },
    where: eq(user.id, current.userId),
  })
  if (identity?.kind === "agent" && input.role !== "member")
    throw new ForbiddenError("errors.member.cannotChangeOwner")
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    // Re-validated on every attempt: the target's role is part of the write
    // predicate, so an admin can never act on a member promoted to owner
    // after this check.
    assertOwnerChangeAllowed(actor, current.role, input.role)
    if (current.role === input.role) {
      return { role: input.role, userId: current.userId }
    }
    const claim = claimEvent(
      db,
      {
        actor,
        now,
        payload: { previousRole: current.role, role: input.role },
        target: { id: current.userId, type: "member" },
        type: "member.role_changed",
      },
      workspaceMembership,
      and(
        eq(workspaceMembership.id, current.id),
        eq(workspaceMembership.role, current.role),
        keepsAnOwner(actor.workspaceId),
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(workspaceMembership)
        .set({ role: input.role, updatedAt: now })
        .where(and(eq(workspaceMembership.id, current.id), claim.claimed))
        .returning({ id: workspaceMembership.id }),
    ])
    if (updated.length === 1) {
      return { role: input.role, userId: current.userId }
    }
    current = await reloadAfterGuardedNoop(db, current)
  }
  // The role kept changing under us; nothing was written.
  throw new ForbiddenError("errors.workspace.forbidden")
}

/**
 * Drops the membership and hands the leaver's issues back to nobody, one
 * `issue.assigned` event each so the trail explains the empty assignee, plus
 * a `member.removed` event. Everything runs in one batch. The `member.removed`
 * event goes first, inserted only while the membership exists with the role
 * observed and the owner guard passes; its fresh id is the claim of this
 * batch, and every other statement (unassignments, their events, the delete
 * itself) is conditioned on that claim, so a concurrent removal that lost
 * the race changes nothing and a delete held back by the owner guard changes
 * nothing either. Issues are unassigned by their current assignee, not by a
 * snapshot: an assignment that lands right before the batch is handed back
 * too. The `user` row stays: comments and activity keep their author.
 */
export async function removeMember(
  db: AppDatabase,
  input: { actor: WorkspaceActor; now?: Date; userId: string },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  if (input.userId === actor.userId) {
    throw new ValidationError("errors.member.selfRemove")
  }
  const now = input.now ?? new Date()
  let current = await loadMembership(db, actor, input.userId)
  const identity = await db.query.user.findFirst({
    columns: { kind: true },
    where: eq(user.id, current.userId),
  })
  if (identity?.kind === "agent")
    throw new ValidationError("errors.member.agentRemove")
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    assertOwnerChangeAllowed(actor, current.role)
    const claim = claimEvent(
      db,
      {
        actor,
        now,
        payload: { previousRole: current.role },
        target: { id: current.userId, type: "member" },
        type: "member.removed",
      },
      workspaceMembership,
      and(
        eq(workspaceMembership.id, current.id),
        eq(workspaceMembership.role, current.role),
        keepsAnOwner(actor.workspaceId),
      ) as SQL,
    )
    const claimed = claim.claimed
    // Trashed issues are not rewritten by the sweep: writes on a trashed
    // row are refused, so the unassignment skips them (the assignee stays
    // on the row, untouched, until it is restored).
    const stillAssigned = and(
      eq(issue.workspaceId, actor.workspaceId),
      eq(issue.assigneeUserId, current.userId),
      isNull(issue.deletedAt),
      claimed,
    ) as SQL
    const ownedAgents = and(
      eq(user.kind, "agent"),
      eq(user.agentWorkspaceId, actor.workspaceId),
      eq(user.agentOwnerUserId, current.userId),
      claimed,
    ) as SQL
    const [, , unassigned, , , , , deleted] = await runAtomic(db, [
      claim.insert,
      // One `issue.assigned` per issue still held by the leaver, written
      // before the update below empties them (same predicate, same batch).
      insertWhen(
        db,
        activityEvent,
        {
          ...activityEventRow({
            actor,
            now,
            payload: {
              assigneeUserId: "",
              previousAssigneeUserId: current.userId,
            },
            // Placeholders: id, issueId and targetId come from each matched row.
            target: { id: "", type: "issue" },
            type: "issue.assigned",
          }),
          id: sqlRandomUuid,
          issueId: issue.id,
          targetId: issue.id,
        },
        issue,
        stillAssigned,
      ),
      db
        .update(issue)
        .set({ assigneeUserId: null, updatedAt: now })
        .where(stillAssigned)
        .returning({ id: issue.id }),
      db
        .update(apikey)
        .set({ enabled: false, updatedAt: now })
        .where(
          and(
            eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
            eq(apikey.referenceId, current.userId),
            eq(apikey.enabled, true),
            eq(
              sql`json_extract(${apikey.metadata}, '$.workspaceId')`,
              actor.workspaceId,
            ),
            claimed,
          ),
        ),
      // Both selections need the old owner; clear it only after keys and events.
      db
        .update(apikey)
        .set({ enabled: false, updatedAt: now })
        .where(
          and(
            eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
            eq(apikey.enabled, true),
            eq(
              sql`json_extract(${apikey.metadata}, '$.workspaceId')`,
              actor.workspaceId,
            ),
            sql`${apikey.referenceId} in (select ${user.id} from ${user} where ${ownedAgents})`,
            claimed,
          ),
        ),
      insertWhen(
        db,
        activityEvent,
        {
          ...activityEventRow({
            actor,
            now,
            payload: { fields: "agentOwnerUserId" },
            target: { id: "", type: "member" },
            type: "member.updated",
          }),
          id: sqlRandomUuid,
          targetId: user.id,
        },
        user,
        ownedAgents,
      ),
      db
        .update(user)
        .set({ agentOwnerUserId: null, updatedAt: now })
        .where(ownedAgents),
      db
        .delete(workspaceMembership)
        .where(and(eq(workspaceMembership.id, current.id), claimed))
        .returning({ id: workspaceMembership.id }),
      // Inbox rows for the unassignments above (creators and commenters of
      // those issues), after the delete so the leaver is no longer a member.
      ...unassignmentFanOut(db, { actor, leaverId: current.userId, now }),
    ])
    if (deleted.length === 1) {
      return {
        unassignedIssueIds: unassigned.map((row) => row.id),
        userId: current.userId,
      }
    }
    current = await reloadAfterGuardedNoop(db, current)
  }
  throw new ForbiddenError("errors.workspace.forbidden")
}
