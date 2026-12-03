import { describe, expect, test, vi } from "vitest"
import { issueSearchLimitMax, issueSearchQueryMax } from "@/lib/issue-query"
import { SIDEBAR_COLLAPSED_KEY } from "@/lib/preference-fields"
import { projectProgressSeriesBatchMax } from "@/lib/progress-fields"
import { API_SCOPES, type ApiScope } from "@/server/api-scopes"
import { createCycle, setIssueCycle } from "@/server/commands/cycle"
import {
  addComment,
  createIssue,
  updateIssueStatus,
} from "@/server/commands/issue"
import {
  markNotificationsRead,
  notificationListMax,
} from "@/server/commands/notification"
import { setNotificationPreference } from "@/server/commands/notification-preference"
import { setPreference } from "@/server/commands/preference"
import { createProject, setIssueProject } from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import { createView } from "@/server/commands/view"
import { MCP_TOOLS, type McpActor, runTool } from "../../mcp-tools"
import { createMemoryDb, seedMember, seedOwner } from "../../test/memory-db"

// `get_ai_status` reads the deployment env through `getEnv`; the unit suite
// runs off the Cloudflare env provider, so pin the same fixture the AI-status
// fn test uses (fns.test.ts) and let the tool resolve it through the mock.
const aiStatusEnv = {
  AI_MODEL: "mcp-model",
  AI_PROVIDER: "fake",
  ENV: "test",
}

vi.mock("@tanstack/react-start", () => {
  const builder = {
    handler: (handler: unknown) => handler,
    validator: () => builder,
  }
  return { createServerFn: () => builder }
})
vi.mock("@tanstack/react-start/server", () => ({
  deleteCookie: () => undefined,
  setCookie: () => undefined,
}))
vi.mock("@/server/env", () => ({ getEnv: () => aiStatusEnv }))
vi.mock("@/server/db-provider", () => ({
  getDb: () => {
    throw new Error("reads tools receive the db from the tool context")
  },
}))
vi.mock("@/server/session", () => ({
  activeWorkspaceCookie: "cinzel_active_workspace_id",
  getSession: () => undefined,
  legacyActiveWorkspaceCookie: "planner_active_workspace_id",
  listWorkspacesForSessionUser: () => Promise.resolve([]),
  requireSession: vi.fn(),
  requireWorkspaceMember: vi.fn(),
}))

const now = new Date("2026-10-02T12:00:00Z")
const dayAfter = (date: Date) => new Date(date.getTime() + 86_400_000)

function byId(id: string) {
  const item = MCP_TOOLS.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`unknown tool ${id}`)
  return item
}

function parseText(result: { content: Array<{ text?: string }> }) {
  return JSON.parse(result.content[0]?.text ?? "null")
}

async function seed(scopes: ApiScope[]) {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now })
  const actor: McpActor = {
    ...owner.actor,
    credentialId: "key_1",
    kind: "ai_agent",
    scopes,
  }
  return {
    actor,
    db,
    owner,
    teamId: owner.teamId,
    workspaceId: owner.workspaceId,
  }
}

/** A second, disjoint workspace with its own owner for isolation rows. */
async function otherWorkspace(db: Parameters<typeof seedOwner>[0]) {
  const other = await seedOwner(db, { email: "other-ws@cinzel.local", now })
  const actor: McpActor = {
    ...other.actor,
    credentialId: "key_2",
    kind: "ai_agent",
    scopes: API_SCOPES,
  }
  return { ...other, actor }
}

const readsWorkspaceTools = [
  "count_unread_notifications",
  "get_ai_status",
  "get_notification",
  "get_notification_preferences",
  "get_preferences",
  "get_view",
  "list_activity_link_options",
  "list_my_activity",
  "list_notifications",
  "list_project_activity",
  "list_workspace_activity",
  "project_progress_series",
  "project_progress_series_batch",
]
const readsIssuesTools = ["cycle_burnup", "get_cycle", "search_issues"]

describe("reads catalog gates", () => {
  test("each new read tool declares its slice scope", () => {
    for (const id of readsWorkspaceTools) {
      expect(byId(id).scope, id).toBe("workspace:read")
    }
    for (const id of readsIssuesTools) {
      expect(byId(id).scope, id).toBe("issues:read")
    }
  })

  test("a key without the scope never sees the tool", () => {
    const writer: McpActor = {
      credentialId: "key_1",
      email: "agent@cinzel.local",
      kind: "ai_agent",
      role: "member",
      scopes: ["workspace:read", "issues:write"],
      userId: "u_1",
      workspaceId: "w_1",
    }
    const writerNames = MCP_TOOLS.filter((item) =>
      writer.scopes.includes(item.scope),
    ).map((item) => item.id)
    for (const id of [...readsWorkspaceTools, ...readsIssuesTools]) {
      if (writer.scopes.includes(byId(id).scope)) continue
      expect(writerNames).not.toContain(id)
    }
    expect(writerNames).toContain("get_workspace")
    expect(byId("get_cycle").scope).not.toBe("workspace:read")
  })

  test("search_issues mirrors the command ceiling, measured after trim", () => {
    const input = byId("search_issues").input
    const parse = (q: string, extra: Record<string, unknown> = {}) =>
      input.safeParse({ q, ...extra })
    expect(parse("x".repeat(issueSearchQueryMax + 1)).success).toBe(false)
    expect(parse("x".repeat(issueSearchQueryMax)).success).toBe(true)
    const padded = parse(`  ${"x".repeat(issueSearchQueryMax)}  `)
    expect(padded.success).toBe(true)
    expect((padded.data as { q: string }).q).toHaveLength(issueSearchQueryMax)
    expect(parse("   ").success).toBe(false)
    expect(parse("q", { limit: issueSearchLimitMax + 1 }).success).toBe(false)
    expect(parse("q", { limit: 0 }).success).toBe(false)
    expect(parse("q", { limit: 1.5 }).success).toBe(false)
    expect(parse("q", { surprise: true }).success).toBe(false)
  })

  test("list_notifications mirrors the page ceiling and the cursor shape", () => {
    const input = byId("list_notifications").input
    expect(input.safeParse({ limit: notificationListMax + 1 }).success).toBe(
      false,
    )
    expect(input.safeParse({ limit: notificationListMax }).success).toBe(true)
    expect(
      input.safeParse({ before: { createdAt: -1, id: "n" } }).success,
    ).toBe(false)
    expect(
      input.safeParse({ before: { createdAt: 1.5, id: "n" } }).success,
    ).toBe(false)
    expect(input.safeParse({ before: { createdAt: 0, id: "" } }).success).toBe(
      false,
    )
    expect(
      input.safeParse({ before: { createdAt: 0, id: "n".repeat(65) } }).success,
    ).toBe(false)
    expect(input.safeParse({ unreadOnly: "yes" }).success).toBe(false)
    expect(input.safeParse({ surprise: true }).success).toBe(false)
  })

  test("project_progress_series_batch mirrors the batch ceiling", () => {
    const input = byId("project_progress_series_batch").input
    expect(
      input.safeParse({
        projectIds: Array.from(
          { length: projectProgressSeriesBatchMax + 1 },
          (_, i) => `p${i}`,
        ),
      }).success,
    ).toBe(false)
    expect(
      input.safeParse({
        projectIds: Array.from(
          { length: projectProgressSeriesBatchMax },
          (_, i) => `p${i}`,
        ),
      }).success,
    ).toBe(true)
    expect(input.safeParse({ projectIds: ["x".repeat(65)] }).success).toBe(
      false,
    )
    expect(input.safeParse({ projectIds: [], surprise: true }).success).toBe(
      false,
    )
  })

  test("list_workspace_activity pins the target and actor enums", () => {
    const input = byId("list_workspace_activity").input
    expect(input.safeParse({ targetType: "squad" }).success).toBe(false)
    expect(input.safeParse({ targetType: "view" }).success).toBe(true)
    expect(input.safeParse({ actorKind: "bot" }).success).toBe(false)
    expect(input.safeParse({ actorKind: "ai_agent" }).success).toBe(true)
    expect(input.safeParse({ limit: 101 }).success).toBe(false)
    expect(input.safeParse({ limit: 100 }).success).toBe(true)
    expect(input.safeParse({ surprise: true }).success).toBe(false)
  })

  test("get_ai_status takes no input and returns only the UI payload", async () => {
    const { actor, db } = await seed(["workspace:read"])
    expect(byId("get_ai_status").input.safeParse({}).success).toBe(true)
    expect(
      byId("get_ai_status").input.safeParse({ surprise: true }).success,
    ).toBe(false)
    const result = await runTool(byId("get_ai_status"), { actor, db }, {})
    expect(result.isError).toBeUndefined()
    const payload = parseText(result)
    // Exactly the keys `aiStatusForTransport` projects: no credentials,
    // base URLs or transport details escape.
    expect(Object.keys(payload).sort()).toEqual([
      "enabled",
      "model",
      "provider",
    ])
    expect(payload).toEqual({
      enabled: true,
      model: aiStatusEnv.AI_MODEL,
      provider: aiStatusEnv.AI_PROVIDER,
    })
  })
})

describe("reads run through the commands", () => {
  test("get_view returns a visible view; personal and foreign views are not found", async () => {
    const { actor, db, owner, workspaceId } = await seed([
      "workspace:read",
      "views:write",
    ])
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Triage",
      now,
      query: {},
      visibility: "workspace",
    })
    const found = await runTool(
      byId("get_view"),
      { actor, db },
      {
        viewId: shared.id,
      },
    )
    expect(found.isError).toBeUndefined()
    expect(parseText(found)).toMatchObject({
      description: "",
      favorite: false,
      id: shared.id,
      name: "Triage",
      owner: { id: owner.userId, name: "Owner" },
      query: {},
      teamId: null,
      visibility: "workspace",
    })

    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId,
    })
    const personal = await createView(db, {
      actor: bruno.actor,
      name: "Bruno's private",
      now,
      query: {},
      visibility: "personal",
    })
    const hidden = await runTool(
      byId("get_view"),
      { actor, db },
      {
        viewId: personal.id,
      },
    )
    expect(hidden.isError).toBe(true)
    expect(parseText(hidden)).toEqual({
      code: "NOT_FOUND",
      key: "errors.view.notFound",
    })

    const other = await otherWorkspace(db)
    const foreign = await createView(db, {
      actor: other.actor,
      name: "Foreign view",
      now,
      query: {},
      visibility: "workspace",
    })
    const refused = await runTool(
      byId("get_view"),
      { actor, db },
      {
        viewId: foreign.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "NOT_FOUND",
      key: "errors.view.notFound",
    })

    // A plain member reads shared views: the command is member-level.
    const memberActor: McpActor = {
      ...bruno.actor,
      credentialId: "key_3",
      kind: "ai_agent",
      scopes: ["workspace:read"],
    }
    const memberRead = await runTool(
      byId("get_view"),
      {
        actor: memberActor,
        db,
      },
      { viewId: shared.id },
    )
    expect(memberRead.isError).toBeUndefined()
    expect(parseText(memberRead).name).toBe("Triage")
  })

  test("get_cycle returns the cycle with its team; foreign cycles are not found", async () => {
    const { actor, db, teamId } = await seed(["issues:read", "projects:write"])
    const cycle = await createCycle(db, {
      actor: actor as never,
      endDate: "2026-02-01",
      name: "Cycle 7",
      now,
      startDate: "2026-01-01",
      teamId,
    })
    const result = await runTool(
      byId("get_cycle"),
      { actor, db },
      {
        cycleId: cycle.id,
      },
    )
    expect(result.isError).toBeUndefined()
    expect(parseText(result)).toMatchObject({
      completedAt: null,
      endDate: "2026-02-01",
      id: cycle.id,
      name: "Cycle 7",
      startDate: "2026-01-01",
      teamKey: "PLA",
      teamName: "Platform",
    })

    const other = await otherWorkspace(db)
    const foreignCycle = await createCycle(db, {
      actor: other.actor,
      now,
      teamId: other.teamId,
    })
    const refused = await runTool(
      byId("get_cycle"),
      { actor, db },
      {
        cycleId: foreignCycle.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "NOT_FOUND",
      key: "errors.cycle.notFound",
    })
  })

  test("search_issues finds by substring and exact key, only inside the key's workspace", async () => {
    const { actor, db, teamId } = await seed(["issues:read", "issues:write"])
    const a = await createIssue(db, {
      actor: actor as never,
      now,
      teamId,
      title: "Ship the MCP parity",
    })
    await createIssue(db, {
      actor: actor as never,
      now,
      teamId,
      title: "Fix popover geometry",
    })
    const byText = await runTool(
      byId("search_issues"),
      { actor, db },
      {
        q: "mcp",
      },
    )
    expect(parseText(byText)).toEqual([
      {
        assigneeUserId: null,
        id: a.id,
        key: a.key,
        priority: "none",
        status: "todo",
        teamId,
        title: "Ship the MCP parity",
      },
    ])
    const byKey = await runTool(
      byId("search_issues"),
      { actor, db },
      {
        q: a.key,
      },
    )
    expect(parseText(byKey)[0]).toMatchObject({ id: a.id, key: a.key })

    const other = await otherWorkspace(db)
    await createIssue(db, {
      actor: other.actor,
      now,
      teamId: other.teamId,
      title: "Foreign only",
    })
    // Both workspaces seed the team key `PLA`, so the foreign issue's exact
    // key would collide with a local one; a title that only exists abroad
    // must come back empty.
    const noLeak = await runTool(
      byId("search_issues"),
      { actor, db },
      {
        q: "Foreign only",
      },
    )
    expect(parseText(noLeak)).toEqual([])
  })

  test("search_issues rows carry the issue url with the workspace slug when the context has a base and a slug, and omit it without one", async () => {
    const { actor, db, teamId } = await seed(["issues:read", "issues:write"])
    const base = "https://cinzel.example"
    const slug = "ws-slug"
    const a = await createIssue(db, {
      actor: actor as never,
      now,
      teamId,
      title: "Url search hit",
    })
    const withBase = await runTool(
      byId("search_issues"),
      { actor, appUrl: base, db, workspaceSlug: slug },
      {
        q: "Url search",
      },
    )
    expect(parseText(withBase)).toEqual([
      {
        assigneeUserId: null,
        id: a.id,
        key: a.key,
        priority: "none",
        status: "todo",
        teamId,
        title: "Url search hit",
        url: `${base}/${slug}/issues/${a.id}`,
      },
    ])
    // Without a base the rows keep their historical shape (the exact
    // assertion above without `url` is the control).
    const withoutBase = await runTool(
      byId("search_issues"),
      { actor, db },
      {
        q: "Url search",
      },
    )
    const rows = parseText(withoutBase)
    expect(rows).toHaveLength(1)
    expect("url" in rows[0]).toBe(false)
  })

  test("notifications are self-only: the key reads its user's rows, never another user's", async () => {
    const { db, owner, teamId, workspaceId } = await seed([])
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId,
    })
    const brunoActor: McpActor = {
      ...bruno.actor,
      credentialId: "key_b",
      kind: "ai_agent",
      scopes: ["workspace:read"],
    }
    const ownerActor: McpActor = {
      ...owner.actor,
      credentialId: "key_o",
      kind: "ai_agent",
      scopes: ["workspace:read", "issues:write"],
    }
    const issue = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId,
      title: "Bruno's issue",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "Looking at this",
      now,
      issueId: issue.id,
    })
    await addComment(db, {
      actor: owner.actor,
      body: "Second note",
      now: dayAfter(now),
      issueId: issue.id,
    })

    // Bruno sees his two unread rows, newest first.
    const brunoPage = await runTool(
      byId("list_notifications"),
      {
        actor: brunoActor,
        db,
      },
      { limit: 1 },
    )
    expect(brunoPage.isError).toBeUndefined()
    const page = parseText(brunoPage)
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({
      actor: { name: "Owner" },
      event: { type: "issue.commented" },
      issue: { key: issue.key, title: "Bruno's issue" },
      readAt: null,
    })
    expect(page.nextCursor).toMatchObject({ id: page.items[0].id })

    const brunoNext = await runTool(
      byId("list_notifications"),
      {
        actor: brunoActor,
        db,
      },
      { before: page.nextCursor, limit: 1 },
    )
    expect(parseText(brunoNext).items).toHaveLength(1)
    expect(parseText(brunoNext).items[0].id).not.toBe(page.items[0].id)

    const all = await runTool(
      byId("list_notifications"),
      {
        actor: brunoActor,
        db,
      },
      {},
    )
    expect(parseText(all).items).toHaveLength(2)

    const count = await runTool(
      byId("count_unread_notifications"),
      {
        actor: brunoActor,
        db,
      },
      {},
    )
    expect(parseText(count)).toEqual({ count: 2 })

    const one = await runTool(
      byId("get_notification"),
      {
        actor: brunoActor,
        db,
      },
      { id: page.items[0].id },
    )
    expect(parseText(one).event.type).toBe("issue.commented")
    expect(parseText(one).issue.id).toBe(issue.id)

    // The owner's key never sees Bruno's rows: the comment actor is excluded
    // from the fan-out, and reads are scoped to the key's own user.
    const ownerInbox = await runTool(
      byId("list_notifications"),
      {
        actor: ownerActor,
        db,
      },
      {},
    )
    expect(parseText(ownerInbox).items).toHaveLength(0)
    const ownerCount = await runTool(
      byId("count_unread_notifications"),
      {
        actor: ownerActor,
        db,
      },
      {},
    )
    expect(parseText(ownerCount)).toEqual({ count: 0 })

    // Bruno's row id in the owner's key is not found, not foreign data.
    const stolen = await runTool(
      byId("get_notification"),
      {
        actor: ownerActor,
        db,
      },
      { id: page.items[0].id },
    )
    expect(stolen.isError).toBe(true)
    expect(parseText(stolen)).toEqual({
      code: "NOT_FOUND",
      key: "errors.notification.notFound",
    })

    // unreadOnly follows the read state written through the command.
    const marked = await markNotificationsRead(db, {
      actor: bruno.actor,
      ids: [page.items[0].id],
      now,
    })
    expect(marked.ids).toEqual([page.items[0].id])
    const unread = await runTool(
      byId("list_notifications"),
      {
        actor: brunoActor,
        db,
      },
      { unreadOnly: true },
    )
    expect(parseText(unread).items).toHaveLength(1)
    const afterMark = await runTool(
      byId("count_unread_notifications"),
      {
        actor: brunoActor,
        db,
      },
      {},
    )
    expect(parseText(afterMark)).toEqual({ count: 1 })
  })

  test("get_preferences and get_notification_preferences read only the key user's rows", async () => {
    const { actor, db, owner, workspaceId } = await seed([
      "workspace:read",
      "preferences:write",
    ])
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId,
    })
    await setPreference(db, {
      actor: bruno.actor,
      key: SIDEBAR_COLLAPSED_KEY,
      now,
      value: true,
    })
    await setPreference(db, {
      actor: owner.actor,
      key: SIDEBAR_COLLAPSED_KEY,
      now,
      value: false,
    })

    const prefs = await runTool(byId("get_preferences"), { actor, db }, {})
    expect(parseText(prefs)).toEqual({ [SIDEBAR_COLLAPSED_KEY]: false })

    const memberActor: McpActor = {
      ...bruno.actor,
      credentialId: "key_b",
      kind: "ai_agent",
      scopes: ["workspace:read"],
    }
    const brunoPrefs = await runTool(
      byId("get_preferences"),
      {
        actor: memberActor,
        db,
      },
      {},
    )
    expect(parseText(brunoPrefs)).toEqual({ [SIDEBAR_COLLAPSED_KEY]: true })

    // Notification preferences default to on; the owner's opt-out is his own.
    const defaults = await runTool(
      byId("get_notification_preferences"),
      { actor: memberActor, db },
      {},
    )
    expect(parseText(defaults)).toMatchObject({
      assigned: true,
      commented: true,
      status_changed: true,
      project_update: true,
      initiative_update: true,
    })
    await setNotificationPreference(db, owner.actor, {
      enabled: false,
      event: "commented",
      now,
    })
    const own = await runTool(
      byId("get_notification_preferences"),
      {
        actor,
        db,
      },
      {},
    )
    const ownPrefs = parseText(own)
    expect(ownPrefs.commented).toBe(false)
    expect(ownPrefs.assigned).toBe(true)
    const stillDefault = await runTool(
      byId("get_notification_preferences"),
      { actor: memberActor, db },
      {},
    )
    expect(parseText(stillDefault).commented).toBe(true)
  })

  test("get_notification_preferences channel telegram is opt-in and independent of the inbox", async () => {
    const { actor, db, workspaceId } = await seed([
      "preferences:write",
      "workspace:read",
    ])
    // The explicit inbox channel equals the historical channel-less call,
    // all-on with nothing stored.
    const inbox = parseText(
      await runTool(
        byId("get_notification_preferences"),
        { actor, db },
        { channel: "inbox" },
      ),
    )
    const legacy = parseText(
      await runTool(byId("get_notification_preferences"), { actor, db }, {}),
    )
    expect(legacy).toEqual(inbox)
    expect(Object.values(inbox).every((value) => value === true)).toBe(true)
    // Telegram with nothing stored: every event off (opt-in, CIN-76).
    const telegram = parseText(
      await runTool(
        byId("get_notification_preferences"),
        { actor, db },
        { channel: "telegram" },
      ),
    )
    expect(Object.values(telegram).every((value) => value === false)).toBe(true)
    // A telegram opt-in round-trips through the write tool and does not
    // touch the inbox side of the same event.
    await runTool(
      byId("set_notification_preference"),
      { actor, db },
      {
        channel: "telegram",
        enabled: true,
        event: "commented",
      },
    )
    const tgAfter = parseText(
      await runTool(
        byId("get_notification_preferences"),
        { actor, db },
        { channel: "telegram" },
      ),
    )
    expect(tgAfter.commented).toBe(true)
    expect(tgAfter.assigned).toBe(false)
    expect(
      parseText(
        await runTool(byId("get_notification_preferences"), { actor, db }, {}),
      ).commented,
    ).toBe(true)
    // The other direction: an inbox opt-out leaves telegram at its own value.
    await runTool(
      byId("set_notification_preference"),
      { actor, db },
      {
        enabled: false,
        event: "assigned",
      },
    )
    expect(
      parseText(
        await runTool(
          byId("get_notification_preferences"),
          { actor, db },
          { channel: "telegram" },
        ),
      ).assigned,
    ).toBe(false)
    expect(
      parseText(
        await runTool(byId("get_notification_preferences"), { actor, db }, {}),
      ).assigned,
    ).toBe(false)
    // Person isolation: another member reads their own (all-off) telegram.
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId,
    })
    const memberActor: McpActor = {
      ...bruno.actor,
      credentialId: "key_b",
      kind: "ai_agent",
      scopes: ["workspace:read"],
    }
    expect(
      parseText(
        await runTool(
          byId("get_notification_preferences"),
          { actor: memberActor, db },
          { channel: "telegram" },
        ),
      ).commented,
    ).toBe(false)
    // Workspace isolation: the same user's row of another workspace is not
    // read here (a fresh workspace shows the all-off default).
    const other = await otherWorkspace(db)
    expect(
      parseText(
        await runTool(
          byId("get_notification_preferences"),
          { actor: other.actor, db },
          { channel: "telegram" },
        ),
      ).commented,
    ).toBe(false)
    // A refusal: the closed enum rejects an unsupported channel at the
    // published schema.
    expect(
      byId("get_notification_preferences").input.safeParse({
        channel: "sms",
      }).success,
    ).toBe(false)
  })

  test("list_workspace_activity pages the feed with target, actor and event filters", async () => {
    const { actor, db, teamId } = await seed([
      "issues:write",
      "projects:write",
      "workspace:read",
    ])
    const project = await createProject(db, {
      actor: actor as never,
      name: "MCP parity",
      now,
      primaryTeamId: teamId,
    })
    await postProjectUpdate(db, {
      actor: actor as never,
      body: "Kickoff notes",
      health: "on_track",
      now,
      projectId: project.id,
    })
    await postProjectUpdate(db, {
      actor: actor as never,
      body: "Second note",
      health: "on_track",
      now: dayAfter(now),
      projectId: project.id,
    })

    const feed = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { limit: 2 },
    )
    expect(feed.isError).toBeUndefined()
    const page = parseText(feed)
    expect(page.items).toHaveLength(2)
    expect(page.nextCursor).toBeTruthy()
    expect(page.items[0].targetType).toBe("project")
    expect(page.items[0].targetId).toBe(project.id)
    expect(page.items[0].targetTitle).toBe("MCP parity")
    expect(page.items[0].actor).toMatchObject({ kind: "ai_agent" })
    expect(page.items[0].payload).toBeTypeOf("object")

    // The cursor walks the same ordering; every item has the deep-link shape.
    const rest = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { cursor: page.nextCursor, limit: 10 },
    )
    expect(
      parseText(rest).items.map((item: { id: string }) => item.id),
    ).not.toEqual(page.items.map((item: { id: string }) => item.id))

    const projectOnly = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { limit: 10, targetType: "project" },
    )
    for (const item of parseText(projectOnly).items) {
      expect(item.targetType).toBe("project")
    }
    // The seed's `workspace.created` is the only human event; every write
    // above went through the agent actor. The two filters partition the feed.
    const humanOnly = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { actorKind: "human", limit: 10 },
    )
    const agentOnly = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { actorKind: "ai_agent", limit: 10 },
    )
    expect(parseText(humanOnly).items).toHaveLength(1)
    expect(parseText(humanOnly).items[0].targetType).toBe("workspace")
    expect(
      parseText(agentOnly).items.every(
        (item: { actor: { kind: string } }) => item.actor.kind === "ai_agent",
      ),
    ).toBe(true)
    const totalFeed = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { limit: 10 },
    )
    expect(
      parseText(humanOnly).items.length + parseText(agentOnly).items.length,
    ).toBe(parseText(totalFeed).items.length)

    const byEvent = await runTool(
      byId("list_workspace_activity"),
      {
        actor,
        db,
      },
      { eventId: page.items[0].id, limit: 10 },
    )
    expect(parseText(byEvent).items).toHaveLength(1)
    expect(parseText(byEvent).items[0].id).toBe(page.items[0].id)
  })

  test("list_project_activity reads one project's feed; a foreign project id is not found", async () => {
    const { actor, db, teamId } = await seed([
      "issues:write",
      "projects:write",
      "workspace:read",
    ])
    const project = await createProject(db, {
      actor: actor as never,
      name: "Feed project",
      now,
      primaryTeamId: teamId,
    })
    const issue = await createIssue(db, {
      actor: actor as never,
      now,
      teamId,
      title: "In the project",
    })
    await setIssueProject(db, {
      actor: actor as never,
      issueId: issue.id,
      now,
      projectId: project.id,
    })

    const feed = await runTool(
      byId("list_project_activity"),
      {
        actor,
        db,
      },
      { projectId: project.id },
    )
    const items = parseText(feed)
    expect(items.length).toBeGreaterThan(1)
    const types = items.map((item: { type: string }) => item.type)
    expect(types).toContain("project.created")
    expect(types).toContain("issue.project_changed")
    // Project rows carry no issue; the issue rows of the project do.
    expect(items.some((item: { issue: unknown }) => item.issue)).toBe(true)
    expect(
      items.some(
        (item: { issue: unknown; type: string }) =>
          item.issue === null && item.type.startsWith("project"),
      ),
    ).toBe(true)

    const other = await otherWorkspace(db)
    const foreignProject = await createProject(db, {
      actor: other.actor,
      name: "Foreign feed",
      now,
      primaryTeamId: other.teamId,
    })
    const foreign = await runTool(
      byId("list_project_activity"),
      {
        actor,
        db,
      },
      { projectId: foreignProject.id },
    )
    expect(foreign.isError).toBe(true)
    expect(parseText(foreign)).toEqual({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })
  })

  test("list_my_activity shows only the key user's own issue events", async () => {
    const { actor, db, owner, teamId, workspaceId } = await seed([
      "issues:write",
      "workspace:read",
    ])
    const bruno = await seedMember(db, {
      name: "Bruno",
      now,
      role: "member",
      workspaceId,
    })
    const own = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId,
      title: "Owner's issue",
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: own.id,
      now: dayAfter(now),
      status: "in_progress",
    })
    await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId,
      title: "Bruno's issue",
    })

    const feed = await runTool(byId("list_my_activity"), { actor, db }, {})
    const items = parseText(feed)
    expect(items).toHaveLength(2)
    expect(
      items.map((item: { issue: { id: string } }) => item.issue.id),
    ).toEqual([own.id, own.id])
    expect(items[0].event.type).toBe("issue.status_changed")
    expect(items[0].issue.key).toBe(own.key)
    expect(items[0].date).toBe(dayAfter(now).toISOString().slice(0, 10))
    expect(items[1].event.type).toBe("issue.created")
    expect(items[1].date).toBe(now.toISOString().slice(0, 10))

    const limited = await runTool(
      byId("list_my_activity"),
      {
        actor,
        db,
      },
      { limit: 1 },
    )
    expect(parseText(limited)).toHaveLength(1)
  })

  test("list_activity_link_options pages the feed events", async () => {
    const { actor, db, teamId } = await seed(["issues:write", "workspace:read"])
    for (let index = 0; index < 3; index += 1) {
      await createIssue(db, {
        actor: actor as never,
        now,
        teamId,
        title: `Issue ${index}`,
      })
    }
    const page = await runTool(
      byId("list_activity_link_options"),
      {
        actor,
        db,
      },
      { limit: 2 },
    )
    const first = parseText(page)
    expect(first.items).toHaveLength(2)
    expect(first.items[0]).toMatchObject({
      id: expect.any(String),
      type: expect.any(String),
    })
    expect(first.nextCursor).toBeTruthy()
    const rest = await runTool(
      byId("list_activity_link_options"),
      {
        actor,
        db,
      },
      { cursor: first.nextCursor, limit: 2 },
    )
    const second = parseText(rest)
    expect(second.items).toHaveLength(2)
    // The seed's `workspace.created` event joins the three `issue.created`
    // events: four rows total, no overlap across pages.
    const seenIds = [...first.items, ...second.items].map(
      (i: { id: string }) => i.id,
    )
    expect(new Set(seenIds).size).toBe(4)
    expect(second.nextCursor).toBe(null)
  })

  test("project_progress_series and the batch compute the series; foreign and unknown ids are omitted", async () => {
    const { actor, db, owner, teamId } = await seed([
      "issues:write",
      "projects:write",
      "workspace:read",
    ])
    // Anchor the fixture to the real today: the command's series ends at its
    // own `todayIsoDate()`, so the last point must carry the fixture writes.
    const realNow = new Date()
    const start = new Date(realNow.getTime() - 3 * 86_400_000)
    const a = await createProject(db, {
      actor: owner.actor,
      name: "Series A",
      now: start,
      primaryTeamId: teamId,
      startDate: start.toISOString().slice(0, 10),
    })
    const b = await createProject(db, {
      actor: owner.actor,
      name: "Series B",
      now: realNow,
      primaryTeamId: teamId,
      startDate: start.toISOString().slice(0, 10),
    })
    const issueA = await createIssue(db, {
      actor: owner.actor,
      now: realNow,
      teamId,
      title: "A done",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issueA.id,
      now: realNow,
      projectId: a.id,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issueA.id,
      now: realNow,
      status: "done",
    })
    const issueB = await createIssue(db, {
      actor: owner.actor,
      now: realNow,
      teamId,
      title: "B open",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: issueB.id,
      now: realNow,
      projectId: b.id,
    })

    const series = await runTool(
      byId("project_progress_series"),
      {
        actor,
        db,
      },
      { projectId: a.id },
    )
    expect(series.isError).toBeUndefined()
    const points = parseText(series).points
    expect(points.length).toBeGreaterThan(0)
    for (const point of points) {
      expect(point.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    }
    // The series ends at the command's own today; the fixture's writes are
    // cumulative, so the last day carries the finished issue.
    const last = points.at(-1)
    expect(last.date).toBe(realNow.toISOString().slice(0, 10))
    expect(last).toMatchObject({ completed: 1, scope: 1, started: 1 })
    expect(parseText(series).truncated).toBe(false)

    const other = await otherWorkspace(db)
    const foreign = await createProject(db, {
      actor: other.actor,
      name: "Foreign series",
      now: realNow,
      primaryTeamId: other.teamId,
    })
    const refused = await runTool(
      byId("project_progress_series"),
      {
        actor,
        db,
      },
      { projectId: foreign.id },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "NOT_FOUND",
      key: "errors.project.notFound",
    })

    const batch = await runTool(
      byId("project_progress_series_batch"),
      {
        actor,
        db,
      },
      {
        projectIds: [a.id, a.id, b.id, foreign.id, "does-not-exist"],
      },
    )
    expect(batch.isError).toBeUndefined()
    const byProject = parseText(batch) as Record<string, { points: unknown[] }>
    expect(Object.keys(byProject).sort()).toEqual([a.id, b.id].sort())
    for (const item of Object.values(byProject)) {
      expect(item.points.length).toBeGreaterThan(0)
    }
  })

  test("cycle_burnup computes the cycle series; a foreign cycle is not found", async () => {
    const { actor, db, teamId } = await seed([
      "issues:read",
      "issues:write",
      "projects:write",
      "workspace:read",
    ])
    // The cycle ends on the real today so the series' last point is the day
    // the fixture's issue finished, not a null future day.
    const realNow = new Date()
    const start = new Date(realNow.getTime() - 3 * 86_400_000)
    const cycle = await createCycle(db, {
      actor: actor as never,
      endDate: realNow.toISOString().slice(0, 10),
      name: "Burnup cycle",
      now: realNow,
      startDate: start.toISOString().slice(0, 10),
      teamId,
    })
    const issue = await createIssue(db, {
      actor: actor as never,
      now: realNow,
      teamId,
      title: "In the cycle",
    })
    await setIssueCycle(db, {
      actor: actor as never,
      cycleId: cycle.id,
      issueId: issue.id,
      now: realNow,
    })
    await updateIssueStatus(db, {
      actor: actor as never,
      issueId: issue.id,
      now: realNow,
      status: "done",
    })

    const result = await runTool(
      byId("cycle_burnup"),
      { actor, db },
      {
        cycleId: cycle.id,
      },
    )
    expect(result.isError).toBeUndefined()
    const points = parseText(result).points
    expect(points.length).toBeGreaterThan(0)
    const last = points.at(-1)
    expect(last.date).toBe(realNow.toISOString().slice(0, 10))
    expect(last).toMatchObject({ completed: 1, scope: 1, started: 1 })

    const other = await otherWorkspace(db)
    const foreignCycle = await createCycle(db, {
      actor: other.actor,
      now: realNow,
      teamId: other.teamId,
    })
    const refused = await runTool(
      byId("cycle_burnup"),
      { actor, db },
      {
        cycleId: foreignCycle.id,
      },
    )
    expect(refused.isError).toBe(true)
    expect(parseText(refused)).toEqual({
      code: "NOT_FOUND",
      key: "errors.cycle.notFound",
    })
  })
})
