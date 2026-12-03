import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import {
  alias,
  type SQLiteColumn,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core"
import * as z from "zod"
import { todayIsoDate } from "@/lib/cycle-fields"
import {
  type IssueKind,
  type IssuePriority,
  type IssueStatus,
  isIssueDueDate,
  isIssueEstimate,
  isIssueKind,
  isIssuePriority,
  isIssueStatus,
  issueLabelsMax,
  type RelationType,
} from "@/lib/issue-fields"
import {
  assigneeMe,
  assigneeUnassigned,
  cycleCurrent,
  cycleNone,
  type IssueQuery,
  issueListLimitMax,
  issueQueryBindsMax,
  issueQueryIdsMax,
  issueSearchLimitMax,
  issueSearchQueryMax,
  type NegatableDimension,
} from "@/lib/issue-query"
import { allMentionUserIds, mentionUserIdsMax } from "@/lib/mentions"
import { canAdministerWorkspace, isWorkspaceRole } from "@/lib/roles"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  comment,
  cycle,
  issue,
  issueKeyAlias,
  issueLabel,
  issueRelation,
  label,
  milestone,
  project,
  team,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { insertWhen, runAtomic } from "@/server/db/transaction"
import type { AppEnv } from "@/server/env"
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@/server/errors"
import {
  activityDraftRunId,
  isActivityDraftDecision,
  projectActivityPayload,
  projectActivityPayloadForStorage,
} from "./activity-payload"
import {
  type ActivityActorKind,
  assertWorkspaceWrite,
  type WorkspaceActor,
} from "./actor"
import { searchSemanticDocuments, searchSemanticIssues } from "./embedding"
import {
  ISSUE_SEARCH_SCAN_MAX,
  normalizeSearchText,
  parseKeyQuery,
  scoreSearchTier,
} from "./issue-search"
import { autoWatchStatement } from "./issue-subscription"
import {
  fanOutEvent,
  issueAudienceUserIds,
  issueProjectLeadUserIds,
  issueSubscriptionUserIds,
  mentionActivityType,
  mentionFanOut,
  mentionRecipients,
  notificationFanOut,
  notificationFanOutForEvent,
} from "./notification"
import type { PreparedWrite } from "./prepared-write"
import type { AppDatabase } from "./types"

export function normalizeIssueTitle(value: string) {
  const title = value.trim()
  if (!title) throw new ValidationError("errors.issue.titleRequired")
  if (title.length > 200) throw new ValidationError("errors.issue.titleTooLong")
  return title
}

function normalizeCommentBody(value: string) {
  const body = value.trim()
  if (!body) throw new ValidationError("errors.comment.empty")
  if (body.length > 20_000) {
    throw new ValidationError("errors.comment.bodyTooLong")
  }
  return body
}

export function normalizeIssueDescription(value: string) {
  const description = value.trim()
  if (description.length > 20_000) {
    throw new ValidationError("errors.issue.descriptionTooLong")
  }
  return description
}

function parseDueDate(value: string | null): string | null {
  if (value === null) return null
  if (!isIssueDueDate(value)) {
    throw new ValidationError("errors.issue.dueDateInvalid")
  }
  return value
}

function parseEstimate(value: number | null): number | null {
  if (value === null) return null
  if (!isIssueEstimate(value)) {
    throw new ValidationError("errors.issue.estimateInvalid")
  }
  return value
}

export type ActivityTargetType =
  | "issue"
  | "workspace"
  | "member"
  | "invite"
  | "label"
  | "cycle"
  | "team"
  | "initiative"
  | "project"
  | "milestone"
  | "artifact"
  | "intake"
  | "skill"
  | "view"

/** The slice of an actor the audit trail needs; a full `WorkspaceActor` fits. */
export type ActivityActor = Pick<
  WorkspaceActor,
  "credentialId" | "userId" | "workspaceId"
> & { kind: ActivityActorKind }

export type ActivityInput = {
  actor: ActivityActor
  /** Issue events: implies `target = { type: "issue", id: issueId }`. */
  issueId?: string
  now: Date
  payload?: unknown
  /** Workspace-level events (members, invites) name their subject here. */
  target?: { id: string; type: ActivityTargetType }
  type: string
}

/**
 * The row behind one activity event, so commands can insert it inside a
 * batch/transaction together with the change it describes.
 */
export function activityEventRow(input: ActivityInput) {
  const target =
    input.target ??
    (input.issueId ? { id: input.issueId, type: "issue" as const } : null)
  if (!target) throw new Error("activity event without a target")
  return {
    actorCredentialId: input.actor.credentialId ?? null,
    actorKind: input.actor.kind,
    actorUserId: input.actor.userId,
    createdAt: input.now,
    id: generateId(),
    issueId: input.issueId ?? null,
    payload: JSON.stringify(
      projectActivityPayloadForStorage(input.type, input.payload ?? {}),
    ),
    targetId: target.id,
    targetType: target.type,
    type: input.type,
    workspaceId: input.actor.workspaceId,
  }
}

/**
 * Writes one event and, for issue events, its inbox fan-out in the same
 * transaction (`notificationFanOut`): recipients are resolved from the state
 * the batch observes, so an assignee set by the change itself is notified.
 * Workspace-level events have no inbox surface and write the row alone.
 */
export async function recordActivity(db: AppDatabase, input: ActivityInput) {
  const row = activityEventRow(input)
  if (!input.issueId) {
    await db.insert(activityEvent).values(row)
    return
  }
  const fanOut = notificationFanOutForEvent(db, {
    actor: input.actor,
    eventId: row.id,
    now: input.now,
  })
  await runAtomic(db, [
    db.insert(activityEvent).values(row),
    ...fanOut.statements,
  ])
}

/**
 * The current time in milliseconds, read by SQLite when the statement runs
 * (rounded: `julianday` is a double, truncating could land 1 ms early). For
 * rows whose order in the trail depends on what a batch observes (not on
 * when the request started), this stamps them after the writes they saw.
 */
export const sqlNowMs = sql`cast(round((julianday('now') - 2440587.5) * 86400000) as integer)`

/**
 * The event of a guarded mutation doubles as its claim: it is inserted first,
 * only while `where` (the observed pre-state plus any guard) holds on `from`,
 * and the mutation itself is then conditioned on the event's fresh id
 * existing. Two concurrent attempts can never share a claim, whatever their
 * timestamps, so the loser writes nothing and records nothing.
 *
 * `notify` is the inbox fan-out of this very event (`notificationFanOut`):
 * every issue or project event appends it at the end of its batch, after the
 * change it describes, so recipients come from the state the batch leaves
 * and nothing lands when the claim lost. Workspace-level events (members,
 * invites, labels, cycles) have no inbox surface and leave it out.
 */
export function claimEvent(
  db: AppDatabase,
  input: ActivityInput,
  from: SQLiteTable,
  where: SQL,
  /**
   * Column values taken from the matched `from` row (e.g. a `payload`
   * built in SQL). A `payload` override replaces the column that
   * `activityEventRow` would have built through
   * `projectActivityPayloadForStorage`, so it bypasses that allow-list:
   * only values derived from the database (keys and ids read in the same
   * batch) may be placed here; a client-provided string never goes here.
   */
  overrides: Partial<
    Record<Exclude<keyof ReturnType<typeof activityEventRow>, "id">, SQL>
  > = {},
) {
  if (
    input.target?.type === "project" &&
    ![
      "project.archived",
      "project.unarchived",
      "project.deleted",
      "project.restored",
    ].includes(input.type)
  ) {
    where = and(
      where,
      sql`exists (select 1 from ${project} as live_project where live_project.id = ${input.target.id} and live_project.workspaceId = ${input.actor.workspaceId} and live_project.deletedAt is null)`,
    ) as SQL
  }
  const row = { ...activityEventRow(input), ...overrides, id: generateId() }
  const fanOut = notificationFanOutForEvent(db, {
    actor: input.actor,
    eventId: row.id,
    now: input.now,
  })
  return {
    claimed: exists(
      db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.id, row.id)),
    ),
    /** Unique to this attempt: its presence after the batch means the claim won. */
    id: row.id,
    insert: insertWhen(db, activityEvent, row, from, where),
    /** Inbox fan-out, retention prune and webhook outbox, to spread at the end of the batch. */
    notify: fanOut.statements,
  }
}

/**
 * An activity insert that only lands when `where` still holds on `from` at
 * the moment the batch reaches it: the event records a change made earlier in
 * the same batch, so a guarded statement that changed nothing leaves no trace.
 */
export function activityWhen(
  db: AppDatabase,
  input: ActivityInput,
  from: SQLiteTable,
  where: SQL,
  overrides: Partial<
    Record<keyof ReturnType<typeof activityEventRow>, SQL>
  > = {},
) {
  return insertWhen(
    db,
    activityEvent,
    { ...activityEventRow(input), ...overrides },
    from,
    where,
  )
}

/**
 * The ids `markdown` mentions that `previous` did not, minus the actor, at
 * most `mentionUserIdsMax`: an edit notifies only the mentions it adds,
 * and nobody is told of their own. Both texts are compared whole before
 * the cap, so reordering mentions that were already there adds nothing.
 */
export function addedMentions(
  actor: Pick<WorkspaceActor, "userId">,
  markdown: string,
  previous = "",
): string[] {
  const before = new Set(previous ? allMentionUserIds(previous) : [])
  return allMentionUserIds(markdown)
    .filter((userId) => userId !== actor.userId && !before.has(userId))
    .slice(0, mentionUserIdsMax)
}

/**
 * The `issue.mentioned` event of one write and its inbox rows
 * (`mentionFanOut`), to place in that write's batch after its own event
 * and before that event's fan-out. The event lands only while `where`
 * holds on `from` (the write's claim), so a lost write mentions nobody,
 * and only when `mentionRecipients` leaves someone to notify: its payload
 * stores the source (`source` + `sourceId`) and those `userIds`, so a
 * later write of the same source never notifies them again. Nothing is
 * written without `userIds`.
 */
export function mentionStatements(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    from: SQLiteTable
    issueId: string
    now: Date
    source: "comment" | "description"
    /** The write's own event, whose audience the mention replaces. */
    sourceEventId?: string
    /** The comment id, or the issue id for its description. */
    sourceId: string
    userIds: string[]
    where: SQL
  },
) {
  if (input.userIds.length === 0) return []
  const activity: ActivityInput = {
    actor: input.actor,
    issueId: input.issueId,
    now: input.now,
    payload: {
      source: input.source,
      sourceEventId: input.sourceEventId,
      sourceId: input.sourceId,
    },
    type: mentionActivityType,
  }
  const event = activityEventRow(activity)
  const stored = JSON.parse(event.payload) as Record<string, string>
  if (stored.sourceId !== input.sourceId) {
    throw new Error("mention source id refused by the payload contract")
  }
  const recipients = mentionRecipients({
    actor: input.actor,
    candidates: input.userIds,
    issueId: input.issueId,
    source: input.source,
    sourceId: input.sourceId,
  })
  const payload = sql`json_object(${sql.join(
    Object.entries(stored).map(([key, value]) => sql`${key}, ${value}`),
    sql`, `,
  )}, ${"userIds"}, (select group_concat(r.userId, ',') from (${recipients}) as r))`
  return [
    activityWhen(
      db,
      activity,
      input.from,
      and(input.where, sql`exists (${recipients})`) as SQL,
      { id: sql`${event.id}`, payload },
    ),
    ...mentionFanOut(db, {
      actor: input.actor,
      eventId: event.id,
      now: input.now,
    }).statements,
  ]
}

/**
 * The `watching` rows a write's new mentions leave (DJA-442: a mention
 * subscribes the mentioned member, `ignoring` still wins), conditioned on
 * the same claim as `mentionStatements`. Placed at the end of the batch,
 * after the write's own fan-out, so the write itself notifies exactly the
 * members it did before; the subscription counts from the next update.
 */
export function mentionWatchStatements(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    from: SQLiteTable
    issueId: string
    now: Date
    userIds: string[]
    where: SQL
  },
) {
  if (input.userIds.length === 0) return []
  return [
    autoWatchStatement(db, {
      actor: input.actor,
      issueId: input.issueId,
      now: input.now,
      userIds: input.userIds,
      when: sql`exists (select 1 from ${input.from} where ${input.where})`,
    }),
  ]
}

/** Refuses more than `issueLabelsMax` distinct labels on one issue. */
function assertLabelCount(count: number) {
  if (count > issueLabelsMax) {
    throw new ValidationError("errors.issue.tooManyLabels")
  }
}

export async function loadIssueInWorkspace(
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

/**
 * Resolves label ids inside the workspace; any id that does not belong there
 * is "not found". Callers decide about `archivedAt` (an archived label may
 * stay on an issue but is never added, see `setIssueLabels`).
 */
export async function loadLabelsInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  labelIds: string[],
) {
  const ids = [...new Set(labelIds)]
  if (ids.length === 0) return []
  // Before any `IN (...)`: the cap protects the statement, not just the state.
  assertLabelCount(ids.length)
  const rows = await db
    .select({
      archivedAt: label.archivedAt,
      color: label.color,
      id: label.id,
      name: label.name,
    })
    .from(label)
    .where(
      and(eq(label.workspaceId, actor.workspaceId), inArray(label.id, ids)),
    )
  if (rows.length !== ids.length) {
    throw new NotFoundError("errors.label.notFound")
  }
  return rows
}

/**
 * Resolves a parent candidate inside the workspace and refuses self-reference
 * and cycles by walking from the candidate up to the root. `issueId` is the
 * issue about to receive the parent; for a new issue there is nothing to
 * collide with, so `null` skips the walk.
 */
async function resolveParent(
  db: AppDatabase,
  actor: WorkspaceActor,
  issueId: string | null,
  parentId: string,
) {
  if (issueId !== null && parentId === issueId) {
    throw new ValidationError("errors.issue.parentSelf")
  }
  const parent = await db.query.issue.findFirst({
    columns: { deletedAt: true, id: true, parentId: true },
    where: and(
      eq(issue.id, parentId),
      eq(issue.workspaceId, actor.workspaceId),
    ),
  })
  if (!parent) throw new NotFoundError("errors.issue.parentInvalid")
  if (parent.deletedAt !== null) {
    throw new ValidationError("errors.issue.deleted")
  }
  if (issueId === null) return parent
  const visited = new Set<string>([parent.id])
  let cursor = parent.parentId
  while (cursor) {
    if (cursor === issueId) {
      throw new ValidationError("errors.issue.parentCycle")
    }
    // A cycle that does not pass through `issueId` cannot exist (the same
    // check ran when it would have been created); the set only guards against
    // rows written outside the commands.
    if (visited.has(cursor)) break
    visited.add(cursor)
    const next = await db.query.issue.findFirst({
      columns: { parentId: true },
      where: and(
        eq(issue.id, cursor),
        eq(issue.workspaceId, actor.workspaceId),
      ),
    })
    cursor = next?.parentId ?? null
  }
  return parent
}

/**
 * Maps a human-facing key such as `PLA-12` to the issue id, scoped to the
 * actor workspace so a key from another workspace never resolves. The
 * issue that carries the key today wins: the current key is looked up
 * first, and the issue's old keys (`issue_key_alias`) are tried only when
 * no issue has the key as its own — when a team key is reused, the key
 * answers the current holder, not the issue that lost it. A moved issue
 * still answers its aliases, with the same `errors.issue.notFound` shape
 * as a key that exists nowhere.
 */
export async function resolveIssueIdByKey(
  db: AppDatabase,
  actor: WorkspaceActor,
  key: string,
) {
  const normalized = key.trim().toUpperCase()
  const inWorkspace = eq(issue.workspaceId, actor.workspaceId)
  const current = normalized
    ? await db.query.issue.findFirst({
        columns: { id: true },
        where: and(inWorkspace, eq(issue.key, normalized)),
      })
    : undefined
  // The alias lookup stays scoped to the actor's workspace, like the
  // current-key lookup: an alias row of another workspace never resolves.
  const byAlias =
    current ||
    (normalized
      ? await db.query.issue.findFirst({
          columns: { id: true },
          where: and(
            inWorkspace,
            sql`exists (
              select 1 from ${issueKeyAlias} as a
              where a.workspaceId = ${actor.workspaceId}
                and a.issueId = ${issue.id}
                and a.key = ${normalized}
            )`,
          ),
        })
      : undefined)
  if (!byAlias) throw new NotFoundError("errors.issue.notFound")
  return byAlias.id
}

/** One id of `moveIssuesToTeam` per write: the batch cap (DJA-639). */
export const issueTeamMoveMax = 200

/**
 * Team moves an issue can hold at once. Every move lands one permanent
 * alias of the old key, so without this cap a shuttle accumulates aliases
 * without bound; at the cap the move is refused and the old keys keep
 * answering through the aliases already there (DJA-639).
 */
export const issueTeamMoveAliasMax = 20

/** The moved row's answer: the new key/number and the old key (the alias). */
export type IssueTeamMoveItem = {
  id: string
  key: string
  number: number
  previousKey: string
}

/**
 * Moves one to 200 issues into another team of the same workspace, in one
 * all-or-nothing `runAtomic` (DJA-639): the destination's sequence jumps by
 * N, each moved issue takes the next numbers in input order with the key
 * `<team key>-<number>`, loses its cycle (cycles belong to one team) and
 * keeps everything else (project, milestone, labels, relations, parent,
 * comments, attachments, subscriptions); each old key lands in
 * `issue_key_alias` with `ON CONFLICT DO NOTHING` and one
 * `issue.team_changed` event per issue goes out through the usual audience
 * and the `issue_updates` preference.
 *
 * The first event doubles as the claim on the observed pre-state (every
 * issue still in its read team and not trashed, the destination team still
 * in the workspace): a statement that misses applies nothing — not even the
 * sequence bump — and the command re-reads and retries, up to
 * `mutationAttempts`, like `createIssue`. Issues already in the destination
 * are ignored; nothing left means nothing written.
 */
export async function moveIssuesToTeam(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueIds: string[]
    now?: Date
    teamId: string
  },
): Promise<{ items: IssueTeamMoveItem[] }> {
  const actor = assertWorkspaceWrite(input.actor)
  const ids = [...new Set(input.issueIds)]
  if (ids.length === 0) return { items: [] }
  if (ids.length > issueTeamMoveMax) {
    throw new ValidationError("errors.issue.tooManyIssues")
  }
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    // One read for the whole batch, in input order: the same refusal as
    // the per-id read (an id outside the workspace answers notFound, a
    // trashed row deleted) without up to 199 extra round trips per attempt.
    const found = await db.query.issue.findMany({
      columns: { deletedAt: true, id: true, key: true, teamId: true },
      where: and(
        eq(issue.workspaceId, actor.workspaceId),
        inArray(issue.id, ids),
      ),
    })
    const byId = new Map(found.map((row) => [row.id, row]))
    const observed: {
      deletedAt: Date | null
      id: string
      key: string
      teamId: string
    }[] = []
    for (const id of ids) {
      const row = byId.get(id)
      if (!row) throw new NotFoundError("errors.issue.notFound")
      observed.push(row)
    }
    for (const row of observed) {
      if (row.deletedAt !== null) {
        throw new ValidationError("errors.issue.deleted")
      }
    }
    const dest = await db.query.team.findFirst({
      where: and(
        eq(team.id, input.teamId),
        eq(team.workspaceId, actor.workspaceId),
      ),
    })
    if (!dest) throw new NotFoundError("errors.team.notFound")
    // Input order keeps the number order; issues already in the destination
    // are out of the move (and of its events, aliases and sequence cost).
    const toMove: { id: string; key: string; teamId: string }[] = []
    for (const row of observed) {
      if (row.teamId !== input.teamId) {
        toMove.push({ id: row.id, key: row.key, teamId: row.teamId })
      }
    }
    if (toMove.length === 0) return { items: [] }

    // The alias cap (DJA-639) is checked before any write: every move
    // leaves one permanent alias behind, so a shuttle at the cap is
    // refused before the claim, the sequence bump or the alias insert.
    const aliasRows = await db
      .select({
        issueId: issueKeyAlias.issueId,
        aliases: sql<number>`count(*)`,
      })
      .from(issueKeyAlias)
      .where(
        and(
          eq(issueKeyAlias.workspaceId, actor.workspaceId),
          inArray(
            issueKeyAlias.issueId,
            toMove.map((row) => row.id),
          ),
        ),
      )
      .groupBy(issueKeyAlias.issueId)
    const aliasCounts = new Map(
      aliasRows.map((row) => [row.issueId, row.aliases] as const),
    )
    for (const row of toMove) {
      if ((aliasCounts.get(row.id) ?? 0) >= issueTeamMoveAliasMax) {
        throw new ValidationError("errors.issue.tooManyTeamMoves")
      }
    }

    const now = input.now ?? new Date()
    const n = toMove.length
    const destInWorkspace = and(
      eq(team.id, input.teamId),
      eq(team.workspaceId, actor.workspaceId),
    ) as SQL
    // Evaluated on the (already bumped) destination row when the batch
    // reaches the statement: the first id takes the first new number. The
    // `cast` keeps the key integer: a driver that binds JS numbers as REAL
    // would otherwise render `AIE-1.0`.
    const toKeyExpr = (offset: number) =>
      sql`${team.key} || '-' || (cast(${team.issueSequence} - ${offset} as integer))`

    const head = toMove[0]
    // The claim re-validates every input issue, not only the ones the move
    // writes: an issue already in the destination must still be there (and
    // untrashed) when the batch runs, or nothing applies and the retry
    // re-reads and names the cause. The alias cap is re-evaluated in the
    // batch too: two concurrent calls that both read nineteen aliases
    // cannot both pass it.
    const claimWhere = and(
      destInWorkspace,
      ...observed.map(
        (obs) =>
          sql`exists (
            select 1 from ${issue} as i
            where i.id = ${obs.id}
              and i.workspaceId = ${actor.workspaceId}
              and i.teamId = ${obs.teamId}
              and i.deletedAt is null
          )`,
      ),
      ...toMove.map(
        (obs) =>
          sql`(select count(*) from ${issueKeyAlias} as a where a.workspaceId = ${actor.workspaceId} and a.issueId = ${obs.id}) < ${issueTeamMoveAliasMax}`,
      ),
    ) as SQL
    const claim = claimEvent(
      db,
      {
        actor,
        issueId: head.id,
        now,
        payload: {
          fromKey: head.key,
          fromTeamId: head.teamId,
          toKey: `${dest.key}-${dest.issueSequence + 1}`,
          toTeamId: input.teamId,
        },
        type: "issue.team_changed",
      },
      team,
      claimWhere,
      {
        // The claim insert is the first statement of the batch, ahead of the
        // team bump: the head takes the first new number, computed from the
        // pre-bump sequence (a racing bump collides on the key's unique
        // index and fails the batch for the retry).
        payload: sql`json_object(
          'fromKey', ${head.key},
          'fromTeamId', ${head.teamId},
          'toKey', ${team.key} || '-' || (cast(${team.issueSequence} + 1 as integer)),
          'toTeamId', ${input.teamId}
        )`,
      },
    )
    const events = toMove.map((obs, i) =>
      i === 0
        ? claim
        : claimEvent(
            db,
            {
              actor,
              issueId: obs.id,
              now,
              payload: {
                fromKey: obs.key,
                fromTeamId: obs.teamId,
                toKey: `${dest.key}-${dest.issueSequence + i + 1}`,
                toTeamId: input.teamId,
              },
              type: "issue.team_changed",
            },
            team,
            and(destInWorkspace, claim.claimed) as SQL,
            {
              // The issue update lands before this event in the batch: its
              // new key is already there when the payload is evaluated (the
              // head's claim insert, by contrast, runs before the bump and
              // computes its key from the pre-bump sequence).
              payload: sql`json_object(
                'fromKey', ${obs.key},
                'fromTeamId', ${obs.teamId},
                'toKey', (select ${issue.key} from ${issue} where ${issue.id} = ${obs.id}),
                'toTeamId', ${input.teamId}
              )`,
            },
          ),
    )
    // One fan-out for the whole batch instead of one per event: the same
    // audience and the same issue_updates preference (the event type is in
    // notificationActivityTypes), with four statements (inbox insert,
    // prune, webhook outbox, Telegram queue) instead of four per event.
    // The predicate names this attempt's own event ids, so a lost claim
    // inserts no event and notifies no one.
    const moveFanOut = notificationFanOut(db, {
      actor,
      events: inArray(
        fanOutEvent.id,
        events.map((event) => event.id),
      ),
      now,
    })
    const written = await runAtomic(db, [
      claim.insert,
      db
        .update(team)
        .set({
          issueSequence: sql`${team.issueSequence} + ${n}`,
          updatedAt: now,
        })
        .where(and(destInWorkspace, claim.claimed)),
      ...toMove.map((_, i) =>
        db
          .update(issue)
          .set({
            cycleId: null,
            key: sql`(
              select ${toKeyExpr(n - 1 - i)}
              from ${team}
              where ${destInWorkspace}
            )`,
            number: sql`(
              select cast(${team.issueSequence} - ${n - 1 - i} as integer)
              from ${team}
              where ${destInWorkspace}
            )`,
            teamId: input.teamId,
            updatedAt: now,
          })
          .where(and(eq(issue.id, toMove[i].id), claim.claimed))
          .returning({ id: issue.id, key: issue.key, number: issue.number }),
      ),
      ...toMove.map((obs) =>
        insertWhen(
          db,
          issueKeyAlias,
          {
            createdAt: now,
            issueId: obs.id,
            key: obs.key,
            workspaceId: actor.workspaceId,
          },
          team,
          and(destInWorkspace, claim.claimed) as SQL,
        ).onConflictDoNothing(),
      ),
      ...events.map((event) => event.insert),
      ...moveFanOut.statements,
    ])
    const rows = written.slice(2, 2 + n) as Array<
      Array<{ id: string; key: string; number: number }>
    >
    // The claim missed between the read and the batch: a re-read names the
    // cause (trash, moved out, team gone) or re-observes and retries.
    if (rows[0]?.length === 0) continue
    return {
      items: toMove.map((obs, i) => ({
        id: obs.id,
        key: rows[i][0].key,
        number: rows[i][0].number,
        previousKey: obs.key,
      })),
    }
  }
  throw new ConflictError()
}

type CreateIssueInput = {
  actor: WorkspaceActor
  assigneeUserId?: string | null
  cycleId?: string | null
  description?: string
  dueDate?: string | null
  estimate?: number | null
  kind?: string
  labelIds?: string[]
  milestoneId?: string | null
  now?: Date
  parentId?: string | null
  priority?: string
  projectId?: string | null
  status?: string
  teamId: string
  title: string
}
type CreatedIssue = { id: string; key: string; number: number }

export async function createIssue(
  db: AppDatabase,
  input: CreateIssueInput,
): Promise<CreatedIssue> {
  const plan = await prepareIssueCreate(db, input)
  const results = await runAtomic(db, plan.statements)
  return plan.finish(results)
}

export async function prepareIssueCreate(
  db: AppDatabase,
  input: CreateIssueInput,
): Promise<PreparedWrite<CreatedIssue>> {
  const actor = assertWorkspaceWrite(input.actor)
  const title = normalizeIssueTitle(input.title)
  const description = normalizeIssueDescription(input.description ?? "")
  const dueDate = parseDueDate(input.dueDate ?? null)
  const estimate = parseEstimate(input.estimate ?? null)
  const labels = await loadLabelsInWorkspace(db, actor, input.labelIds ?? [])
  const archived = labels.find((row) => row.archivedAt !== null)
  if (archived) throw new ValidationError("errors.label.archived")
  const parent = input.parentId
    ? await resolveParent(db, actor, null, input.parentId)
    : null
  const kind: IssueKind = input.kind
    ? isIssueKind(input.kind)
      ? input.kind
      : (() => {
          throw new ValidationError("errors.issue.kindInvalid")
        })()
    : "task"
  const priority: IssuePriority = input.priority
    ? isIssuePriority(input.priority)
      ? input.priority
      : (() => {
          throw new ValidationError("errors.issue.priorityInvalid")
        })()
    : "none"
  // The same guards the separate set/update commands apply, checked up front
  // so the caller gets their error keys from the fresh state. The batch
  // re-checks them below, so a change that lands between this check and the
  // write still leaves nothing behind.
  const assertProject = async () => {
    if (!input.projectId) return
    const row = await db.query.project.findFirst({
      where: and(
        eq(project.id, input.projectId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    })
    if (!row) throw new NotFoundError("errors.project.notFound")
    if (row.deletedAt !== null)
      throw new ValidationError("errors.project.deleted")
  }
  await assertProject()
  const assertMilestone = async () => {
    if (!input.milestoneId) return
    const row = await db.query.milestone.findFirst({
      where: and(
        eq(milestone.id, input.milestoneId),
        eq(milestone.workspaceId, actor.workspaceId),
      ),
    })
    if (!row) throw new NotFoundError("errors.milestone.notFound")
    if (!input.projectId) {
      throw new ValidationError("errors.milestone.projectRequired")
    }
    if (row.projectId !== input.projectId) {
      throw new ValidationError("errors.milestone.projectMismatch")
    }
  }
  await assertMilestone()
  const requestedStatus: IssueStatus = input.status
    ? isIssueStatus(input.status)
      ? input.status
      : (() => {
          throw new ValidationError("errors.issue.statusInvalid")
        })()
    : "todo"
  // Same rule as `setIssueCycle`: an issue placed in a cycle leaves the
  // backlog, so `backlog` + `cycleId` lands as `todo`.
  const status: IssueStatus =
    requestedStatus === "backlog" && input.cycleId ? "todo" : requestedStatus
  const assertAssignee = async () => {
    if (!input.assigneeUserId) return
    const membership = await db.query.workspaceMembership.findFirst({
      where: and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        eq(workspaceMembership.userId, input.assigneeUserId),
      ),
    })
    if (!membership) {
      throw new ForbiddenError("errors.issue.assigneeNotMember")
    }
  }
  await assertAssignee()
  const assertCycle = async () => {
    if (!input.cycleId) return
    const row = await db.query.cycle.findFirst({
      where: and(
        eq(cycle.id, input.cycleId),
        eq(cycle.workspaceId, actor.workspaceId),
      ),
    })
    if (!row) throw new NotFoundError("errors.cycle.notFound")
    if (row.teamId !== input.teamId) {
      throw new ValidationError("errors.cycle.teamMismatch")
    }
    if (row.completedAt !== null) {
      throw new ValidationError("errors.cycle.alreadyCompleted")
    }
  }
  await assertCycle()
  const now = input.now ?? new Date()
  const issueId = generateId()
  const labelIds = labels.map((row) => row.id)
  // Re-checked by the batch itself: every label still in the workspace and
  // active at write time, or nothing happens (no number consumed either).
  const labelsActive =
    labelIds.length === 0
      ? undefined
      : sql`(select count(*) from ${label} as l where l.id in ${labelIds} and l.workspaceId = ${actor.workspaceId} and l.archivedAt is null) = ${labelIds.length}`
  // The write-time conditions of the separate commands (project in the
  // workspace, milestone of that project, live member, open cycle of the
  // team), pinned to the values this insert writes: the issue row those
  // guards correlate against does not exist yet inside its own insert.
  const projectInWorkspace = input.projectId
    ? sql`exists (select 1 from ${project} as p where p.id = ${input.projectId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`
    : undefined
  const milestoneOfInputProject = input.milestoneId
    ? sql`exists (select 1 from ${milestone} as m where m.id = ${input.milestoneId} and m.workspaceId = ${actor.workspaceId} and m.projectId = ${input.projectId})`
    : undefined
  const assigneeMember = input.assigneeUserId
    ? sql`exists (select 1 from ${workspaceMembership} as m where m.workspaceId = ${actor.workspaceId} and m.userId = ${input.assigneeUserId})`
    : undefined
  const openCycleOfInputTeam = input.cycleId
    ? sql`exists (select 1 from ${cycle} as c where c.id = ${input.cycleId} and c.workspaceId = ${actor.workspaceId} and c.teamId = ${input.teamId} and c.completedAt is null)`
    : undefined
  // The parent, when given, must still be alive and in the workspace at
  // write time: a trash landing after `resolveParent` loses the whole batch
  // and the fresh re-read below names it `errors.issue.deleted`.
  const parentAliveInWorkspace = input.parentId
    ? sql`exists (select 1 from ${issue} as p where p.id = ${input.parentId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`
    : undefined
  const teamInWorkspace = and(
    eq(team.id, input.teamId),
    eq(team.workspaceId, actor.workspaceId),
    labelsActive,
    projectInWorkspace,
    milestoneOfInputProject,
    assigneeMember,
    openCycleOfInputTeam,
    parentAliveInWorkspace,
  ) as SQL
  const created = eq(issue.id, issueId)

  // One batch: the sequence bump, the issue (key and number read from the
  // bumped team row), its labels and `issue.created` all land or none does.
  // Each placement field adds its own event and inbox fan-out (so creating
  // with an assignee notifies like `assignIssue` does) guarded by the issue
  // landing: the trail and the notifications of a placed create are exactly
  // the ones the separate calls would leave.
  // Column order follows the table definition (`insertWhen` maps positionally).
  const projectEvent = input.projectId
    ? claimEvent(
        db,
        {
          actor,
          issueId,
          now,
          payload: { from: "", to: input.projectId },
          type: "issue.project_changed",
        },
        issue,
        created,
      )
    : null
  const milestoneEvent = input.milestoneId
    ? claimEvent(
        db,
        {
          actor,
          issueId,
          now,
          payload: { from: "", to: input.milestoneId },
          type: "issue.milestone_changed",
        },
        issue,
        created,
      )
    : null
  // `todo` is the value the row already has: the separate command is a
  // no-op then, so no event either.
  const statusEvent =
    status !== "todo"
      ? claimEvent(
          db,
          {
            actor,
            issueId,
            now,
            payload: { from: "todo", to: status },
            type: "issue.status_changed",
          },
          issue,
          created,
        )
      : null
  const assignedEvent = input.assigneeUserId
    ? claimEvent(
        db,
        {
          actor,
          issueId,
          now,
          payload: { assigneeUserId: input.assigneeUserId },
          type: "issue.assigned",
        },
        issue,
        created,
      )
    : null
  const cycleEvent = input.cycleId
    ? claimEvent(
        db,
        {
          actor,
          issueId,
          now,
          payload: { from: "", to: input.cycleId },
          type: "issue.cycle_changed",
        },
        issue,
        created,
      )
    : null
  const createMentions = addedMentions(actor, description)
  const placementEvents = [
    projectEvent,
    milestoneEvent,
    statusEvent,
    assignedEvent,
    cycleEvent,
  ]
  const statements = [
    db
      .update(team)
      .set({ issueSequence: sql`${team.issueSequence} + 1`, updatedAt: now })
      .where(teamInWorkspace),
    insertWhen(
      db,
      issue,
      {
        archivedAt: null,
        assigneeUserId: input.assigneeUserId ?? null,
        createdAt: now,
        createdByUserId: actor.userId,
        cycleId: input.cycleId ?? null,
        deletedAt: null,
        deletedByUserId: null,
        description,
        dueDate,
        estimate,
        id: issueId,
        key: sql`${team.key} || '-' || ${team.issueSequence}`,
        kind,
        milestoneId: input.milestoneId ?? null,
        number: team.issueSequence,
        parentId: parent?.id ?? null,
        projectId: input.projectId ?? null,
        priority,
        status,
        teamId: input.teamId,
        title,
        updatedAt: now,
        workspaceId: actor.workspaceId,
      },
      team,
      teamInWorkspace,
    ).returning({ id: issue.id, key: issue.key, number: issue.number }),
    ...labels.map((row) =>
      insertWhen(
        db,
        issueLabel,
        { createdAt: now, issueId, labelId: row.id },
        label,
        and(
          eq(label.id, row.id),
          eq(label.workspaceId, actor.workspaceId),
          isNull(label.archivedAt),
          sql`exists (select 1 from ${issue} where ${created})`,
        ) as SQL,
      ),
    ),
    activityWhen(
      db,
      { actor, issueId, now, type: "issue.created" },
      issue,
      created,
    ),
    ...mentionStatements(db, {
      actor,
      from: issue,
      issueId,
      now,
      source: "description",
      sourceId: issueId,
      userIds: createMentions,
      where: created,
    }),
    ...placementEvents.flatMap((event) =>
      event ? [event.insert, ...event.notify] : [],
    ),
    // DJA-442: the assignee and the mentioned members start watching.
    ...(assignedEvent && input.assigneeUserId
      ? [
          autoWatchStatement(db, {
            actor,
            issueId,
            now,
            userIds: [input.assigneeUserId],
            when: assignedEvent.claimed,
          }),
        ]
      : []),
    ...mentionWatchStatements(db, {
      actor,
      from: issue,
      issueId,
      now,
      userIds: createMentions,
      where: created,
    }),
  ]
  const diagnose = async () => {
    const [allowed] = await db
      .select({ id: team.id })
      .from(team)
      .where(teamInWorkspace)
      .limit(1)
    if (allowed) return
    // Nothing landed: name the guard that failed from the fresh state.
    if (input.parentId) {
      const freshParent = await db.query.issue.findFirst({
        columns: { deletedAt: true, id: true },
        where: and(
          eq(issue.id, input.parentId),
          eq(issue.workspaceId, actor.workspaceId),
        ),
      })
      if (!freshParent) throw new NotFoundError("errors.issue.parentInvalid")
      if (freshParent.deletedAt !== null) {
        throw new ValidationError("errors.issue.deleted")
      }
    }
    const fresh = await loadLabelsInWorkspace(db, actor, labelIds)
    if (fresh.some((entry) => entry.archivedAt !== null)) {
      throw new ValidationError("errors.label.archived")
    }
    await assertProject()
    await assertMilestone()
    await assertAssignee()
    await assertCycle()
    throw new NotFoundError("errors.team.notFound")
  }
  return {
    id: issueId,
    statements,
    succeeded: sql`exists (select 1 from ${issue} where ${issue.id} = ${issueId} and ${issue.workspaceId} = ${actor.workspaceId} and ${issue.teamId} = ${input.teamId} and ${issue.deletedAt} is null)`,
    diagnose,
    rethrow: async (error) => {
      throw error
    },
    finish: async (results) => {
      const row = (results[1] as CreatedIssue[])[0]
      if (!row) {
        await diagnose()
        throw new NotFoundError("errors.team.notFound")
      }
      return { id: row.id, key: row.key, number: row.number }
    },
  }
}

const parentIssue = alias(issue, "parent")

const priorityRank = sql<number>`case ${issue.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`

// Every auxiliary read repeats the workspace predicate: the FKs alone do not
// keep both ends of a link in one tenant, so nothing is trusted by id only.
// Direct children that still count: a canceled sub-issue leaves the total
// ("1/2", not "1/3"), and a trashed one leaves it entirely (the trash is
// the only read where it shows). `getIssue` counts the same way.
const subIssueCount = sql<number>`(select count(*) from ${issue} as s where s.parentId = ${issue.id} and s.workspaceId = ${issue.workspaceId} and s.deletedAt is null and s.status <> 'canceled')`
const subIssueDoneCount = sql<number>`(select count(*) from ${issue} as s where s.parentId = ${issue.id} and s.workspaceId = ${issue.workspaceId} and s.deletedAt is null and s.status = 'done')`
// A blocker stops counting once it is closed (done or canceled) or trashed.
const blockedByCount = sql<number>`(select count(*) from ${issueRelation} as r join ${issue} as b on b.id = r.issueId and b.workspaceId = r.workspaceId where r.relatedIssueId = ${issue.id} and r.workspaceId = ${issue.workspaceId} and r.type = 'blocks' and b.status not in ('done', 'canceled') and b.deletedAt is null)`
// Outgoing `blocks` toward an issue that is still open (BR-PAR-039);
// a trashed target no longer blocks.
const blocking = sql<number>`case when exists (select 1 from ${issueRelation} as r join ${issue} as t on t.id = r.relatedIssueId and t.workspaceId = r.workspaceId where r.issueId = ${issue.id} and r.workspaceId = ${issue.workspaceId} and r.type = 'blocks' and t.status not in ('done', 'canceled') and t.deletedAt is null) then 1 else 0 end`

const asFlag = (value: unknown) => Number(value) === 1

/**
 * Every filter of `IssueQuery` as SQL, AND-ed together. Only mapped columns
 * appear here: the query values are closed enums or ids, never column names.
 */
function issueQueryConditions(
  db: AppDatabase,
  actor: WorkspaceActor,
  query: IssueQuery,
  today?: string,
): SQL[] {
  // Deduplicated here too: programmatic callers (MCP, project lists) skip
  // the schema, and every value below becomes one bound parameter.
  const unique = (values: readonly string[] | undefined) =>
    values ? [...new Set(values)] : []
  const lists = {
    assignee: unique(query.assignee),
    createdBy: unique(query.createdBy),
    cycle: unique(query.cycle),
    label: unique(query.label),
    milestone: unique(query.milestone),
    priority: unique(query.priority),
    project: unique(query.project),
    status: unique(query.status),
    subscribed: unique(query.subscribed),
  }
  const idCount =
    lists.assignee.length +
    lists.createdBy.length +
    lists.cycle.length +
    lists.label.length +
    lists.milestone.length +
    lists.project.length +
    lists.subscribed.length
  // workspace + team + limit + the workspace of the cycle join, then one
  // bind per value (labels add the workspace of their join, `current` binds
  // today's date twice); D1 caps a statement at 100.
  const bindCount =
    4 +
    idCount +
    lists.status.length +
    lists.priority.length +
    (lists.label.length > 0 ? 1 : 0) +
    (lists.cycle.includes(cycleCurrent) ? 2 : 0)
  if (idCount > issueQueryIdsMax || bindCount > issueQueryBindsMax) {
    throw new ValidationError("errors.issue.queryTooLarge")
  }
  // "is not" (BR-PAR-051) is the exact complement of "is": on a nullable
  // column a null row is "not X" for every X, so the negated predicate names
  // the null case itself instead of leaving it to SQL's three-valued `NOT IN`.
  const negated = (dimension: NegatableDimension) =>
    query.not?.includes(dimension) ?? false
  /** `column IN ids`, or its complement with nulls counted as "not in". */
  const inIds = (
    column: SQLiteColumn,
    ids: string[],
    exclude: boolean,
    nullable: boolean,
  ): SQL => {
    if (!exclude) return inArray(column, ids)
    const outside = notInArray(column, ids)
    return nullable ? (or(isNull(column), outside) as SQL) : outside
  }
  const conditions: SQL[] = [eq(issue.workspaceId, actor.workspaceId)]
  // Lifecycle visibility (trash and archive): the trash lists only trashed
  // rows; every other read drops them, and the live read also drops archived
  // rows unless `archived: true`. A trashed archived issue is in the trash
  // alone: `deleted` wins over `archived`.
  if (query.deleted === true) {
    conditions.push(isNotNull(issue.deletedAt))
  } else {
    conditions.push(isNull(issue.deletedAt))
    if (query.archived !== true) conditions.push(isNull(issue.archivedAt))
  }
  if (query.team) conditions.push(eq(issue.teamId, query.team))
  if (lists.status.length) {
    conditions.push(inIds(issue.status, lists.status, negated("status"), false))
  }
  if (lists.priority.length) {
    conditions.push(
      inIds(issue.priority, lists.priority, negated("priority"), false),
    )
  }
  if (lists.project.length) {
    conditions.push(
      inIds(issue.projectId, lists.project, negated("project"), true),
    )
  }
  if (lists.milestone.length) {
    // Same nullable complement as project: a missing milestone is "not" every id.
    conditions.push(
      inIds(issue.milestoneId, lists.milestone, negated("milestone"), true),
    )
  }
  if (lists.assignee.length) {
    const exclude = negated("assignee")
    const userIds: string[] = []
    let unassigned = false
    for (const value of lists.assignee) {
      if (value === assigneeUnassigned) unassigned = true
      else userIds.push(value === assigneeMe ? actor.userId : value)
    }
    const parts: SQL[] = []
    if (exclude) {
      // Complement of "unassigned OR in ids": assigned (when `unassigned` is
      // named) and, when ids are named, to none of them; a null assignee
      // counts as "not those ids" only if `unassigned` was not named.
      if (unassigned) parts.push(isNotNull(issue.assigneeUserId))
      if (userIds.length > 0) {
        parts.push(
          unassigned
            ? notInArray(issue.assigneeUserId, userIds)
            : inIds(issue.assigneeUserId, userIds, true, true),
        )
      }
      const assigneeCondition = and(...parts)
      if (assigneeCondition) conditions.push(assigneeCondition)
    } else {
      if (unassigned) parts.push(isNull(issue.assigneeUserId))
      if (userIds.length > 0) {
        parts.push(inArray(issue.assigneeUserId, userIds))
      }
      const assigneeCondition = or(...parts)
      if (assigneeCondition) conditions.push(assigneeCondition)
    }
  }
  if (lists.createdBy.length) {
    conditions.push(
      inArray(issue.createdByUserId, memberIds(lists.createdBy, actor)),
    )
  }
  if (lists.subscribed.length) {
    conditions.push(subscribedTo(memberIds(lists.subscribed, actor)))
  }
  if (lists.label.length) {
    const labelled = db
      .select({ issueId: issueLabel.issueId })
      .from(issueLabel)
      .innerJoin(
        label,
        and(
          eq(label.id, issueLabel.labelId),
          eq(label.workspaceId, actor.workspaceId),
        ),
      )
      .where(
        and(
          eq(issueLabel.issueId, issue.id),
          inArray(issueLabel.labelId, lists.label),
        ),
      )
    // "is not" on labels: NOT EXISTS those labels (an unlabelled issue passes).
    conditions.push(negated("label") ? notExists(labelled) : exists(labelled))
  }
  if (query.showSubIssues === false) conditions.push(isNull(issue.parentId))
  if (lists.cycle.length) {
    const exclude = negated("cycle")
    const cycleIds: string[] = []
    let none = false
    let current = false
    for (const value of lists.cycle) {
      if (value === cycleNone) none = true
      else if (value === cycleCurrent) current = true
      else cycleIds.push(value)
    }
    const parts: SQL[] = []
    if (exclude) {
      // Complement of "none OR current OR in ids"; `IN (subquery)` on a null
      // cycle is unknown in SQL, so the null case is spelled out.
      if (none) parts.push(isNotNull(issue.cycleId))
      if (current) {
        parts.push(
          none
            ? not(inCurrentCycle(today))
            : (or(isNull(issue.cycleId), not(inCurrentCycle(today))) as SQL),
        )
      }
      if (cycleIds.length > 0) {
        parts.push(
          none
            ? notInArray(issue.cycleId, cycleIds)
            : inIds(issue.cycleId, cycleIds, true, true),
        )
      }
      const cycleCondition = and(...parts)
      if (cycleCondition) conditions.push(cycleCondition)
    } else {
      if (none) parts.push(isNull(issue.cycleId))
      if (current) parts.push(inCurrentCycle(today))
      if (cycleIds.length > 0) parts.push(inArray(issue.cycleId, cycleIds))
      const cycleCondition = or(...parts)
      if (cycleCondition) conditions.push(cycleCondition)
    }
  }
  return conditions
}

/**
 * The issue sits in the active cycle of its own team: the open cycle whose
 * dates contain `today` (`YYYY-MM-DD`; defaults to the UTC date on the
 * server). Correlated on `teamId`, so one predicate serves every team.
 */
/** `"me"` becomes the actor; every other token is a member id. */
function memberIds(values: readonly string[], actor: WorkspaceActor): string[] {
  return values.map((value) => (value === assigneeMe ? actor.userId : value))
}

/**
 * Still a member, and following this issue: in its effective audience
 * (assignee, creator, comment author or `watching`, DJA-442) or lead of the
 * issue's project (BR-PAR-036), and never while `ignoring` it, which wins
 * over every other link. Leaving the workspace drops the membership row, so
 * a former member stops matching even while their comment or
 * `createdByUserId` remains.
 */
function subscribedTo(userIds: string[]): SQL {
  const ids = sql.join(
    userIds.map((id) => sql`${id}`),
    sql`, `,
  )
  const ref = { issueId: issue.id, workspaceId: issue.workspaceId }
  return sql`exists (
    select 1 from ${workspaceMembership} as m
    where m.workspaceId = ${issue.workspaceId}
      and m.userId in (${ids})
      and m.userId in (
        ${issueAudienceUserIds(ref)}
        union ${issueProjectLeadUserIds({
          projectId: issue.projectId,
          workspaceId: issue.workspaceId,
        })}
      )
      and m.userId not in (${issueSubscriptionUserIds(ref, "ignoring")})
  )`
}

function inCurrentCycle(today: string = todayIsoDate()): SQL {
  return sql`${issue.cycleId} in (select c.id from ${cycle} as c where c.teamId = ${issue.teamId} and c.workspaceId = ${issue.workspaceId} and c.completedAt is null and c.startDate <= ${today} and c.endDate >= ${today})`
}

function issueQueryOrder(order: IssueQuery["order"]): SQL[] {
  switch (order) {
    case "created":
      return [desc(issue.createdAt)]
    case "priority":
      return [asc(priorityRank), desc(issue.updatedAt)]
    case "dueDate":
      return [
        sql`${issue.dueDate} is null`,
        asc(issue.dueDate),
        desc(issue.updatedAt),
      ]
    default:
      return [desc(issue.updatedAt)]
  }
}

export type IssueLabelView = { color: string; id: string; name: string }

/**
 * One row of `listIssues`: the shape the list, the board cards and MCP
 * `list_issues` share. Beside the issue columns it carries, per row and
 * without extra statements, the assignee (`assigneeName`; initials are
 * derived on the client with `initials()` from `lib/avatar`), the parent
 * key, the project name, the milestone id and name, the cycle number and name, `labels` sorted by
 * name, `subIssueCount`/`subIssueDoneCount` (canceled children excluded
 * from the total), `blockedByCount` (open blockers only), `blocking`
 * (this row blocks an issue that is not done or canceled) and
 * `inCurrentCycle` (its cycle is the open one covering `today`).
 */
export type IssueListRow = Awaited<ReturnType<typeof listIssues>>[number]

/**
 * The issue list behind list, board, project and cycle views. Filters
 * run in SQL; labels come from one extra query over the same predicate and
 * page, so the cost is two statements whatever the page size. `limit` is
 * clamped to `issueListLimitMax`, which is also the default.
 */
export async function listIssues(
  db: AppDatabase,
  actor: WorkspaceActor,
  query: IssueQuery = {},
  options: {
    limit?: number
    /** Civil date behind `cycle: ["current"]`; defaults to the UTC date. */
    today?: string
  } = {},
) {
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? issueListLimitMax)),
    issueListLimitMax,
  )
  const today = options.today ?? todayIsoDate()
  const conditions = issueQueryConditions(db, actor, query, today)
  const order = issueQueryOrder(query.order)
  const rows = await db
    .select({
      assigneeEmail: user.email,
      assigneeImage: user.image,
      assigneeKind: user.kind,
      assigneeName: user.name,
      assigneeUserId: issue.assigneeUserId,
      blockedByCount: blockedByCount.mapWith(Number),
      blocking: blocking.mapWith(asFlag),
      createdAt: issue.createdAt,
      createdByUserId: issue.createdByUserId,
      cycleId: issue.cycleId,
      // Number and name of the issue's cycle, for the list grouped by cycle.
      cycleName: cycle.name,
      cycleNumber: cycle.number,
      dueDate: issue.dueDate,
      estimate: issue.estimate,
      id: issue.id,
      inCurrentCycle:
        sql<number>`case when ${inCurrentCycle(today)} then 1 else 0 end`.mapWith(
          asFlag,
        ),
      key: issue.key,
      kind: issue.kind,
      milestoneId: issue.milestoneId,
      milestoneName: milestone.name,
      parentId: issue.parentId,
      parentKey: parentIssue.key,
      priority: issue.priority,
      projectId: issue.projectId,
      projectName: project.name,
      status: issue.status,
      subIssueCount: subIssueCount.mapWith(Number),
      subIssueDoneCount: subIssueDoneCount.mapWith(Number),
      teamId: issue.teamId,
      title: issue.title,
      updatedAt: issue.updatedAt,
    })
    .from(issue)
    .leftJoin(user, eq(user.id, issue.assigneeUserId))
    .leftJoin(
      project,
      and(
        isNull(project.deletedAt),
        eq(project.id, issue.projectId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    )
    .leftJoin(
      milestone,
      and(
        eq(milestone.id, issue.milestoneId),
        eq(milestone.workspaceId, actor.workspaceId),
      ),
    )
    .leftJoin(
      parentIssue,
      and(
        eq(parentIssue.id, issue.parentId),
        eq(parentIssue.workspaceId, actor.workspaceId),
        // A trashed parent is absent from every read except the trash and its
        // own page: the child keeps the FK, the reference simply does not join.
        isNull(parentIssue.deletedAt),
      ),
    )
    .leftJoin(
      cycle,
      and(
        eq(cycle.id, issue.cycleId),
        eq(cycle.workspaceId, actor.workspaceId),
      ),
    )
    .where(and(...conditions))
    .orderBy(...order)
    .limit(limit)
  if (rows.length === 0) return []
  const labelRows = await db
    .select({
      color: label.color,
      id: label.id,
      issueId: issueLabel.issueId,
      name: label.name,
    })
    .from(issueLabel)
    .innerJoin(
      label,
      and(
        eq(label.id, issueLabel.labelId),
        eq(label.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      inArray(
        issueLabel.issueId,
        db
          .select({ id: issue.id })
          .from(issue)
          .where(and(...conditions))
          .orderBy(...order)
          .limit(limit),
      ),
    )
    .orderBy(asc(label.name))
  const labelsByIssue = new Map<string, IssueLabelView[]>()
  for (const row of labelRows) {
    const list = labelsByIssue.get(row.issueId) ?? []
    list.push({ color: row.color, id: row.id, name: row.name })
    labelsByIssue.set(row.issueId, list)
  }
  return rows.map((row) => ({
    ...row,
    labels: labelsByIssue.get(row.id) ?? [],
  }))
}

export type IssueRelationView = {
  /** `outgoing`: this issue is the subject (blocks X); `incoming`: it is X. */
  direction: "incoming" | "outgoing"
  id: string
  issue: { id: string; key: string; status: string; title: string }
  type: RelationType
}

/**
 * Both directions of every relation touching `issueId`, oldest first. Only
 * rows of `workspaceId` whose other end lives there too are returned.
 */
export async function loadRelationsForIssue(
  db: AppDatabase,
  workspaceId: string,
  issueId: string,
): Promise<IssueRelationView[]> {
  const other = alias(issue, "other")
  const otherId = sql`case when ${issueRelation.issueId} = ${issueId} then ${issueRelation.relatedIssueId} else ${issueRelation.issueId} end`
  const rows = await db
    .select({
      createdAt: issueRelation.createdAt,
      direction: sql<string>`case when ${issueRelation.issueId} = ${issueId} then 'outgoing' else 'incoming' end`,
      id: issueRelation.id,
      otherId: other.id,
      otherKey: other.key,
      otherStatus: other.status,
      otherTitle: other.title,
      type: issueRelation.type,
    })
    .from(issueRelation)
    .innerJoin(
      other,
      and(
        eq(other.id, otherId),
        eq(other.workspaceId, workspaceId),
        // The other end in the trash is absent from this read; the relation
        // row itself stays untouched until the issue is restored.
        isNull(other.deletedAt),
      ),
    )
    .where(
      and(
        eq(issueRelation.workspaceId, workspaceId),
        or(
          eq(issueRelation.issueId, issueId),
          eq(issueRelation.relatedIssueId, issueId),
        ),
      ),
    )
    .orderBy(asc(issueRelation.createdAt))
  return rows.map((row) => ({
    direction: row.direction === "outgoing" ? "outgoing" : "incoming",
    id: row.id,
    issue: {
      id: row.otherId,
      key: row.otherKey,
      status: row.otherStatus,
      title: row.otherTitle,
    },
    type: row.type as RelationType,
  }))
}

export async function getIssue(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string },
) {
  const row = await loadIssueInWorkspace(db, input.actor, input.issueId)
  const userIds = [row.assigneeUserId, row.createdByUserId].filter(
    (value): value is string => value !== null,
  )
  const [
    users,
    teamRow,
    projectRow,
    parent,
    subIssues,
    labels,
    relations,
    cycleRow,
    milestoneRow,
  ] = await Promise.all([
    userIds.length > 0
      ? db.query.user.findMany({
          columns: {
            email: true,
            id: true,
            image: true,
            kind: true,
            name: true,
          },
          where: inArray(user.id, userIds),
        })
      : [],
    db.query.team.findFirst({
      where: and(
        eq(team.id, row.teamId),
        eq(team.workspaceId, input.actor.workspaceId),
      ),
    }),
    row.projectId
      ? db.query.project.findFirst({
          where: and(
            isNull(project.deletedAt),
            eq(project.id, row.projectId),
            eq(project.workspaceId, input.actor.workspaceId),
          ),
        })
      : null,
    row.parentId
      ? db.query.issue.findFirst({
          columns: { id: true, key: true, title: true },
          where: and(
            eq(issue.id, row.parentId),
            eq(issue.workspaceId, input.actor.workspaceId),
            // A trashed parent is not part of the child's read: the FK stays,
            // the reference resolves to null until the parent is restored.
            isNull(issue.deletedAt),
          ),
        })
      : null,
    db
      .select({
        assigneeUserId: issue.assigneeUserId,
        id: issue.id,
        key: issue.key,
        priority: issue.priority,
        status: issue.status,
        title: issue.title,
      })
      .from(issue)
      .where(
        and(
          eq(issue.parentId, row.id),
          eq(issue.workspaceId, input.actor.workspaceId),
          isNull(issue.deletedAt),
        ),
      )
      .orderBy(asc(issue.createdAt)),
    db
      .select({ color: label.color, id: label.id, name: label.name })
      .from(issueLabel)
      .innerJoin(
        label,
        and(
          eq(label.id, issueLabel.labelId),
          eq(label.workspaceId, input.actor.workspaceId),
        ),
      )
      .where(eq(issueLabel.issueId, row.id))
      .orderBy(asc(label.name)),
    loadRelationsForIssue(db, input.actor.workspaceId, row.id),
    row.cycleId
      ? db.query.cycle.findFirst({
          columns: { id: true, name: true, number: true },
          where: and(
            eq(cycle.id, row.cycleId),
            eq(cycle.workspaceId, input.actor.workspaceId),
          ),
        })
      : null,
    row.milestoneId
      ? db.query.milestone.findFirst({
          columns: { name: true },
          where: and(
            eq(milestone.id, row.milestoneId),
            eq(milestone.workspaceId, input.actor.workspaceId),
          ),
        })
      : null,
  ])
  const assignee = users.find((entry) => entry.id === row.assigneeUserId)
  const createdBy = users.find((entry) => entry.id === row.createdByUserId)
  return {
    ...row,
    assigneeEmail: assignee?.email ?? null,
    assigneeImage: assignee?.image ?? null,
    assigneeKind: assignee?.kind ?? null,
    assigneeName: assignee?.name ?? null,
    createdByImage: createdBy?.image ?? null,
    createdByKind: createdBy?.kind ?? null,
    createdByName: createdBy?.name ?? null,
    cycle: cycleRow ?? null,
    descriptionHash: await contentHash(row.description),
    labels: labels as IssueLabelView[],
    milestoneName: milestoneRow?.name ?? null,
    parent: parent ?? null,
    projectName: projectRow?.name ?? null,
    relations,
    // Same rule as the list: canceled children are out of the total.
    subIssueCount: subIssues.filter((entry) => entry.status !== "canceled")
      .length,
    subIssueDoneCount: subIssues.filter((entry) => entry.status === "done")
      .length,
    subIssues,
    teamKey: teamRow?.key ?? "",
    teamName: teamRow?.name ?? "",
  }
}

/**
 * Title and description in one guarded batch: the title event (or the
 * description one when only that changed) claims the row on both observed
 * values, the update and the second event are conditioned on the claim, and
 * a miss re-reads and retries from the fresh content (last writer wins).
 */
export async function updateIssueContent(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    description?: string
    expectedDescriptionHash?: string
    issueId: string
    now?: Date
    title?: string
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const title =
    input.title === undefined ? undefined : normalizeIssueTitle(input.title)
  const description =
    input.description === undefined
      ? undefined
      : normalizeIssueDescription(input.description)
  let current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    if (
      description !== undefined &&
      input.expectedDescriptionHash !== undefined &&
      (await contentHash(current.description)) !== input.expectedDescriptionHash
    ) {
      throw new ConflictError("errors.common.staleContent")
    }
    const nextTitle = title ?? current.title
    const nextDescription = description ?? current.description
    const titleChanged = nextTitle !== current.title
    const descriptionChanged = nextDescription !== current.description
    if (!titleChanged && !descriptionChanged) {
      return { description: nextDescription, id: current.id, title: nextTitle }
    }
    const now = input.now ?? new Date()
    const observed = and(
      eq(issue.id, current.id),
      eq(issue.workspaceId, actor.workspaceId),
      isNull(issue.deletedAt),
      eq(issue.title, current.title),
      eq(issue.description, current.description),
    ) as SQL
    // The title event claims the row; the description one rides on the
    // claim (or claims itself when only the description changed).
    const titleEvent = titleChanged
      ? claimEvent(
          db,
          {
            actor,
            issueId: current.id,
            now,
            payload: { from: current.title, to: nextTitle },
            type: "issue.title_changed",
          },
          issue,
          observed,
        )
      : null
    const descriptionEvent = descriptionChanged
      ? claimEvent(
          db,
          {
            actor,
            issueId: current.id,
            now,
            type: "issue.description_changed",
          },
          issue,
          titleEvent
            ? (and(eq(issue.id, current.id), titleEvent.claimed) as SQL)
            : observed,
        )
      : null
    const claim = (titleEvent ?? descriptionEvent) as ReturnType<
      typeof claimEvent
    >
    const descriptionMentions = descriptionEvent
      ? addedMentions(actor, nextDescription, current.description)
      : []
    const descriptionClaimed = descriptionEvent
      ? (and(eq(issue.id, current.id), descriptionEvent.claimed) as SQL)
      : undefined
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(issue)
        .set({ description: nextDescription, title: nextTitle, updatedAt: now })
        .where(and(eq(issue.id, current.id), claim.claimed))
        .returning({ id: issue.id }),
      ...(titleEvent && descriptionEvent ? [descriptionEvent.insert] : []),
      // Before the description change's fan-out: a mentioned member of the
      // audience gets the mention instead.
      ...(descriptionEvent && descriptionClaimed
        ? mentionStatements(db, {
            actor,
            from: issue,
            issueId: current.id,
            now,
            source: "description",
            sourceEventId: descriptionEvent.id,
            sourceId: current.id,
            userIds: descriptionMentions,
            where: descriptionClaimed,
          })
        : []),
      ...claim.notify,
      ...(titleEvent && descriptionEvent ? descriptionEvent.notify : []),
      ...(descriptionClaimed
        ? mentionWatchStatements(db, {
            actor,
            from: issue,
            issueId: current.id,
            now,
            userIds: descriptionMentions,
            where: descriptionClaimed,
          })
        : []),
    ])
    if (updated.length === 1) {
      return { description: nextDescription, id: current.id, title: nextTitle }
    }
    current = await loadIssueInWorkspace(db, actor, current.id)
    assertIssueNotDeleted(current)
  }
  throw new ConflictError()
}

export async function updateIssueStatus(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string; now?: Date; status: string },
) {
  const actor = assertWorkspaceWrite(input.actor)
  if (!isIssueStatus(input.status)) {
    throw new ValidationError("errors.issue.statusInvalid")
  }
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  const status = input.status as IssueStatus
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "status",
    format: (value) => value,
    now: input.now,
    type: "issue.status_changed",
    value: status,
  })
  return { id: current.id, status: written.status }
}

export async function updateIssuePriority(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    now?: Date
    priority: string
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  if (!isIssuePriority(input.priority)) {
    throw new ValidationError("errors.issue.priorityInvalid")
  }
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "priority",
    format: (value) => value,
    now: input.now,
    type: "issue.priority_changed",
    value: input.priority,
  })
  return { id: current.id, priority: written.priority }
}

export async function assignIssue(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    assigneeUserId: string | null
    issueId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  const assertMember = async () => {
    if (!input.assigneeUserId) return
    const membership = await db.query.workspaceMembership.findFirst({
      where: and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        eq(workspaceMembership.userId, input.assigneeUserId),
      ),
    })
    if (!membership) {
      throw new ForbiddenError("errors.issue.assigneeNotMember")
    }
  }
  await assertMember()
  // The membership is re-checked by the batch itself: a removal that lands
  // after the lookup above leaves nothing to assign to, and no event.
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "assigneeUserId",
    format: (value) => value ?? "",
    guard: input.assigneeUserId
      ? sql`exists (select 1 from ${workspaceMembership} as m where m.workspaceId = ${actor.workspaceId} and m.userId = ${input.assigneeUserId})`
      : undefined,
    now: input.now,
    payload: () => ({ assigneeUserId: input.assigneeUserId ?? "" }),
    recheck: assertMember,
    type: "issue.assigned",
    value: input.assigneeUserId,
  })
  return { assigneeUserId: written.assigneeUserId, id: current.id }
}

/**
 * Refuses a write that targets an issue already in the trash. Every write
 * command checks it after loading the row (and the guarded batches re-check
 * `deletedAt is null` at write time, so a trash that lands between the load
 * and the batch leaves nothing behind); `restoreIssue` is the only
 * lifecycle command that touches a trashed row.
 */
export function assertIssueNotDeleted(current: {
  deletedAt: Date | null
}): void {
  if (current.deletedAt !== null) {
    throw new ValidationError("errors.issue.deleted")
  }
}

/** Scalar columns of `issue` written through `writeIssueProperty`. */
export type IssuePropertyField =
  | "assigneeUserId"
  | "dueDate"
  | "estimate"
  | "priority"
  | "projectId"
  | "status"

/** Rounds of "claim, miss, re-read" before a write gives up. */
const mutationAttempts = 3

/**
 * Writes one scalar property with its event as a claim on the value observed
 * at load (plus any `guard`, re-evaluated by the batch): mutation, event and
 * inbox fan-out land in one batch or not at all. A concurrent write to the
 * same property makes the claim miss; the row is then re-read (`recheck`
 * names a failed guard precisely) and the write retried from the fresh
 * value, so the event's `from` always names the value it replaced and the
 * last writer wins.
 *
 * A project change also clears `milestoneId` (BR-PAR-015). The clear is part
 * of the same batch: the update always nulls the link, and a second event
 * records it only when the row still had one, so a concurrent link is cleared
 * and audited instead of surviving on the new project.
 */
export async function writeIssueProperty<K extends IssuePropertyField>(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    current: typeof issue.$inferSelect
    field: K
    format: (value: (typeof issue.$inferSelect)[K]) => string
    /** Extra write-time condition on the row (project in workspace, member…). */
    guard?: SQL
    /** Injected by tests only; otherwise each attempt stamps its own time. */
    now?: Date
    /** Event payload; defaults to `{ from, to }` through `format`. */
    payload?: (
      from: (typeof issue.$inferSelect)[K],
      to: (typeof issue.$inferSelect)[K],
    ) => Record<string, string>
    /** Runs after a miss, to throw the precise error when a guard failed. */
    recheck?: () => Promise<void>
    type: string
    value: (typeof issue.$inferSelect)[K]
  },
) {
  const column = issue[input.field]
  let current = input.current
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    if (current.deletedAt !== null)
      throw new ValidationError("errors.issue.deleted")
    if (current[input.field] === input.value) return current
    const observed = current[input.field]
    // Stamped per attempt: a retry that lands after a concurrent write must
    // also sort after it in the trail.
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      {
        actor: input.actor,
        issueId: current.id,
        now,
        payload: input.payload
          ? input.payload(observed, input.value)
          : { from: input.format(observed), to: input.format(input.value) },
        type: input.type,
      },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, input.actor.workspaceId),
        isNull(issue.deletedAt),
        observed === null ? isNull(column) : eq(column, observed),
        input.guard,
      ) as SQL,
    )
    const clearsMilestone = input.field === "projectId"
    const cleared = clearsMilestone
      ? claimEvent(
          db,
          {
            actor: input.actor,
            issueId: current.id,
            now,
            type: "issue.milestone_changed",
          },
          issue,
          and(
            eq(issue.id, current.id),
            claim.claimed,
            isNotNull(issue.milestoneId),
          ) as SQL,
          {
            payload: sql`json_object('from', ${issue.milestoneId}, 'to', '')`,
          },
        )
      : null
    const wrote = db
      .update(issue)
      .set(
        clearsMilestone
          ? {
              milestoneId: null,
              projectId: input.value as string | null,
              updatedAt: now,
            }
          : { [input.field]: input.value, updatedAt: now },
      )
      .where(and(eq(issue.id, current.id), claim.claimed))
      .returning({ id: issue.id })
    const updated = cleared
      ? (
          await runAtomic(db, [
            claim.insert,
            cleared.insert,
            wrote,
            ...claim.notify,
            ...cleared.notify,
          ])
        )[2]
      : (
          await runAtomic(db, [
            claim.insert,
            wrote,
            ...claim.notify,
            // DJA-442: the new assignee starts watching (`ignoring` wins).
            ...(input.field === "assigneeUserId" && input.value
              ? [
                  autoWatchStatement(db, {
                    actor: input.actor,
                    issueId: current.id,
                    now,
                    userIds: [input.value as string],
                    when: claim.claimed,
                  }),
                ]
              : []),
          ])
        )[1]
    if (updated.length === 1) {
      return clearsMilestone
        ? {
            ...current,
            milestoneId: null,
            projectId: input.value as string | null,
          }
        : { ...current, [input.field]: input.value }
    }
    current = await loadIssueInWorkspace(db, input.actor, current.id)
    await input.recheck?.()
  }
  throw new ConflictError()
}

export async function updateIssueDueDate(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    dueDate: string | null
    issueId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const dueDate = parseDueDate(input.dueDate)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "dueDate",
    format: (value) => value ?? "",
    now: input.now,
    type: "issue.due_date_changed",
    value: dueDate,
  })
  return { dueDate: written.dueDate, id: current.id }
}

export async function updateIssueEstimate(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    estimate: number | null
    issueId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const estimate = parseEstimate(input.estimate)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  const written = await writeIssueProperty(db, {
    actor,
    current,
    field: "estimate",
    format: (value) => (value === null ? "" : String(value)),
    now: input.now,
    type: "issue.estimate_changed",
    value: estimate,
  })
  return { estimate: written.estimate, id: current.id }
}

/**
 * The guard that makes `parentId` safe to write for `issueId`: the parent is
 * in the workspace, is not the issue, and the issue is not among its
 * ancestors. Evaluated by the batch at write time, so two interleaved writes
 * (A→B and B→A) can never both pass.
 */
function parentGuard(issueId: string, parentId: string, workspaceId: string) {
  return and(
    sql`${parentId} <> ${issue.id}`,
    sql`exists (select 1 from ${issue} as c where c.id = ${parentId} and c.workspaceId = ${workspaceId} and c.deletedAt is null)`,
    sql`not exists (
      with recursive anc(id) as (
        select p.parentId from ${issue} as p
          where p.id = ${parentId} and p.workspaceId = ${workspaceId}
        union
        select i.parentId from ${issue} as i join anc on i.id = anc.id
          where i.workspaceId = ${workspaceId} and i.parentId is not null
      )
      select 1 from anc where anc.id = ${issueId}
    )`,
  ) as SQL
}

/**
 * Sets or clears the parent. The parent must live in the same workspace (any
 * team); self-reference and cycles are refused before anything is written,
 * and the write itself re-checks them (`parentGuard`) in the same batch as
 * the event, together with the parent observed at load, so a concurrent
 * parent change cannot slip a cycle in nor leave a stale `from` in the trail.
 * On a miss the issue is re-read and the write retried from the fresh state.
 */
export async function setIssueParent(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    now?: Date
    parentId: string | null
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  let current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parent = input.parentId
      ? await resolveParent(db, actor, current.id, input.parentId)
      : null
    const parentId = parent?.id ?? null
    if (current.parentId === parentId) return { id: current.id, parentId }
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: { from: current.parentId ?? "", to: parentId ?? "" },
        type: "issue.parent_changed",
      },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        current.parentId === null
          ? isNull(issue.parentId)
          : eq(issue.parentId, current.parentId),
        parentId === null
          ? undefined
          : parentGuard(current.id, parentId, actor.workspaceId),
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(issue)
        .set({ parentId, updatedAt: now })
        .where(and(eq(issue.id, current.id), claim.claimed))
        .returning({ id: issue.id }),
      ...claim.notify,
    ])
    if (updated.length === 1) return { id: current.id, parentId }
    // The guard failed at write time: something moved between the checks
    // above and the batch. Re-read; the next round re-runs the checks for
    // the precise error or retries from the parent that actually stands.
    current = await loadIssueInWorkspace(db, actor, current.id)
    assertIssueNotDeleted(current)
  }
  throw new ConflictError()
}

/**
 * The milestone still exists, in this workspace, on the issue's project as
 * the batch sees it. A project change that landed first makes the claim miss.
 */
function milestoneOfProject(milestoneId: string, workspaceId: string) {
  return sql`exists (select 1 from ${milestone} as m where m.id = ${milestoneId} and m.workspaceId = ${workspaceId} and m.projectId = ${issue.projectId})`
}

/**
 * Links or clears the milestone (BR-PAR-015). The issue must already belong
 * to the milestone's project. The event claims the link and the project
 * observed at load, and the write re-checks both, so a concurrent project
 * change cannot leave a milestone from the old project in place.
 */
export async function setIssueMilestone(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    issueId: string
    milestoneId: string | null
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  let current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  for (let attempt = 0; attempt < mutationAttempts; attempt += 1) {
    const milestoneId = input.milestoneId
    if (milestoneId !== null) {
      const target = await db.query.milestone.findFirst({
        columns: { id: true, projectId: true },
        where: and(
          eq(milestone.id, milestoneId),
          eq(milestone.workspaceId, actor.workspaceId),
        ),
      })
      if (!target) throw new NotFoundError("errors.milestone.notFound")
      if (!current.projectId) {
        throw new ValidationError("errors.milestone.projectRequired")
      }
      if (target.projectId !== current.projectId) {
        throw new ValidationError("errors.milestone.projectMismatch")
      }
    }
    if (current.milestoneId === milestoneId) {
      return { id: current.id, milestoneId }
    }
    const now = input.now ?? new Date()
    const claim = claimEvent(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: {
          from: current.milestoneId ?? "",
          to: milestoneId ?? "",
        },
        type: "issue.milestone_changed",
      },
      issue,
      and(
        eq(issue.id, current.id),
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        current.milestoneId === null
          ? isNull(issue.milestoneId)
          : eq(issue.milestoneId, current.milestoneId),
        current.projectId === null
          ? isNull(issue.projectId)
          : eq(issue.projectId, current.projectId),
        milestoneId === null
          ? undefined
          : milestoneOfProject(milestoneId, actor.workspaceId),
      ) as SQL,
    )
    const [, updated] = await runAtomic(db, [
      claim.insert,
      db
        .update(issue)
        .set({ milestoneId, updatedAt: now })
        .where(and(eq(issue.id, current.id), claim.claimed))
        .returning({ id: issue.id }),
      ...claim.notify,
    ])
    if (updated.length === 1) return { id: current.id, milestoneId }
    // The claim missed: a trash that won the race is the precise error, not
    // a generic conflict — re-validate the reloaded row before retrying.
    current = await loadIssueInWorkspace(db, actor, current.id)
    assertIssueNotDeleted(current)
  }
  throw new ConflictError()
}

export async function addComment(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    body: string
    issueId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const body = normalizeCommentBody(input.body)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  assertIssueNotDeleted(current)
  const now = input.now ?? new Date()
  const id = generateId()
  const event = activityEventRow({
    actor,
    issueId: current.id,
    now,
    // The generated comment id, so a later reader re-reads this comment
    // itself (CIN-76); the body stays on the comment row alone.
    payload: { commentId: id },
    type: "issue.commented",
  })
  const fanOut = notificationFanOutForEvent(db, {
    actor,
    eventId: event.id,
    now,
  })
  // The comment, its event and the fan-out all claim the row still alive:
  // a trash landing between the read and the batch lands nothing (the
  // fan-out only spreads events that exist), and the fresh re-read below
  // names the precise refusal instead of a generic conflict.
  const alive = and(
    eq(issue.id, current.id),
    eq(issue.workspaceId, actor.workspaceId),
    isNull(issue.deletedAt),
  ) as SQL
  const commentMentions = addedMentions(actor, body)
  const [inserted] = await runAtomic(db, [
    // Column order follows the table definition (`insertWhen` maps
    // positionally); the comment lands first so the recipients are read
    // with it in place (its author is the actor, who is never notified).
    insertWhen(
      db,
      comment,
      {
        authorUserId: actor.userId,
        body,
        createdAt: now,
        deletedAt: null,
        id,
        issueId: current.id,
        updatedAt: null,
        workspaceId: actor.workspaceId,
      },
      issue,
      alive,
    ).returning({ id: comment.id }),
    activityWhen(
      db,
      {
        actor,
        issueId: current.id,
        now,
        payload: { commentId: id },
        type: "issue.commented",
      },
      issue,
      alive,
      // The fan-out conditions on this exact event id, so the event that
      // lands must carry the id it was built with.
      { id: sql`${event.id}` },
    ),
    // Before the comment's fan-out: a mentioned member of the audience
    // gets the mention instead of the comment.
    ...mentionStatements(db, {
      actor,
      from: issue,
      issueId: current.id,
      now,
      source: "comment",
      sourceEventId: event.id,
      sourceId: id,
      userIds: commentMentions,
      where: alive,
    }),
    ...fanOut.statements,
    ...mentionWatchStatements(db, {
      actor,
      from: issue,
      issueId: current.id,
      now,
      userIds: commentMentions,
      where: alive,
    }),
  ])
  if (inserted.length === 0) {
    const fresh = await loadIssueInWorkspace(db, actor, input.issueId)
    if (fresh.deletedAt !== null) {
      throw new ValidationError("errors.issue.deleted")
    }
    throw new ConflictError()
  }
  return { id }
}

/** The comment behind `commentId` in the actor's workspace; nothing leaks across. */
async function loadCommentInWorkspace(
  db: AppDatabase,
  actor: WorkspaceActor,
  commentId: string,
) {
  const row = await db.query.comment.findFirst({
    where: and(
      eq(comment.id, commentId),
      eq(comment.workspaceId, actor.workspaceId),
    ),
  })
  if (!row) throw new NotFoundError("errors.comment.notFound")
  return row
}

/**
 * Live membership inside the command: the entry points (session and api key)
 * resolve it at request time, but a comment must stay editable/deletable only
 * while its author's row exists — a removed member edits nothing.
 */
async function requireCurrentMember(
  db: AppDatabase,
  actor: Pick<WorkspaceActor, "userId" | "workspaceId">,
) {
  const row = await db.query.workspaceMembership.findFirst({
    where: and(
      eq(workspaceMembership.workspaceId, actor.workspaceId),
      eq(workspaceMembership.userId, actor.userId),
    ),
  })
  if (!row || !isWorkspaceRole(row.role)) {
    throw new NotFoundError("errors.workspace.notFound")
  }
}

export async function editComment(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    body: string
    commentId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const body = normalizeCommentBody(input.body)
  const now = input.now ?? new Date()
  const current = await loadCommentInWorkspace(db, actor, input.commentId)
  await requireCurrentMember(db, actor)
  assertIssueNotDeleted(await loadIssueInWorkspace(db, actor, current.issueId))
  if (current.deletedAt !== null) {
    throw new ValidationError("errors.comment.deleted")
  }
  if (current.authorUserId !== actor.userId) {
    throw new ForbiddenError("errors.comment.notAuthor")
  }
  if (current.body === body) return { edited: false, id: current.id }
  const editMentions = addedMentions(actor, body, current.body)
  // The event doubles as the claim: it lands only while `deletedAt` is still
  // null and the persisted body still differs from the requested one, so a
  // delete or an identical edit between this read and the batch leaves the
  // comment and the trail untouched. The membership EXISTS re-checks the
  // actor at write time: a revocation in between must not be written by the
  // stale snapshot.
  const claim = claimEvent(
    db,
    {
      actor,
      issueId: current.issueId,
      now,
      type: "comment.updated",
    },
    comment,
    and(
      eq(comment.id, current.id),
      eq(comment.workspaceId, actor.workspaceId),
      isNull(comment.deletedAt),
      // The thread of a trashed issue is read-only, like the issue itself.
      sql`exists (
        select 1 from ${issue} as i
        where i.id = ${comment.issueId}
          and i.workspaceId = ${actor.workspaceId}
          and i.deletedAt is null
      )`,
      sql`${comment.body} <> ${body}`,
      sql`exists (
        select 1 from ${workspaceMembership} as m
        where m.workspaceId = ${actor.workspaceId}
          and m.userId = ${actor.userId}
      )`,
    ) as SQL,
  )
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(comment)
      .set({ body, updatedAt: now })
      .where(and(eq(comment.id, current.id), claim.claimed))
      .returning({ id: comment.id }),
    // No notification for the audience: an edit is not news to it. A
    // mention the edit adds (against the body read above) still reaches
    // its member.
    ...mentionStatements(db, {
      actor,
      from: comment,
      issueId: current.issueId,
      now,
      source: "comment",
      sourceEventId: claim.id,
      sourceId: current.id,
      userIds: editMentions,
      where: and(eq(comment.id, current.id), claim.claimed) as SQL,
    }),
    ...mentionWatchStatements(db, {
      actor,
      from: comment,
      issueId: current.issueId,
      now,
      userIds: editMentions,
      where: and(eq(comment.id, current.id), claim.claimed) as SQL,
    }),
  ])
  if (updated.length === 0) {
    // Classified by the actor's standing, never by the comment: its body can
    // move again after the batch. A lost permission refuses; anything else
    // (deleted concurrently, body already equal) is the idempotent no-op.
    assertIssueNotDeleted(
      await loadIssueInWorkspace(db, actor, current.issueId),
    )
    if (!(await mayWriteComment(db, actor, current.authorUserId, false))) {
      throw new ForbiddenError("errors.workspace.forbidden")
    }
    return { edited: false, id: current.id }
  }
  return { edited: true, id: current.id }
}

/**
 * Whether the actor, as persisted now, may still write this comment: a
 * member who is its author, or (`adminMay`) an owner/admin.
 */
async function mayWriteComment(
  db: AppDatabase,
  actor: WorkspaceActor,
  authorUserId: string,
  adminMay: boolean,
): Promise<boolean> {
  const [membership] = await db
    .select({ role: workspaceMembership.role })
    .from(workspaceMembership)
    .where(
      and(
        eq(workspaceMembership.workspaceId, actor.workspaceId),
        eq(workspaceMembership.userId, actor.userId),
      ),
    )
    .limit(1)
  if (!membership) return false
  if (authorUserId === actor.userId) return true
  return (
    adminMay &&
    isWorkspaceRole(membership.role) &&
    canAdministerWorkspace(membership.role)
  )
}

export async function deleteComment(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    commentId: string
    now?: Date
  },
) {
  const actor = assertWorkspaceWrite(input.actor)
  const now = input.now ?? new Date()
  const current = await loadCommentInWorkspace(db, actor, input.commentId)
  await requireCurrentMember(db, actor)
  assertIssueNotDeleted(await loadIssueInWorkspace(db, actor, current.issueId))
  if (current.deletedAt !== null) return { deleted: false, id: current.id }
  // The author, or a workspace owner/admin, may remove a comment.
  if (
    current.authorUserId !== actor.userId &&
    !canAdministerWorkspace(actor.role)
  ) {
    throw new ForbiddenError("errors.workspace.forbidden")
  }
  // Same claim as `editComment`: a second delete (or an edit racing it) sees
  // `deletedAt` set and writes nothing, so exactly one event and one wipe.
  // A removal or a downgrade between the check and the batch writes nothing.
  const claim = claimEvent(
    db,
    {
      actor,
      issueId: current.issueId,
      now,
      type: "comment.deleted",
    },
    comment,
    and(
      eq(comment.id, current.id),
      eq(comment.workspaceId, actor.workspaceId),
      isNull(comment.deletedAt),
      // The thread of a trashed issue is read-only, like the issue itself.
      sql`exists (
        select 1 from ${issue} as i
        where i.id = ${comment.issueId}
          and i.workspaceId = ${actor.workspaceId}
          and i.deletedAt is null
      )`,
      // Still a member at write time, and either the author or, by the
      // persisted role, an owner/admin.
      sql`exists (
        select 1 from ${workspaceMembership} as m
        where m.workspaceId = ${actor.workspaceId}
          and m.userId = ${actor.userId}
          and (${comment.authorUserId} = ${actor.userId}
            or m.role = 'owner' or m.role = 'admin')
      )`,
    ) as SQL,
  )
  const [, deleted] = await runAtomic(db, [
    claim.insert,
    // The body is emptied, not just hidden: every comment read returns ''
    // and the text leaves the database, while the row keeps its place in
    // the thread.
    db
      .update(comment)
      .set({ body: "", deletedAt: now })
      .where(and(eq(comment.id, current.id), claim.claimed))
      .returning({ id: comment.id }),
  ])
  if (deleted.length === 0) {
    // Same classification as `editComment`: a removal or downgrade refuses,
    // a concurrent delete that won the claim is the idempotent no-op.
    assertIssueNotDeleted(
      await loadIssueInWorkspace(db, actor, current.issueId),
    )
    if (!(await mayWriteComment(db, actor, current.authorUserId, true))) {
      throw new ForbiddenError("errors.workspace.forbidden")
    }
    return { deleted: false, id: current.id }
  }
  return { deleted: true, id: current.id }
}

const COMMENT_FIELDS = {
  authorEmail: user.email,
  authorImage: user.image,
  authorKind: user.kind,
  authorName: user.name,
  authorUserId: comment.authorUserId,
  body: comment.body,
  createdAt: comment.createdAt,
  deletedAt: comment.deletedAt,
  id: comment.id,
  updatedAt: comment.updatedAt,
}

const ACTIVITY_FIELDS = {
  actorEmail: user.email,
  actorImage: user.image,
  actorUserKind: user.kind,
  actorName: user.name,
  createdAt: activityEvent.createdAt,
  id: activityEvent.id,
  payload: activityEvent.payload,
  type: activityEvent.type,
}

function projectIssueActivity<T extends { payload: string; type: string }>(
  row: T,
) {
  const runId = activityDraftRunId(row.type, row.payload)
  const payload = isActivityDraftDecision(row.type)
    ? runId
      ? { runId }
      : {}
    : projectActivityPayload(row.type, row.payload)
  return { ...row, payload: JSON.stringify(payload) }
}

export async function listComments(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string },
) {
  await loadIssueInWorkspace(db, input.actor, input.issueId)
  return db
    .select(COMMENT_FIELDS)
    .from(comment)
    .innerJoin(user, eq(user.id, comment.authorUserId))
    .where(eq(comment.issueId, input.issueId))
    .orderBy(asc(comment.createdAt))
}

export async function listActivity(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string },
) {
  await loadIssueInWorkspace(db, input.actor, input.issueId)
  const rows = await db
    .select(ACTIVITY_FIELDS)
    .from(activityEvent)
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .where(
      and(
        eq(activityEvent.issueId, input.issueId),
        // A mention is shown by the comment or description that holds it.
        ne(activityEvent.type, mentionActivityType),
      ),
    )
    // rowid breaks same-millisecond ties in insertion order, so a retried
    // write that lands after a concurrent one also reads after it.
    .orderBy(asc(activityEvent.createdAt), sql`${activityEvent}.rowid`)
  return rows.map(projectIssueActivity)
}

interface IssueHistoryInput {
  actor: WorkspaceActor
  cursor?: string
  issueId: string
  limit?: number
}

const historyCursorSchema = z
  .object({
    createdAt: z.number().int().min(-8640000000000000).max(8640000000000000),
    id: z.string().min(1).max(256),
    issueId: z.string().min(1).max(256),
    list: z.enum(["comments", "activity"]),
    workspaceId: z.string().min(1).max(256),
  })
  .strict()

type HistoryCursor = z.infer<typeof historyCursorSchema>

function encodeHistoryCursor(value: HistoryCursor) {
  return btoa(encodeURIComponent(JSON.stringify(value)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
}

function historyPageOptions(
  input: IssueHistoryInput,
  list: HistoryCursor["list"],
) {
  const limit = input.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ValidationError("errors.issue.historyLimitInvalid")
  }
  let before: HistoryCursor | undefined
  if (input.cursor !== undefined) {
    try {
      if (!/^[A-Za-z0-9_-]{1,2048}$/.test(input.cursor)) throw new Error()
      const decoded: unknown = JSON.parse(
        decodeURIComponent(
          atob(input.cursor.replaceAll("-", "+").replaceAll("_", "/")),
        ),
      )
      before = historyCursorSchema.parse(decoded)
      if (
        before.list !== list ||
        before.issueId !== input.issueId ||
        before.workspaceId !== input.actor.workspaceId ||
        encodeHistoryCursor(before) !== input.cursor
      )
        throw new Error()
    } catch {
      throw new ValidationError("errors.issue.historyCursorInvalid")
    }
  }
  return { before, limit }
}

function nextHistoryCursor(
  input: IssueHistoryInput,
  list: HistoryCursor["list"],
  row: { createdAt: Date; id: string },
) {
  return encodeHistoryCursor({
    createdAt: row.createdAt.getTime(),
    id: row.id,
    issueId: input.issueId,
    list,
    workspaceId: input.actor.workspaceId,
  })
}

/** Latest window, presented chronologically; legacy listComments stays unbounded. */
export async function listCommentsPage(
  db: AppDatabase,
  input: IssueHistoryInput,
) {
  const { before: cursor, limit } = historyPageOptions(input, "comments")
  await loadIssueInWorkspace(db, input.actor, input.issueId)
  const scope = and(
    eq(comment.issueId, input.issueId),
    eq(comment.workspaceId, input.actor.workspaceId),
  )
  const [before] = cursor
    ? await db
        .select({
          createdAt: comment.createdAt,
          insertionOrder: sql<number>`${comment}.rowid`,
        })
        .from(comment)
        .innerJoin(user, eq(user.id, comment.authorUserId))
        .where(and(scope, eq(comment.id, cursor.id)))
        .limit(1)
    : []
  if (cursor && !before)
    throw new ValidationError("errors.issue.historyCursorInvalid")
  const [rows, totals] = await Promise.all([
    db
      .select(COMMENT_FIELDS)
      .from(comment)
      .innerJoin(user, eq(user.id, comment.authorUserId))
      .where(
        and(
          scope,
          before
            ? or(
                lt(comment.createdAt, before.createdAt),
                and(
                  eq(comment.createdAt, before.createdAt),
                  lt(sql<number>`${comment}.rowid`, before.insertionOrder),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(comment.createdAt), desc(sql`${comment}.rowid`))
      .limit(limit + 1),
    db
      .select({ total: sql<number>`count(*)` })
      .from(comment)
      .innerJoin(user, eq(user.id, comment.authorUserId))
      .where(scope),
  ])
  const page = rows.slice(0, limit)
  const oldest = page.at(-1)
  return {
    comments: page.reverse(),
    commentsTotal: Number(totals[0]?.total ?? 0),
    nextCommentsCursor:
      rows.length > limit && oldest
        ? nextHistoryCursor(input, "comments", oldest)
        : null,
  }
}

/** Anchor resolution and page ordering both follow the legacy insertion-order ties. */
export async function listActivityPage(
  db: AppDatabase,
  input: IssueHistoryInput,
) {
  const { before: cursor, limit } = historyPageOptions(input, "activity")
  await loadIssueInWorkspace(db, input.actor, input.issueId)
  const scope = and(
    eq(activityEvent.issueId, input.issueId),
    eq(activityEvent.workspaceId, input.actor.workspaceId),
    ne(activityEvent.type, mentionActivityType),
  )
  const [before] = cursor
    ? await db
        .select({
          createdAt: activityEvent.createdAt,
          insertionOrder: sql<number>`${activityEvent}.rowid`,
        })
        .from(activityEvent)
        .where(and(scope, eq(activityEvent.id, cursor.id)))
        .limit(1)
    : []
  if (cursor && !before)
    throw new ValidationError("errors.issue.historyCursorInvalid")
  const [rows, totals] = await Promise.all([
    db
      .select(ACTIVITY_FIELDS)
      .from(activityEvent)
      .leftJoin(user, eq(user.id, activityEvent.actorUserId))
      .where(
        and(
          scope,
          before
            ? or(
                lt(activityEvent.createdAt, before.createdAt),
                and(
                  eq(activityEvent.createdAt, before.createdAt),
                  lt(
                    sql<number>`${activityEvent}.rowid`,
                    before.insertionOrder,
                  ),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(activityEvent.createdAt), desc(sql`${activityEvent}.rowid`))
      .limit(limit + 1),
    db
      .select({ total: sql<number>`count(*)` })
      .from(activityEvent)
      .where(scope),
  ])
  const page = rows.slice(0, limit)
  const oldest = page.at(-1)
  return {
    activity: page.reverse().map(projectIssueActivity),
    activityTotal: Number(totals[0]?.total ?? 0),
    nextActivityCursor:
      rows.length > limit && oldest
        ? nextHistoryCursor(input, "activity", oldest)
        : null,
  }
}

/** Same item as listComments; deleted comments are readable only as thread tombstones. */
export async function getComment(
  db: AppDatabase,
  input: { actor: WorkspaceActor; commentId: string },
) {
  const [row] = await db
    .select({
      ...COMMENT_FIELDS,
      issueId: comment.issueId,
      issueKey: issue.key,
    })
    .from(comment)
    .innerJoin(user, eq(user.id, comment.authorUserId))
    .innerJoin(
      issue,
      and(
        eq(issue.id, comment.issueId),
        eq(issue.workspaceId, input.actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(comment.id, input.commentId),
        eq(comment.workspaceId, input.actor.workspaceId),
        isNull(comment.deletedAt),
      ),
    )
  if (!row) throw new NotFoundError("errors.comment.notFound")
  return row
}

/** Escapes `%`, `_` and the backslash itself for a `LIKE … ESCAPE '\'` pattern. */
function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * Global issue search (command menu, MCP `search_issues`, agent tool).
 * `q` is trimmed; empty finds nothing and more than `issueSearchQueryMax`
 * characters is refused. Keyword hits, best first:
 *
 * 1. Key-like queries (`194`, `dja194`, `dja 194`, `DJA-194`): a bare
 *    number matches `issue.number` of every team in the workspace; a team
 *    prefix plus a number matches the exact key and the keys that start
 *    with it (`DJA-19` finds `DJA-19` and `DJA-190`…), through `=` and an
 *    escaped `LIKE` — no extension.
 * 2. Title hits in two passes: the whole query as a phrase (rank 3), then
 *    tier A (rank 4, every query word a substring) ahead of the fuzzy
 *    tier B (rank 5, where each word matches
 *    a single title word by prefix or within one Damerau-Levenshtein edit
 *    — two, for words of eight letters or more; words of three letters or
 *    less only by substring or prefix — over the normalized, accent-free,
 *    lowercased, space-collapsed title; the fuzzy tier splits the title
 *    and each query word into letter/digit runs, so punctuation never
 *    glues to a word). The cheap SQL `lower(title) LIKE %q%` pass (escaped,
 *    the pre-tolerance shape) runs first with `limit size`; the bounded
 *    TypeScript scan of at most `ISSUE_SEARCH_SCAN_MAX` rows (workspace,
 *    no trash, no archive) ordered by `updatedAt` desc only runs when the
 *    key rows plus the `LIKE` rows leave room, and never re-scores a row a
 *    pass already claimed. A query with no words after normalization
 *    (combining marks only) matches nothing: no pass runs.
 *
 * Within a tier: most recently updated first, then insertion order. After
 * the keyword hits the semantic behavior is unchanged: the deadline-bounded
 * embeddings-index pass (cosine above the floor, `prompt_name: "query"`)
 * runs under `semantic: "fallback"` only when no keyword row is better than
 * the fuzzy tier (the command menu navigates by title, and near-identical
 * titles would otherwise drown the exact match in look-alikes) — the
 * semantic rows then follow the fuzzy rows — and blends the missing
 * semantic rows otherwise. A semantic failure (AI disabled, provider
 * error) only shrinks the answer. Trashed and archived issues never match
 * any pass; the workspace scope is enforced in all of them.
 * `limit` clamps to `[1, issueSearchLimitMax]`.
 */
export async function searchIssues(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  q: string,
  limit = 20,
  options: { semantic?: "blend" | "fallback" } = {},
) {
  const query = q.trim()
  if (!query) return []
  if (query.length > issueSearchQueryMax) {
    throw new ValidationError("errors.issue.searchTooLong")
  }
  const size = Math.min(Math.max(1, Math.trunc(limit)), issueSearchLimitMax)
  // Every keyword pass shares the scope: the actor's workspace, no trash,
  // no archive — the search is a default-view surface.
  const scope = and(
    eq(issue.workspaceId, actor.workspaceId),
    isNull(issue.deletedAt),
    isNull(issue.archivedAt),
  )
  const shape = {
    assigneeUserId: issue.assigneeUserId,
    id: issue.id,
    key: issue.key,
    priority: issue.priority,
    status: issue.status,
    teamId: issue.teamId,
    title: issue.title,
  }
  const keyQuery = parseKeyQuery(query)
  // `filter(Boolean)`: a query of combining marks only normalizes to "" and
  // would otherwise match every title ("" is a substring of everything).
  const words = normalizeSearchText(query).split(" ").filter(Boolean)

  // Key-like tiers ahead of the title hits: exact key (0), the same number
  // in every team of the workspace (1) and key prefixes (2). Each is
  // already in final order and can fill `size` alone, so the title scan is
  // only worth it when there is room left.
  type ScoredRow = {
    assigneeUserId: string | null
    id: string
    key: string
    priority: string
    status: string
    teamId: string
    title: string
    updatedAt: Date
    rank: number
  }
  let keyRows: ScoredRow[] = []
  if (keyQuery !== null) {
    if (keyQuery.prefix === null) {
      const rows = await db
        .select({ ...shape, updatedAt: issue.updatedAt })
        .from(issue)
        .where(and(scope, eq(issue.number, keyQuery.number)))
        // rowid breaks same-millisecond ties in insertion order.
        .orderBy(desc(issue.updatedAt), sql`${issue}.rowid desc`)
        .limit(size)
      keyRows = rows.map((row) => ({ ...row, rank: 1 }))
    } else {
      const exact = `${keyQuery.prefix}-${keyQuery.number}`
      // The pattern keeps `=` and `LIKE` portable; the exact key is the
      // prefix with nothing after it, so the `LIKE` covers both. A moved
      // issue's old key (DJA-639) is an exact match as well, through
      // `issue_key_alias` (scoped to the actor's workspace), and the row
      // still carries the current key.
      const like = `${escapeLike(exact)}%`
      const exactMatch = sql<boolean>`(
        ${issue.key} = ${exact}
        or exists (
          select 1 from ${issueKeyAlias} as a
          where a.workspaceId = ${actor.workspaceId}
            and a.issueId = ${issue.id}
            and a.key = ${exact}
        )
      )`
      // The issue that carries the exact key today outranks the issue that
      // keeps it only as an alias (DJA-639): when a team key is reused, the
      // current holder answers first, whatever their `updatedAt`.
      const currentKey = sql<boolean>`(${issue.key} = ${exact})`
      const rows = await db
        .select({
          ...shape,
          currentKey,
          exactMatch,
          updatedAt: issue.updatedAt,
        })
        .from(issue)
        .where(
          and(
            scope,
            sql`(${exactMatch} or ${issue.key} like ${like} escape '\\')`,
          ),
        )
        .orderBy(
          sql`${currentKey} desc`,
          sql`${exactMatch} desc`,
          desc(issue.updatedAt),
          sql`${issue}.rowid desc`,
        )
        .limit(size)
      keyRows = rows.map((row) => {
        const { currentKey, exactMatch, ...rest } = row
        return { ...rest, rank: currentKey ? 0 : exactMatch ? 0.5 : 2 }
      })
    }
  }

  // Title tiers, scored on the normalized text: the whole query as a
  // phrase (rank 3) before tier A (rank 4) before tier B (rank 5), so
  // "Tarefa 2" lists its exact phrase ahead of "Tarefa 12". The cheap SQL
  // `LIKE` pass (the pre-tolerance shape,
  // exact substrings only) runs first with `limit size`; the bounded scan
  // — the one that tolerates accents and word order — only runs when the
  // key rows plus the `LIKE` rows leave room. Rows a pass already claimed
  // are not re-scored, so no row repeats.
  let titleRows: ScoredRow[] = []
  if (keyRows.length < size && words.length > 0) {
    const likePattern = `%${escapeLike(query.toLowerCase())}%`
    const likeRaw = await db
      .select({ ...shape, updatedAt: issue.updatedAt })
      .from(issue)
      .where(
        and(scope, sql`lower(${issue.title}) like ${likePattern} escape '\\'`),
      )
      .orderBy(desc(issue.updatedAt), sql`${issue}.rowid desc`)
      .limit(size)
    const claimed = new Set(keyRows.map((row) => row.id))
    const likeRows = likeRaw
      .filter((row) => !claimed.has(row.id))
      .map((row) => ({ ...row, rank: 3 }))
    if (keyRows.length + likeRows.length < size) {
      const candidates = await db
        .select({ ...shape, updatedAt: issue.updatedAt })
        .from(issue)
        .where(scope)
        .orderBy(desc(issue.updatedAt), sql`${issue}.rowid desc`)
        .limit(ISSUE_SEARCH_SCAN_MAX)
      for (const row of likeRows) claimed.add(row.id)
      const phrase = words.join(" ")
      titleRows = [
        ...likeRows,
        ...candidates.flatMap((row) => {
          if (claimed.has(row.id)) return []
          const title = normalizeSearchText(row.title)
          // The whole normalized query inside the title is a phrase hit
          // (rank 3, like the LIKE pass, but accent-insensitive); every word
          // somewhere in it is tier A (rank 4); fuzzy words are tier B (5).
          if (phrase !== "" && title.includes(phrase)) {
            return [{ ...row, rank: 3 }]
          }
          const tier = scoreSearchTier(words, title)
          if (tier === null) return []
          return [{ ...row, rank: tier === "A" ? 4 : 5 }]
        }),
      ]
    } else {
      titleRows = likeRows
    }
  }

  // The tiers are total (exact key, same number, key prefix, phrase, A, B); the
  // stable sort keeps the scan's `updatedAt desc` order (and its SQL rowid
  // tiebreak) inside each tier.
  const keywordRows = [...keyRows, ...titleRows]
    .sort(
      (a, b) =>
        a.rank - b.rank || b.updatedAt.getTime() - a.updatedAt.getTime(),
    )
    .slice(0, size)
    .map(({ rank, updatedAt, ...hit }) => hit)

  // In "fallback" mode the semantic pass runs only when no keyword row is
  // better than the fuzzy tier: a lone fuzzy hit must not suppress the
  // semantic neighbor. The semantic rows then follow the tier-B rows,
  // deduped and inside `size` (below).
  const hasStrongRow =
    keyRows.length > 0 || titleRows.some((row) => row.rank <= 4)
  if (options.semantic === "fallback" && hasStrongRow) {
    return keywordRows
  }

  // Best effort: a search must answer with the keyword hits even when the
  // index or the provider is unavailable. Semantic-only hits are read back
  // through the issue row, so every row keeps the full search shape.
  const semanticRows = await searchSemanticIssues(db, env, actor, query, {
    limit: size,
  })
  const seen = new Set(keywordRows.map((row) => row.id))
  const extraIds = semanticRows
    .filter((row) => !seen.has(row.id))
    .map((row) => row.id)
  if (extraIds.length === 0) return keywordRows.slice(0, size)
  const semanticFullRows = await db
    .select({
      assigneeUserId: issue.assigneeUserId,
      id: issue.id,
      key: issue.key,
      priority: issue.priority,
      status: issue.status,
      teamId: issue.teamId,
      title: issue.title,
    })
    .from(issue)
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        isNull(issue.deletedAt),
        isNull(issue.archivedAt),
        inArray(issue.id, extraIds),
      ),
    )
  const byId = new Map(semanticFullRows.map((row) => [row.id, row]))
  const rows = [
    ...keywordRows,
    ...extraIds
      .map((id) => byId.get(id))
      .filter((row): row is NonNullable<typeof row> => row !== undefined),
  ]
  return rows.slice(0, size)
}

export type SearchCommandMenuHit =
  | { id: string; kind: "issue"; key: string; title: string }
  | { id: string; kind: "document"; title: string }

/**
 * The command menu's server search: the issue rows of `searchIssues`
 * (key-like and tolerant-keyword pass — number, exact key, key prefix and
 * the normalized title tiers — with the deadline-bounded semantic pass
 * only as a fallback when the keyword pass has no row better than the
 * fuzzy tier; trash/archive rules)
 * plus the
 * semantic document hits. Documents are a semantic-only surface — they
 * never match the keyword pass — and fill the room the issues leave in the
 * same `size` budget, so the menu never returns more rows than it was
 * asked for. The MCP `search_issues` and the agent tool keep the issue-only
 * `searchIssues` contract; only this command mixes in documents.
 */
export async function searchCommandMenu(
  db: AppDatabase,
  env: AppEnv,
  actor: WorkspaceActor,
  q: string,
  limit = 20,
): Promise<SearchCommandMenuHit[]> {
  const query = q.trim()
  if (!query) return []
  if (query.length > issueSearchQueryMax) {
    throw new ValidationError("errors.issue.searchTooLong")
  }
  const size = Math.min(Math.max(1, Math.trunc(limit)), issueSearchLimitMax)
  const [issueRows, documents] = await Promise.all([
    searchIssues(db, env, actor, query, size, { semantic: "fallback" }),
    searchSemanticDocuments(db, env, actor, query, { documentLimit: size }),
  ])
  const hits: SearchCommandMenuHit[] = issueRows.map((row) => ({
    id: row.id,
    kind: "issue",
    key: row.key,
    title: row.title,
  }))
  const room = size - hits.length
  if (room > 0) {
    for (const document of documents.slice(0, room)) {
      hits.push({ id: document.id, kind: "document", title: document.title })
    }
  }
  return hits.slice(0, size)
}

export async function listInbox(db: AppDatabase, actor: WorkspaceActor) {
  return (
    db
      .select({
        actorImage: user.image,
        actorUserKind: user.kind,
        actorName: user.name,
        createdAt: activityEvent.createdAt,
        id: activityEvent.id,
        issueId: issue.id,
        issueKey: issue.key,
        // The event stays; the title of a trashed issue does not leave the
        // inbox. `null` is what the UI and `list_inbox` render as "no title".
        issueTitle: sql<
          string | null
        >`case when ${issue.deletedAt} is null then ${issue.title} else null end`,
        type: activityEvent.type,
      })
      .from(activityEvent)
      // Issue events only: the inner join drops the workspace-level ones
      // (members, invites), which have no issue and no inbox surface yet.
      .innerJoin(issue, eq(issue.id, activityEvent.issueId))
      .leftJoin(user, eq(user.id, activityEvent.actorUserId))
      .where(
        and(
          eq(activityEvent.workspaceId, actor.workspaceId),
          isNotNull(activityEvent.issueId),
        ),
      )
      .orderBy(desc(activityEvent.createdAt))
      .limit(50)
  )
}

/**
 * The trash/archive pair of commands, one guarded mutation each. The event
 * doubles as the claim on the field's observed state (`deletedAt is null`
 * to enter, `is not null` to leave), so a double click sees the fresh state
 * and answers without a second event, and two attempts racing between the
 * read and the write leave exactly one event and one change (the loser's
 * insert is re-evaluated after the winner committed). A trashed issue wins
 * over the archive: archiving or unarchiving a trashed row is refused like
 * any other write, and restoring a trashed archived issue lands it back in
 * the archive pool, still hidden by default. No permanent delete exists.
 */
async function changeIssueLifecycle(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    /** `true` sets the field (trash/archive); `false` clears it. */
    set: boolean
    field: "archivedAt" | "deletedAt"
    issueId: string
    now?: Date
    type: string
  },
): Promise<{ id: string }> {
  const actor = assertWorkspaceWrite(input.actor)
  const current = await loadIssueInWorkspace(db, actor, input.issueId)
  if (current.deletedAt !== null && input.field === "archivedAt") {
    throw new ValidationError("errors.issue.deleted")
  }
  const assertParentLive = async () => {
    if (input.field !== "deletedAt" || input.set || !current.projectId) return
    const parent = await db.query.project.findFirst({
      where: and(
        eq(project.id, current.projectId),
        eq(project.workspaceId, actor.workspaceId),
      ),
    })
    if (parent?.deletedAt !== null && parent !== undefined)
      throw new ValidationError("errors.issue.projectDeleted")
  }
  await assertParentLive()
  const holds = current[input.field] !== null
  if (holds === input.set) return { id: current.id }
  const now = input.now ?? new Date()
  const claim = claimEvent(
    db,
    { actor, issueId: current.id, now, type: input.type },
    issue,
    and(
      input.field === "deletedAt" && !input.set
        ? sql`(${issue.projectId} is null or exists (select 1 from ${project} as p where p.id = ${issue.projectId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null))`
        : undefined,
      eq(issue.id, current.id),
      eq(issue.workspaceId, actor.workspaceId),
      input.set ? isNull(issue[input.field]) : isNotNull(issue[input.field]),
      // The archive field also claims the row is alive: a trash landing
      // between the read and the batch loses the claim and the fresh
      // re-read below answers `errors.issue.deleted` (nothing is written).
      input.field === "archivedAt" ? isNull(issue.deletedAt) : undefined,
    ) as SQL,
  )
  const sets =
    input.field === "deletedAt"
      ? input.set
        ? { deletedAt: now, deletedByUserId: actor.userId, updatedAt: now }
        : { deletedAt: null, deletedByUserId: null, updatedAt: now }
      : input.set
        ? { archivedAt: now, updatedAt: now }
        : { archivedAt: null, updatedAt: now }
  const [, updated] = await runAtomic(db, [
    claim.insert,
    db
      .update(issue)
      .set(sets)
      .where(and(eq(issue.id, current.id), claim.claimed))
      .returning({ id: issue.id }),
    ...claim.notify,
  ])
  if (updated.length === 1) return { id: current.id }
  // The claim lost: the other attempt moved the field first. Re-read and
  // answer from the fresh state; a trash that won the race on an archive
  // write is the precise error, like the load-time check above.
  await assertParentLive()
  const fresh = await loadIssueInWorkspace(db, actor, input.issueId)
  if ((fresh[input.field] !== null) === input.set) return { id: current.id }
  if (fresh.deletedAt !== null && input.field === "archivedAt") {
    throw new ValidationError("errors.issue.deleted")
  }
  throw new ConflictError()
}

/** Moves the issue to the trash (`deletedAt`, `deletedByUserId`). */
export function deleteIssue(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string; now?: Date },
): Promise<{ id: string }> {
  return changeIssueLifecycle(db, {
    ...input,
    field: "deletedAt",
    set: true,
    type: "issue.deleted",
  })
}

/** Brings a trashed issue back; a no-op when it is not in the trash. */
export function restoreIssue(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string; now?: Date },
): Promise<{ id: string }> {
  return changeIssueLifecycle(db, {
    ...input,
    field: "deletedAt",
    set: false,
    type: "issue.restored",
  })
}

/** Hides the issue from the default views; it still counts in the progress. */
export function archiveIssue(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string; now?: Date },
): Promise<{ id: string }> {
  return changeIssueLifecycle(db, {
    ...input,
    field: "archivedAt",
    set: true,
    type: "issue.archived",
  })
}

/** Restores the default visibility of an archived issue. */
export function unarchiveIssue(
  db: AppDatabase,
  input: { actor: WorkspaceActor; issueId: string; now?: Date },
): Promise<{ id: string }> {
  return changeIssueLifecycle(db, {
    ...input,
    field: "archivedAt",
    set: false,
    type: "issue.unarchived",
  })
}
