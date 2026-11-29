import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { formatMention, mentionUserIdsMax } from "@/lib/mentions"
import { activityEvent, notification } from "@/server/db/schema"
import { runAtomic } from "@/server/db/transaction"
import { ISSUE_TOOLS } from "@/server/mcp/tools/issues"
import { type McpActor, runTool } from "@/server/mcp-tools"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import { projectActivityPayload } from "./activity-payload"
import {
  activityEventRow,
  addComment,
  createIssue,
  editComment,
  listActivity,
  updateIssueContent,
} from "./issue"
import { removeMember } from "./membership"
import {
  listNotifications,
  mentionFanOut,
  notificationFanOutForEvent,
} from "./notification"
import { setNotificationPreference } from "./notification-preference"
import { createProject } from "./project"
import { listProjectActivity } from "./project-activity"
import type { AppDatabase } from "./types"
import { listWorkspaceActivity } from "./workspace-activity"

const now = new Date("2026-10-20T12:00:00Z")
const later = new Date("2026-10-20T12:05:00Z")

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
  // Bruno's issue: Bruno is its audience (creator); Carla does not follow it.
  const issue = await createIssue(db, {
    actor: bruno.actor,
    now,
    teamId: owner.teamId,
    title: "Bruno's issue",
  })
  return { bruno, carla, issue, owner }
}

const mention = (user: { userId: string }, name: string) =>
  formatMention({ name, userId: user.userId })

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

describe("mentions in comments", () => {
  test("a mentioned member who does not follow the card is notified", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)

    await addComment(db, {
      actor: owner.actor,
      body: `Oi ${mention(carla, "Carla")}, pode ver?`,
      issueId: issue.id,
      now,
    })

    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    const [item] = (await listNotifications(db, carla.actor)).items
    expect(item).toMatchObject({
      actor: { id: owner.userId, name: "Ana" },
      event: { type: "issue.mentioned" },
      issue: { id: issue.id, key: issue.key },
    })
    expect(JSON.parse(item?.event.payload ?? "{}")).toEqual({
      source: "comment",
    })
    // The audience still gets the comment notification.
    expect(await typesFor(db, bruno.userId)).toEqual(["issue.commented"])
  })

  test("the author is never notified of their own mention", async () => {
    const db = createMemoryDb()
    const { issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: `Nota para mim: ${mention(owner, "Ana")}`,
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, owner.userId)).toEqual([])
  })

  test("a non-member id is ignored without an error", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const outsider = await seedOutsider(db, { now })
    const result = await addComment(db, {
      actor: owner.actor,
      body: `${mention(outsider, "Out")} e ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    expect(result.id).toBeTruthy()
    expect(await typesFor(db, outsider.userId)).toEqual([])
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })

  test("a member removed before the write is not notified", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await removeMember(db, { actor: owner.actor, now, userId: carla.userId })
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now: later,
    })
    expect(await typesFor(db, carla.userId)).toEqual([])
  })

  test("the mentioned preference turned off cuts the mention", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await setNotificationPreference(db, carla.actor, {
      enabled: false,
      event: "mentioned",
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, carla.userId)).toEqual([])
  })

  test("a mentioned member of the audience gets the mention instead of the comment", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: `${mention(bruno, "Bruno")} e ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, bruno.userId)).toEqual(["issue.mentioned"])
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })

  test("with the mention preference off, the audience still gets the comment", async () => {
    const db = createMemoryDb()
    const { bruno, issue, owner } = await seed(db)
    await setNotificationPreference(db, bruno.actor, {
      enabled: false,
      event: "mentioned",
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: mention(bruno, "Bruno"),
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, bruno.userId)).toEqual(["issue.commented"])
  })

  test("a mention inside code notifies nobody", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: `\`${mention(carla, "Carla")}\``,
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, carla.userId)).toEqual([])
  })

  test("an edit notifies only the mentions it adds", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)
    const dani = await seedMember(db, {
      name: "Dani",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: `Oi ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    // Keeps Carla, adds Dani.
    await editComment(db, {
      actor: owner.actor,
      body: `Oi ${mention(carla, "Carla")} e ${mention(dani, "Dani")}`,
      commentId: id,
      now: later,
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    expect(await typesFor(db, dani.userId)).toEqual(["issue.mentioned"])
    // An edit that only keeps the mentions notifies nobody again.
    await editComment(db, {
      actor: owner.actor,
      body: `Olá ${mention(carla, "Carla")} e ${mention(dani, "Dani")}`,
      commentId: id,
      now: new Date("2026-10-20T12:10:00Z"),
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    expect(await typesFor(db, dani.userId)).toEqual(["issue.mentioned"])
    // Edits never notify the audience.
    expect(await typesFor(db, bruno.userId)).toEqual(["issue.commented"])
  })
})

describe("mentions in the issue description", () => {
  test("on creation the mentioned member is notified, the author never", async () => {
    const db = createMemoryDb()
    const { bruno, carla, owner } = await seed(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      description: `Para ${mention(carla, "Carla")} e ${mention(owner, "Ana")}`,
      now,
      teamId: owner.teamId,
      title: "Com menção",
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    expect(await typesFor(db, owner.userId)).toEqual([])
    expect(await typesFor(db, bruno.userId)).toEqual([])
    const [item] = (await listNotifications(db, carla.actor)).items
    expect(item?.issue?.id).toBe(created.id)
    expect(JSON.parse(item?.event.payload ?? "{}")).toEqual({
      source: "description",
    })
  })

  test("an edit notifies only the new mentions, instead of the description change", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)
    await updateIssueContent(db, {
      actor: owner.actor,
      description: `Para ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    // Bruno (creator) is the audience of the description change.
    expect(await typesFor(db, bruno.userId)).toEqual([
      "issue.description_changed",
    ])
    // Keeps Carla, adds Bruno: Bruno gets the mention, not a second
    // description change; Carla gets no second mention. The first mention
    // made her watch the card (DJA-442), so the edit reaches her as a
    // plain description change.
    await updateIssueContent(db, {
      actor: owner.actor,
      description: `Para ${mention(carla, "Carla")} e ${mention(bruno, "Bruno")}`,
      issueId: issue.id,
      now: later,
    })
    expect(await typesFor(db, carla.userId)).toEqual([
      "issue.mentioned",
      "issue.description_changed",
    ])
    expect(await typesFor(db, bruno.userId)).toEqual([
      "issue.description_changed",
      "issue.mentioned",
    ])
  })

  test("a title-only edit with mentions already there notifies no mention", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await updateIssueContent(db, {
      actor: owner.actor,
      description: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    await updateIssueContent(db, {
      actor: owner.actor,
      issueId: issue.id,
      now: later,
      title: "Novo título",
    })
    // The description (with her mention) did not change: no second
    // mention. The first one made her watch the card (DJA-442), so the
    // title change reaches her as such.
    expect(await typesFor(db, carla.userId)).toEqual([
      "issue.mentioned",
      "issue.title_changed",
    ])
  })
})

describe("mention events in the trails", () => {
  test("the issue activity and the workspace feed do not list them", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    const stored = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, issue.id),
          eq(activityEvent.type, "issue.mentioned"),
        ),
      )
    expect(stored).toHaveLength(1)
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(activity.map((row) => row.type)).not.toContain("issue.mentioned")
    const feed = await listWorkspaceActivity(db, owner.actor, {})
    expect(feed.items.map((row) => row.type)).not.toContain("issue.mentioned")
    expect(feed.items.map((row) => row.type)).toContain("issue.commented")
  })
})

describe("mentions through MCP", () => {
  const tool = (id: string) => {
    const found = ISSUE_TOOLS.find((candidate) => candidate.id === id)
    if (!found) throw new Error(`unknown tool ${id}`)
    return found
  }

  test("add_comment with a mention notifies the mentioned member", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const actor: McpActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["issues:write"],
    }
    const result = await runTool(
      tool("add_comment"),
      { actor, db },
      { body: `Oi ${mention(carla, "Carla")}`, issueId: issue.id },
    )
    expect(result.isError).not.toBe(true)
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    const [event] = await db
      .select({ actorKind: activityEvent.actorKind })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.mentioned"))
    expect(event?.actorKind).toBe("ai_agent")
  })

  test("update_issue_content with a new mention notifies it", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const actor: McpActor = {
      ...owner.actor,
      credentialId: "key_1",
      kind: "ai_agent",
      scopes: ["issues:write"],
    }
    await runTool(
      tool("update_issue_content"),
      { actor, db },
      { description: mention(carla, "Carla"), issueId: issue.id },
    )
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })
})

describe("mention events in the project feed", () => {
  test("are left out like in the issue trail", async () => {
    const db = createMemoryDb()
    const { carla, owner } = await seed(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Alpha",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      description: mention(carla, "Carla"),
      now,
      projectId: project.id,
      teamId: owner.teamId,
      title: "No projeto",
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
    const feed = await listProjectActivity(db, owner.actor, {
      projectId: project.id,
    })
    expect(feed.some((row) => row.issue?.id === created.id)).toBe(true)
    expect(feed.map((row) => row.type)).not.toContain("issue.mentioned")
  })
})

describe("mention fan-out guards", () => {
  async function mentionEventId(db: AppDatabase, issueId: string) {
    const [row] = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, issueId),
          eq(activityEvent.type, "issue.mentioned"),
        ),
      )
    if (!row) throw new Error("no mention event")
    return row.id
  }

  test("a write that only mentions its author records no mention event", async () => {
    const db = createMemoryDb()
    const { issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(owner, "Ana"),
      issueId: issue.id,
      now,
    })
    const rows = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.mentioned"))
    expect(rows).toEqual([])
  })

  test("mentionFanOut itself never notifies the actor, even when named", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    await mentionEventId(db, issue.id)
    // A mention event that lists the actor and Carla, fanned out: the
    // actor is refused by the statement itself; Carla gets a second row.
    const row = activityEventRow({
      actor: owner.actor,
      issueId: issue.id,
      now: later,
      type: "issue.mentioned",
    })
    await db.insert(activityEvent).values({
      ...row,
      payload: JSON.stringify({
        source: "comment",
        userIds: `${owner.userId},${carla.userId}`,
      }),
    })
    const fanOut = mentionFanOut(db, {
      actor: owner.actor,
      eventId: row.id,
      now: later,
    })
    await runAtomic(db, [...fanOut.statements])
    expect(await typesFor(db, owner.userId)).toEqual([])
    expect(await typesFor(db, carla.userId)).toEqual([
      "issue.mentioned",
      "issue.mentioned",
    ])
  })

  test("the generic fan-out never spreads a mention to the card's audience", async () => {
    const db = createMemoryDb()
    const { bruno, carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    const eventId = await mentionEventId(db, issue.id)
    const fanOut = notificationFanOutForEvent(db, {
      actor: owner.actor,
      eventId,
      now: later,
    })
    await runAtomic(db, [...fanOut.statements])
    // Bruno (creator) keeps only the comment notification.
    expect(await typesFor(db, bruno.userId)).toEqual(["issue.commented"])
  })
})

describe("one mention notification per person and per source", () => {
  const times = Array.from(
    { length: 8 },
    (_, minute) => new Date(Date.UTC(2026, 9, 20, 13, minute)),
  )

  test("removing and adding back a mention in a comment notifies once", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: `Oi ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now,
    })
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await editComment(db, {
        actor: owner.actor,
        body: `Oi (${cycle})`,
        commentId: id,
        now: times[cycle * 2],
      })
      await editComment(db, {
        actor: owner.actor,
        body: `Oi ${mention(carla, "Carla")} (${cycle})`,
        commentId: id,
        now: times[cycle * 2 + 1],
      })
    }
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })

  test("removing and adding back a mention in a description notifies once", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await updateIssueContent(db, {
        actor: owner.actor,
        description: `Para ${mention(carla, "Carla")} (${cycle})`,
        issueId: issue.id,
        now: times[cycle * 2],
      })
      await updateIssueContent(db, {
        actor: owner.actor,
        description: `Para ninguém (${cycle})`,
        issueId: issue.id,
        now: times[cycle * 2 + 1],
      })
    }
    // One mention; the rest reach her as a watcher (DJA-442).
    const types = await typesFor(db, carla.userId)
    expect(types.filter((type) => type === "issue.mentioned")).toHaveLength(1)
    expect(types.filter((type) => type !== "issue.mentioned")).toEqual(
      Array(5).fill("issue.description_changed"),
    )
  })

  test("the rule holds after the inbox row is deleted", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    await db.delete(notification).where(eq(notification.userId, carla.userId))
    await editComment(db, {
      actor: owner.actor,
      body: "sem menção",
      commentId: id,
      now: times[0],
    })
    await editComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      commentId: id,
      now: times[1],
    })
    expect(await typesFor(db, carla.userId)).toEqual([])
  })

  test("a new comment mentioning the same member is another source and notifies", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    await addComment(db, {
      actor: owner.actor,
      body: `De novo ${mention(carla, "Carla")}`,
      issueId: issue.id,
      now: later,
    })
    expect(await typesFor(db, carla.userId)).toEqual([
      "issue.mentioned",
      "issue.mentioned",
    ])
  })

  test("a member left out by the preference is notified when added later", async () => {
    // Only the ids a mention event notified are recorded: a member the
    // preference cut was not notified by that source yet.
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await setNotificationPreference(db, carla.actor, {
      enabled: false,
      event: "mentioned",
      now,
    })
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    await setNotificationPreference(db, carla.actor, {
      enabled: true,
      event: "mentioned",
      now: times[0],
    })
    await editComment(db, {
      actor: owner.actor,
      body: "sem menção",
      commentId: id,
      now: times[1],
    })
    await editComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      commentId: id,
      now: times[2],
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })

  test("two concurrent edits of a comment that both hold the mention notify once", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: "Oi",
      issueId: issue.id,
      now,
    })
    // The second edit reads "Oi", then the first edit adds Carla before
    // the second edit's batch: both bodies hold the mention.
    const interleaved = beforeFirstBatch(db, async () => {
      await editComment(db, {
        actor: owner.actor,
        body: `Oi ${mention(carla, "Carla")}`,
        commentId: id,
        now: times[0],
      })
    })
    await editComment(interleaved, {
      actor: owner.actor,
      body: `Olá ${mention(carla, "Carla")}`,
      commentId: id,
      now: times[1],
    })
    expect(await typesFor(db, carla.userId)).toEqual(["issue.mentioned"])
  })

  test("reordering more mentions than the cap adds none", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    const strangers = Array.from({ length: mentionUserIdsMax }, (_, index) =>
      formatMention({
        name: "X",
        userId: `stranger-${String(index).padStart(8, "0")}`,
      }),
    )
    const { id } = await addComment(db, {
      actor: owner.actor,
      body: [...strangers, mention(carla, "Carla")].join(" "),
      issueId: issue.id,
      now,
    })
    // Carla is past the cap: not notified by the comment.
    expect(await typesFor(db, carla.userId)).toEqual([])
    await editComment(db, {
      actor: owner.actor,
      body: [mention(carla, "Carla"), ...strangers].join(" "),
      commentId: id,
      now: later,
    })
    expect(await typesFor(db, carla.userId)).toEqual([])
  })

  test("the public payload of a mention shows only its source", async () => {
    const db = createMemoryDb()
    const { carla, issue, owner } = await seed(db)
    await addComment(db, {
      actor: owner.actor,
      body: mention(carla, "Carla"),
      issueId: issue.id,
      now,
    })
    const [row] = await db
      .select({ payload: activityEvent.payload })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.mentioned"))
    const stored = JSON.parse(row?.payload ?? "{}")
    expect(stored.userIds).toBe(carla.userId)
    expect(typeof stored.sourceId).toBe("string")
    expect(
      projectActivityPayload("issue.mentioned", row?.payload ?? ""),
    ).toEqual({
      source: "comment",
    })
  })
})
