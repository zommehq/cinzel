import { and, asc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm"
import type { WebhookEventType } from "@/lib/webhook-fields"
import { webhookPendingCap } from "@/lib/webhook-fields"
import { signCinzelWebhook } from "@/lib/webhook-signature"
import {
  activityEvent,
  issue,
  issueLabel,
  label,
  webhook,
  webhookDelivery,
  workspace,
} from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import type { AppEnv } from "@/server/env"
import { appUrlBase, entityUrl } from "@/server/mcp/tools/urls"
import type { AppDatabase } from "./types"
import {
  defaultEgressClientFactory,
  type EgressClientFactory,
  type EgressGuard,
  type EgressRefusal,
  egressRefusalError,
  resolveEgressGuard,
  withEgressProcessSlot,
} from "./webhook-egress"
import { decryptWebhookSecret } from "./webhook-secret"
import { validateWebhookUrl } from "./webhook-url"

/**
 * Webhook delivery worker (DJA-383). Deliveries are queued by the batch
 * that writes their activity event (`webhookFanOut`); this module drains
 * them. Durability comes from the database, not from the process: a run
 * claims a due row with a 60 s lease, sends it once and records the
 * outcome; a run killed mid-send leaves the lease to expire and the next
 * run (the 15 s EdgeR cron or a later kick) sends the same delivery again
 * — at least once, always with the same delivery id and event id.
 *
 * Outcomes: a 2xx answer is `succeeded`. A refusal of the egress guard is
 * `egress_blocked` (`EGRESS_BAD_TARGET`, `EGRESS_PORT_BLOCKED`,
 * `EGRESS_HOST_BLOCKED`: the destination is unreachable by policy, so the
 * delivery is `failed` at once — in exactly the same terminal state as a
 * delivery exhausted by attempts: `status: "failed"`, lease released,
 * the attempt counted, `nextAttemptAt` left where it was) or, for
 * `EGRESS_TIMEOUT`, a `timeout`; `EGRESS_LIMIT` is `egress_busy` — the
 * guard had no free slot, so the lease is released and the retry is
 * scheduled 5–15 s out, without counting an attempt. Anything else
 * (non-2xx, network error, the rest of the guard's refusals, a URL the
 * policy no longer allows, a secret that no longer decrypts) counts one
 * attempt and schedules the next after `WEBHOOK_RETRY_DELAYS_MS`; the 8th
 * failed attempt closes the row as `failed`, with `nextAttemptAt` left
 * where it was. A disabled webhook's pending rows close as `failed`
 * (`webhook_disabled`) without a send and without counting an attempt; a
 * deleted webhook takes its rows with it (cascade). `lastError` is one of
 * the constant codes below, never a body, URL or secret, and the response
 * body is cancelled unread (a refusal's body is read, at most 4 KiB, to
 * recognize it).
 *
 * Delivery egress (DJA-612): when the EdgeR egress guard is armed
 * (`EDGER_EGRESS_SOCKET` + `EDGER_EGRESS_HOST` injected by the spawn and a
 * Deno runtime), the request goes to `http://<EDGER_EGRESS_HOST>/` over
 * the guard's unix socket, naming the destination in
 * `x-edger-egress-url`; the guard follows up to five redirects, revalidating
 * each hop, and the app follows none (`redirect: "manual"`). A response is
 * a guard refusal only when its `x-edger-egress-error` header names a
 * known code, its status is the code's contract status and its body is the
 * guard's JSON `\{"error": <the same code>, "message": <string>\}` — read
 * only then, at most 4 KiB; otherwise the response is the destination's.
 * Without the guard, outside `ENV=local`, the delivery fails closed with
 * `egress_unavailable` (normal backoff, no fetch); with `ENV=local` it
 * uses the direct fetch, as before.
 *
 * App-side egress concurrency (DJA-612 fix): the guard allows 8 in-flight
 * sends per version, summed over both worker processes, with no queue —
 * a concurrent send beyond the 8 is refused with `EGRESS_LIMIT`. Each
 * process therefore caps itself at 4 in-flight guard sends, shared by the
 * cron and the kick of that process (a send without a slot waits its turn
 * inside the run, it does not fail), and the claim rotates fairly: at most
 * one delivery per webhook in flight, and at most 3 claimed rows per
 * workspace per round, so one workspace's due rows cannot hold the guard's
 * shared slots (and its `EGRESS_LIMIT` refusals) for the others.
 *
 * Backlog cap (DJA-612): a webhook that queues `webhookPendingCap` pending
 * deliveries is disabled at the start of the run (reason `backlog`), and
 * its backlog is closed as `failed` / `webhook_disabled` in one write,
 * attempts and `nextAttemptAt` untouched; the fan-out skips a webhook at the
 * cap, so it does not grow further while disabled. The claim then takes the
 * head of each webhook's queue — one row per webhook, in `(nextAttemptAt, id)`
 * order, over the partial pending indexes — instead of every due row, so the
 * round's cost scales with the number of webhooks, not the backlog.
 */

/** Waits after failed attempts 1..7; the 8th failure is final. */
export const WEBHOOK_RETRY_DELAYS_MS = [
  30_000,
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
] as const
export const webhookMaxAttempts = 8
export const webhookLeaseMs = 60_000
/**
 * Short on purpose: the cron run holds one of the worker's two processes
 * while it waits (admission 2/32/5s), so a hanging receiver must not keep
 * it for long.
 */
export const webhookRequestTimeoutMs = 4_000
/**
 * How long a guard send may wait for a process slot (DJA-612 fix): once
 * the row's lease could expire before the send ends (the lease minus the
 * request timeout minus a 5 s margin), another run may claim the row and
 * the same delivery would go out twice. The send is given up instead and
 * the row goes back to the queue as `egress_busy`, without counting an
 * attempt.
 */
export const egressSlotWaitBudgetMs =
  webhookLeaseMs - webhookRequestTimeoutMs - 5_000
/** Closed deliveries (succeeded or failed) older than this are pruned. */
export const webhookDeliveryRetentionMs = 30 * 24 * 3_600_000
/**
 * Rows one run claims by default (cron and kick). They go out in parallel,
 * so a run lasts about one request timeout at worst.
 */
export const webhookDeliveryBatch = 10

let egressUnavailableWarned = false

/**
 * One line per process when deliveries fail closed for lack of the egress
 * guard (DJA-612): constant, so it carries no URL, payload or secret.
 */
function warnEgressUnavailableOnce(): void {
  if (egressUnavailableWarned) return
  egressUnavailableWarned = true
  console.warn(
    "cinzel webhook egress guard not available: deliveries fail closed",
  )
}

export type WebhookDeliveryError =
  | "egress_blocked"
  | "egress_busy"
  | "egress_unavailable"
  | "http_status"
  | "issue_missing"
  | "network_error"
  | "secret_unavailable"
  | "timeout"
  | "url_not_allowed"
  | "webhook_disabled"

/**
 * An `EGRESS_LIMIT` refusal means the guard had no free slot for the send
 * (DJA-612 fix): the retry waits out the guard's own backoff (3 s, from
 * `x-edger-egress-retry-after`) inside this 5–15 s window, with jitter,
 * without counting an attempt, so a busy guard never burns delivery
 * attempts.
 */
export const egressBusyRetryMinMs = 5_000
export const egressBusyRetryMaxMs = 15_000
/**
 * A delivery still `egress_busy` this long after it was queued is closed
 * like a final failure (the attempt counts): the guard's refusal can be
 * forged by the destination, and without a bound such a row would stay
 * pending, and be sent every 5–15 s, forever. Longer than the whole retry
 * schedule (about 20.7 h), so a busy delivery never closes sooner than one
 * that failed for real.
 */
export const webhookBusyMaxAgeMs = 24 * 3_600_000

function egressBusyRetryAt(now: Date): Date {
  const waitMs =
    egressBusyRetryMinMs +
    Math.floor(Math.random() * (egressBusyRetryMaxMs - egressBusyRetryMinMs))
  return new Date(now.getTime() + waitMs)
}

/**
 * Claim fairness per round (DJA-612 fix): the claim takes one head per
 * webhook, so a webhook with another delivery in flight (a live lease) has
 * no second one claimed while the first lease is live, and no workspace
 * claims more than this many rows in a round. The guard serves 8 in-flight
 * sends per version for every workspace, with no queue: without the caps,
 * one workspace's due rows would hold every slot while the others starve.
 */
export const webhookDeliveryClaimInFlightPerWebhook = 1
export const webhookDeliveryClaimPerWorkspace = 3

export type WebhookDeliveryEnv = Pick<
  AppEnv,
  "APP_URL" | "BETTER_AUTH_SECRET" | "ENV" | "WEBHOOK_ALLOWED_HOSTS"
>

export type DeliverResult = {
  claimed: number
  failed: number
  retried: number
  succeeded: number
}

type Outcome = "failed" | "retried" | "succeeded"

type Claimed = {
  attempts: number
  createdAt: Date
  eventId: string
  eventType: WebhookEventType
  id: string
  leaseUntil: Date
}

/**
 * The backlog cap (DJA-612): at the start of a run, every enabled webhook
 * that queues at least `webhookPendingCap` pending deliveries is disabled
 * with reason `backlog`, and its whole backlog is closed as `failed` /
 * `webhook_disabled` in one write — `attempts` and `nextAttemptAt` are left
 * where they were, so nothing is retried or rescheduled. The count is the
 * same bounded subquery the fan-out uses (one seek in the partial pending
 * index per enabled webhook, at most `webhookPendingCap` entries), never a
 * `GROUP BY` over the whole table. Re-enabling the webhook clears the
 * reason; the closed deliveries stay closed.
 */
async function disableBackloggedWebhooks(
  db: AppDatabase,
  now: Date,
): Promise<void> {
  const atCap = sql`(select count(*) from (select 1 from webhook_delivery as d where d.webhookId = ${webhook.id} and d.status = 'pending' limit ${webhookPendingCap})) >= ${webhookPendingCap}`
  const rows = await db
    .select({ id: webhook.id })
    .from(webhook)
    .where(and(isNull(webhook.disabledAt), atCap))
  if (rows.length === 0) return
  const ids = rows.map((row) => row.id)
  // One batch, so a re-enable cannot land between the two writes, and the
  // cap is counted again inside it: the selection above is only a cheap
  // pre-check, and a webhook disabled, re-enabled and given new events
  // since then must not be stamped from that stale count. The
  // `disabledAt IS NULL` guard keeps a manual disable that raced the count
  // from being re-stamped as `backlog`, and only the webhooks this batch
  // stamped (reason `backlog`, `disabledAt` this run's `now`) get their
  // backlog closed. A row with a live lease is left to its in-flight send,
  // which settles it; if that send asks for a retry, the claim closes the
  // row later as `webhook_disabled`, like any row of a disabled webhook.
  await runAtomic(db, [
    db
      .update(webhook)
      .set({
        disabledAt: now,
        disabledReason: "backlog",
        updatedAt: now,
      })
      .where(and(inArray(webhook.id, ids), isNull(webhook.disabledAt), atCap)),
    db
      .update(webhookDelivery)
      .set({
        lastError: "webhook_disabled",
        leaseUntil: null,
        status: "failed",
      })
      .where(
        and(
          eq(webhookDelivery.status, "pending"),
          or(
            isNull(webhookDelivery.leaseUntil),
            lt(webhookDelivery.leaseUntil, now),
          ),
          inArray(
            webhookDelivery.webhookId,
            db
              .select({ id: webhook.id })
              .from(webhook)
              .where(
                and(
                  inArray(webhook.id, ids),
                  eq(webhook.disabledReason, "backlog"),
                  eq(webhook.disabledAt, now),
                ),
              ),
          ),
        ),
      ),
  ])
}

/**
 * Claims up to `limit` deliveries — the head of each webhook's queue, at
 * most 3 per workspace, taken round-robin across workspaces and then in the
 * `nextAttemptAt`, `id` order —
 * and sends them (in parallel, each bounded by `webhookRequestTimeoutMs`
 * and the per-process egress slot). A row is only sent by the run whose
 * conditional `UPDATE` set its lease, so two concurrent runs never send
 * the same row twice within a lease.
 */
export async function deliverDueWebhooks(
  db: AppDatabase,
  env: WebhookDeliveryEnv,
  options: {
    fetchImpl?: typeof fetch
    limit?: number
    now?: Date
    /**
     * The egress guard the sends go through (DJA-612). `undefined` (the
     * default) resolves it from the runtime: the spawn-injected
     * `EDGER_EGRESS_SOCKET`/`EDGER_EGRESS_HOST` plus the Deno global.
     * `null` forces the no-guard path; an object forces the guard path.
     */
    egress?: EgressGuard | null
    /**
     * Builds the fetch client a guard send rides on. Injected by the
     * tests; the default is one `Deno.createHttpClient` per process and
     * per socket path.
     */
    egressClient?: EgressClientFactory
    /**
     * The wall clock, in milliseconds, that times the wait for a process
     * egress slot. `now` stays fixed for the whole run; this one moves.
     * Injected by the tests; the default is `Date.now`.
     */
    clock?: () => number
  } = {},
): Promise<DeliverResult> {
  const now = options.now ?? new Date()
  // Taken with `now`, before any await: the lease (`now` + 60 s) and the
  // retry windows count from the same instant, claim time included.
  const clock = options.clock ?? Date.now
  const startedAt = clock()
  const limit = Math.max(1, Math.trunc(options.limit ?? webhookDeliveryBatch))
  // Backlog cap first (DJA-612): a webhook at the pending cap is disabled
  // and its backlog closed before the claim, so it stops holding the shared
  // queue (and the shared guard slots) for the other tenants.
  await disableBackloggedWebhooks(db, now)
  const fetchImpl = options.fetchImpl ?? fetch
  const guard =
    options.egress === undefined ? resolveEgressGuard() : options.egress
  const clientFactory = options.egressClient ?? defaultEgressClientFactory
  // The claim takes the head of each webhook's queue (DJA-612), not every
  // due row, so the round's cost scales with the number of webhooks, not
  // the backlog. `heads` holds one row per webhook: its first pending row
  // with `nextAttemptAt <= now`, in `(nextAttemptAt, id)` order — the
  // `webhook_delivery_pending_head_idx` serves the seek and the order —
  // joined back by primary key. A webhook with any pending row under a
  // live lease is skipped for the round (`webhook_delivery_pending_lease_idx`):
  // its in-flight delivery owns the webhook's slot, as before. Disabled
  // webhooks stay in the claim, so their pending rows keep closing as
  // `webhook_disabled` when the claim reaches them. `ROW_NUMBER() OVER
  // (PARTITION BY …)` is plain SQLite, so the memory and the HTTP drivers
  // run the same query. The per-row conditional UPDATE below is still the
  // guard against two runs claiming one row; the lease is unchanged.
  const due = and(
    eq(webhookDelivery.status, "pending"),
    lte(webhookDelivery.nextAttemptAt, now),
    or(isNull(webhookDelivery.leaseUntil), lt(webhookDelivery.leaseUntil, now)),
  )
  const nowMs = now.getTime()
  // One head per webhook, ranked per workspace: the seek and the order come
  // from `webhook_delivery_pending_head_idx`, the in-flight skip from
  // `webhook_delivery_pending_lease_idx`. The round takes every workspace's
  // oldest head before any workspace's second, so another tenant's row goes
  // out in the first round whatever the backlog ahead of it. Plain SQL
  // (window included) so the memory and the HTTP drivers run the same query.
  const candidates = await db.all<{ id: string }>(sql`
    select ranked.id
    from (
      select d.id,
             d.nextAttemptAt,
             row_number() over (
               partition by d.workspaceId
               order by d.nextAttemptAt, d.id
             ) as workspaceRank
      from webhook_delivery as d
      inner join (
        select (
          select d2.id
          from webhook_delivery as d2
          where d2.webhookId = w.id
            and d2.status = 'pending'
            and d2.nextAttemptAt <= ${nowMs}
          order by d2.nextAttemptAt, d2.id
          limit 1
        ) as headId
        from webhook as w
        where not exists (
          select 1
          from webhook_delivery as d3
          where d3.webhookId = w.id
            and d3.status = 'pending'
            and d3.leaseUntil >= ${nowMs}
        )
      ) as h
      on h.headId = d.id
    ) as ranked
    where ranked.workspaceRank <= ${webhookDeliveryClaimPerWorkspace}
    order by ranked.workspaceRank, ranked.nextAttemptAt, ranked.id
    limit ${limit}
  `)
  const leaseUntil = new Date(now.getTime() + webhookLeaseMs)
  const claimed: Claimed[] = []
  for (const candidate of candidates) {
    const rows = await db
      .update(webhookDelivery)
      .set({ leaseUntil })
      .where(and(eq(webhookDelivery.id, candidate.id), due))
      .returning({
        attempts: webhookDelivery.attempts,
        createdAt: webhookDelivery.createdAt,
        eventId: webhookDelivery.eventId,
        eventType: webhookDelivery.eventType,
        id: webhookDelivery.id,
      })
    const row = rows[0]
    if (row) claimed.push({ ...row, leaseUntil })
  }
  const outcomes = await Promise.all(
    claimed.map((row) =>
      deliverOneSafely(db, env, row, now, {
        clientFactory,
        clock,
        fetchImpl,
        guard,
        startedAt,
      }),
    ),
  )
  return {
    claimed: claimed.length,
    failed: outcomes.filter((outcome) => outcome === "failed").length,
    retried: outcomes.filter((outcome) => outcome === "retried").length,
    succeeded: outcomes.filter((outcome) => outcome === "succeeded").length,
  }
}

/** Deletes closed deliveries older than `webhookDeliveryRetentionMs`. */
export async function pruneWebhookDeliveries(
  db: AppDatabase,
  options: { now?: Date } = {},
): Promise<number> {
  const cutoff = new Date(
    (options.now ?? new Date()).getTime() - webhookDeliveryRetentionMs,
  )
  const rows = await db
    .delete(webhookDelivery)
    .where(
      and(
        inArray(webhookDelivery.status, ["succeeded", "failed"]),
        lt(webhookDelivery.createdAt, cutoff),
      ),
    )
    .returning({ id: webhookDelivery.id })
  return rows.length
}

let kickInFlight: Promise<void> | null = null

/**
 * Fire-and-forget delivery right after a write, so a change reaches its
 * endpoints without waiting for the next cron tick. At most one kick runs
 * per process (a kick while one is running returns `null`; the running one
 * or the cron picks the new rows up); failures are swallowed with one
 * constant log line. Nothing depends on the kick finishing: the queue and
 * the cron are the durable path.
 */
export function kickWebhookDelivery(
  db: AppDatabase,
  env: WebhookDeliveryEnv,
  options: {
    egress?: EgressGuard | null
    egressClient?: EgressClientFactory
    fetchImpl?: typeof fetch
  } = {},
): Promise<void> | null {
  if (kickInFlight) return null
  const run = deliverDueWebhooks(db, env, {
    egress: options.egress,
    egressClient: options.egressClient,
    fetchImpl: options.fetchImpl,
    limit: webhookDeliveryBatch,
  }).then(
    () => undefined,
    () => {
      console.warn("cinzel webhook delivery failed")
    },
  )
  kickInFlight = run.finally(() => {
    kickInFlight = null
  })
  return kickInFlight
}

function retryAt(now: Date, attempts: number): Date | null {
  if (attempts >= webhookMaxAttempts) return null
  const delay =
    WEBHOOK_RETRY_DELAYS_MS[attempts - 1] ??
    WEBHOOK_RETRY_DELAYS_MS[WEBHOOK_RETRY_DELAYS_MS.length - 1]
  return new Date(now.getTime() + delay)
}

/** Records the outcome only while this run still holds the lease. */
async function settle(
  db: AppDatabase,
  row: Claimed,
  patch: Partial<typeof webhookDelivery.$inferInsert>,
) {
  await db
    .update(webhookDelivery)
    .set({ ...patch, leaseUntil: null })
    .where(
      and(
        eq(webhookDelivery.id, row.id),
        eq(webhookDelivery.status, "pending"),
        eq(webhookDelivery.leaseUntil, row.leaseUntil),
      ),
    )
}

/**
 * `egress_busy`: the lease is released and the row comes back 5–15 s after
 * `answeredAt`, without counting an attempt — unless it has been queued for
 * `webhookBusyMaxAgeMs`, when it closes like a final failure.
 */
async function settleBusy(
  db: AppDatabase,
  row: Claimed,
  now: Date,
  answeredAt: Date,
  statusCode: number | null,
): Promise<Outcome> {
  if (answeredAt.getTime() - row.createdAt.getTime() >= webhookBusyMaxAgeMs) {
    await settle(db, row, {
      attempts: row.attempts + 1,
      lastAttemptAt: now,
      lastError: "egress_busy",
      lastStatusCode: statusCode,
      status: "failed",
    })
    return "failed"
  }
  await settle(db, row, {
    lastError: "egress_busy",
    lastStatusCode: statusCode,
    nextAttemptAt: egressBusyRetryAt(answeredAt),
  })
  return "retried"
}

async function fail(
  db: AppDatabase,
  row: Claimed,
  now: Date,
  error: WebhookDeliveryError,
  statusCode: number | null = null,
): Promise<Outcome> {
  const attempts = row.attempts + 1
  const next = retryAt(now, attempts)
  await settle(db, row, {
    attempts,
    lastAttemptAt: now,
    lastError: error,
    lastStatusCode: statusCode,
    ...(next ? { nextAttemptAt: next } : { status: "failed" }),
  })
  return next ? "retried" : "failed"
}

function stringField(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null
}

function idList(value: unknown): string[] {
  return typeof value === "string" && value !== "" ? value.split(",") : []
}

/** The public `change` object of an event, from its stored payload. */
function changeOf(
  type: WebhookEventType,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  switch (type) {
    case "issue.assigned":
    case "issue.unassigned":
      return {
        assigneeUserId: stringField(payload.assigneeUserId),
        previousAssigneeUserId: stringField(payload.previousAssigneeUserId),
      }
    case "issue.labels_changed":
      return { added: idList(payload.added), removed: idList(payload.removed) }
    case "issue.status_changed":
      return {
        from: stringField(payload.from),
        to: stringField(payload.to),
      }
    case "issue.commented":
      return {}
  }
}

function parsePayload(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/**
 * The JSON body of one delivery, built at send time from the event and the
 * issue's current state. Identifiers and metadata only: no title,
 * description or comment text.
 */
export async function buildWebhookBody(
  db: AppDatabase,
  env: Pick<AppEnv, "APP_URL">,
  context: {
    actorKind: string
    actorUserId: string | null
    deliveryId: string
    eventCreatedAt: Date
    eventId: string
    eventPayload: string
    eventType: WebhookEventType
    issue: {
      assigneeUserId: string | null
      id: string
      key: string
      projectId: string | null
      status: string
      teamId: string
    }
    workspaceId: string
    workspaceSlug: string | null
  },
): Promise<string> {
  const labels = await db
    .select({ id: label.id, name: label.name })
    .from(issueLabel)
    .innerJoin(label, eq(label.id, issueLabel.labelId))
    .where(
      and(
        eq(issueLabel.issueId, context.issue.id),
        eq(label.workspaceId, context.workspaceId),
      ),
    )
    .orderBy(asc(label.name), asc(label.id))
  return JSON.stringify({
    id: context.eventId,
    deliveryId: context.deliveryId,
    type: context.eventType,
    occurredAt: context.eventCreatedAt.toISOString(),
    workspace: { id: context.workspaceId, slug: context.workspaceSlug },
    actor: { kind: context.actorKind, userId: context.actorUserId },
    issue: {
      id: context.issue.id,
      key: context.issue.key,
      url:
        entityUrl(
          appUrlBase(env.APP_URL),
          "issue",
          context.issue.id,
          context.workspaceSlug ?? undefined,
        ) ?? null,
      projectId: context.issue.projectId,
      teamId: context.issue.teamId,
      status: context.issue.status,
      assigneeUserId: context.issue.assigneeUserId,
      labels,
    },
    change: changeOf(context.eventType, parsePayload(context.eventPayload)),
  })
}

/**
 * `deliverOne`, with anything that throws outside the request itself (a
 * read, building or signing the body, the settle write) counted as a
 * failed attempt, so a poison row reaches `failed` through the normal
 * backoff instead of retrying on every lease expiry. When even recording
 * the failure throws (the database is down), the row stays leased and the
 * lease expiry retries it.
 */
/** What a guard send came back with, decided while holding its slot. */
type GuardAnswer =
  | { kind: "late" }
  | { kind: "answered"; refusal: EgressRefusal; status: number }

type Send = {
  clientFactory: EgressClientFactory
  clock: () => number
  fetchImpl: typeof fetch
  guard: EgressGuard | null
  /** `clock()` when the run took its `now`. */
  startedAt: number
}

async function deliverOneSafely(
  db: AppDatabase,
  env: WebhookDeliveryEnv,
  row: Claimed,
  now: Date,
  send: Send,
): Promise<Outcome | null> {
  try {
    return await deliverOne(db, env, row, now, send)
  } catch {
    try {
      return await fail(db, row, now, "network_error")
    } catch {
      return null
    }
  }
}

async function deliverOne(
  db: AppDatabase,
  env: WebhookDeliveryEnv,
  row: Claimed,
  now: Date,
  send: Send,
): Promise<Outcome | null> {
  const [context] = await db
    .select({
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
      disabledAt: webhook.disabledAt,
      eventCreatedAt: activityEvent.createdAt,
      eventPayload: activityEvent.payload,
      issueAssigneeUserId: issue.assigneeUserId,
      issueId: issue.id,
      issueKey: issue.key,
      issueProjectId: issue.projectId,
      issueStatus: issue.status,
      issueTeamId: issue.teamId,
      secretCiphertext: webhook.secretCiphertext,
      url: webhook.url,
      webhookId: webhook.id,
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
    })
    .from(webhookDelivery)
    .innerJoin(webhook, eq(webhook.id, webhookDelivery.webhookId))
    .innerJoin(activityEvent, eq(activityEvent.id, webhookDelivery.eventId))
    .innerJoin(workspace, eq(workspace.id, webhookDelivery.workspaceId))
    .leftJoin(
      issue,
      and(
        eq(issue.id, activityEvent.issueId),
        eq(issue.workspaceId, webhookDelivery.workspaceId),
      ),
    )
    .where(eq(webhookDelivery.id, row.id))
  // The webhook was deleted after the claim: its rows went with it.
  if (!context) return null
  if (context.disabledAt !== null) {
    await settle(db, row, {
      lastError: "webhook_disabled",
      status: "failed",
    })
    return "failed"
  }
  if (
    context.issueId === null ||
    context.issueKey === null ||
    context.issueStatus === null ||
    context.issueTeamId === null
  ) {
    await settle(db, row, {
      attempts: row.attempts + 1,
      lastAttemptAt: now,
      lastError: "issue_missing",
      status: "failed",
    })
    return "failed"
  }
  let url: string
  try {
    url = validateWebhookUrl(context.url, env)
  } catch {
    return fail(db, row, now, "url_not_allowed")
  }
  let secret: string
  try {
    secret = await decryptWebhookSecret({
      authSecret: env.BETTER_AUTH_SECRET,
      ciphertext: context.secretCiphertext,
      webhookId: context.webhookId,
    })
  } catch {
    return fail(db, row, now, "secret_unavailable")
  }
  const body = await buildWebhookBody(db, env, {
    actorKind: context.actorKind,
    actorUserId: context.actorUserId,
    deliveryId: row.id,
    eventCreatedAt: context.eventCreatedAt,
    eventId: row.eventId,
    eventPayload: context.eventPayload,
    eventType: row.eventType,
    issue: {
      assigneeUserId: context.issueAssigneeUserId,
      id: context.issueId,
      key: context.issueKey,
      projectId: context.issueProjectId,
      status: context.issueStatus,
      teamId: context.issueTeamId,
    },
    workspaceId: context.workspaceId,
    workspaceSlug: context.workspaceSlug,
  })
  const timestamp = Math.floor(now.getTime() / 1000)
  const signature = await signCinzelWebhook({
    rawBody: body,
    secret,
    timestamp,
  })
  const headers = {
    "Cinzel-Event-Id": row.eventId,
    "Cinzel-Event-Type": row.eventType,
    "Cinzel-Webhook-Id": row.id,
    "Cinzel-Webhook-Signature": `v1=${signature}`,
    "Cinzel-Webhook-Timestamp": String(timestamp),
    "Content-Type": "application/json",
    "Idempotency-Key": row.id,
    "User-Agent": "Cinzel-Webhooks/1",
  }
  let status: number
  if (send.guard !== null) {
    // Through the egress guard (DJA-612): the request targets the guard's
    // fake authority over its unix socket, the destination rides in
    // `x-edger-egress-url`, and the app follows no redirect — the guard
    // does, revalidating every hop. The guard allows 8 in-flight sends per
    // version (both worker processes summed, no queue); this process caps
    // itself at 4, shared by its cron and kick, and a send without a slot
    // waits its turn instead of failing (DJA-612 fix).
    const target = `http://${send.guard.host}/`
    const client = send.clientFactory(send.guard)
    let answer: GuardAnswer
    try {
      answer = await withEgressProcessSlot(async () => {
        // A slot that came too late for the lease: give the row back
        // instead of risking a second run sending it too.
        if (send.clock() - send.startedAt > egressSlotWaitBudgetMs) {
          return { kind: "late" }
        }
        const response = await send.fetchImpl(target, {
          body,
          headers: { ...headers, "x-edger-egress-url": url },
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(webhookRequestTimeoutMs),
          client,
        } as RequestInit)
        // The guard holds its own slot until the response body ends, so
        // the body is read or cancelled while this process still holds
        // its slot. A refusal's body is the guard's small JSON, read (at
        // most 4 KiB) only when the header and the contract status already
        // match; anything else is the destination's answer, cancelled
        // unread.
        const refusal = await egressRefusalError({
          body: response.body,
          headers: response.headers,
          status: response.status,
        })
        if (refusal === null) {
          await response.body?.cancel().catch(() => undefined)
        }
        return { kind: "answered", refusal, status: response.status }
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return fail(
        db,
        row,
        now,
        name === "TimeoutError" || name === "AbortError"
          ? "timeout"
          : "network_error",
      )
    }
    // `now` is fixed before the claim; a send that waited for a slot was
    // answered later, so the busy retry window counts from the answer.
    const answeredAt = new Date(
      now.getTime() + Math.max(0, send.clock() - send.startedAt),
    )
    if (answer.kind === "late") {
      // Nothing was sent, so no attempt counts.
      return settleBusy(db, row, now, answeredAt, null)
    }
    status = answer.status
    const refusal = answer.refusal
    if (refusal !== null) {
      if (refusal === "egress_blocked") {
        // The destination is unreachable by policy: no retry can fix it,
        // so the delivery is final at once, in the same state as a final
        // failure (the attempt counts, `nextAttemptAt` stays).
        await settle(db, row, {
          attempts: row.attempts + 1,
          lastAttemptAt: now,
          lastError: refusal,
          lastStatusCode: status,
          status: "failed",
        })
        return "failed"
      }
      if (refusal === "egress_busy") {
        // The guard had no free slot: release the lease and retry after
        // its own backoff window, without counting an attempt (DJA-612
        // fix) — a busy guard must never burn delivery attempts.
        return settleBusy(db, row, now, answeredAt, status)
      }
      return fail(db, row, now, refusal, status)
    }
  } else if (env.ENV !== "local") {
    // No guard and no local exemption: fail closed. The guard can come
    // back, so the attempt follows the normal backoff.
    warnEgressUnavailableOnce()
    return fail(db, row, now, "egress_unavailable")
  } else {
    // Local development (and the `ENV=local` tests): the direct fetch,
    // unchanged — a redirect is an error, and nothing else may answer.
    let response: Response
    try {
      response = await send.fetchImpl(url, {
        body,
        headers,
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(webhookRequestTimeoutMs),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      return fail(
        db,
        row,
        now,
        name === "TimeoutError" || name === "AbortError"
          ? "timeout"
          : "network_error",
      )
    }
    // The body is never read: cancelling frees the connection whatever the
    // receiver sent back.
    await response.body?.cancel().catch(() => undefined)
    status = response.status
  }
  if (status >= 200 && status < 300) {
    await settle(db, row, {
      attempts: row.attempts + 1,
      deliveredAt: now,
      lastAttemptAt: now,
      lastError: null,
      lastStatusCode: status,
      status: "succeeded",
    })
    return "succeeded"
  }
  return fail(db, row, now, "http_status", status)
}
