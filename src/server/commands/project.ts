import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm"
import { type IssuePriority, isIssuePriority } from "@/lib/issue-fields"
import {
  defaultProjectStatus,
  healthState,
  isProjectPlanningDate,
  isProjectStatus,
  type ProjectStatus,
} from "@/lib/project-fields"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  initiative,
  initiativeProject,
  issue,
  project,
  projectUpdate,
  team,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { type AtomicStatement, runAtomic } from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  activityWhen,
  assertIssueNotDeleted,
  claimEvent,
  listIssues,
  writeIssueProperty,
} from "./issue"
import { assertProjectLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

/** Activity events about a project (`issueId` null). */
const projectTargetType = "project"

/** Urgent first. Secondary to `updatedAt` on the project list. */
const projectPriorityRank = sql<number>`case ${project.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`

export function normalizeProjectName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.project.nameRequired")
  if (name.length > 80) throw new ValidationError("errors.common.nameTooLong")
  return name
}

export function normalizeProjectDescription(value: string) {
  const description = value.trim()
  if (description.length > 20_000) {
    throw new ValidationError("errors.project.descriptionTooLong")
  }
  return description
}

function parseStatus(value: string | undefined): ProjectStatus {
  if (value === undefined) return defaultProjectStatus
  if (!isProjectStatus(value)) {
    throw new ValidationError("errors.project.statusInvalid")
  }
  return value
}

/**
 * `health` is a copy of the latest project update (`postProjectUpdate`);
 * a caller that tries to set it directly is refused, not silently ignored.
 */
function assertHealthAbsent(value: string | undefined) {
  if (value !== undefined) {
    throw new ValidationError("errors.project.healthReadOnly")
  }
}

function parseTargetDate(
  value: string | null | undefined,
  now: Date,
): string | null {
  if (value === undefined || value === null) return null
  if (!isProjectPlanningDate(value, now)) {
    throw new ValidationError("errors.project.targetDateInvalid")
  }
  return value
}

function parseStartDate(
  value: string | null | undefined,
  now: Date,
): string | null {
  if (value === undefined || value === null) return null
  if (!isProjectPlanningDate(value, now)) {
    throw new ValidationError("errors.project.startDateInvalid")
  }
  return value
}

function parsePriority(value: string): IssuePriority {
  if (!isIssuePriority(value)) {
    throw new ValidationError("errors.project.priorityInvalid")
  }
  return value
}

/** Both dates optional. When both exist, start is on or before the target. */
function assertStartOnOrBeforeTarget(
  startDate: string | null,
  targetDate: string | null,
) {
  if (startDate && targetDate && startDate > targetDate) {
    throw new ValidationError("errors.project.startDateAfterTarget")
  }
}

async function assertLeadInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  leadUserId: string,
) {
  const membership = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, workspaceId),
      eq(workspaceMembership.userId, leadUserId),
    ),
  })
  if (!membership) throw new ValidationError("errors.project.leadNotMember")
}

async function assertTeamInWorkspace(
  db: AppDatabase,
  workspaceId: string,
  primaryTeamId: string,
) {
  const row = await db.query.team.findFirst({
    where: and(eq(team.id, primaryTeamId), eq(team.workspaceId, workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.team.notFound")
}

// Exported for the collaborative description commands, which scope the
// target to the actor's workspace the same way (`collab-description-target`).
export async function loadProjectInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
) {
  const row = await db.query.project.findFirst({
    where: and(
      eq(project.id, projectId),
      eq(project.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.project.notFound")
  return row
}

async function loadIssueInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  issueId: string,
) {
  const row = await db.query.issue.findFirst({
    where: and(eq(issue.id, issueId), eq(issue.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.issue.notFound")
  return row
}

async function issueCountsByProject(db: AppDatabase, workspaceId: string) {
  const rows = await db
    .select({
      completedIssues:
        sql<number>`cast(coalesce(sum(case when ${issue.status} = 'done' then 1 else 0 end), 0) as integer)`
          .mapWith(Number)
          .as("completedIssues"),
      projectId: issue.projectId,
      totalIssues: sql<number>`cast(count(${issue.id}) as integer)`
        .mapWith(Number)
        .as("totalIssues"),
    })
    .from(issue)
    // Trashed issues leave the counts: the trash is the only read where
    // they show (archived issues keep counting — usually done work).
    .where(and(eq(issue.workspaceId, workspaceId), isNull(issue.deletedAt)))
    .groupBy(issue.projectId)
  return new Map(
    rows.flatMap((row) =>
      row.projectId
        ? [
            [
              row.projectId,
              {
                completedIssues: row.completedIssues,
                totalIssues: row.totalIssues,
              },
            ] as const,
          ]
        : [],
    ),
  )
}

async function listProjectViews(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId?: string,
  now: Date = new Date(),
  options: { includeArchived?: boolean; deleted?: boolean } = {},
) {
  const conditions = [eq(project.workspaceId, actor.workspaceId)]
  if (projectId) conditions.push(eq(project.id, projectId))
  else {
    conditions.push(
      options.deleted
        ? isNotNull(project.deletedAt)
        : isNull(project.deletedAt),
    )
    if (!options.deleted && !options.includeArchived)
      conditions.push(isNull(project.archivedAt))
  }
  const rows = await db
    .select({
      archivedAt: project.archivedAt,
      deletedAt: project.deletedAt,
      deletedByUserId: project.deletedByUserId,
      createdAt: project.createdAt,
      description: project.description,
      health: project.health,
      id: project.id,
      initiativeId: initiative.id,
      initiativeName: initiative.name,
      lastUpdateAt: project.lastUpdateAt,
      leadEmail: user.email,
      leadName: user.name,
      leadKind: user.kind,
      leadImage: user.image,
      leadUserId: project.leadUserId,
      name: project.name,
      primaryTeamId: project.primaryTeamId,
      primaryTeamKey: team.key,
      primaryTeamName: team.name,
      priority: project.priority,
      startDate: project.startDate,
      status: project.status,
      targetDate: project.targetDate,
      updatedAt: project.updatedAt,
      workspaceId: project.workspaceId,
    })
    .from(project)
    .leftJoin(user, eq(user.id, project.leadUserId))
    .leftJoin(team, eq(team.id, project.primaryTeamId))
    // `projectId` is unique, so a project has at most one initiative.
    // Same workspace only: a link into another workspace does not name it.
    .leftJoin(initiativeProject, eq(initiativeProject.projectId, project.id))
    .leftJoin(
      initiative,
      and(
        eq(initiative.id, initiativeProject.initiativeId),
        eq(initiative.workspaceId, project.workspaceId),
      ),
    )
    .where(and(...conditions))
    .orderBy(
      desc(project.updatedAt),
      asc(projectPriorityRank),
      asc(project.name),
    )
  const counts = await issueCountsByProject(db, actor.workspaceId)
  return rows.map((row) => ({
    ...row,
    completedIssues: counts.get(row.id)?.completedIssues ?? 0,
    // Derived here, once per read: the stored `health` alone does not say
    // whether it is still current (`src/lib/project-fields`).
    healthState: healthState(row, now),
    totalIssues: counts.get(row.id)?.totalIssues ?? 0,
    liveIssueCount: counts.get(row.id)?.totalIssues ?? 0,
  }))
}

export type ProjectLatestUpdate = {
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
}

/** The newest update of the project with its author, or null before the first. */
async function loadLatestUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
): Promise<ProjectLatestUpdate | null> {
  const [row] = await db
    .select({
      authorId: user.id,
      authorImage: user.image,
      authorKind: user.kind,
      authorName: user.name,
      body: projectUpdate.body,
      createdAt: projectUpdate.createdAt,
      health: projectUpdate.health,
      id: projectUpdate.id,
    })
    .from(projectUpdate)
    .leftJoin(user, eq(user.id, projectUpdate.authorUserId))
    .where(
      and(
        eq(projectUpdate.projectId, projectId),
        eq(projectUpdate.workspaceId, actor.workspaceId),
      ),
    )
    .orderBy(desc(projectUpdate.createdAt), sql`${projectUpdate}.rowid desc`)
    .limit(1)
  if (!row) return null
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

async function getProjectView(
  db: AppDatabase,
  actor: WorkspaceActor,
  projectId: string,
) {
  const [row] = await listProjectViews(db, actor, projectId)
  if (!row) throw new NotFoundError("errors.project.notFound")
  return {
    ...row,
    descriptionHash: await contentHash(row.description),
    latestUpdate: await loadLatestUpdate(db, actor, row.id),
  }
}

export async function createProject(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    health?: string
    leadUserId?: string | null
    name: string
    now?: Date
    primaryTeamId?: string | null
    priority?: string
    startDate?: string | null
    status?: string
    targetDate?: string | null
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  assertHealthAbsent(input.health)
  const now = input.now ?? new Date()
  const name = normalizeProjectName(input.name)
  const description = normalizeProjectDescription(input.description ?? "")
  const status = parseStatus(input.status)
  const priority =
    input.priority === undefined ? "none" : parsePriority(input.priority)
  const startDate = parseStartDate(input.startDate, now)
  const targetDate = parseTargetDate(input.targetDate, now)
  assertStartOnOrBeforeTarget(startDate, targetDate)
  const leadUserId = input.leadUserId ?? null
  const primaryTeamId = input.primaryTeamId ?? null
  if (leadUserId) {
    await assertLeadInWorkspace(db, actor.workspaceId, leadUserId)
  }
  if (primaryTeamId) {
    await assertTeamInWorkspace(db, actor.workspaceId, primaryTeamId)
  }

  const id = generateId()
  // One batch: the project row and `project.created` land together, or the
  // insert rolls back when the event cannot be written.
  const landed = and(
    eq(project.id, id),
    eq(project.workspaceId, actor.workspaceId),
  ) as SQL
  await runAtomic(db, [
    db.insert(project).values({
      createdAt: now,
      description,
      id,
      leadUserId,
      name,
      primaryTeamId,
      priority,
      startDate,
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
        target: { id, type: projectTargetType },
        type: "project.created",
      },
      project,
      landed,
    ),
  ])
  return getProjectView(db, actor, id)
}

export async function updateProject(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    expectedDescriptionHash?: string
    health?: string
    leadUserId?: string | null
    name?: string
    now?: Date
    primaryTeamId?: string | null
    priority?: string
    projectId: string
    startDate?: string | null
    status?: string
    targetDate?: string | null
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  assertHealthAbsent(input.health)
  const now = input.now ?? new Date()
  const current = await assertProjectLive(db, actor, input.projectId)
  if (
    input.description !== undefined &&
    input.expectedDescriptionHash !== undefined &&
    (await contentHash(current.description)) !== input.expectedDescriptionHash
  ) {
    throw new ConflictError("errors.common.staleContent")
  }
  const updates: Partial<typeof project.$inferInsert> = {}

  if (input.name !== undefined) {
    const value = normalizeProjectName(input.name)
    if (value !== current.name) updates.name = value
  }
  if (input.description !== undefined) {
    const value = normalizeProjectDescription(input.description)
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
  let nextStart = current.startDate
  let nextTarget = current.targetDate
  if (input.startDate !== undefined) {
    nextStart = parseStartDate(input.startDate, now)
    if (nextStart !== current.startDate) updates.startDate = nextStart
  }
  if (input.targetDate !== undefined) {
    nextTarget = parseTargetDate(input.targetDate, now)
    if (nextTarget !== current.targetDate) updates.targetDate = nextTarget
  }
  if (input.startDate !== undefined || input.targetDate !== undefined) {
    assertStartOnOrBeforeTarget(nextStart, nextTarget)
  }
  if (input.leadUserId !== undefined) {
    if (input.leadUserId) {
      await assertLeadInWorkspace(db, actor.workspaceId, input.leadUserId)
    }
    if (input.leadUserId !== current.leadUserId) {
      updates.leadUserId = input.leadUserId
    }
  }
  if (input.primaryTeamId !== undefined) {
    if (input.primaryTeamId) {
      await assertTeamInWorkspace(db, actor.workspaceId, input.primaryTeamId)
    }
    if (input.primaryTeamId !== current.primaryTeamId) {
      updates.primaryTeamId = input.primaryTeamId
    }
  }

  await writeProjectUpdate(
    db,
    actor,
    current,
    updates,
    now,
    input.description === undefined ? undefined : input.expectedDescriptionHash,
  )
  return getProjectView(db, actor, current.id)
}

/**
 * `start <= target` for the dates this write stores. A date left out of the
 * set is the live column, so a concurrent edit of the other date that would
 * invert the pair matches nothing. YYYY-MM-DD compares as text. Null on
 * either side stays allowed. Undefined when this write does not touch a date.
 */
function datesStayOrdered(
  updates: Partial<typeof project.$inferInsert>,
): SQL | undefined {
  if (updates.startDate === undefined && updates.targetDate === undefined) {
    return undefined
  }
  const start = () => boundDate(updates.startDate, sql`${project.startDate}`)
  const target = () => boundDate(updates.targetDate, sql`${project.targetDate}`)
  return sql`(${start()} is null or ${target()} is null or ${start()} <= ${target()})`
}

function boundDate(value: string | null | undefined, column: SQL): SQL {
  if (value === undefined) return column
  if (value === null) return sql`null`
  return sql`${value}`
}

/**
 * Claims the field-specific priority/start-date events and one field-name-
 * only `project.updated` event for the other editable fields. `project.updated`
 * is feed-only; only the two field-specific claims fan out to the inbox. Every
 * claim observes the changed snapshot and the write waits on all claims, so a
 * lost race writes neither columns nor trail. A start-date claim also waits on
 * the priority claim. A write that stores a date repeats the order predicate
 * on each claim and the update, so a concurrent edit of the other date drops
 * the row and trail together.
 */
async function writeProjectUpdate(
  db: AppDatabase,
  actor: WorkspaceActor,
  current: typeof project.$inferSelect,
  updates: Partial<typeof project.$inferInsert>,
  now: Date,
  expectedDescriptionHash?: string,
) {
  if (Object.keys(updates).length === 0) return
  const set = { ...updates, updatedAt: now }
  // A save with a base also needs the description it read, even when the
  // text it sends is unchanged and only other fields are written.
  const here = and(
    eq(project.id, current.id),
    eq(project.workspaceId, actor.workspaceId),
    expectedDescriptionHash === undefined
      ? undefined
      : eq(project.description, current.description),
  )
  const nextPriority = updates.priority
  const startChanged = updates.startDate !== undefined
  const ordered = datesStayOrdered(updates)
  const projectUpdatedFields = [
    "name",
    "description",
    "status",
    "targetDate",
    "leadUserId",
    "primaryTeamId",
  ] as const
  const changedProjectFields = projectUpdatedFields.filter(
    (field) => updates[field] !== undefined,
  )
  const observedValues: SQL[] = []
  for (const field of [
    ...changedProjectFields,
    ...(nextPriority === undefined ? [] : (["priority"] as const)),
    ...(startChanged ? (["startDate"] as const) : []),
  ]) {
    switch (field) {
      case "name":
        observedValues.push(eq(project.name, current.name))
        break
      case "description":
        observedValues.push(eq(project.description, current.description))
        break
      case "status":
        observedValues.push(eq(project.status, current.status))
        break
      case "targetDate":
        observedValues.push(
          current.targetDate === null
            ? isNull(project.targetDate)
            : eq(project.targetDate, current.targetDate),
        )
        break
      case "leadUserId":
        observedValues.push(
          current.leadUserId === null
            ? isNull(project.leadUserId)
            : eq(project.leadUserId, current.leadUserId),
        )
        break
      case "primaryTeamId":
        observedValues.push(
          current.primaryTeamId === null
            ? isNull(project.primaryTeamId)
            : eq(project.primaryTeamId, current.primaryTeamId),
        )
        break
      case "priority":
        observedValues.push(eq(project.priority, current.priority))
        break
      case "startDate":
        observedValues.push(
          current.startDate === null
            ? isNull(project.startDate)
            : eq(project.startDate, current.startDate),
        )
        break
    }
  }
  const projectUpdatedClaim =
    changedProjectFields.length > 0
      ? claimEvent(
          db,
          {
            actor,
            now,
            payload: { fields: changedProjectFields.join(",") },
            target: { id: current.id, type: projectTargetType },
            type: "project.updated",
          },
          project,
          and(here, ...observedValues, ordered) as SQL,
        )
      : null
  const observedStart =
    current.startDate === null
      ? isNull(project.startDate)
      : eq(project.startDate, current.startDate)
  const priorityClaim =
    nextPriority === undefined
      ? null
      : claimEvent(
          db,
          {
            actor,
            now,
            payload: { from: current.priority, to: nextPriority },
            target: { id: current.id, type: projectTargetType },
            type: "project.priority_changed",
          },
          project,
          and(
            here,
            eq(project.priority, current.priority),
            projectUpdatedClaim?.claimed,
            startChanged ? observedStart : undefined,
            ordered,
          ) as SQL,
        )
  const startClaim = startChanged
    ? claimEvent(
        db,
        {
          actor,
          now,
          payload: {
            from: current.startDate ?? "",
            to: updates.startDate ?? "",
          },
          target: { id: current.id, type: projectTargetType },
          type: "project.start_date_changed",
        },
        project,
        and(
          here,
          observedStart,
          projectUpdatedClaim?.claimed,
          priorityClaim ? priorityClaim.claimed : undefined,
          ordered,
        ) as SQL,
      )
    : null
  const wrote = db
    .update(project)
    .set(set)
    .where(
      and(
        here,
        projectUpdatedClaim?.claimed,
        priorityClaim?.claimed,
        startClaim?.claimed,
        ordered,
      ),
    )
    .returning({ id: project.id })
  const claims = [projectUpdatedClaim, priorityClaim, startClaim].filter(
    (claim): claim is NonNullable<typeof claim> => claim !== null,
  )
  const notificationClaims = [priorityClaim, startClaim].filter(
    (claim): claim is NonNullable<typeof claim> => claim !== null,
  )
  const statements: AtomicStatement[] = [
    ...claims.map((claim) => claim.insert),
    wrote,
    ...notificationClaims.flatMap((claim) => claim.notify),
  ]
  const results = await runAtomic(db, statements)
  const updated = results[claims.length] as Array<{ id: string }>
  if (updated.length !== 1) {
    await assertProjectLive(db, actor, current.id)
    if (expectedDescriptionHash !== undefined) {
      const latest = await loadProjectInWorkspace(db, actor, current.id)
      if ((await contentHash(latest.description)) !== expectedDescriptionHash) {
        throw new ConflictError("errors.common.staleContent")
      }
    }
    throw new ConflictError()
  }
}

export async function listProjects(
  db: AppDatabase,
  actor: WorkspaceActor,
  options: { includeArchived?: boolean; deleted?: boolean } = {},
) {
  return listProjectViews(db, actor, undefined, new Date(), options)
}

export async function getProject(
  db: AppDatabase,
  input: { actor: WorkspaceActor; projectId: string },
) {
  return getProjectView(db, input.actor, input.projectId)
}

export async function listProjectIssues(
  db: AppDatabase,
  input: { actor: WorkspaceActor; projectId: string },
) {
  await loadProjectInWorkspace(db, input.actor, input.projectId)
  return listIssues(db, input.actor, { project: [input.projectId] })
}

/**
 * Links or unlinks the project through `writeIssueProperty`: the event
 * claims the observed link, the write is conditioned on it and on the
 * project still being in the workspace, and everything (link, event, inbox
 * fan-out) lands in one batch or not at all.
 */
export async function setIssueProject(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    now?: Date
    projectId: string | null
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  const assertProject = async () => {
    if (input.projectId) await assertProjectLive(db, actor, input.projectId)
  }
  await assertProject()
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "projectId",
    format: (value) => value ?? "",
    guard: input.projectId
      ? sql`exists (select 1 from ${project} as p where p.id = ${input.projectId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`
      : undefined,
    now: input.now,
    recheck: assertProject,
    type: "issue.project_changed",
    value: input.projectId,
  })
  return { id: current.id, projectId: written.projectId }
}

export {
  archiveProject,
  restoreProject,
  trashProject,
  unarchiveProject,
} from "./project-lifecycle"
