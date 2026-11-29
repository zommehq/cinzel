import type { Buffer } from "node:buffer"
import { and, eq, exists, inArray, isNull, not, or, sql } from "drizzle-orm"
import { allMentionUserIds, mentionUserIdsMax } from "@/lib/mentions"
import { canWriteWorkspace } from "@/lib/roles"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  collabDocument,
  issue,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import { ConflictError, NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceWrite, type WorkspaceActor } from "./actor"
import {
  activityEventRow,
  claimEvent,
  loadIssueInWorkspace,
  mentionStatements,
  mentionWatchStatements,
  normalizeIssueDescription,
} from "./issue"
import { notificationFanOutForEvent } from "./notification"
import type { AppDatabase } from "./types"

interface PendingMention {
  by: string
  userId: string
}
interface Pending {
  contributors: string[]
  mentions: PendingMention[]
}
interface IssueInput {
  issueId: string
}
interface CheckpointInput extends IssueInput {
  contributorUserIds: string[]
  description: string
  generation: string
  mentionInserters: Record<string, string>
  now?: Date
  observedDescription: string
  state: Buffer
}
interface FinalizeInput extends IssueInput {
  now?: Date
}
export interface OpenIssueCollabResult {
  cache: { generation: string; state: Buffer } | null
  description: string
  descriptionHash: string
  issueId: string
  pendingFinalize: boolean
  readOnly: boolean
  workspaceId: string
}
const EMPTY_PENDING: Pending = { contributors: [], mentions: [] }
const EMPTY_PENDING_JSON = JSON.stringify(EMPTY_PENDING)

function cacheKey(issueId: string, workspaceId: string) {
  return and(
    eq(collabDocument.targetType, "issue"),
    eq(collabDocument.targetId, issueId),
    eq(collabDocument.workspaceId, workspaceId),
  )
}
function parsePending(json: string): Pending {
  const value: unknown = JSON.parse(json)
  if (
    typeof value !== "object" ||
    value === null ||
    !("contributors" in value) ||
    !("mentions" in value) ||
    !Array.isArray(value.contributors) ||
    !Array.isArray(value.mentions) ||
    !value.contributors.every((id): id is string => typeof id === "string")
  )
    throw new Error("Invalid collaborative pending state")
  const mentions: PendingMention[] = []
  for (const item of value.mentions) {
    if (
      typeof item !== "object" ||
      item === null ||
      !("by" in item) ||
      !("userId" in item) ||
      typeof item.by !== "string" ||
      typeof item.userId !== "string"
    )
      throw new Error("Invalid collaborative pending mention")
    mentions.push({ by: item.by, userId: item.userId })
  }
  return { contributors: value.contributors, mentions }
}
// The lenient read of a pending row: a row a pre-fix checkpoint wrote for a
// mention whose id is an inherited Object.prototype key holds a partial
// entry (the `by` was a function that JSON.stringify dropped), which the
// strict parse refuses and which would otherwise block every later open,
// checkpoint and finalize of the issue. The lenient read keeps the valid
// half (the contributors and the well-formed mentions), counts the invalid
// mentions for the caller's log, and never throws over the row.
function parsePendingLenient(json: string): {
  discarded: number
  pending: Pending
} {
  try {
    return { discarded: 0, pending: parsePending(json) }
  } catch {
    let value: unknown
    try {
      value = JSON.parse(json)
    } catch {
      return { discarded: 0, pending: EMPTY_PENDING }
    }
    if (
      typeof value !== "object" ||
      value === null ||
      !("contributors" in value) ||
      !("mentions" in value) ||
      !Array.isArray(value.contributors) ||
      !Array.isArray(value.mentions)
    )
      return { discarded: 0, pending: EMPTY_PENDING }
    const mentions: PendingMention[] = []
    let discarded = 0
    for (const item of value.mentions) {
      if (
        typeof item === "object" &&
        item !== null &&
        "by" in item &&
        "userId" in item &&
        typeof item.by === "string" &&
        typeof item.userId === "string"
      )
        mentions.push({ by: item.by, userId: item.userId })
      else discarded += 1
    }
    return {
      discarded,
      pending: {
        contributors: value.contributors.filter(
          (id): id is string => typeof id === "string",
        ),
        mentions,
      },
    }
  }
}
function assertEditable(row: typeof issue.$inferSelect) {
  if (row.deletedAt !== null) throw new ValidationError("errors.issue.deleted")
  if (row.archivedAt !== null)
    throw new ValidationError("errors.issue.archived")
}

export async function openIssueCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: IssueInput,
): Promise<OpenIssueCollabResult> {
  const row = await loadIssueInWorkspace(db, actor, input.issueId)
  const descriptionHash = await contentHash(row.description)
  const cache = await db.query.collabDocument.findFirst({
    where: cacheKey(row.id, row.workspaceId),
  })
  return {
    cache:
      cache?.baseMarkdownHash === descriptionHash
        ? { generation: cache.generation, state: cache.state }
        : null,
    description: row.description,
    descriptionHash,
    issueId: row.id,
    pendingFinalize: cache
      ? parsePendingLenient(cache.pending).pending.contributors.length > 0
      : false,
    readOnly:
      row.deletedAt !== null ||
      row.archivedAt !== null ||
      !canWriteWorkspace(actor.role),
    workspaceId: row.workspaceId,
  }
}

/** IDs of issue documents whose pending contributor effects need finalization. */
export async function listPendingIssueCollab(
  db: AppDatabase,
): Promise<string[]> {
  const rows = await db
    .select({ issueId: collabDocument.targetId })
    .from(collabDocument)
    .where(
      and(
        eq(collabDocument.targetType, "issue"),
        not(eq(collabDocument.pending, EMPTY_PENDING_JSON)),
      ),
    )
  return rows.map(({ issueId }) => issueId)
}

export async function checkpointIssueCollab(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: CheckpointInput,
): Promise<{
  changed: boolean
  descriptionHash: string
  discardedMentions?: number
}> {
  assertWorkspaceWrite(actor)
  const description = normalizeIssueDescription(input.description)
  const descriptionHash = await contentHash(description)
  const changed = description !== input.observedDescription
  const now = input.now ?? new Date()
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await loadIssueInWorkspace(db, actor, input.issueId)
    assertEditable(row)
    const key = cacheKey(row.id, actor.workspaceId)
    const cache = await db.query.collabDocument.findFirst({ where: key })
    // The pending row is read lenient: a row poisoned by a pre-fix
    // checkpoint (a partial mention entry) must not block the next write —
    // the invalid mentions are discarded and counted, the valid half is
    // kept, and the write below rewrites the row.
    const parsed = cache
      ? parsePendingLenient(cache.pending)
      : { discarded: 0, pending: EMPTY_PENDING }
    const pending = parsed.pending
    const contributors = [
      ...new Set([...pending.contributors, ...input.contributorUserIds]),
    ]
    const mentions = [...pending.mentions]
    const previousMentions = new Set(
      allMentionUserIds(input.observedDescription),
    )
    const added = allMentionUserIds(description)
      .filter((userId) => !previousMentions.has(userId))
      // A new mention without a tracked inserter exists only in the
      // serialized Markdown (a literal block, a code-block language, a
      // link href): it is written with the text, but it is not attributed
      // to anyone — falling back to the actor would notify the recipient
      // in the actor's name for text the actor did not insert. The guard is
      // an own-property check on a string value: a plain-object lookup would
      // resolve an inherited Object.prototype key (constructor, toString,
      // ...) to a function that JSON.stringify drops from the pending, and
      // an own entry with a non-string value would poison it the same way.
      .filter((userId) => {
        const by = input.mentionInserters[userId]
        return (
          Object.hasOwn(input.mentionInserters, userId) &&
          typeof by === "string"
        )
      })
      .map((userId) => ({
        by: input.mentionInserters[userId],
        userId,
      }))
      .filter(({ by, userId }) => by !== userId)
      .slice(0, mentionUserIdsMax)
    for (const entry of added) {
      if (!mentions.some(({ userId }) => userId === entry.userId))
        mentions.push(entry)
    }
    const nextPending = JSON.stringify({ contributors, mentions })
    const pendingVersion =
      (cache?.pendingVersion ?? 0) +
      (nextPending !== (cache?.pending ?? EMPTY_PENDING_JSON) ? 1 : 0)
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
    const [updated] = await runAtomic(db, [
      db
        .update(issue)
        .set({ description, updatedAt: changed ? now : issue.updatedAt })
        .where(
          and(
            eq(issue.id, row.id),
            eq(issue.workspaceId, actor.workspaceId),
            isNull(issue.deletedAt),
            isNull(issue.archivedAt),
            eq(issue.description, input.observedDescription),
            versionMatches,
          ),
        )
        .returning({ id: issue.id }),
      insertWhen(
        db,
        collabDocument,
        {
          targetType: "issue",
          targetId: row.id,
          workspaceId: actor.workspaceId,
          state: input.state,
          generation: input.generation,
          baseMarkdownHash: descriptionHash,
          pending: nextPending,
          pendingVersion,
          updatedAt: now,
        },
        issue,
        sql`${and(eq(issue.id, row.id), sql`changes() = 1`)}`,
      ).onConflictDoUpdate({
        target: [collabDocument.targetType, collabDocument.targetId],
        set: {
          state: input.state,
          generation: input.generation,
          baseMarkdownHash: descriptionHash,
          pending: nextPending,
          pendingVersion,
          updatedAt: now,
        },
      }),
    ])
    if (updated.length === 1)
      return parsed.discarded > 0
        ? { changed, descriptionHash, discardedMentions: parsed.discarded }
        : { changed, descriptionHash }
    const fresh = await loadIssueInWorkspace(db, actor, row.id)
    assertEditable(fresh)
    if (fresh.description !== input.observedDescription)
      throw new ConflictError("errors.common.staleContent")
  }
  throw new ConflictError("errors.common.staleContent")
}

export async function finalizeIssueCollab(
  db: AppDatabase,
  input: FinalizeInput,
): Promise<{ events: number; discardedMentions?: number }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await finalizeAttempt(db, input)
    if (result !== null) return result
  }
  throw new ConflictError("errors.common.staleContent")
}

async function finalizeAttempt(
  db: AppDatabase,
  input: FinalizeInput,
): Promise<{ events: number; discardedMentions?: number } | null> {
  const row = await db.query.issue.findFirst({
    where: eq(issue.id, input.issueId),
  })
  if (!row) throw new NotFoundError("errors.issue.notFound")
  const key = cacheKey(row.id, row.workspaceId)
  const cache = await db.query.collabDocument.findFirst({ where: key })
  // The pending row is read lenient: a row poisoned by a pre-fix checkpoint
  // must not block the finalization — the invalid mentions are discarded
  // (the contributors and the well-formed mentions are kept) and the row is
  // cleared below.
  const parsed = cache
    ? parsePendingLenient(cache.pending)
    : { discarded: 0, pending: EMPTY_PENDING }
  const pending = parsed.pending
  const discarded =
    parsed.discarded > 0 ? { discardedMentions: parsed.discarded } : {}
  if (!cache || pending.contributors.length === 0)
    return { events: 0, ...discarded }
  const currentMentions = new Set(allMentionUserIds(row.description))
  const mentions = pending.mentions
    .filter((entry) => currentMentions.has(entry.userId))
    .slice(0, mentionUserIdsMax)
  const contributors = [
    ...new Set([...pending.contributors, ...mentions.map((entry) => entry.by)]),
  ]
  const actors: WorkspaceActor[] = []
  for (const id of contributors) {
    const contributor = await db.query.user.findFirst({
      where: eq(user.id, id),
    })
    if (contributor)
      actors.push({
        email: contributor.email,
        kind: "human",
        role: "member",
        userId: id,
        workspaceId: row.workspaceId,
      })
  }
  const observed = sql`${and(
    key,
    eq(collabDocument.pendingVersion, cache.pendingVersion),
    exists(
      db
        .select({ id: issue.id })
        .from(issue)
        .where(
          and(eq(issue.id, row.id), eq(issue.description, row.description)),
        ),
    ),
  )}`
  if (actors.length === 0) {
    const [cleared] = await runAtomic(db, [
      db
        .update(collabDocument)
        .set({
          pending: EMPTY_PENDING_JSON,
          pendingVersion: cache.pendingVersion + 1,
        })
        .where(observed)
        .returning({ id: collabDocument.targetId }),
    ])
    return cleared.length === 1 ? { events: 0, ...discarded } : null
  }
  const now = input.now ?? new Date()
  const firstActor = actors[0]
  const first = claimEvent(
    db,
    {
      actor: firstActor,
      issueId: row.id,
      now,
      type: "issue.description_changed",
    },
    collabDocument,
    observed,
  )
  const events = actors.map((actor, index) =>
    index === 0
      ? { actor, id: first.id, insert: first.insert, notify: first.notify }
      : (() => {
          const event = activityEventRow({
            actor,
            issueId: row.id,
            now,
            type: "issue.description_changed",
          })
          return {
            actor,
            id: event.id,
            insert: insertWhen(
              db,
              activityEvent,
              event,
              collabDocument,
              sql`${and(key, first.claimed)}`,
            ),
            notify: notificationFanOutForEvent(db, {
              actor,
              eventId: event.id,
              now,
            }).statements,
          }
        })(),
  )
  const claimed = sql`${and(key, first.claimed)}`
  const mentionGroups = events.map((event) => {
    const userIds = mentions
      .filter((entry) => entry.by === event.actor.userId)
      .map((entry) => entry.userId)
    const activeInserter = exists(
      db
        .select({ id: user.id })
        .from(user)
        .innerJoin(workspaceMembership, eq(workspaceMembership.userId, user.id))
        .where(
          and(
            eq(user.id, event.actor.userId),
            eq(user.banned, false),
            eq(workspaceMembership.workspaceId, row.workspaceId),
          ),
        ),
    )
    return { event, userIds, where: sql`${and(claimed, activeInserter)}` }
  })
  await runAtomic(db, [
    ...events.map((event) => event.insert),
    ...mentionGroups.flatMap(({ event, userIds, where }) =>
      mentionStatements(db, {
        actor: event.actor,
        from: collabDocument,
        issueId: row.id,
        now,
        source: "description",
        sourceId: row.id,
        sourceEventId: event.id,
        userIds,
        where,
      }),
    ),
    ...events.flatMap((event) => event.notify),
    ...mentionGroups.flatMap(({ event, userIds, where }) =>
      mentionWatchStatements(db, {
        actor: event.actor,
        from: collabDocument,
        issueId: row.id,
        now,
        userIds,
        where,
      }),
    ),
    db
      .update(collabDocument)
      .set({
        pending: EMPTY_PENDING_JSON,
        pendingVersion: cache.pendingVersion + 1,
      })
      .where(claimed),
  ])
  const emitted = await db
    .select({ id: activityEvent.id })
    .from(activityEvent)
    .where(or(...events.map((event) => eq(activityEvent.id, event.id))))
  return emitted.length > 0 ? { events: emitted.length, ...discarded } : null
}

/** One system read for all loaded rooms; membership is enforced by their connections. */
export async function listIssueCollabDescriptions(
  db: AppDatabase,
  issueIds: readonly string[],
) {
  if (issueIds.length === 0) return []
  const rows = await db
    .select({ issueId: issue.id, description: issue.description })
    .from(issue)
    .where(inArray(issue.id, [...new Set(issueIds)]))
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      descriptionHash: await contentHash(row.description),
    })),
  )
}
