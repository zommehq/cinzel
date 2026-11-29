import { and, desc, eq, type SQL, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core"
import {
  isWebhookEventType,
  WEBHOOK_EVENT_TYPES,
  type WebhookDeliveryStatus,
  type WebhookEventType,
  webhookDeliveriesListMax,
  webhookPendingCap,
  webhooksPerWorkspaceMax,
} from "@/lib/webhook-fields"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  issue,
  project,
  webhook,
  webhookDelivery,
  workspace,
} from "@/server/db/schema"
import { insertWhen } from "@/server/db/transaction"
import type { AppEnv } from "@/server/env"
import { NotFoundError, ValidationError } from "@/server/errors"
import { assertWorkspaceAdmin, type WorkspaceActor } from "./actor"
import { assertProjectLive } from "./project-lifecycle"
import type { AppDatabase } from "./types"
import { encryptWebhookSecret, generateWebhookSecret } from "./webhook-secret"
import { validateWebhookUrl } from "./webhook-url"

/**
 * The event alias the `events` predicate of `webhookFanOut` sees. It renders
 * as `"e"`, the same alias `notificationFanOut` uses (`fanOutEvent`), so one
 * predicate serves both fan-outs of a batch.
 */
const webhookEvent = alias(activityEvent, "e")

/** Activity types that can become a webhook event. */
const WEBHOOK_ACTIVITY_TYPES = [
  "issue.assigned",
  "issue.labels_changed",
  "issue.status_changed",
  "issue.commented",
] as const

/** A v4 UUID minted by SQLite, one per delivery row the fan-out creates. */
const sqlRandomUuid = sql.raw(
  "lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))",
)

/**
 * The public event name of an activity row (alias `e`): `issue.assigned`
 * with an empty (or absent) assignee is `issue.unassigned`; the other three
 * keep their activity type.
 */
const publicEventType = sql`(case when ${webhookEvent.type} = 'issue.assigned' then (case when coalesce(json_extract(${webhookEvent.payload}, '$.assigneeUserId'), '') = '' then 'issue.unassigned' else 'issue.assigned' end) else ${webhookEvent.type} end)`

/**
 * The statement that queues webhook deliveries for a set of activity events,
 * meant to sit in the same batch as the events, after the change they
 * describe (it reads the issue's project from the state the batch leaves).
 * `events` selects the batch's own rows of `activity_event` (alias `e`).
 *
 * One `INSERT … SELECT` joining those events with the workspace's enabled
 * webhooks: only the four activity types behind the public events match,
 * a project-scoped webhook only matches events of an issue in that
 * project, and a webhook with `eventTypes` only matches the names it lists.
 * A workspace without webhooks joins nothing, so the statement writes
 * nothing; the `(webhookId, eventId)` unique index makes a replay a no-op.
 * Deliveries are due at `now`.
 *
 * The backlog cap (DJA-612): a webhook that already queues
 * `webhookPendingCap` pending deliveries is skipped — the count is a
 * bounded subquery per webhook (the partial pending index), so the cap
 * costs at most `webhookPendingCap` index entries per webhook. The worker
 * disables a webhook that reaches the cap and closes its backlog.
 */
export function webhookFanOut(
  db: AppDatabase,
  input: { events: SQL; now: Date; workspaceId: string },
) {
  const now = input.now.getTime()
  // Column order follows the table definition (`insert().select()` maps positionally).
  // The pending cap (DJA-612) holds for a whole batch of events: the inner
  // select numbers each webhook's new rows (events already queued for it
  // excluded, so a replay takes no room) and the outer one keeps only what
  // fits under the cap; the count reads the pending partial index, at most
  // `webhookPendingCap` entries per webhook.
  return db
    .insert(webhookDelivery)
    .select(
      sql`select 0, ${now}, null, c.eventId, c.eventType, ${sqlRandomUuid}, null, null, null, null, ${now}, 'pending', c.webhookId, c.workspaceId
        from (
          select ${webhookEvent.id} as eventId,
            ${publicEventType} as eventType,
            w.id as webhookId,
            ${webhookEvent.workspaceId} as workspaceId,
            row_number() over (partition by w.id order by ${webhookEvent.createdAt}, ${webhookEvent.id}) as rank,
            (select count(*) from (select 1 from webhook_delivery as q where q.webhookId = w.id and q.status = 'pending' limit ${webhookPendingCap})) as pending
          from ${activityEvent} as ${webhookEvent}
          join ${webhook} as w on w.workspaceId = ${webhookEvent.workspaceId} and w.disabledAt is null
          where ${webhookEvent.workspaceId} = ${input.workspaceId}
            and (${input.events})
            and ${webhookEvent.type} in (${sql.join(
              WEBHOOK_ACTIVITY_TYPES.map((type) => sql`${type}`),
              sql`, `,
            )})
            and (w.projectId is null or w.projectId = (
              select i.projectId from ${issue} as i
              where i.id = ${webhookEvent.issueId} and i.workspaceId = ${webhookEvent.workspaceId}
            ))
            and (w.eventTypes is null or instr(',' || w.eventTypes || ',', ',' || ${publicEventType} || ',') > 0)
            and not exists (
              select 1 from webhook_delivery as x
              where x.webhookId = w.id and x.eventId = ${webhookEvent.id}
            )
        ) as c
        where c.rank <= ${webhookPendingCap} - c.pending`,
    )
    .onConflictDoNothing()
}

export type WebhookView = {
  createdAt: Date
  createdByUserId: string
  disabledAt: Date | null
  /** Why it is disabled: `manual` (the owner) or `backlog` (the worker, at the pending cap); `null` while active. */
  disabledReason: "backlog" | "manual" | null
  /** Subscribed public events; `null` means all five. */
  eventTypes: WebhookEventType[] | null
  id: string
  projectId: string | null
  updatedAt: Date
  url: string
}

export type WebhookDeliveryView = {
  attempts: number
  createdAt: Date
  deliveredAt: Date | null
  eventId: string
  eventType: WebhookEventType
  id: string
  lastAttemptAt: Date | null
  lastError: string | null
  lastStatusCode: number | null
  nextAttemptAt: Date
  status: WebhookDeliveryStatus
}

/** The stored comma list as names, in catalog order; `null` means all. */
export function parseWebhookEventTypes(
  stored: string | null,
): WebhookEventType[] | null {
  if (stored === null) return null
  const names = stored.split(",")
  return WEBHOOK_EVENT_TYPES.filter((name) => names.includes(name))
}

/**
 * The filter to store: `null` (all) for an absent list or one naming all
 * five, otherwise the distinct names in catalog order. An empty list or an
 * unknown name is refused (`errors.webhook.eventTypesInvalid`).
 */
function normalizeEventTypes(
  input: readonly string[] | null | undefined,
): string | null {
  if (input === null || input === undefined) return null
  if (input.length === 0 || input.some((name) => !isWebhookEventType(name))) {
    throw new ValidationError("errors.webhook.eventTypesInvalid")
  }
  const chosen = WEBHOOK_EVENT_TYPES.filter((name) => input.includes(name))
  return chosen.length === WEBHOOK_EVENT_TYPES.length ? null : chosen.join(",")
}

const webhookColumns = {
  createdAt: webhook.createdAt,
  createdByUserId: webhook.createdByUserId,
  disabledAt: webhook.disabledAt,
  disabledReason: webhook.disabledReason,
  eventTypes: webhook.eventTypes,
  id: webhook.id,
  projectId: webhook.projectId,
  updatedAt: webhook.updatedAt,
  url: webhook.url,
}

function toView(row: {
  createdAt: Date
  createdByUserId: string
  disabledAt: Date | null
  disabledReason: string | null
  eventTypes: string | null
  id: string
  projectId: string | null
  updatedAt: Date
  url: string
}): WebhookView {
  return {
    createdAt: row.createdAt,
    createdByUserId: row.createdByUserId,
    disabledAt: row.disabledAt,
    disabledReason:
      row.disabledReason === "manual" || row.disabledReason === "backlog"
        ? row.disabledReason
        : null,
    eventTypes: parseWebhookEventTypes(row.eventTypes),
    id: row.id,
    projectId: row.projectId,
    updatedAt: row.updatedAt,
    url: row.url,
  }
}

export type CreateWebhookEnv = Pick<
  AppEnv,
  "BETTER_AUTH_SECRET" | "ENV" | "WEBHOOK_ALLOWED_HOSTS"
>

/**
 * Registers an endpoint (owner or admin). The URL passes
 * `validateWebhookUrl`; `projectId` must name a project of the workspace;
 * `eventTypes` narrows the subscription (absent = all five). The signing
 * secret is minted here and returned once, next to the webhook; only its
 * ciphertext is stored. The insert re-checks the project and the
 * `webhooksPerWorkspaceMax` cap at write time.
 */
export async function createWebhook(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    env: CreateWebhookEnv
    eventTypes?: readonly string[] | null
    now?: Date
    projectId?: string | null
    url: string
  },
): Promise<{ secret: string; webhook: WebhookView }> {
  const actor = assertWorkspaceAdmin(input.actor)
  const url = validateWebhookUrl(input.url, input.env)
  const eventTypes = normalizeEventTypes(input.eventTypes)
  const projectId = input.projectId ?? null
  if (projectId) await assertProjectLive(db, actor, projectId)
  const now = input.now ?? new Date()
  const id = generateId()
  const secret = generateWebhookSecret()
  const secretCiphertext = await encryptWebhookSecret({
    authSecret: input.env.BETTER_AUTH_SECRET,
    secret,
    webhookId: id,
  })
  const projectAlive = projectId
    ? sql`exists (select 1 from ${project} as p where p.id = ${projectId} and p.workspaceId = ${actor.workspaceId} and p.deletedAt is null)`
    : sql`1`
  const underCap = sql`(select count(*) from ${webhook} as h where h.workspaceId = ${actor.workspaceId}) < ${webhooksPerWorkspaceMax}`
  // Column order follows the table definition (`insertWhen` maps positionally).
  const inserted = await insertWhen(
    db,
    webhook,
    {
      createdAt: now,
      createdByUserId: actor.userId,
      disabledAt: null,
      disabledReason: null,
      eventTypes,
      id,
      projectId,
      secretCiphertext,
      updatedAt: now,
      url,
      workspaceId: actor.workspaceId,
    },
    workspace,
    and(eq(workspace.id, actor.workspaceId), projectAlive, underCap) as SQL,
  ).returning(webhookColumns)
  const row = inserted[0]
  if (!row) {
    if (projectId) {
      await assertProjectLive(db, actor, projectId)
      const found = await db.query.project.findFirst({
        columns: { id: true },
        where: and(
          eq(project.id, projectId),
          eq(project.workspaceId, actor.workspaceId),
        ),
      })
      if (!found) throw new NotFoundError("errors.project.notFound")
    }
    throw new ValidationError("errors.webhook.tooMany")
  }
  return { secret, webhook: toView(row) }
}

/** The workspace's webhooks, newest first (owner or admin). No secrets. */
export async function listWebhooks(
  db: AppDatabase,
  input: WorkspaceActor,
): Promise<WebhookView[]> {
  const actor = assertWorkspaceAdmin(input)
  const rows = await db
    .select(webhookColumns)
    .from(webhook)
    .where(eq(webhook.workspaceId, actor.workspaceId))
    .orderBy(desc(webhook.createdAt), desc(webhook.id))
  return rows.map(toView)
}

/**
 * Disables (`disabled: true`) or re-enables a webhook (owner or admin). A
 * disabled webhook gets no new deliveries; pending ones are closed as
 * `failed` (`webhook_disabled`) when the worker reaches them. Disabling an
 * already disabled webhook keeps its original `disabledAt` and reason; the
 * reason records `manual` here (and `backlog` only when the worker disabled
 * it at the pending cap). Re-enabling clears both, so a webhook disabled by
 * backlog starts receiving new events again; its closed deliveries stay
 * closed.
 */
export async function setWebhookDisabled(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    disabled: boolean
    now?: Date
    webhookId: string
  },
): Promise<WebhookView> {
  const actor = assertWorkspaceAdmin(input.actor)
  const now = input.now ?? new Date()
  const rows = await db
    .update(webhook)
    .set({
      disabledAt: input.disabled
        ? sql`coalesce(${webhook.disabledAt}, ${now.getTime()})`
        : null,
      disabledReason: input.disabled
        ? sql`coalesce(${webhook.disabledReason}, 'manual')`
        : null,
      updatedAt: now,
    })
    .where(
      and(
        eq(webhook.id, input.webhookId),
        eq(webhook.workspaceId, actor.workspaceId),
      ),
    )
    .returning(webhookColumns)
  const row = rows[0]
  if (!row) throw new NotFoundError("errors.webhook.notFound")
  return toView(row)
}

/** Deletes a webhook and, by cascade, its deliveries (owner or admin). */
export async function deleteWebhook(
  db: AppDatabase,
  input: { actor: WorkspaceActor; webhookId: string },
): Promise<{ id: string }> {
  const actor = assertWorkspaceAdmin(input.actor)
  const rows = await db
    .delete(webhook)
    .where(
      and(
        eq(webhook.id, input.webhookId),
        eq(webhook.workspaceId, actor.workspaceId),
      ),
    )
    .returning({ id: webhook.id })
  if (!rows[0]) throw new NotFoundError("errors.webhook.notFound")
  return { id: rows[0].id }
}

/** Where the previous page ended: the last row's `createdAt` (ms) and `id`. */
export type WebhookDeliveryCursor = { createdAt: number; id: string }

/**
 * One page of a webhook's deliveries, newest first (owner or admin), keyset
 * on `(createdAt, id)`. Status fields only: no payload, URL or secret.
 */
export async function listWebhookDeliveries(
  db: AppDatabase,
  input: {
    actor: WorkspaceActor
    before?: WebhookDeliveryCursor
    limit?: number
    webhookId: string
  },
): Promise<{
  items: WebhookDeliveryView[]
  nextCursor: WebhookDeliveryCursor | null
}> {
  const actor = assertWorkspaceAdmin(input.actor)
  const owner = await db.query.webhook.findFirst({
    columns: { id: true },
    where: and(
      eq(webhook.id, input.webhookId),
      eq(webhook.workspaceId, actor.workspaceId),
    ),
  })
  if (!owner) throw new NotFoundError("errors.webhook.notFound")
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? 50)),
    webhookDeliveriesListMax,
  )
  const before = input.before
  const rows = await db
    .select({
      attempts: webhookDelivery.attempts,
      createdAt: webhookDelivery.createdAt,
      deliveredAt: webhookDelivery.deliveredAt,
      eventId: webhookDelivery.eventId,
      eventType: webhookDelivery.eventType,
      id: webhookDelivery.id,
      lastAttemptAt: webhookDelivery.lastAttemptAt,
      lastError: webhookDelivery.lastError,
      lastStatusCode: webhookDelivery.lastStatusCode,
      nextAttemptAt: webhookDelivery.nextAttemptAt,
      status: webhookDelivery.status,
    })
    .from(webhookDelivery)
    .where(
      and(
        eq(webhookDelivery.webhookId, owner.id),
        eq(webhookDelivery.workspaceId, actor.workspaceId),
        before
          ? sql`(${webhookDelivery.createdAt} < ${before.createdAt} or (${webhookDelivery.createdAt} = ${before.createdAt} and ${webhookDelivery.id} < ${before.id}))`
          : undefined,
      ),
    )
    .orderBy(desc(webhookDelivery.createdAt), desc(webhookDelivery.id))
    // One row past the page tells whether another page exists.
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const pageRows = rows.slice(0, limit)
  const last = pageRows.at(-1)
  return {
    items: pageRows,
    nextCursor:
      hasMore && last
        ? { createdAt: last.createdAt.getTime(), id: last.id }
        : null,
  }
}
