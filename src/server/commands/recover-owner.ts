import { and, eq, or, sql } from "drizzle-orm"
import { ROOT_USER_EMAIL, rootUserCreateInput } from "@/server/auth/root-token"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  user,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { claimEvent } from "./issue"
import { normalizeInviteEmail } from "./membership"
import type { AppDatabase } from "./types"

interface RecoverOwnerOptions {
  apply?: boolean
  email: string
  now?: Date
}

interface RecoverOwnerBySelector extends RecoverOwnerOptions {
  workspace: string
  workspaceId?: never
}

interface RecoverOwnerById extends RecoverOwnerOptions {
  workspace?: never
  workspaceId: string
}

export type RecoverOwnerInput = RecoverOwnerBySelector | RecoverOwnerById

export interface RecoverOwnerResult {
  applied: boolean
  email: string
  previousRole: string | null
  role: "owner"
  userId: string
  workspaceId: string
  workspaceSlug: string | null
}

/** Only these static messages are safe for the CLI to print. */
export class OwnerRecoveryError extends Error {}

async function loadRecovery(db: AppDatabase, input: RecoverOwnerInput) {
  const email = normalizeInviteEmail(input.email)
  if (email === ROOT_USER_EMAIL) {
    throw new OwnerRecoveryError(
      "The root account cannot be recovered as a workspace owner",
    )
  }
  const matches = await db.query.workspace.findMany({
    where:
      input.workspaceId !== undefined
        ? eq(workspace.id, input.workspaceId)
        : or(
            eq(workspace.id, input.workspace),
            eq(workspace.slug, input.workspace),
          ),
  })
  if (matches.length > 1) {
    throw new OwnerRecoveryError(
      "Workspace selector is ambiguous; use the workspace id",
    )
  }
  const foundWorkspace = matches[0]
  if (!foundWorkspace) throw new OwnerRecoveryError("Workspace not found")
  const target = await db.query.user.findFirst({
    where: eq(sql`lower(${user.email})`, email),
  })
  if (!target) throw new OwnerRecoveryError("User e-mail not found")
  if (target.kind === "agent")
    throw new OwnerRecoveryError(
      "An agent cannot be recovered as a workspace owner",
    )
  if (target.banned)
    throw new OwnerRecoveryError("The target user is banned or disabled")
  const membership = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.userId, target.id),
      eq(workspaceMembership.workspaceId, foundWorkspace.id),
    ),
  })
  return { email, membership, target, workspace: foundWorkspace }
}

/** Offline only: no session/MCP/HTTP caller is allowed to expose this command. */
export async function recoverWorkspaceOwner(
  db: AppDatabase,
  input: RecoverOwnerInput,
): Promise<RecoverOwnerResult> {
  const current = await loadRecovery(db, input)
  const result: RecoverOwnerResult = {
    applied: false,
    email: current.email,
    previousRole: current.membership?.role ?? null,
    role: "owner",
    userId: current.target.id,
    workspaceId: current.workspace.id,
    workspaceSlug: current.workspace.slug,
  }
  if (!input.apply || result.previousRole === "owner") return result

  const now = input.now ?? new Date()
  const root = rootUserCreateInput()
  const rootId = generateId()
  const eligible = sql`${workspace.id} = ${current.workspace.id}
    and exists (select 1 from ${user} where ${user.id} = ${current.target.id}
      and lower(${user.email}) = ${current.email} and ${user.kind} = 'human' and ${user.banned} = 0)
    and not exists (select 1 from ${workspaceMembership}
      where ${workspaceMembership.workspaceId} = ${current.workspace.id}
        and ${workspaceMembership.userId} = ${current.target.id} and ${workspaceMembership.role} = 'owner')`
  const rootUserId = sql`(select ${user.id} from ${user} where ${user.email} = ${root.email})`
  const previousRole = sql`(select ${workspaceMembership.role} from ${workspaceMembership}
    where ${workspaceMembership.workspaceId} = ${current.workspace.id} and ${workspaceMembership.userId} = ${current.target.id})`
  const claim = claimEvent(
    db,
    {
      actor: {
        kind: "root",
        userId: rootId,
        workspaceId: current.workspace.id,
      },
      now,
      target: { id: current.target.id, type: "member" },
      type: "member.recovered",
    },
    workspace,
    eligible,
    {
      actorUserId: rootUserId,
      payload: sql`json_object('previousRole', ${previousRole}, 'role', 'owner')`,
    },
  )
  await runAtomic(db, [
    // insertWhen follows schema column order; only this row may be created.
    insertWhen(
      db,
      user,
      {
        agentOwnerUserId: null,
        agentWorkspaceId: null,
        banned: 0,
        banExpires: null,
        banReason: null,
        createdAt: now,
        email: root.email,
        emailVerified: Number(root.emailVerified),
        id: rootId,
        image: null,
        kind: "human",
        name: root.name,
        role: "user",
        updatedAt: now,
      },
      workspace,
      eligible,
    ).onConflictDoNothing({ target: user.email }),
    claim.insert,
    insertWhen(
      db,
      workspaceMembership,
      {
        createdAt: now,
        email: current.target.email,
        id: generateId(),
        role: "owner",
        updatedAt: now,
        userId: current.target.id,
        workspaceId: current.workspace.id,
      },
      workspace,
      sql`${workspace.id} = ${current.workspace.id} and ${claim.claimed}`,
    ).onConflictDoUpdate({
      target: [workspaceMembership.workspaceId, workspaceMembership.userId],
      set: { role: "owner", updatedAt: now },
    }),
  ])
  const event = await db
    .select({
      previousRole: sql<
        string | null
      >`json_extract(${activityEvent.payload}, '$.previousRole')`,
    })
    .from(activityEvent)
    .where(eq(activityEvent.id, claim.id))
    .limit(1)
  if (event[0])
    return { ...result, applied: true, previousRole: event[0].previousRole }
  const latest = await loadRecovery(db, input)
  if (latest.membership?.role === "owner")
    return { ...result, previousRole: "owner" }
  throw new OwnerRecoveryError(
    "Recovery preconditions changed; run the command again",
  )
}
