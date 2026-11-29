import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createClient } from "@libsql/client"
import { eq, sql } from "drizzle-orm"
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql"
import { describe, expect, test } from "vitest"
import { webhookPendingCap } from "@/lib/webhook-fields"
import * as schema from "@/server/db/schema"
import { activityEvent, issue, webhookDelivery } from "@/server/db/schema"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import {
  applyMigrations,
  defaultMigrationsDir,
} from "../../../scripts/migrate-libsql"
import { createCycle, setIssueCycle } from "./cycle"
import {
  addComment,
  assignIssue,
  createIssue,
  updateIssueStatus,
} from "./issue"
import { createLabel, setIssueLabels } from "./label"
import { removeMember } from "./membership"
import { createProject } from "./project"
import { addIssueRelation } from "./relation"
import type { AppDatabase } from "./types"
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  setWebhookDisabled,
} from "./webhook"
import { decryptWebhookSecret } from "./webhook-secret"
import { parseAllowedWebhookHosts, validateWebhookUrl } from "./webhook-url"

const env = {
  BETTER_AUTH_SECRET: "test-auth-secret-0123456789abcdef0123",
  ENV: "production",
  WEBHOOK_ALLOWED_HOSTS: "hooks.example.com",
}
const url = "https://hooks.example.com/cinzel"

async function createLocalLibsqlDb() {
  const directory = mkdtempSync(join(tmpdir(), "cinzel-webhook-libsql-"))
  const client = createClient({ url: `file:${join(directory, "test.db")}` })
  const close = () => {
    client.close()
    rmSync(directory, { force: true, recursive: true })
  }
  try {
    await applyMigrations(client, defaultMigrationsDir())
    return { close, db: drizzleLibsql(client, { schema }) as AppDatabase }
  } catch (error) {
    close()
    throw error
  }
}

async function queued(db: AppDatabase) {
  return db
    .select({
      eventId: webhookDelivery.eventId,
      eventType: webhookDelivery.eventType,
      status: webhookDelivery.status,
      webhookId: webhookDelivery.webhookId,
      workspaceId: webhookDelivery.workspaceId,
    })
    .from(webhookDelivery)
}

async function setup(db: AppDatabase) {
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const created = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Webhook target",
  })
  return { issueId: created.id, member, owner }
}

describe("webhookFanOut through the real command paths", () => {
  for (const driver of ["memory", "libsql"] as const) {
    test(`queues the five public events from their commands (${driver})`, async () => {
      const local = driver === "libsql" ? await createLocalLibsqlDb() : null
      const db = local?.db ?? createMemoryDb()
      try {
        const { issueId, member, owner } = await setup(db)
        const { webhook } = await createWebhook(db, {
          actor: owner.actor,
          env,
          url,
        })
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: member.userId,
          issueId,
        })
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: null,
          issueId,
        })
        const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
        await setIssueLabels(db, {
          actor: owner.actor,
          issueId,
          labelIds: [bug.id],
        })
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId,
          status: "in_progress",
        })
        await addComment(db, { actor: owner.actor, body: "segredo", issueId })
        const rows = await queued(db)
        expect(rows.map((row) => row.eventType).sort()).toEqual(
          [
            "issue.assigned",
            "issue.commented",
            "issue.labels_changed",
            "issue.status_changed",
            "issue.unassigned",
          ].sort(),
        )
        expect(
          rows.every(
            (row) =>
              row.webhookId === webhook.id &&
              row.status === "pending" &&
              row.workspaceId === owner.workspaceId,
          ),
        ).toBe(true)
        // Each delivery names a real event of its own type.
        for (const row of rows) {
          const event = await db.query.activityEvent.findFirst({
            where: eq(activityEvent.id, row.eventId),
          })
          expect(event?.issueId).toBe(issueId)
        }
      } finally {
        local?.close()
      }
    })
  }

  test("createIssue with status and assignee queues both", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await createWebhook(db, { actor: owner.actor, env, url })
    await createIssue(db, {
      actor: owner.actor,
      assigneeUserId: owner.userId,
      status: "in_progress",
      teamId: owner.teamId,
      title: "Placed",
    })
    expect((await queued(db)).map((row) => row.eventType).sort()).toEqual([
      "issue.assigned",
      "issue.status_changed",
    ])
  })

  test("removeMember queues one issue.unassigned per handed-back issue", async () => {
    const db = createMemoryDb()
    const { issueId, member, owner } = await setup(db)
    const second = await createIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      teamId: owner.teamId,
      title: "Second",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId,
    })
    await createWebhook(db, {
      actor: owner.actor,
      env,
      eventTypes: ["issue.unassigned"],
      url,
    })
    await removeMember(db, { actor: owner.actor, userId: member.userId })
    const rows = await queued(db)
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.eventType === "issue.unassigned")).toBe(true)
    const issueIds = []
    for (const row of rows) {
      const event = await db.query.activityEvent.findFirst({
        where: eq(activityEvent.id, row.eventId),
      })
      issueIds.push(event?.issueId)
    }
    expect(issueIds.sort()).toEqual([issueId, second.id].sort())
  })

  test("setIssueCycle backlog→todo and a duplicate relation queue status changes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const backlog = await createIssue(db, {
      actor: owner.actor,
      status: "backlog",
      teamId: owner.teamId,
      title: "In backlog",
    })
    const original = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Original",
    })
    const copy = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Copy",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      teamId: owner.teamId,
    })
    await createWebhook(db, {
      actor: owner.actor,
      env,
      eventTypes: ["issue.status_changed"],
      url,
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: backlog.id,
    })
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: copy.id,
      relatedIssueId: original.id,
      type: "duplicate",
    })
    const rows = await queued(db)
    expect(rows).toHaveLength(2)
    const payloads = []
    for (const row of rows) {
      const event = await db.query.activityEvent.findFirst({
        where: eq(activityEvent.id, row.eventId),
      })
      payloads.push({ issueId: event?.issueId, payload: event?.payload })
    }
    expect(payloads).toContainEqual({
      issueId: backlog.id,
      payload: JSON.stringify({ from: "backlog", to: "todo" }),
    })
    expect(payloads).toContainEqual({
      issueId: copy.id,
      payload: JSON.stringify({ from: "todo", to: "canceled" }),
    })
  })

  test("project and event filters narrow the queue", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Alvo",
    })
    const inProject = await createIssue(db, {
      actor: owner.actor,
      projectId: project.id,
      teamId: owner.teamId,
      title: "In project",
    })
    const outside = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Outside",
    })
    const scoped = await createWebhook(db, {
      actor: owner.actor,
      env,
      projectId: project.id,
      url,
    })
    const commentsOnly = await createWebhook(db, {
      actor: owner.actor,
      env,
      eventTypes: ["issue.commented"],
      url,
    })
    for (const issueId of [inProject.id, outside.id]) {
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId,
        status: "done",
      })
      await addComment(db, { actor: owner.actor, body: "oi", issueId })
    }
    const rows = await queued(db)
    const byHook = (id: string) =>
      rows
        .filter((row) => row.webhookId === id)
        .map((row) => row.eventType)
        .sort()
    expect(byHook(scoped.webhook.id)).toEqual([
      "issue.commented",
      "issue.status_changed",
    ])
    expect(byHook(commentsOnly.webhook.id)).toEqual([
      "issue.commented",
      "issue.commented",
    ])
  })

  test("a disabled webhook gets nothing; re-enabled it gets new events only", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const { webhook } = await createWebhook(db, {
      actor: owner.actor,
      env,
      url,
    })
    await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: true,
      webhookId: webhook.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      status: "done",
    })
    expect(await queued(db)).toEqual([])
    await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: false,
      webhookId: webhook.id,
    })
    await addComment(db, { actor: owner.actor, body: "x", issueId })
    expect((await queued(db)).map((row) => row.eventType)).toEqual([
      "issue.commented",
    ])
  })

  test("another workspace's webhook never receives this workspace's events", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await createWebhook(db, { actor: other.actor, env, url })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      status: "done",
    })
    expect(await queued(db)).toEqual([])
  })

  test("the mutation commits with no webhook registered", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      status: "done",
    })
    await addComment(db, { actor: owner.actor, body: "ok", issueId })
    const row = await db.query.issue.findFirst({ where: eq(issue.id, issueId) })
    expect(row?.status).toBe("done")
    expect(await queued(db)).toEqual([])
  })

  for (const driver of ["memory", "libsql"] as const) {
    test(`one command that queues several events stops at the pending cap (${driver})`, async () => {
      const local = driver === "libsql" ? await createLocalLibsqlDb() : null
      const db = local?.db ?? createMemoryDb()
      try {
        const { issueId, member, owner } = await setup(db)
        await createIssue(db, {
          actor: owner.actor,
          assigneeUserId: member.userId,
          teamId: owner.teamId,
          title: "Second",
        })
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: member.userId,
          issueId,
        })
        const { webhook } = await createWebhook(db, {
          actor: owner.actor,
          env,
          url,
        })
        // One queued row to copy, then 999 pending in all: one row of room.
        await addComment(db, { actor: owner.actor, body: "seed", issueId })
        await seedPendingBacklog(db, {
          count: webhookPendingCap - 2,
          eventType: "issue.commented",
          webhookId: webhook.id,
          workspaceId: owner.workspaceId,
        })
        expect(await queued(db)).toHaveLength(webhookPendingCap - 1)
        // Two issue.unassigned events in one batch: only one fits.
        await removeMember(db, { actor: owner.actor, userId: member.userId })
        const rows = await queued(db)
        expect(rows).toHaveLength(webhookPendingCap)
        expect(
          rows.filter((row) => row.eventType === "issue.unassigned"),
        ).toHaveLength(1)
      } finally {
        local?.close()
      }
    })
  }

  test("a webhook at the pending cap gets no new row; its neighbor does", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const full = await createWebhook(db, { actor: owner.actor, env, url })
    const neighbor = await createWebhook(db, {
      actor: owner.actor,
      env,
      url: "https://hooks.example.com/neighbor",
    })
    await addComment(db, { actor: owner.actor, body: "one", issueId })
    // Both webhooks hold the comment; bring the first one to the cap
    // (DJA-612): the fan-out must skip it from here on.
    await seedPendingBacklog(db, {
      count: webhookPendingCap - 1,
      eventType: "issue.commented",
      webhookId: full.webhook.id,
      workspaceId: owner.workspaceId,
    })
    await addComment(db, { actor: owner.actor, body: "two", issueId })
    const rows = await queued(db)
    expect(
      rows.filter((row) => row.webhookId === full.webhook.id),
    ).toHaveLength(webhookPendingCap)
    // The new event reached the neighbor only.
    const lastEvent = (
      await db.all<{ id: string }>(
        sql`select id from activity_event order by rowid desc limit 1`,
      )
    )[0].id
    const newRows = rows.filter((row) => row.eventId === lastEvent)
    expect(newRows).toHaveLength(1)
    expect(newRows[0]?.webhookId).toBe(neighbor.webhook.id)
  })
})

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

describe("webhook management", () => {
  test("only owners and admins manage webhooks", async () => {
    const db = createMemoryDb()
    const { member, owner } = await setup(db)
    await expect(
      createWebhook(db, { actor: member.actor, env, url }),
    ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
    await expect(listWebhooks(db, member.actor)).rejects.toMatchObject({
      key: "errors.workspace.forbidden",
    })
    const admin = await seedMember(db, {
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const created = await createWebhook(db, { actor: admin.actor, env, url })
    expect(created.webhook.createdByUserId).toBe(admin.userId)
  })

  test("the disabled reason is manual, clears on enable, and keeps its first value", async () => {
    const db = createMemoryDb()
    const { owner } = await setup(db)
    const { webhook } = await createWebhook(db, {
      actor: owner.actor,
      env,
      url,
    })
    expect(webhook.disabledReason).toBeNull()
    const off = await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: true,
      webhookId: webhook.id,
    })
    // A manual disable records its reason (DJA-612).
    expect(off).toMatchObject({ disabledAt: expect.any(Date) })
    expect(off.disabledReason).toBe("manual")
    // The worker's backlog reason wins over a later manual disable: the
    // reason says who put the webhook out of service first.
    await db
      .update(schema.webhook)
      .set({ disabledReason: "backlog" })
      .where(eq(schema.webhook.id, webhook.id))
    const again = await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: true,
      webhookId: webhook.id,
    })
    expect(again.disabledReason).toBe("backlog")
    const listed = await listWebhooks(db, owner.actor)
    expect(listed).toHaveLength(1)
    expect(listed[0].disabledReason).toBe("backlog")
    const on = await setWebhookDisabled(db, {
      actor: owner.actor,
      disabled: false,
      webhookId: webhook.id,
    })
    expect(on.disabledAt).toBeNull()
    expect(on.disabledReason).toBeNull()
    expect((await listWebhooks(db, owner.actor))[0].disabledReason).toBeNull()
  })

  test("the secret is returned once and stored only as ciphertext", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const { secret, webhook } = await createWebhook(db, {
      actor: owner.actor,
      env,
      eventTypes: ["issue.status_changed", "issue.assigned"],
      url,
    })
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/)
    expect(webhook.eventTypes).toEqual([
      "issue.assigned",
      "issue.status_changed",
    ])
    const stored = await db.query.webhook.findFirst({
      where: eq(schema.webhook.id, webhook.id),
    })
    expect(stored?.secretCiphertext).toMatch(/^v1\./)
    expect(stored?.secretCiphertext).not.toContain(secret)
    expect(
      await decryptWebhookSecret({
        authSecret: env.BETTER_AUTH_SECRET,
        ciphertext: stored?.secretCiphertext ?? "",
        webhookId: webhook.id,
      }),
    ).toBe(secret)
    // Bound to its row: the same ciphertext under another id does not open.
    await expect(
      decryptWebhookSecret({
        authSecret: env.BETTER_AUTH_SECRET,
        ciphertext: stored?.secretCiphertext ?? "",
        webhookId: "another",
      }),
    ).rejects.toThrow("webhook secret unavailable")
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      status: "done",
    })
    const reads = JSON.stringify([
      await listWebhooks(db, owner.actor),
      await setWebhookDisabled(db, {
        actor: owner.actor,
        disabled: true,
        webhookId: webhook.id,
      }),
      await listWebhookDeliveries(db, {
        actor: owner.actor,
        webhookId: webhook.id,
      }),
    ])
    expect(reads).not.toContain(secret)
    expect(reads).not.toContain(stored?.secretCiphertext ?? "-")
    expect(reads).not.toContain("secret")
  })

  test("refuses invalid event filters, foreign projects and a full workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const foreign = await createProject(db, {
      actor: other.actor,
      name: "Alheio",
    })
    await expect(
      createWebhook(db, { actor: owner.actor, env, eventTypes: [], url }),
    ).rejects.toMatchObject({ key: "errors.webhook.eventTypesInvalid" })
    await expect(
      createWebhook(db, {
        actor: owner.actor,
        env,
        eventTypes: ["issue.created"],
        url,
      }),
    ).rejects.toMatchObject({ key: "errors.webhook.eventTypesInvalid" })
    await expect(
      createWebhook(db, {
        actor: owner.actor,
        env,
        projectId: foreign.id,
        url,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    for (let index = 0; index < 20; index += 1) {
      await createWebhook(db, { actor: owner.actor, env, url })
    }
    await expect(
      createWebhook(db, { actor: owner.actor, env, url }),
    ).rejects.toMatchObject({ key: "errors.webhook.tooMany" })
  })

  test("delete cascades deliveries and other workspaces cannot touch it", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const { webhook } = await createWebhook(db, {
      actor: owner.actor,
      env,
      url,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId,
      status: "done",
    })
    await expect(
      deleteWebhook(db, { actor: other.actor, webhookId: webhook.id }),
    ).rejects.toMatchObject({ key: "errors.webhook.notFound" })
    await expect(
      listWebhookDeliveries(db, { actor: other.actor, webhookId: webhook.id }),
    ).rejects.toMatchObject({ key: "errors.webhook.notFound" })
    await expect(
      setWebhookDisabled(db, {
        actor: other.actor,
        disabled: true,
        webhookId: webhook.id,
      }),
    ).rejects.toMatchObject({ key: "errors.webhook.notFound" })
    expect(await queued(db)).toHaveLength(1)
    await deleteWebhook(db, { actor: owner.actor, webhookId: webhook.id })
    expect(await queued(db)).toEqual([])
    expect(await listWebhooks(db, owner.actor)).toEqual([])
  })

  test("deliveries page newest first by cursor", async () => {
    const db = createMemoryDb()
    const { issueId, owner } = await setup(db)
    const { webhook } = await createWebhook(db, {
      actor: owner.actor,
      env,
      eventTypes: ["issue.commented"],
      url,
    })
    for (let minute = 0; minute < 3; minute += 1) {
      await addComment(db, {
        actor: owner.actor,
        body: `c${minute}`,
        issueId,
        now: new Date(Date.UTC(2026, 9, 17, 12, minute)),
      })
    }
    const first = await listWebhookDeliveries(db, {
      actor: owner.actor,
      limit: 2,
      webhookId: webhook.id,
    })
    expect(first.items).toHaveLength(2)
    expect(first.nextCursor).not.toBeNull()
    const second = await listWebhookDeliveries(db, {
      actor: owner.actor,
      before: first.nextCursor ?? undefined,
      limit: 2,
      webhookId: webhook.id,
    })
    expect(second.items).toHaveLength(1)
    expect(second.nextCursor).toBeNull()
    const ids = [...first.items, ...second.items].map((item) => item.id)
    expect(new Set(ids).size).toBe(3)

    // A page that ends exactly at the last delivery has no next cursor
    // (mutation captured: a cursor on every full page leads to an empty one).
    const exact = await listWebhookDeliveries(db, {
      actor: owner.actor,
      limit: 3,
      webhookId: webhook.id,
    })
    expect(exact.items.map((item) => item.id)).toEqual(ids)
    expect(exact.nextCursor).toBeNull()
  })
})

describe("validateWebhookUrl", () => {
  const prod = {
    ENV: "production",
    WEBHOOK_ALLOWED_HOSTS: "hooks.example.com,ci.example.com:8443,[::1]:9000",
  }

  test("outside local accepts any public host on 443, the allow-list ignored", () => {
    expect(validateWebhookUrl("https://HOOKS.example.com/a?b=1", prod)).toBe(
      "https://hooks.example.com/a?b=1",
    )
    // Port 443, explicit or not: the guard's default egress port. The
    // WHATWG `URL` drops the default port from the normalized `href`.
    expect(validateWebhookUrl("https://hooks.example.com:443/x", prod)).toBe(
      "https://hooks.example.com/x",
    )
    // Not in WEBHOOK_ALLOWED_HOSTS, yet public: allowed (DJA-612).
    expect(validateWebhookUrl("https://any-public.example.com/x", prod)).toBe(
      "https://any-public.example.com/x",
    )
    // A public IP literal.
    expect(validateWebhookUrl("https://93.184.216.34/x", prod)).toBe(
      "https://93.184.216.34/x",
    )
    // A public IPv6 literal (Cloudflare anycast), in the guard's table.
    expect(validateWebhookUrl("https://[2606:4700:4700::1111]/x", prod)).toBe(
      "https://[2606:4700:4700::1111]/x",
    )
    // The allow-list is ignored outside local, whatever it says.
    for (const hosts of [undefined, "", " , "]) {
      expect(
        validateWebhookUrl("https://hooks.example.com/x", {
          ENV: "production",
          WEBHOOK_ALLOWED_HOSTS: hosts,
        }),
      ).toBe("https://hooks.example.com/x")
    }
  })

  test.each([
    // The port must be 443, the manifest's default egress.ports (DJA-612).
    ["https://hooks.example.com:444/x", "errors.webhook.urlPortNotAllowed"],
    ["https://hooks.example.com:8443/x", "errors.webhook.urlPortNotAllowed"],
    [
      "https://[2606:4700:4700::1111]:8443/x",
      "errors.webhook.urlPortNotAllowed",
    ],
    // A host character the guard's parser refuses (DJA-612): `_` is not a
    // DNS name label character for the guard.
    ["https://foo_bar.example.com/x", "errors.webhook.urlHostInvalid"],
    // The guard's `inet_aton` numeric path: a single all-digit label is not
    // a name (WHATWG normalizes `127` to the loopback 0.0.0.127, refused
    // as internal; `1234` normalizes to 0.0.4.220, also loopback).
    ["https://127/x", "errors.webhook.urlInternalHost"],
    // Everything else, through the guard's exact tables (DJA-612).
    ["https://[4000::1]/x", "errors.webhook.urlInternalHost"], // outside 2000::/3
    ["https://[5f00::1]/x", "errors.webhook.urlInternalHost"], // RFC 9602 reserved
    ["https://[2001:0:102:304::1]/x", "errors.webhook.urlInternalHost"], // Teredo /32
    ["https://[2001:10::1]/x", "errors.webhook.urlInternalHost"], // reserved
    ["https://[3fff::1]/x", "errors.webhook.urlInternalHost"], // documentation
    ["https://[2620:4f:8000::1]/x", "errors.webhook.urlInternalHost"], // reserved
  ])("refuses %s outside local", (input, key) => {
    expect(() => validateWebhookUrl(input, prod)).toThrow(
      expect.objectContaining({ key }),
    )
  })

  test.each([
    ["http://hooks.example.com/x", "errors.webhook.urlInsecure"],
    ["ftp://hooks.example.com/x", "errors.webhook.urlInsecure"],
    ["https://user:pw@hooks.example.com/x", "errors.webhook.urlCredentials"],
    ["https://user@hooks.example.com/x", "errors.webhook.urlCredentials"],
    ["https://hooks.example.com/x#frag", "errors.webhook.urlFragment"],
    ["https://hooks.example.com/x#", "errors.webhook.urlFragment"],
    ["not a url", "errors.webhook.urlInvalid"],
    [
      `https://hooks.example.com/${"a".repeat(2050)}`,
      "errors.webhook.urlInvalid",
    ],
  ])("refuses %s", (input, key) => {
    expect(() => validateWebhookUrl(input, prod)).toThrow(
      expect.objectContaining({ key }),
    )
  })

  test.each([
    ["https://127.0.0.1"],
    ["https://0x7f000001"], // WHATWG normalizes to 127.0.0.1
    ["https://10.1.2.3"],
    ["https://172.16.0.1"],
    ["https://192.168.1.1"],
    ["https://169.254.169.254"],
    ["https://100.64.0.1"],
    ["https://0.0.0.0"],
    ["https://224.0.0.1"],
    ["https://255.255.255.255"],
    ["https://198.18.0.1"],
    ["https://192.0.2.1"],
    ["https://240.0.0.1"],
    ["https://[::1]"],
    ["https://[::]"],
    ["https://[fd00::1]"],
    ["https://[fe80::1]"],
    ["https://[ff02::1]"],
    ["https://[2001:db8::1]"],
    ["https://[2001:2::1]"],
    ["https://[::ffff:10.0.0.1]"], // IPv4-mapped in IPv6
    ["https://[::FFFF:169.254.169.254]"],
    ["https://localhost"],
    ["https://a.localhost"],
    ["https://sqld"],
    ["https://cinzel.edger.svc"],
    ["https://x.cluster.local"],
    ["https://metadata.google.internal"],
    ["https://METADATA.GOOGLE.INTERNAL."], // case + trailing dot
  ])(
    "refuses the internal destination %s with errors.webhook.urlInternalHost",
    (input) => {
      expect(() => validateWebhookUrl(input, prod)).toThrow(
        expect.objectContaining({ key: "errors.webhook.urlInternalHost" }),
      )
    },
  )

  test("ENV=local keeps the allow-list policy, the loopback hosts and any port", () => {
    const local = { ENV: "local", WEBHOOK_ALLOWED_HOSTS: undefined }
    expect(validateWebhookUrl("http://localhost:4000/hook", local)).toBe(
      "http://localhost:4000/hook",
    )
    expect(validateWebhookUrl("http://127.0.0.1/hook", local)).toBe(
      "http://127.0.0.1/hook",
    )
    // Local: any port is accepted (DJA-612), so :8443 goes through the
    // allow-list path, not the production 443 rule.
    expect(validateWebhookUrl("http://127.0.0.1:8443/hook", local)).toBe(
      "http://127.0.0.1:8443/hook",
    )
    expect(() => validateWebhookUrl("http://example.com/hook", local)).toThrow(
      expect.objectContaining({ key: "errors.webhook.urlHostNotAllowed" }),
    )
  })

  test("port rules: a bare host allows any port, host:port only that port", () => {
    expect(
      parseAllowedWebhookHosts(
        "A.example.com, b.example.com:443 ,bad host,c:99999",
      ),
    ).toEqual([
      { host: "a.example.com", port: null },
      { host: "b.example.com", port: "443" },
    ])
    const only443 = {
      ENV: "local",
      WEBHOOK_ALLOWED_HOSTS: "b.example.com:443",
    }
    expect(validateWebhookUrl("https://b.example.com/x", only443)).toBe(
      "https://b.example.com/x",
    )
    expect(() =>
      validateWebhookUrl("https://b.example.com:8443/x", only443),
    ).toThrow(
      expect.objectContaining({ key: "errors.webhook.urlHostNotAllowed" }),
    )
  })
})
