/**
 * The CIN-76 runtime tick, end to end over the integrated commands: a
 * synthetic database (the real migration journal of this worktree) and a
 * fake Bot API transport behind the real adapter (`fetchImpl`), with no
 * remote traffic. It proves both runtime entries (the EdgeR-bundle route
 * and the Node timer), the unconfigured state, the link flow through a
 * private `/start`, the third-party comment delivered as MarkdownV2 with
 * the card link, the temporary-failure reschedule and resumption, the
 * opt-out and disconnect revocations, workspace isolation, lease-guarded
 * overlaps, and the pending-decisions route boundary.
 */

import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import type { WorkspaceActor } from "@/server/commands/actor"
import { addComment, createIssue } from "@/server/commands/issue"
import { setTelegramNotificationPreference } from "@/server/commands/notification-preference"
import { emitOverdueUpdateReminders } from "@/server/commands/pending-decisions"
import { createProject } from "@/server/commands/project"
import {
  archiveProject,
  unarchiveProject,
} from "@/server/commands/project-lifecycle"
import { postProjectUpdate } from "@/server/commands/project-update"
import {
  confirmTelegramConnection,
  disconnectTelegramConnection,
  getTelegramConnectionStatus,
  startTelegramConnection,
} from "@/server/commands/telegram-connection"
import type { AppDatabase } from "@/server/commands/types"
import { createWorkspaceWithOwner } from "@/server/commands/workspace"
import {
  telegramConnection,
  telegramDelivery,
  telegramPollCursor,
  workspace,
} from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  handleTelegramCronRequest,
  runTelegramTick,
  startTelegramCron,
  type TelegramTickResult,
} from "./telegram-cron"

const BOT_ID = "7721345678"
const BOT_TOKEN = `${BOT_ID}:fixture-secret_abc`
const BOT_USERNAME = "cinzel_demo_bot"
const AUTH_SECRET = "test-auth-secret"
const APP_URL = "https://cinzel.example"
const CHAT_ID = 7_012_345_678
const T0 = new Date("2026-12-02T12:00:00.000Z")
const TICK_15S = new Date(T0.getTime() + 15_000)

function testEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  return {
    APP_URL,
    BETTER_AUTH_SECRET: AUTH_SECRET,
    ENV: "test",
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: BOT_USERNAME,
    ...overrides,
  } as unknown as AppEnv
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  })
}

/** One private `/start <code>` update as the Bot API carries it. */
function startUpdate(updateId: number, code: string) {
  return {
    message: {
      chat: { id: CHAT_ID, type: "private" },
      text: `/start ${code}`,
    },
    update_id: updateId,
  }
}

interface ApiCall {
  body: Record<string, unknown>
  method: string
  url: string
}

/**
 * The fake transport: scripts one response per call, in call order, and
 * records every request. An unscripted call answers an empty page, so a
 * scenario never sees an invented message. `block` holds every response
 * (used by the coalescing proof); nothing here touches the network.
 */
function fakeApi() {
  const calls: ApiCall[] = []
  const scripted: Array<{ body: unknown; status: number }> = []
  const byMethod: Record<string, Array<{ body: unknown; status: number }>> = {}
  let methodMode = false
  let block: Promise<void> | null = null
  let onMethod: ((method: string) => void) | null = null
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const method = url.slice(url.lastIndexOf("/") + 1)
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    } catch {
      // An unparseable request body stays `{}`; the assertions catch it.
    }
    calls.push({ body, method, url })
    if (onMethod !== null) onMethod(method)
    if (block !== null) await block
    if (methodMode) {
      const next = (byMethod[method] ?? []).shift()
      if (next !== undefined) return jsonResponse(next.status, next.body)
      return method === "getUpdates"
        ? jsonResponse(200, { ok: true, result: [] })
        : jsonResponse(200, { ok: true, result: { message_id: 123 } })
    }
    const next = scripted.shift()
    if (next === undefined) return jsonResponse(200, { ok: true, result: [] })
    return jsonResponse(next.status, next.body)
  }) as unknown as typeof fetch
  return {
    blockUntil(promise: Promise<void>) {
      block = promise
    },
    calls,
    enqueueGetUpdates(result: unknown[]) {
      scripted.push({ body: { ok: true, result }, status: 200 })
    },
    enqueueGetUpdatesFailure(status: number) {
      scripted.push({ body: { error_code: status, ok: false }, status })
    },
    enqueueSendOk() {
      scripted.push({
        body: { ok: true, result: { message_id: 123 } },
        status: 200,
      })
    },
    enqueueSendFailure(status: number) {
      scripted.push({ body: { error_code: status, ok: false }, status })
    },
    /**
     * Method-keyed answers with healthy defaults (empty page, accepted send):
     * for scenarios where the call interleaving itself is under test and no
     * global order may be assumed.
     */
    respondByMethod() {
      methodMode = true
    },
    /**
     * Synchronous hook fired as a request arrives, before any response:
     * the fixture uses it to let the clock advance while the poll holds the
     * long-poll open.
     */
    onMethodCall(fn: (method: string) => void) {
      onMethod = fn
    },
    fetchImpl,
  }
}

async function settle(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

interface Fixture {
  api: ReturnType<typeof fakeApi>
  db: AppDatabase
  member: { actor: WorkspaceActor; userId: string }
  owner: Awaited<ReturnType<typeof seedOwner>>
}

async function fixture(): Promise<Fixture> {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now: T0 })
  const member = await seedMember(db, {
    now: T0,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  return { api: fakeApi(), db, member, owner }
}

/** The member's link confirmed out-of-band, exactly as the poll confirms it. */
async function link(
  db: AppDatabase,
  actor: WorkspaceActor,
  chatId = String(CHAT_ID),
): Promise<void> {
  const { code } = await startTelegramConnection(db, actor, { now: T0 })
  await confirmTelegramConnection(db, {
    authSecret: AUTH_SECRET,
    chatId,
    code,
    now: T0,
  })
}

async function workspaceSlug(db: AppDatabase, workspaceId: string) {
  const [row] = await db
    .select({ slug: workspace.slug })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
  if (!row?.slug) throw new Error("workspace row or slug missing")
  return row.slug
}

/**
 * A third-party comment that queues one delivery for the opted-in member:
 * the link is confirmed, the `commented` Telegram switch is on, then the
 * owner comments on an issue (the actor never receives their own event).
 */
async function queuedComment(
  f: Fixture,
): Promise<{ issueId: string; slug: string }> {
  await link(f.db, f.member.actor)
  await setTelegramNotificationPreference(f.db, f.member.actor, {
    enabled: true,
    event: "commented",
    now: T0,
  })
  // The member authors the issue (the author is in the comment's audience);
  // the comment itself comes from a third party — the owner, who never
  // receives their own event.
  const issue = await createIssue(f.db, {
    actor: f.member.actor,
    now: T0,
    teamId: f.owner.teamId,
    title: "Review the runtime tick",
  })
  await addComment(f.db, {
    actor: f.owner.actor,
    body: "ping from the owner",
    issueId: issue.id,
    now: T0,
  })
  return {
    issueId: issue.id,
    slug: await workspaceSlug(f.db, f.owner.workspaceId),
  }
}

async function deliveryRows(db: AppDatabase) {
  return await db.select().from(telegramDelivery)
}

function tick(
  db: AppDatabase,
  api: ReturnType<typeof fakeApi>,
  now: Date = T0,
  env = testEnv(),
): Promise<TelegramTickResult> {
  return runTelegramTick({
    db: () => db,
    env,
    fetchImpl: api.fetchImpl,
    now: () => now,
  })
}

describe("runTelegramTick: link flow through a private /start", () => {
  test("a /start update confirms the member's link and keys the cursor by the token's numeric id", async () => {
    const f = await fixture()
    const { code } = await startTelegramConnection(f.db, f.member.actor, {
      now: T0,
    })
    f.api.enqueueGetUpdates([startUpdate(11, code)])

    const result = await tick(f.db, f.api)

    expect(result).toEqual({
      delivery: {
        claimed: 0,
        deferred: 0,
        discarded: 0,
        failed: 0,
        outcome: "idle",
        retried: 0,
        suspended: 0,
        succeeded: 0,
      },
      poll: { confirmed: 1, failure: null, processed: 1, status: "processed" },
      status: "ran",
    })
    // The adapter carried the token URL; the poll asked for the short hold.
    const getUpdates = f.api.calls[0] as ApiCall
    expect(getUpdates.method).toBe("getUpdates")
    expect(getUpdates.url).toBe(
      `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`,
    )
    expect(getUpdates.body.timeout).toBe(2)
    // The persistent identity is the token's public numeric prefix.
    const [cursor] = await f.db
      .select()
      .from(telegramPollCursor)
      .where(eq(telegramPollCursor.botId, BOT_ID))
    expect(cursor).toBeDefined()
    await expect(
      getTelegramConnectionStatus(f.db, f.member.actor),
    ).resolves.toMatchObject({ state: "connected" })
    const [connection] = await f.db
      .select({ authVersion: telegramConnection.authVersion })
      .from(telegramConnection)
    expect(connection?.authVersion).not.toBeNull()
  })
})

describe("runTelegramTick: queue delivery", () => {
  test("a third-party comment goes out as MarkdownV2 with the card link, poll before send", async () => {
    const f = await fixture()
    const { issueId, slug } = await queuedComment(f)
    expect(await deliveryRows(f.db)).toHaveLength(1)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()

    const result = await tick(f.db, f.api)

    expect(result).toMatchObject({
      delivery: {
        claimed: 1,
        outcome: "ran",
        succeeded: 1,
      },
      poll: { status: "empty" },
      status: "ran",
    })
    // Effects in order: the page read happens before the send.
    expect(f.api.calls.map((call) => call.method)).toEqual([
      "getUpdates",
      "sendMessage",
    ])
    const send = f.api.calls[1] as ApiCall
    expect(send.url).toBe(
      `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
    )
    expect(send.body.chat_id).toBe(CHAT_ID)
    expect(send.body.parse_mode).toBe("MarkdownV2")
    expect(send.body.link_preview_options).toEqual({ is_disabled: true })
    const text = String(send.body.text)
    expect(text).toContain(`](${APP_URL}/${slug}/issues/${issueId})`)
    const [row] = await deliveryRows(f.db)
    expect(row).toMatchObject({
      deliveredAt: T0,
      lastError: null,
      status: "succeeded",
    })
  })

  test("a healthy comment is delivered on the next 15 s tick, within a minute", async () => {
    const f = await fixture()
    await queuedComment(f)
    // The row is due at enqueue time, so one interval after the comment the
    // tick completes the delivery: comment at T0, send at T0+15 s.
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()

    const result = await tick(f.db, f.api, TICK_15S)

    expect(result).toMatchObject({ delivery: { succeeded: 1 } })
    expect(TICK_15S.getTime() - T0.getTime()).toBeLessThan(60_000)
    const [row] = await deliveryRows(f.db)
    expect(row).toMatchObject({ deliveredAt: TICK_15S, status: "succeeded" })
  })

  test("a temporary failure is rescheduled on the ladder and a later tick resumes it", async () => {
    const f = await fixture()
    await queuedComment(f)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendFailure(503)

    const first = await tick(f.db, f.api, T0)
    expect(first).toMatchObject({
      delivery: { failed: 0, outcome: "ran", retried: 1, succeeded: 0 },
    })
    const [deferred] = await deliveryRows(f.db)
    expect(deferred).toMatchObject({
      attempts: 1,
      lastError: "telegram_temporary",
      status: "pending",
    })
    expect(deferred?.nextAttemptAt.getTime()).toBe(T0.getTime() + 30_000)

    // The next tick finds nothing due yet (the 30 s ladder step holds).
    f.api.enqueueGetUpdates([])
    const waiting = await tick(f.db, f.api, TICK_15S)
    expect(waiting).toMatchObject({
      delivery: { outcome: "idle", retried: 0, succeeded: 0 },
    })
    expect(
      f.api.calls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(1)

    // After the ladder step the same row is delivered, inside the minute.
    const resumed = new Date(T0.getTime() + 31_000)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()
    const third = await tick(f.db, f.api, resumed)
    expect(third).toMatchObject({ delivery: { succeeded: 1 } })
    const [row] = await deliveryRows(f.db)
    expect(row).toMatchObject({ attempts: 2, status: "succeeded" })
  })

  test("a sweep-only close answers the tick contract as ran, layout unchanged", async () => {
    // F2 at the cron boundary: a tick whose only work is the sweep closing
    // a suspension a newer cycle sealed answers `outcome: "ran"` with the
    // unchanged result layout (every field, counts only), and the control
    // tick after it answers the same layout as `idle`.
    const f = await fixture()
    await link(f.db, f.member.actor)
    await setTelegramNotificationPreference(f.db, f.member.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: T0,
    })
    const created = await createProject(f.db, {
      actor: f.owner.actor,
      leadUserId: f.member.userId,
      name: "Rota do tick",
      now: new Date(T0.getTime() - 8 * 86_400_000),
    })
    await postProjectUpdate(f.db, {
      actor: f.owner.actor,
      body: "Ciclo aberto.",
      health: "on_track",
      now: new Date(T0.getTime() - 8 * 86_400_000),
      projectId: created.id,
    })
    await emitOverdueUpdateReminders(f.db, { now: T0 })
    await archiveProject(f.db, {
      actor: f.owner.actor,
      now: T0,
      projectId: created.id,
    })
    f.api.enqueueGetUpdates([])
    const parked = await tick(f.db, f.api, T0)
    expect(parked).toMatchObject({ delivery: { outcome: "ran", suspended: 1 } })

    // The cycle is replaced while suspended: the next sweep pass closes
    // the row and nothing is due — sweep work, so `ran` in the full shape.
    await postProjectUpdate(f.db, {
      actor: f.owner.actor,
      body: "Ciclo novo.",
      health: "on_track",
      now: TICK_15S,
      projectId: created.id,
    })
    f.api.enqueueGetUpdates([])
    const swept = await tick(f.db, f.api, TICK_15S)
    expect(swept).toEqual({
      delivery: {
        claimed: 0,
        deferred: 0,
        discarded: 1,
        failed: 0,
        outcome: "ran",
        retried: 0,
        suspended: 0,
        succeeded: 0,
      },
      poll: { confirmed: 0, failure: null, processed: 0, status: "empty" },
      status: "ran",
    })
    expect(
      f.api.calls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(0)

    f.api.enqueueGetUpdates([])
    const quiet = await tick(f.db, f.api, new Date(T0.getTime() + 30_000))
    expect(quiet).toEqual({
      delivery: {
        claimed: 0,
        deferred: 0,
        discarded: 0,
        failed: 0,
        outcome: "idle",
        retried: 0,
        suspended: 0,
        succeeded: 0,
      },
      poll: { confirmed: 0, failure: null, processed: 0, status: "empty" },
      status: "ran",
    })
  })

  test("a rejected sweep leaves both verdicts to the next tick", async () => {
    const f = await fixture()
    await link(f.db, f.member.actor)
    await setTelegramNotificationPreference(f.db, f.member.actor, {
      enabled: true,
      event: "project_update_overdue",
      now: T0,
    })
    const overdueAt = new Date(T0.getTime() - 8 * 86_400_000)
    async function overdueProject(name: string) {
      const { id: projectId } = await createProject(f.db, {
        actor: f.owner.actor,
        leadUserId: f.member.userId,
        name,
        now: overdueAt,
      })
      await postProjectUpdate(f.db, {
        actor: f.owner.actor,
        body: "Ciclo aberto.",
        health: "on_track",
        now: overdueAt,
        projectId,
      })
      return projectId
    }
    const reopened = await overdueProject("Ciclo retomado")
    const replaced = await overdueProject("Ciclo substituído")
    await emitOverdueUpdateReminders(f.db, { now: T0 })
    for (const projectId of [reopened, replaced]) {
      await archiveProject(f.db, { actor: f.owner.actor, now: T0, projectId })
    }

    expect(await tick(f.db, f.api)).toMatchObject({
      delivery: { suspended: 2 },
    })
    const dueAt = new Date(T0.getTime() + 60_000)
    await f.db.update(telegramDelivery).set({ nextAttemptAt: dueAt })
    await unarchiveProject(f.db, {
      actor: f.owner.actor,
      now: TICK_15S,
      projectId: reopened,
    })
    await postProjectUpdate(f.db, {
      actor: f.owner.actor,
      body: "Outro ciclo.",
      health: "on_track",
      now: TICK_15S,
      projectId: replaced,
    })

    const parked = await deliveryRows(f.db)
    expect(parked).toHaveLength(2)
    expect(parked.every((row) => row.lastError === "decision_suspended")).toBe(
      true,
    )
    await f.db.run(sql`create trigger reject_sweep_close
      before update on telegram_delivery
      when new.lastError = 'link_ineligible' and new.status = 'failed'
      begin select raise(abort, 'sweep write refused'); end`)
    try {
      const rejected = await tick(f.db, f.api, TICK_15S)
      expect(rejected).toMatchObject({
        delivery: { discarded: 0, outcome: "idle", succeeded: 0 },
      })
      expect(await deliveryRows(f.db)).toEqual(parked)
    } finally {
      await f.db.run(sql`drop trigger reject_sweep_close`)
    }

    const recovered = await tick(f.db, f.api, new Date(T0.getTime() + 30_000))
    expect(recovered).toMatchObject({
      delivery: { discarded: 1, outcome: "ran", succeeded: 0 },
    })
    expect(await deliveryRows(f.db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lastError: null, status: "pending" }),
        expect.objectContaining({
          lastError: "link_ineligible",
          status: "failed",
        }),
      ]),
    )
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()
    expect(await tick(f.db, f.api, dueAt)).toMatchObject({
      delivery: { discarded: 0, outcome: "ran", succeeded: 1 },
    })
    expect(
      f.api.calls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(1)
  })

  test("an opt-out revokes the queued delivery before it is sent", async () => {
    const f = await fixture()
    await queuedComment(f)
    await setTelegramNotificationPreference(f.db, f.member.actor, {
      enabled: false,
      event: "commented",
      now: T0,
    })
    f.api.enqueueGetUpdates([])

    const result = await tick(f.db, f.api, T0)

    expect(result).toMatchObject({
      delivery: { discarded: 1, outcome: "ran", succeeded: 0 },
    })
    const [row] = await deliveryRows(f.db)
    expect(row).toMatchObject({
      lastError: "link_ineligible",
      status: "failed",
    })
    expect(f.api.calls.some((call) => call.method === "sendMessage")).toBe(
      false,
    )
  })

  test("a disconnect revokes the queued delivery before it is sent", async () => {
    const f = await fixture()
    await queuedComment(f)
    await disconnectTelegramConnection(f.db, f.member.actor)
    f.api.enqueueGetUpdates([])

    const result = await tick(f.db, f.api, T0)

    expect(result).toMatchObject({ delivery: { succeeded: 0 } })
    expect(f.api.calls.some((call) => call.method === "sendMessage")).toBe(
      false,
    )
    // The revocation leaves nothing sendable: either the queue row was
    // taken out with the link (cascade) or it closed without a send.
    const rows = await deliveryRows(f.db)
    expect(
      rows.every(
        (row) => row.status !== "pending" && row.status !== "succeeded",
      ),
    ).toBe(true)
  })

  test("another workspace is not reached: an event without a link there queues and sends nothing", async () => {
    const f = await fixture()
    // The member is linked and opted in in the owner's workspace…
    await link(f.db, f.member.actor)
    // …and owns a second workspace with a second recipient to comment for.
    const second = await createWorkspaceWithOwner(f.db, {
      now: T0,
      teamKey: "OTH",
      teamName: "Other",
      userId: f.member.userId,
      workspaceName: "Other Corp",
    })
    const commenter = await seedMember(f.db, {
      now: T0,
      role: "member",
      workspaceId: second.workspaceId,
    })
    const memberThere = {
      ...f.member.actor,
      role: "owner" as const,
      workspaceId: second.workspaceId,
    }
    // The member opted into the same event in the second workspace — but
    // has no link there, so the event stays unreachable.
    await setTelegramNotificationPreference(f.db, memberThere, {
      enabled: true,
      event: "commented",
      now: T0,
    })
    // The member authors the issue (the author is in the audience), the
    // commenter writes the third-party comment.
    const issue = await createIssue(f.db, {
      actor: memberThere,
      now: T0,
      teamId: second.teamId,
      title: "Elsewhere",
    })
    await addComment(f.db, {
      actor: commenter.actor,
      body: "not for the linked chat",
      issueId: issue.id,
      now: T0,
    })
    f.api.enqueueGetUpdates([])

    const result = await tick(f.db, f.api, T0)

    expect(result).toMatchObject({
      delivery: { outcome: "idle", succeeded: 0 },
    })
    expect(await deliveryRows(f.db)).toEqual([])
    expect(f.api.calls.some((call) => call.method === "sendMessage")).toBe(
      false,
    )
  })

  test("a failing short poll does not stop the queue pass", async () => {
    const f = await fixture()
    await queuedComment(f)
    f.api.enqueueGetUpdatesFailure(502)
    f.api.enqueueSendOk()

    const result = await tick(f.db, f.api, T0)

    expect(result).toMatchObject({
      delivery: { outcome: "ran", succeeded: 1 },
      poll: {
        confirmed: 0,
        failure: "read",
        processed: 0,
        status: "failed",
      },
      status: "ran",
    })
  })

  test("overlapping ticks respect the gate lease: one send, one busy", async () => {
    const f = await fixture()
    await queuedComment(f)
    // Healthy answers per method (the call interleaving itself is under
    // test, so no global order is assumed); only one batch may hold the gate.
    f.api.respondByMethod()

    const [first, second] = await Promise.all([
      tick(f.db, f.api, T0),
      tick(f.db, f.api, T0),
    ])

    const results = [first, second]
    const sends = f.api.calls.filter((call) => call.method === "sendMessage")
    expect(sends).toHaveLength(1)
    const succeeded = results.reduce(
      (total, result) =>
        total + (result.status === "ran" ? result.delivery.succeeded : 0),
      0,
    )
    expect(succeeded).toBe(1)
    expect(
      results.some(
        (result) =>
          result.status === "ran" && result.delivery.outcome === "busy",
      ),
    ).toBe(true)
  })
})

describe("runTelegramTick: unconfigured runs nothing", () => {
  const invalidCases: Array<[string, Partial<AppEnv>]> = [
    ["no token", { TELEGRAM_BOT_TOKEN: undefined }],
    ["blank token", { TELEGRAM_BOT_TOKEN: "   " }],
    ["no username", { TELEGRAM_BOT_USERNAME: undefined }],
    [
      "username shorter than the installer rule",
      { TELEGRAM_BOT_USERNAME: "cinz" },
    ],
    ["username past 32", { TELEGRAM_BOT_USERNAME: "x".repeat(33) }],
    ["username with @", { TELEGRAM_BOT_USERNAME: `@${BOT_USERNAME}` }],
    [
      "token without a plain numeric id",
      { TELEGRAM_BOT_TOKEN: "0:fixture-secret_abc" },
    ],
    [
      "token id past 20 digits",
      { TELEGRAM_BOT_TOKEN: `${"1".repeat(21)}:fixture-secret_abc` },
    ],
    ["token without the secret part", { TELEGRAM_BOT_TOKEN: BOT_ID }],
    ["no chat secret", { BETTER_AUTH_SECRET: "" }],
  ]

  test("every unusable configuration answers off without touching the database or the transport", async () => {
    for (const [name, overrides] of invalidCases) {
      let dbTouched = 0
      let fetches = 0
      const result = await runTelegramTick({
        db: () => {
          dbTouched += 1
          throw new Error(`${name}: the database must not be reached`)
        },
        env: testEnv(overrides),
        fetchImpl: async () => {
          fetches += 1
          return jsonResponse(200, { ok: true, result: [] })
        },
        now: () => T0,
      })
      expect(result, name).toEqual({ status: "off" })
      expect(dbTouched, name).toBe(0)
      expect(fetches, name).toBe(0)
    }
  })
})

describe("runTelegramTick: the clock is read live, not frozen at tick start", () => {
  test("time spent in the poll moves the delivery stamp; the cursor keeps the poll's own instant", async () => {
    const f = await fixture()
    await queuedComment(f)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()
    let clockMs = T0.getTime()
    // 12 s elapse while the `getUpdates` long-poll holds the call open (a
    // synthetic stretch; the adapter bounds a real poll at 4 s, and the
    // value stays inside the batch admission ceiling so the send is still
    // admitted): a tick that froze one instant at its start would stamp
    // everything T0.
    f.api.onMethodCall((method) => {
      if (method === "getUpdates") clockMs += 12_000
    })

    const result = await runTelegramTick({
      db: () => f.db,
      env: testEnv(),
      fetchImpl: f.api.fetchImpl,
      now: () => new Date(clockMs),
    })

    expect(result).toMatchObject({
      delivery: { outcome: "ran", succeeded: 1 },
      poll: { status: "empty" },
      status: "ran",
    })
    // The queue pass re-reads the clock when it begins, after the poll:
    // the send carries the post-poll instant, aligned to the batch clock.
    const [row] = await deliveryRows(f.db)
    expect(row?.deliveredAt?.getTime()).toBe(T0.getTime() + 12_000)
    expect(row?.lastAttemptAt?.getTime()).toBe(T0.getTime() + 12_000)
    // The poll works on the reading it took at its own start (lease and
    // validity comparisons of the moment, not of a frozen tick): every
    // cursor instant predates the long-poll advance.
    const [cursor] = await f.db
      .select()
      .from(telegramPollCursor)
      .where(eq(telegramPollCursor.botId, BOT_ID))
    expect(cursor).toBeDefined()
    expect(cursor.lastProgressAt.getTime()).toBe(T0.getTime())
    expect((cursor.leaseUntil ?? T0).getTime()).toBeLessThanOrEqual(
      T0.getTime(),
    )
  })
})

describe("runTelegramTick: the EdgeR route budget bounds the batch", () => {
  /**
   * Nine members of the owner's workspace, each linked to a distinct chat
   * and opted into `commented`; one owner comment per member issue queues
   * exactly one row for each (nine rows total, one per private chat).
   */
  async function queuedNineChats(f: Fixture): Promise<void> {
    for (let index = 0; index < 9; index += 1) {
      const member = await seedMember(f.db, {
        now: T0,
        role: "member",
        workspaceId: f.owner.workspaceId,
      })
      await link(f.db, member.actor, String(CHAT_ID + index))
      await setTelegramNotificationPreference(f.db, member.actor, {
        enabled: true,
        event: "commented",
        now: T0,
      })
      const issue = await createIssue(f.db, {
        actor: member.actor,
        now: T0,
        teamId: f.owner.teamId,
        title: `Budget row ${index}`,
      })
      await addComment(f.db, {
        actor: f.owner.actor,
        body: `ping ${index}`,
        issueId: issue.id,
        now: T0,
      })
    }
    expect(await deliveryRows(f.db)).toHaveLength(9)
  }

  /** The batch admission cutoff the tick passes: 24 s from the tick's start. */
  const ADMISSION_CEILING_MS = 30_000 - 4_000 - 2_000

  test("a healthy nine-chat batch fits the budget whole", async () => {
    const f = await fixture()
    await queuedNineChats(f)
    f.api.respondByMethod()

    const result = await runTelegramTick({
      db: () => f.db,
      env: testEnv(),
      fetchImpl: f.api.fetchImpl,
      now: () => T0,
    })

    expect(result).toMatchObject({
      delivery: {
        deferred: 0,
        outcome: "ran",
        retried: 0,
        suspended: 0,
        succeeded: 9,
      },
      status: "ran",
    })
    // One poll, then one send per chat, in queue order; nothing else.
    expect(f.api.calls.map((call) => call.method)).toEqual([
      "getUpdates",
      ...Array.from({ length: 9 }, () => "sendMessage"),
    ])
    const rows = await deliveryRows(f.db)
    expect(rows.every((row) => row.status === "succeeded")).toBe(true)
  })

  test("a slow batch cuts at the tick budget and the next tick resumes the deferred rows", async () => {
    const f = await fixture()
    await queuedNineChats(f)
    f.api.respondByMethod()
    let clockMs = T0.getTime()
    // 3.8 s per Bot API call, advanced deterministically as each request
    // arrives. The admission cutoff sits at ADMISSION_CEILING_MS from the
    // tick's start, so the send admitted at 22.8 s (finishing at 26.6 s,
    // still under the 4 s adapter reservation) is the last one.
    f.api.onMethodCall((method) => {
      if (method === "sendMessage") clockMs += 3_800
    })

    const first = await runTelegramTick({
      db: () => f.db,
      env: testEnv(),
      fetchImpl: f.api.fetchImpl,
      now: () => new Date(clockMs),
    })

    expect(first).toMatchObject({
      delivery: {
        claimed: 7,
        deferred: 2,
        outcome: "ran",
        retried: 0,
        suspended: 0,
        succeeded: 7,
      },
      status: "ran",
    })
    expect(f.api.calls.map((call) => call.method)).toEqual([
      "getUpdates",
      ...Array.from({ length: 7 }, () => "sendMessage"),
    ])
    const cut = await deliveryRows(f.db)
    expect(cut.filter((row) => row.status === "succeeded")).toHaveLength(7)
    const left = cut.filter((row) => row.status === "pending")
    expect(left).toHaveLength(2)
    // The cutoff consumes nothing: the deferred rows are exactly as due —
    // no attempt, no lease, no error.
    for (const row of left) {
      expect(row).toMatchObject({
        attempts: 0,
        deliveredAt: null,
        lastError: null,
        leaseUntil: null,
      })
    }

    // The next tick (after the batch cooldown) takes the rest: same clock
    // source, the rows come back whole and go out.
    clockMs = T0.getTime() + ADMISSION_CEILING_MS + 6_000
    const second = await runTelegramTick({
      db: () => f.db,
      env: testEnv(),
      fetchImpl: f.api.fetchImpl,
      now: () => new Date(clockMs),
    })
    expect(second).toMatchObject({
      delivery: { deferred: 0, outcome: "ran", succeeded: 2 },
      status: "ran",
    })
    const rows = await deliveryRows(f.db)
    expect(rows.every((row) => row.status === "succeeded")).toBe(true)
    // The two resumed rows carry the resume tick's instant (the first seven
    // were stamped at the cut tick's own instant, T0).
    expect(
      rows.filter(
        (row) => row.deliveredAt?.getTime() === T0.getTime() + 30_000,
      ),
    ).toHaveLength(2)
    expect(
      f.api.calls.filter((call) => call.method === "sendMessage"),
    ).toHaveLength(9)
  })

  test("time spent in the poll narrows the batch: the budget counts from the tick's start", async () => {
    const f = await fixture()
    await queuedNineChats(f)
    f.api.respondByMethod()
    let clockMs = T0.getTime()
    // 20 s gone in the poll (synthetic; the adapter bounds a real poll at
    // 4 s, and this proves the poll's time is charged to the same budget):
    // 4 s of admission remain, so sends start at 20 s and 23 s. The rest wait.
    f.api.onMethodCall((method) => {
      if (method === "getUpdates") clockMs += 20_000
      else if (method === "sendMessage") clockMs += 3_000
    })

    const result = await runTelegramTick({
      db: () => f.db,
      env: testEnv(),
      fetchImpl: f.api.fetchImpl,
      now: () => new Date(clockMs),
    })

    expect(result).toMatchObject({
      delivery: {
        claimed: 2,
        deferred: 7,
        outcome: "ran",
        succeeded: 2,
      },
      status: "ran",
    })
    const rows = await deliveryRows(f.db)
    expect(rows.filter((row) => row.status === "succeeded")).toHaveLength(2)
    for (const row of rows.filter((row) => row.status === "pending")) {
      expect(row).toMatchObject({ attempts: 0, leaseUntil: null })
    }
  })
})

describe("POST /_internal/telegram/tick", () => {
  const request = (headers: Record<string, string>, method = "POST"): Request =>
    new Request("https://cinzel.test/_internal/telegram/tick", {
      headers,
      method,
    })

  const EDGER_BUNDLE = { edgerBundle: true } as const

  /** Any database access through this handle is a test failure by throwing. */
  function forbiddenDb(): AppDatabase {
    return new Proxy({} as AppDatabase, {
      get() {
        throw new Error("the database must not be reached")
      },
    })
  }

  test("runs the tick inside the EdgeR bundle and answers counts only", async () => {
    const f = await fixture()
    await queuedComment(f)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()

    const response = await handleTelegramCronRequest(
      request({ "x-edger-internal": "true" }),
      {
        db: f.db,
        ...EDGER_BUNDLE,
        env: testEnv(),
        fetchImpl: f.api.fetchImpl,
        now: () => T0,
      },
    )

    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    const text = await response.text()
    const body = JSON.parse(text) as Record<string, unknown>
    expect(body).toMatchObject({
      delivery: { outcome: "ran", succeeded: 1 },
      poll: { status: "empty" },
      status: "ran",
    })
    // No secret, chat, message or third-party text crosses the boundary.
    for (const forbidden of [
      BOT_TOKEN,
      AUTH_SECRET,
      String(CHAT_ID),
      "ping",
      "t.me",
      BOT_USERNAME,
    ]) {
      expect(text, forbidden).not.toContain(forbidden)
    }
  })

  test("refuses every call without the exact internal header, inside the bundle", async () => {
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
      const response = await handleTelegramCronRequest(request(headers), {
        db: forbiddenDb(),
        ...EDGER_BUNDLE,
        env: testEnv(),
      })
      expect(response.status).toBe(404)
    }
  })

  test("the header alone is not enough outside the EdgeR bundle", async () => {
    // Node/Docker: the build marker is absent, so the path answers like a
    // missing route even with a forged internal header and no proxy headers.
    const response = await handleTelegramCronRequest(
      request({ "x-edger-internal": "true" }),
      { db: forbiddenDb(), env: testEnv() },
    )
    expect(response.status).toBe(404)
  })

  test("inside the bundle a non-POST is a 405 after the guard", async () => {
    const response = await handleTelegramCronRequest(
      request({ "x-edger-internal": "true" }, "GET"),
      { db: forbiddenDb(), ...EDGER_BUNDLE, env: testEnv() },
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
  })

  test("an unconfigured instance answers off with no database read", async () => {
    const response = await handleTelegramCronRequest(
      request({ "x-edger-internal": "true" }),
      {
        db: forbiddenDb(),
        ...EDGER_BUNDLE,
        env: testEnv({ TELEGRAM_BOT_TOKEN: undefined }),
      },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).toBe('{"status":"off"}')
  })

  test("a tick failure answers 500 with the constant body", async () => {
    const response = await handleTelegramCronRequest(
      request({ "x-edger-internal": "true" }),
      {
        db: forbiddenDb(),
        ...EDGER_BUNDLE,
        env: testEnv(),
        fetchImpl: fakeApi().fetchImpl,
        now: () => T0,
      },
    )
    expect(response.status).toBe(500)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).toBe('{"status":"error"}')
  })
})

describe("startTelegramCron: the Node/Docker entry", () => {
  interface FakeTimer {
    cleared: boolean
    fire: () => void
    unref: () => void
    unrefed: boolean
  }

  function timerHarness() {
    const timers: FakeTimer[] = []
    return {
      clearIntervalFn: (timer: { unref?: () => void }) => {
        const fake = timers.find((candidate) => candidate === timer)
        if (fake === undefined) throw new Error("unknown timer cleared")
        fake.cleared = true
      },
      setIntervalFn: (fire: () => void, _ms: number): FakeTimer => {
        const timer: FakeTimer = {
          cleared: false,
          fire,
          unref: () => {
            timer.unrefed = true
          },
          unrefed: false,
        }
        timers.push(timer)
        return timer
      },
      timers,
    }
  }

  const readCount = (api: ReturnType<typeof fakeApi>) =>
    api.calls.filter((call) => call.method === "getUpdates").length

  test("ticks at start on the 15 s cadence, unrefs, coalesces overlaps and stops", async () => {
    const f = await fixture()
    await queuedComment(f)
    f.api.enqueueGetUpdates([])
    f.api.enqueueSendOk()
    const harness = timerHarness()
    let cadenceMs = 0
    let ticksStarted = 0

    const handle = startTelegramCron({
      clearIntervalFn: harness.clearIntervalFn,
      env: () => testEnv(),
      fetchImpl: f.api.fetchImpl,
      getDatabase: () => {
        ticksStarted += 1
        return f.db
      },
      setIntervalFn: (fire, ms) => {
        cadenceMs = ms
        return harness.setIntervalFn(fire, ms)
      },
    })

    let release: () => void = () => undefined
    try {
      expect(ticksStarted).toBe(1)
      expect(cadenceMs).toBe(15_000)
      expect(harness.timers).toHaveLength(1)
      const [timer] = harness.timers
      expect(timer.unrefed).toBe(true)
      await expect
        .poll(async () => (await deliveryRows(f.db))[0]?.status)
        .toBe("succeeded")
      expect(
        f.api.calls.filter((call) => call.method === "sendMessage"),
      ).toHaveLength(1)

      // Drive the next interval only after the preceding tick has finished
      // writing its gate. Keep the new poll open while testing overlap.
      f.api.enqueueGetUpdates([])
      f.api.blockUntil(
        new Promise<void>((resolve) => {
          release = resolve
        }),
      )
      const fireInterval = () => {
        timer.fire()
        return ticksStarted
      }
      await expect.poll(fireInterval).toBe(2)
      await expect.poll(() => readCount(f.api)).toBe(2)
      timer.fire()
      timer.fire()
      expect(ticksStarted).toBe(2)
      expect(readCount(f.api)).toBe(2)

      release()
      await expect.poll(fireInterval).toBe(3)
      await expect.poll(() => readCount(f.api)).toBe(3)
    } finally {
      release()
      handle.stop()
    }
    expect(harness.timers[0]?.cleared).toBe(true)
  })

  test("the timer runs nothing on an unconfigured instance", async () => {
    const f = await fixture()
    const harness = timerHarness()
    let dbTouched = 0
    const handle = startTelegramCron({
      clearIntervalFn: harness.clearIntervalFn,
      env: () => testEnv({ TELEGRAM_BOT_TOKEN: undefined }),
      fetchImpl: f.api.fetchImpl,
      getDatabase: () => {
        dbTouched += 1
        return f.db
      },
      setIntervalFn: harness.setIntervalFn,
    })
    await settle()
    expect(dbTouched).toBe(0)
    expect(f.api.calls).toEqual([])
    handle.stop()
  })
})
