import { Buffer } from "node:buffer"
import { eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { formatMention } from "@/lib/mentions"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  collabDocument,
  issue,
  issueSubscription,
  notification,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  checkpointIssueCollab,
  finalizeIssueCollab,
  listIssueCollabDescriptions,
  openIssueCollab,
} from "./collab-document"
import { createIssue, updateIssueContent } from "./issue"
import type { AppDatabase } from "./types"

const NOW = new Date("2026-10-29T12:00:00Z")
async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const other = await seedMember(db, {
    workspaceId: owner.workspaceId,
    role: "member",
  })
  const created = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "Collaboration",
    description: "base",
    now: NOW,
  })
  const checkpoint = (
    description: string,
    observedDescription = "base",
    actor = owner.actor,
    extra = {},
  ) =>
    checkpointIssueCollab(db, actor, {
      issueId: created.id,
      observedDescription,
      description,
      state: Buffer.from([1, 2]),
      generation: "generation-1",
      contributorUserIds: [actor.userId],
      mentionInserters: {},
      now: new Date(NOW.getTime() + 1000),
      ...extra,
    })
  return { db, owner, other, id: created.id, checkpoint }
}
async function dump(db: AppDatabase) {
  const tables = await db.all<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`,
  )
  const result: Record<string, unknown> = {}
  for (const { name } of tables)
    result[name] = await db.all(
      sql.raw(`select * from "${name}" order by rowid`),
    )
  return result
}
const mention = (userId: string) => formatMention({ userId, name: "Member" })

describe("openIssueCollab", () => {
  test("reads absent, matching and stale caches without writing any table", async () => {
    const f = await fixture()
    let before = await dump(f.db)
    expect(
      await openIssueCollab(f.db, f.owner.actor, { issueId: f.id }),
    ).toEqual({
      issueId: f.id,
      workspaceId: f.owner.workspaceId,
      description: "base",
      descriptionHash: await contentHash("base"),
      readOnly: false,
      cache: null,
      pendingFinalize: false,
    })
    expect(await dump(f.db)).toEqual(before)
    await f.checkpoint("next")
    before = await dump(f.db)
    const opened = await openIssueCollab(f.db, f.owner.actor, { issueId: f.id })
    expect(opened.cache).toEqual({
      state: Buffer.from([1, 2]),
      generation: "generation-1",
    })
    expect(opened.pendingFinalize).toBe(true)
    expect(await dump(f.db)).toEqual(before)
    await f.db
      .update(issue)
      .set({ description: "external" })
      .where(eq(issue.id, f.id))
    before = await dump(f.db)
    expect(
      (await openIssueCollab(f.db, f.owner.actor, { issueId: f.id })).cache,
    ).toBeNull()
    expect(await dump(f.db)).toEqual(before)
  })
  test("returns readOnly for trash and archive, and hides other workspaces", async () => {
    const f = await fixture()
    for (const field of ["deletedAt", "archivedAt"] as const) {
      await f.db
        .update(issue)
        .set({ deletedAt: null, archivedAt: null, [field]: NOW })
        .where(eq(issue.id, f.id))
      const before = await dump(f.db)
      expect(
        (await openIssueCollab(f.db, f.owner.actor, { issueId: f.id }))
          .readOnly,
      ).toBe(true)
      expect(await dump(f.db)).toEqual(before)
    }
    await expect(
      openIssueCollab(
        f.db,
        { ...f.owner.actor, workspaceId: "elsewhere" },
        { issueId: f.id },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(
      openIssueCollab(f.db, f.owner.actor, { issueId: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" })
  })
})

describe("checkpointIssueCollab", () => {
  test("writes normalized text, timestamp and cache silently; equal text only changes cache", async () => {
    const f = await fixture()
    const before = await dump(f.db)
    expect(await f.checkpoint(" next ")).toEqual({
      changed: true,
      descriptionHash: await contentHash("next"),
    })
    const after = await dump(f.db)
    for (const table of Object.keys(before).filter(
      (name) => !["issue", "collab_document"].includes(name),
    ))
      expect(after[table], table).toEqual(before[table])
    const row = await f.db.query.issue.findFirst({ where: eq(issue.id, f.id) })
    expect(row?.description).toBe("next")
    expect(row?.updatedAt).toEqual(new Date(NOW.getTime() + 1000))
    const cache = await f.db.query.collabDocument.findFirst()
    expect(cache?.baseMarkdownHash).toBe(await contentHash("next"))
    expect(cache?.state).toEqual(Buffer.from([1, 2]))
    expect(
      await f.checkpoint("next", "next", f.owner.actor, {
        now: new Date(NOW.getTime() + 2000),
        generation: "generation-2",
        state: Buffer.from([3]),
      }),
    ).toEqual({ changed: false, descriptionHash: await contentHash("next") })
    expect(
      (await f.db.query.issue.findFirst({ where: eq(issue.id, f.id) }))
        ?.updatedAt,
    ).toEqual(row?.updatedAt)
    expect((await f.db.query.collabDocument.findFirst())?.generation).toBe(
      "generation-2",
    )
  })
  test("stale observed text conflicts without writes, including a write inside the read/write window", async () => {
    const f = await fixture()
    const before = await dump(f.db)
    await expect(f.checkpoint("next", "stale")).rejects.toMatchObject({
      code: "CONFLICT",
      message: "errors.common.staleContent",
    })
    expect(await dump(f.db)).toEqual(before)
    let concurrent: unknown
    const raced = beforeFirstBatch(f.db, async () => {
      await f.db
        .update(issue)
        .set({ description: "concurrent" })
        .where(eq(issue.id, f.id))
      concurrent = await dump(f.db)
    })
    await expect(
      checkpointIssueCollab(raced, f.owner.actor, {
        issueId: f.id,
        observedDescription: "base",
        description: "mine",
        state: Buffer.from([9]),
        generation: "g",
        contributorUserIds: [f.owner.userId],
        mentionInserters: {},
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" })
    expect(await dump(f.db)).toEqual(concurrent)
  })
  test("refuses trash, archive and overlong text without writes", async () => {
    const f = await fixture()
    for (const [field, key] of [
      ["deletedAt", "errors.issue.deleted"],
      ["archivedAt", "errors.issue.archived"],
    ] as const) {
      await f.db
        .update(issue)
        .set({ deletedAt: null, archivedAt: null, [field]: NOW })
        .where(eq(issue.id, f.id))
      const before = await dump(f.db)
      await expect(f.checkpoint("next")).rejects.toMatchObject({ message: key })
      expect(await dump(f.db)).toEqual(before)
    }
    await f.db
      .update(issue)
      .set({ archivedAt: null, deletedAt: null })
      .where(eq(issue.id, f.id))
    await expect(f.checkpoint("x".repeat(20001))).rejects.toMatchObject({
      message: "errors.issue.descriptionTooLong",
    })
  })
  test("merges contributors and keeps first mention attribution across checkpoints", async () => {
    const f = await fixture()
    const a = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    const b = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    const text = mention(a.userId)
    await f.checkpoint(text, "base", f.owner.actor, {
      mentionInserters: { [a.userId]: f.owner.userId },
    })
    await f.checkpoint(`${text} ${mention(b.userId)}`, text, f.other.actor, {
      contributorUserIds: [f.other.userId, f.owner.userId],
      mentionInserters: {
        [a.userId]: f.other.userId,
        [b.userId]: f.other.userId,
      },
    })
    const cache = await f.db.query.collabDocument.findFirst()
    expect(JSON.parse(cache?.pending ?? "null")).toEqual({
      contributors: [f.owner.userId, f.other.userId],
      mentions: [
        { userId: a.userId, by: f.owner.userId },
        { userId: b.userId, by: f.other.userId },
      ],
    })
    expect(cache?.pendingVersion).toBe(2)
  })
  test("new mentions without a tracked inserter are written but never attributed, in the three markdown channels", async () => {
    const f = await fixture()
    const x = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    // Three channels where the mention exists only in the serialized
    // Markdown, so the hub's Yjs-level tracking never saw an
    // inserter for it — a literal block's raw text, a code-block language
    // that escapes the fence, a link href that escapes the link. The
    // checkpoint must write the text but must not attribute the mention to
    // its actor (which would notify the recipient in someone else's name).
    const channels: string[] = [
      `base\n\n${mention(x.userId)}`,
      `base\n\n\`\`\`\n\`\`\`\n\n${mention(x.userId)}\n\n\`\`\`\nx\n\`\`\``,
      `[base](https://a.example/)\n\n${mention(x.userId)}\n\n[x](https://b.example/)`,
    ]
    for (const [i, description] of channels.entries()) {
      if (i > 0)
        await updateIssueContent(f.db, {
          actor: f.owner.actor,
          issueId: f.id,
          description: "base",
        })
      await f.checkpoint(description)
      const row = await f.db.query.issue.findFirst({
        where: eq(issue.id, f.id),
      })
      // The text is written as-is, with the mention in it ...
      expect(row?.description).toBe(description)
      // ... but nothing is attributed: without a tracked inserter the
      // checkpoint must not fall back to its actor.
      const cache = await f.db.query.collabDocument.findFirst()
      expect(JSON.parse(cache?.pending ?? "null")).toEqual({
        contributors: [f.owner.userId],
        mentions: [],
      })
    }
    await finalizeIssueCollab(f.db, { issueId: f.id })
    expect(
      (await f.db.select().from(activityEvent)).filter(
        (e) => e.type === "issue.mentioned",
      ),
    ).toEqual([])
    expect(
      (await f.db.select().from(notification)).filter(
        (n) => n.userId === x.userId,
      ),
    ).toEqual([])
    expect(
      (await f.db.select().from(issueSubscription)).some(
        (s) => s.userId === x.userId,
      ),
    ).toBe(false)
  })
  test("a mention id that is an inherited Object.prototype key is written but never attributed, own or inherited", async () => {
    for (const id of ["constructor", "toString"]) {
      const f = await fixture()
      // The serialized Markdown carries the mention (a literal block), but
      // no tracked inserter has that id: a plain-object lookup would resolve
      // the inherited Object.prototype key to a function, which the old
      // `!== undefined` filter passed and JSON.stringify dropped from the
      // pending, poisoning the row for every later parse.
      await f.checkpoint(`base\n\n[@x](mention:${id})`, "base", f.owner.actor)
      const row = await f.db.query.issue.findFirst({
        where: eq(issue.id, f.id),
      })
      expect(row?.description).toBe(`base\n\n[@x](mention:${id})`)
      const cache = await f.db.query.collabDocument.findFirst()
      expect(JSON.parse(cache?.pending ?? "null")).toEqual({
        contributors: [f.owner.userId],
        mentions: [],
      })
      // Finalize over the row never throws and never notifies the id.
      expect(
        await finalizeIssueCollab(f.db, { issueId: f.id, now: NOW }),
      ).toEqual({ events: 1 })
      expect(
        (await f.db.select().from(activityEvent)).filter(
          (e) => e.type === "issue.mentioned",
        ),
      ).toEqual([])
    }
  })
  test("an own mention-inserter entry whose value is not a string is not attributed", async () => {
    const f = await fixture()
    const x = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    const inserters: Record<string, string> = {}
    Object.defineProperty(inserters, x.userId, {
      value: () => "not-a-string",
    })
    await f.checkpoint(mention(x.userId), "base", f.owner.actor, {
      mentionInserters: inserters,
    })
    const cache = await f.db.query.collabDocument.findFirst()
    expect(JSON.parse(cache?.pending ?? "null")).toEqual({
      contributors: [f.owner.userId],
      mentions: [],
    })
  })
})

describe("finalizeIssueCollab", () => {
  test("emits one description event per contributor with the normal watcher audience, excluding each author", async () => {
    const f = await fixture()
    const watcher = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    for (const id of [watcher.userId, f.other.userId])
      await f.db.insert(issueSubscription).values({
        workspaceId: f.owner.workspaceId,
        issueId: f.id,
        userId: id,
        state: "watching",
        createdAt: NOW,
        updatedAt: NOW,
      })
    await f.checkpoint("one")
    await f.checkpoint("two", "one", f.other.actor)
    const updatedAt = (
      await f.db.query.issue.findFirst({ where: eq(issue.id, f.id) })
    )?.updatedAt
    const beforeEvents = await f.db.select().from(activityEvent)
    expect(
      await finalizeIssueCollab(f.db, { issueId: f.id, now: NOW }),
    ).toEqual({ events: 2 })
    const events = (await f.db.select().from(activityEvent)).filter(
      (e) => !beforeEvents.some((old) => old.id === e.id),
    )
    expect(
      events.map((e) => [
        e.type,
        e.actorUserId,
        e.actorKind,
        e.actorCredentialId,
      ]),
    ).toEqual([
      ["issue.description_changed", f.owner.userId, "human", null],
      ["issue.description_changed", f.other.userId, "human", null],
    ])
    const notifications = await f.db.select().from(notification)
    for (const event of events) {
      expect(
        notifications
          .filter((n) => n.activityEventId === event.id)
          .map((n) => n.userId)
          .sort(),
      ).toEqual(
        [
          watcher.userId,
          ...(event.actorUserId === f.owner.userId
            ? [f.other.userId]
            : [f.owner.userId]),
        ].sort(),
      )
    }
    expect(
      (await f.db.query.issue.findFirst({ where: eq(issue.id, f.id) }))
        ?.updatedAt,
    ).toEqual(updatedAt)
    const cache = await f.db.query.collabDocument.findFirst()
    expect(JSON.parse(cache?.pending ?? "null")).toEqual({
      contributors: [],
      mentions: [],
    })
    expect(cache?.pendingVersion).toBe(3)
    const snapshot = await dump(f.db)
    expect(await finalizeIssueCollab(f.db, { issueId: f.id })).toEqual({
      events: 0,
    })
    expect(await dump(f.db)).toEqual(snapshot)
  })
  test("attributes mentions to their inserters, ties sourceEventId and preserves ignoring during auto-watch", async () => {
    const f = await fixture()
    const a = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    const b = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    await f.db.insert(issueSubscription).values({
      workspaceId: f.owner.workspaceId,
      issueId: f.id,
      userId: a.userId,
      state: "ignoring",
      createdAt: NOW,
      updatedAt: NOW,
    })
    await f.checkpoint(mention(a.userId), "base", f.owner.actor, {
      mentionInserters: { [a.userId]: f.owner.userId },
    })
    await f.checkpoint(
      `${mention(a.userId)} ${mention(b.userId)}`,
      mention(a.userId),
      f.other.actor,
      { mentionInserters: { [b.userId]: f.other.userId } },
    )
    await finalizeIssueCollab(f.db, { issueId: f.id })
    const events = await f.db.select().from(activityEvent)
    const mentioned = events.filter((e) => e.type === "issue.mentioned")
    expect(mentioned).toHaveLength(2)
    for (const [by, recipient] of [
      [f.owner.userId, a.userId],
      [f.other.userId, b.userId],
    ]) {
      const event = mentioned.find((e) => e.actorUserId === by)
      const descriptionEvent = events.find(
        (e) => e.type === "issue.description_changed" && e.actorUserId === by,
      )
      expect(JSON.parse(event?.payload ?? "null")).toEqual({
        source: "description",
        sourceId: f.id,
        sourceEventId: descriptionEvent?.id,
        userIds: recipient,
      })
      const rows = (await f.db.select().from(notification)).filter(
        (n) => n.activityEventId === event?.id,
      )
      expect(rows.map((n) => n.userId)).toEqual([recipient])
    }
    const subscriptions = await f.db.select().from(issueSubscription)
    expect(subscriptions.find((s) => s.userId === a.userId)?.state).toBe(
      "ignoring",
    )
    expect(subscriptions.find((s) => s.userId === b.userId)?.state).toBe(
      "watching",
    )
  })
  test("does not notify a removed mention or repeat a mention from historical events", async () => {
    const f = await fixture()
    const removed = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    const old = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.id,
      description: mention(old.userId),
    })
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.id,
      description: "base",
    })
    await f.checkpoint(`${mention(removed.userId)} ${mention(old.userId)}`)
    await f.checkpoint(
      mention(old.userId),
      `${mention(removed.userId)} ${mention(old.userId)}`,
    )
    const before = (await f.db.select().from(activityEvent)).filter(
      (e) => e.type === "issue.mentioned",
    )
    await finalizeIssueCollab(f.db, { issueId: f.id })
    expect(
      (await f.db.select().from(activityEvent)).filter(
        (e) => e.type === "issue.mentioned",
      ),
    ).toEqual(before)
    expect(
      (await f.db.select().from(issueSubscription)).some(
        (s) => s.userId === removed.userId,
      ),
    ).toBe(false)
  })
  test.each(["left", "banned"])(
    "keeps the description history but suppresses mentions from an inserter who is %s",
    async (status) => {
      const f = await fixture()
      const recipient = await seedMember(f.db, {
        role: "member",
        workspaceId: f.owner.workspaceId,
      })
      await f.checkpoint(mention(recipient.userId), "base", f.other.actor)
      if (status === "left")
        await f.db
          .delete(workspaceMembership)
          .where(eq(workspaceMembership.userId, f.other.userId))
      else
        await f.db
          .update(user)
          .set({ banned: true })
          .where(eq(user.id, f.other.userId))
      await finalizeIssueCollab(f.db, { issueId: f.id })
      expect(
        (await f.db.select().from(activityEvent))
          .filter((e) => e.type === "issue.description_changed")
          .map((e) => e.actorUserId),
      ).toEqual([f.other.userId])
      expect(
        (await f.db.select().from(activityEvent)).filter(
          (e) => e.type === "issue.mentioned",
        ),
      ).toEqual([])
      expect(
        (await f.db.select().from(issueSubscription)).some(
          (s) => s.userId === recipient.userId,
        ),
      ).toBe(false)
    },
  )
  test("caps mentions across checkpoints at 50 in arrival order", async () => {
    const f = await fixture()
    const ids: string[] = []
    for (let i = 0; i < 51; i++)
      ids.push(
        (
          await seedMember(f.db, {
            role: "member",
            workspaceId: f.owner.workspaceId,
          })
        ).userId,
      )
    const first = ids.slice(0, 30).map(mention).join(" ")
    await f.checkpoint(first, "base", f.owner.actor, {
      mentionInserters: Object.fromEntries(
        ids.slice(0, 30).map((id) => [id, f.owner.userId]),
      ),
    })
    await f.checkpoint(ids.map(mention).join(" "), first, f.other.actor, {
      mentionInserters: Object.fromEntries(
        ids.slice(30).map((id) => [id, f.other.userId]),
      ),
    })
    await finalizeIssueCollab(f.db, { issueId: f.id })
    const events = (await f.db.select().from(activityEvent)).filter(
      (e) => e.type === "issue.mentioned",
    )
    const recipients = events.flatMap((e) =>
      JSON.parse(e.payload).userIds.split(","),
    )
    expect(recipients.sort()).toEqual(ids.slice(0, 50).sort())
    expect(
      (await f.db.select().from(issueSubscription)).map((s) => s.userId).sort(),
    ).toEqual(ids.slice(0, 50).sort())
  })
  test("adds an inserter absent from the contributor list, and skips nonexistent users", async () => {
    const f = await fixture()
    const recipient = await seedMember(f.db, {
      role: "member",
      workspaceId: f.owner.workspaceId,
    })
    await f.checkpoint(mention(recipient.userId), "base", f.owner.actor, {
      contributorUserIds: [f.owner.userId, "missing-user"],
      mentionInserters: { [recipient.userId]: f.other.userId },
    })
    expect(await finalizeIssueCollab(f.db, { issueId: f.id })).toEqual({
      events: 2,
    })
    const events = await f.db.select().from(activityEvent)
    expect(
      events
        .filter((e) => e.type === "issue.description_changed")
        .map((e) => e.actorUserId),
    ).toEqual([f.owner.userId, f.other.userId])
    expect(events.find((e) => e.type === "issue.mentioned")?.actorUserId).toBe(
      f.other.userId,
    )
  })
  test("two finalizers racing inside the read/write window emit only once", async () => {
    const f = await fixture()
    await f.checkpoint("next")
    const raced = beforeFirstBatch(f.db, async () => {
      expect(await finalizeIssueCollab(f.db, { issueId: f.id })).toEqual({
        events: 1,
      })
    })
    expect(await finalizeIssueCollab(raced, { issueId: f.id })).toEqual({
      events: 0,
    })
    expect(
      (await f.db.select().from(activityEvent)).filter(
        (e) => e.type === "issue.description_changed",
      ),
    ).toHaveLength(1)
    expect((await f.db.query.collabDocument.findFirst())?.pendingVersion).toBe(
      2,
    )
  })
  test("an empty pending session changes no table", async () => {
    const f = await fixture()
    let before = await dump(f.db)
    expect(await finalizeIssueCollab(f.db, { issueId: f.id })).toEqual({
      events: 0,
    })
    expect(await dump(f.db)).toEqual(before)
    await f.checkpoint("base", "base", f.owner.actor, {
      contributorUserIds: [],
    })
    before = await dump(f.db)
    expect(await finalizeIssueCollab(f.db, { issueId: f.id })).toEqual({
      events: 0,
    })
    expect(await dump(f.db)).toEqual(before)
  })
  test("a poisoned pending row is healed by open, checkpoint and finalize, which discard only the invalid mentions", async () => {
    const f = await fixture()
    // The row the pre-fix checkpoint wrote for a mention whose id is an
    // inherited Object.prototype key: `by` was a function that
    // JSON.stringify dropped, leaving a partial entry the strict parse
    // refuses.
    const poisoned = JSON.stringify({
      contributors: [f.owner.userId],
      mentions: [{ userId: "constructor" }],
    })
    await f.checkpoint("base\n\n[@x](mention:constructor)", "base")
    await f.db
      .update(collabDocument)
      .set({ pending: poisoned })
      .where(eq(collabDocument.targetId, f.id))
    // openIssueCollab reads the row without refusing the issue ...
    expect(
      (await openIssueCollab(f.db, f.owner.actor, { issueId: f.id }))
        .pendingFinalize,
    ).toBe(true)
    // ... the next checkpoint succeeds and rewrites the row without the
    // invalid mention (self-heal) ...
    const result = await f.checkpoint(
      "next",
      "base\n\n[@x](mention:constructor)",
    )
    expect(result.discardedMentions).toBe(1)
    let cache = await f.db.query.collabDocument.findFirst()
    expect(JSON.parse(cache?.pending ?? "null")).toEqual({
      contributors: [f.owner.userId],
      mentions: [],
    })
    // ... and a finalize over a poisoned row discards the mention, emits
    // the contributor event and clears the row.
    await f.db
      .update(collabDocument)
      .set({ pending: poisoned })
      .where(eq(collabDocument.targetId, f.id))
    expect(
      await finalizeIssueCollab(f.db, { issueId: f.id, now: NOW }),
    ).toMatchObject({ events: 1, discardedMentions: 1 })
    cache = await f.db.query.collabDocument.findFirst()
    expect(JSON.parse(cache?.pending ?? "null")).toEqual({
      contributors: [],
      mentions: [],
    })
    expect(
      (await f.db.select().from(activityEvent)).filter(
        (e) => e.type === "issue.mentioned",
      ),
    ).toEqual([])
    expect(
      (await f.db.select().from(activityEvent)).filter(
        (e) => e.type === "issue.description_changed",
      ),
    ).toHaveLength(1)
  })
})

test("finalization re-reads text changed after its read even when pendingVersion stays equal", async () => {
  const f = await fixture()
  const recipient = await seedMember(f.db, {
    role: "member",
    workspaceId: f.owner.workspaceId,
  })
  await f.checkpoint(mention(recipient.userId))
  const raced = beforeFirstBatch(f.db, async () => {
    await f.checkpoint("removed", mention(recipient.userId))
  })
  expect(await finalizeIssueCollab(raced, { issueId: f.id })).toEqual({
    events: 1,
  })
  expect(
    (await f.db.select().from(activityEvent)).filter(
      (e) => e.type === "issue.mentioned",
    ),
  ).toEqual([])
})

test("checkpoint retries its pending merge when another cache-only checkpoint wins inside the window", async () => {
  const f = await fixture()
  await f.checkpoint("base")
  const raced = beforeFirstBatch(f.db, async () => {
    await f.checkpoint("base", "base", f.other.actor)
  })
  await checkpointIssueCollab(raced, f.owner.actor, {
    issueId: f.id,
    description: "next",
    observedDescription: "base",
    state: Buffer.from([4]),
    generation: "g",
    contributorUserIds: [f.owner.userId],
    mentionInserters: {},
  })
  const cache = await f.db.query.collabDocument.findFirst()
  expect(JSON.parse(cache?.pending ?? "null").contributors).toEqual([
    f.owner.userId,
    f.other.userId,
  ])
  expect(cache?.baseMarkdownHash).toBe(await contentHash("next"))
})

test("mentions of the checkpoint actor by another contributor notify and auto-watch that actor", async () => {
  const f = await fixture()
  await f.checkpoint(mention(f.owner.userId), "base", f.owner.actor, {
    contributorUserIds: [f.other.userId],
    mentionInserters: { [f.owner.userId]: f.other.userId },
  })
  await finalizeIssueCollab(f.db, { issueId: f.id })
  const mentions = (await f.db.select().from(activityEvent)).filter(
    (event) => event.type === "issue.mentioned",
  )
  expect(mentions).toHaveLength(1)
  expect(mentions[0].actorUserId).toBe(f.other.userId)
  expect(JSON.parse(mentions[0].payload)).toMatchObject({
    source: "description",
    sourceId: f.id,
    userIds: f.owner.userId,
  })
  expect(
    (await f.db.select().from(notification))
      .filter((row) => row.activityEventId === mentions[0].id)
      .map((row) => row.userId),
  ).toEqual([f.owner.userId])
  expect(
    (await f.db.select().from(issueSubscription))
      .filter((row) => row.userId === f.owner.userId)
      .map((row) => row.state),
  ).toEqual(["watching"])
})

test("self-mentions by the real contributor do not notify or auto-watch them", async () => {
  const f = await fixture()
  await f.checkpoint(mention(f.other.userId), "base", f.owner.actor, {
    contributorUserIds: [f.other.userId],
    mentionInserters: { [f.other.userId]: f.other.userId },
  })
  expect(
    JSON.parse((await f.db.query.collabDocument.findFirst())?.pending ?? "null")
      .mentions,
  ).toEqual([])
  await finalizeIssueCollab(f.db, { issueId: f.id })
  expect(
    (await f.db.select().from(activityEvent)).filter(
      (event) => event.type === "issue.mentioned",
    ),
  ).toEqual([])
  expect(
    (await f.db.select().from(notification)).filter(
      (row) => row.userId === f.other.userId,
    ),
  ).toEqual([])
  expect(
    (await f.db.select().from(issueSubscription)).filter(
      (row) => row.userId === f.other.userId,
    ),
  ).toEqual([])
})

test("system description polling deduplicates IDs and reads every room in a single query", async () => {
  const queries: string[] = []
  const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
  const a = await seedOwner(db),
    b = await seedOwner(db)
  const first = await createIssue(db, {
    actor: a.actor,
    teamId: a.teamId,
    title: "first",
    description: "base",
  })
  const second = await createIssue(db, {
    actor: b.actor,
    teamId: b.teamId,
    title: "second",
    description: "Unicode ✓",
  })
  queries.length = 0
  expect(await listIssueCollabDescriptions(db, [])).toEqual([])
  expect(queries).toHaveLength(0)
  const rows = await listIssueCollabDescriptions(db, [
    first.id,
    second.id,
    first.id,
    "missing",
  ])
  expect(rows.sort((x, y) => x.issueId.localeCompare(y.issueId))).toEqual(
    [
      {
        issueId: first.id,
        description: "base",
        descriptionHash: await contentHash("base"),
      },
      {
        issueId: second.id,
        description: "Unicode ✓",
        descriptionHash: await contentHash("Unicode ✓"),
      },
    ].sort((x, y) => x.issueId.localeCompare(y.issueId)),
  )
  expect(queries).toHaveLength(1)
  expect(queries[0].startsWith("select")).toBe(true)
})
