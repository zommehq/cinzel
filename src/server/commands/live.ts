import { and, asc, desc, eq, gt, gte, lt, ne, sql } from "drizzle-orm"
import {
  LIVE_EVENTS_LIMIT,
  LIVE_PRESENCE_TTL_MS,
  type LivePollInput,
  type LivePollResult,
  type LiveScope,
} from "@/lib/live-fields"
import {
  activityEvent,
  issue,
  pagePresence,
  project,
  team,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import {
  activityPayloadIdKeys,
  projectActivityPayloadForStorage,
} from "./activity-payload"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

// Keep rowids as decimal strings: SQLite's 64-bit integers exceed JS precision.
const insertionOrder = sql<string>`cast(${activityEvent}.rowid as text)`
const rowid = sql`${activityEvent}.rowid`
function cursorOf(row: { insertionOrder: string; id: string } | undefined) {
  return row ? `${row.insertionOrder}.${row.id}` : "0"
}

export async function liveCursor(
  db: AppDatabase,
  actor: WorkspaceActor,
): Promise<string> {
  const [head] = await db
    .select({ insertionOrder, id: activityEvent.id })
    .from(activityEvent)
    .where(eq(activityEvent.workspaceId, actor.workspaceId))
    .orderBy(desc(rowid))
    .limit(1)
  return cursorOf(head)
}

function cursorRowid(cursor: string): string {
  if (cursor.length > 64 || !/^(0|[1-9][0-9]{0,18}\.[^.]+)$/.test(cursor)) {
    throw new ValidationError("errors.live.cursorInvalid")
  }
  return cursor === "0" ? "0" : cursor.slice(0, cursor.indexOf("."))
}

function payloadRefs(type: string, stored: string): string[] {
  let payload: unknown
  try {
    payload = JSON.parse(stored)
  } catch {
    return []
  }
  const projected = projectActivityPayloadForStorage(type, payload)
  return [
    ...new Set(
      activityPayloadIdKeys(type).flatMap((key) => {
        const value = projected[key]
        return typeof value === "string" && value !== "" ? [value] : []
      }),
    ),
  ]
}

async function validateScope(
  db: AppDatabase,
  actor: WorkspaceActor,
  scope: LiveScope,
) {
  if (scope.type === "board" && scope.id === actor.workspaceId) return
  if (scope.type === "issue") {
    const found = await db.query.issue.findFirst({
      columns: { id: true },
      where: and(
        eq(issue.id, scope.id),
        eq(issue.workspaceId, actor.workspaceId),
      ),
    })
    if (!found) throw new NotFoundError("errors.issue.notFound")
  } else if (scope.type === "project") {
    const found = await db.query.project.findFirst({
      columns: { id: true },
      where: and(
        eq(project.id, scope.id),
        eq(project.workspaceId, actor.workspaceId),
      ),
    })
    if (!found) throw new NotFoundError("errors.project.notFound")
  } else {
    const found = await db.query.team.findFirst({
      columns: { id: true },
      where: and(
        eq(team.id, scope.id),
        eq(team.workspaceId, actor.workspaceId),
      ),
    })
    if (!found) throw new NotFoundError("errors.team.notFound")
  }
}

export async function pollLive(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: LivePollInput,
  now: Date = new Date(),
): Promise<LivePollResult> {
  const after = cursorRowid(input.cursor)
  // Validation errors are domain refusals, not best-effort write failures.
  if (input.heartbeat) await validateScope(db, actor, input.scope)
  const scope = and(
    eq(pagePresence.workspaceId, actor.workspaceId),
    eq(pagePresence.scopeType, input.scope.type),
    eq(pagePresence.scopeId, input.scope.id),
  )
  if (input.heartbeat) {
    try {
      await db
        .insert(pagePresence)
        .values({
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          scopeType: input.scope.type,
          scopeId: input.scope.id,
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: [
            pagePresence.workspaceId,
            pagePresence.scopeType,
            pagePresence.scopeId,
            pagePresence.userId,
          ],
          set: { lastSeenAt: now },
        })
      await db
        .delete(pagePresence)
        .where(
          and(
            scope,
            lt(
              pagePresence.lastSeenAt,
              new Date(now.getTime() - 10 * LIVE_PRESENCE_TTL_MS),
            ),
          ),
        )
    } catch {
      console.warn("cinzel live heartbeat failed")
    }
  }
  const presence = await db
    .select({ id: user.id, name: user.name, image: user.image })
    .from(pagePresence)
    .innerJoin(user, eq(user.id, pagePresence.userId))
    .innerJoin(
      workspaceMembership,
      and(
        eq(workspaceMembership.userId, user.id),
        eq(workspaceMembership.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(
        scope,
        gte(
          pagePresence.lastSeenAt,
          new Date(now.getTime() - LIVE_PRESENCE_TTL_MS),
        ),
        ne(user.id, actor.userId),
        eq(user.kind, "human"),
        eq(user.banned, false),
      ),
    )
    .orderBy(desc(pagePresence.lastSeenAt), asc(user.name))
  if (input.cursor !== "0") {
    const [anchor] = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(eq(rowid, after), eq(activityEvent.workspaceId, actor.workspaceId)),
      )
      .limit(1)
    if (!anchor || input.cursor !== `${after}.${anchor.id}`) {
      return {
        cursor: await liveCursor(db, actor),
        events: [],
        overflow: false,
        reset: true,
        presence,
      }
    }
  }
  const rows = await db
    .select({
      insertionOrder,
      id: activityEvent.id,
      type: activityEvent.type,
      issueId: activityEvent.issueId,
      targetType: activityEvent.targetType,
      targetId: activityEvent.targetId,
      payload: activityEvent.payload,
      issueParentId: issue.parentId,
      issueTeamId: issue.teamId,
      issueProjectId: issue.projectId,
    })
    .from(activityEvent)
    .leftJoin(
      issue,
      and(
        eq(issue.id, activityEvent.issueId),
        eq(issue.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(gt(rowid, after), eq(activityEvent.workspaceId, actor.workspaceId)),
    )
    .orderBy(asc(rowid))
    .limit(LIVE_EVENTS_LIMIT + 1)
  if (rows.length > LIVE_EVENTS_LIMIT) {
    return {
      cursor: await liveCursor(db, actor),
      events: [],
      overflow: true,
      reset: false,
      presence,
    }
  }
  return {
    cursor: rows.length ? cursorOf(rows.at(-1)) : input.cursor,
    events: rows.map((row) => ({
      type: row.type,
      issueId: row.issueId,
      targetType: row.targetType,
      targetId: row.targetId,
      issueParentId: row.issueParentId,
      issueTeamId: row.issueTeamId,
      issueProjectId: row.issueProjectId,
      refs: payloadRefs(row.type, row.payload),
    })),
    overflow: false,
    reset: false,
    presence,
  }
}
