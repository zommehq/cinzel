import { and, desc, eq, isNull, sql } from "drizzle-orm"
import { activityEvent, issue } from "@/server/db/schema"
import { projectActivityPayload } from "./activity-payload"
import type { WorkspaceActor } from "./actor"
import type { AppDatabase } from "./types"

/** Rows one activity feed returns at most; also the default. */
export const myActivityLimitMax = 100

/**
 * Event types on the Activity tab (BR-PAR-037): the named ones, plus every
 * `issue.*_changed` property change. `_` is literal, so `issue.commented`
 * and `issue.relation_added` do not match the LIKE.
 */
const myActivityTypes = sql`(
  ${activityEvent.type} in (
    'issue.created',
    'issue.assigned',
    'issue.commented',
    'comment.updated',
    'comment.deleted'
  )
  or ${activityEvent.type} like ${"issue.%\\_changed"} escape ${"\\"}
)`

export type MyActivityItem = {
  /** UTC civil date of the event, for the day groups. */
  date: string
  event: { createdAt: Date; id: string; payload: string; type: string }
  issue: { id: string; key: string; status: string; title: string }
}

/**
 * The actor's own issue activity in this workspace, newest first. One row
 * per event (not per issue). Events about another workspace, or whose type
 * is outside BR-PAR-037, are absent. `limit` clamps to `[1, myActivityLimitMax]`.
 */
export async function listMyActivity(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { limit?: number } = {},
): Promise<MyActivityItem[]> {
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? myActivityLimitMax)),
    myActivityLimitMax,
  )
  const rows = await db
    .select({
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      issueId: issue.id,
      issueKey: issue.key,
      issueStatus: issue.status,
      issueTitle: issue.title,
      payload: activityEvent.payload,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .innerJoin(
      issue,
      and(
        eq(issue.id, activityEvent.issueId),
        eq(issue.workspaceId, actor.workspaceId),
      ),
    )
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        eq(activityEvent.actorUserId, actor.userId),
        // A trashed issue is absent from the read; its events come back
        // with the issue when it is restored.
        isNull(issue.deletedAt),
        myActivityTypes,
      ),
    )
    .orderBy(desc(activityEvent.createdAt), desc(activityEvent.id))
    .limit(limit)
  return rows.map((row) => ({
    date: row.createdAt.toISOString().slice(0, 10),
    event: {
      createdAt: row.createdAt,
      id: row.id,
      payload: JSON.stringify(projectActivityPayload(row.type, row.payload)),
      type: row.type,
    },
    issue: {
      id: row.issueId,
      key: row.issueKey,
      status: row.issueStatus,
      title: row.issueTitle,
    },
  }))
}
