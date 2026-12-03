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
import { canWriteWorkspace } from "@/lib/roles"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  artifact,
  artifactVersion,
  collabDocument,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { ConflictError, ForbiddenError, NotFoundError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import { eventWhere, nextUpdatedAt, normalizeArtifactBody } from "./artifact"
import { claimEvent } from "./issue"
import type { AppDatabase } from "./types"

/**
 * The domain adapter the collaborative hub drives for a document room
 * (`artifact:<id>`, ADR 0006 S4). `artifact.bodyMarkdown` stays canonical and
 * the Yjs blob in `collab_document` stays a disposable cache: the hub seeds a
 * room from the canonical Markdown (never this module), stores its state here
 * through `checkpointArtifactCollab`, and closes the session with
 * `finalizeArtifactCollab`.
 *
 * What a checkpoint writes and what it never writes:
 * - the canonical body, `updatedAt`, and the cache row (state, generation, the
 *   hash of the base it was computed from, the pending session effects);
 * - nothing else: title, fields, kind, status, owner and links belong to the
 *   normal commands, whose own compare-and-swap keeps working. Each artifact
 *   write moves `updatedAt`, and every collab write is pinned to the
 *   `updatedAt`/`currentVersion` it observed, so neither side overwrites the
 *   other silently.
 *
 * History: a checkpoint records an `artifact_version` (plus its
 * `artifact.updated` event) only once the session is at least
 * `COLLAB_ARTIFACT_VERSION_INTERVAL_MS` old and the body it writes is not the
 * body `currentVersion` already records — never one version per keystroke. A
 * session's last word is `finalizeArtifactCollab`, which records the version
 * once and is idempotent under retries and concurrent finalizes.
 */

const collabTargetType = "artifact" as const

/**
 * The approximate cadence ADR 0006 sets for intermediate history in a long
 * session: a room starts its clock at its first checkpoint, and every
 * recorded version starts the next one.
 */
export const COLLAB_ARTIFACT_VERSION_INTERVAL_MS = 600_000

/** The `collab_document.pending` value that means "no session effects". */
const EMPTY_PENDING_JSON = '{"contributors":[],"mentions":[]}'
/** Audit ids are checked, never trusted: a UUID plus headroom for legacy ids. */
const contributorIdMax = 64

interface ArtifactPending {
  /** Every human the room recorded as an editor, in first-seen order. */
  contributors: string[]
  /**
   * Kept verbatim across writes. The artifact domain emits no mention
   * notifications today, so this adapter always writes an empty list; a row
   * that already holds one is never silently emptied.
   */
  mentions: unknown[]
  /**
   * ms epoch when the next intermediate version is due. `null` is a row whose
   * clock this adapter cannot trust (a legacy or corrupt value): its next
   * checkpoint records history if there is history to record.
   */
  dueAt: number | null
}

interface ParsedPending {
  /** Pending entries the read could not use (a corrupt row's remnants). */
  discarded: number
  pending: ArtifactPending
}

const EMPTY_PENDING: ArtifactPending = {
  contributors: [],
  mentions: [],
  dueAt: null,
}

export interface ArtifactCollabTarget {
  artifactId: string
}

export interface OpenArtifactCollabResult {
  artifactId: string
  bodyMarkdown: string
  bodyMarkdownHash: string
  /** The cached room state, only when it was computed from this very body. */
  cache: { generation: string; state: Buffer } | null
  pendingFinalize: boolean
  readOnly: boolean
  workspaceId: string
}

export interface CheckpointArtifactCollabInput extends ArtifactCollabTarget {
  /** The Markdown the room holds now, written verbatim (no trim). */
  bodyMarkdown: string
  /** Humans the room recorded as editors; audit fields, so they are checked. */
  contributorUserIds: string[]
  generation: string
  now?: Date
  /** The body the hub last saw; the write only lands while it still holds. */
  observedBodyMarkdown: string
  state: Buffer
}

export interface ArtifactCollabWriteResult {
  bodyMarkdownHash: string
  changed: boolean
  /** Pending entries the adapter could not use. */
  discarded?: number
  /** The version this call recorded, or null for a silent write. */
  version: number | null
}

export interface FinalizeArtifactCollabResult {
  /** Activity events this call recorded: at most one per finalize. */
  events: number
  /** Contributors dropped because no human of the session is left to credit. */
  unattributed?: number
  version: number | null
  discarded?: number
}

function cacheKey(artifactId: string, workspaceId: string): SQL {
  return and(
    eq(collabDocument.targetType, collabTargetType),
    eq(collabDocument.targetId, artifactId),
    eq(collabDocument.workspaceId, workspaceId),
  ) as SQL
}

function isIdString(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= contributorIdMax
  )
}

function checkIds(values: readonly string[]): string[] {
  const ids: string[] = []
  for (const value of values) if (isIdString(value)) ids.push(value)
  return [...new Set(ids)]
}

/**
 * The pending row, read lenient: a row this adapter cannot parse (or that
 * holds entries of the wrong shape) must not block the next open, checkpoint
 * or finalize. The usable half is kept, the rest is counted for the caller's
 * log, and the next write rewrites the row.
 */
function parsePending(json: string): ParsedPending {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return { discarded: 1, pending: { ...EMPTY_PENDING } }
  }
  if (
    typeof value !== "object" ||
    value === null ||
    !("contributors" in value) ||
    !("mentions" in value) ||
    !Array.isArray(value.contributors) ||
    !Array.isArray(value.mentions)
  )
    return { discarded: 1, pending: { ...EMPTY_PENDING } }
  const record = value as {
    contributors: unknown[]
    dueAt?: unknown
    mentions: unknown[]
  }
  const contributors: string[] = []
  let discarded = 0
  for (const item of record.contributors) {
    if (isIdString(item) && !contributors.includes(item))
      contributors.push(item)
    else discarded += 1
  }
  const dueAt =
    typeof record.dueAt === "number" &&
    Number.isSafeInteger(record.dueAt) &&
    record.dueAt >= 0
      ? record.dueAt
      : null
  return {
    discarded,
    pending: {
      contributors,
      dueAt: contributors.length === 0 ? null : dueAt,
      mentions: record.mentions,
    },
  }
}

/** The canonical empty form is byte-exact: it is what the SQL compares to. */
function serializePending(pending: ArtifactPending): string {
  if (pending.contributors.length === 0) return EMPTY_PENDING_JSON
  return JSON.stringify({
    contributors: pending.contributors,
    mentions: pending.mentions,
    dueAt: pending.dueAt,
  })
}

function payloadValue(value: unknown): SQL {
  return sql`${JSON.stringify(value)}`
}

/**
 * The actor behind a collab write, re-validated where the batch runs: a human
 * (never an agent key), unbanned, still a member of this workspace. A
 * revocation landing between the hub's last check and this batch writes
 * nothing.
 */
function activeHumanMember(
  db: AppDatabase,
  userId: string,
  workspaceId: string,
): SQL {
  return exists(
    db
      .select({ id: user.id })
      .from(user)
      .innerJoin(workspaceMembership, eq(workspaceMembership.userId, user.id))
      .where(
        and(
          eq(user.id, userId),
          eq(user.kind, "human"),
          eq(user.banned, false),
          eq(workspaceMembership.workspaceId, workspaceId),
        ),
      ),
  ) as SQL
}

/** True when `body` is not the body `currentVersion` already records. */
function bodyUnversioned(body: string): SQL {
  return sql`not exists (select 1 from ${artifactVersion} as collab_version where collab_version.artifactId = ${artifact.id} and collab_version.version = ${artifact.currentVersion} and collab_version.bodyMarkdown = ${body})`
}

/** The cache-row CAS: the pending row is still the one this call read. */
function pendingUnmoved(
  db: AppDatabase,
  key: SQL,
  cache: { pendingVersion: number } | null | undefined,
): SQL {
  const row = db
    .select({ id: collabDocument.targetId })
    .from(collabDocument)
    .where(
      cache
        ? and(key, eq(collabDocument.pendingVersion, cache.pendingVersion))
        : key,
    )
  return cache ? (exists(row) as SQL) : (not(exists(row)) as SQL)
}

async function loadArtifactRow(
  db: AppDatabase,
  actor: WorkspaceActor,
  artifactId: string,
) {
  const row = await db.query.artifact.findFirst({
    where: and(
      eq(artifact.id, artifactId),
      eq(artifact.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.artifact.notFound")
  return row
}

/** The body of the version `currentVersion` records, or null when none does. */
async function recordedBodyOf(
  db: AppDatabase,
  artifactId: string,
  version: number,
): Promise<string | null> {
  const [row] = await db
    .select({ bodyMarkdown: artifactVersion.bodyMarkdown })
    .from(artifactVersion)
    .where(
      and(
        eq(artifactVersion.artifactId, artifactId),
        eq(artifactVersion.version, version),
      ),
    )
    .limit(1)
  return row?.bodyMarkdown ?? null
}

function assertHuman(actor: WorkspaceActor) {
  assertWorkspaceWrite(actor)
  if (actor.kind !== "human")
    throw new ForbiddenError("errors.workspace.forbidden")
}

/**
 * Reads one room without touching a single row: the canonical body, its hash,
 * the cached Yjs state (only when it was computed from this very body, so a
 * body changed outside the room discards the cache), whether a session still
 * owes its finalization, and whether the room is read-only (the trash, or a
 * role without write permission).
 *
 * A trashed document opens read-only and an archived one stays writable: the
 * artifact domain refuses no write on an archived document, and this adapter
 * adds no policy of its own.
 */
export async function openArtifactCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: ArtifactCollabTarget,
): Promise<OpenArtifactCollabResult> {
  const row = await loadArtifactRow(db, actor, input.artifactId)
  const bodyMarkdownHash = await contentHash(row.bodyMarkdown)
  const cache = await db.query.collabDocument.findFirst({
    where: cacheKey(row.id, row.workspaceId),
  })
  return {
    artifactId: row.id,
    bodyMarkdown: row.bodyMarkdown,
    bodyMarkdownHash,
    cache:
      cache?.baseMarkdownHash === bodyMarkdownHash
        ? { generation: cache.generation, state: cache.state }
        : null,
    pendingFinalize: cache
      ? parsePending(cache.pending).pending.contributors.length > 0
      : false,
    readOnly: row.deletedAt !== null || !canWriteWorkspace(actor.role),
    workspaceId: row.workspaceId,
  }
}

/**
 * The document ids whose room still owes a finalization. A pending row
 * survives a hub restart exactly because it lives in the database; the hub
 * sweeps these ids at startup and consumes each one once.
 */
export async function listPendingArtifactCollab(
  db: AppDatabase,
): Promise<string[]> {
  const rows = await db
    .select({ artifactId: collabDocument.targetId })
    .from(collabDocument)
    .where(
      and(
        eq(collabDocument.targetType, collabTargetType),
        not(eq(collabDocument.pending, EMPTY_PENDING_JSON)),
      ),
    )
  return rows.map((row) => row.artifactId)
}

/**
 * One system read of the canonical Markdown for every loaded room: the hub's
 * external-change poll compares the hash and swaps a room whose document moved
 * outside the session over to the canonical text. Membership is enforced by
 * the room's own connections, as in `listIssueCollabDescriptions`.
 */
export async function listArtifactCollabBodies(
  db: AppDatabase,
  artifactIds: readonly string[],
) {
  if (artifactIds.length === 0) return []
  const rows = await db
    .select({ artifactId: artifact.id, bodyMarkdown: artifact.bodyMarkdown })
    .from(artifact)
    .where(inArray(artifact.id, [...new Set(artifactIds)]))
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      bodyMarkdownHash: await contentHash(row.bodyMarkdown),
    })),
  )
}

/**
 * Persists one room step: the canonical Markdown, the Yjs state and the
 * session's pending effects, in one batch guarded by the body the hub
 * observed, the `updatedAt`/`currentVersion` the adapter read, the pending
 * row's version and the actor's live membership. Nothing is written when any
 * of them moved: the caller gets `errors.common.staleContent` and re-reads,
 * which is also how a write made outside the room reaches it.
 *
 * A write is silent by default. It records history only once the session
 * passed `COLLAB_ARTIFACT_VERSION_INTERVAL_MS`, and only for a body the
 * current version does not already record.
 */
export async function checkpointArtifactCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: CheckpointArtifactCollabInput,
): Promise<ArtifactCollabWriteResult> {
  assertHuman(actor)
  const bodyMarkdown = normalizeArtifactBody(input.bodyMarkdown)
  const bodyMarkdownHash = await contentHash(bodyMarkdown)
  const changed = bodyMarkdown !== input.observedBodyMarkdown
  const now = input.now ?? new Date()
  const reported = checkIds(input.contributorUserIds)
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await loadArtifactRow(db, actor, input.artifactId)
    // The artifact domain's trash policy: a trashed document answers the same
    // as a missing one and takes no write.
    if (row.deletedAt !== null)
      throw new NotFoundError("errors.artifact.notFound")
    const key = cacheKey(row.id, actor.workspaceId)
    const cache = await db.query.collabDocument.findFirst({ where: key })
    const parsed = cache
      ? parsePending(cache.pending)
      : { discarded: 0, pending: { ...EMPTY_PENDING } }
    const pending = parsed.pending
    const sessionOngoing = pending.contributors.length > 0
    // A checkpoint that changed the body was written by a human, so the actor
    // is always credited: a changed body never lands without a contributor.
    const contributors = [
      ...new Set([
        ...pending.contributors,
        ...reported,
        ...(changed ? [actor.userId] : []),
      ]),
    ]
    const dueAtReached =
      pending.dueAt === null || now.getTime() >= pending.dueAt
    const recordHistory =
      sessionOngoing &&
      dueAtReached &&
      (await recordedBodyOf(db, row.id, row.currentVersion)) !== bodyMarkdown
    // A fresh session starts the cadence clock; a session that just recorded
    // history restarts it; an ongoing one keeps counting towards its due time.
    const dueAt =
      recordHistory || !sessionOngoing
        ? now.getTime() + COLLAB_ARTIFACT_VERSION_INTERVAL_MS
        : pending.dueAt
    const nextPending = serializePending({
      contributors,
      dueAt,
      mentions: pending.mentions,
    })
    const pendingVersion =
      (cache?.pendingVersion ?? 0) +
      (nextPending !== (cache?.pending ?? EMPTY_PENDING_JSON) ? 1 : 0)
    const writtenAt = changed
      ? nextUpdatedAt(now, row.updatedAt)
      : row.updatedAt
    const guards = and(
      eventWhere(row.id, actor.workspaceId, row.currentVersion, row.updatedAt),
      isNull(artifact.deletedAt),
      eq(artifact.bodyMarkdown, input.observedBodyMarkdown),
      activeHumanMember(db, actor.userId, actor.workspaceId),
      pendingUnmoved(db, key, cache),
    ) as SQL
    const cacheRow = {
      // Column order follows the table definition.
      targetType: collabTargetType,
      targetId: row.id,
      workspaceId: actor.workspaceId,
      state: input.state,
      generation: input.generation,
      baseMarkdownHash: bodyMarkdownHash,
      pending: nextPending,
      pendingVersion,
      updatedAt: now,
    }
    const cacheWrite = (guard: SQL) =>
      insertWhen(
        db,
        collabDocument,
        cacheRow,
        artifact,
        guard,
      ).onConflictDoUpdate({
        set: {
          baseMarkdownHash: bodyMarkdownHash,
          generation: input.generation,
          pending: nextPending,
          pendingVersion,
          state: input.state,
          updatedAt: now,
        },
        target: [collabDocument.targetType, collabDocument.targetId],
      })
    const written = (version: number | null): ArtifactCollabWriteResult => ({
      bodyMarkdownHash,
      changed,
      version,
      ...(parsed.discarded > 0 ? { discarded: parsed.discarded } : {}),
    })
    if (recordHistory) {
      const newVersion = row.currentVersion + 1
      const claim = claimEvent(
        db,
        {
          actor,
          now,
          target: { id: row.id, type: collabTargetType },
          type: "artifact.updated",
        },
        artifact,
        and(guards, bodyUnversioned(bodyMarkdown)) as SQL,
        { payload: payloadValue({ changed: ["body"], version: newVersion }) },
      )
      const results = await runAtomic(db, [
        claim.insert,
        db
          .update(artifact)
          .set({
            bodyMarkdown,
            currentVersion: newVersion,
            updatedAt: writtenAt,
          })
          .where(and(guards, claim.claimed))
          .returning({ id: artifact.id }),
        insertWhen(
          db,
          artifactVersion,
          {
            // Column order follows the table definition. The snapshot reads
            // the row the batch just wrote: the version holds exactly the
            // canonical state a concurrent metadata save left behind.
            actorCredentialId: actor.credentialId ?? null,
            actorKind: actor.kind,
            actorUserId: actor.userId,
            artifactId: row.id,
            bodyMarkdown: sql`${artifact.bodyMarkdown}`,
            createdAt: now,
            fieldsJson: sql`${artifact.fieldsJson}`,
            id: generateId(),
            title: sql`${artifact.title}`,
            version: newVersion,
            workspaceId: actor.workspaceId,
          },
          artifact,
          and(
            eq(artifact.id, row.id),
            eq(artifact.workspaceId, actor.workspaceId),
            eq(artifact.currentVersion, newVersion),
            eq(artifact.updatedAt, writtenAt),
            claim.claimed,
          ) as SQL,
        ),
        cacheWrite(
          and(
            eq(artifact.id, row.id),
            eq(artifact.currentVersion, newVersion),
            eq(artifact.updatedAt, writtenAt),
          ) as SQL,
        ),
        ...claim.notify,
      ])
      const updated = (results[1] ?? []) as unknown[]
      if (updated.length === 1) return written(newVersion)
    } else {
      const [updated] = await runAtomic(db, [
        db
          .update(artifact)
          .set({ bodyMarkdown, updatedAt: writtenAt })
          .where(guards)
          .returning({ id: artifact.id }),
        // `changes()` is the artifact update right above: the cache only
        // follows a body write that actually landed.
        cacheWrite(and(eq(artifact.id, row.id), sql`changes() = 1`) as SQL),
      ])
      if (updated.length === 1) return written(null)
    }
    const fresh = await loadArtifactRow(db, actor, row.id)
    if (fresh.deletedAt !== null)
      throw new NotFoundError("errors.artifact.notFound")
    if (fresh.bodyMarkdown !== input.observedBodyMarkdown)
      throw new ConflictError("errors.common.staleContent")
  }
  throw new ConflictError("errors.common.staleContent")
}

/**
 * Closes a room: the accumulated Markdown gets its one version and its one
 * `artifact.updated` event, credited to a human of the session (the most
 * recently recorded one still entitled to write), and the pending row is
 * consumed. Repeating it writes nothing, and two finalizes racing record
 * either one version or none — never the same version twice.
 *
 * A document trashed mid-session, a body the current version already records,
 * and a session whose humans are all gone finalize to nothing: the Markdown
 * stays canonical, the pending row is consumed, and the result says what was
 * left behind.
 */
export async function finalizeArtifactCollab(
  db: AppDatabase,
  input: ArtifactCollabTarget & { now?: Date },
): Promise<FinalizeArtifactCollabResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await finalizeAttempt(db, input)
    if (result !== null) return result
  }
  throw new ConflictError("errors.common.staleContent")
}

async function finalizeAttempt(
  db: AppDatabase,
  input: ArtifactCollabTarget & { now?: Date },
): Promise<FinalizeArtifactCollabResult | null> {
  const row = await db.query.artifact.findFirst({
    where: eq(artifact.id, input.artifactId),
  })
  if (!row) throw new NotFoundError("errors.artifact.notFound")
  const key = cacheKey(row.id, row.workspaceId)
  const cache = await db.query.collabDocument.findFirst({ where: key })
  const parsed = cache
    ? parsePending(cache.pending)
    : { discarded: 0, pending: { ...EMPTY_PENDING } }
  const discarded = parsed.discarded > 0 ? { discarded: parsed.discarded } : {}
  if (!cache) return { events: 0, version: null, ...discarded }
  // Consumed once: the pending row goes back to its canonical empty form
  // under its own version, so a racing finalize finds nothing left to do.
  const consume = async (
    extra: FinalizeArtifactCollabResult,
  ): Promise<FinalizeArtifactCollabResult | null> =>
    (await clearPending(db, key, cache)) === 1
      ? { ...extra, ...discarded }
      : null
  if (parsed.pending.contributors.length === 0) {
    // A row that already holds the canonical empty pending is the state a
    // previous finalize left: finalizing again writes nothing at all.
    if (cache.pending === EMPTY_PENDING_JSON)
      return { events: 0, version: null, ...discarded }
    return consume({ events: 0, version: null })
  }
  if (row.deletedAt !== null) return consume({ events: 0, version: null })
  if (
    (await recordedBodyOf(db, row.id, row.currentVersion)) === row.bodyMarkdown
  )
    return consume({ events: 0, version: null })
  const author = await resolveAuthor(
    db,
    parsed.pending.contributors,
    row.workspaceId,
  )
  if (!author)
    return consume({
      events: 0,
      unattributed: parsed.pending.contributors.length,
      version: null,
    })
  const now = input.now ?? new Date()
  const newVersion = row.currentVersion + 1
  const writtenAt = nextUpdatedAt(now, row.updatedAt)
  const guards = and(
    eventWhere(row.id, row.workspaceId, row.currentVersion, row.updatedAt),
    isNull(artifact.deletedAt),
    eq(artifact.bodyMarkdown, row.bodyMarkdown),
    activeHumanMember(db, author.userId, row.workspaceId),
    pendingUnmoved(db, key, cache),
  ) as SQL
  const claim = claimEvent(
    db,
    {
      actor: author,
      now,
      target: { id: row.id, type: collabTargetType },
      type: "artifact.updated",
    },
    artifact,
    and(guards, bodyUnversioned(row.bodyMarkdown)) as SQL,
    { payload: payloadValue({ changed: ["body"], version: newVersion }) },
  )
  await runAtomic(db, [
    claim.insert,
    db
      .update(artifact)
      .set({ currentVersion: newVersion, updatedAt: writtenAt })
      .where(and(guards, claim.claimed)),
    insertWhen(
      db,
      artifactVersion,
      {
        // Column order follows the table definition.
        actorCredentialId: null,
        actorKind: "human",
        actorUserId: author.userId,
        artifactId: row.id,
        bodyMarkdown: sql`${artifact.bodyMarkdown}`,
        createdAt: now,
        fieldsJson: sql`${artifact.fieldsJson}`,
        id: generateId(),
        title: sql`${artifact.title}`,
        version: newVersion,
        workspaceId: row.workspaceId,
      },
      artifact,
      and(
        eq(artifact.id, row.id),
        eq(artifact.workspaceId, row.workspaceId),
        eq(artifact.currentVersion, newVersion),
        eq(artifact.updatedAt, writtenAt),
        claim.claimed,
      ) as SQL,
    ),
    ...claim.notify,
    db
      .update(collabDocument)
      .set({
        pending: EMPTY_PENDING_JSON,
        pendingVersion: cache.pendingVersion + 1,
      })
      .where(and(key, claim.claimed)),
  ])
  const emitted = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.id, claim.id))
    .limit(1)
  return emitted.length === 1
    ? { events: 1, version: newVersion, ...discarded }
    : null
}

/** Back to the canonical empty pending, or nothing when a write moved first. */
async function clearPending(
  db: AppDatabase,
  key: SQL,
  cache: { pendingVersion: number },
): Promise<number> {
  const result = await runAtomic(db, [
    db
      .update(collabDocument)
      .set({
        pending: EMPTY_PENDING_JSON,
        pendingVersion: cache.pendingVersion + 1,
      })
      .where(and(key, eq(collabDocument.pendingVersion, cache.pendingVersion)))
      .returning({ id: collabDocument.targetId }),
  ])
  const rows = (result[0] ?? []) as unknown[]
  return rows.length === 1 ? 1 : 0
}

/**
 * The human a finalized session is credited to: the most recently recorded
 * contributor that is still an unbanned human member of the workspace, so the
 * one version a session records names a person who could have written it.
 */
async function resolveAuthor(
  db: AppDatabase,
  contributors: readonly string[],
  workspaceId: string,
): Promise<WorkspaceActor | null> {
  const candidates = [...contributors].reverse()
  const rows = await db
    .select({ email: user.email, id: user.id })
    .from(user)
    .innerJoin(workspaceMembership, eq(workspaceMembership.userId, user.id))
    .where(
      and(
        inArray(user.id, [...candidates]),
        eq(user.kind, "human"),
        eq(user.banned, false),
        eq(workspaceMembership.workspaceId, workspaceId),
      ),
    )
  for (const candidate of candidates) {
    const found = rows.find((row) => row.id === candidate)
    if (!found) continue
    return {
      email: found.email,
      kind: "human",
      role: "member",
      userId: candidate,
      workspaceId,
    }
  }
  return null
}
