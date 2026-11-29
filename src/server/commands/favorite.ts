import { and, asc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm"
import {
  type FavoriteKind,
  type FavoritePageKey,
  type FavoriteRecordKind,
  favoritesMax,
  isFavoriteKind,
  isFavoritePageKey,
} from "@/lib/favorite-fields"
import { generateId } from "@/server/db/id"
import {
  agentRun,
  artifact,
  cycle,
  favorite,
  initiative,
  intake,
  issue,
  project,
  team,
  view,
  workspace,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { NotFoundError, ValidationError } from "@/server/errors"
import type { WorkspaceActor } from "./actor"
import { assertProjectLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"
import { viewVisibleTo } from "./view-visibility"

/**
 * The footer favorites bar: pages and records a user pins, per user and
 * workspace, in a position the user chooses. It is personal UI state, like
 * `user_preference`: every command is scoped to `actor.userId` and
 * `actor.workspaceId`, nothing reads or writes another user's rows, and no
 * activity event is recorded.
 *
 * A stored favorite is only a pointer. Reads re-check each record against the
 * same visibility rule the normal reads apply and drop, without deleting,
 * what is gone, trashed, archived or no longer readable by the actor.
 */

type FavoriteBase = { id: string; position: number }

/** One entry of the bar, with what the UI needs to render and link it. */
export type FavoriteItem =
  | (FavoriteBase & {
      kind: "page"
      /** The translated page name comes from the UI, not the server. */
      label: null
      targetId: FavoritePageKey
    })
  | (FavoriteBase & {
      kind: "agent_run"
      label: string
      runId: string
      targetId: string
    })
  | (FavoriteBase & {
      cycleId: string
      kind: "cycle"
      label: string | null
      name: string | null
      number: number
      targetId: string
    })
  | (FavoriteBase & {
      kind: "view"
      label: string
      targetId: string
      viewId: string
    })
  | (FavoriteBase & {
      kind: "project"
      label: string
      projectId: string
      targetId: string
    })
  | (FavoriteBase & {
      artifactId: string
      kind: "document"
      label: string
      targetId: string
    })
  | (FavoriteBase & {
      initiativeId: string
      kind: "initiative"
      label: string
      targetId: string
    })
  | (FavoriteBase & {
      intakeId: string
      kind: "intake"
      label: string
      targetId: string
    })
  | (FavoriteBase & {
      issueId: string
      /** The issue key, e.g. `DJA-12`; `label` is the title. */
      key: string
      kind: "issue"
      label: string
      targetId: string
    })

export type StoredFavorite = FavoriteBase & {
  kind: FavoriteKind
  targetId: string
}

function recordWhere(actor: WorkspaceActor, kind: FavoriteRecordKind): SQL {
  switch (kind) {
    case "view":
      return viewVisibleTo(actor)
    case "agent_run":
      return eq(agentRun.workspaceId, actor.workspaceId)
    case "cycle":
      return and(
        eq(cycle.workspaceId, actor.workspaceId),
        sql`exists (select 1 from ${team} as visibility_team where visibility_team.id = ${cycle.teamId} and visibility_team.workspaceId = ${actor.workspaceId})`,
      ) as SQL
    case "initiative":
      return eq(initiative.workspaceId, actor.workspaceId)
    case "intake":
      return eq(intake.workspaceId, actor.workspaceId)
    case "project":
      return and(
        eq(project.workspaceId, actor.workspaceId),
        isNull(project.deletedAt),
      ) as SQL
    case "document":
      return and(
        eq(artifact.workspaceId, actor.workspaceId),
        isNull(artifact.deletedAt),
        ne(artifact.status, "archived"),
      ) as SQL
    case "issue":
      return and(
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        isNull(issue.archivedAt),
      ) as SQL
  }
}

const recordTables = {
  agent_run: agentRun,
  cycle,
  document: artifact,
  issue,
  initiative,
  intake,
  project,
  view,
} as const

const recordIdColumns = {
  agent_run: agentRun.id,
  cycle: cycle.id,
  document: artifact.id,
  issue: issue.id,
  initiative: initiative.id,
  intake: intake.id,
  project: project.id,
  view: view.id,
} as const

/** The records of `kind` among `ids` that the actor may read. */
async function readableRecords(
  db: AppDatabase,
  actor: WorkspaceActor,
  kind: FavoriteRecordKind,
  ids: string[],
): Promise<
  Map<
    string,
    { key?: string; label: string; name?: string | null; number?: number }
  >
> {
  const found = new Map<
    string,
    { key?: string; label: string; name?: string | null; number?: number }
  >()
  if (ids.length === 0) return found
  const where = and(
    inArray(recordIdColumns[kind], ids),
    recordWhere(actor, kind),
  ) as SQL
  if (kind === "agent_run") {
    const rows = await db
      .select({ id: agentRun.id, label: agentRun.prompt })
      .from(agentRun)
      .where(where)
    for (const row of rows) found.set(row.id, { label: row.label })
  } else if (kind === "cycle") {
    const rows = await db
      .select({ id: cycle.id, name: cycle.name, number: cycle.number })
      .from(cycle)
      .innerJoin(
        team,
        and(eq(team.id, cycle.teamId), eq(team.workspaceId, cycle.workspaceId)),
      )
      .where(where)
    for (const row of rows) {
      found.set(row.id, {
        label: row.name ?? "",
        name: row.name,
        number: row.number,
      })
    }
  } else if (kind === "initiative") {
    const rows = await db
      .select({ id: initiative.id, label: initiative.name })
      .from(initiative)
      .where(where)
    for (const row of rows) found.set(row.id, { label: row.label })
  } else if (kind === "intake") {
    const rows = await db
      .select({ id: intake.id, label: intake.title })
      .from(intake)
      .where(where)
    for (const row of rows) found.set(row.id, { label: row.label })
  } else if (kind === "view") {
    const rows = await db
      .select({ id: view.id, label: view.name })
      .from(view)
      .where(where)
    for (const row of rows) found.set(row.id, { label: row.label })
  } else if (kind === "project") {
    const rows = await db
      .select({ id: project.id, label: project.name })
      .from(project)
      .where(and(where, isNull(project.deletedAt)))
    for (const row of rows) found.set(row.id, { label: row.label })
  } else if (kind === "document") {
    const rows = await db
      .select({ id: artifact.id, label: artifact.title })
      .from(artifact)
      .where(where)
    for (const row of rows) found.set(row.id, { label: row.label })
  } else {
    const rows = await db
      .select({ id: issue.id, key: issue.key, label: issue.title })
      .from(issue)
      .where(where)
    for (const row of rows) {
      found.set(row.id, { key: row.key, label: row.label })
    }
  }
  return found
}

/** Every row of the actor, in bar order, whatever its kind. */
async function loadRows(db: AppDatabase, actor: WorkspaceActor) {
  return db
    .select({
      id: favorite.id,
      kind: favorite.kind,
      position: favorite.position,
      targetId: favorite.targetId,
    })
    .from(favorite)
    .where(ownFavorites(actor))
    .orderBy(asc(favorite.position), asc(favorite.createdAt), asc(favorite.id))
}

function knownKinds(
  rows: Awaited<ReturnType<typeof loadRows>>,
): StoredFavorite[] {
  return rows.flatMap((row) =>
    isFavoriteKind(row.kind) ? [{ ...row, kind: row.kind }] : [],
  )
}

/** At most 80 UTF-16 units, cut at a word and never inside a surrogate pair. */
function truncatePrompt(prompt: string) {
  if (prompt.length <= 80) return prompt
  const end = /[\uD800-\uDBFF]/.test(prompt[78] ?? "") ? 78 : 79
  const prefix = prompt.slice(0, end)
  const boundary = prefix.search(/\s[^\s]*$/)
  const cut = boundary >= 0 ? boundary : prefix.length
  return `${prefix.slice(0, cut).trimEnd()}…`
}

function ownFavorites(actor: WorkspaceActor): SQL {
  return and(
    eq(favorite.userId, actor.userId),
    eq(favorite.workspaceId, actor.workspaceId),
  ) as SQL
}

/**
 * The actor's bar, in order. One query for the rows plus one per record kind
 * present, never one per item. Unknown kinds, pages that are no longer in
 * the catalog and records the actor cannot read are left out.
 */
export async function listFavorites(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<FavoriteItem[]> {
  return visibleItems(db, actor, knownKinds(await loadRows(db, actor)))
}

/** The `stored` rows the actor can still see, as items, in the given order. */
async function visibleItems(
  db: AppDatabase,
  actor: WorkspaceActor,
  stored: StoredFavorite[],
): Promise<FavoriteItem[]> {
  const idsByKind = new Map<FavoriteRecordKind, string[]>()
  for (const row of stored) {
    if (row.kind === "page") continue
    idsByKind.set(row.kind, [...(idsByKind.get(row.kind) ?? []), row.targetId])
  }
  const kinds = [...idsByKind.keys()]
  const resolved = await Promise.all(
    kinds.map((kind) =>
      readableRecords(db, actor, kind, idsByKind.get(kind) ?? []),
    ),
  )
  const records = new Map(kinds.map((kind, index) => [kind, resolved[index]]))

  const items: FavoriteItem[] = []
  for (const row of stored) {
    const base = { id: row.id, position: row.position }
    if (row.kind === "page") {
      if (!isFavoritePageKey(row.targetId)) continue
      items.push({
        ...base,
        kind: "page",
        label: null,
        targetId: row.targetId,
      })
      continue
    }
    const record = records.get(row.kind)?.get(row.targetId)
    if (!record) continue
    switch (row.kind) {
      case "view":
        items.push({
          ...base,
          kind: "view",
          label: record.label,
          targetId: row.targetId,
          viewId: row.targetId,
        })
        break
      case "agent_run":
        items.push({
          ...base,
          kind: "agent_run",
          label: truncatePrompt(record.label),
          runId: row.targetId,
          targetId: row.targetId,
        })
        break
      case "cycle":
        items.push({
          ...base,
          cycleId: row.targetId,
          kind: "cycle",
          label: record.name ?? null,
          name: record.name ?? null,
          number: record.number ?? 0,
          targetId: row.targetId,
        })
        break
      case "project":
        items.push({
          ...base,
          kind: "project",
          label: record.label,
          projectId: row.targetId,
          targetId: row.targetId,
        })
        break
      case "initiative":
        items.push({
          ...base,
          initiativeId: row.targetId,
          kind: "initiative",
          label: record.label,
          targetId: row.targetId,
        })
        break
      case "intake":
        items.push({
          ...base,
          intakeId: row.targetId,
          kind: "intake",
          label: record.label,
          targetId: row.targetId,
        })
        break
      case "document":
        items.push({
          ...base,
          artifactId: row.targetId,
          kind: "document",
          label: record.label,
          targetId: row.targetId,
        })
        break
      case "issue":
        items.push({
          ...base,
          issueId: row.targetId,
          key: record.key ?? "",
          kind: "issue",
          label: record.label,
          targetId: row.targetId,
        })
        break
    }
  }
  return items
}

function parseKind(value: string): FavoriteKind {
  if (!isFavoriteKind(value)) {
    throw new ValidationError("errors.favorite.kindInvalid")
  }
  return value
}

async function findStored(
  db: AppDatabase,
  actor: WorkspaceActor,
  kind: FavoriteKind,
  targetId: string,
): Promise<StoredFavorite | undefined> {
  const [row] = await db
    .select({
      id: favorite.id,
      kind: favorite.kind,
      position: favorite.position,
      targetId: favorite.targetId,
    })
    .from(favorite)
    .where(
      and(
        ownFavorites(actor),
        eq(favorite.kind, kind),
        eq(favorite.targetId, targetId),
      ),
    )
  return row ? { ...row, kind } : undefined
}

/**
 * Pins a page or a record at the end of the bar. Idempotent: an existing
 * favorite is returned unchanged. The record must exist and be readable by
 * the actor in their workspace; the page must be in the catalog; past
 * `favoritesMax` the add is refused. The insert itself re-checks the record,
 * the cap and the next position, so a record trashed or a twin add that lands
 * between the read and the write cannot slip through.
 */
export async function addFavorite(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { kind: string; now?: Date; targetId: string },
): Promise<StoredFavorite> {
  const kind = parseKind(input.kind)
  const targetId = input.targetId
  if (kind === "project")
    await assertProjectLive(db, actor, targetId, "errors.favorite.notFound")
  if (kind === "page") {
    if (!isFavoritePageKey(targetId)) {
      throw new ValidationError("errors.favorite.targetInvalid")
    }
  } else if (
    !(await readableRecords(db, actor, kind, [targetId])).has(targetId)
  ) {
    throw new NotFoundError("errors.favorite.notFound")
  }
  const existing = await findStored(db, actor, kind, targetId)
  if (existing) return existing

  const id = generateId()
  const own = sql`${favorite.userId} = ${actor.userId} and ${favorite.workspaceId} = ${actor.workspaceId}`
  const [inserted] = await runAtomic(db, [
    insertWhen(
      db,
      favorite,
      {
        createdAt: input.now ?? new Date(),
        id,
        kind,
        position: sql`(select coalesce(max(${favorite.position}), -1) + 1 from ${favorite} where ${own})`,
        targetId,
        userId: actor.userId,
        workspaceId: actor.workspaceId,
      },
      kind === "page" ? workspace : recordTables[kind],
      and(
        kind === "page"
          ? eq(workspace.id, actor.workspaceId)
          : and(eq(recordIdColumns[kind], targetId), recordWhere(actor, kind)),
        sql`(select count(*) from ${favorite} where ${own}) < ${favoritesMax}`,
      ) as SQL,
    )
      .onConflictDoNothing()
      .returning({
        id: favorite.id,
        kind: favorite.kind,
        position: favorite.position,
        targetId: favorite.targetId,
      }),
  ])
  const row = inserted[0]
  if (row) return { ...row, kind }

  if (kind === "project")
    await assertProjectLive(db, actor, targetId, "errors.favorite.notFound")
  // Nothing landed: a twin add won the race, the cap is full, or the record
  // went away between the read and the write.
  const twin = await findStored(db, actor, kind, targetId)
  if (twin) return twin
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(favorite)
    .where(ownFavorites(actor))
  if (Number(count) >= favoritesMax) {
    throw new ValidationError("errors.favorite.limit")
  }
  throw new NotFoundError("errors.favorite.notFound")
}

/** Idempotent: unpinning something that is not pinned changes nothing. */
export async function removeFavorite(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { kind: string; targetId: string },
): Promise<{ kind: FavoriteKind; removed: boolean; targetId: string }> {
  const kind = parseKind(input.kind)
  const removed = await db
    .delete(favorite)
    .where(
      and(
        ownFavorites(actor),
        eq(favorite.kind, kind),
        eq(favorite.targetId, input.targetId),
      ),
    )
    .returning({ id: favorite.id })
  return { kind, removed: removed.length > 0, targetId: input.targetId }
}

/**
 * Rewrites the bar in the order of `ids`, which must be exactly the ids
 * `listFavorites` returns for the actor: a list that is missing one, repeats
 * one, or names a hidden pointer or a stranger's is `staleOrder`. Visible
 * favorites get positions 0..n-1 in the order of `ids`; hidden pointers (a
 * trashed issue, a retired page) are kept and follow them in their current
 * order. One statement rewrites every row and proves, inside itself, that the
 * actor's stored rows are still exactly the ones read, so a favorite added or
 * removed between the read and the write changes nothing and fails the whole
 * reorder instead of leaving a partial order.
 */
export async function reorderFavorites(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { ids: string[] },
): Promise<{ ids: string[] }> {
  const ids = input.ids
  const rows = await loadRows(db, actor)
  const visible = new Set(
    (await visibleItems(db, actor, knownKinds(rows))).map((item) => item.id),
  )
  if (
    ids.length !== visible.size ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !visible.has(id))
  ) {
    throw new ValidationError("errors.favorite.staleOrder")
  }
  if (rows.length === 0) return { ids }
  const all = [
    ...ids,
    ...rows.filter((row) => !visible.has(row.id)).map((row) => row.id),
  ]
  const own = sql`${favorite.userId} = ${actor.userId} and ${favorite.workspaceId} = ${actor.workspaceId}`
  const order = sql.join(
    all.map((id, index) => sql`when ${id} then ${index}`),
    sql` `,
  )
  const [updated] = await runAtomic(db, [
    db
      .update(favorite)
      .set({ position: sql`case ${favorite.id} ${order} end` })
      .where(
        and(
          ownFavorites(actor),
          inArray(favorite.id, all),
          sql`(select count(*) from ${favorite} where ${own}) = ${all.length}`,
          sql`(select count(*) from ${favorite} where ${own} and ${inArray(favorite.id, all)}) = ${all.length}`,
        ),
      )
      .returning({ id: favorite.id }),
  ])
  if (updated.length !== all.length) {
    throw new ValidationError("errors.favorite.staleOrder")
  }
  return { ids }
}
