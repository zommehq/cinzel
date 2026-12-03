import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  closedInitiativeStatuses,
  defaultInitiativeStatus,
  type InitiativeStatus,
  isClosedInitiativeStatus,
  isInitiativeStatus,
} from "@/lib/initiative-fields"
import { type IssuePriority, isIssuePriority } from "@/lib/issue-fields"
import {
  closedProjectStatuses,
  healthState,
  isProjectTargetDate,
  isProjectUpdateHealth,
  type ProjectHealthState,
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
} from "@/lib/project-fields"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  initiative,
  initiativeProject,
  initiativeUpdate,
  project,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  isUniqueViolation,
  runAtomic,
} from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { type ActivityTargetType, activityWhen, claimEvent } from "./issue"
import { assertProjectLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

const initiativeTargetType = "initiative" satisfies ActivityTargetType

/** Urgent first. Secondary to `updatedAt` on the initiative list. */
const initiativePriorityRank = sql<number>`case ${initiative.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`

/** Same rank, for linked projects that already sort by name. */
const projectPriorityRank = sql<number>`case ${project.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`

export const initiativeUpdateListMax = 100

export function normalizeInitiativeName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.initiative.nameRequired")
  if (name.length > 80) throw new ValidationError("errors.common.nameTooLong")
  return name
}

export function normalizeInitiativeDescription(value: string) {
  const description = value.trim()
  if (description.length > 20_000) {
    throw new ValidationError("errors.initiative.descriptionTooLong")
  }
  return description
}

function parseStatus(value: string | undefined): InitiativeStatus {
  if (value === undefined) return defaultInitiativeStatus
  if (!isInitiativeStatus(value)) {
    throw new ValidationError("errors.initiative.statusInvalid")
  }
  return value
}

/** Health is a copy of the latest update. Callers cannot set it directly. */
function assertHealthAbsent(value: string | undefined) {
  if (value !== undefined) {
    throw new ValidationError("errors.initiative.healthReadOnly")
  }
}

function parseTargetDate(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (!isProjectTargetDate(value)) {
    throw new ValidationError("errors.initiative.targetDateInvalid")
  }
  return value
}

function parsePriority(value: string): IssuePriority {
  if (!isIssuePriority(value)) {
    throw new ValidationError("errors.initiative.priorityInvalid")
  }
  return value
}

function normalizeBody(value: string) {
  const body = value.trim()
  if (!body) throw new ValidationError("errors.initiativeUpdate.bodyRequired")
  if (body.length > projectUpdateBodyMax) {
    throw new ValidationError("errors.initiativeUpdate.bodyTooLong")
  }
  return body
}

function parseHealth(value: string): ProjectUpdateHealth {
  if (!isProjectUpdateHealth(value)) {
    throw new ValidationError("errors.initiativeUpdate.healthInvalid")
  }
  return value
}

export async function assertInitiativeOwnerInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  ownerUserId: string,
) {
  const membership = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, workspaceId),
      eq(workspaceMembership.userId, ownerUserId),
    ),
  })
  if (!membership) {
    throw new ValidationError("errors.initiative.ownerNotMember")
  }
}

// Exported for the collaborative description commands, which scope the
// target to the actor's workspace the same way (`collab-description-target`).
export async function loadInitiativeInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  initiativeId: string,
) {
  const row = await db.query.initiative.findFirst({
    columns: {
      id: true,
      description: true,
      lastUpdateAt: true,
      ownerUserId: true,
      status: true,
    },
    where: and(
      eq(initiative.id, initiativeId),
      eq(initiative.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.initiative.notFound")
  return row
}

async function loadProjectInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
) {
  const row = await db.query.project.findFirst({
    columns: { id: true, deletedAt: true },
    where: and(
      eq(project.id, projectId),
      eq(project.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.project.notFound")
  if (row.deletedAt !== null)
    throw new ValidationError("errors.project.deleted")
  return row
}

export type InitiativeUpdateView = {
  author: {
    id: string
    image: string | null
    kind: "human" | "agent"
    name: string
  } | null
  body: string
  createdAt: Date
  health: string
  id: string
  initiativeId: string
}

const updateView = {
  authorId: user.id,
  authorImage: user.image,
  authorKind: user.kind,
  authorName: user.name,
  body: initiativeUpdate.body,
  createdAt: initiativeUpdate.createdAt,
  health: initiativeUpdate.health,
  id: initiativeUpdate.id,
  initiativeId: initiativeUpdate.initiativeId,
}

function toUpdateView(row: {
  authorId: string | null
  authorImage: string | null
  authorKind: "human" | "agent" | null
  authorName: string | null
  body: string
  createdAt: Date
  health: string
  id: string
  initiativeId: string
}): InitiativeUpdateView {
  const { authorId, authorImage, authorKind, authorName, ...rest } = row
  return {
    ...rest,
    author: authorId
      ? {
          id: authorId,
          image: authorImage,
          kind: authorKind ?? "human",
          name: authorName ?? "",
        }
      : null,
  }
}

export type InitiativeProjectLink = {
  archivedAt: Date | null
  id: string
  name: string
  status: string
}

export type InitiativeView = {
  activeProjectCount: number
  createdAt: Date
  description: string
  health: string
  healthState: ProjectHealthState
  id: string
  lastUpdateAt: Date | null
  name: string
  ownerEmail: string | null
  ownerName: string | null
  ownerKind?: string | null
  ownerImage?: string | null
  ownerUserId: string | null
  priority: string
  status: string
  targetDate: string | null
  totalProjectCount: number
  updatedAt: Date
  workspaceId: string
}

export type InitiativeDetail = InitiativeView & {
  descriptionHash: string
  latestUpdate: InitiativeUpdateView | null
  projects: InitiativeProjectLink[]
}

const closedProjectList = sql.join(
  closedProjectStatuses.map((status) => sql`${status}`),
  sql`, `,
)

async function projectCountsByInitiative(db: AppDatabase, workspaceId: string) {
  const rows = await db
    .select({
      activeProjectCount:
        sql<number>`cast(coalesce(sum(case when ${project.status} in (${closedProjectList}) then 0 else 1 end), 0) as integer)`
          .mapWith(Number)
          .as("activeProjectCount"),
      initiativeId: initiativeProject.initiativeId,
      totalProjectCount: sql<number>`cast(count(${project.id}) as integer)`
        .mapWith(Number)
        .as("totalProjectCount"),
    })
    .from(initiativeProject)
    .innerJoin(project, eq(project.id, initiativeProject.projectId))
    .innerJoin(
      initiative,
      and(
        eq(initiative.id, initiativeProject.initiativeId),
        eq(initiative.workspaceId, workspaceId),
      ),
    )
    .where(and(eq(project.workspaceId, workspaceId), isNull(project.deletedAt)))
    .groupBy(initiativeProject.initiativeId)
  return new Map(
    rows.map((row) => [
      row.initiativeId,
      {
        activeProjectCount: row.activeProjectCount,
        totalProjectCount: row.totalProjectCount,
      },
    ]),
  )
}

async function listInitiativeViews(
  db: AppDatabase,
  actor: WorkspaceActor,
  initiativeId?: string,
  now: Date = new Date(),
) {
  const conditions = [eq(initiative.workspaceId, actor.workspaceId)]
  if (initiativeId) conditions.push(eq(initiative.id, initiativeId))
  const rows = await db
    .select({
      createdAt: initiative.createdAt,
      description: initiative.description,
      health: initiative.health,
      id: initiative.id,
      lastUpdateAt: initiative.lastUpdateAt,
      name: initiative.name,
      ownerEmail: user.email,
      ownerName: user.name,
      ownerKind: user.kind,
      ownerImage: user.image,
      ownerUserId: initiative.ownerUserId,
      priority: initiative.priority,
      status: initiative.status,
      targetDate: initiative.targetDate,
      updatedAt: initiative.updatedAt,
      workspaceId: initiative.workspaceId,
    })
    .from(initiative)
    .leftJoin(user, eq(user.id, initiative.ownerUserId))
    .where(and(...conditions))
    .orderBy(
      desc(initiative.updatedAt),
      asc(initiativePriorityRank),
      asc(initiative.name),
    )
  const counts = await projectCountsByInitiative(db, actor.workspaceId)
  return rows.map((row) => ({
    ...row,
    activeProjectCount: counts.get(row.id)?.activeProjectCount ?? 0,
    healthState: healthState(row, now),
    totalProjectCount: counts.get(row.id)?.totalProjectCount ?? 0,
  }))
}

async function listLinkedProjects(
  db: AppDatabase,
  actor: WorkspaceActor,
  initiativeId: string,
): Promise<InitiativeProjectLink[]> {
  return db
    .select({
      archivedAt: project.archivedAt,
      id: project.id,
      name: project.name,
      status: project.status,
    })
    .from(initiativeProject)
    .innerJoin(
      project,
      and(
        isNull(project.deletedAt),
        eq(project.id, initiativeProject.projectId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    )
    .where(eq(initiativeProject.initiativeId, initiativeId))
    .orderBy(asc(project.name), asc(projectPriorityRank))
}

async function loadLatestUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  initiativeId: string,
): Promise<InitiativeUpdateView | null> {
  const [row] = await db
    .select(updateView)
    .from(initiativeUpdate)
    .leftJoin(user, eq(user.id, initiativeUpdate.authorUserId))
    .where(
      and(
        eq(initiativeUpdate.initiativeId, initiativeId),
        eq(initiativeUpdate.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(
      desc(initiativeUpdate.createdAt),
      sql`${initiativeUpdate}.rowid desc`,
    )
    .limit(1)
  return row ? toUpdateView(row) : null
}

async function getInitiativeDetail(
  db: AppDatabase,
  actor: WorkspaceActor,
  initiativeId: string,
): Promise<InitiativeDetail> {
  const [row] = await listInitiativeViews(db, actor, initiativeId)
  if (!row) throw new NotFoundError("errors.initiative.notFound")
  const [latestUpdate, projects] = await Promise.all([
    loadLatestUpdate(db, actor, row.id),
    listLinkedProjects(db, actor, row.id),
  ])
  return {
    ...row,
    descriptionHash: await contentHash(row.description),
    latestUpdate,
    projects,
  }
}

/**
 * Creates an initiative in the actor's workspace. Any writer (member, admin,
 * owner) may create one (BR-PAR-010). Owner defaults to the creator
 * (BR-PAR-002). Health is not accepted (BR-PAR-006).
 */
export async function createInitiative(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    health?: string
    name: string
    now?: Date
    ownerUserId?: string | null
    priority?: string
    status?: string
    targetDate?: string | null
  },
): Promise<InitiativeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  assertHealthAbsent(input.health)
  const name = normalizeInitiativeName(input.name)
  const description = normalizeInitiativeDescription(input.description ?? "")
  const status = parseStatus(input.status)
  const priority =
    input.priority === undefined ? "none" : parsePriority(input.priority)
  const targetDate = parseTargetDate(input.targetDate)
  const ownerUserId =
    input.ownerUserId === undefined ? actor.userId : input.ownerUserId
  if (ownerUserId) {
    await assertInitiativeOwnerInWorkspace(db, actor.workspaceId, ownerUserId)
  }
  const now = input.now ?? new Date()
  const id = generateId()
  const landed = and(
    eq(initiative.id, id),
    eq(initiative.workspaceId, actor.workspaceId),
  ) as SQL
  await runAtomic(db, [
    db.insert(initiative).values({
      createdAt: now,
      description,
      id,
      name,
      ownerUserId,
      priority,
      status,
      targetDate,
      updatedAt: now,
      workspaceId: actor.workspaceId,
    }),
    activityWhen(
      db,
      {
        actor,
        now,
        target: { id, type: initiativeTargetType },
        type: "initiative.created",
      },
      initiative,
      landed,
    ),
  ])
  return getInitiativeDetail(db, actor, id)
}

/** Edits fields of one initiative. Health stays read-only (BR-PAR-006). */
export async function updateInitiative(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    expectedDescriptionHash?: string
    health?: string
    initiativeId: string
    name?: string
    now?: Date
    ownerUserId?: string | null
    priority?: string
    status?: string
    targetDate?: string | null
  },
): Promise<InitiativeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  assertHealthAbsent(input.health)
  const current = await db.query.initiative.findFirst({
    where: and(
      eq(initiative.id, input.initiativeId),
      eq(initiative.workspaceId, actor.workspaceId),
    ),
  })
  if (!current) throw new NotFoundError("errors.initiative.notFound")
  if (
    input.description !== undefined &&
    input.expectedDescriptionHash !== undefined &&
    (await contentHash(current.description)) !== input.expectedDescriptionHash
  ) {
    throw new ConflictError("errors.common.staleContent")
  }
  const updates: Partial<typeof initiative.$inferInsert> = {}
  if (input.name !== undefined) {
    const value = normalizeInitiativeName(input.name)
    if (value !== current.name) updates.name = value
  }
  if (input.description !== undefined) {
    const value = normalizeInitiativeDescription(input.description)
    if (value !== current.description) updates.description = value
  }
  if (input.status !== undefined) {
    const value = parseStatus(input.status)
    if (value !== current.status) updates.status = value
  }
  if (input.priority !== undefined) {
    const value = parsePriority(input.priority)
    if (value !== current.priority) updates.priority = value
  }
  if (input.targetDate !== undefined) {
    const value = parseTargetDate(input.targetDate)
    if (value !== current.targetDate) updates.targetDate = value
  }
  if (input.ownerUserId !== undefined) {
    if (input.ownerUserId) {
      await assertInitiativeOwnerInWorkspace(
        db,
        actor.workspaceId,
        input.ownerUserId,
      )
    }
    if (input.ownerUserId !== current.ownerUserId) {
      updates.ownerUserId = input.ownerUserId
    }
  }
  await writeInitiativeUpdate(
    db,
    actor,
    current,
    updates,
    input.now ?? new Date(),
    input.description === undefined ? undefined : input.expectedDescriptionHash,
  )
  return getInitiativeDetail(db, actor, current.id)
}

/** Claims every initiative event against the snapshot before writing once. */
async function writeInitiativeUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  current: typeof initiative.$inferSelect,
  updates: Partial<typeof initiative.$inferInsert>,
  now: Date,
  expectedDescriptionHash?: string,
) {
  if (Object.keys(updates).length === 0) return
  const set = { ...updates, updatedAt: now }
  // A save with a base also needs the description it read, even when the
  // text it sends is unchanged and only other fields are written.
  const here = and(
    eq(initiative.id, current.id),
    eq(initiative.workspaceId, actor.workspaceId),
    expectedDescriptionHash === undefined
      ? undefined
      : eq(initiative.description, current.description),
  )
  const updatedFields = [
    "name",
    "description",
    "status",
    "targetDate",
    "ownerUserId",
  ] as const
  const changedFields = updatedFields.filter(
    (field) => updates[field] !== undefined,
  )
  const nextPriority = updates.priority
  const observedValues: SQL[] = []
  for (const field of [
    ...changedFields,
    ...(nextPriority === undefined ? [] : (["priority"] as const)),
  ]) {
    switch (field) {
      case "name":
        observedValues.push(eq(initiative.name, current.name))
        break
      case "description":
        observedValues.push(eq(initiative.description, current.description))
        break
      case "status":
        observedValues.push(eq(initiative.status, current.status))
        break
      case "targetDate":
        observedValues.push(
          current.targetDate === null
            ? isNull(initiative.targetDate)
            : eq(initiative.targetDate, current.targetDate),
        )
        break
      case "ownerUserId":
        observedValues.push(
          current.ownerUserId === null
            ? isNull(initiative.ownerUserId)
            : eq(initiative.ownerUserId, current.ownerUserId),
        )
        break
      case "priority":
        observedValues.push(eq(initiative.priority, current.priority))
        break
    }
  }
  const updatedClaim =
    changedFields.length === 0
      ? null
      : claimEvent(
          db,
          {
            actor,
            now,
            payload: { fields: changedFields.join(",") },
            target: { id: current.id, type: initiativeTargetType },
            type: "initiative.updated",
          },
          initiative,
          and(here, ...observedValues) as SQL,
        )
  const priorityClaim =
    nextPriority === undefined
      ? null
      : claimEvent(
          db,
          {
            actor,
            now,
            payload: { from: current.priority, to: nextPriority },
            target: { id: current.id, type: initiativeTargetType },
            type: "initiative.priority_changed",
          },
          initiative,
          and(
            here,
            eq(initiative.priority, current.priority),
            updatedClaim?.claimed,
          ) as SQL,
        )
  const claims = [updatedClaim, priorityClaim].filter(
    (claim): claim is NonNullable<typeof claim> => claim !== null,
  )
  const notificationClaims = priorityClaim ? [priorityClaim] : []
  const wrote = db
    .update(initiative)
    .set(set)
    .where(
      and(
        here,
        ...observedValues,
        updatedClaim?.claimed,
        priorityClaim?.claimed,
      ),
    )
    .returning({ id: initiative.id })
  const statements: AtomicStatement[] = [
    ...claims.map((claim) => claim.insert),
    wrote,
    ...notificationClaims.flatMap((claim) => claim.notify),
  ]
  const results = await runAtomic(db, statements)
  const updated = results[claims.length] as Array<{ id: string }>
  if (updated.length !== 1) {
    if (expectedDescriptionHash !== undefined) {
      const latest = await loadInitiativeInWorkspace(db, actor, current.id)
      if ((await contentHash(latest.description)) !== expectedDescriptionHash) {
        throw new ConflictError("errors.common.staleContent")
      }
    }
    throw new ConflictError()
  }
}

function projectStillHere(actor: WorkspaceActor, projectId: string) {
  return sql`exists (select 1 from ${project} as p where p.id = ${projectId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`
}

function projectNotLinked(projectId: string) {
  return sql`not exists (select 1 from ${initiativeProject} as ip where ip.projectId = ${projectId})`
}

/**
 * Links a project to an initiative. A project already in this initiative is
 * a no-op. A project in another initiative is refused (BR-PAR-005). Both
 * rows must belong to the actor's workspace.
 */
export async function linkInitiativeProject(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    initiativeId: string
    now?: Date
    projectId: string
  },
): Promise<InitiativeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadInitiativeInWorkspace(db, actor, input.initiativeId)
  const linked = await loadProjectInWorkspace(db, actor, input.projectId)
  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { projectId: linked.id },
      target: { id: current.id, type: initiativeTargetType },
      type: "initiative.project_linked",
    },
    initiative,
    and(
      eq(initiative.id, current.id),
      eq(initiative.workspaceId, actor.workspaceId),
      projectStillHere(actor, linked.id),
      projectNotLinked(linked.id),
    ) as SQL,
  )
  let inserted: { initiativeId: string }[]
  try {
    const [, rows] = await runAtomic(db, [
      claim.insert,
      insertWhen(
        db,
        initiativeProject,
        { initiativeId: current.id, projectId: linked.id },
        initiative,
        and(eq(initiative.id, current.id), claim.claimed) as SQL,
      ).returning({ initiativeId: initiativeProject.initiativeId }),
    ])
    inserted = rows
  } catch (error) {
    if (isUniqueViolation(error, "initiative_project")) {
      throw new ValidationError("errors.initiative.projectAlreadyLinked")
    }
    throw error
  }
  if (inserted.length !== 1) {
    const existing = await db.query.initiativeProject.findFirst({
      where: eq(initiativeProject.projectId, linked.id),
    })
    if (existing?.initiativeId === current.id) {
      return getInitiativeDetail(db, actor, current.id)
    }
    if (existing) {
      throw new ValidationError("errors.initiative.projectAlreadyLinked")
    }
    await loadInitiativeInWorkspace(db, actor, current.id)
    await loadProjectInWorkspace(db, actor, linked.id)
    throw new ConflictError()
  }
  return getInitiativeDetail(db, actor, current.id)
}

/** Removes the project from this initiative. A missing link is not found. */
export async function unlinkInitiativeProject(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    initiativeId: string
    now?: Date
    projectId: string
  },
): Promise<InitiativeDetail> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadInitiativeInWorkspace(db, actor, input.initiativeId)
  await loadProjectInWorkspace(db, actor, input.projectId)
  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { projectId: input.projectId },
      target: { id: current.id, type: initiativeTargetType },
      type: "initiative.project_unlinked",
    },
    initiativeProject,
    and(
      eq(initiativeProject.initiativeId, current.id),
      eq(initiativeProject.projectId, input.projectId),
      projectStillHere(actor, input.projectId),
      sql`exists (select 1 from ${initiative} as i where i.id = ${current.id} and i.workspaceId = ${actor.workspaceId})`,
    ) as SQL,
  )
  const [, deleted] = await runAtomic(db, [
    claim.insert,
    db
      .delete(initiativeProject)
      .where(
        and(
          eq(initiativeProject.initiativeId, current.id),
          eq(initiativeProject.projectId, input.projectId),
          claim.claimed,
        ),
      )
      .returning({ projectId: initiativeProject.projectId }),
  ])
  if (deleted.length !== 1) {
    await assertProjectLive(db, actor, input.projectId)
    await loadInitiativeInWorkspace(db, actor, current.id)
    throw new NotFoundError("errors.initiative.projectNotLinked")
  }
  return getInitiativeDetail(db, actor, current.id)
}

/**
 * Posts one update and copies `health` / `lastUpdateAt` in the same batch as
 * the `initiative.update_posted` event. The claim fans out to the owner
 * (BR-PAR-007). The first update may only be posted by the owner. Later
 * updates are open to any writer. Completed initiatives take none
 * (BR-PAR-006). Append-only.
 */
export async function postInitiativeUpdate(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    body: string
    health: string
    initiativeId: string
    now?: Date
  },
): Promise<InitiativeUpdateView> {
  const actor = assertWorkspaceWrite(input.actor)
  const health = parseHealth(input.health)
  const body = normalizeBody(input.body)
  const current = await loadInitiativeInWorkspace(db, actor, input.initiativeId)
  if (isClosedInitiativeStatus(current.status)) {
    throw new ValidationError("errors.initiativeUpdate.closed")
  }
  if (current.lastUpdateAt === null && current.ownerUserId !== actor.userId) {
    throw new ValidationError("errors.initiativeUpdate.ownerFirst")
  }
  const now = input.now ?? new Date()
  const id = generateId()
  const open = and(
    eq(initiative.id, current.id),
    eq(initiative.workspaceId, actor.workspaceId),
    notInArray(initiative.status, [...closedInitiativeStatuses]),
    or(
      isNotNull(initiative.lastUpdateAt),
      eq(initiative.ownerUserId, actor.userId),
    ),
  ) as SQL
  const claim = claimEvent(
    db,
    {
      actor,
      now,
      payload: { health, updateId: id },
      target: { id: current.id, type: initiativeTargetType },
      type: "initiative.update_posted",
    },
    initiative,
    open,
  )
  const [, inserted] = await runAtomic(db, [
    claim.insert,
    insertWhen(
      db,
      initiativeUpdate,
      {
        authorUserId: actor.userId,
        body,
        createdAt: now,
        health,
        id,
        initiativeId: current.id,
        workspaceId: actor.workspaceId,
      },
      initiative,
      and(eq(initiative.id, current.id), claim.claimed) as SQL,
    ).returning({ id: initiativeUpdate.id }),
    db
      .update(initiative)
      .set({
        health,
        lastUpdateAt: now,
        updatedAt: sql`max(${initiative.updatedAt}, ${now.getTime()})`,
      })
      .where(
        and(
          eq(initiative.id, current.id),
          claim.claimed,
          or(
            isNull(initiative.lastUpdateAt),
            lte(initiative.lastUpdateAt, now),
          ),
        ),
      ),
    ...claim.notify,
  ])
  if (inserted.length !== 1) {
    const fresh = await loadInitiativeInWorkspace(db, actor, current.id)
    if (isClosedInitiativeStatus(fresh.status)) {
      throw new ValidationError("errors.initiativeUpdate.closed")
    }
    if (fresh.lastUpdateAt === null && fresh.ownerUserId !== actor.userId) {
      throw new ValidationError("errors.initiativeUpdate.ownerFirst")
    }
    throw new ConflictError()
  }
  const [row] = await db
    .select(updateView)
    .from(initiativeUpdate)
    .leftJoin(user, eq(user.id, initiativeUpdate.authorUserId))
    .where(eq(initiativeUpdate.id, id))
  if (!row) throw new NotFoundError("errors.initiativeUpdate.notFound")
  return toUpdateView(row)
}

/** Updates of one initiative, newest first. `limit` clamps to `[1, initiativeUpdateListMax]`. */
export async function listInitiativeUpdates(
  db: AppDatabase,
  input: { actor: WorkspaceActor; initiativeId: string; limit?: number },
): Promise<InitiativeUpdateView[]> {
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? initiativeUpdateListMax)),
    initiativeUpdateListMax,
  )
  const rows = await db
    .select(updateView)
    .from(initiativeUpdate)
    .leftJoin(user, eq(user.id, initiativeUpdate.authorUserId))
    .where(
      and(
        eq(initiativeUpdate.initiativeId, input.initiativeId),
        eq(initiativeUpdate.workspaceId, input.actor.workspaceId),
      ),
    )
    .orderBy(
      desc(initiativeUpdate.createdAt),
      sql`${initiativeUpdate}.rowid desc`,
    )
    .limit(limit)
  return rows.map(toUpdateView)
}

export async function listInitiatives(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<InitiativeView[]> {
  return listInitiativeViews(db, actor)
}

export async function getInitiative(
  db: AppDatabase,
  input: { actor: WorkspaceActor; initiativeId: string },
): Promise<InitiativeDetail> {
  return getInitiativeDetail(db, input.actor, input.initiativeId)
}
