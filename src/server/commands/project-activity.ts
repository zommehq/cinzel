import { and, eq, isNull, sql } from "drizzle-orm"
import {
  activityEvent,
  artifact,
  artifactLink,
  issue,
  project,
  user,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import {
  activityDraftRunId,
  isActivityDraftDecision,
  projectActivityPayload,
} from "./activity-payload"
import type { WorkspaceActor } from "./actor"
import { mentionActivityType } from "./notification"
import type { AppDatabase } from "./types"

/** Rows one project activity feed returns at most; also the default. */
export const projectActivityLimitMax = 100

export type ProjectActivityItem = {
  actor: {
    id: string
    image: string | null
    name: string
    userKind: "human" | "agent"
  } | null
  createdAt: Date
  id: string
  /** Set for `issue.*` rows; project events have no issue. */
  issue: { id: string; key: string; title: string } | null
  /** Raw event payload; `null` for AI draft decisions, which expose only `runId`. */
  payload: string | null
  runId: string | null
  type: string
}

// Prefix checks stay non-sargable on `type`. A GLOB here becomes a range on
// activity_event_workspace_type_idx and this query ignores the target and
// issueId indexes this read is built around.
const draftEventTypes = sql`(${activityEvent.type} = 'agent_draft.applied' or ${activityEvent.type} = 'agent_draft.rejected')`
const attachmentEventTypes = sql`(${activityEvent.type} = 'attachment.completed' or ${activityEvent.type} = 'attachment.cancelled')`
const projectEventTypes = sql`(substr(${activityEvent.type}, 1, 8) = 'project.' or substr(${activityEvent.type}, 1, 15) = 'project_update.' or substr(${activityEvent.type}, 1, 10) = 'milestone.' or ${draftEventTypes} or ${attachmentEventTypes})`
// A mention is shown by the comment or description that holds it.
const issueEventTypes = sql`((substr(${activityEvent.type}, 1, 6) = 'issue.' and ${activityEvent.type} <> ${mentionActivityType}) or ((${draftEventTypes} or ${attachmentEventTypes}) and ${activityEvent.targetType} = 'issue'))`

/**
 * Activity of one project, newest first, in a single statement.
 *
 * Project and current-issue events use their target and issue indexes. Draft
 * decisions for linked documents join through the project link. The workspace
 * predicate is on every branch, so another workspace's id returns nothing.
 * Only the run id is projected from a draft payload. `limit` clamps to
 * `[1, projectActivityLimitMax]`.
 *
 * The sort is by select position (createdAt, then id). SQLite rejects
 * `ORDER BY` output names on a compound SELECT — `id` in particular — so the
 * names are not usable here.
 */
export async function listProjectActivity(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { limit?: number; projectId: string },
): Promise<ProjectActivityItem[]> {
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? projectActivityLimitMax)),
    projectActivityLimitMax,
  )
  const projectEvents = db
    .select({
      actorName: user.name,
      actorUserId: activityEvent.actorUserId,
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      issueId: sql<string | null>`null`.as("issueId"),
      issueKey: sql<string | null>`null`.as("issueKey"),
      issueTitle: sql<string | null>`null`.as("issueTitle"),
      payload: activityEvent.payload,
      type: activityEvent.type,
      actorImage: user.image,
      actorUserKind: user.kind,
    })
    .from(activityEvent)
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        eq(activityEvent.targetType, "project"),
        eq(activityEvent.targetId, input.projectId),
        projectEventTypes,
      ),
    )
  const issueEvents = db
    .select({
      actorName: user.name,
      actorUserId: activityEvent.actorUserId,
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      issueId: issue.id,
      issueKey: issue.key,
      issueTitle: issue.title,
      payload: activityEvent.payload,
      type: activityEvent.type,
      actorImage: user.image,
      actorUserKind: user.kind,
    })
    .from(issue)
    .innerJoin(activityEvent, eq(activityEvent.issueId, issue.id))
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .where(
      and(
        eq(issue.workspaceId, actor.workspaceId),
        eq(issue.projectId, input.projectId),
        // Trashed issues leave the project feed (the trash and the
        // workspace-wide /activity stay the reads where their events show).
        isNull(issue.deletedAt),
        // Not a bare column equality: that seek uses
        // activity_event_workspace_type_idx and skips issueId.
        sql`substr(${activityEvent.workspaceId}, 1) = ${actor.workspaceId}`,
        issueEventTypes,
      ),
    )
  const artifactDraftEvents = db
    .select({
      actorName: user.name,
      actorUserId: activityEvent.actorUserId,
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      issueId: sql<string | null>`null`.as("issueId"),
      issueKey: sql<string | null>`null`.as("issueKey"),
      issueTitle: sql<string | null>`null`.as("issueTitle"),
      payload: activityEvent.payload,
      type: activityEvent.type,
      actorImage: user.image,
      actorUserKind: user.kind,
    })
    .from(activityEvent)
    .innerJoin(
      artifact,
      and(
        eq(artifact.id, activityEvent.targetId),
        eq(artifact.workspaceId, actor.workspaceId),
      ),
    )
    .innerJoin(
      artifactLink,
      and(
        eq(artifactLink.artifactId, artifact.id),
        eq(artifactLink.targetType, "project"),
        eq(artifactLink.targetId, input.projectId),
        eq(artifactLink.workspaceId, actor.workspaceId),
      ),
    )
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        eq(activityEvent.targetType, "artifact"),
        draftEventTypes,
      ),
    )
  const rows = await projectEvents
    .unionAll(issueEvents)
    .unionAll(artifactDraftEvents)
    .orderBy(sql.raw("3 desc"), sql.raw("4 desc"))
    .limit(limit)
  // Only an empty feed pays a second statement: a project outside the
  // workspace is NOT_FOUND, like every other read by id, instead of an empty
  // feed that hides whether the id exists.
  if (rows.length === 0) {
    const [owned] = await db
      .select({ id: project.id })
      .from(project)
      .where(
        and(
          eq(project.id, input.projectId),
          eq(project.workspaceId, actor.workspaceId),
        ),
      )
    if (!owned) throw new NotFoundError("errors.project.notFound")
  }
  return rows.map((row) => ({
    actor: row.actorUserId
      ? {
          id: row.actorUserId,
          image: row.actorImage,
          name: row.actorName ?? "",
          userKind: row.actorUserKind ?? "human",
        }
      : null,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    id: row.id,
    issue: row.issueId
      ? {
          id: row.issueId,
          key: row.issueKey ?? "",
          title: row.issueTitle ?? "",
        }
      : null,
    payload: isActivityDraftDecision(row.type)
      ? null
      : JSON.stringify(projectActivityPayload(row.type, row.payload)),
    runId: activityDraftRunId(row.type, row.payload),
    type: row.type,
  }))
}
