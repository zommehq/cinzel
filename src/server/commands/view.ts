import { and, asc, eq, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm"
import {
  type IssueQuery,
  isViewVisibility,
  parseViewQuery,
  serializeViewQuery,
  userViewsMax,
  type ViewVisibility,
  viewDescriptionMax,
  viewNameMax,
  workspaceViewsMax,
} from "@/lib/issue-query"
import {
  canAdministerWorkspace,
  canWriteWorkspace,
  type WorkspaceRole,
  workspaceRoles,
} from "@/lib/roles"
import { generateId } from "@/server/db/id"
import {
  favorite,
  team,
  user,
  view,
  workspace,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { addFavorite, removeFavorite } from "./favorite"
import { type ActivityInput, activityWhen, claimEvent } from "./issue"
import type { AppDatabase } from "./types"
import { viewVisibleTo } from "./view-visibility"

function normalizeName(value: string) {
  const name = value.trim()
  if (!name) throw new ValidationError("errors.view.nameRequired")
  if (name.length > viewNameMax) {
    throw new ValidationError("errors.view.nameTooLong")
  }
  return name
}

function normalizeDescription(value: string) {
  const description = value.trim()
  if (description.length > viewDescriptionMax) {
    throw new ValidationError("errors.view.descriptionTooLong")
  }
  return description
}

function parseVisibility(value: string): ViewVisibility {
  if (!isViewVisibility(value)) {
    throw new ValidationError("errors.view.visibilityInvalid")
  }
  return value
}

function parseQuery(value: unknown) {
  const query = serializeViewQuery(value)
  if (query === null) throw new ValidationError("errors.view.queryInvalid")
  return query
}

/**
 * The team behind a `team` view, resolved inside the workspace; `personal`
 * and `workspace` views carry no team whatever the input says.
 */
async function resolveTeam(
  db: AppDatabase,
  actor: WorkspaceActor,
  visibility: ViewVisibility,
  teamId: string | null | undefined,
) {
  if (visibility !== "team") return null
  if (!teamId) throw new NotFoundError("errors.team.notFound")
  const row = await db.query.team.findFirst({
    columns: { id: true },
    where: and(eq(team.id, teamId), eq(team.workspaceId, actor.workspaceId)),
  })
  if (!row) throw new NotFoundError("errors.team.notFound")
  return row.id
}

export type SavedView = {
  createdAt: Date
  description: string
  favorite: boolean
  id: string
  name: string
  owner: {
    id: string
    image?: string | null
    kind?: string | null
    name: string
  } | null
  query: IssueQuery
  teamId: string | null
  updatedAt: Date
  visibility: ViewVisibility
}

const viewColumns = {
  createdAt: view.createdAt,
  description: view.description,
  favorite: isNotNull(favorite.id).mapWith(Boolean),
  id: view.id,
  name: view.name,
  ownerId: view.ownerUserId,
  ownerName: user.name,
  ownerKind: user.kind,
  ownerImage: user.image,
  query: view.query,
  teamId: view.teamId,
  updatedAt: view.updatedAt,
  visibility: view.visibility,
}

function toSavedView(row: {
  createdAt: Date
  description: string
  favorite: boolean
  id: string
  name: string
  ownerId: string | null
  ownerName: string | null
  ownerKind: string | null
  ownerImage: string | null
  query: string
  teamId: string | null
  updatedAt: Date
  visibility: string
}): SavedView {
  return {
    createdAt: row.createdAt,
    description: row.description,
    favorite: row.favorite,
    id: row.id,
    name: row.name,
    owner: row.ownerId
      ? {
          id: row.ownerId,
          name: row.ownerName ?? "",
          kind: row.ownerKind,
          image: row.ownerImage,
        }
      : null,
    query: parseViewQuery(row.query),
    teamId: row.teamId,
    updatedAt: row.updatedAt,
    visibility: isViewVisibility(row.visibility) ? row.visibility : "personal",
  }
}

function selectVisible(db: AppDatabase, actor: WorkspaceActor) {
  return db
    .select(viewColumns)
    .from(view)
    .leftJoin(
      favorite,
      and(
        eq(favorite.kind, "view"),
        eq(favorite.targetId, view.id),
        eq(favorite.userId, actor.userId),
        eq(favorite.workspaceId, view.workspaceId),
      ),
    )
    .leftJoin(user, eq(user.id, view.ownerUserId))
}

/** Visible views of the workspace with the actor's favorite flag, by name. */
export async function listViews(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<SavedView[]> {
  const rows = await selectVisible(db, actor)
    .where(viewVisibleTo(actor))
    .orderBy(asc(sql`lower(${view.name})`), asc(view.createdAt))
  return rows.map(toSavedView)
}

/** One visible view; a foreign personal view (or another workspace's) is "not found". */
export async function getView(
  db: AppDatabase,
  input: { actor: WorkspaceActor; viewId: string },
): Promise<SavedView> {
  const [row] = await selectVisible(db, input.actor).where(
    and(eq(view.id, input.viewId), viewVisibleTo(input.actor)),
  )
  if (!row) throw new NotFoundError("errors.view.notFound")
  return toSavedView(row)
}

/** Owner or workspace admin; anyone else who can see the view is refused. */
function assertCanManage(actor: WorkspaceActor, current: SavedView) {
  if (current.owner?.id === actor.userId) return
  if (canAdministerWorkspace(actor.role)) return
  throw new ForbiddenError("errors.view.forbidden")
}

/**
 * The same right, decided by the write itself: the actor still holds a
 * membership that may write, and either owns the row or administers the
 * workspace *now*. A demotion or removal that lands between the read and the
 * statement leaves nothing changed; the row must also still be visible to
 * the actor (an owner turning it personal meanwhile hides it from an admin).
 */
function manageableBy(actor: WorkspaceActor): SQL {
  const membership = (roles: readonly WorkspaceRole[]) =>
    sql`exists (select 1 from ${workspaceMembership} as m where m.workspaceId = ${actor.workspaceId} and m.userId = ${actor.userId} and m.role in ${[...roles]})`
  return and(
    viewVisibleTo(actor),
    membership(workspaceRoles.filter(canWriteWorkspace)),
    or(
      eq(view.ownerUserId, actor.userId),
      membership(workspaceRoles.filter(canAdministerWorkspace)),
    ),
  ) as SQL
}

function observedView(input: {
  actor: WorkspaceActor
  current: SavedView
}): SQL {
  const { actor, current } = input
  return and(
    eq(view.id, current.id),
    eq(view.workspaceId, actor.workspaceId),
    eq(view.createdAt, current.createdAt),
    eq(view.updatedAt, current.updatedAt),
    eq(view.name, current.name),
    eq(view.description, current.description),
    eq(view.query, serializeViewQuery(current.query) ?? "{}"),
    current.owner?.id === undefined
      ? isNull(view.ownerUserId)
      : eq(view.ownerUserId, current.owner.id),
    current.teamId === null
      ? isNull(view.teamId)
      : eq(view.teamId, current.teamId),
    eq(view.visibility, current.visibility),
    manageableBy(actor),
  ) as SQL
}

/** After a guarded write matched nothing: not found if hidden now, else forbidden. */
async function explainNoop(
  db: AppDatabase,
  actor: WorkspaceActor,
  viewId: string,
): Promise<never> {
  await getView(db, { actor, viewId })
  throw new ForbiddenError("errors.view.forbidden")
}

async function explainWriteFailure(
  db: AppDatabase,
  actor: WorkspaceActor,
  viewId: string,
): Promise<never> {
  const current = await getView(db, { actor, viewId })
  const manageable = await db
    .select({ id: view.id })
    .from(view)
    .where(and(eq(view.id, current.id), manageableBy(actor)))
    .limit(1)
  if (!manageable[0]) throw new ForbiddenError("errors.view.forbidden")
  throw new ConflictError()
}

/**
 * Saves a view. Both quotas are claimed by the insert itself (the owner's
 * views under `userViewsMax`, the workspace's under `workspaceViewsMax`, at
 * write time), so concurrent creates cannot overshoot either, and one member
 * filling their own quota never blocks another.
 */
export async function createView(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    name: string
    now?: Date
    query: unknown
    teamId?: string | null
    visibility: string
  },
): Promise<SavedView> {
  const actor = assertWorkspaceWrite(input.actor)
  const name = normalizeName(input.name)
  const description = normalizeDescription(input.description ?? "")
  const visibility = parseVisibility(input.visibility)
  const query = parseQuery(input.query)
  const teamId = await resolveTeam(db, actor, visibility, input.teamId)
  const now = input.now ?? new Date()
  const id = generateId()
  // Column order follows the table definition (`insertWhen` maps positionally).
  const insertView = insertWhen(
    db,
    view,
    {
      createdAt: now,
      description,
      id,
      name,
      ownerUserId: actor.userId,
      query,
      teamId,
      updatedAt: now,
      visibility,
      workspaceId: actor.workspaceId,
    },
    workspace,
    and(
      eq(workspace.id, actor.workspaceId),
      sql`(select count(*) from ${view} as v where v.workspaceId = ${actor.workspaceId} and v.ownerUserId = ${actor.userId}) < ${userViewsMax}`,
      sql`(select count(*) from ${view} as v where v.workspaceId = ${actor.workspaceId}) < ${workspaceViewsMax}`,
      teamId === null
        ? undefined
        : sql`exists (select 1 from ${team} as t where t.id = ${teamId} and t.workspaceId = ${actor.workspaceId})`,
    ) as SQL,
  ).returning({ id: view.id })
  let inserted: { id: string }[]
  if (visibility === "personal") {
    inserted = await insertView
  } else {
    const event: ActivityInput = {
      actor,
      now,
      payload: { visibility },
      target: { id, type: "view" },
      type: "view.created",
    }
    const [created] = await runAtomic(db, [
      insertView,
      activityWhen(
        db,
        event,
        view,
        and(
          eq(view.id, id),
          eq(view.workspaceId, actor.workspaceId),
          eq(view.visibility, visibility),
        ) as SQL,
      ),
    ])
    inserted = created
  }
  if (inserted.length === 0) {
    // Name the guard that failed from the fresh state.
    if (teamId !== null) await resolveTeam(db, actor, visibility, teamId)
    const [counts] = await db
      .select({
        mine: sql<number>`sum(case when ${view.ownerUserId} = ${actor.userId} then 1 else 0 end)`.mapWith(
          Number,
        ),
        total: sql<number>`count(*)`.mapWith(Number),
      })
      .from(view)
      .where(eq(view.workspaceId, actor.workspaceId))
    if ((counts?.mine ?? 0) >= userViewsMax) {
      throw new ValidationError("errors.view.tooMany")
    }
    throw new ValidationError("errors.view.tooManyWorkspace")
  }
  return getView(db, { actor, viewId: id })
}

export async function updateView(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    name?: string
    now?: Date
    query?: unknown
    teamId?: string | null
    viewId: string
    visibility?: string
  },
): Promise<SavedView> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await getView(db, { actor, viewId: input.viewId })
  assertCanManage(actor, current)
  const updates: Partial<typeof view.$inferInsert> = {}
  if (input.name !== undefined) {
    const name = normalizeName(input.name)
    if (name !== current.name) updates.name = name
  }
  if (input.description !== undefined) {
    const description = normalizeDescription(input.description)
    if (description !== current.description) updates.description = description
  }
  if (input.query !== undefined) {
    const query = parseQuery(input.query)
    if (query !== serializeViewQuery(current.query)) updates.query = query
  }
  const visibility =
    input.visibility === undefined
      ? current.visibility
      : parseVisibility(input.visibility)
  // Only the owner may make a view personal: for anyone else the row would
  // vanish from their own sight the moment it is written.
  if (
    visibility === "personal" &&
    current.visibility !== "personal" &&
    current.owner?.id !== actor.userId
  ) {
    throw new ForbiddenError("errors.view.forbidden")
  }
  if (visibility !== current.visibility || input.teamId !== undefined) {
    const teamId = await resolveTeam(
      db,
      actor,
      visibility,
      input.teamId === undefined ? current.teamId : input.teamId,
    )
    if (visibility !== current.visibility) updates.visibility = visibility
    if (teamId !== current.teamId) updates.teamId = teamId
  }
  if (Object.keys(updates).length === 0) return current
  const now = input.now ?? new Date()
  const destinationTeamExists =
    updates.teamId === undefined || updates.teamId === null
      ? undefined
      : sql`exists (select 1 from ${team} as t where t.id = ${updates.teamId} and t.workspaceId = ${actor.workspaceId})`
  const updateWhere = and(
    eq(view.id, current.id),
    manageableBy(actor),
    // Turning personal is guarded again here: the row must be the actor's.
    updates.visibility === "personal"
      ? eq(view.ownerUserId, actor.userId)
      : undefined,
    destinationTeamExists,
  )
  const update = db
    .update(view)
    .set({ ...updates, updatedAt: now })
    .where(updateWhere)
    .returning({ id: view.id })
  const hasSharedState =
    current.visibility !== "personal" || visibility !== "personal"
  if (hasSharedState) {
    const fields = ["name", "description", "query", "teamId", "visibility"]
      .filter((field) => field in updates)
      .join(",")
    const event: ActivityInput = {
      actor,
      now,
      payload: {
        fields,
        ...(visibility === current.visibility ? {} : { visibility }),
      },
      target: { id: current.id, type: "view" },
      type: "view.updated",
    }
    const claim = claimEvent(
      db,
      event,
      view,
      and(observedView({ actor, current }), destinationTeamExists) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(view)
        .set({ ...updates, updatedAt: now })
        .where(and(updateWhere, claim.claimed) as SQL)
        .returning({ id: view.id }),
    ])
    if (updated.length !== 1) {
      return explainWriteFailure(db, actor, current.id)
    }
  } else {
    const updated = await update
    if (updated.length === 0) return explainNoop(db, actor, current.id)
  }
  return getView(db, { actor, viewId: current.id })
}

/** Owner or admin, re-checked by the delete itself. Favorites go with the row (`ON DELETE cascade`). */
export async function deleteView(
  db: AppDatabase,
  input: { actor: WorkspaceActor; viewId: string },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await getView(db, { actor, viewId: input.viewId })
  assertCanManage(actor, current)
  let deleted: { id: string }[]
  if (current.visibility === "personal") {
    deleted = await db
      .delete(view)
      .where(and(eq(view.id, current.id), manageableBy(actor)))
      .returning({ id: view.id })
  } else {
    const event: ActivityInput = {
      actor,
      now: new Date(),
      payload: { visibility: current.visibility },
      target: { id: current.id, type: "view" },
      type: "view.deleted",
    }
    const claim = claimEvent(db, event, view, observedView({ actor, current }))
    const [, removed] = await runAtomic(db, [
      claim.insert,
      db
        .delete(view)
        .where(and(eq(view.id, current.id), manageableBy(actor), claim.claimed))
        .returning({ id: view.id }),
    ])
    deleted = removed
  }
  if (deleted.length === 0) {
    return current.visibility === "personal"
      ? explainNoop(db, actor, current.id)
      : explainWriteFailure(db, actor, current.id)
  }
  return { id: current.id }
}

/**
 * Idempotent: a repeat (or a concurrent twin) changes nothing. The favorite
 * is a `favorite` row of kind `view`, appended to the end of the footer bar
 * by the same command the bar uses (`addFavorite`), which re-checks that the
 * view is still visible to the actor.
 */
export async function favoriteView(
  db: AppDatabase,
  input: { actor: WorkspaceActor; now?: Date; viewId: string },
) {
  const current = await getView(db, input)
  await addFavorite(db, input.actor, {
    kind: "view",
    now: input.now,
    targetId: current.id,
  })
  return { favorite: true, id: current.id }
}

/** Idempotent: removing a favorite that is not there changes nothing. */
export async function unfavoriteView(
  db: AppDatabase,
  input: { actor: WorkspaceActor; viewId: string },
) {
  const current = await getView(db, input)
  await removeFavorite(db, input.actor, { kind: "view", targetId: current.id })
  return { favorite: false, id: current.id }
}
