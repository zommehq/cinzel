import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import {
  activityEvent,
  issueSubscription,
  notification,
} from "@/server/db/schema"
import { NotFoundError } from "@/server/errors"
import { ISSUE_TOOLS } from "@/server/mcp/tools/issues"
import { type McpActor, runTool } from "@/server/mcp-tools"
import {
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import {
  addComment,
  assignIssue,
  createIssue,
  deleteIssue,
  listActivity,
  listIssues,
  updateIssueContent,
  updateIssuePriority,
  updateIssueStatus,
} from "./issue"
import {
  getIssueSubscription,
  listIssueWatchers,
  unwatchIssue,
  watchIssue,
} from "./issue-subscription"
import { createLabel, setIssueLabels } from "./label"
import { removeMember } from "./membership"
import { setNotificationPreference } from "./notification-preference"
import type { AppDatabase } from "./types"
import { listWorkspaceActivity } from "./workspace-activity"

const now = new Date("2026-10-20T12:00:00Z")

async function seed(db: AppDatabase) {
  const owner = await seedOwner(db, { name: "Ana", now })
  const bruno = await seedMember(db, {
    name: "Bruno",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const carla = await seedMember(db, {
    name: "Carla",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  // Ana's issue: Ana is its implicit audience (creator); Bruno and Carla
  // do not follow it.
  const issue = await createIssue(db, {
    actor: owner.actor,
    now,
    teamId: owner.teamId,
    title: "Ana's issue",
  })
  return { bruno, carla, issue, owner }
}

/** Activity types of the user's inbox rows, oldest first. */
async function typesFor(db: AppDatabase, userId: string) {
  const rows = await db
    .select({ type: activityEvent.type })
    .from(notification)
    .innerJoin(
      activityEvent,
      eq(activityEvent.id, notification.activityEventId),
    )
    .where(eq(notification.userId, userId))
    .orderBy(notification.createdAt, activityEvent.type)
  return rows.map((row) => row.type)
}

async function stateOf(db: AppDatabase, issueId: string, userId: string) {
  const row = await db.query.issueSubscription.findFirst({
    where: and(
      eq(issueSubscription.issueId, issueId),
      eq(issueSubscription.userId, userId),
    ),
  })
  return row?.state ?? null
}

const mention = (user: { userId: string }, name: string) =>
  formatMention({ name, userId: user.userId })

describe("effective audience", () => {
  test("a member who watches receives the issue's updates; the author never does", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)

    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })
    // Bruno watches and acts: he is the author, so not notified of his own write.
    await updateIssueStatus(db, {
      actor: bruno.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })

    expect(await typesFor(db, bruno.userId)).toEqual(["issue.priority_changed"])
    expect(await typesFor(db, carla.userId)).toEqual([])
    // Ana is the creator: she hears about Bruno's change, not her own.
    expect(await typesFor(db, owner.userId)).toEqual(["issue.status_changed"])
  })

  test("silencing removes the creator, the assignee and a commenter", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    // Bruno creates and is assigned; Carla comments.
    const issue = await createIssue(db, {
      actor: bruno.actor,
      assigneeUserId: bruno.userId,
      now,
      teamId: owner.teamId,
      title: "Bruno's issue",
    })
    await addComment(db, {
      actor: carla.actor,
      body: "me too",
      issueId: issue.id,
      now,
    })
    const before = (await typesFor(db, bruno.userId)).length

    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })
    await unwatchIssue(db, carla.actor, { issueId: issue.id, now })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "ping",
      issueId: issue.id,
      now,
    })

    expect(await typesFor(db, bruno.userId)).toHaveLength(before)
    expect(await typesFor(db, carla.userId)).toEqual([])
    expect(await stateOf(db, issue.id, bruno.userId)).toBe("ignoring")
  })

  test("watching again after silencing resumes the updates", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })

    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "low",
    })

    expect(await typesFor(db, bruno.userId)).toEqual(["issue.priority_changed"])
  })

  test("a former member who watched receives nothing new", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    await removeMember(db, { actor: owner.actor, now, userId: bruno.userId })

    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await typesFor(db, bruno.userId)).toEqual([])
  })

  test("a watch on one issue does not reach another issue's updates", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    const other = await createIssue(db, {
      actor: owner.actor,
      now,
      teamId: owner.teamId,
      title: "Other",
    })
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })

    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: other.id,
      now,
      priority: "high",
    })

    expect(await typesFor(db, bruno.userId)).toEqual([])
  })
})

describe("automatic watch", () => {
  test("assigning someone records watching, so they keep the updates after unassignment", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: bruno.userId,
      issueId: issue.id,
      now,
    })
    expect(await stateOf(db, issue.id, bruno.userId)).toBe("watching")

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: null,
      issueId: issue.id,
      now,
    })
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await typesFor(db, bruno.userId)).toEqual([
      "issue.assigned",
      "issue.assigned",
      "issue.priority_changed",
    ])
  })

  test("assigning yourself records watching too, so you keep the updates after unassignment", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)

    await assignIssue(db, {
      actor: bruno.actor,
      assigneeUserId: bruno.userId,
      issueId: issue.id,
      now,
    })
    expect(await stateOf(db, issue.id, bruno.userId)).toBe("watching")
    // The author of the assignment is still left out of its fan-out.
    expect(await typesFor(db, bruno.userId)).toEqual([])

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: null,
      issueId: issue.id,
      now,
    })
    expect(await stateOf(db, issue.id, bruno.userId)).toBe("watching")
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await typesFor(db, bruno.userId)).toEqual([
      "issue.assigned",
      "issue.priority_changed",
    ])
  })

  test("creating an issue with an assignee records watching for the assignee", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      assigneeUserId: bruno.userId,
      now,
      teamId: owner.teamId,
      title: "Assigned at birth",
    })

    expect(await stateOf(db, issue.id, bruno.userId)).toBe("watching")
    // The creator is implicit audience: no row of their own.
    expect(await stateOf(db, issue.id, owner.userId)).toBeNull()
  })

  test("assigning someone who silenced the issue keeps ignoring and notifies nothing", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })

    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: bruno.userId,
      issueId: issue.id,
      now,
    })
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await stateOf(db, issue.id, bruno.userId)).toBe("ignoring")
    expect(await typesFor(db, bruno.userId)).toEqual([])
  })

  test("a mention in a comment records watching for the mentioned member", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)

    await addComment(db, {
      actor: owner.actor,
      body: `Oi ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await stateOf(db, issue.id, carla.userId)).toBe("watching")
    expect(await typesFor(db, carla.userId)).toEqual([
      "issue.mentioned",
      "issue.priority_changed",
    ])
  })

  test("a mention in the description records watching too", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)

    await updateIssueContent(db, {
      actor: owner.actor,
      description: `Para ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
      title: "Ana's issue",
    })

    expect(await stateOf(db, issue.id, carla.userId)).toBe("watching")
  })

  test("a mention of a non-member or of the author records nothing", async () => {
    const db = createMemoryDb()
    const { issue, owner } = await seed(db)
    const outsider = await seedOutsider(db, { now })

    await addComment(db, {
      actor: owner.actor,
      body: `${mention(outsider, "Fora")} ${mention(owner, "Ana")}`,
      issueId: issue.id,
      now,
    })

    expect(await db.query.issueSubscription.findMany()).toEqual([])
  })
})

describe("a mention on a silenced issue", () => {
  test("still notifies the mention, and not the other updates", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await unwatchIssue(db, carla.actor, { issueId: issue.id, now })

    await addComment(db, {
      actor: owner.actor,
      body: `Olha ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: "sem menção",
      issueId: issue.id,
      now,
    })
    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })

    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    expect(await stateOf(db, issue.id, carla.userId)).toBe("ignoring")
  })
})

describe("issue_updates preference", () => {
  test("off cuts the minor changes only; status and comments still arrive", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "issue_updates",
      now,
    })
    const label = await createLabel(db, {
      actor: owner.actor,
      color: "blue",
      name: "bug",
      now,
    })

    await updateIssuePriority(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      priority: "high",
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [label.id],
      now,
    })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: issue.id,
      now,
      status: "in_progress",
    })
    await addComment(db, {
      actor: owner.actor,
      body: "comment",
      issueId: issue.id,
      now,
    })

    expect(await typesFor(db, bruno.userId)).toEqual([
      "issue.commented",
      "issue.status_changed",
    ])
  })

  test("on by default: a minor change arrives", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })

    await deleteIssue(db, { actor: owner.actor, issueId: issue.id, now })

    expect(await typesFor(db, bruno.userId)).toEqual(["issue.deleted"])
  })
})

describe("subscribed filter and My issues", () => {
  test("subscribed includes explicit watches and excludes silenced issues", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    const own = await createIssue(db, {
      actor: bruno.actor,
      now,
      teamId: owner.teamId,
      title: "Bruno's own",
    })
    const ids = async () =>
      (await listIssues(db, bruno.actor, { subscribed: ["me"] }))
        .map((row) => row.id)
        .sort()

    expect(await ids()).toEqual([own.id])

    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    expect(await ids()).toEqual([issue.id, own.id].sort())

    // Silencing his own issue drops it even though he created it.
    await unwatchIssue(db, bruno.actor, { issueId: own.id, now })
    expect(await ids()).toEqual([issue.id])
  })

  test("a silenced project lead is out of the filter", async () => {
    const db = createMemoryDb()
    const { bruno, owner } = await seed(db)
    const { createProject } = await import("./project")
    const project = await createProject(db, {
      actor: owner.actor,
      leadUserId: bruno.userId,
      name: "Led by Bruno",
      now,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      now,
      projectId: project.id,
      teamId: owner.teamId,
      title: "In Bruno's project",
    })
    const ids = async () =>
      (await listIssues(db, bruno.actor, { subscribed: ["me"] })).map(
        (row) => row.id,
      )
    expect(await ids()).toEqual([issue.id])

    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })
    expect(await ids()).toEqual([])
  })
})

describe("subscription state and watchers", () => {
  test("reports state, implicit and effective for the caller", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    const read = (actor: typeof owner.actor) =>
      getIssueSubscription(db, actor, { issueId: issue.id })

    expect(await read(owner.actor)).toEqual({
      effective: true,
      implicit: true,
      state: null,
    })
    expect(await read(bruno.actor)).toEqual({
      effective: false,
      implicit: false,
      state: null,
    })
    expect(
      await watchIssue(db, bruno.actor, { issueId: issue.id, now }),
    ).toEqual({ effective: true, implicit: false, state: "watching" })
    expect(
      await unwatchIssue(db, owner.actor, { issueId: issue.id, now }),
    ).toEqual({ effective: false, implicit: true, state: "ignoring" })
  })

  test("watchers are the effective audience members, by name", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)
    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    await addComment(db, {
      actor: carla.actor,
      body: "hi",
      issueId: issue.id,
      now,
    })
    await unwatchIssue(db, carla.actor, { issueId: issue.id, now })

    expect(
      (await listIssueWatchers(db, owner.actor, { issueId: issue.id })).map(
        (row) => row.name,
      ),
    ).toEqual(["Ana", "Bruno"])
  })

  test("acting on an issue of another workspace is not found and writes nothing", async () => {
    const db = createMemoryDb()
    const { issue } = await seed(db)
    const stranger = await seedOwner(db, {
      email: "z@example.com",
      name: "Zé",
      now,
    })

    await expect(
      watchIssue(db, stranger.actor, { issueId: issue.id, now }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      getIssueSubscription(db, stranger.actor, { issueId: issue.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await db.query.issueSubscription.findMany()).toEqual([])
  })

  test("watching a trashed issue is refused", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await deleteIssue(db, { actor: owner.actor, issueId: issue.id, now })

    await expect(
      watchIssue(db, bruno.actor, { issueId: issue.id, now }),
    ).rejects.toThrow("errors.issue.deleted")
    expect(await db.query.issueSubscription.findMany()).toEqual([])
  })

  test("watching and silencing record no activity", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    const before = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    const feedBefore = await listWorkspaceActivity(db, owner.actor, {})

    await watchIssue(db, bruno.actor, { issueId: issue.id, now })
    await unwatchIssue(db, bruno.actor, { issueId: issue.id, now })

    expect(
      await listActivity(db, { actor: owner.actor, issueId: issue.id }),
    ).toEqual(before)
    expect(await listWorkspaceActivity(db, owner.actor, {})).toEqual(feedBefore)
  })
})

describe("watch tools through MCP", () => {
  const tool = (id: string) => {
    const found = ISSUE_TOOLS.find((candidate) => candidate.id === id)
    if (!found) throw new Error(`unknown tool ${id}`)
    return found
  }
  const parse = (result: { content: Array<{ text?: string }> }) =>
    JSON.parse(result.content[0]?.text ?? "null")

  test("watch_issue and unwatch_issue act only on the key's user; get_issue shows the state", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue } = await seed(db)
    const actor: McpActor = {
      ...bruno.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["preferences:write", "issues:read"],
    }

    const watched = await runTool(
      tool("watch_issue"),
      { actor, db },
      {
        issueId: issue.id,
      },
    )
    expect(watched.isError).not.toBe(true)
    expect(parse(watched)).toEqual({
      issueId: issue.id,
      subscription: { effective: true, implicit: false, state: "watching" },
    })
    expect(await stateOf(db, issue.id, bruno.userId)).toBe("watching")
    expect(await stateOf(db, issue.id, carla.userId)).toBeNull()

    const read = await runTool(
      tool("get_issue"),
      { actor, db },
      {
        key: issue.key,
      },
    )
    expect(parse(read).issue.subscription).toEqual({
      effective: true,
      implicit: false,
      state: "watching",
    })

    const unwatched = await runTool(
      tool("unwatch_issue"),
      { actor, db },
      {
        issueId: issue.id,
      },
    )
    expect(parse(unwatched).subscription).toEqual({
      effective: false,
      implicit: false,
      state: "ignoring",
    })
    expect(await stateOf(db, issue.id, carla.userId)).toBeNull()
  })

  test("the tools take no user id: the schema refuses one, and the run ignores it", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue } = await seed(db)
    const actor: McpActor = {
      ...bruno.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["preferences:write"],
    }
    for (const id of ["watch_issue", "unwatch_issue"]) {
      const schema = tool(id).input as {
        safeParse: (value: unknown) => { success: boolean }
      }
      expect(schema.safeParse({ issueId: issue.id }).success).toBe(true)
      expect(
        schema.safeParse({ issueId: issue.id, userId: carla.userId }).success,
      ).toBe(false)
    }

    await runTool(
      tool("unwatch_issue"),
      { actor, db },
      {
        issueId: issue.id,
        userId: carla.userId,
      },
    )

    expect(await stateOf(db, issue.id, bruno.userId)).toBe("ignoring")
    expect(await stateOf(db, issue.id, carla.userId)).toBeNull()
  })
})
