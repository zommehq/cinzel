import { and, asc, eq, getTableColumns, sql } from "drizzle-orm"
import {
  API_SCOPES,
  fromStoredPermissions,
  isApiScope,
} from "@/server/api-scopes"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import { generateId } from "@/server/db/id"
import { apikey, user, workspaceMembership } from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "@/server/errors"
import { assertWorkspaceAdmin, type WorkspaceActor } from "./actor"
import {
  type ApiKeyIssuer,
  createApiKeyFor,
  listApiKeysFor,
  revokeApiKeyFor,
} from "./api-key"
import { activityWhen, claimEvent } from "./issue"
import type { AppDatabase } from "./types"
import { agentIsOrphaned, requireActor } from "./workspace"

interface AgentCreateInput {
  actor: WorkspaceActor
  image?: string
  name: string
}

interface AgentUpdateInput {
  actor: WorkspaceActor
  agentId: string
  banned?: boolean
  image?: string | null
  name?: string
}

interface AgentTargetInput {
  actor: WorkspaceActor
  agentId: string
}

interface AgentKeyInput extends AgentTargetInput {
  callerScopes?: readonly string[]
  expiresInDays: number
  name: string
  scopes: readonly string[]
}

function normalizeName(value: string): string {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.user.nameRequired")
  if (name.length > 80) throw new ValidationError("errors.common.nameTooLong")
  return name
}

function normalizeImage(value: string | null | undefined): string | null {
  if (!value?.trim()) return null
  const image = value.trim()
  try {
    const url = new URL(image)
    if (
      image.length <= 2048 &&
      ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
      return image
  } catch {
    // Refuse malformed URLs before persisting anything.
  }
  throw new ValidationError("errors.user.imageInvalid")
}

async function requireManager(db: AppDatabase, actor: WorkspaceActor) {
  assertWorkspaceAdmin(actor)
  const live = await requireActor(db, actor)
  assertWorkspaceAdmin(live)
  return actor
}

function managerWhere(actor: WorkspaceActor) {
  return sql`${workspaceMembership.workspaceId} = ${actor.workspaceId} and ${workspaceMembership.userId} = ${actor.userId} and ${workspaceMembership.role} in ('owner', 'admin')`
}

function managerExists(actor: WorkspaceActor) {
  return sql`exists (select 1 from ${workspaceMembership} where ${managerWhere(actor)})`
}

async function loadAgent(db: AppDatabase, input: AgentTargetInput) {
  const [agent] = await db
    .select({ ...getTableColumns(user), orphaned: agentIsOrphaned() })
    .from(user)
    .where(
      and(
        eq(user.id, input.agentId),
        eq(user.kind, "agent"),
        eq(user.agentWorkspaceId, input.actor.workspaceId),
      ),
    )
  if (!agent) throw new NotFoundError("errors.member.notFound")
  return agent
}

export async function createAgent(db: AppDatabase, input: AgentCreateInput) {
  const actor = await requireManager(db, input.actor)
  const name = normalizeName(input.name)
  const image = normalizeImage(input.image)
  const now = new Date()
  const id = generateId()
  const email = `agent-${id}@agents.cinzel.invalid`
  // insertWhen follows schema order. The conditional insert rechecks the
  // manager inside the transaction; a concurrent removal leaves no user.
  const [created] = await runAtomic(db, [
    insertWhen(
      db,
      user,
      {
        agentOwnerUserId: actor.userId,
        agentWorkspaceId: actor.workspaceId,
        banned: 0,
        banExpires: null,
        banReason: null,
        createdAt: now,
        email,
        emailVerified: 1,
        id,
        image,
        kind: "agent",
        name,
        role: "user",
        updatedAt: now,
      },
      workspaceMembership,
      managerWhere(actor),
    ).returning(),
    insertWhen(
      db,
      workspaceMembership,
      {
        createdAt: now,
        email,
        id: generateId(),
        role: "member",
        updatedAt: now,
        userId: id,
        workspaceId: actor.workspaceId,
      },
      user,
      eq(user.id, id),
    ),
    activityWhen(
      db,
      {
        actor,
        now,
        payload: { role: "member" },
        target: { id, type: "member" },
        type: "member.joined",
      },
      user,
      eq(user.id, id),
    ),
  ])
  const agent = created[0]
  if (!agent) throw new ForbiddenError("errors.workspace.forbidden")
  return agent
}

export async function listAgents(db: AppDatabase, actor: WorkspaceActor) {
  await requireActor(db, actor)
  const agents = await db
    .select({ ...getTableColumns(user), orphaned: agentIsOrphaned() })
    .from(user)
    .where(
      and(eq(user.kind, "agent"), eq(user.agentWorkspaceId, actor.workspaceId)),
    )
    .orderBy(asc(user.name), asc(user.id))
  return agents.map(({ orphaned, ...agent }) => ({
    ...agent,
    banned: agent.banned || orphaned,
  }))
}

export async function updateAgent(db: AppDatabase, input: AgentUpdateInput) {
  const actor = await requireManager(db, input.actor)
  const { orphaned, ...current } = await loadAgent(db, input)
  const name =
    input.name === undefined ? current.name : normalizeName(input.name)
  const image =
    input.image === undefined ? current.image : normalizeImage(input.image)
  // Only an explicit reactivation adopts an orphan. Name/avatar edits do
  // not grant its old credential access again.
  const agentOwnerUserId =
    input.banned === false && orphaned ? actor.userId : current.agentOwnerUserId
  const banned = input.banned ?? (current.banned || orphaned)
  if (
    name === current.name &&
    image === current.image &&
    banned === current.banned &&
    agentOwnerUserId === current.agentOwnerUserId
  )
    return current
  const now = new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: {
        fields: [
          name !== current.name ? "name" : "",
          image !== current.image ? "image" : "",
          banned !== current.banned ? "banned" : "",
          agentOwnerUserId !== current.agentOwnerUserId
            ? "agentOwnerUserId"
            : "",
        ]
          .filter(Boolean)
          .join(","),
      },
      target: { id: current.id, type: "member" },
      type: "member.updated",
    },
    user,
    sql`${user.id} = ${current.id} and ${user.kind} = 'agent' and ${user.agentWorkspaceId} = ${actor.workspaceId} and ${user.updatedAt} = ${current.updatedAt.getTime()} and ${user.agentOwnerUserId} is ${current.agentOwnerUserId} and ${managerExists(actor)}`,
  )
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(user)
      .set({ agentOwnerUserId, banned, image, name, updatedAt: now })
      .where(and(eq(user.id, current.id), claim.claimed))
      .returning(),
  ])
  const agent = updated[0]
  if (!agent) throw new ConflictError()
  return agent
}

function storedObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return Object.fromEntries(Object.entries(value))
  } catch {
    // A malformed credential cannot authorize a child.
  }
  return null
}

async function readParent(db: AppDatabase, input: AgentKeyInput) {
  const parent = await db.query.apikey.findFirst({
    where: and(
      eq(apikey.id, input.actor.credentialId ?? ""),
      eq(apikey.configId, AGENT_API_KEY_CONFIG_ID),
      eq(apikey.referenceId, input.actor.userId),
      eq(apikey.enabled, true),
    ),
  })
  if (
    !parent ||
    (parent.expiresAt && parent.expiresAt.getTime() <= Date.now()) ||
    storedObject(parent.metadata)?.workspaceId !== input.actor.workspaceId
  )
    throw new UnauthorizedError()
  const scopes = fromStoredPermissions(storedObject(parent.permissions))
  if (!scopes.includes("agents:write"))
    throw new ForbiddenError("errors.apiKey.scopeEscalation")
  for (const scope of input.scopes) {
    if (
      !isApiScope(scope) ||
      !scopes.includes(scope) ||
      !input.callerScopes?.includes(scope) ||
      ["api_keys:write", "workspaces:write"].includes(scope)
    )
      throw new ForbiddenError("errors.apiKey.scopeEscalation")
  }
  return parent
}

export async function createAgentApiKey(
  db: AppDatabase,
  auth: ApiKeyIssuer,
  input: AgentKeyInput,
) {
  await requireManager(db, input.actor)
  const agent = await loadAgent(db, input)
  if (agent.banned || agent.orphaned)
    throw new ForbiddenError("errors.workspace.forbidden")
  // Only owner/admin sessions reach this point. Those are the roles that can
  // issue every catalog scope; the resulting credential still acts as member.
  const allowed = input.actor.credentialId
    ? (input.callerScopes ?? [])
    : API_SCOPES
  if (
    input.scopes.some((scope) => !isApiScope(scope) || !allowed.includes(scope))
  )
    throw new ForbiddenError("errors.apiKey.scopeEscalation")
  if (input.actor.kind === "ai_agent" && !input.actor.credentialId)
    throw new UnauthorizedError()
  const parent = input.actor.credentialId ? await readParent(db, input) : null
  if (
    parent?.expiresAt &&
    input.expiresInDays >
      Math.floor((parent.expiresAt.getTime() - Date.now()) / 86_400_000)
  )
    throw new ValidationError("errors.apiKey.expiryBeyondIssuer")
  const created = await createApiKeyFor(db, auth, {
    expiresInDays: input.expiresInDays,
    name: input.name,
    scopes: input.scopes,
    userId: agent.id,
    workspaceId: input.actor.workspaceId,
  })
  try {
    await requireManager(db, input.actor)
    const liveAgent = await loadAgent(db, input)
    if (liveAgent.banned || liveAgent.orphaned)
      throw new ForbiddenError("errors.workspace.forbidden")
    const liveParent = parent ? await readParent(db, input) : null
    const deadline = liveParent?.expiresAt
    if (deadline && created.expiresAt && created.expiresAt > deadline) {
      const [clamped] = await db
        .update(apikey)
        .set({ expiresAt: deadline })
        .where(
          and(
            eq(apikey.id, created.id),
            eq(apikey.expiresAt, created.expiresAt),
            eq(apikey.enabled, true),
          ),
        )
        .returning({ expiresAt: apikey.expiresAt })
      if (!clamped) throw new UnauthorizedError()
      return { ...created, expiresAt: clamped.expiresAt }
    }
    return created
  } catch (error) {
    await revokeApiKeyFor(db, { keyId: created.id, userId: agent.id })
    throw error
  }
}

export async function listAgentApiKeys(
  db: AppDatabase,
  input: AgentTargetInput,
) {
  await requireManager(db, input.actor)
  const agent = await loadAgent(db, input)
  return listApiKeysFor(db, agent.id)
}

export async function revokeAgentApiKey(
  db: AppDatabase,
  input: AgentTargetInput & { keyId: string },
) {
  await requireManager(db, input.actor)
  const agent = await loadAgent(db, input)
  return revokeApiKeyFor(db, { keyId: input.keyId, userId: agent.id })
}
