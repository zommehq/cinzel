import { and, asc, desc, eq, getTableColumns, type SQL, sql } from "drizzle-orm"
import type { ErrorKey } from "@/lib/i18n/error-keys"
import { isWorkspaceRole } from "@/lib/roles"
import {
  defaultTeamIcon,
  isTeamColor,
  isTeamIcon,
  type TeamColor,
  type TeamIcon,
  teamColor,
} from "@/lib/team-fields"
import {
  slugifyWorkspaceName,
  uniqueWorkspaceSlug,
  workspaceFallbackSlug,
} from "@/lib/workspace-slug"
import { generateId } from "@/server/db/id"
import { team, user, workspace, workspaceMembership } from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import {
  assertWorkspaceAdmin,
  type WorkspaceActor,
  type WorkspaceActorKind,
} from "./actor"
import { activityWhen, claimEvent } from "./issue"
import type { AppDatabase } from "./types"

function normalizeName(value: string, emptyKey: ErrorKey) {
  const name = value.trim()
  if (!name) throw new ValidationError(emptyKey)
  if (name.length > 80) throw new ValidationError("errors.common.nameTooLong")
  return name
}

function normalizeTeamKey(value: string) {
  const key = value.trim().toUpperCase()
  if (!/^[A-Z][A-Z0-9]{1,5}$/.test(key)) {
    throw new ValidationError("errors.team.keyFormat")
  }
  return key
}

export async function createWorkspaceWithOwner(
  db: AppDatabase,
  input: {
    /**
     * Who the `workspace.created` activity records. Defaults to the human
     * onboarding path; the MCP `create_workspace` tool passes `ai_agent`
     * plus the calling key's id so the feed attributes the creation to the
     * accountable agent. The owner is always `userId`.
     */
    actorKind?: WorkspaceActorKind
    credentialId?: string
    now?: Date
    teamKey?: string
    teamName?: string
    userId: string
    workspaceName: string
  },
) {
  const now = input.now ?? new Date()
  const workspaceName = normalizeName(
    input.workspaceName,
    "errors.workspace.nameRequired",
  )
  const teamKey = normalizeTeamKey(input.teamKey ?? "PLA")
  const teamName = normalizeName(
    input.teamName ?? "Platform",
    "errors.team.nameRequired",
  )

  const owner = await db.query.user.findFirst({
    where: eq(user.id, input.userId),
  })
  if (!owner) throw new ValidationError("errors.user.notFound")
  if (owner.kind === "agent")
    throw new ForbiddenError("errors.workspace.forbidden")

  const workspaceId = generateId()
  const membershipId = generateId()
  const teamId = generateId()

  // The slug is the workspace's permanent segment in the public URL path
  // (`/<slug>/issues/<id>`): the pure slugify of the name, made unique
  // against the slugs already taken (`-2`, `-3`, …). A reserved name, or a
  // base that is not slug-shaped, is unusable in the URL and falls back to
  // `ws-<first 8 of the id>`, also made unique against the taken slugs. It
  // is generated before the insert (the unique index is the backstop for
  // the read-then-write race) and a rename never changes it.
  const slugBase = slugifyWorkspaceName(workspaceName)
  const existingSlugs = await db
    .select({ slug: workspace.slug })
    .from(workspace)
  const taken = new Set(
    existingSlugs
      .map((row) => row.slug)
      .filter((row): row is string => row !== null),
  )
  const slug =
    uniqueWorkspaceSlug(slugBase, taken) ??
    workspaceFallbackSlug(workspaceId, taken)

  const actor: WorkspaceActor = {
    credentialId: input.credentialId,
    email: owner.email,
    kind: input.actorKind ?? "human",
    role: "owner",
    userId: owner.id,
    workspaceId,
  }
  await runAtomic(db, [
    db.insert(workspace).values({
      createdAt: now,
      description: "",
      id: workspaceId,
      name: workspaceName,
      slug,
      updatedAt: now,
    }),
    db.insert(workspaceMembership).values({
      createdAt: now,
      email: owner.email,
      id: membershipId,
      role: "owner",
      updatedAt: now,
      userId: owner.id,
      workspaceId,
    }),
    db.insert(team).values({
      color: teamColor(teamId),
      createdAt: now,
      description: "",
      icon: defaultTeamIcon,
      id: teamId,
      issueSequence: 0,
      key: teamKey,
      name: teamName,
      updatedAt: now,
      workspaceId,
    }),
    activityWhen(
      db,
      {
        actor,
        now,
        target: { id: workspaceId, type: "workspace" },
        type: "workspace.created",
      },
      workspace,
      eq(workspace.id, workspaceId),
    ),
  ])

  return { teamId, teamKey, workspaceId }
}

export async function createTeam(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    key: string
    name: string
    now?: Date
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const description = input.description?.trim() ?? ""
  const key = normalizeTeamKey(input.key)
  const name = normalizeName(input.name, "errors.team.nameRequired")

  const now = input.now ?? new Date()
  const id = generateId()
  const created = {
    // Deterministic from the id (`teamColor`): the same bucket avatars use,
    // so the team keeps one color everywhere without a random pick.
    color: teamColor(id),
    createdAt: now,
    description,
    icon: defaultTeamIcon,
    id,
    issueSequence: 0,
    key,
    name,
    updatedAt: now,
    workspaceId: actor.workspaceId,
  }
  const [inserted] = await runAtomic(db, [
    db
      .insert(team)
      .values(created)
      .onConflictDoNothing({ target: [team.workspaceId, team.key] })
      .returning({ id: team.id }),
    activityWhen(
      db,
      {
        actor,
        now,
        target: { id, type: "team" },
        type: "team.created",
      },
      team,
      and(eq(team.id, id), eq(team.workspaceId, actor.workspaceId)) as SQL,
    ),
  ])
  if (!inserted.length) throw new ValidationError("errors.team.keyTaken")
  return created
}

export async function getMembership(
  db: AppDatabase,
  input: { userId: string; workspaceId: string },
) {
  const row = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, input.workspaceId),
      eq(workspaceMembership.userId, input.userId),
    ),
  })
  return row ?? null
}

/** An owner must still belong to the agent's own workspace. */
export function agentIsOrphaned() {
  return sql<boolean>`${user.kind} = 'agent' and not exists (
    select 1 from ${workspaceMembership} as agent_owner_membership
    where agent_owner_membership.userId = ${user.agentOwnerUserId}
      and agent_owner_membership.workspaceId = ${user.agentWorkspaceId}
  )`.mapWith(Boolean)
}

export async function requireActor(
  db: AppDatabase,
  input: { userId: string; workspaceId: string },
): Promise<WorkspaceActor> {
  const row = await getMembership(db, input)
  if (!row || !isWorkspaceRole(row.role)) {
    throw new NotFoundError("errors.workspace.notFound")
  }
  const [identity] = await db
    .select({ ...getTableColumns(user), orphaned: agentIsOrphaned() })
    .from(user)
    .where(eq(user.id, row.userId))
  // A banned identity is refused whatever its kind: API keys already refuse
  // a banned owner, and a session must not outlive the ban either.
  if (
    !identity ||
    identity.banned ||
    (identity.kind === "agent" &&
      (identity.agentWorkspaceId !== row.workspaceId ||
        row.role !== "member" ||
        identity.orphaned))
  ) {
    throw new NotFoundError("errors.workspace.notFound")
  }
  return {
    email: row.email,
    kind: "human",
    role: row.role,
    userId: row.userId,
    workspaceId: row.workspaceId,
  }
}

export async function listWorkspacesForUser(db: AppDatabase, userId: string) {
  const rows = await db
    .select({
      createdAt: workspace.createdAt,
      id: workspace.id,
      name: workspace.name,
      role: workspaceMembership.role,
      slug: workspace.slug,
    })
    .from(workspaceMembership)
    .innerJoin(workspace, eq(workspace.id, workspaceMembership.workspaceId))
    .where(eq(workspaceMembership.userId, userId))
    .orderBy(desc(workspace.updatedAt))
  return rows
}

/**
 * The color a stored row means: '' is the backfill marker of migration 0010
 * (a row the `ALTER` created and the backfill has not reached yet), which
 * reads as the same deterministic default the backfill would write.
 */
function storedTeamColor(row: { color: string; id: string }): TeamColor {
  return row.color === "" ? teamColor(row.id) : (row.color as TeamColor)
}

export async function listTeams(db: AppDatabase, actor: WorkspaceActor) {
  const rows = await db.query.team.findMany({
    where: eq(team.workspaceId, actor.workspaceId),
    orderBy: (table, { asc: byKey }) => [byKey(table.key)],
  })
  return rows.map((row) => ({ ...row, color: storedTeamColor(row) }))
}

export async function updateTeam(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    name: string
    now?: Date
    teamId: string
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const current = await db.query.team.findFirst({
    where: and(
      eq(team.id, input.teamId),
      eq(team.workspaceId, actor.workspaceId),
    ),
  })
  if (!current) throw new NotFoundError("errors.team.notFound")

  const name = normalizeName(input.name, "errors.team.nameRequired")
  const description = input.description?.trim() ?? current.description
  const fields: ("name" | "description")[] = []
  if (name !== current.name) fields.push("name")
  if (description !== current.description) fields.push("description")
  if (fields.length === 0) return current

  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { fields: fields.join(",") },
      target: { id: current.id, type: "team" },
      type: "team.updated",
    },
    team,
    and(
      eq(team.id, current.id),
      eq(team.workspaceId, actor.workspaceId),
      eq(team.name, current.name),
      eq(team.description, current.description),
      eq(team.updatedAt, current.updatedAt),
    ) as SQL,
  )
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(team)
      .set({ description, name, updatedAt: now })
      .where(and(eq(team.id, current.id), claim.claimed))
      .returning({ id: team.id }),
  ])
  if (updated.length !== 1) {
    throw new ConflictError()
  }
  return { ...current, description, name, updatedAt: now }
}

function normalizeTeamColor(value: string | undefined, current: string) {
  if (value === undefined) return current as TeamColor
  if (!isTeamColor(value)) throw new ValidationError("errors.team.invalidColor")
  return value
}

function normalizeTeamIcon(value: string | undefined, current: string) {
  if (value === undefined) return current as TeamIcon
  if (!isTeamIcon(value)) throw new ValidationError("errors.team.invalidIcon")
  return value
}

/**
 * Sets the color and/or icon the sidebar paints the team with (VP-037/038).
 * Admin-only like `updateTeam` (BR-PAR-061). The `team.appearance_changed`
 * event claims the (color, icon) pair observed at load and the update is
 * conditioned on that claim, so two concurrent edits leave one event per
 * change actually written and never an event for a lost write; an omitted
 * field keeps its value and a no-op writes nothing.
 */
export async function updateTeamAppearance(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    color?: string
    icon?: string
    now?: Date
    teamId: string
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const current = await db.query.team.findFirst({
    where: and(
      eq(team.id, input.teamId),
      eq(team.workspaceId, actor.workspaceId),
    ),
  })
  if (!current) throw new NotFoundError("errors.team.notFound")
  const previousColor = storedTeamColor(current)
  const color = normalizeTeamColor(input.color, previousColor)
  const icon = normalizeTeamIcon(input.icon, current.icon)
  if (color === previousColor && icon === current.icon) {
    return { color, icon, id: current.id }
  }

  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: {
        color,
        icon,
        previousColor,
        previousIcon: current.icon,
      },
      target: { id: current.id, type: "team" },
      type: "team.appearance_changed",
    },
    team,
    and(
      eq(team.id, current.id),
      eq(team.workspaceId, actor.workspaceId),
      eq(team.color, current.color),
      eq(team.icon, current.icon),
    ) as SQL,
  )
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(team)
      .set({ color, icon, updatedAt: now })
      .where(and(eq(team.id, current.id), claim.claimed))
      .returning({ color: team.color, icon: team.icon, id: team.id }),
  ])
  const row = updated[0]
  // The pair changed under us: the caller's intent is already stale, and
  // the event that would have described it never landed.
  if (!row) throw new NotFoundError("errors.team.notFound")
  return row
}

export async function listWorkspaceMembers(
  db: AppDatabase,
  actor: WorkspaceActor,
) {
  return db
    .select({
      banned: sql<boolean>`${user.banned} or (${agentIsOrphaned()})`.mapWith(
        Boolean,
      ),
      email: user.email,
      id: user.id,
      image: user.image,
      kind: user.kind,
      joinedAt: workspaceMembership.createdAt,
      name: user.name,
      role: workspaceMembership.role,
    })
    .from(workspaceMembership)
    .innerJoin(user, eq(user.id, workspaceMembership.userId))
    .where(eq(workspaceMembership.workspaceId, actor.workspaceId))
    .orderBy(asc(user.name))
}

export async function updateWorkspace(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    name: string
    now?: Date
  },
) {
  const actor = assertWorkspaceAdmin(input.actor)
  const name = normalizeName(input.name, "errors.workspace.nameRequired")
  const description =
    input.description !== undefined
      ? input.description.trim().slice(0, 500)
      : undefined

  const current = await db.query.workspace.findFirst({
    where: eq(workspace.id, actor.workspaceId),
  })
  if (!current) throw new NotFoundError("errors.workspace.notFound")

  const nextName = name
  const nextDescription =
    description !== undefined ? description : current.description
  const fields: ("name" | "description")[] = []
  if (nextName !== current.name) fields.push("name")
  if (nextDescription !== current.description) fields.push("description")
  if (fields.length === 0) return current

  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { fields: fields.join(","), name: nextName },
      target: { id: current.id, type: "workspace" },
      type: "workspace.updated",
    },
    workspace,
    and(
      eq(workspace.id, current.id),
      eq(workspace.name, current.name),
      eq(workspace.description, current.description),
      eq(workspace.updatedAt, current.updatedAt),
    ) as SQL,
  )
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(workspace)
      .set({ description: nextDescription, name: nextName, updatedAt: now })
      .where(and(eq(workspace.id, current.id), claim.claimed))
      .returning({ id: workspace.id }),
  ])
  if (updated.length !== 1) {
    throw new ConflictError()
  }
  return {
    ...current,
    description: nextDescription,
    name: nextName,
    updatedAt: now,
  }
}
