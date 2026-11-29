import { Buffer } from "node:buffer"
import { and, desc, eq, lt, ne, or, sql } from "drizzle-orm"
import {
  activityEvent,
  artifact,
  initiative,
  intake,
  issue,
  milestone,
  project,
  team,
  user,
} from "@/server/db/schema"
import { ValidationError } from "@/server/errors"
import {
  activityDraftRunId,
  isActivityDraftDecision,
  projectActivityPayload,
} from "./activity-payload"
import type { ActivityActorKind, WorkspaceActor } from "./actor"
import type { ActivityTargetType } from "./issue"
import { mentionActivityType } from "./notification"
import type { AppDatabase } from "./types"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const INVALID_CURSOR_KEY = "errors.common.unknown"

interface WorkspaceActivityInput {
  actorKind?: ActivityActorKind
  actorUserId?: string
  cursor?: string | null
  eventId?: string
  limit?: number
  targetType?: ActivityTargetType
}

export interface ActivityEventLinkOption {
  createdAt: Date
  id: string
  type: string
}

export interface WorkspaceActivityItem {
  actor: {
    id: string | null
    image: string | null
    kind: ActivityActorKind
    name: string | null
    userKind: "human" | "agent"
  }
  artifactAvailable: boolean | null
  createdAt: Date
  id: string
  issueId: string | null
  payload: unknown
  runId: string | null
  targetId: string
  targetRoute: "/intakes/$intakeId" | null
  targetTitle: string | null
  targetType: ActivityTargetType
  type: string
}

interface WorkspaceActivityCursor {
  createdAt: Date
  id: string
}

function invalidCursor(): ValidationError {
  return new ValidationError(INVALID_CURSOR_KEY)
}

function decodeCursor(value: string): WorkspaceActivityCursor {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw invalidCursor()

  let decoded: string
  try {
    decoded = Buffer.from(value, "base64url").toString("utf8")
  } catch {
    throw invalidCursor()
  }

  const separator = decoded.indexOf(":")
  if (separator < 1 || separator === decoded.length - 1) throw invalidCursor()

  const timestamp = decoded.slice(0, separator)
  if (!/^-?\d+$/.test(timestamp)) throw invalidCursor()
  const createdAtMs = Number(timestamp)
  const createdAt = new Date(createdAtMs)
  if (
    !Number.isSafeInteger(createdAtMs) ||
    !Number.isFinite(createdAt.getTime()) ||
    Buffer.from(`${createdAtMs}:${decoded.slice(separator + 1)}`).toString(
      "base64url",
    ) !== value
  ) {
    throw invalidCursor()
  }

  return { createdAt, id: decoded.slice(separator + 1) }
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.getTime()}:${id}`).toString("base64url")
}

export async function listWorkspaceActivity(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: WorkspaceActivityInput,
): Promise<{ items: WorkspaceActivityItem[]; nextCursor: string | null }> {
  const requestedLimit = input.limit ?? DEFAULT_LIMIT
  const normalizedLimit = Number.isNaN(requestedLimit)
    ? DEFAULT_LIMIT
    : Math.trunc(requestedLimit)
  const limit = Math.min(Math.max(normalizedLimit, 1), MAX_LIMIT)
  const cursor =
    input.cursor === undefined || input.cursor === null
      ? undefined
      : decodeCursor(input.cursor)

  const rows = await db
    .select({
      actorImage: user.image,
      actorKind: activityEvent.actorKind,
      actorName: user.name,
      actorUserKind: user.kind,
      actorUserId: activityEvent.actorUserId,
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      issueId: activityEvent.issueId,
      issueDeletedAt: issue.deletedAt,
      issueKey: issue.key,
      issueTitle: issue.title,
      payload: activityEvent.payload,
      targetId: activityEvent.targetId,
      targetType: sql<ActivityTargetType>`${activityEvent.targetType}`.as(
        "targetType",
      ),
      artifactTitle: artifact.title,
      artifactDeletedAt: artifact.deletedAt,
      initiativeName: initiative.name,
      intakeTitle: intake.title,
      milestoneName: milestone.name,
      projectName: project.name,
      teamName: team.name,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .leftJoin(user, eq(user.id, activityEvent.actorUserId))
    .leftJoin(
      issue,
      and(
        eq(activityEvent.targetType, "issue"),
        eq(issue.id, activityEvent.targetId),
        eq(issue.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      project,
      and(
        eq(activityEvent.targetType, "project"),
        eq(project.id, activityEvent.targetId),
        eq(project.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      initiative,
      and(
        eq(activityEvent.targetType, "initiative"),
        eq(initiative.id, activityEvent.targetId),
        eq(initiative.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      milestone,
      and(
        eq(activityEvent.targetType, "milestone"),
        eq(milestone.id, activityEvent.targetId),
        eq(milestone.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      artifact,
      and(
        eq(activityEvent.targetType, "artifact"),
        eq(artifact.id, activityEvent.targetId),
        eq(artifact.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      team,
      and(
        eq(activityEvent.targetType, "team"),
        eq(team.id, activityEvent.targetId),
        eq(team.workspaceId, activityEvent.workspaceId),
      ),
    )
    .leftJoin(
      intake,
      and(
        eq(activityEvent.targetType, "intake"),
        eq(intake.id, activityEvent.targetId),
        eq(intake.workspaceId, activityEvent.workspaceId),
      ),
    )
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        // A mention is shown by the comment or description that holds it.
        ne(activityEvent.type, mentionActivityType),
        input.eventId === undefined
          ? undefined
          : eq(activityEvent.id, input.eventId),
        input.actorKind === undefined
          ? undefined
          : eq(activityEvent.actorKind, input.actorKind),
        input.targetType === undefined
          ? undefined
          : eq(activityEvent.targetType, input.targetType),
        input.actorUserId === undefined
          ? undefined
          : eq(activityEvent.actorUserId, input.actorUserId),
        cursor
          ? or(
              lt(activityEvent.createdAt, cursor.createdAt),
              and(
                eq(activityEvent.createdAt, cursor.createdAt),
                lt(activityEvent.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(activityEvent.createdAt), desc(activityEvent.id))
    .limit(limit + 1)

  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  return {
    items: pageRows.map((row) => {
      // A trashed issue keeps its audit events and actors here, but the
      // reference is neutralized like the notification projection: no key,
      // no title (the event's own page stays the issue's read-only surface).
      const issueTrashed =
        row.targetType === "issue" && row.issueDeletedAt !== null
      const payload = isActivityDraftDecision(row.type)
        ? null
        : projectActivityPayload(row.type, row.payload)
      const targetTitle =
        row.targetType === "issue"
          ? !issueTrashed && row.issueKey && row.issueTitle
            ? `${row.issueKey} · ${row.issueTitle}`
            : null
          : row.targetType === "project"
            ? (row.projectName ?? null)
            : row.targetType === "initiative"
              ? (row.initiativeName ?? null)
              : row.targetType === "milestone"
                ? (row.milestoneName ?? null)
                : row.targetType === "artifact"
                  ? (row.artifactTitle ?? null)
                  : row.targetType === "team"
                    ? // A moved team no longer joins in this workspace: the
                      // projected key of the departure keeps it readable.
                      (row.teamName ??
                      (typeof payload?.teamKey === "string"
                        ? payload.teamKey
                        : null))
                    : row.targetType === "intake"
                      ? (row.intakeTitle ?? null)
                      : null
      return {
        actor: {
          id: row.actorUserId,
          image: row.actorImage,
          kind:
            row.actorKind === "ai_agent"
              ? "ai_agent"
              : row.actorKind === "root"
                ? "root"
                : "human",
          name: row.actorName,
          userKind: row.actorUserKind ?? "human",
        },
        artifactAvailable:
          row.targetType === "artifact"
            ? row.artifactTitle !== null && row.artifactDeletedAt === null
            : null,
        createdAt:
          row.createdAt instanceof Date
            ? row.createdAt
            : new Date(row.createdAt),
        id: row.id,
        issueId: row.issueId,
        payload,
        runId: activityDraftRunId(row.type, row.payload),
        targetId: row.targetId,
        targetRoute:
          row.targetType === "intake" && targetTitle
            ? "/intakes/$intakeId"
            : null,
        targetTitle,
        targetType: row.targetType,
        type: row.type,
      }
    }),
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
  }
}

export async function listActivityEventLinkOptions(
  db: AppDatabase,
  actor: WorkspaceActor,
  input: { cursor?: string | null; limit?: number } = {},
): Promise<{ items: ActivityEventLinkOption[]; nextCursor: string | null }> {
  const requestedLimit = input.limit ?? DEFAULT_LIMIT
  const normalizedLimit = Number.isNaN(requestedLimit)
    ? DEFAULT_LIMIT
    : Math.trunc(requestedLimit)
  const limit = Math.min(Math.max(normalizedLimit, 1), MAX_LIMIT)
  const cursor =
    input.cursor === undefined || input.cursor === null
      ? undefined
      : decodeCursor(input.cursor)
  const rows = await db
    .select({
      createdAt: activityEvent.createdAt,
      id: activityEvent.id,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(
      and(
        eq(activityEvent.workspaceId, actor.workspaceId),
        // A mention is shown by the comment or description that holds it.
        ne(activityEvent.type, mentionActivityType),
        cursor
          ? or(
              lt(activityEvent.createdAt, cursor.createdAt),
              and(
                eq(activityEvent.createdAt, cursor.createdAt),
                lt(activityEvent.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(activityEvent.createdAt), desc(activityEvent.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const items = rows.slice(0, limit).map((row) => ({
    createdAt:
      row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    id: row.id,
    type: row.type,
  }))
  const last = items.at(-1)
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null,
  }
}
