import { and, asc, count, desc, eq, exists, or, sql } from "drizzle-orm"
import {
  SKILL_SCOPES,
  SKILL_STATUSES,
  type SkillScope,
  type SkillStatus,
} from "@/lib/agent-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  agentRun,
  agentRunSkill,
  skill,
  skillVersion,
  team,
} from "@/server/db/schema"
import {
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import {
  assertAccountableActor,
  assertWorkspaceAdmin,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import type { AppDatabase } from "./types"

export interface SkillCreateInput {
  bodyMarkdown: string
  description: string
  name: string
  now?: Date
  scope: SkillScope
  teamId?: string
}

export interface SkillCreateVersionInput {
  bodyMarkdown: string
  changeNote?: string
  expectedVersion: number
  now?: Date
  skillId: string
}

type SkillRecord = Omit<typeof skill.$inferSelect, "scope" | "status"> & {
  scope: SkillScope
  status: SkillStatus
}

export interface SkillVersionDetail {
  authorUserId: string | null
  bodyMarkdown: string
  changeNote: string | null
  createdAt: Date
  feedbackDownCount: number
  feedbackUpCount: number
  id: string
  runCount: number
  skillId: string
  version: number
  workspaceId: string
}

export interface SkillDetail {
  createdAt: Date
  createdByUserId: string | null
  currentVersion: number
  description: string
  id: string
  name: string
  ownerUserId: string | null
  scope: SkillScope
  status: SkillStatus
  teamId: string | null
  updatedAt: Date
  workspaceId: string
  versions: SkillVersionDetail[]
}

function invalidSkill(): ValidationError {
  return new ValidationError("errors.skill.invalid")
}

function nameTaken(): AppError {
  return new AppError("errors.skill.nameTaken", "CONFLICT", 409)
}

function versionConflict(): AppError {
  return new AppError("errors.skill.versionConflict", "CONFLICT", 409)
}

function isSkillScope(value: string): value is SkillScope {
  return SKILL_SCOPES.some((scope) => scope === value)
}

function isSkillStatus(value: string): value is SkillStatus {
  return SKILL_STATUSES.some((status) => status === value)
}

function normalizeName(value: string) {
  if (typeof value !== "string") throw invalidSkill()
  const name = value.trim()
  if (name.length < 1 || name.length > 80) throw invalidSkill()
  return name
}

function normalizeDescription(value: string) {
  if (typeof value !== "string" || value.length > 280) throw invalidSkill()
  return value.trim()
}

function normalizeBody(value: string) {
  if (typeof value !== "string" || value.length < 1 || value.length > 12000) {
    throw invalidSkill()
  }
  return value
}

function normalizeChangeNote(value: string | undefined) {
  if (value === undefined) return null
  if (typeof value !== "string" || value.length > 280) throw invalidSkill()
  const note = value.trim()
  return note || null
}

function requireSkillWrite(actor: WorkspaceActor, scope: SkillScope) {
  try {
    if (scope === "workspace") assertWorkspaceAdmin(actor)
    else assertWorkspaceWrite(actor)
  } catch (error) {
    if (error instanceof ForbiddenError) {
      throw new ForbiddenError("errors.skill.forbidden")
    }
    throw error
  }
}

function notFound(): NotFoundError {
  return new NotFoundError("errors.skill.notFound")
}

interface SkillActivityInput {
  actor: WorkspaceActor
  id?: string
  now: Date
  payload: Record<string, number | string>
  skillId: string
  type: string
}

function skillActivityRow({
  actor,
  id,
  now,
  payload,
  skillId,
  type,
}: SkillActivityInput) {
  return {
    actorCredentialId: actor.credentialId ?? null,
    actorKind: actor.kind,
    actorUserId: actor.userId,
    createdAt: now,
    id: id ?? generateId(),
    issueId: null,
    payload: JSON.stringify(payload),
    targetId: skillId,
    targetType: "skill",
    type,
    workspaceId: actor.workspaceId,
  }
}

async function findSkill(
  db: AppDatabase,
  actor: WorkspaceActor,
  skillId: string,
): Promise<SkillRecord> {
  const row = await db.query.skill.findFirst({
    where: and(eq(skill.id, skillId), eq(skill.workspaceId, actor.workspaceId)),
  })
  if (!row) throw notFound()
  const scope = SKILL_SCOPES.find((value) => value === row.scope)
  const status = SKILL_STATUSES.find((value) => value === row.status)
  if (!scope || !status) throw notFound()
  return { ...row, scope, status }
}

function ensurePersonalOwner(
  actor: WorkspaceActor,
  row: { ownerUserId: string | null; scope: SkillScope },
) {
  if (row.scope === "personal" && row.ownerUserId !== actor.userId) {
    throw notFound()
  }
}

async function ensureTeamInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  teamId: string,
) {
  const found = await db
    .select({ id: team.id })
    .from(team)
    .where(and(eq(team.id, teamId), eq(team.workspaceId, workspaceId)))
    .limit(1)
  if (!found[0]) throw invalidSkill()
}

export async function createSkill(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: SkillCreateInput,
) {
  assertAccountableActor(actor)
  if (!isSkillScope(input.scope)) throw invalidSkill()
  const name = normalizeName(input.name)
  const description = normalizeDescription(input.description)
  const bodyMarkdown = normalizeBody(input.bodyMarkdown)
  requireSkillWrite(actor, input.scope)
  if (input.scope === "team") {
    if (!input.teamId) throw invalidSkill()
    await ensureTeamInWorkspace(db, actor.workspaceId, input.teamId)
  } else if (input.teamId !== undefined) {
    throw invalidSkill()
  }
  const now = input.now ?? new Date()
  const id = generateId()
  const versionId = generateId()
  const created: typeof skill.$inferInsert = {
    createdAt: now,
    createdByUserId: actor.userId,
    currentVersion: 1,
    description,
    id,
    name,
    ownerUserId: input.scope === "personal" ? actor.userId : null,
    scope: input.scope,
    status: "active",
    teamId: input.scope === "team" ? (input.teamId ?? null) : null,
    updatedAt: now,
    workspaceId: actor.workspaceId,
  }
  try {
    const insertSkill = db
      .insert(skill)
      .values(created)
      .onConflictDoNothing()
      .returning()
    const insertVersion = insertWhen(
      db,
      skillVersion,
      {
        authorUserId: actor.userId,
        bodyMarkdown,
        changeNote: null,
        createdAt: now,
        id: versionId,
        skillId: id,
        version: 1,
        workspaceId: actor.workspaceId,
      },
      skill,
      sql`${skill.id} = ${id} and ${skill.currentVersion} = 1`,
    )
    let insertedSkills: (typeof skill.$inferSelect)[]
    if (input.scope !== "personal") {
      ;[insertedSkills] = await runAtomic(db, [
        insertSkill,
        insertVersion,
        insertWhen(
          db,
          activityEvent,
          skillActivityRow({
            actor,
            now,
            payload: { scope: input.scope },
            skillId: id,
            type: "skill.created",
          }),
          skill,
          and(
            eq(skill.id, id),
            eq(skill.workspaceId, actor.workspaceId),
            eq(skill.scope, input.scope),
          ) ?? sql`false`,
        ),
      ])
    } else {
      ;[insertedSkills] = await runAtomic(db, [insertSkill, insertVersion])
    }
    const row = insertedSkills[0]
    if (!row) throw nameTaken()
    return row
  } catch (error) {
    if (error instanceof AppError) throw error
    if (isUniqueViolation(error)) throw nameTaken()
    throw error
  }
}

export async function createSkillVersion(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: SkillCreateVersionInput,
) {
  assertAccountableActor(actor)
  const bodyMarkdown = normalizeBody(input.bodyMarkdown)
  const changeNote = normalizeChangeNote(input.changeNote)
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw invalidSkill()
  }
  const current = await findSkill(db, actor, input.skillId)
  ensurePersonalOwner(actor, current)
  requireSkillWrite(actor, current.scope)
  const version = input.expectedVersion + 1
  const now = input.now ?? new Date()
  const versionId = generateId()

  let updated: (typeof skill.$inferSelect)[]
  try {
    ;[updated] = await runAtomic(db, [
      db
        .update(skill)
        .set({ currentVersion: version, updatedAt: now })
        .where(
          and(
            eq(skill.id, current.id),
            eq(skill.workspaceId, actor.workspaceId),
            eq(skill.currentVersion, input.expectedVersion),
          ),
        )
        .returning(),
      insertWhen(
        db,
        skillVersion,
        {
          authorUserId: actor.userId,
          bodyMarkdown,
          changeNote,
          createdAt: now,
          id: versionId,
          skillId: current.id,
          version,
          workspaceId: actor.workspaceId,
        },
        skill,
        sql`${skill.id} = ${current.id} and ${skill.workspaceId} = ${actor.workspaceId} and ${skill.currentVersion} = ${version}`,
      ),
      ...(current.scope === "personal"
        ? []
        : [
            insertWhen(
              db,
              activityEvent,
              skillActivityRow({
                actor,
                now,
                payload: { version },
                skillId: current.id,
                type: "skill.version_created",
              }),
              skill,
              and(
                eq(skill.id, current.id),
                eq(skill.workspaceId, actor.workspaceId),
                eq(skill.currentVersion, version),
                exists(
                  db
                    .select({ id: skillVersion.id })
                    .from(skillVersion)
                    .where(
                      and(
                        eq(skillVersion.id, versionId),
                        eq(skillVersion.skillId, current.id),
                        eq(skillVersion.version, version),
                      ),
                    ),
                ),
              ) ?? sql`false`,
            ),
          ]),
    ])
  } catch (error) {
    if (isUniqueViolation(error)) throw versionConflict()
    throw error
  }
  if (!updated[0]) throw versionConflict()

  const created = await db.query.skillVersion.findFirst({
    where: and(
      eq(skillVersion.id, versionId),
      eq(skillVersion.workspaceId, actor.workspaceId),
    ),
  })
  if (!created) throw versionConflict()
  return created
}

export async function setSkillStatus(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { now?: Date; skillId: string; status: SkillStatus },
) {
  assertAccountableActor(actor)
  if (!isSkillStatus(input.status)) throw invalidSkill()
  const current = await findSkill(db, actor, input.skillId)
  ensurePersonalOwner(actor, current)
  requireSkillWrite(actor, current.scope)
  if (current.status === input.status) return current
  const now = input.now ?? new Date()
  const eventId = generateId()
  const mutation = db
    .update(skill)
    .set({ status: input.status, updatedAt: now })
    .where(
      and(
        eq(skill.id, current.id),
        eq(skill.workspaceId, actor.workspaceId),
        eq(skill.status, current.status),
        ...(current.scope === "personal"
          ? []
          : [
              exists(
                db
                  .select({ id: activityEvent.id })
                  .from(activityEvent)
                  .where(eq(activityEvent.id, eventId)),
              ),
            ]),
      ),
    )
    .returning()
  let updated: (typeof skill.$inferSelect)[]
  if (current.scope === "personal") {
    ;[updated] = await runAtomic(db, [mutation])
  } else {
    const event = insertWhen(
      db,
      activityEvent,
      skillActivityRow({
        actor,
        id: eventId,
        now,
        payload: { from: current.status, to: input.status },
        skillId: current.id,
        type: "skill.status_changed",
      }),
      skill,
      and(
        eq(skill.id, current.id),
        eq(skill.workspaceId, actor.workspaceId),
        eq(skill.status, current.status),
      ) ?? sql`false`,
    )
    ;[, updated] = await runAtomic(db, [event, mutation])
  }
  if (!updated[0]) throw versionConflict()
  return updated[0]
}

export async function updateSkillMeta(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: {
    description?: string
    name?: string
    now?: Date
    skillId: string
  },
) {
  assertAccountableActor(actor)
  const current = await findSkill(db, actor, input.skillId)
  ensurePersonalOwner(actor, current)
  requireSkillWrite(actor, current.scope)
  if (input.name === undefined && input.description === undefined) {
    throw invalidSkill()
  }
  const name = input.name === undefined ? undefined : normalizeName(input.name)
  const description =
    input.description === undefined
      ? undefined
      : normalizeDescription(input.description)
  const changedFields = [
    ...(name !== undefined && name !== current.name ? ["name"] : []),
    ...(description !== undefined && description !== current.description
      ? ["description"]
      : []),
  ]
  if (changedFields.length === 0) return current
  const updates = {
    ...(changedFields.includes("description") ? { description } : {}),
    ...(changedFields.includes("name") ? { name } : {}),
    updatedAt: input.now ?? new Date(),
  }
  const now = updates.updatedAt
  const eventId = generateId()
  const conditions = [
    eq(skill.id, current.id),
    eq(skill.workspaceId, actor.workspaceId),
    ...(changedFields.includes("name") ? [eq(skill.name, current.name)] : []),
    ...(changedFields.includes("description")
      ? [eq(skill.description, current.description)]
      : []),
    ...(current.scope === "personal"
      ? []
      : [
          exists(
            db
              .select({ id: activityEvent.id })
              .from(activityEvent)
              .where(eq(activityEvent.id, eventId)),
          ),
        ]),
  ]
  try {
    const mutation = db
      .update(skill)
      .set(updates)
      .where(and(...conditions))
      .returning()
    let updated: (typeof skill.$inferSelect)[]
    if (current.scope === "personal") {
      ;[updated] = await runAtomic(db, [mutation])
    } else {
      const event = insertWhen(
        db,
        activityEvent,
        skillActivityRow({
          actor,
          id: eventId,
          now,
          payload: { fields: changedFields.join(",") },
          skillId: current.id,
          type: "skill.updated",
        }),
        skill,
        and(
          eq(skill.id, current.id),
          eq(skill.workspaceId, actor.workspaceId),
          ...(changedFields.includes("name")
            ? [eq(skill.name, current.name)]
            : []),
          ...(changedFields.includes("description")
            ? [eq(skill.description, current.description)]
            : []),
        ) ?? sql`false`,
      )
      ;[, updated] = await runAtomic(db, [event, mutation])
    }
    if (!updated[0]) throw versionConflict()
    return updated[0]
  } catch (error) {
    if (error instanceof NotFoundError) throw error
    if (isUniqueViolation(error)) throw nameTaken()
    throw error
  }
}

export async function listSkills(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { scope?: SkillScope } = {},
) {
  if (input.scope !== undefined && !isSkillScope(input.scope)) {
    throw invalidSkill()
  }
  const personalVisible = and(
    eq(skill.scope, "personal"),
    eq(skill.ownerUserId, actor.userId),
  )
  const scopeCondition = input.scope
    ? eq(skill.scope, input.scope)
    : or(eq(skill.scope, "workspace"), eq(skill.scope, "team"), personalVisible)
  const visibility =
    input.scope === "personal" ? personalVisible : scopeCondition
  const rows = await db
    .select()
    .from(skill)
    .where(and(eq(skill.workspaceId, actor.workspaceId), visibility))
    .orderBy(asc(skill.scope), asc(sql`lower(${skill.name})`), asc(skill.id))
  return rows.filter(
    (row): row is typeof row & { scope: SkillScope; status: SkillStatus } =>
      isSkillScope(row.scope) && isSkillStatus(row.status),
  )
}

export async function getSkill(
  db: AppDatabase,
  actor: WorkspaceActor,
  skillId: string,
): Promise<SkillDetail> {
  const row = await findSkill(db, actor, skillId)
  ensurePersonalOwner(actor, row)
  const versions = await db
    .select()
    .from(skillVersion)
    .where(
      and(
        eq(skillVersion.skillId, row.id),
        eq(skillVersion.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(desc(skillVersion.version))
  const metrics = await db
    .select({
      feedbackDownCount: sql<number>`coalesce(sum(case when ${agentRun.feedback} = 'down' then 1 else 0 end), 0)`,
      feedbackUpCount: sql<number>`coalesce(sum(case when ${agentRun.feedback} = 'up' then 1 else 0 end), 0)`,
      runCount: count(agentRunSkill.runId),
      skillVersionId: skillVersion.id,
    })
    .from(skillVersion)
    .leftJoin(
      agentRunSkill,
      and(
        eq(agentRunSkill.skillVersionId, skillVersion.id),
        eq(agentRunSkill.workspaceId, actor.workspaceId),
      ),
    )
    .leftJoin(
      agentRun,
      and(
        eq(agentRun.id, agentRunSkill.runId),
        eq(agentRun.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(skillVersion.skillId, row.id),
        eq(skillVersion.workspaceId, actor.workspaceId),
      ),
    )
    .groupBy(skillVersion.id)
  const byVersion = new Map(metrics.map((item) => [item.skillVersionId, item]))
  return {
    ...row,
    versions: versions.map((version) => {
      const counts = byVersion.get(version.id)
      return {
        ...version,
        feedbackDownCount: counts?.feedbackDownCount ?? 0,
        feedbackUpCount: counts?.feedbackUpCount ?? 0,
        runCount: counts?.runCount ?? 0,
      }
    }),
  }
}
