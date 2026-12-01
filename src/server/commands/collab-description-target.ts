import type { Buffer } from "node:buffer"
import {
  and,
  eq,
  exists,
  inArray,
  isNull,
  not,
  type SQL,
  sql,
} from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import type { ErrorKey } from "@/lib/i18n/error-keys"
import { canWriteWorkspace, isWorkspaceRole, workspaceRoles } from "@/lib/roles"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  collabDocument,
  initiative,
  project,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import {
  type AtomicStatement,
  insertWhen,
  runAtomic,
} from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  loadInitiativeInWorkspace,
  normalizeInitiativeDescription,
} from "./initiative"
import { activityEventRow } from "./issue"
import { loadProjectInWorkspace, normalizeProjectDescription } from "./project"
import { projectIsLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"

/**
 * Collaborative descriptions of projects and initiatives (ADR 0006 S3). The
 * semantics are the issue session's (S2, `collab-document.ts`) on the two
 * other description fields: the stored Markdown stays the source of truth,
 * `collab_document` is a cache keyed by (`targetType`, `targetId`), a
 * checkpoint is one guarded batch, and the session's trail is written once at
 * the end by `finalizeDescriptionCollab`. Intermediate checkpoints are
 * silent, and a project/initiative description carries no mentions today
 * (`updateProject`/`updateInitiative` write none), so no mention fan-out
 * exists here either.
 */
export type DescriptionTargetType = "project" | "initiative"

/** One collaborative description: a project or an initiative, by id. */
export interface DescriptionTarget {
  id: string
  type: DescriptionTargetType
}

export interface OpenDescriptionCollabResult {
  /** The Yjs cache, only while it matches the stored Markdown; else null. */
  cache: { generation: string; state: Buffer } | null
  description: string
  descriptionHash: string
  /** True while a session's effects still await finalization. */
  pendingFinalize: boolean
  readOnly: boolean
  targetId: string
  targetType: DescriptionTargetType
  workspaceId: string
}

interface CheckpointInput {
  /** Humans who edited the room; finalize turns them into one event each. */
  contributorUserIds: string[]
  /** The Markdown the hub normalized from the live Yjs state. */
  description: string
  generation: string
  now?: Date
  /** The Markdown this room last persisted; the compare-and-swap base. */
  observedDescription: string
  state: Buffer
  target: DescriptionTarget
}

interface TargetView {
  description: string
  id: string
  workspaceId: string
}

/** What a target's row state does to a write. An initiative has no state. */
interface TargetSpec {
  /** Extra terms the guarded write needs so the row state holds at the write. */
  live: () => SQL[]
  normalize: (value: string) => string
  notFoundKey: ErrorKey
  /** The domain's own event for a description change of this entity. */
  trailType: string
}

const targetSpecs: Record<DescriptionTargetType, TargetSpec> = {
  initiative: {
    live: () => [],
    normalize: normalizeInitiativeDescription,
    notFoundKey: "errors.initiative.notFound",
    trailType: "initiative.updated",
  },
  project: {
    live: () => [isNull(project.archivedAt), isNull(project.deletedAt)],
    normalize: normalizeProjectDescription,
    notFoundKey: "errors.project.notFound",
    trailType: "project.updated",
  },
}

const writableRoles = workspaceRoles.filter(canWriteWorkspace)
const PENDING_TYPES = ["initiative", "project"] as const
const EMPTY_PENDING_JSON = '{"contributors":[],"mentions":[]}'

/**
 * The rules of one target's table. A target type this module does not own (an
 * issue cache belongs to `collab-document`) answers like a row that is not
 * there, with the key of the table actually consulted.
 */
function specOf(target: DescriptionTarget): TargetSpec {
  const specs: Record<string, TargetSpec | undefined> = targetSpecs
  const spec = specs[target.type]
  if (spec) return spec
  throw new NotFoundError(
    target.type === "project"
      ? "errors.project.notFound"
      : "errors.initiative.notFound",
  )
}

/**
 * The pending effects of one session. A project or initiative session never
 * carries mentions, so only `contributors` is read; a row of an unreadable
 * shape (a hand-edited or foreign write to the shared cache table) counts as
 * discarded and the next write rewrites it, so it cannot block the room.
 */
function readPending(json: string): {
  contributors: string[]
  discarded: boolean
} {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return { contributors: [], discarded: true }
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("contributors" in value) ||
    !Array.isArray(value.contributors)
  )
    return { contributors: [], discarded: true }
  return {
    contributors: value.contributors.filter(
      (id): id is string => typeof id === "string",
    ),
    discarded: false,
  }
}

function cacheKey(target: DescriptionTarget, workspaceId: string): SQL {
  return and(
    eq(collabDocument.targetType, target.type),
    eq(collabDocument.targetId, target.id),
    eq(collabDocument.workspaceId, workspaceId),
  ) as SQL
}

/**
 * Membership read inside the write: a member revoked after the room opened
 * writes nothing, and a role that cannot write the workspace (the closed set
 * today is owner/admin/member) writes nothing either.
 */
function writableMembership(
  db: AppDatabase,
  actor: Pick<WorkspaceActor, "userId" | "workspaceId">,
): SQL {
  return exists(
    db
      .select({ id: workspaceMembership.id })
      .from(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.workspaceId, actor.workspaceId),
          eq(workspaceMembership.userId, actor.userId),
          inArray(workspaceMembership.role, writableRoles),
        ),
      ),
  )
}

async function loadView(
  db: AppDatabase,
  actor: WorkspaceActor,
  target: DescriptionTarget,
): Promise<TargetView & { archivedAt: Date | null; deletedAt: Date | null }> {
  // Both loaders filter on `actor.workspaceId`, so the actor's workspace is
  // the entity's workspace here; the initiative loader does not read it.
  if (target.type === "project") {
    const row = await loadProjectInWorkspace(db, actor, target.id)
    return {
      archivedAt: row.archivedAt,
      deletedAt: row.deletedAt,
      description: row.description,
      id: row.id,
      workspaceId: actor.workspaceId,
    }
  }
  const row = await loadInitiativeInWorkspace(db, actor, target.id)
  // An initiative has no archive and no trash, so it is always writable.
  return {
    archivedAt: null,
    deletedAt: null,
    description: row.description,
    id: row.id,
    workspaceId: actor.workspaceId,
  }
}

/**
 * The row's own state, checked again after a lost batch. Only a project can
 * carry a state here, so the trash answer is the domain's own key; an archive
 * answers as a conflict, which is what makes the hub revalidate and see the
 * room turn read-only.
 */
function assertTargetWritable(view: {
  archivedAt: Date | null
  deletedAt: Date | null
}) {
  if (view.deletedAt !== null)
    throw new ValidationError("errors.project.deleted")
  if (view.archivedAt !== null)
    throw new ConflictError("errors.common.staleContent")
}

/**
 * The workspace a target lives in, for the hub to resolve its actor before a
 * room opens (the hub validates the human session first). A missing id and
 * the wrong type of an existing id answer the same. Writes nothing.
 */
export async function descriptionTargetWorkspace(
  db: AppDatabase,
  target: DescriptionTarget,
): Promise<{
  targetId: string
  targetType: DescriptionTargetType
  workspaceId: string
}> {
  const spec = specOf(target)
  const row =
    target.type === "project"
      ? await db.query.project.findFirst({ where: eq(project.id, target.id) })
      : await db.query.initiative.findFirst({
          where: eq(initiative.id, target.id),
        })
  if (!row) throw new NotFoundError(spec.notFoundKey)
  return {
    targetId: row.id,
    targetType: target.type,
    workspaceId: row.workspaceId,
  }
}

/**
 * Reads a room: the stored Markdown, its hash, the Yjs cache while it still
 * matches that hash, and whether a session's effects are still pending. Never
 * writes and never normalizes, so opening cannot change the text (ADR 0006
 * decision 6). Archived or trashed projects and a role that cannot write open
 * read-only.
 */
export async function openDescriptionCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { target: DescriptionTarget },
): Promise<OpenDescriptionCollabResult> {
  const view = await loadView(db, actor, input.target)
  const descriptionHash = await contentHash(view.description)
  const cache = await db.query.collabDocument.findFirst({
    where: cacheKey(input.target, view.workspaceId),
  })
  return {
    cache:
      cache?.baseMarkdownHash === descriptionHash
        ? { generation: cache.generation, state: cache.state }
        : null,
    description: view.description,
    descriptionHash,
    pendingFinalize:
      readPending(cache?.pending ?? EMPTY_PENDING_JSON).contributors.length > 0,
    readOnly:
      view.deletedAt !== null ||
      view.archivedAt !== null ||
      !canWriteWorkspace(actor.role),
    targetId: view.id,
    targetType: input.target.type,
    workspaceId: view.workspaceId,
  }
}

/** The two statements of one checkpoint, per target table. */
function checkpointStatements(
  db: AppDatabase,
  actor: WorkspaceActor,
  target: DescriptionTarget,
  spec: TargetSpec,
  view: TargetView,
  args: {
    changed: boolean
    description: string
    descriptionHash: string
    generation: string
    membership: SQL
    nextPending: string
    now: Date
    observedDescription: string
    pendingVersion: number
    state: Buffer
    versionMatches: SQL
  },
): AtomicStatement[] {
  const cacheSet = {
    baseMarkdownHash: args.descriptionHash,
    generation: args.generation,
    pending: args.nextPending,
    pendingVersion: args.pendingVersion,
    state: args.state,
    updatedAt: args.now,
    // The row is unique by (targetType, targetId), so the write path also
    // repairs the workspace: the cache always names its entity's workspace.
    workspaceId: actor.workspaceId,
  }
  const upsert = (from: SQLiteTable, id: SQLiteColumn) =>
    insertWhen(
      db,
      collabDocument,
      // Column order follows the table definition (`insert().select()` maps
      // positionally).
      {
        targetType: target.type,
        targetId: view.id,
        workspaceId: actor.workspaceId,
        state: args.state,
        generation: args.generation,
        baseMarkdownHash: args.descriptionHash,
        pending: args.nextPending,
        pendingVersion: args.pendingVersion,
        updatedAt: args.now,
      },
      from,
      // The cache moves only with the description write of the same batch.
      and(eq(id, view.id), sql`changes() = 1`) as SQL,
    ).onConflictDoUpdate({
      set: cacheSet,
      target: [collabDocument.targetType, collabDocument.targetId],
    })
  if (target.type === "project")
    return [
      db
        .update(project)
        .set({
          description: args.description,
          updatedAt: args.changed ? args.now : project.updatedAt,
        })
        .where(
          and(
            eq(project.id, view.id),
            eq(project.workspaceId, actor.workspaceId),
            ...spec.live(),
            eq(project.description, args.observedDescription),
            args.versionMatches,
            args.membership,
          ),
        )
        .returning({ id: project.id }),
      upsert(project, project.id),
    ]
  return [
    db
      .update(initiative)
      .set({
        description: args.description,
        updatedAt: args.changed ? args.now : initiative.updatedAt,
      })
      .where(
        and(
          eq(initiative.id, view.id),
          eq(initiative.workspaceId, actor.workspaceId),
          ...spec.live(),
          eq(initiative.description, args.observedDescription),
          args.versionMatches,
          args.membership,
        ),
      )
      .returning({ id: initiative.id }),
    upsert(initiative, initiative.id),
  ]
}

/**
 * Persists one checkpoint: the canonical Markdown plus the Yjs cache of that
 * same text and generation, in one batch.
 *
 * Transactional semantics: the target is read in the actor's workspace, then
 * one guarded batch writes the description only while (a) it still equals
 * `observedDescription`, (b) the cache row still carries the `pendingVersion`
 * that was read, (c) the row state still allows a write and (d) the actor is
 * still a writable member; the cache upsert rides the same batch and only
 * lands when that write did (`changes() = 1`), so the cache never points at
 * text that is not stored. A lost race writes neither text, cache, nor
 * pending, and answers `CONFLICT` (`errors.common.staleContent`) so the hub
 * re-reads and reconciles; a state the domain refuses answers with its own
 * key. No activity event and no notification is written here: intermediate
 * checkpoints are silent (ADR 0006).
 */
export async function checkpointDescriptionCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: CheckpointInput,
): Promise<{
  changed: boolean
  descriptionHash: string
  discardedPending?: true
}> {
  assertWorkspaceWrite(actor)
  const spec = specOf(input.target)
  const description = spec.normalize(input.description)
  const descriptionHash = await contentHash(description)
  const changed = description !== input.observedDescription
  const now = input.now ?? new Date()
  const membership = writableMembership(db, actor)
  for (let attempt = 0; attempt < 3; attempt++) {
    const view = await loadView(db, actor, input.target)
    const key = cacheKey(input.target, view.workspaceId)
    const cache = await db.query.collabDocument.findFirst({ where: key })
    const parsed = cache
      ? readPending(cache.pending)
      : { contributors: [], discarded: false }
    const contributors = [
      ...new Set([...parsed.contributors, ...input.contributorUserIds]),
    ]
    const nextPending = JSON.stringify({ contributors, mentions: [] })
    const pendingVersion =
      (cache?.pendingVersion ?? 0) +
      (nextPending !== (cache?.pending ?? EMPTY_PENDING_JSON) ? 1 : 0)
    // The cache must still be the row that was read, so a checkpoint of
    // another room cannot be overwritten and its contributors lost.
    const versionMatches = cache
      ? exists(
          db
            .select({ id: collabDocument.targetId })
            .from(collabDocument)
            .where(
              and(key, eq(collabDocument.pendingVersion, cache.pendingVersion)),
            ),
        )
      : not(
          exists(
            db
              .select({ id: collabDocument.targetId })
              .from(collabDocument)
              .where(key),
          ),
        )
    const results = await runAtomic(
      db,
      checkpointStatements(db, actor, input.target, spec, view, {
        changed,
        description,
        descriptionHash,
        generation: input.generation,
        membership,
        nextPending,
        now,
        observedDescription: input.observedDescription,
        pendingVersion,
        state: input.state,
        versionMatches: versionMatches as SQL,
      }),
    )
    const updated = results[0] as { id: string }[]
    if (updated.length === 1)
      return parsed.discarded
        ? { changed, descriptionHash, discardedPending: true }
        : { changed, descriptionHash }
    const fresh = await loadView(db, actor, input.target)
    assertTargetWritable(fresh)
    if (fresh.description !== input.observedDescription)
      throw new ConflictError("errors.common.staleContent")
  }
  throw new ConflictError("errors.common.staleContent")
}

/** The stored Markdown is still the one this attempt read. */
function descriptionStillStored(
  db: AppDatabase,
  target: DescriptionTarget,
  view: TargetView,
): SQL {
  return target.type === "project"
    ? (exists(
        db
          .select({ id: project.id })
          .from(project)
          .where(
            and(
              eq(project.id, view.id),
              eq(project.description, view.description),
            ),
          ),
      ) as SQL)
    : (exists(
        db
          .select({ id: initiative.id })
          .from(initiative)
          .where(
            and(
              eq(initiative.id, view.id),
              eq(initiative.description, view.description),
            ),
          ),
      ) as SQL)
}

/**
 * Closes a session: one `project.updated` / `initiative.updated` event with
 * `fields: "description"` per human contributor who is still a writable
 * member of the workspace, feed-only like the domain's own write of that
 * event, then the pending effects are cleared.
 *
 * Transactional semantics: one batch carries every event insert and the
 * pending clear, each guarded by the same compare-and-swap on the cache row
 * (`pendingVersion` still the one read, the Markdown still the one read) and,
 * per event, by that contributor's own membership at the moment the batch
 * reaches it; a project event additionally waits for the project to be out of
 * the trash. So a lost race writes neither event nor clear (the whole attempt
 * is retried, up to three times, then answers `CONFLICT`), and two finalizers
 * of one session cannot record the trail twice. An effect is never attributed
 * to another visitor: each event row carries its own contributor as actor.
 */
export async function finalizeDescriptionCollab(
  db: AppDatabase,
  input: { now?: Date; target: DescriptionTarget },
): Promise<{ discardedPending?: true; events: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await finalizeAttempt(db, input)
    if (result !== null) return result
  }
  throw new ConflictError("errors.common.staleContent")
}

async function finalizeAttempt(
  db: AppDatabase,
  input: { now?: Date; target: DescriptionTarget },
): Promise<{ discardedPending?: true; events: number } | null> {
  const spec = specOf(input.target)
  const view: TargetView | undefined =
    input.target.type === "project"
      ? await db.query.project.findFirst({
          where: eq(project.id, input.target.id),
        })
      : await db.query.initiative.findFirst({
          where: eq(initiative.id, input.target.id),
        })
  if (!view) throw new NotFoundError(spec.notFoundKey)
  const key = cacheKey(input.target, view.workspaceId)
  const cache = await db.query.collabDocument.findFirst({ where: key })
  const parsed = cache
    ? readPending(cache.pending)
    : { contributors: [], discarded: false }
  const discarded = parsed.discarded ? { discardedPending: true as const } : {}
  if (!cache) return { events: 0 }
  // Every effect of this attempt carries the same compare-and-swap: the cache
  // row still the one read, and the stored Markdown still the one read.
  const observed = and(
    key,
    eq(collabDocument.pendingVersion, cache.pendingVersion),
    descriptionStillStored(db, input.target, view),
  ) as SQL
  const clear = db
    .update(collabDocument)
    .set({
      pending: EMPTY_PENDING_JSON,
      pendingVersion: cache.pendingVersion + 1,
    })
    .where(observed)
    .returning({ id: collabDocument.targetId })
  /** Records nothing but still closes the session; null means a lost race. */
  const clearOnly = async () => {
    const [cleared] = await runAtomic(db, [clear])
    return (cleared as { id: string }[]).length === 1
      ? { events: 0, ...discarded }
      : null
  }
  if (parsed.contributors.length === 0) {
    // Nothing to record. A row that already holds the empty shape stays
    // untouched; one that holds something else (an unreadable shape, or no
    // contributor with other keys) is cleared here, so the hub's sweep
    // converges instead of revisiting it on every poll.
    if (cache.pending === EMPTY_PENDING_JSON) return { events: 0, ...discarded }
    return clearOnly()
  }
  const members = await db
    .select({
      email: user.email,
      role: workspaceMembership.role,
      userId: user.id,
    })
    .from(user)
    .innerJoin(
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, user.id),
        eq(workspaceMembership.workspaceId, view.workspaceId),
      ),
    )
    .where(
      and(
        inArray(user.id, [...new Set(parsed.contributors)]),
        eq(user.banned, false),
        eq(user.kind, "human"),
      ),
    )
  const actors: WorkspaceActor[] = []
  for (const member of members) {
    if (!isWorkspaceRole(member.role) || !canWriteWorkspace(member.role))
      continue
    actors.push({
      email: member.email,
      kind: "human",
      role: member.role,
      userId: member.userId,
      workspaceId: view.workspaceId,
    })
  }
  if (actors.length === 0)
    // Every contributor was an agent, banned, or is no longer a writable
    // member: no trail is owed to them, and the session still closes.
    return clearOnly()
  const now = input.now ?? new Date()
  // A trashed project leaves no trail, exactly as `project.updated` from
  // `updateProject` does not; the clear still lands, so a session that ended
  // in the trash is not finalized again on every sweep.
  const live =
    input.target.type === "project"
      ? [projectIsLive(view.workspaceId, view.id)]
      : []
  const events = actors.map((actor) => {
    const row = activityEventRow({
      actor,
      now,
      payload: { fields: "description" },
      target: { id: view.id, type: input.target.type },
      type: spec.trailType,
    })
    return {
      actor,
      id: row.id,
      insert: insertWhen(
        db,
        activityEvent,
        row,
        collabDocument,
        and(
          observed,
          ...live,
          writableMembership(db, {
            userId: actor.userId,
            workspaceId: view.workspaceId,
          }),
        ) as SQL,
      ),
    }
  })
  await runAtomic(db, [...events.map((event) => event.insert), clear])
  const emitted = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(
      inArray(
        activityEvent.id,
        events.map((event) => event.id),
      ),
    )
  return emitted.length > 0 ? { events: emitted.length, ...discarded } : null
}

/**
 * Targets whose session effects still await finalization, for the hub's
 * startup and polling sweep. Issue caches belong to `listPendingIssueCollab`.
 */
export async function listPendingDescriptionCollab(
  db: AppDatabase,
): Promise<DescriptionTarget[]> {
  const rows = await db
    .select({
      targetId: collabDocument.targetId,
      targetType: collabDocument.targetType,
    })
    .from(collabDocument)
    .where(
      and(
        inArray(collabDocument.targetType, [...PENDING_TYPES]),
        not(eq(collabDocument.pending, EMPTY_PENDING_JSON)),
      ),
    )
  return rows.flatMap((row) =>
    row.targetType === "initiative" || row.targetType === "project"
      ? [{ id: row.targetId, type: row.targetType }]
      : [],
  )
}

/**
 * One batch read of the live descriptions of loaded rooms, for the hub to
 * notice a write that happened outside the session. Membership is enforced by
 * the room's own connection, as in S2.
 */
export async function listDescriptionCollabDescriptions(
  db: AppDatabase,
  targets: readonly DescriptionTarget[],
): Promise<
  {
    description: string
    descriptionHash: string
    targetId: string
    targetType: DescriptionTargetType
  }[]
> {
  const found: {
    description: string
    descriptionHash: string
    targetId: string
    targetType: DescriptionTargetType
  }[] = []
  const ids = (type: DescriptionTargetType) => [
    ...new Set(
      targets
        .filter((target) => target.type === type)
        .map((target) => target.id),
    ),
  ]
  const projectIds = ids("project")
  if (projectIds.length > 0) {
    const rows = await db
      .select({ description: project.description, id: project.id })
      .from(project)
      .where(inArray(project.id, projectIds))
    for (const row of rows)
      found.push({
        description: row.description,
        descriptionHash: await contentHash(row.description),
        targetId: row.id,
        targetType: "project",
      })
  }
  const initiativeIds = ids("initiative")
  if (initiativeIds.length > 0) {
    const rows = await db
      .select({ description: initiative.description, id: initiative.id })
      .from(initiative)
      .where(inArray(initiative.id, initiativeIds))
    for (const row of rows)
      found.push({
        description: row.description,
        descriptionHash: await contentHash(row.description),
        targetId: row.id,
        targetType: "initiative",
      })
  }
  return found
}
