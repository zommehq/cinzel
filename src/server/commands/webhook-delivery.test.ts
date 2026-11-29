import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { eq, sql } from "drizzle-orm"
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { webhookPendingCap } from "@/lib/webhook-fields"
import { verifyCinzelWebhook } from "@/lib/webhook-signature"
import * as schema from "@/server/db/schema"
import { webhookDelivery } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { wallClockBudget } from "@/server/test/wall-clock"
import { handleWebhookCronRequest } from "@/server/webhook-cron"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"
import {
  addComment,
  assignIssue,
  createIssue,
  updateIssueStatus,
} from "./issue"
import { createLabel, setIssueLabels } from "./label"
import type { AppDatabase } from "./types"
import { createWebhook, setWebhookDisabled } from "./webhook"
import {
  deliverDueWebhooks,
  egressBusyRetryMaxMs,
  egressBusyRetryMinMs,
  egressSlotWaitBudgetMs,
  kickWebhookDelivery,
  pruneWebhookDeliveries,
  WEBHOOK_RETRY_DELAYS_MS,
  webhookBusyMaxAgeMs,
  webhookDeliveryRetentionMs,
  webhookMaxAttempts,
} from "./webhook-delivery"
import {
  type EgressGuard,
  egressProcessConcurrencyLimit,
  withEgressProcessSlot,
} from "./webhook-egress"

const env = {
  APP_URL: "https://cinzel.test/",
  BETTER_AUTH_SECRET: "test-auth-secret-0123456789abcdef0123",
  ENV: "production",
  WEBHOOK_ALLOWED_HOSTS: "hooks.example.com",
}
const url = "https://hooks.example.com/cinzel"
const t0 = new Date(Date.UTC(2026, 9, 17, 12, 0, 0))
const later = (ms: number) => new Date(t0.getTime() + ms)

/**
 * The EdgeR egress guard (DJA-612) every delivery test goes through: the
 * production spawn injects `EDGER_EGRESS_SOCKET`/`EDGER_EGRESS_HOST` and
 * runs the bundle on Deno; the tests inject the guard and its client
 * factory explicitly instead of stubbing the runtime.
 */
const egressGuard: EgressGuard = {
  host: "edger-egress.invalid",
  socket: "/fake/edger-egress.sock",
}
const egressClient = { name: "fake-egress-client" }
const egressOptions = {
  // A frozen wall clock: no send waits for a process slot unless a test
  // moves it.
  clock: () => 0,
  egress: egressGuard,
  egressClient: () => egressClient,
}
const egressUrl = `http://${egressGuard.host}/`

type Sent = { body: string; headers: Headers; url: string }

/**
 * A fake endpoint: records every request and answers with `respond`. In
 * `guard` mode (DJA-612) it proves the egress contract for every call: the
 * fake authority as the URL, the destination in `x-edger-egress-url`, the
 * guard's client, and no direct call to the destination; otherwise it
 * proves the direct local fetch.
 */
function receiver(
  respond: (sent: Sent, index: number) => Response | Promise<Response>,
  guard?: { client: unknown; host: string },
) {
  const sent: Sent[] = []
  const fetchImpl = (async (
    input: RequestInfo | URL,
    init?: RequestInit & { client?: unknown },
  ) => {
    const request: Sent = {
      body: String(init?.body ?? ""),
      headers: new Headers(init?.headers),
      url: String(input),
    }
    if (guard) {
      expect(init?.redirect).toBe("manual")
      expect(request.url).toBe(`http://${guard.host}/`)
      expect(init?.client).toBe(guard.client)
      expect(request.headers.get("x-edger-egress-url")).not.toBeNull()
    } else {
      expect(init?.redirect).toBe("error")
    }
    expect(init?.method).toBe("POST")
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    sent.push(request)
    return respond(request, sent.length - 1)
  }) as typeof fetch
  return { fetchImpl, sent }
}

const guard = { client: egressClient, host: egressGuard.host }

async function createLocalLibsqlDb() {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-webhook-delivery-"))
  const client = createClient({ url: `file:${join(directory, "test.db")}` })
  const close = () => {
    client.close()
    rmSync(directory, { force: true, recursive: true })
  }
  await applyMigrations(client, defaultMigrationsDir())
  return { close, db: drizzleLibsql(client, { schema }) as AppDatabase }
}

async function scenario(db: AppDatabase) {
  const owner = await seedOwner(db, { now: t0 })
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const created = await createIssue(db, {
    actor: owner.actor,
    now: t0,
    teamId: owner.teamId,
    title: "Título que não pode vazar",
  })
  const hook = await createWebhook(db, {
    actor: owner.actor,
    env,
    now: t0,
    url,
  })
  return { hook, issueId: created.id, member, owner }
}

async function rows(db: AppDatabase) {
  return db.select().from(webhookDelivery)
}

/**
 * `count` extra pending deliveries for one webhook, straight into the queue
 * (DJA-612): copies the workspace's newest `eventType` event and queues each
 * copy. The app builds the same state one event at a time through the
 * fan-out; the copies only let the test reach the cap fast. The source id is
 * anchored before the copies exist because a copy keeps the event type.
 */
async function seedPendingBacklog(
  db: AppDatabase,
  input: {
    count: number
    eventType: string
    webhookId: string
    workspaceId: string
  },
): Promise<void> {
  const nowMs = Date.now()
  const [source] = await db.all<{ id: string }>(sql`
    select id from activity_event
    where type = ${input.eventType}
    order by rowid desc limit 1
  `)
  const columns = (
    await db.all<{ name: string }>(
      sql`select name from pragma_table_info('activity_event')`,
    )
  ).map((column) => column.name)
  const copied = sql.raw(
    columns
      .map((name) => (name === "id" ? `e."id" || '-b' || n.i` : `e."${name}"`))
      .join(", "),
  )
  const columnList = sql.raw(columns.map((name) => `"${name}"`).join(", "))
  await db.run(sql`
    with recursive n(i) as (select 1 union all select i + 1 from n where i < ${input.count})
    insert into activity_event (${columnList})
    select ${copied}
    from n, (select * from activity_event where id = ${source?.id ?? ""}) as e
  `)
  await db.run(sql`
    insert into webhook_delivery
      (id, attempts, createdAt, eventId, eventType, nextAttemptAt, status, webhookId, workspaceId)
    select e.id || ':' || ${input.webhookId}, 0, ${nowMs}, e.id, ${input.eventType}, ${nowMs}, 'pending', ${input.webhookId}, ${input.workspaceId}
    from activity_event as e
    where e.id like ${`${source?.id ?? ""}-b%`}
  `)
}

/**
 * The database, except that the first `select` the caller awaits runs
 * `between` after its rows come back and before the caller sees them: a run
 * paused right after its first read, while other work lands.
 */
function pauseAfterFirstSelect(
  db: AppDatabase,
  between: () => Promise<void>,
): AppDatabase {
  let paused = false
  const wrap = (builder: object): object =>
    new Proxy(builder, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (key === "then" && typeof value === "function") {
          return (
            resolve: (rows: unknown) => unknown,
            reject: (error: unknown) => unknown,
          ) =>
            (target as PromiseLike<unknown>)
              .then(async (rows) => {
                await between()
                return rows
              })
              .then(resolve, reject)
        }
        if (typeof value !== "function") return value
        return (...args: unknown[]) => {
          const next = value.apply(target, args)
          return next !== null && typeof next === "object" ? wrap(next) : next
        }
      },
    })
  return new Proxy(db, {
    get(target, key, receiver) {
      if (key === "select" && !paused) {
        paused = true
        return (...args: Parameters<AppDatabase["select"]>) =>
          wrap(target.select(...args))
      }
      return Reflect.get(target, key, receiver)
    },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("deliverDueWebhooks", () => {
  for (const driver of ["memory", "libsql"] as const) {
    test(`delivers a signed event through the guard the receiver verifies (${driver})`, async () => {
      const local = driver === "libsql" ? await createLocalLibsqlDb() : null
      const db = local?.db ?? createMemoryDb()
      try {
        const { hook, issueId, member, owner } = await scenario(db)
        const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
        await setIssueLabels(db, {
          actor: owner.actor,
          issueId,
          labelIds: [bug.id],
          now: t0,
        })
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: member.userId,
          issueId,
          now: t0,
        })
        const verdicts: unknown[] = []
        const { fetchImpl, sent } = receiver(async (request) => {
          verdicts.push(
            await verifyCinzelWebhook({
              headers: request.headers,
              now: t0,
              rawBody: request.body,
              secret: hook.secret,
            }),
          )
          return new Response("ignored body", { status: 200 })
        }, guard)
        // The per-webhook fairness window (DJA-612 fix) keeps one delivery
        // of a webhook in flight at a time: the round sends the first of
        // the two due rows, the next round the second.
        const first = await deliverDueWebhooks(db, env, {
          fetchImpl,
          ...egressOptions,
          now: t0,
        })
        expect(first).toEqual({
          claimed: 1,
          failed: 0,
          retried: 0,
          succeeded: 1,
        })
        const second = await deliverDueWebhooks(db, env, {
          fetchImpl,
          ...egressOptions,
          now: t0,
        })
        expect(second).toEqual({
          claimed: 1,
          failed: 0,
          retried: 0,
          succeeded: 1,
        })
        expect(verdicts).toEqual([{ ok: true }, { ok: true }])
        const assigned = sent.find(
          (request) =>
            request.headers.get("Cinzel-Event-Type") === "issue.assigned",
        )
        if (!assigned) throw new Error("no issue.assigned delivery")
        const body = JSON.parse(assigned.body)
        const stored = (await rows(db)).find(
          (row) => row.eventType === "issue.assigned",
        )
        // The app never calls the destination (DJA-612): the request
        // targets the guard's fake authority and carries it in the header.
        expect(assigned.url).toBe(egressUrl)
        expect(assigned.headers.get("x-edger-egress-url")).toBe(url)
        expect(assigned.headers.get("Content-Type")).toBe("application/json")
        expect(assigned.headers.get("User-Agent")).toBe("Cinzel-Webhooks/1")
        expect(assigned.headers.get("Cinzel-Webhook-Id")).toBe(stored?.id)
        expect(assigned.headers.get("Idempotency-Key")).toBe(stored?.id)
        expect(assigned.headers.get("Cinzel-Event-Id")).toBe(stored?.eventId)
        expect(assigned.headers.get("Cinzel-Webhook-Timestamp")).toBe(
          String(Math.floor(t0.getTime() / 1000)),
        )
        expect(assigned.headers.get("Cinzel-Webhook-Signature")).toMatch(
          /^v1=[0-9a-f]{64}$/,
        )
        const issueRow = await db.query.issue.findFirst({
          where: eq(schema.issue.id, issueId),
        })
        const workspaceRow = await db.query.workspace.findFirst({
          where: eq(schema.workspace.id, owner.workspaceId),
        })
        expect(body).toEqual({
          id: stored?.eventId,
          deliveryId: stored?.id,
          type: "issue.assigned",
          occurredAt: t0.toISOString(),
          workspace: { id: owner.workspaceId, slug: workspaceRow?.slug },
          actor: { kind: "human", userId: owner.userId },
          issue: {
            id: issueId,
            key: issueRow?.key,
            url: `https://cinzel.test/${workspaceRow?.slug}/issues/${issueId}`,
            projectId: null,
            teamId: owner.teamId,
            status: "todo",
            assigneeUserId: member.userId,
            labels: [{ id: bug.id, name: "Bug" }],
          },
          change: {
            assigneeUserId: member.userId,
            previousAssigneeUserId: null,
          },
        })
        const labels = sent.find(
          (request) =>
            request.headers.get("Cinzel-Event-Type") === "issue.labels_changed",
        )
        expect(JSON.parse(labels?.body ?? "{}").change).toEqual({
          added: [bug.id],
          removed: [],
        })
        // Identifiers and metadata only.
        for (const request of sent) {
          expect(request.body).not.toContain("Título que não pode vazar")
          expect(request.body).not.toContain(hook.secret)
        }
        const after = await rows(db)
        expect(after.every((row) => row.status === "succeeded")).toBe(true)
        expect(after.every((row) => row.attempts === 1)).toBe(true)
        expect(after.every((row) => row.lastStatusCode === 200)).toBe(true)
        expect(after.every((row) => row.leaseUntil === null)).toBe(true)
        // Nothing left to send.
        expect(
          await deliverDueWebhooks(db, env, {
            fetchImpl,
            ...egressOptions,
            now: later(1),
          }),
        ).toEqual({
          claimed: 0,
          failed: 0,
          retried: 0,
          succeeded: 0,
        })
      } finally {
        local?.close()
      }
    })
  }

  test("comment and status payloads carry no comment text", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await addComment(db, {
      actor: owner.actor,
      body: "texto secreto do comentário",
      issueId,
      now: t0,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "in_progress",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    // One round per due row: the per-webhook fairness window (DJA-612 fix)
    // keeps one delivery of the webhook in flight at a time.
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now: t0 })
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now: t0 })
    expect(sent).toHaveLength(2)
    const byType = Object.fromEntries(
      sent.map((request) => [
        request.headers.get("Cinzel-Event-Type"),
        JSON.parse(request.body),
      ]),
    )
    expect(byType["issue.commented"].change).toEqual({})
    expect(byType["issue.status_changed"].change).toEqual({
      from: "todo",
      to: "in_progress",
    })
    for (const request of sent) {
      expect(request.body).not.toContain("texto secreto")
      expect(request.body).not.toContain(hook.secret)
    }
  })

  test("endpoint down then up: same delivery id and event id on the retry", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const down = receiver(() => {
      throw new TypeError("fetch failed")
    }, guard)
    expect(
      await deliverDueWebhooks(db, env, {
        fetchImpl: down.fetchImpl,
        ...egressOptions,
        now: t0,
      }),
    ).toMatchObject({
      claimed: 1,
      retried: 1,
    })
    let [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "network_error",
      lastStatusCode: null,
      status: "pending",
    })
    expect(row?.nextAttemptAt.getTime()).toBe(
      later(WEBHOOK_RETRY_DELAYS_MS[0]).getTime(),
    )
    // Not due yet.
    const early = receiver(() => new Response(null, { status: 200 }), guard)
    await deliverDueWebhooks(db, env, {
      fetchImpl: early.fetchImpl,
      ...egressOptions,
      now: later(29_000),
    })
    expect(early.sent).toHaveLength(0)
    const error = receiver(() => new Response("boom", { status: 500 }), guard)
    await deliverDueWebhooks(db, env, {
      fetchImpl: error.fetchImpl,
      ...egressOptions,
      now: later(30_000),
    })
    ;[row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 2,
      lastError: "http_status",
      lastStatusCode: 500,
      status: "pending",
    })
    const up = receiver(() => new Response(null, { status: 202 }), guard)
    const retryAt = later(30_000 + WEBHOOK_RETRY_DELAYS_MS[1])
    await deliverDueWebhooks(db, env, {
      fetchImpl: up.fetchImpl,
      ...egressOptions,
      now: retryAt,
    })
    ;[row] = await rows(db)
    expect(row).toMatchObject({ attempts: 3, status: "succeeded" })
    const ids = [...down.sent, ...error.sent, ...up.sent].map((request) => [
      request.url,
      request.headers.get("Cinzel-Webhook-Id"),
      request.headers.get("Cinzel-Event-Id"),
      JSON.parse(request.body).deliveryId,
      JSON.parse(request.body).id,
    ])
    expect(ids).toHaveLength(3)
    for (const entry of ids) {
      expect(entry).toEqual([
        egressUrl,
        row?.id,
        row?.eventId,
        row?.id,
        row?.eventId,
      ])
    }
  })

  test("backs off on the schedule and fails after the last attempt", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const failing = receiver(() => new Response(null, { status: 503 }), guard)
    let now = t0
    const waits: number[] = []
    for (let attempt = 1; attempt <= webhookMaxAttempts; attempt += 1) {
      const result = await deliverDueWebhooks(db, env, {
        fetchImpl: failing.fetchImpl,
        ...egressOptions,
        now,
      })
      expect(result.claimed).toBe(1)
      const [row] = await rows(db)
      expect(row?.attempts).toBe(attempt)
      if (attempt < webhookMaxAttempts) {
        expect(row?.status).toBe("pending")
        waits.push((row?.nextAttemptAt.getTime() ?? 0) - now.getTime())
        now = row?.nextAttemptAt ?? now
      } else {
        expect(result.failed).toBe(1)
        expect(row).toMatchObject({ lastStatusCode: 503, status: "failed" })
      }
    }
    expect(waits).toEqual([...WEBHOOK_RETRY_DELAYS_MS])
    expect(failing.sent).toHaveLength(webhookMaxAttempts)
    // A failed row is never picked up again.
    await deliverDueWebhooks(db, env, {
      fetchImpl: failing.fetchImpl,
      ...egressOptions,
      now: later(365 * 24 * 3_600_000),
    })
    expect(failing.sent).toHaveLength(webhookMaxAttempts)
  })

  test("the lease keeps two concurrent runs from sending the same row", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    // Three webhooks, one event: three due rows of different webhooks, so
    // the fairness windows (one per webhook in flight, 3 per workspace per
    // round) let one run claim all of them, as before (DJA-612 fix).
    await createWebhook(db, {
      actor: owner.actor,
      env,
      now: t0,
      url: "https://hooks.example.com/lease-2",
    })
    await createWebhook(db, {
      actor: owner.actor,
      env,
      now: t0,
      url: "https://hooks.example.com/lease-3",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { fetchImpl, sent } = receiver(async () => {
      await gate
      return new Response(null, { status: 200 })
    }, guard)
    const first = deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    const second = deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    // A third run while both hold their leases (sends still in flight).
    await new Promise((resolve) => setTimeout(resolve, 20))
    const third = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(59_000),
    })
    release()
    const results = await Promise.all([first, second])
    expect(third.claimed).toBe(0)
    expect(results[0].claimed + results[1].claimed).toBe(3)
    expect(sent).toHaveLength(3)
    expect(new Set(sent.map((request) => request.url))).toEqual(
      new Set([egressUrl]),
    )
    expect(
      new Set(sent.map((request) => request.headers.get("Cinzel-Webhook-Id")))
        .size,
    ).toBe(3)
  })

  test("two deliveries of the same webhook never go in flight together", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await addComment(db, { actor: owner.actor, body: "a", issueId, now: t0 })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { fetchImpl, sent } = receiver(async () => {
      await gate
      return new Response(null, { status: 200 })
    }, guard)
    const first = deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    // The first run's claim (and its live lease) has landed by now.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const second = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    // The webhook has a delivery in flight: none of its due rows is claimed
    // while the lease is live (DJA-612 fix).
    expect(second).toMatchObject({ claimed: 0 })
    release()
    const firstResult = await first
    expect(firstResult).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(1)
    // Once the first settles, the second row goes out on its own.
    const third = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    expect(third).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(2)
    expect(
      new Set(sent.map((request) => request.headers.get("Cinzel-Webhook-Id")))
        .size,
    ).toBe(2)
  })

  test("a round sends at most 3 per workspace, and the other workspace still goes out", async () => {
    const db = createMemoryDb()
    const ownerA = await seedOwner(db, { now: t0 })
    const ownerB = await seedOwner(db, { now: t0 })
    // Workspace A: 3 webhooks × 3 events = 9 due rows.
    const issueA = await createIssue(db, {
      actor: ownerA.actor,
      now: t0,
      teamId: ownerA.teamId,
      title: "workspace A",
    })
    for (let hook = 0; hook < 3; hook += 1) {
      await createWebhook(db, {
        actor: ownerA.actor,
        env,
        now: t0,
        url: `https://hooks.example.com/a-${hook}`,
      })
    }
    for (let event = 1; event <= 3; event += 1) {
      await addComment(db, {
        actor: ownerA.actor,
        body: `event ${event}`,
        issueId: issueA.id,
        now: t0,
      })
    }
    // Workspace B: 1 webhook × 1 event = 1 due row.
    const issueB = await createIssue(db, {
      actor: ownerB.actor,
      now: t0,
      teamId: ownerB.teamId,
      title: "workspace B",
    })
    await createWebhook(db, {
      actor: ownerB.actor,
      env,
      now: t0,
      url: "https://hooks.example.com/b",
    })
    await updateIssueStatus(db, {
      actor: ownerB.actor,
      issueId: issueB.id,
      now: t0,
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    expect(result).toMatchObject({ claimed: 4, succeeded: 4 })
    const rowsById = new Map((await rows(db)).map((row) => [row.id, row]))
    const perWorkspace: Record<string, number> = {}
    for (const request of sent) {
      const row = rowsById.get(request.headers.get("Cinzel-Webhook-Id") ?? "")
      perWorkspace[row?.workspaceId ?? ""] =
        (perWorkspace[row?.workspaceId ?? ""] ?? 0) + 1
    }
    const a = perWorkspace[ownerA.workspaceId] ?? 0
    const b = perWorkspace[ownerB.workspaceId] ?? 0
    expect(a).toBeLessThanOrEqual(3)
    // The other workspace is not starved by A's 9 due rows (DJA-612 fix).
    expect(b).toBe(1)
  })

  test("the process keeps at most 4 guard sends in flight and still sends them all", async () => {
    const db = createMemoryDb()
    // 10 due rows across 4 workspaces (3 + 3 + 3 + 1): the fairness windows
    // claim all 10 in one round, and the per-process egress slot (DJA-612
    // fix) paces the sends.
    const workspaces = [3, 3, 3, 1]
    const owners = []
    for (const count of workspaces) {
      const owner = await seedOwner(db, { now: t0 })
      owners.push(owner)
      for (let hook = 0; hook < count; hook += 1) {
        await createWebhook(db, {
          actor: owner.actor,
          env,
          now: t0,
          url: `https://hooks.example.com/w-${owners.length - 1}-${hook}`,
        })
        const created = await createIssue(db, {
          actor: owner.actor,
          now: t0,
          teamId: owner.teamId,
          title: `w ${owners.length}`,
        })
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          now: t0,
          status: "done",
        })
      }
    }
    let inFlight = 0
    let maxInFlight = 0
    const { fetchImpl, sent } = receiver(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 50))
      inFlight -= 1
      return new Response(null, { status: 200 })
    }, guard)
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    expect(result).toEqual({
      claimed: 10,
      failed: 0,
      retried: 0,
      succeeded: 10,
    })
    expect(sent).toHaveLength(10)
    // Never more than the process's share of the guard's 8 slots.
    expect(maxInFlight).toBe(4)
  })

  for (const answer of ["read", "cancelled"] as const) {
    test(`the process slot covers the response body until it is ${answer}`, async () => {
      const db = createMemoryDb()
      // 10 due rows in one round (3 + 3 + 3 + 1 workspaces): the guard
      // holds its own slot until a response body ends, so the process must
      // hold its slot that long too.
      for (const count of [3, 3, 3, 1]) {
        const owner = await seedOwner(db, { now: t0 })
        for (let hook = 0; hook < count; hook += 1) {
          await createWebhook(db, {
            actor: owner.actor,
            env,
            now: t0,
            url: `https://hooks.example.com/body-${hook}`,
          })
        }
        const created = await createIssue(db, {
          actor: owner.actor,
          now: t0,
          teamId: owner.teamId,
          title: "body",
        })
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          now: t0,
          status: "done",
        })
      }
      let active = 0
      let peak = 0
      const { fetchImpl } = receiver(() => {
        active += 1
        peak = Math.max(peak, active)
        let ended = false
        const end = () => {
          if (!ended) active -= 1
          ended = true
        }
        if (answer === "read") {
          // A known refusal header with its contract status: the app reads
          // the body to check it is the guard's JSON (it is not).
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              await new Promise((resolve) => setTimeout(resolve, 30))
              end()
              controller.enqueue(new TextEncoder().encode("destination body"))
              controller.close()
            },
          })
          return new Response(body, {
            headers: { "x-edger-egress-error": "EGRESS_HOST_BLOCKED" },
            status: 403,
          })
        }
        // The destination's answer: the body never ends by itself, only
        // when the app cancels it, and closing the connection takes time.
        const body = new ReadableStream<Uint8Array>({
          async cancel() {
            await new Promise((resolve) => setTimeout(resolve, 30))
            end()
          },
        })
        return new Response(body, { status: 500 })
      }, guard)
      const result = await deliverDueWebhooks(db, env, {
        fetchImpl,
        ...egressOptions,
        now: t0,
      })
      expect(result).toMatchObject({ claimed: 10, retried: 10 })
      expect(active).toBe(0)
      expect(peak).toBe(4)
    })
  }

  test("a busy refusal after a wait for a slot is retried 5-15 s after the refusal", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // Every process slot is taken, so the send waits; the wall clock moves
    // 20 s before a slot frees.
    const holders = Array.from(
      { length: egressProcessConcurrencyLimit },
      () => {
        let release = () => {}
        const held = withEgressProcessSlot(
          () =>
            new Promise<void>((resolve) => {
              release = resolve
            }),
        )
        return { held, release: () => release() }
      },
    )
    let wallClock = 0
    let reached = () => {}
    const waiting = new Promise<void>((resolve) => {
      reached = resolve
    })
    const { fetchImpl } = receiver(
      () =>
        new Response(
          JSON.stringify({ error: "EGRESS_LIMIT", message: "busy" }),
          { headers: { "x-edger-egress-error": "EGRESS_LIMIT" }, status: 429 },
        ),
      guard,
    )
    const run = deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      clock: () => wallClock,
      // The client is built right before the send asks for a slot.
      egressClient: () => {
        reached()
        return egressClient
      },
      now: t0,
    })
    try {
      await waiting
      wallClock = 20_000
      holders[0]?.release()
      expect(await run).toMatchObject({ claimed: 1, retried: 1 })
    } finally {
      for (const holder of holders) holder.release()
      await Promise.all(holders.map((holder) => holder.held))
    }
    const [row] = await rows(db)
    expect(row).toMatchObject({ attempts: 0, lastError: "egress_busy" })
    const next = row?.nextAttemptAt.getTime() ?? 0
    expect(next).toBeGreaterThanOrEqual(
      t0.getTime() + 20_000 + egressBusyRetryMinMs,
    )
    expect(next).toBeLessThan(t0.getTime() + 20_000 + egressBusyRetryMaxMs)
  })

  test("a delivery still busy 24 h after it was queued closes like a final failure", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // A destination can forge the guard's EGRESS_LIMIT refusal.
    const { fetchImpl } = receiver(
      () =>
        new Response(
          JSON.stringify({ error: "EGRESS_LIMIT", message: "busy" }),
          { headers: { "x-edger-egress-error": "EGRESS_LIMIT" }, status: 429 },
        ),
      guard,
    )
    const justBefore = later(webhookBusyMaxAgeMs - 1)
    expect(
      await deliverDueWebhooks(db, env, {
        fetchImpl,
        ...egressOptions,
        now: justBefore,
      }),
    ).toMatchObject({ claimed: 1, retried: 1 })
    expect((await rows(db))[0]).toMatchObject({
      attempts: 0,
      lastError: "egress_busy",
      status: "pending",
    })
    // The next round, after the busy retry window.
    const at = later(webhookBusyMaxAgeMs - 1 + egressBusyRetryMaxMs)
    expect(
      await deliverDueWebhooks(db, env, {
        fetchImpl,
        ...egressOptions,
        now: at,
      }),
    ).toMatchObject({ claimed: 1, failed: 1 })
    expect((await rows(db))[0]).toMatchObject({
      attempts: 1,
      lastAttemptAt: at,
      lastError: "egress_busy",
      lastStatusCode: 429,
      leaseUntil: null,
      status: "failed",
    })
  })

  test("the head claim keeps the round fast and the second tenant does not wait", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    for (let hook = 1; hook < 20; hook += 1) {
      await createWebhook(db, {
        actor: owner.actor,
        env,
        now: t0,
        url: `https://hooks.example.com/backlog-${hook}`,
      })
    }
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // 1,000 copies of the status event, each queued for the 20 webhooks:
    // every webhook sits exactly at the pending cap, all of it due. The
    // SQL setup takes longer than the default 5 s test timeout on a
    // loaded machine, so the test carries its own budget.
    const columns = (
      await db.all<{ name: string }>(
        sql`select name from pragma_table_info('activity_event')`,
      )
    ).map((column) => column.name)
    const copied = columns
      .map((name) => (name === "id" ? `'backlog-' || n.i` : `e."${name}"`))
      .join(", ")
    await db.run(
      sql.raw(`
        with recursive n(i) as (select 1 union all select i + 1 from n where i < 1000)
        insert into activity_event (${columns.map((name) => `"${name}"`).join(", ")})
        select ${copied}
        from n, (select * from activity_event where type = 'issue.status_changed' limit 1) as e
      `),
    )
    await db.run(sql`delete from webhook_delivery`)
    await db.run(sql`
      insert into webhook_delivery
        (id, attempts, createdAt, eventId, eventType, nextAttemptAt, status, webhookId, workspaceId)
      select e.id || ':' || w.id, 0, ${t0.getTime()}, e.id, 'issue.status_changed',
        ${t0.getTime()}, 'pending', w.id, w.workspaceId
      from activity_event as e, webhook as w
      where e.id like 'backlog-%'
    `)
    expect(
      (
        await db.all<{ count: number }>(
          sql`select count(*) as count from webhook_delivery where status = 'pending'`,
        )
      )[0]?.count,
    ).toBe(20_000)
    // A second tenant with one newer row (DJA-612): it must not wait
    // behind the 20,000.
    const victim = await seedOwner(db, { now: t0 })
    const victimIssue = await createIssue(db, {
      actor: victim.actor,
      now: t0,
      teamId: victim.teamId,
      title: "victim",
    })
    await createWebhook(db, {
      actor: victim.actor,
      env,
      now: t0,
      url: "https://hooks.example.com/victim",
    })
    await updateIssueStatus(db, {
      actor: victim.actor,
      issueId: victimIssue.id,
      now: later(1_000),
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const started = performance.now()
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(1_000),
    })
    const elapsedMs = performance.now() - started
    // The 20 webhooks sit at the cap: the run disables them and closes
    // their 20,000 rows, and the victim's row goes out in this same
    // round — it did not wait behind the backlog (DJA-612).
    expect(result).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(1)
    const victimRows = (await rows(db)).filter(
      (row) => row.workspaceId === victim.workspaceId,
    )
    expect(victimRows).toHaveLength(1)
    expect(victimRows[0]).toMatchObject({ status: "succeeded" })
    expect(
      (
        await db.all<{ count: number }>(
          sql`select count(*) as count from webhook where disabledReason = 'backlog'`,
        )
      )[0]?.count,
    ).toBe(20)
    expect(elapsedMs).toBeLessThan(wallClockBudget(500))
  }, 15_000)

  test("the claim stays bounded over 200 webhooks just under the cap", async () => {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    // 10 workspaces × 20 webhooks × 999 due rows: nothing reaches the cap,
    // so the whole backlog stays pending and the claim itself must not
    // scale with it (DJA-612).
    for (let workspace = 0; workspace < 10; workspace += 1) {
      const owner = await seedOwner(db, { now: t0 })
      const created = await createIssue(db, {
        actor: owner.actor,
        now: t0,
        teamId: owner.teamId,
        title: `workspace ${workspace}`,
      })
      for (let hook = 0; hook < 20; hook += 1) {
        await createWebhook(db, {
          actor: owner.actor,
          env,
          now: t0,
          url: `https://hooks.example.com/under-${workspace}-${hook}`,
        })
      }
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: created.id,
        now: t0,
        status: "done",
      })
    }
    const columns = (
      await db.all<{ name: string }>(
        sql`select name from pragma_table_info('activity_event')`,
      )
    ).map((column) => column.name)
    const copied = columns
      .map((name) => (name === "id" ? `e."id" || '-u' || n.i` : `e."${name}"`))
      .join(", ")
    await db.run(
      sql.raw(`
        with recursive n(i) as (select 1 union all select i + 1 from n where i < 998)
        insert into activity_event (${columns.map((name) => `"${name}"`).join(", ")})
        select ${copied}
        from n, (select * from activity_event where type = 'issue.status_changed') as e
      `),
    )
    await db.run(sql`delete from webhook_delivery`)
    await db.run(sql`
      insert into webhook_delivery
        (id, attempts, createdAt, eventId, eventType, nextAttemptAt, status, webhookId, workspaceId)
      select e.id || ':' || w.id, 0, ${t0.getTime()}, e.id, 'issue.status_changed',
        ${t0.getTime()}, 'pending', w.id, w.workspaceId
      from activity_event as e
      join webhook as w on e.workspaceId = w.workspaceId
      where e.type = 'issue.status_changed'
    `)
    expect(
      (
        await db.all<{ count: number }>(
          sql`select count(*) as count from webhook_delivery where status = 'pending'`,
        )
      )[0]?.count,
    ).toBe(199_800)
    const { fetchImpl } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    queries.length = 0
    const started = performance.now()
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(1_000),
    })
    const elapsedMs = performance.now() - started
    expect(result).toMatchObject({ claimed: 10, succeeded: 10 })
    expect(elapsedMs).toBeLessThan(wallClockBudget(500))
    // The plan is the structural proof: one seek per webhook in the
    // partial pending indexes, never a range over every due row.
    const claim = queries.find((query) => query.includes("row_number()"))
    expect(claim).toBeDefined()
    // The values do not change the plan; the parameters become literals.
    const plan = (
      await db.all<{ detail: string }>(
        sql.raw(`explain query plan ${(claim ?? "").replaceAll("?", "0")}`),
      )
    ).map((row) => row.detail)
    expect(plan.join("\n")).toContain("webhook_delivery_pending_head_idx")
    expect(plan.join("\n")).toContain("webhook_delivery_pending_lease_idx")
    expect(plan.some((line) => line.includes("webhook_delivery_due_idx"))).toBe(
      false,
    )
    expect(plan.some((line) => /^SCAN d\d?\b/.test(line))).toBe(false)
  }, 30_000)

  test("the round stays bounded at 200,000 pending rows", async () => {
    const db = createMemoryDb()
    // 10 workspaces × 20 webhooks × 1,000 due rows (the cap, one
    // workspace can build it by itself): the round must disable all 200
    // and close 200,000 rows without scaling with the backlog (DJA-612).
    // The setup alone (200 webhooks and 200,000 rows by SQL) takes longer
    // than the default 5 s test timeout on a loaded machine, so the test
    // carries its own budget.
    for (let workspace = 0; workspace < 10; workspace += 1) {
      const owner = await seedOwner(db, { now: t0 })
      const created = await createIssue(db, {
        actor: owner.actor,
        now: t0,
        teamId: owner.teamId,
        title: `workspace ${workspace}`,
      })
      for (let hook = 0; hook < 20; hook += 1) {
        await createWebhook(db, {
          actor: owner.actor,
          env,
          now: t0,
          url: `https://hooks.example.com/big-${workspace}-${hook}`,
        })
      }
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: created.id,
        now: t0,
        status: "done",
      })
    }
    const columns = (
      await db.all<{ name: string }>(
        sql`select name from pragma_table_info('activity_event')`,
      )
    ).map((column) => column.name)
    const copied = columns
      .map((name) => (name === "id" ? `e."id" || '-b' || n.i` : `e."${name}"`))
      .join(", ")
    await db.run(
      sql.raw(`
        with recursive n(i) as (select 1 union all select i + 1 from n where i < 999)
        insert into activity_event (${columns.map((name) => `"${name}"`).join(", ")})
        select ${copied}
        from n, (select * from activity_event where type = 'issue.status_changed') as e
      `),
    )
    await db.run(sql`delete from webhook_delivery`)
    await db.run(sql`
      insert into webhook_delivery
        (id, attempts, createdAt, eventId, eventType, nextAttemptAt, status, webhookId, workspaceId)
      select e.id || ':' || w.id, 0, ${t0.getTime()}, e.id, 'issue.status_changed',
        ${t0.getTime()}, 'pending', w.id, w.workspaceId
      from activity_event as e
      join webhook as w on e.workspaceId = w.workspaceId
      where e.type = 'issue.status_changed'
    `)
    expect(
      (
        await db.all<{ count: number }>(
          sql`select count(*) as count from webhook_delivery where status = 'pending'`,
        )
      )[0]?.count,
    ).toBe(200_000)
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const started = performance.now()
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(1_000),
    })
    const elapsedMs = performance.now() - started
    // Every webhook sits at the cap: the whole backlog closes in this
    // round and nothing is sent.
    expect(result).toEqual({
      claimed: 0,
      failed: 0,
      retried: 0,
      succeeded: 0,
    })
    expect(sent).toHaveLength(0)
    expect(
      (
        await db.all<{ count: number }>(
          sql`select count(*) as count from webhook where disabledReason = 'backlog'`,
        )
      )[0]?.count,
    ).toBe(200)
    expect(elapsedMs).toBeLessThan(wallClockBudget(2_000))
  }, 30_000)

  test("a busy refusal after a slow claim is retried 5-15 s after the refusal", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // The claim UPDATE takes 20 s of wall clock: the lease and the retry
    // windows count from the run's `now`, taken before it.
    let wallClock = 0
    let updates = 0
    const slowClaim = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "update") {
          return (...args: Parameters<AppDatabase["update"]>) => {
            updates += 1
            if (updates === 1) wallClock += 20_000
            return target.update(...args)
          }
        }
        return Reflect.get(target, key, receiver)
      },
    })
    const { fetchImpl } = receiver(
      () =>
        new Response(
          JSON.stringify({ error: "EGRESS_LIMIT", message: "busy" }),
          { headers: { "x-edger-egress-error": "EGRESS_LIMIT" }, status: 429 },
        ),
      guard,
    )
    expect(
      await deliverDueWebhooks(slowClaim, env, {
        fetchImpl,
        ...egressOptions,
        clock: () => wallClock,
        now: t0,
      }),
    ).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({ attempts: 0, lastError: "egress_busy" })
    const next = row?.nextAttemptAt.getTime() ?? 0
    expect(next).toBeGreaterThanOrEqual(
      t0.getTime() + 20_000 + egressBusyRetryMinMs,
    )
    expect(next).toBeLessThan(t0.getTime() + 20_000 + egressBusyRetryMaxMs)
  })

  test("a send whose slot comes too late for its lease is given back without an attempt", async () => {
    const db = createMemoryDb()
    // 5 due rows in one round (3 + 2 workspaces), one per webhook: four
    // take the process's slots and the fifth waits.
    const owners = []
    for (const count of [3, 2]) {
      const owner = await seedOwner(db, { now: t0 })
      owners.push(owner)
      for (let hook = 0; hook < count; hook += 1) {
        await createWebhook(db, {
          actor: owner.actor,
          env,
          now: t0,
          url: `https://hooks.example.com/late-${owners.length}-${hook}`,
        })
        const created = await createIssue(db, {
          actor: owner.actor,
          now: t0,
          teamId: owner.teamId,
          title: `late ${owners.length}`,
        })
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          now: t0,
          status: "done",
        })
      }
    }
    // The fourth send moves the wall clock past the wait budget, so the
    // send that takes the next slot finds its lease too short.
    let wallClock = 1_000_000
    let calls = 0
    const { fetchImpl, sent } = receiver(async () => {
      calls += 1
      if (calls === 4) wallClock += egressSlotWaitBudgetMs + 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return new Response(null, { status: 200 })
    }, guard)
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      clock: () => wallClock,
      now: t0,
    })
    expect(result).toEqual({
      claimed: 5,
      failed: 0,
      retried: 1,
      succeeded: 4,
    })
    expect(sent).toHaveLength(4)
    // Each status change fans out to every webhook its workspace had then,
    // so rows the round did not claim stay pending untouched.
    const late = (await rows(db)).filter(
      (row) => row.lastError === "egress_busy",
    )
    expect(late).toHaveLength(1)
    expect(late[0]).toMatchObject({
      attempts: 0,
      lastStatusCode: null,
      leaseUntil: null,
      status: "pending",
    })
    // The retry window counts from the time spent waiting.
    const waited = egressSlotWaitBudgetMs + 1
    const next = late[0]?.nextAttemptAt.getTime() ?? 0
    expect(next).toBeGreaterThanOrEqual(
      t0.getTime() + waited + egressBusyRetryMinMs,
    )
    expect(next).toBeLessThan(t0.getTime() + waited + egressBusyRetryMaxMs)
  })

  test("an expired lease (a killed run) is sent again with the same ids", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // A run that claimed and died: the lease is set, nothing recorded.
    await db.update(webhookDelivery).set({ leaseUntil: later(60_000) })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    expect(
      (
        await deliverDueWebhooks(db, env, {
          fetchImpl,
          ...egressOptions,
          now: later(30_000),
        })
      ).claimed,
    ).toBe(0)
    expect(
      (
        await deliverDueWebhooks(db, env, {
          fetchImpl,
          ...egressOptions,
          now: later(61_000),
        })
      ).claimed,
    ).toBe(1)
    const [row] = await rows(db)
    expect(sent[0]?.headers.get("Cinzel-Webhook-Id")).toBe(row?.id)
    expect(row?.status).toBe("succeeded")
  })

  test("a disabled webhook's pending deliveries close without a send", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: true,
      webhookId: hook.webhook.id,
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    expect(
      await deliverDueWebhooks(db, env, {
        fetchImpl,
        ...egressOptions,
        now: t0,
      }),
    ).toMatchObject({
      claimed: 1,
      failed: 1,
    })
    expect(sent).toHaveLength(0)
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 0,
      lastError: "webhook_disabled",
      status: "failed",
    })
  })

  test("a webhook at the pending cap is disabled by the run and its backlog closes", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // The scenario's row plus `webhookPendingCap - 1` copies: the cap,
    // all of it due (DJA-612).
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 1,
      eventType: "issue.status_changed",
      webhookId: hook.webhook.id,
      workspaceId: owner.workspaceId,
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(0),
    })
    // The backlog is closed before the claim: nothing is sent, and the
    // webhook is out of service with the reason that says why.
    expect(result).toEqual({
      claimed: 0,
      failed: 0,
      retried: 0,
      succeeded: 0,
    })
    expect(sent).toHaveLength(0)
    const stored = await db.query.webhook.findFirst({
      where: eq(schema.webhook.id, hook.webhook.id),
    })
    expect(stored).toMatchObject({ disabledAt: t0, disabledReason: "backlog" })
    const closed = await rows(db)
    expect(closed).toHaveLength(webhookPendingCap)
    for (const row of closed) {
      // Closed like a failure: no send, no attempt, no next retry.
      expect(row).toMatchObject({
        attempts: 0,
        lastError: "webhook_disabled",
        leaseUntil: null,
        status: "failed",
      })
    }
  })

  test("a run that counted the cap before a re-enable does not disable the webhook again", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 1,
      eventType: "issue.status_changed",
      webhookId: hook.webhook.id,
      workspaceId: owner.workspaceId,
    })
    const { fetchImpl } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    // Run A counts the cap, then pauses. Meanwhile run B disables the
    // webhook and closes its backlog, the owner re-enables it and a comment
    // queues one new delivery.
    let commentId = ""
    const between = async () => {
      await deliverDueWebhooks(db, env, {
        fetchImpl,
        ...egressOptions,
        now: later(1),
      })
      await setWebhookDisabled(db, {
        actor: owner.actor,
        disabled: false,
        now: later(2),
        webhookId: hook.webhook.id,
      })
      commentId = (
        await addComment(db, {
          actor: owner.actor,
          body: "after the re-enable",
          issueId,
          now: later(3),
        })
      ).id
    }
    await deliverDueWebhooks(pauseAfterFirstSelect(db, between), env, {
      fetchImpl,
      ...egressOptions,
      now: later(4),
    })
    expect(commentId).not.toBe("")
    const stored = await db.query.webhook.findFirst({
      where: eq(schema.webhook.id, hook.webhook.id),
    })
    // Run A's stale count must not stamp the re-enabled webhook nor close
    // the delivery queued after the re-enable.
    expect(stored).toMatchObject({ disabledAt: null, disabledReason: null })
    const fresh = (await rows(db)).filter(
      (row) => row.lastError !== "webhook_disabled",
    )
    expect(fresh).toHaveLength(1)
    expect(fresh[0]?.status).not.toBe("failed")
  })

  test("the backlog close leaves a row with a live lease to its send", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 1,
      eventType: "issue.status_changed",
      webhookId: hook.webhook.id,
      workspaceId: owner.workspaceId,
    })
    // Another run is sending this row right now.
    const [inFlight] = await rows(db)
    const leaseUntil = later(30_000)
    await db
      .update(webhookDelivery)
      .set({ leaseUntil })
      .where(eq(webhookDelivery.id, inFlight?.id ?? ""))
    const { fetchImpl } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(0),
    })
    const stored = await db.query.webhook.findFirst({
      where: eq(schema.webhook.id, hook.webhook.id),
    })
    expect(stored).toMatchObject({ disabledReason: "backlog" })
    const after = await rows(db)
    // The send in flight settles its own row; the rest of the backlog closes.
    expect(after.find((row) => row.id === inFlight?.id)).toMatchObject({
      leaseUntil,
      status: "pending",
    })
    expect(after.filter((row) => row.status === "failed")).toHaveLength(
      webhookPendingCap - 1,
    )
  })

  test("another workspace's row goes out in the first round behind older heads", async () => {
    const db = createMemoryDb()
    // Four workspaces with three webhooks each: 12 heads due at t0, more
    // than one round takes.
    for (let workspace = 0; workspace < 4; workspace += 1) {
      const owner = await seedOwner(db, { now: t0 })
      for (let hook = 0; hook < 3; hook += 1) {
        await createWebhook(db, {
          actor: owner.actor,
          env,
          now: t0,
          url: `https://hooks.example.com/older-${workspace}-${hook}`,
        })
      }
      const created = await createIssue(db, {
        actor: owner.actor,
        now: t0,
        teamId: owner.teamId,
        title: `older ${workspace}`,
      })
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: created.id,
        now: t0,
        status: "done",
      })
    }
    // A fifth workspace's row, newer than all of them.
    const victim = await seedOwner(db, { now: t0 })
    const victimUrl = "https://hooks.example.com/newer"
    await createWebhook(db, {
      actor: victim.actor,
      env,
      now: t0,
      url: victimUrl,
    })
    const created = await createIssue(db, {
      actor: victim.actor,
      now: t0,
      teamId: victim.teamId,
      title: "newer",
    })
    await updateIssueStatus(db, {
      actor: victim.actor,
      issueId: created.id,
      now: later(1_000),
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(2_000),
    })
    expect(result).toMatchObject({ claimed: 10, succeeded: 10 })
    expect(
      sent.some(
        (request) => request.headers.get("x-edger-egress-url") === victimUrl,
      ),
    ).toBe(true)
  })

  test("a webhook under the pending cap stays enabled and its head goes out", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    // One row under the cap: the webhook keeps delivering.
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 2,
      eventType: "issue.status_changed",
      webhookId: hook.webhook.id,
      workspaceId: owner.workspaceId,
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(0),
    })
    expect(result).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(1)
    const stored = await db.query.webhook.findFirst({
      where: eq(schema.webhook.id, hook.webhook.id),
    })
    expect(stored).toMatchObject({ disabledAt: null, disabledReason: null })
    expect(
      (await rows(db)).filter((row) => row.status === "pending"),
    ).toHaveLength(webhookPendingCap - 2)
  })

  test("re-enabling a backlog-disabled webhook clears the reason and queues new events", async () => {
    const db = createMemoryDb()
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 1,
      eventType: "issue.status_changed",
      webhookId: hook.webhook.id,
      workspaceId: owner.workspaceId,
    })
    const { fetchImpl } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    const on = await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: false,
      webhookId: hook.webhook.id,
      now: later(1_000),
    })
    expect(on).toMatchObject({ disabledAt: null, disabledReason: null })
    await addComment(db, {
      actor: owner.actor,
      body: "back in service",
      issueId,
      now: later(2_000),
    })
    // The new event is queued; the closed backlog is not re-sent.
    const pending = (await rows(db)).filter((row) => row.status === "pending")
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      attempts: 0,
      lastError: null,
      status: "pending",
    })
  })

  test("re-checks the URL policy at delivery time", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now: t0 })
    // Registered under a local policy (loopback is allowed there); the
    // production policy no longer allows it, so the delivery-time
    // re-check refuses the URL before any fetch (DJA-612).
    await createWebhook(db, {
      actor: owner.actor,
      env: { ...env, ENV: "local" },
      now: t0,
      url: "http://127.0.0.1:4000/cinzel",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: t0,
      teamId: owner.teamId,
      title: "re-check",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: t0,
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now: t0 })
    expect(sent).toHaveLength(0)
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "url_not_allowed",
      status: "pending",
    })
  })

  test("a rotated auth secret fails the attempt without sending", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    await deliverDueWebhooks(
      db,
      { ...env, BETTER_AUTH_SECRET: "another-secret-0123456789abcdef0123456" },
      { fetchImpl, ...egressOptions, now: t0 },
    )
    expect(sent).toHaveLength(0)
    const [row] = await rows(db)
    expect(row).toMatchObject({
      lastError: "secret_unavailable",
      status: "pending",
    })
  })

  test("a row that throws before the send still counts an attempt", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    // Reading the row's context (the joined select) throws once, as a
    // transient database error would.
    const select = db.select.bind(db)
    let thrown = false
    const flaky = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "select" && !thrown) {
          return (...args: Parameters<typeof select>) => {
            const query = select(...args)
            return new Proxy(query, {
              get(inner, key, innerReceiver) {
                if (key === "from") {
                  return (table: unknown) => {
                    const from = (inner.from as (t: unknown) => object)(table)
                    // Only the context read joins; the claim reads do not.
                    return new Proxy(from, {
                      get(builder, name, builderReceiver) {
                        if (name === "innerJoin" && !thrown) {
                          thrown = true
                          throw new Error("transient")
                        }
                        return Reflect.get(builder, name, builderReceiver)
                      },
                    })
                  }
                }
                return Reflect.get(inner, key, innerReceiver)
              },
            })
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const result = await deliverDueWebhooks(flaky, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    expect(thrown).toBe(true)
    expect(sent).toHaveLength(0)
    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "network_error",
      status: "pending",
    })
  })

  test("a timeout is recorded as such", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const { fetchImpl } = receiver(() => {
      throw new DOMException("The operation timed out.", "TimeoutError")
    }, guard)
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now: t0 })
    const [row] = await rows(db)
    expect(row).toMatchObject({ lastError: "timeout", status: "pending" })
  })

  test("prunes closed deliveries past retention, keeps pending ones", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    await addComment(db, { actor: owner.actor, body: "x", issueId, now: t0 })
    const { fetchImpl } = receiver(
      () => new Response(null, { status: 200 }),
      guard,
    )
    // Deliver only one: limit 1.
    await deliverDueWebhooks(db, env, {
      fetchImpl,
      limit: 1,
      ...egressOptions,
      now: t0,
    })
    expect(
      await pruneWebhookDeliveries(db, {
        now: later(webhookDeliveryRetentionMs),
      }),
    ).toBe(0)
    expect(
      await pruneWebhookDeliveries(db, {
        now: later(webhookDeliveryRetentionMs + 1),
      }),
    ).toBe(1)
    const left = await rows(db)
    expect(left).toHaveLength(1)
    expect(left[0]?.status).toBe("pending")
  })

  test("never logs the secret, the URL or the body", async () => {
    const db = createMemoryDb()
    const logs: string[] = []
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map((arg) => String(arg)).join(" "))
      })
    }
    const { hook, issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const ok = receiver(() => new Response(null, { status: 200 }), guard)
    await deliverDueWebhooks(db, env, {
      fetchImpl: ok.fetchImpl,
      ...egressOptions,
      now: t0,
    })
    await addComment(db, { actor: owner.actor, body: "x", issueId, now: t0 })
    const broken = (async () => {
      throw new Error(`boom ${url} ${hook.secret}`)
    }) as typeof fetch
    await deliverDueWebhooks(db, env, {
      fetchImpl: broken,
      ...egressOptions,
      now: t0,
    })
    // A kick whose run itself throws logs one constant line.
    const failingDb = {
      select: () => {
        throw new Error(`db ${hook.secret}`)
      },
    } as unknown as AppDatabase
    await kickWebhookDelivery(failingDb, env)
    expect(logs).toEqual(["cinzel webhook delivery failed"])
    const stored = JSON.stringify(await rows(db))
    expect(stored).not.toContain(hook.secret)
    expect(stored).not.toContain("hooks.example.com")
  })

  test("one kick at a time per process", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { fetchImpl, sent } = receiver(async () => {
      await gate
      return new Response(null, { status: 200 })
    }, guard)
    const first = kickWebhookDelivery(db, env, {
      fetchImpl,
      ...egressOptions,
    })
    expect(first).not.toBeNull()
    expect(
      kickWebhookDelivery(db, env, { fetchImpl, ...egressOptions }),
    ).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 20))
    release()
    await first
    expect(sent).toHaveLength(1)
    expect(
      kickWebhookDelivery(db, env, { fetchImpl, ...egressOptions }),
    ).not.toBeNull()
  })
})

describe("deliverDueWebhooks: egress guard mapping (DJA-612)", () => {
  let db: AppDatabase
  beforeEach(() => {
    db = createMemoryDb()
  })

  async function singleEvent() {
    const owner = await seedOwner(db, { now: t0 })
    const hook = await createWebhook(db, {
      actor: owner.actor,
      env,
      now: t0,
      url,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: t0,
      teamId: owner.teamId,
      title: "Deliver me",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: t0,
      status: "done",
    })
    return { hook, owner }
  }

  const refusal = (code: string, status: number) =>
    new Response(
      JSON.stringify({ error: code, message: "the guard's answer" }),
      {
        headers: { "x-edger-egress-error": code },
        status,
      },
    )

  test("a guard refusal with EGRESS_HOST_BLOCKED fails the delivery at once", async () => {
    await singleEvent()
    const { fetchImpl, sent } = receiver(
      () => refusal("EGRESS_HOST_BLOCKED", 403),
      guard,
    )
    const first = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })
    const late = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: later(3_600_000),
    })

    expect(first).toMatchObject({ claimed: 1, failed: 1 })
    expect(late).toMatchObject({ claimed: 0 })
    expect(sent).toHaveLength(1)
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "egress_blocked",
      lastStatusCode: 403,
      status: "failed",
    })
  })

  test("a destination 403 without the guard header answers http_status", async () => {
    await singleEvent()
    const { fetchImpl } = receiver(
      () => new Response("forbidden", { status: 403 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "http_status",
      lastStatusCode: 403,
      nextAttemptAt: later(WEBHOOK_RETRY_DELAYS_MS[0]),
      status: "pending",
    })
  })

  test("a 429 EGRESS_LIMIT with the contract body is egress_busy, without an attempt", async () => {
    await singleEvent()
    const { fetchImpl, sent } = receiver(
      async (_request, index) =>
        index === 0
          ? refusal("EGRESS_LIMIT", 429)
          : new Response(null, { status: 200 }),
      guard,
    )
    const first = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(first).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    // A busy guard never burns an attempt (DJA-612 fix): the lease is
    // released and the retry waits out the guard's own backoff (3 s) inside
    // the 5-15 s window, with jitter.
    expect(row).toMatchObject({
      attempts: 0,
      lastError: "egress_busy",
      lastStatusCode: 429,
      leaseUntil: null,
      status: "pending",
    })
    expect(row.lastAttemptAt).toBeNull()
    expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
      t0.getTime() + 5_000,
    )
    expect(row.nextAttemptAt.getTime()).toBeLessThanOrEqual(
      t0.getTime() + 15_000,
    )
    // The retry goes out after the wait.
    const second = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: row.nextAttemptAt,
    })
    expect(second).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(2)
  })

  test("a destination 429 without the guard body answers http_status", async () => {
    await singleEvent()
    const { fetchImpl } = receiver(
      () => new Response("slow down", { status: 429 }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "http_status",
      lastStatusCode: 429,
      nextAttemptAt: later(WEBHOOK_RETRY_DELAYS_MS[0]),
      status: "pending",
    })
  })

  test("the right header and status with the wrong body answer the destination rules", async () => {
    await singleEvent()
    // The header and its contract status, but the body is the destination's
    // (not the guard's JSON): the three-condition rule (DJA-612 fix) does
    // not trust the response as a refusal.
    const { fetchImpl } = receiver(
      () =>
        new Response("forbidden here", {
          headers: { "x-edger-egress-error": "EGRESS_HOST_BLOCKED" },
          status: 403,
        }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "http_status",
      lastStatusCode: 403,
      nextAttemptAt: later(WEBHOOK_RETRY_DELAYS_MS[0]),
      status: "pending",
    })
  })

  test("a 504 EGRESS_TIMEOUT with the contract body answers a retried timeout", async () => {
    await singleEvent()
    const { fetchImpl } = receiver(() => refusal("EGRESS_TIMEOUT", 504), guard)
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: "timeout",
      lastStatusCode: 504,
      nextAttemptAt: later(WEBHOOK_RETRY_DELAYS_MS[0]),
      status: "pending",
    })
  })

  test("egress_blocked ends in the same state as the final failure", async () => {
    const { hook, owner } = await singleEvent()
    const secondHook = await createWebhook(db, {
      actor: owner.actor,
      env,
      now: t0,
      url: "https://hooks.example.com/final-failure",
    })
    const secondIssue = await createIssue(db, {
      actor: owner.actor,
      now: t0,
      teamId: owner.teamId,
      title: "Fail me",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: secondIssue.id,
      now: t0,
      status: "done",
    })
    const byWebhook = async () => {
      const all = await rows(db)
      return {
        blocked: all.find((row) => row.webhookId === hook.webhook.id),
        failing: all.find((row) => row.webhookId === secondHook.webhook.id),
      }
    }
    const { blocked: blockedRow } = await byWebhook()
    const { fetchImpl } = receiver(
      (request) =>
        request.headers.get("Cinzel-Webhook-Id") === blockedRow?.id
          ? refusal("EGRESS_HOST_BLOCKED", 403)
          : new Response(null, { status: 503 }),
      guard,
    )
    // The blocked row fails at once; the failing row burns its 8 attempts
    // through the normal backoff.
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now: t0 })
    let now = t0
    for (let attempt = 2; attempt < webhookMaxAttempts; attempt += 1) {
      const { failing } = await byWebhook()
      now = failing?.nextAttemptAt ?? now
      await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now })
    }
    const beforeFinal = (await byWebhook()).failing
    now = beforeFinal?.nextAttemptAt ?? now
    await deliverDueWebhooks(db, env, { fetchImpl, ...egressOptions, now })
    const { blocked, failing } = await byWebhook()
    // Both terminal states, shaped the same (DJA-612): failed, lease
    // released, the attempt counted, and `nextAttemptAt` left exactly where
    // it was — the blocked row never retried (still its due time), the
    // failing row keeps the last scheduled retry.
    const state = (row: typeof blocked & typeof failing) => ({
      attemptsCounted: (row?.attempts ?? 0) >= 1,
      lastAttemptAtSet: row?.lastAttemptAt !== null,
      lastErrorSet: row?.lastError !== null,
      lastStatusCodeSet: row?.lastStatusCode !== null,
      leaseReleased: row?.leaseUntil === null,
      status: row?.status,
    })
    expect(state(failing)).toEqual({
      attemptsCounted: true,
      lastAttemptAtSet: true,
      lastErrorSet: true,
      lastStatusCodeSet: true,
      leaseReleased: true,
      status: "failed",
    })
    expect(state(blocked)).toEqual(state(failing))
    expect(blocked?.nextAttemptAt.getTime()).toBe(t0.getTime())
    expect(failing?.nextAttemptAt).toEqual(beforeFinal?.nextAttemptAt)
    expect(blocked?.attempts).toBe(1)
    expect(failing?.attempts).toBe(webhookMaxAttempts)
  })

  test("a 2xx that carries a forged refusal header is still a success", async () => {
    await singleEvent()
    const { fetchImpl } = receiver(
      () =>
        new Response(null, {
          headers: { "x-edger-egress-error": "EGRESS_HOST_BLOCKED" },
          status: 200,
        }),
      guard,
    )
    const result = await deliverDueWebhooks(db, env, {
      fetchImpl,
      ...egressOptions,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 1,
      lastError: null,
      lastStatusCode: 200,
      status: "succeeded",
    })
  })

  test("without the guard and outside ENV=local: no fetch, backoff, one line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    await singleEvent()
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
    )
    const first = await deliverDueWebhooks(db, env, {
      egress: null,
      fetchImpl,
      now: t0,
    })
    const second = await deliverDueWebhooks(db, env, {
      egress: null,
      fetchImpl,
      now: later(60_000),
    })

    expect(sent).toHaveLength(0)
    expect(first).toMatchObject({ claimed: 1, retried: 1 })
    expect(second).toMatchObject({ claimed: 1, retried: 1 })
    const [row] = await rows(db)
    expect(row).toMatchObject({
      attempts: 2,
      lastError: "egress_unavailable",
      status: "pending",
    })
    // One constant line per process, without the URL, payload or secret.
    expect(warn.mock.calls).toHaveLength(1)
    expect(warn.mock.calls[0]?.[0]).toBe(
      "cinzel webhook egress guard not available: deliveries fail closed",
    )
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(url)
  })

  test("without the guard, ENV=local keeps the direct fetch", async () => {
    const localEnv = { ...env, ENV: "local" }
    const owner = await seedOwner(db, { now: t0 })
    await createWebhook(db, {
      actor: owner.actor,
      env: localEnv,
      now: t0,
      url: "http://127.0.0.1:4000/cinzel",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      now: t0,
      teamId: owner.teamId,
      title: "Deliver me",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      now: t0,
      status: "done",
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
    )
    const result = await deliverDueWebhooks(db, localEnv, {
      egress: null,
      fetchImpl,
      now: t0,
    })

    expect(result).toMatchObject({ claimed: 1, succeeded: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe("http://127.0.0.1:4000/cinzel")
  })
})

describe("POST /_internal/webhooks/deliver", () => {
  const cron = (headers: Record<string, string>, method = "POST") =>
    new Request("https://cinzel.test/_internal/webhooks/deliver", {
      headers,
      method,
    })

  test("refuses calls without the EdgeR internal header", async () => {
    const db = createMemoryDb()
    for (const headers of [
      {} as Record<string, string>,
      { "x-edger-internal": "1" },
      { "x-edger-internal": "TRUE" },
      // Through a proxy: a forged internal header from the public host.
      { "x-edger-internal": "true", "x-forwarded-for": "203.0.113.9" },
      { "x-edger-internal": "true", "x-real-ip": "203.0.113.9" },
      { "x-edger-internal": "true", forwarded: "for=203.0.113.9" },
      { "cf-connecting-ip": "203.0.113.9", "x-edger-internal": "true" },
    ]) {
      const response = await handleWebhookCronRequest(cron(headers), {
        db,
        env,
      })
      expect(response.status).toBe(404)
    }
    const get = await handleWebhookCronRequest(
      cron({ "x-edger-internal": "true" }, "GET"),
      { db, env },
    )
    expect(get.status).toBe(405)
  })

  test("delivers through the default resolver when the spawn armed it", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await scenario(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      now: t0,
      status: "done",
    })
    const createdProxies: unknown[] = []
    const fakeClient = { name: "cron-egress-client" }
    process.env.EDGER_EGRESS_HOST = egressGuard.host
    process.env.EDGER_EGRESS_SOCKET = egressGuard.socket
    vi.stubGlobal("Deno", {
      createHttpClient: (options: unknown) => {
        createdProxies.push(options)
        return fakeClient
      },
    })
    const { fetchImpl, sent } = receiver(
      () => new Response(null, { status: 200 }),
      { client: fakeClient, host: egressGuard.host },
    )
    try {
      const response = await handleWebhookCronRequest(
        cron({ "x-edger-internal": "true" }),
        { db, env, fetchImpl, now: t0 },
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        claimed: 1,
        failed: 0,
        pruned: 0,
        retried: 0,
        succeeded: 1,
      })
      expect(sent).toHaveLength(1)
      // The production wiring (DJA-612): process.env plus the Deno global
      // resolved the guard, and one unix-socket client per socket path.
      expect(createdProxies).toEqual([
        { proxy: { path: egressGuard.socket, transport: "unix" } },
      ])
      expect(sent[0]?.url).toBe(egressUrl)
      expect(sent[0]?.headers.get("x-edger-egress-url")).toBe(url)
    } finally {
      vi.unstubAllGlobals()
      delete process.env.EDGER_EGRESS_HOST
      delete process.env.EDGER_EGRESS_SOCKET
    }
  })

  test("a failing run answers a constant 500", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const failingDb = {
      select: () => {
        throw new Error("db down at libsql://secret-host")
      },
    } as unknown as AppDatabase
    const response = await handleWebhookCronRequest(
      cron({ "x-edger-internal": "true" }),
      { db: failingDb, env },
    )
    expect(response.status).toBe(500)
    expect(await response.text()).toBe('{"status":"error"}')
    expect(warn).toHaveBeenCalledWith("cinzel webhook cron failed")
  })
})
