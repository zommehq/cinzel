import { createMcpHandler } from "@modelcontextprotocol/server"
import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { issueEstimateMax, issueLabelsMax } from "@/lib/issue-fields"
import type { ApiScope } from "@/server/api-scopes"
import { listActivity, listComments } from "@/server/commands/issue"
import { createMilestone } from "@/server/commands/milestone"
import { createProject } from "@/server/commands/project"
import {
  activityEvent,
  comment,
  issueLabel,
  issue as issueTable,
  notification,
  user,
} from "@/server/db/schema"
import type { McpToolContext } from "@/server/mcp/types"
import { createCinzelMcpServer } from "@/server/mcp-server"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { type McpActor, runTool, toolNamesForActor } from "../../mcp-tools"
import { ISSUE_TOOLS } from "./issues"

async function seedAgent(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const seeded = await seedOwner(db)
  const actor: McpActor = {
    ...seeded.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return {
    actor,
    db,
    teamId: seeded.teamId,
    workspaceId: seeded.workspaceId,
  }
}

function byId(id: string) {
  const item = ISSUE_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

/** Minimal actor for scope-gate assertions (no database needed). */
function bareActor(scopes: ApiScope[]): McpActor {
  return {
    credentialId: "key_1",
    email: "agent@cinzel.local",
    kind: "ai_agent",
    role: "member",
    scopes,
    userId: "00000000-0000-4000-8000-000000000001",
    workspaceId: "00000000-0000-4000-8000-000000000002",
  }
}

describe("create_issue with placement fields", () => {
  test("creates a fully placed issue in one call and notifies the assignee", async () => {
    const { actor, db, teamId, workspaceId } = await seedAgent(["issues:write"])
    const assignee = await seedMember(db, { role: "member", workspaceId })
    const project = await createProject(db, { actor, name: "Alpha" })
    const result = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          assigneeUserId: assignee.userId,
          dueDate: "2026-10-10",
          estimate: 5,
          projectId: project.id,
          teamId,
          title: "Placed through MCP",
        },
      ),
    )
    // Same result shape as before: { id, key, number }.
    expect(result).toMatchObject({ key: "PLA-1", number: 1 })
    const row = (
      await db.select().from(issueTable).where(eq(issueTable.id, result.id))
    )[0]
    expect(row).toMatchObject({
      assigneeUserId: assignee.userId,
      cycleId: null,
      dueDate: "2026-10-10",
      estimate: 5,
      milestoneId: null,
      projectId: project.id,
      status: "todo",
    })
    // The same events the separate commands would write, by the agent.
    const trail = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.issueId, result.id))
    expect(trail.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.project_changed",
      "issue.assigned",
    ])
    expect(trail.every((row) => row.actorKind === "ai_agent")).toBe(true)
    expect(
      await db
        .select()
        .from(issueLabel)
        .where(eq(issueLabel.issueId, result.id)),
    ).toEqual([])
    expect(
      await db.query.notification.findMany({
        where: eq(notification.userId, assignee.userId),
      }),
    ).toHaveLength(2)
  })

  test("accepts milestone and mirrors the command refusals", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const project = await createProject(db, { actor, name: "Alpha" })
    const m1 = await createMilestone(db, {
      actor,
      name: "M1",
      projectId: project.id,
    })
    const ok = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          milestoneId: m1.id,
          projectId: project.id,
          teamId,
          title: "Milestone issue",
        },
      ),
    )
    const row = (
      await db.select().from(issueTable).where(eq(issueTable.id, ok.id))
    )[0]
    expect(row).toMatchObject({ milestoneId: m1.id, projectId: project.id })
    // Milestone without project: the command's own key.
    const refused = await runTool(
      byId("create_issue"),
      { actor, db },
      {
        milestoneId: m1.id,
        teamId,
        title: "No project",
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({
      key: "errors.milestone.projectRequired",
    })
    // Invalid status: refused by the schema, not the command.
    expect(
      byId("create_issue").input.safeParse({
        teamId,
        title: "X",
        status: "wip",
      }).success,
    ).toBe(false)
    // Unknown field: the schema is strict.
    expect(
      byId("create_issue").input.safeParse({
        teamId,
        title: "X",
        sprintId: "s",
      }).success,
    ).toBe(false)
  })

  test("schema limits are equal to the single-field tools'", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const input = byId("create_issue").input
    // estimate: whole number 0..issueEstimateMax, as update_issue_estimate.
    expect(
      input.safeParse({ teamId, title: "X", estimate: issueEstimateMax })
        .success,
    ).toBe(true)
    expect(
      input.safeParse({ teamId, title: "X", estimate: issueEstimateMax + 1 })
        .success,
    ).toBe(false)
    expect(input.safeParse({ teamId, title: "X", estimate: 2.5 }).success).toBe(
      false,
    )
    // dueDate: a real calendar date, as update_issue_due_date.
    expect(
      input.safeParse({ teamId, title: "X", dueDate: "2026-10-10" }).success,
    ).toBe(true)
    expect(
      input.safeParse({ teamId, title: "X", dueDate: "2026-02-30" }).success,
    ).toBe(false)
    // labelIds: the same distinct cap as set_issue_labels.
    const over = Array.from(
      { length: issueLabelsMax + 1 },
      (_, index) => `id-${index}`,
    )
    expect(
      input.safeParse({ teamId, title: "X", labelIds: over }).success,
    ).toBe(false)
    const within = Array.from(
      { length: issueLabelsMax },
      (_, index) => `id-${index}`,
    )
    expect(
      input.safeParse({ teamId, title: "X", labelIds: within }).success,
    ).toBe(true)
    // Ids need at least one character, like the single-field tools.
    for (const field of [
      "projectId",
      "milestoneId",
      "cycleId",
      "parentId",
      "assigneeUserId",
    ]) {
      expect(input.safeParse({ teamId, title: "X", [field]: "" }).success).toBe(
        false,
      )
    }
    // The command still validates a label that does not exist.
    const refused = await runTool(
      byId("create_issue"),
      { actor, db },
      {
        labelIds: ["does-not-exist"],
        teamId,
        title: "Ghost label",
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toMatchObject({ key: "errors.label.notFound" })
  })

  test("a key without issues:write never sees the tool", () => {
    expect(toolNamesForActor(bareActor(["issues:read"]))).not.toContain(
      "create_issue",
    )
  })
})

describe("trash/archive lifecycle tools", () => {
  test("delete_issue and restore_issue move the row, idempotent on the second call", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: "Via MCP trash",
        },
      ),
    )
    const first = parseText(
      await runTool(
        byId("delete_issue"),
        { actor, db },
        {
          issueId: created.id,
        },
      ),
    )
    expect(first).toMatchObject({ id: created.id })
    const trashed = (
      await db.select().from(issueTable).where(eq(issueTable.id, created.id))
    )[0]
    expect(trashed.deletedAt).toBeInstanceOf(Date)
    // One event, and the default list no longer shows it.
    const [deletedEvent] = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.deleted"))
    expect(deletedEvent).toBeDefined()
    const list = parseText(
      await runTool(byId("list_issues"), { actor, db }, {}),
    )
    expect(list.items.map((row: { id: string }) => row.id)).toEqual([])
    const trash = parseText(
      await runTool(byId("list_issues"), { actor, db }, { deleted: true }),
    )
    expect(trash.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])
    // Double call: a no-op, still one event.
    const second = parseText(
      await runTool(
        byId("delete_issue"),
        { actor, db },
        {
          issueId: created.id,
        },
      ),
    )
    expect(second).toMatchObject({ id: created.id })
    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.deleted"))
    expect(events).toHaveLength(1)
    const restored = parseText(
      await runTool(
        byId("restore_issue"),
        { actor, db },
        {
          issueId: created.id,
        },
      ),
    )
    expect(restored).toMatchObject({ id: created.id })
    const row = (
      await db.select().from(issueTable).where(eq(issueTable.id, created.id))
    )[0]
    expect(row.deletedAt).toBeNull()
    expect(row.deletedByUserId).toBeNull()
  })

  test("archive_issue and unarchive_issue hide the row by default", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: "Via MCP archive",
        },
      ),
    )
    await runTool(
      byId("archive_issue"),
      { actor, db },
      {
        issueId: created.id,
      },
    )
    expect(
      parseText(await runTool(byId("list_issues"), { actor, db }, {})).items,
    ).toEqual([])
    const withArchived = parseText(
      await runTool(byId("list_issues"), { actor, db }, { archived: true }),
    )
    expect(withArchived.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])
    // Idempotent: no second event.
    await runTool(
      byId("archive_issue"),
      { actor, db },
      {
        issueId: created.id,
      },
    )
    const archivedEvents = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.archived"))
    expect(archivedEvents).toHaveLength(1)
    await runTool(
      byId("unarchive_issue"),
      { actor, db },
      {
        issueId: created.id,
      },
    )
    const row = (
      await db.select().from(issueTable).where(eq(issueTable.id, created.id))
    )[0]
    expect(row.archivedAt).toBeNull()
    const visible = parseText(
      await runTool(byId("list_issues"), { actor, db }, {}),
    )
    expect(visible.items.map((row: { id: string }) => row.id)).toEqual([
      created.id,
    ])
  })

  test("get_issue exposes archivedAt and deletedAt", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: "Lifecycle fields",
        },
      ),
    )
    const detail = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: created.id }),
    )
    expect(detail.issue.archivedAt).toBeNull()
    expect(detail.issue.deletedAt).toBeNull()
    await runTool(byId("delete_issue"), { actor, db }, { issueId: created.id })
    const trashed = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: created.id }),
    )
    expect(trashed.issue.deletedAt).not.toBeNull()
    expect(trashed.issue.deletedByUserId).toBe(actor.userId)
  })

  test("the lifecycle tools require issues:write", () => {
    for (const id of [
      "delete_issue",
      "restore_issue",
      "archive_issue",
      "unarchive_issue",
    ]) {
      expect(toolNamesForActor(bareActor(["issues:read"]))).not.toContain(id)
      expect(toolNamesForActor(bareActor(["issues:write"]))).toContain(id)
    }
  })
})

describe("card url field", () => {
  const base = "https://cinzel.example"
  const slug = "ws-slug"

  test("create_issue, get_issue and list_issues return <base>/<slug>/issues/<id> with a base and a slug in the context", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { teamId, title: "Card with url" },
      ),
    )
    expect(created.id).toBeTruthy()
    expect(created.url).toBe(`${base}/${slug}/issues/${created.id}`)
    const detail = parseText(
      await runTool(
        byId("get_issue"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        { issueId: created.id },
      ),
    )
    expect(detail.issue.url).toBe(`${base}/${slug}/issues/${created.id}`)
    const list = parseText(
      await runTool(
        byId("list_issues"),
        { actor, appUrl: base, db, workspaceSlug: slug },
        {},
      ),
    )
    expect(list.items).toHaveLength(1)
    expect(list.items[0].url).toBe(`${base}/${slug}/issues/${created.id}`)
  })

  test("without appUrl the url field stays out of the payload", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        {
          teamId,
          title: "Card without base",
        },
      ),
    )
    expect("url" in created).toBe(false)
    const detail = parseText(
      await runTool(byId("get_issue"), { actor, db }, { issueId: created.id }),
    )
    expect("url" in detail.issue).toBe(false)
    const list = parseText(
      await runTool(byId("list_issues"), { actor, db }, {}),
    )
    expect(list.items).toHaveLength(1)
    expect("url" in list.items[0]).toBe(false)
  })

  test("a base with a trailing slash does not emit //", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, appUrl: `${base}/`, db, workspaceSlug: slug },
        { teamId, title: "Trailing slash base" },
      ),
    )
    expect(created.url).toBe(`${base}/${slug}/issues/${created.id}`)
    expect(created.url).not.toContain(`${base}//`)
  })

  test("without a workspace slug the url field stays out of the payload", async () => {
    const { actor, db, teamId } = await seedAgent(["issues:write"])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, appUrl: base, db },
        { teamId, title: "Card without slug" },
      ),
    )
    expect("url" in created).toBe(false)
  })
})

test("DJA-530 get_issue returns descriptionHash and stale update is a CONFLICT", async () => {
  const { actor, db, teamId } = await seedAgent(["issues:read", "issues:write"])
  const ctx = { actor, db }
  const created = parseText(
    await runTool(byId("create_issue"), ctx, {
      description: "base",
      teamId,
      title: "Hash issue",
    }),
  )
  const first = parseText(
    await runTool(byId("get_issue"), ctx, {
      include: [],
      issueId: created.id,
    }),
  )
  expect(first.issue.descriptionHash).toMatch(/^[0-9a-f]{64}$/)
  await runTool(byId("update_issue_content"), ctx, {
    description: "newer",
    issueId: created.id,
  })
  const stale = await runTool(byId("update_issue_content"), ctx, {
    description: "stale",
    expectedDescriptionHash: first.issue.descriptionHash,
    issueId: created.id,
  })
  expect(stale.isError).toBe(true)
  expect(stale.structuredContent).toEqual({
    code: "CONFLICT",
    key: "errors.common.staleContent",
  })
})

describe("DJA-455: leitura paginada de comentários e atividade", () => {
  async function historyCall(
    ctx: McpToolContext,
    input: unknown,
    name = "get_issue",
  ) {
    const handler = createMcpHandler(() =>
      createCinzelMcpServer(ctx.actor, ctx.db, undefined, ctx),
    )
    const response = await handler.fetch(
      new Request("http://localhost/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/call",
          params: { arguments: input, name },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    const line = text.split("\n").find((row) => row.startsWith("data:"))
    return JSON.parse(line ? line.slice(5).trim() : text).result
  }

  async function historyFixture() {
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const seeded = await seedOwner(db)
    const actor: McpActor = {
      ...seeded.actor,
      credentialId: "history-key",
      kind: "ai_agent",
      scopes: ["issues:read", "issues:write"],
    }
    const ctx = {
      actor,
      appUrl: "https://cinzel.example",
      db,
      workspaceSlug: "history",
    }
    const created = parseText(
      await runTool(byId("create_issue"), ctx, {
        teamId: seeded.teamId,
        title: "History",
      }),
    )
    await db
      .update(user)
      .set({ kind: "agent" })
      .where(eq(user.id, actor.userId))
    const ids = Array.from(
      { length: 28 },
      (_, index) => `history-${String(index).padStart(2, "0")}`,
    )
    // Reverse insertion deliberately separates id order from activity rowid order.
    for (const id of [...ids].reverse()) {
      const createdAt = new Date(
        id < "history-14" ? "2090-01-01" : "2090-01-02",
      )
      await db.insert(comment).values({
        authorUserId: actor.userId,
        body: id,
        createdAt,
        id,
        issueId: created.id,
        workspaceId: actor.workspaceId,
      })
      await db.insert(activityEvent).values({
        actorUserId: actor.userId,
        createdAt,
        id: `event-${id}`,
        issueId: created.id,
        payload: JSON.stringify({ from: "todo", to: "done", secret: "hidden" }),
        targetId: created.id,
        targetType: "issue",
        type: "issue.status_changed",
        workspaceId: actor.workspaceId,
      })
    }
    await db.insert(activityEvent).values({
      createdAt: new Date("2091-01-01"),
      id: "hidden-mention",
      issueId: created.id,
      payload: "{}",
      targetId: created.id,
      targetType: "issue",
      type: "issue.mentioned",
      workspaceId: actor.workspaceId,
    })
    return { ctx, ids, issueId: created.id, queries }
  }

  test("padrão traz os 20 mais novos, totais, cursores e mantém os leitores atuais", async () => {
    const { ctx, ids, issueId, queries } = await historyFixture()
    queries.length = 0
    const data = parseText(await runTool(byId("get_issue"), ctx, { issueId }))
    expect(data.comments.map((row: { id: string }) => row.id)).toEqual([
      ...ids.slice(0, 6).reverse(),
      ...ids.slice(14).reverse(),
    ])
    expect(data).toMatchObject({ commentsTotal: 28, activityTotal: 29 })
    expect(typeof data.nextCommentsCursor).toBe("string")
    expect(typeof data.nextActivityCursor).toBe("string")
    expect(data.activity.map((row: { id: string }) => row.id)).toEqual(
      [...ids.slice(0, 6).reverse(), ...ids.slice(14).reverse()].map(
        (id) => `event-${id}`,
      ),
    )
    expect(
      data.activity.every(
        (row: { payload: string }) => !row.payload.includes("secret"),
      ),
    ).toBe(true)
    const historyReads = queries.filter(
      (query) =>
        query.includes('"comment"."body"') ||
        query.includes('"activity_event"."payload"'),
    )
    expect(historyReads).toHaveLength(2)
    expect(historyReads.every((query) => /limit \?/.test(query))).toBe(true)
    expect(
      await listComments(ctx.db, { actor: ctx.actor, issueId }),
    ).toHaveLength(28)
    expect(
      await listActivity(ctx.db, { actor: ctx.actor, issueId }),
    ).toHaveLength(29)
  })

  test("cursores percorrem empates sem repetir ou perder antigos após uma inserção", async () => {
    const { ctx, ids, issueId } = await historyFixture()
    const originalComments = await listComments(ctx.db, {
      actor: ctx.actor,
      issueId,
    })
    const originalEvents = await listActivity(ctx.db, {
      actor: ctx.actor,
      issueId,
    })
    let commentsCursor: string | undefined
    let activityCursor: string | undefined
    const comments: string[] = []
    const events: string[] = []
    let pages = 0
    do {
      const data = parseText(
        await runTool(byId("get_issue"), ctx, {
          activityCursor,
          activityLimit: 5,
          commentsCursor,
          commentsLimit: 5,
          issueId,
          include: [
            ...(pages === 0 || commentsCursor ? ["comments"] : []),
            ...(pages === 0 || activityCursor ? ["activity"] : []),
          ],
        }),
      )
      if (data.comments) {
        const expected = originalComments
          .slice(Math.max(0, 28 - (pages + 1) * 5), 28 - pages * 5)
          .map((row) => row.id)
        expect(data.comments.map((row: { id: string }) => row.id)).toEqual(
          expected,
        )
        comments.push(...data.comments.map((row: { id: string }) => row.id))
      }
      if (data.activity)
        events.push(...data.activity.map((row: { id: string }) => row.id))
      commentsCursor = data.nextCommentsCursor ?? undefined
      activityCursor = data.nextActivityCursor ?? undefined
      if (pages === 0) {
        await ctx.db.insert(comment).values({
          authorUserId: ctx.actor.userId,
          body: "new arrival",
          createdAt: new Date("2092-01-01"),
          id: "new-arrival",
          issueId,
          workspaceId: ctx.actor.workspaceId,
        })
        await ctx.db.insert(activityEvent).values({
          createdAt: new Date("2092-01-01"),
          id: "new-event",
          issueId,
          payload: "{}",
          targetId: issueId,
          targetType: "issue",
          type: "issue.created",
          workspaceId: ctx.actor.workspaceId,
        })
      }
      pages++
      expect(pages).toBeLessThan(10)
    } while (commentsCursor || activityCursor)
    expect([...comments].sort()).toEqual(ids)
    expect(new Set(comments).size).toBe(28)
    expect([...events].sort()).toEqual(
      originalEvents.map((row) => row.id).sort(),
    )
    expect(new Set(events).size).toBe(events.length)
    expect(
      events.filter((id) => id.startsWith("event-history-")).sort(),
    ).toEqual(ids.map((id) => `event-${id}`))
  })

  test("include omite listas, totais, cursores e consultas não pedidos", async () => {
    const { ctx, issueId, queries } = await historyFixture()
    for (const include of [[], ["comments"], ["activity"]]) {
      queries.length = 0
      const data = parseText(
        await runTool(byId("get_issue"), ctx, { include, issueId }),
      )
      for (const name of ["comments", "activity"]) {
        const included = include.includes(name)
        expect(Object.hasOwn(data, name)).toBe(included)
        expect(Object.hasOwn(data, `${name}Total`)).toBe(included)
        expect(
          Object.hasOwn(
            data,
            name === "comments" ? "nextCommentsCursor" : "nextActivityCursor",
          ),
        ).toBe(included)
      }
      if (!include.includes("activity"))
        expect(
          queries.some((query) => query.includes('from "activity_event"')),
        ).toBe(false)
      if (!include.includes("comments"))
        expect(
          queries.some((query) => query.includes('"comment"."body"')),
        ).toBe(false)
    }
  })

  test("limites e cursores malformados, trocados ou de outra issue são recusados", async () => {
    const { ctx, issueId } = await historyFixture()
    for (const field of ["commentsLimit", "activityLimit"]) {
      for (const value of [0, 101, 1.5, "5"]) {
        const result = await historyCall(ctx, { [field]: value, issueId })
        expect(result.isError).toBe(true)
        expect(result.content[0].text).toContain(field)
      }
    }
    const page = parseText(await runTool(byId("get_issue"), ctx, { issueId }))
    for (const [field, value] of [
      ["commentsCursor", "bad"],
      ["activityCursor", "%%%"],
      ["commentsCursor", page.nextActivityCursor],
      ["activityCursor", page.nextCommentsCursor],
      [
        "commentsCursor",
        Buffer.from(JSON.stringify({ createdAt: "bad", id: "x" })).toString(
          "base64url",
        ),
      ],
    ]) {
      const result = await historyCall(ctx, { [field]: value, issueId })
      expect(result.isError).toBe(true)
      expect(parseText(result)).toMatchObject({
        code: "VALIDATION",
        key: "errors.issue.historyCursorInvalid",
      })
    }
    const other = parseText(
      await runTool(byId("create_issue"), ctx, {
        teamId: (await ctx.db.query.team.findFirst())?.id,
        title: "Other",
      }),
    )
    const wrongIssue = await runTool(byId("get_issue"), ctx, {
      commentsCursor: page.nextCommentsCursor,
      issueId: other.id,
    })
    expect(parseText(wrongIssue)).toMatchObject({
      code: "VALIDATION",
      key: "errors.issue.historyCursorInvalid",
    })
    for (const limit of [1, 28, 100]) {
      const result = await runTool(byId("get_issue"), ctx, {
        activityLimit: limit,
        commentsLimit: limit,
        issueId,
      })
      expect(result.isError).toBeUndefined()
      const data = parseText(result)
      expect(data.comments).toHaveLength(Math.min(28, limit))
      if (limit >= 28) expect(data.nextCommentsCursor).toBeNull()
      if (limit === 100) expect(data.nextActivityCursor).toBeNull()
    }
  })

  test("histórico vazio termina e cursores hostis são erros de validação", async () => {
    const { actor, db, teamId } = await seedAgent([
      "issues:read",
      "issues:write",
    ])
    const created = parseText(
      await runTool(
        byId("create_issue"),
        { actor, db },
        { teamId, title: "Empty" },
      ),
    )
    const ctx = { actor, db }
    const page = parseText(await historyCall(ctx, { issueId: created.id }))
    expect(page).toMatchObject({
      comments: [],
      commentsTotal: 0,
      nextCommentsCursor: null,
      activityTotal: 1,
      nextActivityCursor: null,
    })
    for (const value of [
      "",
      "a".repeat(2049),
      "AA=",
      "💥",
      ...[null, [], {}].map((value) =>
        btoa(encodeURIComponent(JSON.stringify(value)))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/=+$/, ""),
      ),
      ...[
        { createdAt: 1e20 },
        { createdAt: 1.5 },
        { id: "" },
        { workspaceId: "foreign" },
        { list: "activity" },
      ].map((change) =>
        btoa(
          encodeURIComponent(
            JSON.stringify({
              createdAt: 0,
              id: "id",
              issueId: created.id,
              list: "comments",
              workspaceId: actor.workspaceId,
              ...change,
            }),
          ),
        )
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replace(/=+$/, ""),
      ),
    ]) {
      const result = await historyCall(ctx, {
        commentsCursor: value,
        issueId: created.id,
      })
      expect(result.isError).toBe(true)
      expect(parseText(result)).toMatchObject({
        code: "VALIDATION",
        key: "errors.issue.historyCursorInvalid",
      })
    }
  })

  test("revisão: empates preservam a ordem legada dentro e entre páginas", async () => {
    const { ctx, issueId } = await historyFixture()
    for (const id of ["tie-c", "tie-b", "tie-a"]) {
      const createdAt = new Date("2093-01-01")
      await ctx.db.insert(comment).values({
        authorUserId: ctx.actor.userId,
        body: id,
        createdAt,
        id,
        issueId,
        workspaceId: ctx.actor.workspaceId,
      })
      await ctx.db.insert(activityEvent).values({
        actorUserId: ctx.actor.userId,
        createdAt,
        id: `event-${id}`,
        issueId,
        payload: "{}",
        targetId: issueId,
        targetType: "issue",
        type: "issue.created",
        workspaceId: ctx.actor.workspaceId,
      })
    }
    const comments = await listComments(ctx.db, { actor: ctx.actor, issueId })
    const activity = await listActivity(ctx.db, { actor: ctx.actor, issueId })
    expect(comments.slice(-3).map((row) => row.id)).toEqual([
      "tie-c",
      "tie-b",
      "tie-a",
    ])
    expect(activity.slice(-3).map((row) => row.id)).toEqual([
      "event-tie-c",
      "event-tie-b",
      "event-tie-a",
    ])
    const first = parseText(
      await historyCall(ctx, { activityLimit: 3, commentsLimit: 3, issueId }),
    )
    expect(first.comments.map((row: { id: string }) => row.id)).toEqual(
      comments.slice(-3).map((row) => row.id),
    )
    expect(first.activity.map((row: { id: string }) => row.id)).toEqual(
      activity.slice(-3).map((row) => row.id),
    )
    for (const [list, original] of [
      ["comments", comments],
      ["activity", activity],
    ] as const) {
      let cursor: string | null = null
      const seen: string[] = []
      do {
        const page = parseText(
          await historyCall(ctx, {
            include: [list],
            issueId,
            ...(list === "comments"
              ? { commentsCursor: cursor ?? undefined, commentsLimit: 2 }
              : { activityCursor: cursor ?? undefined, activityLimit: 2 }),
          }),
        )
        const items: Array<{ id: string }> = page[list]
        expect(items.map((row) => row.id)).toEqual(
          original
            .slice(
              Math.max(0, original.length - seen.length - 2),
              original.length - seen.length,
            )
            .map((row) => row.id),
        )
        seen.push(...items.map((row) => row.id).reverse())
        cursor =
          list === "comments"
            ? page.nextCommentsCursor
            : page.nextActivityCursor
        expect(seen.length).toBeLessThanOrEqual(original.length)
      } while (cursor !== null)
      expect(seen).toEqual(original.map((row) => row.id).reverse())
    }
  })

  test("revisão: âncoras devem existir na mesma lista, issue e workspace", async () => {
    const { ctx, issueId } = await historyFixture()
    const page = parseText(
      await historyCall(ctx, { activityLimit: 5, commentsLimit: 5, issueId }),
    )
    const otherWorkspace = await seedOwner(ctx.db)
    const sameIssue = parseText(
      await runTool(byId("create_issue"), ctx, {
        teamId: (await ctx.db.query.team.findFirst())?.id,
        title: "Same workspace",
      }),
    )
    const foreignCtx = {
      ...ctx,
      actor: { ...ctx.actor, ...otherWorkspace.actor },
    }
    const foreignIssue = parseText(
      await runTool(byId("create_issue"), foreignCtx, {
        teamId: otherWorkspace.teamId,
        title: "Foreign",
      }),
    )
    for (const [prefix, targetId, actor] of [
      ["same", sameIssue.id, ctx.actor],
      ["foreign", foreignIssue.id, foreignCtx.actor],
    ] as const) {
      await ctx.db.insert(comment).values({
        authorUserId: actor.userId,
        body: prefix,
        createdAt: new Date("2090-01-01"),
        id: `${prefix}-comment`,
        issueId: targetId,
        workspaceId: actor.workspaceId,
      })
      await ctx.db.insert(activityEvent).values({
        actorUserId: actor.userId,
        createdAt: new Date("2090-01-01"),
        id: `${prefix}-event`,
        issueId: targetId,
        payload: "{}",
        targetId,
        targetType: "issue",
        type: "issue.created",
        workspaceId: actor.workspaceId,
      })
    }
    const recode = (cursor: string, id: string) => {
      const data = JSON.parse(
        decodeURIComponent(
          atob(cursor.replaceAll("-", "+").replaceAll("_", "/")),
        ),
      )
      return btoa(encodeURIComponent(JSON.stringify({ ...data, id })))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "")
    }
    for (const [field, cursor, invalidIds] of [
      [
        "commentsCursor",
        page.nextCommentsCursor,
        [
          "foreign-comment",
          "same-comment",
          "missing-comment",
          "event-history-27",
        ],
      ],
      [
        "activityCursor",
        page.nextActivityCursor,
        [
          "foreign-event",
          "same-event",
          "missing-event",
          "history-27",
          "hidden-mention",
        ],
      ],
    ] as const) {
      // Control: the actual emitted anchor still resolves.
      expect(
        (await historyCall(ctx, { [field]: cursor, issueId })).isError,
      ).toBeUndefined()
      for (const id of invalidIds) {
        const result = await historyCall(ctx, {
          [field]: recode(cursor, id),
          issueId,
        })
        expect(result.isError, `${field}: ${id}`).toBe(true)
        expect(parseText(result)).toMatchObject({
          code: "VALIDATION",
          key: "errors.issue.historyCursorInvalid",
        })
      }
    }
    const anchor = JSON.parse(
      decodeURIComponent(
        atob(page.nextCommentsCursor.replaceAll("-", "+").replaceAll("_", "/")),
      ),
    )
    await runTool(byId("delete_comment"), ctx, { commentId: anchor.id })
    const afterDelete = await historyCall(ctx, {
      commentsCursor: page.nextCommentsCursor,
      include: ["comments"],
      issueId,
    })
    expect(afterDelete.isError).toBeUndefined()
    expect(parseText(afterDelete).commentsTotal).toBe(28)
  })

  test("get_comment preserva formato e autorização; tombstone só aparece na lista", async () => {
    const { ctx, issueId } = await historyFixture()
    const commentId = "history-27"
    const page = parseText(await runTool(byId("get_issue"), ctx, { issueId }))
    const item = page.comments.find(
      (row: { id: string }) => row.id === commentId,
    )
    expect(item.authorKind).toBe("agent")
    const result = await historyCall(ctx, { commentId }, "get_comment")
    expect(result.isError).toBeUndefined()
    expect(parseText(result)).toEqual({
      ...item,
      issueId,
      issueKey: "PLA-1",
      url: `https://cinzel.example/history/issues/${issueId}`,
    })
    await ctx.db
      .update(issueTable)
      .set({ key: "STORED-42" })
      .where(eq(issueTable.id, issueId))
    expect(
      parseText(await historyCall(ctx, { commentId }, "get_comment")).issueKey,
    ).toBe("STORED-42")
    const other = await seedOwner(ctx.db)
    const foreign = await runTool(
      byId("get_comment"),
      { ...ctx, actor: { ...ctx.actor, workspaceId: other.workspaceId } },
      { commentId },
    )
    expect(parseText(foreign)).toMatchObject({
      code: "NOT_FOUND",
      key: "errors.comment.notFound",
    })
    expect(
      parseText(
        await runTool(byId("get_comment"), ctx, { commentId: "missing" }),
      ),
    ).toMatchObject({ code: "NOT_FOUND", key: "errors.comment.notFound" })
    expect(toolNamesForActor({ ...ctx.actor, scopes: [] })).not.toContain(
      "get_comment",
    )
    expect(byId("get_comment").scope).toBe(byId("get_issue").scope)
    await runTool(byId("delete_comment"), ctx, { commentId })
    expect(
      parseText(await runTool(byId("get_comment"), ctx, { commentId })),
    ).toMatchObject({ code: "NOT_FOUND", key: "errors.comment.notFound" })
    const after = parseText(await runTool(byId("get_issue"), ctx, { issueId }))
    expect(
      after.comments.find((row: { id: string }) => row.id === commentId),
    ).toMatchObject({ body: "", deletedAt: expect.any(String) })
    await ctx.db
      .update(issueTable)
      .set({ archivedAt: new Date(), deletedAt: new Date() })
      .where(eq(issueTable.id, issueId))
    // Existing readers permit archived/trashed issues; the single read must agree.
    expect(
      (await runTool(byId("get_comment"), ctx, { commentId: "history-26" }))
        .isError,
    ).toBeUndefined()
  })
})
