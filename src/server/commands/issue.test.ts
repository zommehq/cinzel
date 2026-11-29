import { and, eq, inArray, isNotNull } from "drizzle-orm"
import { afterEach, describe, expect, test, vi } from "vitest"
import { issueListLimitMax, issueQuerySchema } from "@/lib/issue-query"
import { formatMention } from "@/lib/mentions"
import { contentHash } from "@/server/content-hash"
import { generateId } from "@/server/db/id"
import {
  activityEvent,
  comment as commentTable,
  issueKeyAlias,
  issueLabel,
  issueRelation,
  issue as issueTable,
  label,
  notification,
  project as projectTable,
  team,
  workspaceMembership,
} from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import {
  createMemoryDb,
  loadMigrationSql,
  loadMigrationSqlSince,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import type { WorkspaceActor } from "./actor"
import { createArtifact } from "./artifact"
import { completeCycle, createCycle, setIssueCycle } from "./cycle"
import {
  activityEventRow,
  addComment,
  archiveIssue,
  assignIssue,
  createIssue,
  deleteComment,
  deleteIssue,
  editComment,
  getIssue,
  listActivity,
  listComments,
  listInbox,
  listIssues,
  moveIssuesToTeam,
  recordActivity,
  resolveIssueIdByKey,
  searchCommandMenu,
  searchIssues,
  setIssueMilestone,
  setIssueParent,
  updateIssueContent,
  updateIssueDueDate,
  updateIssueEstimate,
  updateIssuePriority,
  updateIssueStatus,
} from "./issue"
import { createLabel, setIssueLabels } from "./label"
import { removeMember } from "./membership"
import { createMilestone } from "./milestone"
import { createProject, setIssueProject } from "./project"
import { addIssueRelation } from "./relation"
import type { AppDatabase } from "./types"
import { createTeam, createWorkspaceWithOwner, requireActor } from "./workspace"

/** Runs `interleave` right before the command's first atomic batch begins. */
function beforeFirstBatch(db: AppDatabase, interleave: () => Promise<void>) {
  let interleaved = false
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        if (!interleaved) {
          interleaved = true
          await interleave()
        }
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

/** Runs an interleave before each of the command's retry batches. */
function beforeEveryBatch(
  db: AppDatabase,
  interleave: (attempt: number) => Promise<void>,
) {
  let runCount = 0
  let attempt = 0
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        if (runCount % 2 === 0 && attempt < 3) {
          await interleave(attempt)
          attempt += 1
        }
        runCount += 1
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

// Embeddings-enabled env for the search tests: the fake provider keeps the
// semantic pass deterministic and offline.
const searchEnv: AppEnv = {
  AI_PROVIDER: "fake",
  APP_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
  ENV: "test",
}

/**
 * The statements of the bounded title scan, by shape: the only `issue`
 * read ordered by `rowid desc` that is neither a key/LIKE pass (no `like`),
 * nor the number pass (no `number`), nor the embeddings refresh (no
 * `embedding`, no `id asc`) — the scan's limit is a bound parameter, so it
 * is recognized by the query text, not by a literal.
 */
function scanQueries(statements: readonly string[]) {
  return statements.filter(
    (query) =>
      query.includes("rowid desc") &&
      !query.includes("like") &&
      !query.includes('"number"') &&
      !query.includes("embedding"),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("issue commands", () => {
  test("hashes exact UTF-8 content", async () => {
    await expect(contentHash("")).resolves.toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    )
    await expect(contentHash("café")).resolves.toBe(
      "850f7dc43910ff890f8879c0ed26fe697c93a067ad93a7d50f466a7028a9bf4e",
    )
  })

  test("creates sequential keys inside the team", async () => {
    // Mutation captured: skipping issueSequence increment would duplicate PLA-1.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const first = await createIssue(db, {
      actor,
      teamId,
      title: "Primeira issue",
    })
    const second = await createIssue(db, {
      actor,
      teamId,
      title: "Segunda issue",
    })
    expect(first.key).toBe("PLA-1")
    expect(second.key).toBe("PLA-2")
    const listed = await listIssues(db, actor)
    expect(listed.map((row) => row.key).sort()).toEqual(["PLA-1", "PLA-2"])
  })

  test("allocates unique sequential keys for concurrent issue creates", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)

    const created = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        createIssue(db, {
          actor,
          teamId,
          title: `Concurrent issue ${index + 1}`,
        }),
      ),
    )

    expect(created.map((row) => row.number).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ])
    expect(new Set(created.map((row) => row.key))).toHaveLength(8)
  })

  test("rejects invalid status and does not persist it", async () => {
    // Mutation captured: dropping isIssueStatus would store "blocked".
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Status check",
    })
    await expect(
      updateIssueStatus(db, {
        actor,
        issueId: created.id,
        status: "blocked",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    const loaded = await getIssue(db, { actor, issueId: created.id })
    expect(loaded.status).toBe("todo")
  })

  test("outsider cannot read or update another workspace issue", async () => {
    // Mutation captured: dropping workspaceId filter would leak issues.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Privada",
    })
    const outsider = await seedOutsider(db)
    await expect(
      requireActor(db, {
        userId: outsider.userId,
        workspaceId: owner.workspaceId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await expect(
      getIssue(db, { actor: other.actor, issueId: created.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      updateIssueStatus(db, {
        actor: other.actor,
        issueId: created.id,
        status: "done",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("comment is append-only activity", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Comentar",
    })
    const comment = await addComment(db, {
      actor,
      body: "Vamos fazer",
      issueId: created.id,
    })
    expect(comment.id).toBeTruthy()
  })

  test("oversized comment is refused before anything is persisted", async () => {
    // Mutation captured (SEC-F23-01): trimming without a ceiling would let a
    // key with issues:write persist unbounded bodies, 120 per minute.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, { actor, teamId, title: "Limite" })
    await expect(
      addComment(db, { actor, body: "x".repeat(20_001), issueId: created.id }),
    ).rejects.toMatchObject({ key: "errors.comment.bodyTooLong" })
    // Whitespace does not count: the trimmed body is what is measured.
    const accepted = await addComment(db, {
      actor,
      body: `  ${"x".repeat(20_000)}  `,
      issueId: created.id,
    })
    expect(accepted.id).toBeTruthy()
    const events = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.commented"))
    expect(events).toHaveLength(1)
  })

  test("empty title is refused", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    await expect(
      createIssue(db, { actor, teamId, title: "   " }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("oversized description is refused before the key is allocated", async () => {
    // Mutation captured: trimming without the length check would persist a 20k+ description and burn PLA-1.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    await expect(
      createIssue(db, {
        actor,
        description: "x".repeat(20_001),
        teamId,
        title: "Descrição gigante",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    const created = await createIssue(db, {
      actor,
      description: "  ok  ",
      teamId,
      title: "Depois da recusa",
    })
    expect(created.key).toBe("PLA-1")
    const loaded = await getIssue(db, { actor, issueId: created.id })
    expect(loaded.description).toBe("ok")
  })

  test("repeating the current status does not append activity", async () => {
    // Mutation captured: recording status_changed on a no-op fill would spam the inbox.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "No-op",
    })
    const before = await listActivity(db, { actor, issueId: created.id })
    await updateIssueStatus(db, {
      actor,
      issueId: created.id,
      status: "todo",
    })
    const after = await listActivity(db, { actor, issueId: created.id })
    expect(after).toHaveLength(before.length)
  })

  test("assigns only workspace members", async () => {
    // Mutation captured: skipping membership check would assign an outsider.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Atribuir",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: owner.userId,
      issueId: created.id,
    })
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(loaded.assigneeUserId).toBe(owner.userId)
    expect(loaded.assigneeName).toBe("Owner")
    const outsider = await seedOutsider(db)
    await expect(
      assignIssue(db, {
        actor: owner.actor,
        assigneeUserId: outsider.userId,
        issueId: created.id,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })

  test("a member removed between the membership check and the write is not assigned", async () => {
    // Mutation captured: an unconditional update after the lookup would leave
    // the issue pointing at a non-member once the removal commits.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Atribuir a quem saiu",
    })
    // The removal lands right after `assignIssue` has seen the membership
    // (once: the re-check after the missed claim must find it gone).
    const memberships = db.query.workspaceMembership
    let removed = false
    const query = {
      ...db.query,
      workspaceMembership: {
        findFirst: async (
          ...args: Parameters<typeof memberships.findFirst>
        ) => {
          const row = await memberships.findFirst(...args)
          if (!removed) {
            removed = true
            await removeMember(db, {
              actor: owner.actor,
              userId: member.userId,
            })
          }
          return row
        },
      },
    }
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "query") return query
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      },
    }) as AppDatabase

    await expect(
      assignIssue(raced, {
        actor: owner.actor,
        assigneeUserId: member.userId,
        issueId: created.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.assigneeNotMember" })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ assigneeUserId: null })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => row.type)).toEqual(["issue.created"])
  })

  test("inbox lists this workspace activity and hides others", async () => {
    // Mutation captured: dropping workspaceId filter would leak another team's events.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Visível na inbox",
    })
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "De outro workspace",
    })
    const inbox = await listInbox(db, owner.actor)
    expect(inbox.map((row) => row.issueTitle)).toEqual(["Visível na inbox"])
    expect(inbox[0]?.type).toBe("issue.created")
  })

  test("inbox skips workspace-level events, which carry no issue", async () => {
    // Mutation captured: a left join (or no issueId filter) would surface
    // member/invite events as issue rows with an empty key and title.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Com issue",
    })
    await recordActivity(db, {
      actor: owner.actor,
      now: new Date(),
      payload: { previousRole: "member", role: "admin" },
      target: { id: owner.userId, type: "member" },
      type: "member.role_changed",
    })
    const stored = await db
      .select({
        issueId: activityEvent.issueId,
        targetId: activityEvent.targetId,
      })
      .from(activityEvent)
      .where(eq(activityEvent.type, "member.role_changed"))
    expect(stored).toEqual([{ issueId: null, targetId: owner.userId }])
    const inbox = await listInbox(db, owner.actor)
    expect(inbox.map((row) => [row.issueId, row.type])).toEqual([
      [created.id, "issue.created"],
    ])
    // Issue events keep pointing at their issue through the target columns.
    const [issueEvent] = await db
      .select({
        targetId: activityEvent.targetId,
        targetType: activityEvent.targetType,
      })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, created.id))
    expect(issueEvent).toEqual({ targetId: created.id, targetType: "issue" })
  })

  test("edits title and description and records one event per field", async () => {
    // Mutation captured: dropping the update write would keep the stale title on the detail page.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Título antigo",
    })
    await updateIssueContent(db, {
      actor,
      description: "  Critérios de aceite  ",
      issueId: created.id,
      title: "  Título novo  ",
    })
    const loaded = await getIssue(db, { actor, issueId: created.id })
    expect(loaded.title).toBe("Título novo")
    expect(loaded.description).toBe("Critérios de aceite")
    const activity = await listActivity(db, { actor, issueId: created.id })
    expect(activity.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.title_changed",
      "issue.description_changed",
    ])
  })

  test("rejects a description save based on stale content", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const { actor, teamId } = owner
    const member = await seedMember(db, {
      name: "Mentioned",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor,
      description: "base",
      teamId,
      title: "Stale base",
    })
    const expectedDescriptionHash = await contentHash("base")
    const validDescription = `winner ${formatMention({ name: "Mentioned", userId: member.userId })}`
    await updateIssueContent(db, {
      actor,
      description: validDescription,
      expectedDescriptionHash,
      issueId: created.id,
    })
    const before = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.issueId, created.id))
    const notificationsBefore = await db
      .select()
      .from(notification)
      .where(eq(notification.userId, member.userId))
    expect(notificationsBefore).toHaveLength(1)
    expect(before.map((event) => event.type)).toContain("issue.mentioned")
    await expect(
      updateIssueContent(db, {
        actor,
        description: `stale overwrite ${formatMention({ name: "Mentioned", userId: member.userId })}`,
        expectedDescriptionHash,
        issueId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getIssue(db, { actor, issueId: created.id }),
    ).resolves.toMatchObject({
      description: validDescription,
    })
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, created.id)),
    ).toEqual(before)
    expect(
      await db
        .select()
        .from(notification)
        .where(eq(notification.userId, member.userId)),
    ).toEqual(notificationsBefore)
  })

  test("rejects a stale description after a concurrent write wins the CAS", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      description: "base",
      teamId,
      title: "Racing base",
    })
    const expectedDescriptionHash = await contentHash("base")
    const raced = beforeFirstBatch(db, async () => {
      await updateIssueContent(db, {
        actor,
        description: "winner",
        issueId: created.id,
      })
    })
    await expect(
      updateIssueContent(raced, {
        actor,
        description: "stale overwrite",
        expectedDescriptionHash,
        issueId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.staleContent",
      status: 409,
    })
    await expect(
      getIssue(db, { actor, issueId: created.id }),
    ).resolves.toMatchObject({
      description: "winner",
    })
    expect(
      (await listActivity(db, { actor, issueId: created.id })).map(
        (row) => row.type,
      ),
    ).toEqual(["issue.created", "issue.description_changed"])
  })

  test("ignores a stale description hash when no description is supplied", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      description: "current",
      teamId,
      title: "Original",
    })
    await updateIssueContent(db, {
      actor,
      description: "newer",
      issueId: created.id,
    })
    await updateIssueContent(db, {
      actor,
      expectedDescriptionHash: await contentHash("current"),
      issueId: created.id,
      title: "Renamed",
    })
    await expect(
      getIssue(db, { actor, issueId: created.id }),
    ).resolves.toMatchObject({
      description: "newer",
      title: "Renamed",
    })
  })

  test("stores title changes without copying hostile title text", async () => {
    // Mutation captured: serializing issue.title_changed input directly persists the prior and next titles.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Initial title",
    })
    const marker = "hostile-title-marker"
    await updateIssueContent(db, {
      actor,
      issueId: created.id,
      title: `${marker}-new`,
    })
    const event = await db.query.activityEvent.findFirst({
      where: eq(activityEvent.type, "issue.title_changed"),
    })
    expect(event).toMatchObject({
      actorUserId: actor.userId,
      targetId: created.id,
      targetType: "issue",
      type: "issue.title_changed",
    })
    expect(JSON.parse(event?.payload ?? "null")).toEqual({})
    expect(JSON.stringify(event)).not.toContain(marker)
  })

  test("the row helper stores only exact fields and fails closed on unknown event types", async () => {
    // Mutation captured: serializing nested, typo-cased, or unknown payload fields persists unreviewed input.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      teamId,
      title: "Helper payload",
    })
    const marker = "nested-hostile-marker"
    const valid = activityEventRow({
      actor,
      issueId: created.id,
      now: new Date("2026-09-28T12:00:00.000Z"),
      payload: {
        From: marker,
        from: "todo",
        nested: { marker },
        to: "in_progress",
        To: marker,
      },
      type: "issue.status_changed",
    })
    const unknown = activityEventRow({
      actor,
      issueId: created.id,
      now: new Date("2026-09-28T12:00:01.000Z"),
      payload: { nested: { marker }, narrative: marker },
      type: "future.hostile_event",
    })
    await db.insert(activityEvent).values([valid, unknown])
    const rows = await db.query.activityEvent.findMany({
      where: eq(activityEvent.issueId, created.id),
    })
    const stored = rows.filter((row) => row.type !== "issue.created")
    const statusEvent = stored.find(
      (row) => row.type === "issue.status_changed",
    )
    const unknownEvent = stored.find(
      (row) => row.type === "future.hostile_event",
    )
    expect(stored).toHaveLength(2)
    expect(JSON.parse(statusEvent?.payload ?? "null")).toEqual({
      from: "todo",
      to: "in_progress",
    })
    expect(JSON.parse(unknownEvent?.payload ?? "null")).toEqual({})
    expect(stored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorUserId: actor.userId,
          targetId: created.id,
          type: "future.hostile_event",
        }),
        expect.objectContaining({
          actorUserId: actor.userId,
          targetId: created.id,
          type: "issue.status_changed",
        }),
      ]),
    )
    expect(JSON.stringify(stored)).not.toContain(marker)
  })

  test("member removal keeps previous assignee id for SQL fan-out", async () => {
    // Mutation captured: dropping previousAssigneeUserId prevents the removal fan-out query from finding unassignments.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Assignment metadata",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: member.userId,
      issueId: created.id,
    })
    await removeMember(db, {
      actor: owner.actor,
      userId: member.userId,
    })
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.issueId, created.id),
    })
    const assignment = events
      .filter((event) => event.type === "issue.assigned")
      .at(-1)
    expect(assignment).toMatchObject({
      actorUserId: owner.userId,
      targetId: created.id,
      type: "issue.assigned",
    })
    expect(JSON.parse(assignment?.payload ?? "null")).toEqual({
      assigneeUserId: "",
      previousAssigneeUserId: member.userId,
    })
  })

  test("projects legacy event payloads in the issue history", async () => {
    // Mutation captured: returning an old event payload unchanged leaks free text and keys into the issue detail history.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "History projection",
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: new Date("2026-09-22T12:00:00Z"),
      id: "legacy-issue-history-event",
      issueId: created.id,
      payload: JSON.stringify({
        from: "todo",
        nested: { marker: "secret-nested" },
        note: "secret-free-text",
        to: "in_progress",
        url: "https://example.invalid/path?token=secret-query",
      }),
      targetId: created.id,
      targetType: "issue",
      type: "issue.status_changed",
      workspaceId: owner.workspaceId,
    })
    await db.insert(activityEvent).values({
      actorKind: "human",
      actorUserId: owner.userId,
      createdAt: new Date("2026-09-22T12:01:00Z"),
      id: "legacy-issue-draft-event",
      issueId: created.id,
      payload: JSON.stringify({
        draftId: "private-draft-id",
        runId: "550e8400-e29b-41d4-a716-446655440009",
        title: "private generated content",
      }),
      targetId: created.id,
      targetType: "issue",
      type: "agent_draft.applied",
      workspaceId: owner.workspaceId,
    })

    const history = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    const event = history.find((row) => row.id === "legacy-issue-history-event")
    expect(JSON.stringify(history)).not.toMatch(
      /secret-nested|secret-free-text|secret-query/,
    )
    expect(JSON.parse(event?.payload ?? "{}")).toEqual({
      from: "todo",
      to: "in_progress",
    })
    expect(JSON.parse(history[1]?.payload ?? "{}")).toEqual({
      runId: "550e8400-e29b-41d4-a716-446655440009",
    })
    expect(JSON.stringify(history)).not.toContain("private generated content")
  })

  test("unchanged content does not append activity", async () => {
    // Mutation captured: recording title_changed on a re-save would spam the inbox.
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, {
      actor,
      description: "Mesma descrição",
      teamId,
      title: "Mesmo título",
    })
    await updateIssueContent(db, {
      actor,
      description: "Mesma descrição",
      issueId: created.id,
      title: "Mesmo título",
    })
    const activity = await listActivity(db, { actor, issueId: created.id })
    expect(activity.map((row) => row.type)).toEqual(["issue.created"])
  })

  test("empty title is refused on edit", async () => {
    const db = createMemoryDb()
    const { actor, teamId } = await seedOwner(db)
    const created = await createIssue(db, { actor, teamId, title: "Válido" })
    await expect(
      updateIssueContent(db, { actor, issueId: created.id, title: "   " }),
    ).rejects.toBeInstanceOf(ValidationError)
    const loaded = await getIssue(db, { actor, issueId: created.id })
    expect(loaded.title).toBe("Válido")
  })

  test("filters issues by team and by assignee", async () => {
    // Mutation captured: ignoring the filter would show every workspace issue under a team or "Minhas issues".
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const now = new Date()
    const otherTeamId = generateId()
    await db.insert(team).values({
      createdAt: now,
      id: otherTeamId,
      issueSequence: 0,
      key: "AIE",
      name: "AI Engineering",
      updatedAt: now,
      workspaceId: owner.workspaceId,
    })
    const platform = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Da plataforma",
    })
    await createIssue(db, {
      actor: owner.actor,
      teamId: otherTeamId,
      title: "De AI",
    })
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: owner.userId,
      issueId: platform.id,
    })

    const byTeam = await listIssues(db, owner.actor, { team: otherTeamId })
    expect(byTeam.map((row) => row.key)).toEqual(["AIE-1"])
    const mine = await listIssues(db, owner.actor, { assignee: ["me"] })
    expect(mine.map((row) => row.key)).toEqual(["PLA-1"])
    const all = await listIssues(db, owner.actor)
    expect(all).toHaveLength(2)
  })

  test("activity records who acted: human session or ai agent credential", async () => {
    // Mutation captured: dropping actorKind from recordActivity would make an AI write indistinguishable from a human one.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const human = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Criada pela pessoa",
    })
    const agent: WorkspaceActor = {
      ...owner.actor,
      credentialId: "apikey-1",
      kind: "ai_agent",
    }
    const byAgent = await createIssue(db, {
      actor: agent,
      teamId: owner.teamId,
      title: "Criada pelo agente",
    })

    const humanEvents = await db
      .select({
        actorCredentialId: activityEvent.actorCredentialId,
        actorKind: activityEvent.actorKind,
      })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, human.id))
    expect(humanEvents).toEqual([
      { actorCredentialId: null, actorKind: "human" },
    ])

    const agentEvents = await db
      .select({
        actorCredentialId: activityEvent.actorCredentialId,
        actorKind: activityEvent.actorKind,
        actorUserId: activityEvent.actorUserId,
      })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, byAgent.id))
    expect(agentEvents).toEqual([
      {
        actorCredentialId: "apikey-1",
        actorKind: "ai_agent",
        actorUserId: owner.userId,
      },
    ])
  })

  test("resolves an issue id by key inside the actor workspace only", async () => {
    // Mutation captured: a lookup without the workspace filter would let PLA-1 of another workspace leak by key.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db)
    const mine = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Minha",
    })
    await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Do outro workspace",
    })
    expect(mine.key).toBe("PLA-1")

    await expect(resolveIssueIdByKey(db, owner.actor, "PLA-1")).resolves.toBe(
      mine.id,
    )
    await expect(resolveIssueIdByKey(db, owner.actor, " pla-1 ")).resolves.toBe(
      mine.id,
    )
    await expect(
      resolveIssueIdByKey(db, owner.actor, "PLA-2"),
    ).rejects.toBeInstanceOf(NotFoundError)
    const outsider = await seedOutsider(db)
    await expect(
      resolveIssueIdByKey(
        db,
        { ...owner.actor, userId: outsider.userId, workspaceId: generateId() },
        "PLA-1",
      ),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("createIssue records the creator and validates due date, estimate and parent", async () => {
    // Mutation captured: dropping createdByUserId would leave the personal inbox with nothing to key on.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const parent = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Epic-ish",
    })
    const child = await createIssue(db, {
      actor: owner.actor,
      dueDate: "2026-10-01",
      estimate: 3,
      parentId: parent.id,
      teamId: owner.teamId,
      title: "Child",
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: child.id })
    expect(detail).toMatchObject({
      createdByName: "Owner",
      createdByUserId: owner.userId,
      dueDate: "2026-10-01",
      estimate: 3,
      parent: { id: parent.id, key: "PLA-1", title: "Epic-ish" },
    })
    await expect(
      createIssue(db, {
        actor: owner.actor,
        dueDate: "2026-02-31",
        teamId: owner.teamId,
        title: "Bad date",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.dueDateInvalid" })
    await expect(
      createIssue(db, {
        actor: owner.actor,
        estimate: 101,
        teamId: owner.teamId,
        title: "Bad estimate",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.estimateInvalid" })
    await expect(
      createIssue(db, {
        actor: owner.actor,
        parentId: "missing",
        teamId: owner.teamId,
        title: "Bad parent",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.parentInvalid" })
  })

  test("due date and estimate updates validate, no-op on same value and audit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Dated",
    })
    await expect(
      updateIssueDueDate(db, {
        actor: owner.actor,
        dueDate: "01/10/2026",
        issueId: created.id,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
    await updateIssueDueDate(db, {
      actor: owner.actor,
      dueDate: "2026-10-01",
      issueId: created.id,
    })
    await updateIssueDueDate(db, {
      actor: owner.actor,
      dueDate: "2026-10-01",
      issueId: created.id,
    })
    await updateIssueDueDate(db, {
      actor: owner.actor,
      dueDate: null,
      issueId: created.id,
    })
    for (const estimate of [-1, 1.5, 101, Number.NaN]) {
      await expect(
        updateIssueEstimate(db, {
          actor: owner.actor,
          estimate,
          issueId: created.id,
        }),
      ).rejects.toMatchObject({ key: "errors.issue.estimateInvalid" })
    }
    await updateIssueEstimate(db, {
      actor: owner.actor,
      estimate: 0,
      issueId: created.id,
    })
    await updateIssueEstimate(db, {
      actor: owner.actor,
      estimate: 100,
      issueId: created.id,
    })
    const events = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(
      events.map((row) => [row.type, JSON.parse(row.payload)]).slice(1),
    ).toEqual([
      ["issue.due_date_changed", { from: "", to: "2026-10-01" }],
      ["issue.due_date_changed", { from: "2026-10-01", to: "" }],
      ["issue.estimate_changed", { from: "", to: "0" }],
      ["issue.estimate_changed", { from: "0", to: "100" }],
    ])
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ dueDate: null, estimate: 100 })
  })

  test("parent refuses self, foreign workspace and cycles; accepts another team", async () => {
    // Mutation captured: skipping the walk to the root would let A→B→C→A be written.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const otherTeam = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const a = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "A",
    })
    const b = await createIssue(db, {
      actor: owner.actor,
      teamId: otherTeam.id,
      title: "B",
    })
    const c = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "C",
    })
    await expect(
      setIssueParent(db, { actor: owner.actor, issueId: a.id, parentId: a.id }),
    ).rejects.toMatchObject({ key: "errors.issue.parentSelf" })
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const foreign = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Foreign",
    })
    await expect(
      setIssueParent(db, {
        actor: owner.actor,
        issueId: a.id,
        parentId: foreign.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.parentInvalid" })
    // Sub-issue across teams: B (AIE) under A (PLA).
    await setIssueParent(db, {
      actor: owner.actor,
      issueId: b.id,
      parentId: a.id,
    })
    await setIssueParent(db, {
      actor: owner.actor,
      issueId: c.id,
      parentId: b.id,
    })
    await expect(
      setIssueParent(db, { actor: owner.actor, issueId: a.id, parentId: c.id }),
    ).rejects.toMatchObject({ key: "errors.issue.parentCycle" })
    await expect(
      setIssueParent(db, { actor: owner.actor, issueId: a.id, parentId: b.id }),
    ).rejects.toBeInstanceOf(ValidationError)
    // Nothing was written by the refused calls.
    const detailA = await getIssue(db, { actor: owner.actor, issueId: a.id })
    expect(detailA.parent).toBeNull()
    expect(detailA.subIssues.map((row) => row.key)).toEqual(["AIE-1"])
    expect(detailA).toMatchObject({ subIssueCount: 1, subIssueDoneCount: 0 })
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: b.id,
      status: "done",
    })
    const listed = await listIssues(db, owner.actor)
    expect(listed.find((row) => row.id === a.id)).toMatchObject({
      parentKey: null,
      subIssueCount: 1,
      subIssueDoneCount: 1,
    })
    expect(listed.find((row) => row.id === c.id)).toMatchObject({
      parentId: b.id,
      parentKey: "AIE-1",
    })
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: b.id })
    ).filter((row) => row.type === "issue.parent_changed")
    expect(events).toHaveLength(1)
    expect(JSON.parse(events[0]?.payload ?? "{}")).toEqual({
      from: "",
      to: a.id,
    })
    // Clearing the parent audits once more; repeating it does not.
    await setIssueParent(db, {
      actor: owner.actor,
      issueId: b.id,
      parentId: null,
    })
    await setIssueParent(db, {
      actor: owner.actor,
      issueId: b.id,
      parentId: null,
    })
    const cleared = (
      await listActivity(db, { actor: owner.actor, issueId: b.id })
    ).filter((row) => row.type === "issue.parent_changed")
    expect(cleared).toHaveLength(2)
  })

  test("listIssues combines filters with AND and orders by the closed enum", async () => {
    // Mutation captured: OR-ing status and label would return the todo issue without the label.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
    const projectRow = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const make = async (
      title: string,
      options: {
        dueDate?: string
        label?: boolean
        priority?: string
        project?: boolean
        status?: string
        assignee?: string | null
      } = {},
    ) => {
      const created = await createIssue(db, {
        actor: owner.actor,
        dueDate: options.dueDate,
        labelIds: options.label ? [bug.id] : [],
        priority: options.priority,
        teamId: owner.teamId,
        title,
      })
      if (options.status) {
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          status: options.status,
        })
      }
      if (options.project) {
        await setIssueProject(db, {
          actor: owner.actor,
          issueId: created.id,
          projectId: projectRow.id,
        })
      }
      if (options.assignee) {
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: options.assignee,
          issueId: created.id,
        })
      }
      return created
    }
    const todoBug = await make("todo bug", {
      assignee: owner.userId,
      dueDate: "2026-12-01",
      label: true,
      priority: "low",
    })
    const doneBug = await make("done bug", {
      assignee: member.userId,
      label: true,
      priority: "urgent",
      project: true,
      status: "done",
    })
    const todoPlain = await make("todo plain", {
      dueDate: "2026-11-01",
      priority: "high",
      project: true,
    })

    const ids = (rows: { id: string }[]) => rows.map((row) => row.id)
    expect(
      ids(
        await listIssues(db, owner.actor, {
          label: [bug.id],
          status: ["todo"],
        }),
      ),
    ).toEqual([todoBug.id])
    expect(
      ids(
        await listIssues(db, owner.actor, {
          project: [projectRow.id],
          status: ["done"],
        }),
      ),
    ).toEqual([doneBug.id])
    expect(
      ids(await listIssues(db, owner.actor, { assignee: ["me"] })),
    ).toEqual([todoBug.id])
    expect(
      ids(await listIssues(db, owner.actor, { assignee: ["unassigned"] })),
    ).toEqual([todoPlain.id])
    expect(
      ids(
        await listIssues(db, owner.actor, {
          assignee: ["unassigned", member.userId],
        }),
      ).sort(),
    ).toEqual([doneBug.id, todoPlain.id].sort())
    expect(
      ids(
        await listIssues(db, owner.actor, { priority: ["urgent", "high"] }),
      ).sort(),
    ).toEqual([doneBug.id, todoPlain.id].sort())
    expect(
      ids(await listIssues(db, owner.actor, { order: "priority" })),
    ).toEqual([doneBug.id, todoPlain.id, todoBug.id])
    expect(
      ids(await listIssues(db, owner.actor, { order: "dueDate" })),
    ).toEqual([todoPlain.id, todoBug.id, doneBug.id])
    expect(
      ids(await listIssues(db, owner.actor, { order: "created" })),
    ).toEqual([todoPlain.id, doneBug.id, todoBug.id])
    // `cycle` is accepted but filters nothing until cycles exist.
    expect(await listIssues(db, owner.actor, { cycle: ["none"] })).toHaveLength(
      3,
    )
    const withLabels = await listIssues(db, owner.actor, { label: [bug.id] })
    expect(withLabels.every((row) => row.labels[0]?.name === "Bug")).toBe(true)
    // Sub-issues can be hidden from the top-level list.
    await setIssueParent(db, {
      actor: owner.actor,
      issueId: todoPlain.id,
      parentId: todoBug.id,
    })
    expect(
      ids(await listIssues(db, owner.actor, { showSubIssues: false })).sort(),
    ).toEqual([doneBug.id, todoBug.id].sort())
    expect(await listIssues(db, owner.actor, {})).toHaveLength(3)
  })

  test("listIssues `not` excludes the values: NOT IN, NOT EXISTS, nulls as values (BR-PAR-051)", async () => {
    // "is not" is the exact complement of "is": an issue with no assignee,
    // project or cycle is "not X" for any X, and "not unassigned" means
    // assigned to anyone. Mutation captured: a plain `NOT IN` on a nullable
    // column drops the null rows (three-valued logic), so "assignee is not
    // me" would hide unassigned issues.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
    const projectRow = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      name: "Sprint",
      teamId: owner.teamId,
    })
    const make = async (
      title: string,
      options: {
        assignee?: string
        cycle?: boolean
        label?: boolean
        priority?: string
        project?: boolean
        status?: string
      } = {},
    ) => {
      const created = await createIssue(db, {
        actor: owner.actor,
        labelIds: options.label ? [bug.id] : [],
        priority: options.priority,
        teamId: owner.teamId,
        title,
      })
      if (options.status) {
        await updateIssueStatus(db, {
          actor: owner.actor,
          issueId: created.id,
          status: options.status,
        })
      }
      if (options.project) {
        await setIssueProject(db, {
          actor: owner.actor,
          issueId: created.id,
          projectId: projectRow.id,
        })
      }
      if (options.assignee) {
        await assignIssue(db, {
          actor: owner.actor,
          assigneeUserId: options.assignee,
          issueId: created.id,
        })
      }
      if (options.cycle) {
        await setIssueCycle(db, {
          actor: owner.actor,
          cycleId: cycle.id,
          issueId: created.id,
        })
      }
      return created.id
    }
    const mine = await make("mine", {
      assignee: owner.userId,
      cycle: true,
      label: true,
      priority: "high",
      project: true,
      status: "done",
    })
    const theirs = await make("theirs", {
      assignee: member.userId,
      priority: "low",
      status: "todo",
    })
    const nobody = await make("nobody", { status: "canceled" })

    const ids = async (query: Parameters<typeof listIssues>[2]) =>
      (await listIssues(db, owner.actor, query)).map((row) => row.id).sort()
    const all = [mine, nobody, theirs].sort()

    // status / priority: NOT IN on non-null columns; several values = none of.
    expect(await ids({ not: ["status"], status: ["done"] })).toEqual(
      [nobody, theirs].sort(),
    )
    expect(
      await ids({ not: ["status"], status: ["done", "canceled"] }),
    ).toEqual([theirs])
    expect(await ids({ not: ["priority"], priority: ["high"] })).toEqual(
      [nobody, theirs].sort(),
    )
    // assignee: "not me" keeps the unassigned; "not unassigned" = anyone.
    expect(await ids({ assignee: ["me"], not: ["assignee"] })).toEqual(
      [nobody, theirs].sort(),
    )
    expect(await ids({ assignee: ["unassigned"], not: ["assignee"] })).toEqual(
      [mine, theirs].sort(),
    )
    expect(
      await ids({ assignee: ["me", "unassigned"], not: ["assignee"] }),
    ).toEqual([theirs])
    // project / cycle: nullable columns and the cycle sentinels.
    expect(await ids({ not: ["project"], project: [projectRow.id] })).toEqual(
      [nobody, theirs].sort(),
    )
    expect(await ids({ cycle: ["none"], not: ["cycle"] })).toEqual([mine])
    expect(await ids({ cycle: [cycle.id], not: ["cycle"] })).toEqual(
      [nobody, theirs].sort(),
    )
    expect(await ids({ cycle: ["current"], not: ["cycle"] })).toEqual(
      [nobody, theirs].sort(),
    )
    // label: NOT EXISTS; an issue without labels is "not Bug".
    expect(await ids({ label: [bug.id], not: ["label"] })).toEqual(
      [nobody, theirs].sort(),
    )
    // A negated dimension without values negates nothing; a negation
    // combines with the other (positive) dimensions by AND.
    expect(await ids({ not: ["status"] })).toEqual(all)
    expect(
      await ids({ assignee: ["me"], not: ["status"], status: ["todo"] }),
    ).toEqual([mine])
    // A saved-view/URL query keeps the same meaning through the schema.
    expect(
      issueQuerySchema.safeParse({ not: ["status"], status: ["done"] }).success,
    ).toBe(true)
  })

  test("listIssues filters by milestone in the same statements, and not keeps a null milestone", async () => {
    // Mutation captured: a plain NOT IN drops null milestoneId rows, and a
    // follow-up read per milestone would push the list past two statements.
    const statements: string[] = []
    const db = createMemoryDb({ onQuery: (query) => statements.push(query) })
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const alpha = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const beta = await createMilestone(db, {
      actor: owner.actor,
      name: "Beta",
      projectId: project.id,
    })
    const link = async (
      title: string,
      milestoneId: string | null,
      actor: WorkspaceActor = owner.actor,
    ) => {
      const created = await createIssue(db, {
        actor,
        teamId: owner.teamId,
        title,
      })
      await setIssueProject(db, {
        actor: owner.actor,
        issueId: created.id,
        projectId: project.id,
      })
      if (milestoneId) {
        await setIssueMilestone(db, {
          actor: owner.actor,
          issueId: created.id,
          milestoneId,
        })
      }
      return created.id
    }
    const onAlpha = await link("alpha", alpha.id)
    const onBeta = await link("beta", beta.id)
    const none = await link("none", null)
    const byMember = await link("member", null, member.actor)
    const ids = async (query: Parameters<typeof listIssues>[2]) =>
      (await listIssues(db, owner.actor, query)).map((row) => row.id).sort()

    expect(await ids({ milestone: [alpha.id] })).toEqual([onAlpha])
    expect(await ids({ milestone: [alpha.id, beta.id] })).toEqual(
      [onAlpha, onBeta].sort(),
    )
    expect(await ids({ project: [project.id], milestone: [alpha.id] })).toEqual(
      [onAlpha],
    )
    // Null milestoneId is "not Alpha", same as an issue on Beta.
    expect(await ids({ milestone: [alpha.id], not: ["milestone"] })).toEqual(
      [byMember, none, onBeta].sort(),
    )
    expect(
      await ids({
        createdBy: ["me"],
        milestone: [alpha.id],
        not: ["milestone"],
      }),
    ).toEqual([none, onBeta].sort())
    expect(
      await ids({
        createdBy: [member.userId],
        milestone: [alpha.id],
        not: ["milestone"],
      }),
    ).toEqual([byMember])

    statements.length = 0
    const page = await listIssues(db, owner.actor, { milestone: [alpha.id] })
    expect(page).toHaveLength(1)
    expect(page[0]).toMatchObject({
      id: onAlpha,
      milestoneId: alpha.id,
      milestoneName: "Alpha",
    })
    expect(statements).toHaveLength(2)
    statements.length = 0
    expect(
      await listIssues(db, owner.actor, { milestone: ["missing"] }),
    ).toEqual([])
    expect(statements).toHaveLength(1)
    // Repeated ids collapse before the bind cap; 31 distinct ids do not.
    expect(
      await listIssues(db, owner.actor, {
        milestone: Array.from({ length: 31 }, () => alpha.id),
      }),
    ).toHaveLength(1)
    await expect(
      listIssues(db, owner.actor, {
        milestone: Array.from({ length: 31 }, (_, index) => `m${index}`),
      }),
    ).rejects.toMatchObject({ key: "errors.issue.queryTooLarge" })

    const other = await seedOwner(db, {
      email: "other-milestone@cinzel.local",
    })
    expect(
      await listIssues(db, other.actor, { milestone: [alpha.id] }),
    ).toEqual([])
    expect(
      await listIssues(db, owner.actor, { milestone: [alpha.id] }),
    ).toHaveLength(1)
  })

  test("listIssues row aggregates: sub-issues exclude canceled, labels by name, nulls when unset", async () => {
    // Mutation captured: counting canceled children would show "1/3" on a
    // parent whose only open work is done; a per-row label read would break
    // the two-statement budget (proved by the next test).
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const zeta = await createLabel(db, { actor: owner.actor, name: "zeta" })
    const alpha = await createLabel(db, { actor: owner.actor, name: "Alpha" })
    const parent = await createIssue(db, {
      actor: owner.actor,
      labelIds: [zeta.id, alpha.id],
      teamId: owner.teamId,
      title: "Parent",
    })
    const children = await Promise.all(
      ["done", "canceled", "todo"].map((status, index) =>
        createIssue(db, {
          actor: owner.actor,
          parentId: parent.id,
          teamId: owner.teamId,
          title: `Child ${index}`,
        }).then(async (created) => {
          if (status !== "todo") {
            await updateIssueStatus(db, {
              actor: owner.actor,
              issueId: created.id,
              status,
            })
          }
          return created
        }),
      ),
    )
    await assignIssue(db, {
      actor: owner.actor,
      assigneeUserId: owner.userId,
      issueId: parent.id,
    })

    const rows = await listIssues(db, owner.actor, { showSubIssues: false })
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row).toMatchObject({
      assigneeName: "Owner",
      assigneeUserId: owner.userId,
      cycleId: null,
      cycleName: null,
      cycleNumber: null,
      id: parent.id,
      labels: [
        { color: "gray", id: alpha.id, name: "Alpha" },
        { color: "gray", id: zeta.id, name: "zeta" },
      ],
      parentId: null,
      parentKey: null,
      projectId: null,
      projectName: null,
      // Two open-or-done children; the canceled one is out of the total.
      subIssueCount: 2,
      subIssueDoneCount: 1,
    })
    expect(row?.createdAt).toBeInstanceOf(Date)
    // A child without assignee, labels, project or cycle reads as nulls/empty.
    const [child] = await listIssues(db, owner.actor, {
      status: ["canceled"],
    })
    expect(child).toMatchObject({
      assigneeName: null,
      assigneeUserId: null,
      id: children[1]?.id,
      labels: [],
      parentId: parent.id,
      parentKey: row?.key,
      projectName: null,
      subIssueCount: 0,
      subIssueDoneCount: 0,
    })
    // The detail counts the same way as the list.
    await expect(
      getIssue(db, { actor: owner.actor, issueId: parent.id }),
    ).resolves.toMatchObject({ subIssueCount: 2, subIssueDoneCount: 1 })
  })

  test("listIssues loads labels and counters in a fixed number of statements", async () => {
    // Mutation captured: a per-row label lookup would run 50 extra queries here.
    const statements: string[] = []
    const db = createMemoryDb({ onQuery: (query) => statements.push(query) })
    const owner = await seedOwner(db)
    const labels = await Promise.all(
      ["A", "B", "C", "D", "E"].map((name) =>
        createLabel(db, { actor: owner.actor, name }),
      ),
    )
    let first: string | null = null
    let previous: string | null = null
    for (let index = 0; index < 50; index += 1) {
      const created = await createIssue(db, {
        actor: owner.actor,
        labelIds: labels.slice(0, (index % 5) + 1).map((row) => row.id),
        parentId: index % 2 === 1 ? previous : null,
        teamId: owner.teamId,
        title: `Issue ${index}`,
      })
      first ??= created.id
      previous = created.id
    }
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: previous ?? "",
      relatedIssueId: first ?? "",
      type: "blocks",
    })
    statements.length = 0
    const rows = await listIssues(db, owner.actor, {
      label: [labels[0]?.id ?? ""],
    })
    expect(rows).toHaveLength(50)
    expect(statements).toHaveLength(2)
    expect(rows.reduce((sum, row) => sum + row.labels.length, 0)).toBe(150)
    expect(rows.filter((row) => row.subIssueCount === 1)).toHaveLength(25)
    expect(rows.filter((row) => row.blockedByCount === 1)).toHaveLength(1)
    // `blocking` and `inCurrentCycle` are scalar subqueries on the same
    // statement, not a third round trip.
    expect(rows.filter((row) => row.blocking)).toHaveLength(1)
    expect(rows.every((row) => row.inCurrentCycle === false)).toBe(true)
    statements.length = 0
    expect(await listIssues(db, owner.actor, { status: ["canceled"] })).toEqual(
      [],
    )
    expect(statements).toHaveLength(1)
  })

  test("getIssue carries labels, parent, sub-issues and relations of the workspace only", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
    const parent = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Parent",
    })
    const child = await createIssue(db, {
      actor: owner.actor,
      labelIds: [bug.id],
      parentId: parent.id,
      teamId: owner.teamId,
      title: "Child",
    })
    const blocker = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Blocker",
    })
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: blocker.id,
      relatedIssueId: child.id,
      type: "blocks",
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: child.id,
      labelIds: [bug.id],
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: child.id })
    expect(detail.labels).toEqual([{ color: "gray", id: bug.id, name: "Bug" }])
    expect(detail.parent).toEqual({
      id: parent.id,
      key: "PLA-1",
      title: "Parent",
    })
    expect(detail.subIssues).toEqual([])
    expect(detail.relations).toMatchObject([
      {
        direction: "incoming",
        issue: { id: blocker.id, key: "PLA-3" },
        type: "blocks",
      },
    ])
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await expect(
      getIssue(db, { actor: other.actor, issueId: child.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  test("two interleaved parent writes (A→B and B→A) cannot form a cycle", async () => {
    // Mutation captured: walking the tree and then updating in a separate
    // statement lets both writes pass the walk and both land.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "A",
    })
    const b = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "B",
    })
    const raced = beforeFirstBatch(db, async () => {
      await setIssueParent(db, {
        actor: owner.actor,
        issueId: b.id,
        parentId: a.id,
      })
    })
    await expect(
      setIssueParent(raced, {
        actor: owner.actor,
        issueId: a.id,
        parentId: b.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.parentCycle" })
    const detailA = await getIssue(db, { actor: owner.actor, issueId: a.id })
    const detailB = await getIssue(db, { actor: owner.actor, issueId: b.id })
    expect(detailA.parent).toBeNull()
    expect(detailB.parent).toMatchObject({ id: a.id })
    const events = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "issue.parent_changed"),
    })
    expect(events.map((row) => row.issueId)).toEqual([b.id])
    // A deeper race: C→A lands while A→C is being written.
    const c = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "C",
    })
    await expect(
      setIssueParent(
        beforeFirstBatch(db, async () => {
          await setIssueParent(db, {
            actor: owner.actor,
            issueId: a.id,
            parentId: c.id,
          })
        }),
        { actor: owner.actor, issueId: c.id, parentId: b.id },
      ),
    ).rejects.toMatchObject({ key: "errors.issue.parentCycle" })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: c.id }),
    ).resolves.toMatchObject({ parent: null })
  })

  test("a property write raced by another keeps the last value and an exact trail", async () => {
    // Mutation captured: an unconditional update with a separate event would
    // record `from: ""` for a change that actually replaced the raced value.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Raced",
    })
    // Same injected `now` for both: the trail must still read in causal
    // order (insertion order breaks the tie), and with real clocks the retry
    // stamps its own, later time.
    const now = new Date("2026-09-21T10:00:00.000Z")
    const raced = beforeFirstBatch(db, async () => {
      await updateIssueDueDate(db, {
        actor: owner.actor,
        dueDate: "2026-10-01",
        issueId: created.id,
        now,
      })
    })
    await expect(
      updateIssueDueDate(raced, {
        actor: owner.actor,
        dueDate: "2026-10-02",
        issueId: created.id,
        now,
      }),
    ).resolves.toMatchObject({ dueDate: "2026-10-02" })
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: created.id })
    )
      .filter((row) => row.type === "issue.due_date_changed")
      .map((row) => JSON.parse(row.payload))
    expect(events).toEqual([
      { from: "", to: "2026-10-01" },
      { from: "2026-10-01", to: "2026-10-02" },
    ])
    // The same value landing first makes the second write a silent no-op.
    const same = beforeFirstBatch(db, async () => {
      await updateIssueEstimate(db, {
        actor: owner.actor,
        estimate: 3,
        issueId: created.id,
      })
    })
    await expect(
      updateIssueEstimate(same, {
        actor: owner.actor,
        estimate: 3,
        issueId: created.id,
      }),
    ).resolves.toMatchObject({ estimate: 3 })
    const estimates = (
      await listActivity(db, { actor: owner.actor, issueId: created.id })
    ).filter((row) => row.type === "issue.estimate_changed")
    expect(estimates).toHaveLength(1)
  })

  test("enriched reads repeat the workspace scope instead of trusting links", async () => {
    // Mutation captured: reading parent, sub-issues, labels and relations by
    // id alone returns a foreign row once a cross-workspace link exists.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const mine = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Mine",
    })
    const child = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Child",
    })
    const theirs = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Theirs",
    })
    const theirLabel = await createLabel(db, {
      actor: other.actor,
      name: "Theirs",
    })
    const now = new Date()
    // Links the commands never create, written straight into the tables.
    await db
      .update(issueTable)
      .set({ parentId: theirs.id })
      .where(eq(issueTable.id, mine.id))
    await db
      .update(issueTable)
      .set({ parentId: mine.id })
      .where(eq(issueTable.id, theirs.id))
    await db
      .update(issueTable)
      .set({ parentId: mine.id })
      .where(eq(issueTable.id, child.id))
    await db
      .insert(issueLabel)
      .values({ createdAt: now, issueId: mine.id, labelId: theirLabel.id })
    await db.insert(issueRelation).values([
      {
        createdAt: now,
        id: generateId(),
        issueId: theirs.id,
        relatedIssueId: mine.id,
        type: "blocks",
        workspaceId: other.workspaceId,
      },
      {
        createdAt: now,
        id: generateId(),
        issueId: theirs.id,
        relatedIssueId: mine.id,
        type: "related",
        workspaceId: owner.workspaceId,
      },
    ])
    const detail = await getIssue(db, { actor: owner.actor, issueId: mine.id })
    expect(detail.parent).toBeNull()
    expect(detail.subIssues.map((row) => row.id)).toEqual([child.id])
    expect(detail.labels).toEqual([])
    expect(detail.relations).toEqual([])
    expect(detail).toMatchObject({ subIssueCount: 1 })
    const [listed] = await listIssues(db, owner.actor, {
      showSubIssues: true,
      status: ["todo"],
      team: owner.teamId,
    }).then((rows) => rows.filter((row) => row.id === mine.id))
    expect(listed).toMatchObject({
      blockedByCount: 0,
      labels: [],
      parentKey: null,
      subIssueCount: 1,
    })
    expect(
      await listIssues(db, owner.actor, { label: [theirLabel.id] }),
    ).toEqual([])
    const theirRelations = await getIssue(db, {
      actor: other.actor,
      issueId: theirs.id,
    })
    expect(theirRelations.relations).toEqual([])
    expect(theirRelations.parent).toBeNull()
    expect(
      await db.query.label.findMany({ where: eq(label.id, theirLabel.id) }),
    ).toHaveLength(1)
  })

  test("listIssues caps the page and refuses oversized id filters", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    for (let index = 0; index < 5; index += 1) {
      await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: `Issue ${index}`,
      })
    }
    expect(await listIssues(db, owner.actor, {}, { limit: 2 })).toHaveLength(2)
    expect(
      await listIssues(db, owner.actor, {}, { limit: issueListLimitMax * 10 }),
    ).toHaveLength(5)
    await expect(
      listIssues(db, owner.actor, {
        label: Array.from({ length: 31 }, (_, index) => `l${index}`),
      }),
    ).rejects.toMatchObject({ key: "errors.issue.queryTooLarge" })
  })

  test("a reparent raced by another reparent retries from the parent that stands", async () => {
    // Mutation captured: a claim without the observed parent lets both
    // writes land and the second event report a stale `from`.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const [a, b, c] = await Promise.all(
      ["A", "B", "C"].map((title) =>
        createIssue(db, { actor: owner.actor, teamId: owner.teamId, title }),
      ),
    )
    if (!a || !b || !c) throw new Error("fixture")
    const raced = beforeFirstBatch(db, async () => {
      await setIssueParent(db, {
        actor: owner.actor,
        issueId: a.id,
        parentId: b.id,
      })
    })
    await expect(
      setIssueParent(raced, {
        actor: owner.actor,
        issueId: a.id,
        parentId: c.id,
      }),
    ).resolves.toMatchObject({ parentId: c.id })
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: a.id })
    )
      .filter((row) => row.type === "issue.parent_changed")
      .map((row) => JSON.parse(row.payload))
    expect(events).toEqual([
      { from: "", to: b.id },
      { from: b.id, to: c.id },
    ])
    // The same parent landing first makes the second write a silent no-op.
    const same = beforeFirstBatch(db, async () => {
      await setIssueParent(db, {
        actor: owner.actor,
        issueId: a.id,
        parentId: b.id,
      })
    })
    await expect(
      setIssueParent(same, {
        actor: owner.actor,
        issueId: a.id,
        parentId: b.id,
      }),
    ).resolves.toMatchObject({ parentId: b.id })
    const all = (
      await listActivity(db, { actor: owner.actor, issueId: a.id })
    ).filter((row) => row.type === "issue.parent_changed")
    expect(all).toHaveLength(3)
  })

  test("listIssues deduplicates repeated enum values before binding them", async () => {
    // Mutation captured: 60 repeated statuses would bind 60 parameters.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Todo",
    })
    const statements: string[] = []
    const counted = createMemoryDb({
      onQuery: (query) => statements.push(query),
    })
    const counter = await seedOwner(counted)
    await createIssue(counted, {
      actor: counter.actor,
      teamId: counter.teamId,
      title: "Todo",
    })
    statements.length = 0
    const rows = await listIssues(counted, counter.actor, {
      priority: Array.from({ length: 60 }, () => "none" as const),
      status: Array.from({ length: 60 }, () => "todo" as const),
    })
    expect(rows).toHaveLength(1)
    const placeholders = (statements[0]?.match(/\?/g) ?? []).length
    // Deduped filters stay a handful of binds. The `inCurrentCycle` flag
    // adds the civil date twice on every list, which is why this is not 8.
    expect(placeholders).toBeLessThan(12)
    expect(
      await listIssues(db, owner.actor, { status: ["todo", "todo"] }),
    ).toHaveLength(1)
  })

  test("searchIssues matches title substrings and exact keys inside the workspace, escaping LIKE wildcards", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const outsider = await seedOutsider(db)
    const other = await createWorkspaceWithOwner(db, {
      teamKey: "OTH",
      teamName: "Other",
      userId: outsider.userId,
      workspaceName: "Other Co",
    })
    const otherActor = await requireActor(db, {
      userId: outsider.userId,
      workspaceId: other.workspaceId,
    })
    const titles = [
      "Login page crashes",
      "100% coverage report",
      "snake_case migration",
      "Crash on logout",
    ]
    const created: { id: string; key: string }[] = []
    for (const title of titles) {
      created.push(
        await createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title,
        }),
      )
    }
    // Same title in the other workspace: never surfaces here.
    await createIssue(db, {
      actor: otherActor,
      teamId: other.teamId,
      title: "Login page crashes",
    })
    const [login, coverage, snake, logout] = created as [
      { id: string; key: string },
      { id: string; key: string },
      { id: string; key: string },
      { id: string; key: string },
    ]

    // Case-insensitive substring, most recently updated first.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "CRASH")).map(
        (row) => row.id,
      ),
    ).toEqual([logout.id, login.id])
    // Exact key (any case), sorted before title matches.
    expect(
      (
        await searchIssues(db, searchEnv, owner.actor, login.key.toLowerCase())
      ).map((row) => row.id),
    ).toEqual([login.id])
    // `%` and `_` are literal characters, not wildcards.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "100%")).map(
        (row) => row.id,
      ),
    ).toEqual([coverage.id])
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "%")).map(
        (row) => row.id,
      ),
    ).toEqual([coverage.id])
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "e_c")).map(
        (row) => row.id,
      ),
    ).toEqual([snake.id])
    // No keyword match: the row still arrives as a semantic hit (the fake
    // provider's hashed bag-of-words shares "snake" and "case").
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "snake case")).map(
        (row) => row.id,
      ),
    ).toEqual([snake.id])
    // Blank finds nothing; too long is refused, never cut; the limit clamps.
    expect(await searchIssues(db, searchEnv, owner.actor, "   ")).toEqual([])
    await expect(
      searchIssues(db, searchEnv, owner.actor, "a".repeat(101)),
    ).rejects.toMatchObject({ key: "errors.issue.searchTooLong" })
    expect(await searchIssues(db, searchEnv, owner.actor, "a", 1)).toHaveLength(
      1,
    )
    // The other workspace sees only its own row, whatever the key.
    expect(
      (await searchIssues(db, searchEnv, otherActor, "login")).map(
        (row) => row.key,
      ),
    ).toEqual(["OTH-1"])
    expect(await searchIssues(db, searchEnv, otherActor, login.key)).toEqual([])
  })

  test("searchIssues keeps the keyword order and blends semantic-only rows inside the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const direct = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Fix the cache layer",
    })
    // Tier A would need "the" and tier B cannot reach it: only the semantic
    // pass shares the "cache" and "layer" words with the query (repeated so
    // the fake provider clears the 0.35 floor through the DJA-182 task
    // prefixes).
    const semantic = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Layer cache tuning cache layer",
    })
    const rows = await searchIssues(
      db,
      searchEnv,
      owner.actor,
      "the cache layer",
      10,
    )
    expect(rows.map((row) => row.id)).toEqual([direct.id, semantic.id])
    // With limit 1 the keyword hit wins and the semantic row is cut.
    expect(
      (
        await searchIssues(db, searchEnv, owner.actor, "the cache layer", 1)
      ).map((row) => row.id),
    ).toEqual([direct.id])
  })

  // DJA-287: a bare number finds the issue in every team of the workspace,
  // ahead of titles that merely contain the number, and never across
  // workspaces.
  test("searchIssues resolves a bare number across the workspace's teams, before titles", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dja = await createTeam(db, {
      actor: owner.actor,
      key: "DJA",
      name: "DJA",
    })
    const setSequence = (teamId: string, sequence: number) =>
      db
        .update(team)
        .set({ issueSequence: sequence })
        .where(eq(team.id, teamId))
    const base = Date.parse("2026-10-12T00:00:00Z")
    // Number 194 in two teams of the workspace…
    await setSequence(owner.teamId, 193)
    const pla194 = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 1_000),
      teamId: owner.teamId,
      title: "Plain number work",
    })
    await setSequence(dja.id, 193)
    const dja194 = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base),
      teamId: dja.id,
      title: "Deploy pipeline",
    })
    // …a title that only contains "194"…
    const titled = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 2_000),
      teamId: owner.teamId,
      title: "Migrate the 194 lanes",
    })
    // …and a number 194 in another workspace, which must not leak in.
    const outsider = await seedOutsider(db)
    const other = await createWorkspaceWithOwner(db, {
      teamKey: "OTH",
      teamName: "Other",
      userId: outsider.userId,
      workspaceName: "Other Co",
    })
    const otherActor = await requireActor(db, {
      userId: outsider.userId,
      workspaceId: other.workspaceId,
    })
    await setSequence(other.teamId, 193)
    await createIssue(db, {
      actor: otherActor,
      teamId: other.teamId,
      title: "Foreign 194",
    })

    // Both of the workspace's 194s, most recently updated first, then the
    // title that only mentions the number.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "194")).map(
        (row) => row.id,
      ),
    ).toEqual([pla194.id, dja194.id, titled.id])
    // The other workspace sees only its own 194.
    expect(
      (await searchIssues(db, searchEnv, otherActor, "194")).map(
        (row) => row.key,
      ),
    ).toEqual(["OTH-194"])
  })

  // DJA-287: team prefix plus number matches the exact key and the keys
  // that start with it, in every spelling.
  test("searchIssues orders key-like hits: exact key first, then key prefixes", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dja = await createTeam(db, {
      actor: owner.actor,
      key: "DJA",
      name: "DJA",
    })
    const setSequence = (sequence: number) =>
      db
        .update(team)
        .set({ issueSequence: sequence })
        .where(eq(team.id, dja.id))
    const base = Date.parse("2026-10-12T00:00:00Z")
    const at = (offset: number) => new Date(base + offset)
    const keys = (rows: { key: string }[]) => rows.map((row) => row.key)
    // DJA-19 plus the prefixes DJA-190, DJA-191 — and DJA-194 / DJA-1941
    // so the "DJA-19" prefix sweep can be told apart from the exact match.
    await setSequence(18)
    await createIssue(db, {
      actor: owner.actor,
      now: at(0),
      teamId: dja.id,
      title: "Nineteen",
    })
    await setSequence(189)
    await createIssue(db, {
      actor: owner.actor,
      now: at(1_000),
      teamId: dja.id,
      title: "One ninety",
    })
    await setSequence(190)
    await createIssue(db, {
      actor: owner.actor,
      now: at(2_000),
      teamId: dja.id,
      title: "One ninety one",
    })
    await setSequence(193)
    await createIssue(db, {
      actor: owner.actor,
      now: at(3_000),
      teamId: dja.id,
      title: "One ninety four",
    })
    await setSequence(1940)
    await createIssue(db, {
      actor: owner.actor,
      now: at(4_000),
      teamId: dja.id,
      title: "One nine four one",
    })

    // The exact key wins; every key starting with "DJA-19" follows by
    // recency.
    expect(
      keys(await searchIssues(db, searchEnv, owner.actor, "DJA-19")),
    ).toEqual(["DJA-19", "DJA-1941", "DJA-194", "DJA-191", "DJA-190"])
    // Every spelling of the key finds it first, ahead of its prefixes.
    for (const spelling of ["dja194", "dja 194", "DJA-194"]) {
      expect(
        keys(await searchIssues(db, searchEnv, owner.actor, spelling)),
      ).toEqual(["DJA-194", "DJA-1941"])
    }
  })

  // DJA-287: the title tiers ignore accents.
  test("searchIssues matches an accented title from an accent-free query", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const draft = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Validação de rascunho",
    })
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "validacao")).map(
        (row) => row.id,
      ),
    ).toEqual([draft.id])
    // And the accent works the other way around.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "Validação")).map(
        (row) => row.id,
      ),
    ).toEqual([draft.id])
  })

  // DJA-287: the title words may appear in any order.
  test("searchIssues matches the title's words in any order", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const draft = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Validação de rascunho",
    })
    // Has "rascunho" but not "validacao": it must stay out of the answer.
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunho da skill",
    })
    expect(
      (
        await searchIssues(db, searchEnv, owner.actor, "rascunho validação")
      ).map((row) => row.id),
    ).toEqual([draft.id])
    expect(
      (
        await searchIssues(db, searchEnv, owner.actor, "validação rascunho")
      ).map((row) => row.id),
    ).toEqual([draft.id])
  })

  // DJA-287: a one-letter typo still finds the word, after the exact-title
  // hits.
  test("searchIssues tolerates a one-letter typo, after the exact-title hits", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    // An exact-title hit, created first (the older row)…
    const exact = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunio da validacao",
    })
    // …and the fuzzy hit: "rascunio" is one edit from "rascunho".
    const fuzzy = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunho de revisão",
    })
    // The older tier-A row still beats the newer tier-B row.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "rascunio")).map(
        (row) => row.id,
      ),
    ).toEqual([exact.id, fuzzy.id])
  })

  test("an exhausted issue property claim reports a conflict", async () => {
    // Mutation captured: an exhausted property-write retry reported
    // VALIDATION instead of telling the caller that a writer kept winning.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Raced due date",
    })
    const raced = beforeEveryBatch(db, async (attempt) => {
      await db
        .update(issueTable)
        .set({ dueDate: attempt % 2 === 0 ? "2026-10-01" : null })
        .where(eq(issueTable.id, created.id))
    })

    await expect(
      updateIssueDueDate(raced, {
        actor: owner.actor,
        dueDate: "2026-12-01",
        issueId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
  })

  // DJA-287: trash and archive stay out of every pass, and the limit cuts
  // the later tiers first.
  test("searchIssues keeps trashed and archived issues out and respects the limit", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const first = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunho um",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunho dois",
    })
    const fuzzy = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunio tres",
    })
    const trashed = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Rascunho na lixeira",
    })
    await deleteIssue(db, { actor: owner.actor, issueId: trashed.id })
    await db
      .update(team)
      .set({ issueSequence: 193 })
      .where(eq(team.id, owner.teamId))
    const archived194 = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Arquivada cento e noventa e quatro",
    })
    await archiveIssue(db, { actor: owner.actor, issueId: archived194.id })

    // The limit keeps the two most recent tier-A rows and cuts the fuzzy
    // one (and the trashed one never scores at all).
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "rascunho", 2)).map(
        (row) => row.id,
      ),
    ).toEqual([second.id, first.id])
    // Without the limit the fuzzy row arrives, the trashed one does not.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "rascunho")).map(
        (row) => row.id,
      ),
    ).toEqual([second.id, first.id, fuzzy.id])
    // The archived 194 is absent from the number pass and from the title
    // tiers alike.
    expect(await searchIssues(db, searchEnv, owner.actor, "194")).toEqual([])

    // DJA-287 follow-up (P3): the key pass keeps trash and archive out
    // too. The exact key of the archived issue finds nothing…
    expect(
      await searchIssues(db, searchEnv, owner.actor, archived194.key),
    ).toEqual([])
    // …and a prefix whose only key match is a trashed issue finds nothing
    // either (the title passes cannot reach it: no title mentions the key).
    await db
      .update(team)
      .set({ issueSequence: 47 })
      .where(eq(team.id, owner.teamId))
    const trashedPrefix = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Lixeira quarenta e sete",
    })
    expect(trashedPrefix.key).toBe("PLA-48")
    await deleteIssue(db, { actor: owner.actor, issueId: trashedPrefix.id })
    expect(await searchIssues(db, searchEnv, owner.actor, "PLA-4")).toEqual([])
  })

  // DJA-287 follow-up (P3): a query of combining marks only normalizes to
  // no words; it must neither match everything nor trigger the title
  // passes.
  test("searchIssues matches nothing for a marks-only query and skips the title passes", async () => {
    const statements: string[] = []
    const db = createMemoryDb({
      onQuery: (query) => statements.push(query),
    })
    const owner = await seedOwner(db)
    const base = Date.parse("2026-10-12T00:00:00Z")
    await createIssue(db, {
      actor: owner.actor,
      now: new Date(base),
      teamId: owner.teamId,
      title: "Zebra um",
    })
    await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 1_000),
      teamId: owner.teamId,
      title: "Zebra dois",
    })
    statements.length = 0
    // A combining mark survives `trim()` and the length check, but
    // normalizes to "" (which would otherwise match every title).
    const rows = await searchIssues(db, searchEnv, owner.actor, "\u0301")
    expect(rows).toEqual([])
    // Neither the bounded scan nor the `LIKE` pass ran (the key pass is
    // absent: a marks-only string is not key-like).
    expect(scanQueries(statements)).toHaveLength(0)
    expect(statements.some((query) => query.includes(" like "))).toBe(false)
  })

  // DJA-287 follow-up (P3): punctuation glued to a title word must not
  // inflate the fuzzy distance — the fuzzy tier splits the title into
  // letter/digit runs.
  test("searchIssues matches a title word stuck to punctuation", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const login = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Erro no login, sessão",
    })
    // "logim" is one edit from "login", but two from "login,": the comma
    // must not glue to the word. The `LIKE` pass does not see it either.
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "logim")).map(
        (row) => row.id,
      ),
    ).toEqual([login.id])
  })

  test("searchIssues lists the whole-phrase hit ahead of word-only hits", async () => {
    const base = Date.parse("2026-10-12T00:00:00Z")
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const exact = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base),
      teamId: owner.teamId,
      title: "Tarefa 2",
    })
    // Newer, and every word ("tarefa", "2") is a substring of it, but the
    // phrase "tarefa 2" is not: it ranks after the older phrase hit.
    const wordsOnly = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 1_000),
      teamId: owner.teamId,
      title: "Tarefa 12",
    })
    // The newest phrase hit leads; phrase hits keep `updatedAt desc`.
    const accented = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 2_000),
      teamId: owner.teamId,
      title: "Revisão da tarefa 2b",
    })
    expect(
      (await searchIssues(db, searchEnv, owner.actor, "Tarefa 2")).map(
        (row) => row.id,
      ),
    ).toEqual([accented.id, exact.id, wordsOnly.id])
  })

  // DJA-287 follow-up (P3): under `semantic: "fallback"`, a lone fuzzy
  // (tier-B) hit must not suppress the semantic pass; the semantic rows
  // follow the fuzzy rows, deduped and inside the limit. `blend` is
  // unchanged.
  test("searchIssues runs the semantic pass under fallback when only the fuzzy tier matched", async () => {
    const base = Date.parse("2026-10-12T00:00:00Z")
    // Only the fuzzy tier matched ("rascunio" is one edit from "rascunho"): the
    // semantic neighbor still arrives, after the fuzzy row — newer though it
    // is — inside the limit.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const fuzzy = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base),
      teamId: owner.teamId,
      title: "Rascunho de teste final",
    })
    const semantic = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 1_000),
      teamId: owner.teamId,
      // No "teste" (not tier A, no fuzzy pair); "rascunio" repeats so the
      // fake provider clears the 0.35 floor through the task prefixes.
      title: "Plano de rascunio de rascunio",
    })
    expect(
      (
        await searchIssues(
          db,
          searchEnv,
          owner.actor,
          "rascunio de teste",
          10,
          { semantic: "fallback" },
        )
      ).map((row) => row.id),
    ).toEqual([fuzzy.id, semantic.id])
    // The limit still cuts the semantic row when the fuzzy one fills it.
    expect(
      (
        await searchIssues(db, searchEnv, owner.actor, "rascunio de teste", 1, {
          semantic: "fallback",
        })
      ).map((row) => row.id),
    ).toEqual([fuzzy.id])
    // A row better than the fuzzy tier suppresses the semantic pass.
    const other = createMemoryDb()
    const otherOwner = await seedOwner(other)
    await createIssue(other, {
      actor: otherOwner.actor,
      now: new Date(base),
      teamId: otherOwner.teamId,
      title: "Rascunho de teste final",
    })
    await createIssue(other, {
      actor: otherOwner.actor,
      now: new Date(base + 1_000),
      teamId: otherOwner.teamId,
      title: "Plano de rascunio de rascunio",
    })
    await createIssue(other, {
      actor: otherOwner.actor,
      now: new Date(base + 2_000),
      teamId: otherOwner.teamId,
      title: "Rascunio de teste pronto",
    })
    expect(
      (
        await searchIssues(
          other,
          searchEnv,
          otherOwner.actor,
          "rascunio de teste",
          10,
          { semantic: "fallback" },
        )
      ).map((row) => row.title),
    ).toEqual(["Rascunio de teste pronto", "Rascunho de teste final"])
  })

  // DJA-287 follow-up (P3): the bounded scan only runs when the cheap
  // `LIKE` pass (plus the key rows) leaves room left; the `LIKE` rows are
  // not re-scored by the scan.
  test("searchIssues skips the title scan when the cheap LIKE pass fills the limit", async () => {
    const statements: string[] = []
    const db = createMemoryDb({
      onQuery: (query) => statements.push(query),
    })
    const owner = await seedOwner(db)
    const base = Date.parse("2026-10-12T00:00:00Z")
    const alpha = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base),
      teamId: owner.teamId,
      title: "Zebra alpha",
    })
    const beta = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 1_000),
      teamId: owner.teamId,
      title: "Zebra beta",
    })
    // Only the scan's fuzzy tier reaches "zebra" ("zabra" is one edit away);
    // the `LIKE` pass never sees it.
    const zabra = await createIssue(db, {
      actor: owner.actor,
      now: new Date(base + 2_000),
      teamId: owner.teamId,
      title: "Zabra cleanup",
    })
    statements.length = 0
    // The `LIKE` rows alone fill the limit: the bounded scan must not run,
    // so the fuzzy-only row stays out.
    const filled = await searchIssues(db, searchEnv, owner.actor, "zebra", 2)
    expect(filled.map((row) => row.id)).toEqual([beta.id, alpha.id])
    expect(scanQueries(statements)).toHaveLength(0)
    // One room left: the scan runs and adds the fuzzy-only row.
    statements.length = 0
    const open = await searchIssues(db, searchEnv, owner.actor, "zebra", 3)
    expect(open.map((row) => row.id)).toEqual([beta.id, alpha.id, zabra.id])
    expect(scanQueries(statements)).toHaveLength(1)
  })

  // Mutation captured: without the deadline, a gateway whose embedding
  // fetch never answers would hang the search indefinitely — the keyword
  // rows must still be returned right away.
  test("searchIssues returns the keyword hits within the semantic deadline when the embedding fetch stalls", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const hit = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "keyword hit",
    })
    // A provider that accepts the request and never answers, and ignores
    // the AbortSignal: only the deadline race can settle the search.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}))

    const remote: AppEnv = {
      AI_API_KEY: "fixture-key",
      AI_BASE_URL: "https://fixture.invalid/v1",
      APP_URL: "http://localhost:3000",
      BETTER_AUTH_SECRET: "test-secret-not-used-for-authentication",
      ENV: "test",
    }
    const started = Date.now()
    const rows = await searchIssues(db, remote, owner.actor, "keyword")
    const elapsed = Date.now() - started

    expect(rows.map((row) => row.id)).toEqual([hit.id])
    // The deadline is 800 ms; the search must settle well before a user
    // would call it stuck.
    expect(elapsed).toBeLessThan(1_500)
  })

  // Mutation captured: an issue-only menu search would never surface a
  // document sharing the query's words (documents have no keyword LIKE
  // path), and an additive budget would let the menu return more rows than
  // it was asked for.
  test("searchCommandMenu returns discriminated issue and document hits within one budget", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const issueTitle = "Corrigir cache de navegação entre páginas"
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: issueTitle,
    })
    const doc = await createArtifact(db, owner.actor, {
      bodyMarkdown: "Plano para corrigir a navegação do cache entre páginas.",
      kind: "doc",
      title: "Corrigir a navegação do cache",
    })
    await createArtifact(db, owner.actor, {
      bodyMarkdown: "Relatório de despesas do trimestre.",
      kind: "doc",
      title: "Relatório de despesas",
    })

    const hits = await searchCommandMenu(
      db,
      searchEnv,
      owner.actor,
      "navegação corrigir cache",
      10,
    )
    expect(hits).toContainEqual({
      id: issue.id,
      kind: "issue",
      key: issue.key,
      title: issueTitle,
    })
    expect(hits).toContainEqual({
      id: doc.id,
      kind: "document",
      title: doc.title,
    })
    // The unrelated document stays below the floor; nothing else matches.
    expect(hits).toHaveLength(2)

    // The budget is shared: at most one row, and the issue rows come first.
    const capped = await searchCommandMenu(
      db,
      searchEnv,
      owner.actor,
      "navegação corrigir cache",
      1,
    )
    expect(capped).toHaveLength(1)
    expect(capped[0]?.kind).toBe("issue")
  })

  // Mutation captured: a menu search that always blends the semantic pass
  // would bury the exact title match under every look-alike title.
  test("searchCommandMenu falls back to semantic hits only when no title matches", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const exact = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Tarefa 12 de layout",
    })
    const lookAlike = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Tarefa 13 de layout",
    })

    // The blended issue search still surfaces the look-alike.
    const blended = await searchIssues(
      db,
      searchEnv,
      owner.actor,
      "Tarefa 12 de layout",
    )
    expect(blended.map((row) => row.id)).toEqual([exact.id, lookAlike.id])

    const menu = await searchCommandMenu(
      db,
      searchEnv,
      owner.actor,
      "Tarefa 12 de layout",
      10,
    )
    expect(menu.map((hit) => hit.id)).toEqual([exact.id])

    // No title or key match: the semantic pass fills the menu.
    const fallback = await searchCommandMenu(
      db,
      searchEnv,
      owner.actor,
      "tarefa treze de layout",
      10,
    )
    expect(fallback.map((hit) => hit.id)).toContain(lookAlike.id)
  })

  test("every scalar mutation lands with its event and inbox row, or not at all", async () => {
    // Mutation captured: an update written before the event batch would
    // survive an injected commit failure and leave the trail (and the
    // inbox) silent about it.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createIssue(db, {
      actor: member.actor,
      teamId: owner.teamId,
      title: "Atomic",
    })
    const project = await createProject(db, { actor: owner.actor, name: "P" })
    /** Fails at `commit` (the second `db.run` of the in-memory `runAtomic`). */
    const failAtCommit = (): AppDatabase => {
      let runs = 0
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "run") {
            const value = Reflect.get(target, prop, receiver)
            return typeof value === "function" ? value.bind(target) : value
          }
          return async (...args: Parameters<typeof db.run>) => {
            runs += 1
            if (runs === 2) throw new Error("injected commit failure")
            return db.run(...args)
          }
        },
      }) as AppDatabase
    }
    const attempts: (() => Promise<unknown>)[] = [
      () =>
        updateIssueStatus(failAtCommit(), {
          actor: owner.actor,
          issueId: created.id,
          status: "in_progress",
        }),
      () =>
        updateIssuePriority(failAtCommit(), {
          actor: owner.actor,
          issueId: created.id,
          priority: "high",
        }),
      () =>
        assignIssue(failAtCommit(), {
          actor: owner.actor,
          assigneeUserId: member.userId,
          issueId: created.id,
        }),
      () =>
        updateIssueContent(failAtCommit(), {
          actor: owner.actor,
          description: "changed",
          issueId: created.id,
          title: "Renamed",
        }),
      () =>
        setIssueProject(failAtCommit(), {
          actor: owner.actor,
          issueId: created.id,
          projectId: project.id,
        }),
      () =>
        updateIssueDueDate(failAtCommit(), {
          actor: owner.actor,
          dueDate: "2026-10-01",
          issueId: created.id,
        }),
    ]
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toThrow("injected commit failure")
    }

    const after = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(after).toMatchObject({
      assigneeUserId: null,
      description: "",
      dueDate: null,
      priority: "none",
      projectId: null,
      status: "todo",
      title: "Atomic",
    })
    const trail = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(trail.map((row) => row.type)).toEqual(["issue.created"])
    expect(
      await db.query.notification.findMany({
        where: eq(notification.userId, member.userId),
      }),
    ).toEqual([])

    // The same batches, uninjected, land everything together: one event
    // per change and one inbox row each for the creator.
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: created.id,
      status: "in_progress",
    })
    await updateIssueContent(db, {
      actor: owner.actor,
      description: "changed",
      issueId: created.id,
      title: "Renamed",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })
    const landed = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(landed.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.status_changed",
      "issue.title_changed",
      "issue.description_changed",
      "issue.project_changed",
    ])
    const inbox = await db.query.notification.findMany({
      where: eq(notification.userId, member.userId),
    })
    expect(inbox.map((row) => row.activityEventId).sort()).toEqual(
      landed
        .slice(1)
        .map((row) => row.id)
        .sort(),
    )
  })

  test("a project unlinked between the read and the write is not linked, and records nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Link race",
    })
    const project = await createProject(db, { actor: owner.actor, name: "P" })
    const raced = beforeFirstBatch(db, async () => {
      await db.delete(projectTable).where(eq(projectTable.id, project.id))
    })

    await expect(
      setIssueProject(raced, {
        actor: owner.actor,
        issueId: created.id,
        projectId: project.id,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    const trail = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(trail.map((row) => row.type)).toEqual(["issue.created"])
  })

  test("listIssues carries the cycle number and name the list groups by", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      name: "Sprint Alpha",
      teamId: owner.teamId,
    })
    const inCycle = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "In cycle",
    })
    await setIssueCycle(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      issueId: inCycle.id,
    })
    await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Backlog",
    })

    const rows = await listIssues(db, owner.actor, { group: "cycle" })
    expect(
      rows
        .map((row) => [row.title, row.cycleId, row.cycleNumber, row.cycleName])
        .sort(),
    ).toEqual([
      ["Backlog", null, null, null],
      ["In cycle", cycle.id, 1, "Sprint Alpha"],
    ])
  })
})

describe("moveIssuesToTeam (DJA-639)", () => {
  test("moves the issue, renumbers it with the destination's sequence and keeps the rest", async () => {
    // Mutation captured: skipping the team write would keep the old key; skipping the sequence bump would duplicate the destination's next number.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const label = await createLabel(db, { actor: owner.actor, name: "infra" })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      name: "Sprint",
      teamId: owner.teamId,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      labelIds: [label.id],
      teamId: owner.teamId,
      title: "Movable",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })

    const result = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: dest.id,
    })

    expect(result.items).toEqual([
      {
        id: created.id,
        key: "AIE-1",
        number: 1,
        previousKey: "PLA-1",
      },
    ])
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(loaded.teamId).toBe(dest.id)
    expect(loaded.teamKey).toBe("AIE")
    expect(loaded.teamName).toBe("AI Engineering")
    expect(loaded.key).toBe("AIE-1")
    expect(loaded.number).toBe(1)
    // Cycles belong to one team; the rest survives the move.
    expect(loaded.cycleId).toBeNull()
    expect(loaded.projectId).toBe(project.id)
    expect(loaded.labels.map((row) => row.id)).toEqual([label.id])
    const sequences = await db
      .select({ id: team.id, seq: team.issueSequence })
      .from(team)
      .where(eq(team.workspaceId, owner.workspaceId))
    expect(
      Object.fromEntries(sequences.map((row) => [row.id, row.seq])),
    ).toEqual({ [owner.teamId]: 1, [dest.id]: 1 })
  })

  test("continues the destination's sequence and returns items in input order", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    await createIssue(db, {
      actor: owner.actor,
      teamId: dest.id,
      title: "Native AIE issue",
    })
    const first = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "First",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Second",
    })

    const result = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [first.id, second.id],
      teamId: dest.id,
    })

    expect(result.items).toEqual([
      { id: first.id, key: "AIE-2", number: 2, previousKey: "PLA-1" },
      { id: second.id, key: "AIE-3", number: 3, previousKey: "PLA-2" },
    ])
    const destTeam = await db
      .select({ seq: team.issueSequence })
      .from(team)
      .where(eq(team.id, dest.id))
    expect(destTeam[0]?.seq).toBe(3)
  })

  test("keeps the old key resolvable through the alias: get, resolve and exact search", async () => {
    // Mutation captured: dropping the alias insert would make the old key 404 the day after the move.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Old key stays valid",
    })
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: dest.id,
    })

    const byOldKey = await resolveIssueIdByKey(db, owner.actor, "PLA-1")
    expect(byOldKey).toBe(created.id)
    const byNewKey = await resolveIssueIdByKey(db, owner.actor, "AIE-1")
    expect(byNewKey).toBe(created.id)
    const loaded = await getIssue(db, { actor: owner.actor, issueId: byOldKey })
    expect(loaded.key).toBe("AIE-1")

    const found = await searchIssues(db, searchEnv, owner.actor, "PLA-1")
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ id: created.id, key: "AIE-1" })

    const aliases = await db
      .select()
      .from(issueKeyAlias)
      .where(eq(issueKeyAlias.issueId, created.id))
    expect(aliases).toEqual([
      expect.objectContaining({
        issueId: created.id,
        key: "PLA-1",
        workspaceId: owner.workspaceId,
      }),
    ])
  })

  test("answers the current exact key over the alias when the team key is reused", async () => {
    // The contract's future state: the original team's key is reused by a
    // new team, so one issue carries PLA-1 only as an alias and another
    // has PLA-1 as its current key. The current holder wins in the
    // resolver and in the exact-key search, whatever the freshness.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const moved = await createIssue(db, {
      actor: owner.actor,
      now: new Date(1000),
      teamId: owner.teamId,
      title: "Moved",
    })
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [moved.id],
      now: new Date(3000),
      teamId: dest.id,
    })
    // Reuse the original team's key on a new team: the freed key is taken
    // by the replacement team, whose new issue gets PLA-1 as its current
    // key while the moved issue keeps it as its alias.
    await db.update(team).set({ key: "OLD" }).where(eq(team.id, owner.teamId))
    const replacement = await createTeam(db, {
      actor: owner.actor,
      key: "PLA",
      name: "Replacement",
    })
    const current = await createIssue(db, {
      actor: owner.actor,
      now: new Date(2000),
      teamId: replacement.id,
      title: "Current",
    })
    expect(current.key).toBe("PLA-1")
    // The alias issue is newer (updatedAt 3000 vs 2000): freshness must
    // not decide between an exact key and an alias.
    expect(await resolveIssueIdByKey(db, owner.actor, "PLA-1")).toBe(current.id)
    const first = await searchIssues(db, searchEnv, owner.actor, "PLA-1", 1)
    expect(first.map((row) => row.id)).toEqual([current.id])
    const hits = await searchIssues(db, searchEnv, owner.actor, "PLA-1")
    expect(hits.map((row) => row.id)).toEqual([current.id, moved.id])
  })

  test("stacks aliases across repeated moves and both old keys keep resolving", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const aie = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const qa = await createTeam(db, {
      actor: owner.actor,
      key: "QAO",
      name: "QA/Ops",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Twice moved",
    })
    const hop1 = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: aie.id,
    })
    expect(hop1.items[0]?.key).toBe("AIE-1")
    const hop2 = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: qa.id,
    })
    expect(hop2.items[0]?.key).toBe("QAO-1")

    for (const oldKey of ["PLA-1", "AIE-1"]) {
      expect(await resolveIssueIdByKey(db, owner.actor, oldKey)).toBe(
        created.id,
      )
    }
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(loaded.key).toBe("QAO-1")
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: created.id })
    ).filter((row) => row.type === "issue.team_changed")
    expect(events.map((row) => JSON.parse(row.payload))).toEqual([
      {
        fromKey: "PLA-1",
        fromTeamId: owner.teamId,
        toKey: "AIE-1",
        toTeamId: aie.id,
      },
      {
        fromKey: "AIE-1",
        fromTeamId: aie.id,
        toKey: "QAO-1",
        toTeamId: qa.id,
      },
    ])
  })

  test("never resolves a moved key across workspaces", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const moved = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Mine",
    })
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [moved.id],
      teamId: dest.id,
    })
    // Both workspaces have a team `PLA` with a `PLA-1`: the outsider's
    // resolution must name their own issue, and their search must not see
    // the moved one through its new key either.
    const otherIssue = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Theirs",
    })
    expect(await resolveIssueIdByKey(db, other.actor, "PLA-1")).toBe(
      otherIssue.id,
    )
    expect(await searchIssues(db, searchEnv, other.actor, "AIE-1")).toEqual([])
    // The alias is workspace-scoped: the moved issue's new key is refused
    // for the outsider exactly like a key that never existed.
    await expect(
      resolveIssueIdByKey(db, other.actor, "AIE-1"),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      resolveIssueIdByKey(db, other.actor, "ZZZ-9"),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
  })

  test("rejects more than 200 distinct ids and writes nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const ids = []
    for (let index = 0; index < 201; index += 1) {
      ids.push(
        (
          await createIssue(db, {
            actor: owner.actor,
            teamId: owner.teamId,
            title: `Cap issue ${index + 1}`,
          })
        ).id,
      )
    }
    const before = await db.select({ id: activityEvent.id }).from(activityEvent)
    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: ids,
        teamId: dest.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyIssues" })
    expect(
      await db.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(before)
    const aliases = await db
      .select({ key: issueKeyAlias.key })
      .from(issueKeyAlias)
    expect(aliases).toHaveLength(0)
  })

  test("moves exactly 200, the inclusive cap", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const ids = []
    for (let index = 0; index < 200; index += 1) {
      ids.push(
        (
          await createIssue(db, {
            actor: owner.actor,
            teamId: owner.teamId,
            title: `Batch issue ${index + 1}`,
          })
        ).id,
      )
    }
    const result = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: ids,
      teamId: dest.id,
    })
    expect(result.items).toHaveLength(200)
    expect(result.items.map((row) => row.number)).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 1),
    )
    expect(new Set(result.items.map((row) => row.key))).toHaveLength(200)
    const sequences = await db
      .select({ id: team.id, seq: team.issueSequence })
      .from(team)
      .where(eq(team.workspaceId, owner.workspaceId))
    expect(
      Object.fromEntries(sequences.map((row) => [row.id, row.seq])),
    ).toEqual({ [owner.teamId]: 200, [dest.id]: 200 })
  })

  test("refuses a batch that carries a trashed issue, all-or-nothing", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const trashed = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Trashed",
    })
    const kept = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Kept",
    })
    await deleteIssue(db, { actor: owner.actor, issueId: trashed.id })

    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [trashed.id, kept.id],
        teamId: dest.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    const loaded = await getIssue(db, { actor: owner.actor, issueId: kept.id })
    expect(loaded).toMatchObject({ key: "PLA-2", teamId: owner.teamId })
    const sequences = await db
      .select({ seq: team.issueSequence })
      .from(team)
      .where(eq(team.id, dest.id))
    expect(sequences[0]?.seq).toBe(0)
    const events = await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.team_changed"))
    expect(events).toHaveLength(0)
  })

  test("refuses an unknown issue and a destination from another workspace", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Exists",
    })
    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [generateId()],
        teamId: other.teamId,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.notFound" })
    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [created.id],
        teamId: other.teamId,
      }),
    ).rejects.toMatchObject({ key: "errors.team.notFound" })
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(loaded).toMatchObject({ key: "PLA-1", teamId: owner.teamId })
  })

  test("skips issues already at the destination and moves the rest of the batch", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const native = await createIssue(db, {
      actor: owner.actor,
      teamId: dest.id,
      title: "Native",
    })
    const moved = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Moving in",
    })
    const result = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [native.id, moved.id],
      teamId: dest.id,
    })
    expect(result.items).toEqual([
      { id: moved.id, key: "AIE-2", number: 2, previousKey: "PLA-1" },
    ])
    const nativeEvents = await db
      .select({ id: activityEvent.id, type: activityEvent.type })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, native.id))
    expect(nativeEvents).toHaveLength(1)
    expect(nativeEvents[0]?.type).toBe("issue.created")
    // Nothing left to move writes nothing at all.
    const before = await db.select({ id: activityEvent.id }).from(activityEvent)
    const noop = await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [moved.id],
      teamId: dest.id,
    })
    expect(noop.items).toEqual([])
    expect(
      await db.select({ id: activityEvent.id }).from(activityEvent),
    ).toEqual(before)
  })

  test("records one issue.team_changed per moved issue and notifies the audience", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Watched move",
    })
    await addComment(db, {
      actor: member.actor,
      body: "Following this one",
      issueId: created.id,
    })

    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: dest.id,
    })

    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(activity.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.commented",
      "issue.team_changed",
    ])
    expect(activity.at(-1)?.payload).toEqual(
      JSON.stringify({
        fromKey: "PLA-1",
        toKey: "AIE-1",
        fromTeamId: owner.teamId,
        toTeamId: dest.id,
      }),
    )
    // The commenter is in the audience; the author (owner) never is.
    const memberNotifications = await db
      .select()
      .from(notification)
      .where(eq(notification.userId, member.userId))
    expect(memberNotifications).toHaveLength(1)
    expect(memberNotifications[0]?.issueId).toBe(created.id)
    const ownerNotifications = await db
      .select()
      .from(notification)
      .where(eq(notification.userId, owner.userId))
    expect(ownerNotifications).toHaveLength(1)
    const inbox = await listInbox(db, member.actor)
    expect(
      inbox
        .map((row) => row.type)
        .filter((type) => type === "issue.team_changed"),
    ).toHaveLength(1)
  })

  test("retries on a claim miss: a move racing another move keeps both aliases", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const aie = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const qa = await createTeam(db, {
      actor: owner.actor,
      key: "QAO",
      name: "QA/Ops",
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Racing move",
    })
    // The loser of the race is run through a proxy: its first batch lands
    // only after the rival move has committed, so its claim must miss.
    const raced = beforeFirstBatch(db, async () => {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [created.id],
        teamId: qa.id,
      })
    })
    const result = await moveIssuesToTeam(raced, {
      actor: owner.actor,
      issueIds: [created.id],
      teamId: aie.id,
    })
    expect(result.items).toEqual([
      { id: created.id, key: "AIE-1", number: 1, previousKey: "QAO-1" },
    ])
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(loaded).toMatchObject({ key: "AIE-1", teamId: aie.id })
    for (const oldKey of ["PLA-1", "QAO-1"]) {
      expect(await resolveIssueIdByKey(db, owner.actor, oldKey)).toBe(
        created.id,
      )
    }
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: created.id })
    ).filter((row) => row.type === "issue.team_changed")
    expect(events).toHaveLength(2)
  })

  test("a trashed originally-skipped issue aborts the whole batch", async () => {
    // The claim re-validates every input issue, not only the ones the move
    // writes: an input issue that was already in the destination and so
    // skipped must still be there (and untrashed) when the batch runs,
    // or nothing applies — not even the other issue's number.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const native = await createIssue(db, {
      actor: owner.actor,
      teamId: dest.id,
      title: "Native",
    })
    const other = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Other",
    })
    // The interleave lands between the read and the first batch: the
    // skipped input issue is trashed after it was observed.
    const raced = beforeFirstBatch(db, async () => {
      await deleteIssue(db, { actor: owner.actor, issueId: native.id })
    })
    await expect(
      moveIssuesToTeam(raced, {
        actor: owner.actor,
        issueIds: [native.id, other.id],
        teamId: dest.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.deleted" })
    // Nothing applied: the other issue keeps its key and the destination's
    // sequence is untouched (the native issue was AIE-1).
    const kept = await db.query.issue.findFirst({
      where: eq(issueTable.id, other.id),
    })
    expect(kept?.key).toBe("PLA-1")
    expect(kept?.teamId).toBe(owner.teamId)
    const seq = await db.query.team.findFirst({
      columns: { issueSequence: true },
      where: eq(team.id, dest.id),
    })
    expect(seq?.issueSequence).toBe(1)
  })

  test("two concurrent moves into the same destination allocate disjoint numbers", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const ids = []
    for (let index = 0; index < 4; index += 1) {
      ids.push(
        (
          await createIssue(db, {
            actor: owner.actor,
            teamId: owner.teamId,
            title: `Concurrent ${index + 1}`,
          })
        ).id,
      )
    }
    const [firstId, secondId, thirdId, fourthId] = ids
    const [first, second] = await Promise.all([
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [firstId, secondId],
        teamId: dest.id,
      }),
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [thirdId, fourthId],
        teamId: dest.id,
      }),
    ])
    const numbers = [...first.items, ...second.items]
      .map((row) => row.number)
      .sort((a, b) => a - b)
    expect(numbers).toEqual([1, 2, 3, 4])
    expect(new Set(numbers)).toHaveLength(4)
    const sequences = await db
      .select({ seq: team.issueSequence })
      .from(team)
      .where(eq(team.id, dest.id))
    expect(sequences[0]?.seq).toBe(4)
  })

  test("the 20th move lands and the 21st is refused without a write", async () => {
    // Every move leaves one permanent alias: twenty moves put the issue at
    // the cap, and the next move is refused before any write.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createTeam(db, {
      actor: owner.actor,
      key: "AAA",
      name: "AAA team",
    })
    const b = await createTeam(db, {
      actor: owner.actor,
      key: "BBB",
      name: "BBB team",
    })
    const shuttle = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Shuttle",
    })
    for (let move = 0; move < 20; move += 1) {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: move % 2 === 0 ? a.id : b.id,
      })
    }
    expect(
      await db
        .select()
        .from(issueKeyAlias)
        .where(eq(issueKeyAlias.issueId, shuttle.id)),
    ).toHaveLength(20)
    expect(
      await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.team_changed")),
    ).toHaveLength(20)
    const sequence = async (id: string) =>
      (
        await db
          .select({ seq: team.issueSequence })
          .from(team)
          .where(eq(team.id, id))
      )[0]?.seq
    const before = {
      a: await sequence(a.id),
      b: await sequence(b.id),
      owner: await sequence(owner.teamId),
    }
    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: a.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyTeamMoves" })
    // The refusal precedes every write: sequence, alias and event alike.
    expect({
      a: await sequence(a.id),
      b: await sequence(b.id),
      owner: await sequence(owner.teamId),
    }).toEqual(before)
    expect(
      await db
        .select()
        .from(issueKeyAlias)
        .where(eq(issueKeyAlias.issueId, shuttle.id)),
    ).toHaveLength(20)
    expect(
      await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.team_changed")),
    ).toHaveLength(20)
  })

  test("a mixed batch with one issue at the cap is refused as a whole", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createTeam(db, {
      actor: owner.actor,
      key: "AAA",
      name: "AAA team",
    })
    const b = await createTeam(db, {
      actor: owner.actor,
      key: "BBB",
      name: "BBB team",
    })
    const shuttle = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Shuttle",
    })
    for (let move = 0; move < 20; move += 1) {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: move % 2 === 0 ? a.id : b.id,
      })
    }
    const other = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Along for the ride",
    })
    await expect(
      moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [other.id, shuttle.id],
        teamId: a.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyTeamMoves" })
    // Nothing applied: the other issue kept its team and key, the shuttle
    // kept its aliases, and no new event landed.
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: other.id,
    })
    expect(loaded).toMatchObject({ teamId: owner.teamId, key: "PLA-2" })
    expect(
      await db
        .select()
        .from(issueKeyAlias)
        .where(eq(issueKeyAlias.issueId, shuttle.id)),
    ).toHaveLength(20)
    expect(
      await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.team_changed")),
    ).toHaveLength(20)
  })

  test("two concurrent moves at the cap: only the first lands", async () => {
    // Both calls read nineteen aliases and both pass the pre-check; the
    // batch re-evaluates the state, so only one move can land — the other
    // re-reads the shuttle already in the destination and moves nothing.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createTeam(db, {
      actor: owner.actor,
      key: "AAA",
      name: "AAA team",
    })
    const b = await createTeam(db, {
      actor: owner.actor,
      key: "BBB",
      name: "BBB team",
    })
    const shuttle = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Shuttle",
    })
    for (let move = 0; move < 19; move += 1) {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: move % 2 === 0 ? a.id : b.id,
      })
    }
    // Nineteen moves end in `a` (index 18 is even), so both calls race the
    // move of `a` into `b`: the 20th and last one.
    const raced = beforeFirstBatch(db, async () => {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: b.id,
      })
    })
    const result = await moveIssuesToTeam(raced, {
      actor: owner.actor,
      issueIds: [shuttle.id],
      teamId: b.id,
    })
    // The loser's claim misses on the team change; its retry sees the
    // shuttle already in the destination and moves nothing — the 20th
    // alias and event belong to the winner alone.
    expect(result).toEqual({ items: [] })
    const loaded = await getIssue(db, {
      actor: owner.actor,
      issueId: shuttle.id,
    })
    expect(loaded).toMatchObject({ teamId: b.id })
    expect(
      await db
        .select()
        .from(issueKeyAlias)
        .where(eq(issueKeyAlias.issueId, shuttle.id)),
    ).toHaveLength(20)
    expect(
      await db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.type, "issue.team_changed")),
    ).toHaveLength(20)
  })

  test("a move out and back during the batch is still held by the cap", async () => {
    // The shuttle sits in `b` with eighteen aliases when the call reads it.
    // Before its batch runs, two other moves take it to `a` and back to `b`:
    // the observed team matches again, so only the alias count in the claim
    // stops the 21st move.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createTeam(db, {
      actor: owner.actor,
      key: "AAA",
      name: "AAA team",
    })
    const b = await createTeam(db, {
      actor: owner.actor,
      key: "BBB",
      name: "BBB team",
    })
    const c = await createTeam(db, {
      actor: owner.actor,
      key: "CCC",
      name: "CCC team",
    })
    const shuttle = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Shuttle",
    })
    const other = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Along for the ride",
    })
    for (let move = 0; move < 18; move += 1) {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: move % 2 === 0 ? a.id : b.id,
      })
    }
    const raced = beforeFirstBatch(db, async () => {
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: a.id,
      })
      await moveIssuesToTeam(db, {
        actor: owner.actor,
        issueIds: [shuttle.id],
        teamId: b.id,
      })
    })
    await expect(
      moveIssuesToTeam(raced, {
        actor: owner.actor,
        issueIds: [shuttle.id, other.id],
        teamId: c.id,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyTeamMoves" })
    // Nothing of the refused call landed: the shuttle is back in `b` with
    // twenty aliases, the other issue kept its team and key, and `c` handed
    // out no number.
    expect(
      await getIssue(db, { actor: owner.actor, issueId: shuttle.id }),
    ).toMatchObject({ teamId: b.id })
    expect(
      await db
        .select()
        .from(issueKeyAlias)
        .where(eq(issueKeyAlias.issueId, shuttle.id)),
    ).toHaveLength(20)
    expect(
      await getIssue(db, { actor: owner.actor, issueId: other.id }),
    ).toMatchObject({ teamId: owner.teamId, key: "PLA-2" })
    const sequences = await db
      .select({ seq: team.issueSequence })
      .from(team)
      .where(eq(team.id, c.id))
    expect(sequences[0]?.seq).toBe(0)
  })

  test("the stored move payload carries exactly the allowlisted keys", async () => {
    // The batch builds its payload in SQL (a claimEvent override), which
    // bypasses the storage allow-list: the stored rows are asserted here —
    // exactly the two keys (team-key-number) and the two team ids, per
    // event.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const first = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Payload one",
    })
    const second = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Payload two",
    })
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds: [first.id, second.id],
      teamId: dest.id,
    })
    const stored = await db
      .select({ payload: activityEvent.payload })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.team_changed"))
    expect(stored).toHaveLength(2)
    for (const row of stored) {
      const payload = JSON.parse(row.payload)
      expect(Object.keys(payload).sort()).toEqual([
        "fromKey",
        "fromTeamId",
        "toKey",
        "toTeamId",
      ])
      for (const value of [payload.fromKey, payload.toKey]) {
        expect(value).toMatch(/^[A-Z][A-Z0-9]{1,5}-\d+$/)
      }
      expect(payload.fromTeamId).toBe(owner.teamId)
      expect(payload.toTeamId).toBe(dest.id)
    }
  })

  test("one fan-out for the whole batch lands exactly the per-event audience", async () => {
    // Three issues, two followers each: the batch's single fan-out must
    // notify the same recipients the per-event fan-outs did — the followers
    // of every moved issue, never the actor of the move — and do it in one
    // inbox insert, one prune and one webhook outbox, not per event.
    const queries: string[] = []
    const db = createMemoryDb({ onQuery: (query) => queries.push(query) })
    const owner = await seedOwner(db)
    const first = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const second = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const dest = await createTeam(db, {
      actor: owner.actor,
      key: "AIE",
      name: "AI Engineering",
    })
    const issueIds = []
    for (let index = 1; index <= 3; index += 1) {
      const created = await createIssue(db, {
        actor: owner.actor,
        teamId: owner.teamId,
        title: `Batch ${index}`,
      })
      for (const follower of [first, second]) {
        await addComment(db, {
          actor: follower.actor,
          body: "Following",
          issueId: created.id,
        })
      }
      issueIds.push(created.id)
    }
    queries.length = 0
    await moveIssuesToTeam(db, {
      actor: owner.actor,
      issueIds,
      teamId: dest.id,
    })
    expect(
      queries.filter((query) => /^insert into "notification"/i.test(query)),
    ).toHaveLength(1)
    expect(
      queries.filter((query) => /^delete from "notification"/i.test(query)),
    ).toHaveLength(1)
    expect(
      queries.filter((query) => /^insert into "webhook_delivery"/i.test(query)),
    ).toHaveLength(1)
    const moveEvents = await db
      .select({ id: activityEvent.id, issueId: activityEvent.issueId })
      .from(activityEvent)
      .where(eq(activityEvent.type, "issue.team_changed"))
    expect(moveEvents.map((row) => row.issueId)).toEqual(issueIds)
    const rows = await db
      .select({ userId: notification.userId, issueId: notification.issueId })
      .from(notification)
      .where(
        inArray(
          notification.activityEventId,
          moveEvents.map((row) => row.id),
        ),
      )
    // Exactly the two followers per moved issue: the owner is the actor of
    // the move and is never notified of it.
    expect(
      rows.map((row) => `${row.userId}\u0000${row.issueId}`).sort(),
    ).toEqual(
      issueIds
        .flatMap((issueId) =>
          [first.userId, second.userId].map(
            (userId) => `${userId}\u0000${issueId}`,
          ),
        )
        .sort(),
    )
  })
})

describe("issue milestones", () => {
  test("links only a milestone of the issue's own project and lists the name", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const otherProject = await createProject(db, {
      actor: owner.actor,
      name: "Other",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const foreign = await createMilestone(db, {
      actor: owner.actor,
      name: "Elsewhere",
      projectId: otherProject.id,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Needs a project",
    })
    await expect(
      setIssueMilestone(db, {
        actor: owner.actor,
        issueId: created.id,
        milestoneId: milestone.id,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.projectRequired" })

    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })
    await expect(
      setIssueMilestone(db, {
        actor: owner.actor,
        issueId: created.id,
        milestoneId: foreign.id,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.projectMismatch" })
    await expect(
      setIssueMilestone(db, {
        actor: owner.actor,
        issueId: created.id,
        milestoneId: "missing",
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.notFound" })

    const linked = await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: created.id,
      milestoneId: milestone.id,
      now: new Date("2026-09-02T12:00:00Z"),
    })
    expect(linked).toEqual({ id: created.id, milestoneId: milestone.id })
    const [row] = await listIssues(db, owner.actor, { project: [project.id] })
    expect(row).toMatchObject({
      id: created.id,
      milestoneId: milestone.id,
      milestoneName: "Alpha",
    })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({
      milestoneId: milestone.id,
      milestoneName: "Alpha",
    })

    // Setting the same project again keeps the milestone.
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ milestoneId: milestone.id })

    const moved = new Date("2026-09-03T12:00:00Z")
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      now: moved,
      projectId: otherProject.id,
    })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({
      milestoneId: null,
      milestoneName: null,
      projectId: otherProject.id,
    })
    const activity = await listActivity(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(
      activity
        .filter((event) => event.type === "issue.milestone_changed")
        .map(({ createdAt, payload }) => ({ createdAt, payload })),
    ).toEqual([
      {
        createdAt: new Date("2026-09-02T12:00:00Z"),
        payload: JSON.stringify({ from: "", to: milestone.id }),
      },
      {
        createdAt: moved,
        payload: JSON.stringify({ from: milestone.id, to: "" }),
      },
    ])

    await setIssueMilestone(db, {
      actor: owner.actor,
      issueId: created.id,
      milestoneId: null,
    })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ milestoneId: null })
  })

  test("a project change that wins the race refuses the milestone", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Core",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "Alpha",
      projectId: project.id,
    })
    const created = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Racy",
    })
    await setIssueProject(db, {
      actor: owner.actor,
      issueId: created.id,
      projectId: project.id,
    })
    const racing = beforeFirstBatch(db, async () => {
      await setIssueProject(db, {
        actor: owner.actor,
        issueId: created.id,
        projectId: null,
      })
    })
    await expect(
      setIssueMilestone(racing, {
        actor: owner.actor,
        issueId: created.id,
        milestoneId: milestone.id,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.projectRequired" })
    await expect(
      getIssue(db, { actor: owner.actor, issueId: created.id }),
    ).resolves.toMatchObject({ milestoneId: null, projectId: null })
  })
})

describe("createIssue with placement fields (atomic)", () => {
  const now = new Date("2026-10-02T12:00:00Z")

  type Fixture = Awaited<ReturnType<typeof fixture>>

  async function fixture(db: AppDatabase) {
    const owner = await seedOwner(db)
    const foreign = await seedOwner(db)
    const assignee = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const secondTeam = await createTeam(db, {
      actor: owner.actor,
      key: "QA",
      name: "Quality",
    })
    const project = await createProject(db, {
      actor: owner.actor,
      name: "Alpha",
    })
    const otherProject = await createProject(db, {
      actor: owner.actor,
      name: "Beta",
    })
    const milestone = await createMilestone(db, {
      actor: owner.actor,
      name: "M1",
      projectId: project.id,
    })
    const otherMilestone = await createMilestone(db, {
      actor: owner.actor,
      name: "M2",
      projectId: otherProject.id,
    })
    const foreignProject = await createProject(db, {
      actor: foreign.actor,
      name: "Foreign project",
    })
    const foreignMilestone = await createMilestone(db, {
      actor: foreign.actor,
      name: "Foreign milestone",
      projectId: foreignProject.id,
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      now,
    })
    const otherTeamCycle = await createCycle(db, {
      actor: owner.actor,
      teamId: secondTeam.id,
      now,
    })
    const foreignCycle = await createCycle(db, {
      actor: foreign.actor,
      teamId: foreign.teamId,
      now,
    })
    const label = await createLabel(db, {
      actor: owner.actor,
      name: "Urgent",
    })
    return {
      assignee,
      cycle,
      foreign,
      foreignCycle,
      foreignMilestone,
      foreignProject,
      label,
      milestone,
      otherMilestone,
      otherProject,
      otherTeamCycle,
      owner,
      project,
      secondTeam,
    }
  }

  /** No issue, label, issue activity or notification row; sequence untouched. */
  async function expectNothingLanded(db: AppDatabase, owner: Fixture["owner"]) {
    expect(
      await db
        .select()
        .from(issueTable)
        .where(eq(issueTable.workspaceId, owner.workspaceId)),
    ).toEqual([])
    expect(await db.select().from(issueLabel)).toEqual([])
    expect(
      await db
        .select()
        .from(activityEvent)
        .where(isNotNull(activityEvent.issueId)),
    ).toEqual([])
    expect(await db.query.notification.findMany({})).toEqual([])
    const [teamRow] = await db
      .select()
      .from(team)
      .where(eq(team.id, owner.teamId))
    expect(teamRow).toMatchObject({ issueSequence: 0 })
  }

  test("backlog plus a cycle lands as todo, like setIssueCycle promotes it", async () => {
    const db = createMemoryDb()
    const { cycle, owner } = await fixture(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      cycleId: cycle.id,
      status: "backlog",
      teamId: owner.teamId,
      title: "Planned from the backlog",
      now,
    })
    const issue = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(issue).toMatchObject({ cycleId: cycle.id, status: "todo" })
    const statusEvents = await db
      .select()
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.issueId, created.id),
          eq(activityEvent.type, "issue.status_changed"),
        ),
      )
    expect(statusEvents).toEqual([])
  })

  test("creates a fully placed issue in one call with the separate commands' events", async () => {
    const db = createMemoryDb()
    const { assignee, cycle, label, milestone, owner, project } =
      await fixture(db)
    const created = await createIssue(db, {
      actor: owner.actor,
      assigneeUserId: assignee.userId,
      cycleId: cycle.id,
      dueDate: "2026-10-10",
      estimate: 5,
      labelIds: [label.id],
      milestoneId: milestone.id,
      projectId: project.id,
      status: "in_progress",
      teamId: owner.teamId,
      title: "Fully placed",
      now,
    })
    const issue = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(issue).toMatchObject({
      assigneeUserId: assignee.userId,
      cycleId: cycle.id,
      dueDate: "2026-10-10",
      estimate: 5,
      milestoneId: milestone.id,
      projectId: project.id,
      status: "in_progress",
    })
    // One event per placement, with the payload the separate commands write.
    const trail = await db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.issueId, created.id))
    expect(trail.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.project_changed",
      "issue.milestone_changed",
      "issue.status_changed",
      "issue.assigned",
      "issue.cycle_changed",
    ])
    const byType = Object.fromEntries(
      trail.map((row) => [row.type, JSON.parse(row.payload)]),
    )
    expect(byType["issue.project_changed"]).toEqual({
      from: "",
      to: project.id,
    })
    expect(byType["issue.milestone_changed"]).toEqual({
      from: "",
      to: milestone.id,
    })
    expect(byType["issue.status_changed"]).toEqual({
      from: "todo",
      to: "in_progress",
    })
    expect(byType["issue.assigned"]).toEqual({
      assigneeUserId: assignee.userId,
    })
    expect(byType["issue.cycle_changed"]).toEqual({ from: "", to: cycle.id })
    expect(
      await db
        .select()
        .from(issueLabel)
        .where(eq(issueLabel.issueId, created.id)),
    ).toHaveLength(1)
    // Every placement event fans out to the assignee like the separate
    // commands do; the creator (the actor) is excluded.
    const placement = trail.filter((row) => row.type !== "issue.created")
    expect(
      (
        await db.query.notification.findMany({
          where: eq(notification.userId, assignee.userId),
        })
      )
        .map((row) => row.activityEventId)
        .sort(),
    ).toEqual(placement.map((row) => row.id).sort())
    expect(
      await db.query.notification.findMany({
        where: eq(notification.userId, owner.userId),
      }),
    ).toEqual([])
  })

  test("keeps todo and emits only issue.created when no placement field is given", async () => {
    const db = createMemoryDb()
    const { owner } = await fixture(db)
    for (const status of [undefined, "todo"] as const) {
      const created = await createIssue(db, {
        actor: owner.actor,
        status,
        teamId: owner.teamId,
        title: `Plain ${JSON.stringify(status)}`,
        now,
      })
      const issue = await getIssue(db, {
        actor: owner.actor,
        issueId: created.id,
      })
      expect(issue).toMatchObject({
        assigneeUserId: null,
        cycleId: null,
        milestoneId: null,
        projectId: null,
        status: "todo",
      })
      const trail = await db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, created.id))
      expect(trail.map((row) => row.type)).toEqual(["issue.created"])
    }
    expect(await db.query.notification.findMany({})).toEqual([])
  })

  test("refuses a milestone without a project and lands nothing", async () => {
    const db = createMemoryDb()
    const { milestone, owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        milestoneId: milestone.id,
        teamId: owner.teamId,
        title: "No project",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.projectRequired" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a milestone of another project and lands nothing", async () => {
    const db = createMemoryDb()
    const { otherMilestone, owner, project } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        milestoneId: otherMilestone.id,
        projectId: project.id,
        teamId: owner.teamId,
        title: "Wrong project milestone",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.projectMismatch" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a milestone from another workspace and lands nothing", async () => {
    const db = createMemoryDb()
    const { foreignMilestone, owner, project } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        milestoneId: foreignMilestone.id,
        projectId: project.id,
        teamId: owner.teamId,
        title: "Foreign milestone",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.milestone.notFound" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a cycle of another team and lands nothing", async () => {
    const db = createMemoryDb()
    const { otherTeamCycle, owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        cycleId: otherTeamCycle.id,
        teamId: owner.teamId,
        title: "Other team cycle",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.teamMismatch" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a completed cycle and lands nothing", async () => {
    const db = createMemoryDb()
    const { owner } = await fixture(db)
    const done = await createCycle(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      now,
    })
    await completeCycle(db, {
      actor: owner.actor,
      cycleId: done.id,
      now,
      rollover: "backlog",
    })
    await expect(
      createIssue(db, {
        actor: owner.actor,
        cycleId: done.id,
        teamId: owner.teamId,
        title: "Completed cycle",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.alreadyCompleted" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a cycle from another workspace and lands nothing", async () => {
    const db = createMemoryDb()
    const { foreignCycle, owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        cycleId: foreignCycle.id,
        teamId: owner.teamId,
        title: "Foreign cycle",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.cycle.notFound" })
    await expectNothingLanded(db, owner)
  })

  test("refuses an assignee that is not a member and lands nothing", async () => {
    const db = createMemoryDb()
    const { foreign, owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        assigneeUserId: foreign.userId,
        teamId: owner.teamId,
        title: "Foreign assignee",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.assigneeNotMember" })
    await expectNothingLanded(db, owner)
  })

  test("refuses a project from another workspace and lands nothing", async () => {
    const db = createMemoryDb()
    const { foreignProject, owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        projectId: foreignProject.id,
        teamId: owner.teamId,
        title: "Foreign project",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    await expectNothingLanded(db, owner)
  })

  test("refuses an invalid status and lands nothing", async () => {
    const db = createMemoryDb()
    const { owner } = await fixture(db)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        status: "wip",
        teamId: owner.teamId,
        title: "Bad status",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.statusInvalid" })
    await expectNothingLanded(db, owner)
  })

  test("lands nothing when the project disappears before the batch", async () => {
    const db = createMemoryDb()
    const { owner } = await fixture(db)
    // A project without children: the deletion below is the only change.
    const bare = await createProject(db, {
      actor: owner.actor,
      name: "Bare",
    })
    const racing = beforeFirstBatch(db, async () => {
      await db.delete(projectTable).where(eq(projectTable.id, bare.id))
    })
    await expect(
      createIssue(racing, {
        actor: owner.actor,
        projectId: bare.id,
        teamId: owner.teamId,
        title: "Racy project",
        now,
      }),
    ).rejects.toMatchObject({ key: "errors.project.notFound" })
    await expectNothingLanded(db, owner)
  })
})

describe("comment edit and delete", () => {
  async function fixture(db: AppDatabase) {
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      name: "Membro",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Da vida do comentário",
    })
    const comment = await addComment(db, {
      actor: member.actor,
      body: "texto original",
      issueId: issue.id,
    })
    return { comment, issue, member, owner }
  }

  async function eventsOfType(
    db: AppDatabase,
    type: string,
  ): Promise<{ id: string; payload: string }[]> {
    return db
      .select({ id: activityEvent.id, payload: activityEvent.payload })
      .from(activityEvent)
      .where(eq(activityEvent.type, type))
  }

  test("editing and deleting a comment notify nobody", async () => {
    // Mutation captured: fanning the claim's notifications out again would
    // ping the issue's audience on every edit and removal.
    const db = createMemoryDb()
    const { comment, member } = await fixture(db)
    const count = async () => (await db.select().from(notification)).length
    const before = await count()
    await editComment(db, {
      actor: member.actor,
      body: "texto novo",
      commentId: comment.id,
    })
    await deleteComment(db, { actor: member.actor, commentId: comment.id })
    expect(await count()).toBe(before)
  })

  test("author edits own comment: body and updatedAt move, event carries no body", async () => {
    // Mutation captured: writing the body into the event payload or skipping
    // updatedAt would leak the text into the audit trail / hide the edit.
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    const before = (
      await listComments(db, { actor: owner.actor, issueId: issue.id })
    )[0]
    const now = new Date("2026-10-03T10:00:00.000Z")
    const edited = await editComment(db, {
      actor: member.actor,
      body: "texto novo",
      commentId: comment.id,
      now,
    })
    expect(edited).toEqual({ edited: true, id: comment.id })
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({
      authorUserId: member.userId,
      body: "texto novo",
      deletedAt: null,
      id: comment.id,
      updatedAt: now,
    })
    // createdAt never moves: the edit only stamps updatedAt.
    expect(row.createdAt.getTime()).toBe(before.createdAt.getTime())
    const events = await eventsOfType(db, "comment.updated")
    expect(events).toHaveLength(1)
    expect(events[0].payload).toBe("{}")
    expect(JSON.parse(events[0].payload)).not.toHaveProperty("body")
  })

  test("an edit with the identical body is a no-op: no event, no updatedAt", async () => {
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    const now = new Date("2026-10-03T10:00:00.000Z")
    const result = await editComment(db, {
      actor: member.actor,
      body: "texto original",
      commentId: comment.id,
      now,
    })
    expect(result).toEqual({ edited: false, id: comment.id })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(0)
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original", updatedAt: null })
  })

  test("a non-author edit is refused and changes nothing", async () => {
    // Mutation captured: dropping the authorUserId guard would let any
    // member rewrite others' comments.
    const db = createMemoryDb()
    const { comment, issue, owner } = await fixture(db)
    await expect(
      editComment(db, {
        actor: owner.actor,
        body: "texto do dono",
        commentId: comment.id,
      }),
    ).rejects.toMatchObject({ key: "errors.comment.notAuthor" })
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original", updatedAt: null })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(0)
  })

  test("editing a deleted comment is refused for its own author", async () => {
    const db = createMemoryDb()
    const { comment, issue, member } = await fixture(db)
    await deleteComment(db, { actor: member.actor, commentId: comment.id })
    await expect(
      editComment(db, {
        actor: member.actor,
        body: "de volta",
        commentId: comment.id,
      }),
    ).rejects.toMatchObject({ key: "errors.comment.deleted" })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(0)
    const [row] = await listComments(db, {
      actor: member.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "", deletedAt: expect.any(Date) })
  })

  test("an author who is no longer a member cannot edit", async () => {
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    await removeMember(db, { actor: owner.actor, userId: member.userId })
    await expect(
      editComment(db, {
        actor: member.actor,
        body: "de fora",
        commentId: comment.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original" })
  })

  test("a member of another workspace cannot edit the comment", async () => {
    const db = createMemoryDb()
    const { comment, issue, owner } = await fixture(db)
    const outsider = await seedOwner(db, { email: "other-ws@cinzel.local" })
    await expect(
      editComment(db, {
        actor: outsider.actor,
        body: "intruso",
        commentId: comment.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original" })
  })

  test("a delete that lands between the read and the batch makes the edit a no-op", async () => {
    // The claim is the guard: the interleaved delete wins and the edit must
    // write neither the body nor the event.
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    const racing = beforeFirstBatch(db, async () => {
      await deleteComment(db, { actor: owner.actor, commentId: comment.id })
    })
    const result = await editComment(racing, {
      actor: member.actor,
      body: "riscado",
      commentId: comment.id,
    })
    expect(result).toEqual({ edited: false, id: comment.id })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(0)
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(1)
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "", deletedAt: expect.any(Date) })
  })

  test("author deletes own comment: body emptied, row keeps its place", async () => {
    // Mutation captured: leaving the body in place would keep the text
    // readable through every comment read.
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    const now = new Date("2026-10-03T11:00:00.000Z")
    const result = await deleteComment(db, {
      actor: member.actor,
      commentId: comment.id,
      now,
    })
    expect(result).toEqual({ deleted: true, id: comment.id })
    const rows = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      body: "",
      deletedAt: now,
      id: comment.id,
      updatedAt: null,
    })
    const events = await eventsOfType(db, "comment.deleted")
    expect(events).toHaveLength(1)
    expect(events[0].payload).toBe("{}")
    // The issue still resolves and the thread keeps its single row.
    await expect(
      getIssue(db, { actor: owner.actor, issueId: issue.id }),
    ).resolves.toBeTruthy()
  })

  test("an admin deletes another member's comment", async () => {
    const db = createMemoryDb()
    const { comment, issue, member, owner } = await fixture(db)
    const result = await deleteComment(db, {
      actor: owner.actor,
      commentId: comment.id,
    })
    expect(result).toEqual({ deleted: true, id: comment.id })
    const [row] = await listComments(db, {
      actor: member.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "", deletedAt: expect.any(Date) })
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(1)
  })

  test("a plain member cannot delete another member's comment", async () => {
    // Mutation captured: letting the member role through would bypass the
    // author/admin rule.
    const db = createMemoryDb()
    const { comment, issue, owner } = await fixture(db)
    const other = await seedMember(db, {
      name: "Outro",
      role: "member",
      workspaceId: owner.workspaceId,
    })
    await expect(
      deleteComment(db, { actor: other.actor, commentId: comment.id }),
    ).rejects.toMatchObject({ key: "errors.workspace.forbidden" })
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original", deletedAt: null })
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(0)
  })

  test("a second delete is a no-op: exactly one comment.deleted event", async () => {
    const db = createMemoryDb()
    const { comment, member } = await fixture(db)
    const first = await deleteComment(db, {
      actor: member.actor,
      commentId: comment.id,
    })
    const second = await deleteComment(db, {
      actor: member.actor,
      commentId: comment.id,
    })
    expect(first).toEqual({ deleted: true, id: comment.id })
    expect(second).toEqual({ deleted: false, id: comment.id })
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(1)
  })

  test("concurrent deletes: only one event and one body wipe", async () => {
    const db = createMemoryDb()
    const { comment, member, owner } = await fixture(db)
    const racing = beforeFirstBatch(db, async () => {
      await deleteComment(db, { actor: owner.actor, commentId: comment.id })
    })
    const result = await deleteComment(racing, {
      actor: member.actor,
      commentId: comment.id,
    })
    expect(result.deleted).toBe(false)
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(1)
    const rows = await db
      .select()
      .from(commentTable)
      .where(eq(commentTable.id, comment.id))
    expect(rows).toHaveLength(1)
    expect(rows[0].body).toBe("")
  })

  test("a member of another workspace cannot delete the comment", async () => {
    const db = createMemoryDb()
    const { comment, issue, owner } = await fixture(db)
    const outsider = await seedOwner(db, { email: "other-ws-2@cinzel.local" })
    await expect(
      deleteComment(db, { actor: outsider.actor, commentId: comment.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    const [row] = await listComments(db, {
      actor: owner.actor,
      issueId: issue.id,
    })
    expect(row).toMatchObject({ body: "texto original", deletedAt: null })
  })

  test("an edit whose author loses membership before the batch writes nothing and is refused", async () => {
    // The claim re-checks membership at write time: a revocation between the
    // pre-check read and the batch must leave body, updatedAt and trail alone
    // and refuse with the existing forbidden key.
    const db = createMemoryDb()
    const { comment, member, owner } = await fixture(db)
    const raced = beforeFirstBatch(db, async () => {
      await db
        .delete(workspaceMembership)
        .where(
          and(
            eq(workspaceMembership.userId, member.userId),
            eq(workspaceMembership.workspaceId, owner.workspaceId),
          ),
        )
    })
    await expect(
      editComment(raced, {
        actor: member.actor,
        body: "após a remoção",
        commentId: comment.id,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const [row] = await db
      .select()
      .from(commentTable)
      .where(eq(commentTable.id, comment.id))
    expect(row.body).toBe("texto original")
    expect(row.updatedAt).toBeNull()
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(0)
  })

  test("a lost edit claim is a no-op even when the body moves again before the classification", async () => {
    // The claim loses to an identical concurrent edit, and another valid edit
    // lands right after the batch: the author is still a member, so the answer
    // is the no-op, never a permission refusal inferred from the moved body.
    const db = createMemoryDb()
    const { comment, member } = await fixture(db)
    let runs = 0
    const raced = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (prop !== "run") {
          return typeof value === "function" ? value.bind(target) : value
        }
        return async (...args: unknown[]) => {
          runs++
          if (runs === 1) {
            await editComment(db, {
              actor: member.actor,
              body: "mesmo corpo",
              commentId: comment.id,
            })
          }
          const result = await (
            target.run as (...rest: unknown[]) => Promise<unknown>
          )(...args)
          if (runs === 2) {
            await editComment(db, {
              actor: member.actor,
              body: "edição seguinte",
              commentId: comment.id,
            })
          }
          return result
        }
      },
    }) as AppDatabase
    await expect(
      editComment(raced, {
        actor: member.actor,
        body: "mesmo corpo",
        commentId: comment.id,
      }),
    ).resolves.toEqual({ edited: false, id: comment.id })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(2)
  })

  test("a delete whose author loses membership before the batch writes nothing and is refused", async () => {
    // Being the author is not enough at write time: a removed member keeps
    // no right over the thread.
    const db = createMemoryDb()
    const { comment, member, owner } = await fixture(db)
    const raced = beforeFirstBatch(db, async () => {
      await db
        .delete(workspaceMembership)
        .where(
          and(
            eq(workspaceMembership.userId, member.userId),
            eq(workspaceMembership.workspaceId, owner.workspaceId),
          ),
        )
    })
    await expect(
      deleteComment(raced, { actor: member.actor, commentId: comment.id }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const [row] = await db
      .select()
      .from(commentTable)
      .where(eq(commentTable.id, comment.id))
    expect(row.body).toBe("texto original")
    expect(row.deletedAt).toBeNull()
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(0)
  })

  test("a delete whose admin is downgraded before the batch writes nothing and is refused", async () => {
    // The request actor still carries the admin role snapshot, but the claim
    // reads the persisted role: a downgrade between check and batch must write
    // nothing and refuse with the existing forbidden key.
    const db = createMemoryDb()
    const { comment, owner } = await fixture(db)
    const admin = await seedMember(db, {
      name: "Admin",
      role: "admin",
      workspaceId: owner.workspaceId,
    })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(workspaceMembership)
        .set({ role: "member" })
        .where(eq(workspaceMembership.userId, admin.userId))
    })
    await expect(
      deleteComment(raced, { actor: admin.actor, commentId: comment.id }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    const [row] = await db
      .select()
      .from(commentTable)
      .where(eq(commentTable.id, comment.id))
    expect(row.body).toBe("texto original")
    expect(row.deletedAt).toBeNull()
    expect(await eventsOfType(db, "comment.deleted")).toHaveLength(0)
  })

  test("two concurrent edits with the same body reserve one event", async () => {
    // The identical-body no-op is re-validated inside the claim: if the first
    // edit lands between the second read and its batch, the second must not
    // write a body that already matches and must not add an event.
    const db = createMemoryDb()
    const { comment, member } = await fixture(db)
    const raced = beforeFirstBatch(db, async () => {
      const first = await editComment(db, {
        actor: member.actor,
        body: "mesmo novo corpo",
        commentId: comment.id,
      })
      expect(first.edited).toBe(true)
    })
    const second = await editComment(raced, {
      actor: member.actor,
      body: "mesmo novo corpo",
      commentId: comment.id,
    })
    expect(second).toMatchObject({ edited: false, id: comment.id })
    expect(await eventsOfType(db, "comment.updated")).toHaveLength(1)
  })
})

describe("migrations over a pre-existing database", () => {
  test("the full sequence keeps the sentinel rows and backfills the new columns", () => {
    // A database as it stood after `0001`: a sentinel issue, comment and
    // activity event that every later migration (0002 through 0030) must
    // preserve — with 0003 backfilling the legacy activity as `human` and
    // 0006 adding the nullable issue property columns.
    const Database =
      require("better-sqlite3") as typeof import("better-sqlite3")
    const sqlite = new Database(":memory:")
    sqlite.exec("pragma foreign_keys = on")
    sqlite.exec(loadMigrationSql("0001"))
    try {
      const suffix = crypto.randomUUID()
      const ids = {
        activity: `migration-activity-${suffix}`,
        comment: `migration-comment-${suffix}`,
        issue: `migration-issue-${suffix}`,
        team: `migration-team-${suffix}`,
        user: `migration-user-${suffix}`,
        workspace: `migration-workspace-${suffix}`,
      }
      const now = Date.now()
      sqlite
        .prepare(
          "INSERT INTO user (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)",
        )
        .run(ids.user, "Migration User", `${ids.user}@cinzel.local`, now, now)
      sqlite
        .prepare(
          "INSERT INTO workspace (id, name, createdAt, updatedAt) VALUES (?, ?, ?, ?)",
        )
        .run(ids.workspace, "Migration Workspace", now, now)
      sqlite
        .prepare(
          "INSERT INTO team (id, workspaceId, key, name, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(ids.team, ids.workspace, "MIG", "Migration Team", now, now)
      sqlite
        .prepare(
          "INSERT INTO issue (id, workspaceId, teamId, key, number, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          ids.issue,
          ids.workspace,
          ids.team,
          "MIG-1",
          1,
          "Migration sentinel",
          now,
          now,
        )
      sqlite
        .prepare(
          "INSERT INTO comment (id, workspaceId, issueId, authorUserId, body, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          ids.comment,
          ids.workspace,
          ids.issue,
          ids.user,
          "Must survive migration",
          now,
        )
      sqlite
        .prepare(
          "INSERT INTO activity_event (id, workspaceId, issueId, actorUserId, type, payload, createdAt) VALUES (?, ?, ?, ?, ?, '{}', ?)",
        )
        .run(
          ids.activity,
          ids.workspace,
          ids.issue,
          ids.user,
          "issue.created",
          now,
        )

      sqlite.exec(loadMigrationSqlSince("0002"))

      expect(
        sqlite
          .prepare("SELECT count(*) AS value FROM issue WHERE id = ?")
          .get(ids.issue),
      ).toEqual({ value: 1 })
      expect(
        sqlite
          .prepare("SELECT count(*) AS value FROM comment WHERE id = ?")
          .get(ids.comment),
      ).toEqual({ value: 1 })
      expect(
        sqlite
          .prepare("SELECT count(*) AS value FROM activity_event WHERE id = ?")
          .get(ids.activity),
      ).toEqual({ value: 1 })
      // 0003: the legacy row is backfilled as a human with no credential.
      expect(
        sqlite
          .prepare(
            "SELECT actorKind, actorCredentialId FROM activity_event WHERE id = ?",
          )
          .get(ids.activity),
      ).toEqual({ actorCredentialId: null, actorKind: "human" })
      expect(
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'apikey' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map((row) => (row as { name: string }).name),
      ).toEqual([
        "idx_apikey_expires",
        "idx_apikey_reference",
        "uniq_apikey_key",
      ])
      // 0006: the property columns land nullable on the legacy row.
      expect(
        sqlite
          .prepare(
            "SELECT parentId, dueDate, estimate, createdByUserId FROM issue WHERE key = 'MIG-1'",
          )
          .get(),
      ).toEqual({
        createdByUserId: null,
        dueDate: null,
        estimate: null,
        parentId: null,
      })
    } finally {
      sqlite.close()
    }
  })
})
