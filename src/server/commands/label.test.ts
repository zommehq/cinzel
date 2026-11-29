import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { issueLabelsMax, workspaceLabelsMax } from "@/lib/issue-fields"
import { generateId } from "@/server/db/id"
import { activityEvent, issueLabel, label } from "@/server/db/schema"
import { isUniqueViolation } from "@/server/db/transaction"
import { ForbiddenError, NotFoundError, ValidationError } from "@/server/errors"
import { createMemoryDb, seedMember, seedOwner } from "@/server/test/memory-db"
import { createIssue, getIssue, listActivity, listIssues } from "./issue"
import {
  archiveLabel,
  createLabel,
  listLabels,
  setIssueLabels,
  updateLabel,
} from "./label"
import type { AppDatabase } from "./types"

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
  let attempt = 0
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "run") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: Parameters<typeof db.run>) => {
        const currentAttempt = attempt / 2
        if (attempt % 2 === 0 && currentAttempt < 3) {
          await interleave(currentAttempt)
        }
        attempt += 1
        return db.run(...args)
      }
    },
  }) as AppDatabase
}

/** Makes every insert into `issue_label` fail once it is awaited. */
function failingIssueLabelInsert(db: AppDatabase) {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "insert") {
        const value = Reflect.get(target, prop, receiver)
        return typeof value === "function" ? value.bind(target) : value
      }
      return (table: Parameters<typeof db.insert>[0]) => {
        if (table !== issueLabel) return db.insert(table)
        const failing = {
          onConflictDoNothing: () => failing,
          returning: () => failing,
          select: () => failing,
          // biome-ignore lint/suspicious/noThenProperty: mimics drizzle's thenable statement
          then: (_resolve: unknown, reject: (error: Error) => void) =>
            reject(new Error("injected insert failure")),
          values: () => failing,
        }
        return failing as unknown as ReturnType<typeof db.insert>
      }
    },
  }) as AppDatabase
}

describe("label commands", () => {
  test("any member creates labels; names are unique per workspace ignoring case", async () => {
    // Mutation captured: dropping the lower() comparison would allow "bug" beside "Bug".
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const member = await seedMember(db, {
      role: "member",
      workspaceId: owner.workspaceId,
    })
    const created = await createLabel(db, {
      actor: member.actor,
      color: "red",
      name: "  Bug ",
    })
    expect(created).toMatchObject({ color: "red", name: "Bug" })
    await expect(
      createLabel(db, { actor: owner.actor, name: "bug" }),
    ).rejects.toMatchObject({ key: "errors.label.nameTaken" })
    await expect(
      createLabel(db, { actor: owner.actor, name: "   " }),
    ).rejects.toMatchObject({ key: "errors.label.nameRequired" })
    await expect(
      createLabel(db, { actor: owner.actor, name: "x".repeat(41) }),
    ).rejects.toMatchObject({ key: "errors.label.nameTooLong" })
    await expect(
      createLabel(db, { actor: owner.actor, color: "teal", name: "Teal" }),
    ).rejects.toMatchObject({ key: "errors.label.colorInvalid" })
    const audited = await db.query.activityEvent.findFirst({
      where: and(
        eq(activityEvent.targetType, "label"),
        eq(activityEvent.targetId, created.id),
      ),
    })
    expect(audited).toMatchObject({
      actorUserId: member.userId,
      type: "label.created",
    })
  })

  test("refuses writes from a role without write permission", async () => {
    // Mutation captured: skipping assertWorkspaceWrite would let a non-member actor object write.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await expect(
      createLabel(db, {
        actor: { ...owner.actor, role: "viewer" as never },
        name: "Nope",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })

  test("update renames and recolors; rename collides case-insensitively", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "Backend" })
    await createLabel(db, { actor: owner.actor, name: "Frontend" })
    const updated = await updateLabel(db, {
      actor: owner.actor,
      color: "blue",
      labelId: a.id,
      name: "API",
    })
    expect(updated).toMatchObject({ color: "blue", name: "API" })
    await expect(
      updateLabel(db, {
        actor: owner.actor,
        labelId: a.id,
        name: "frontend",
      }),
    ).rejects.toMatchObject({ key: "errors.label.nameTaken" })
    // Renaming to the same name (different case) is allowed: it is still "ours".
    await expect(
      updateLabel(db, { actor: owner.actor, labelId: a.id, name: "api" }),
    ).resolves.toMatchObject({ name: "api" })
  })

  test("archived labels leave the picker but stay on issues", async () => {
    // Mutation captured: deleting instead of archiving would strip the label from every issue.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const bug = await createLabel(db, { actor: owner.actor, name: "Bug" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Crash",
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [bug.id],
    })
    await archiveLabel(db, { actor: owner.actor, labelId: bug.id })
    expect(await listLabels(db, owner.actor)).toEqual([])
    expect(
      (await listLabels(db, owner.actor, { includeArchived: true })).map(
        (row) => row.id,
      ),
    ).toEqual([bug.id])
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels.map((row) => row.id)).toEqual([bug.id])
    // Keeping the archived label in the set is fine; adding it elsewhere is not.
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [bug.id],
      }),
    ).resolves.toMatchObject({ labelIds: [bug.id] })
    const other = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Other",
    })
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: other.id,
        labelIds: [bug.id],
      }),
    ).rejects.toMatchObject({ key: "errors.label.archived" })
  })

  test("setIssueLabels diffs the set and records one event with added/removed", async () => {
    // Mutation captured: recording one event per label would double the feed; a full replace would lose the diff.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const b = await createLabel(db, { actor: owner.actor, name: "B" })
    const c = await createLabel(db, { actor: owner.actor, name: "C" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Labelled",
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [a.id, b.id],
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [b.id, c.id, c.id],
    })
    // Same set again: no write, no event.
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [c.id, b.id],
    })
    const events = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.issueId, issue.id),
        eq(activityEvent.type, "issue.labels_changed"),
      ),
    })
    expect(events).toHaveLength(2)
    expect(JSON.parse(events[1]?.payload ?? "{}")).toEqual({
      added: c.id,
      removed: a.id,
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels.map((row) => row.name)).toEqual(["B", "C"])
  })

  test("label events retain ids and enums without persisting hostile names or descriptions", async () => {
    // Mutation captured: copying label names or descriptions into event payloads stores user supplied text.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const marker = "hostile-label-marker"
    const created = await createLabel(db, {
      actor: owner.actor,
      color: "red",
      name: `${marker}-created`,
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Label event payloads",
    })
    await setIssueLabels(db, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [created.id],
    })
    await updateLabel(db, {
      actor: owner.actor,
      description: `${marker}-description`,
      labelId: created.id,
      name: `${marker}-updated`,
    })
    await archiveLabel(db, { actor: owner.actor, labelId: created.id })

    const rows = await db.query.activityEvent.findMany({
      where: eq(activityEvent.workspaceId, owner.workspaceId),
    })
    const labelEvents = rows.filter((row) =>
      ["label.created", "label.updated", "label.archived"].includes(row.type),
    )
    const issueLabelEvent = rows.find(
      (row) => row.type === "issue.labels_changed",
    )
    expect(labelEvents.map((row) => row.type)).toEqual([
      "label.created",
      "label.updated",
      "label.archived",
    ])
    expect(labelEvents.map((row) => JSON.parse(row.payload))).toEqual([
      { color: "red" },
      {},
      {},
    ])
    expect(labelEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorUserId: owner.userId,
          targetId: created.id,
          targetType: "label",
          type: "label.created",
        }),
      ]),
    )
    expect(issueLabelEvent).toMatchObject({
      actorUserId: owner.userId,
      issueId: issue.id,
      targetId: issue.id,
      targetType: "issue",
      type: "issue.labels_changed",
    })
    expect(JSON.parse(issueLabelEvent?.payload ?? "null")).toEqual({
      added: created.id,
      removed: "",
    })
    expect(JSON.stringify([...labelEvents, issueLabelEvent])).not.toContain(
      marker,
    )
  })

  test("a label from another workspace is not found", async () => {
    // Mutation captured: looking labels up by id alone would let a foreign label leak in.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const foreign = await createLabel(db, {
      actor: other.actor,
      name: "Theirs",
    })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Mine",
    })
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [foreign.id],
      }),
    ).rejects.toMatchObject({ key: "errors.label.notFound" })
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [foreign.id],
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      updateLabel(db, { actor: owner.actor, labelId: foreign.id, name: "X" }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      archiveLabel(db, { actor: owner.actor, labelId: foreign.id }),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect(await listLabels(db, owner.actor)).toEqual([])
  })

  test("createIssue attaches labels and refuses archived ones", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const gone = await createLabel(db, { actor: owner.actor, name: "Gone" })
    await archiveLabel(db, { actor: owner.actor, labelId: gone.id })
    const created = await createIssue(db, {
      actor: owner.actor,
      labelIds: [a.id],
      teamId: owner.teamId,
      title: "With label",
    })
    const [listed] = await listIssues(db, owner.actor, { label: [a.id] })
    expect(listed?.id).toBe(created.id)
    expect(listed?.labels).toEqual([{ color: "gray", id: a.id, name: "A" }])
    await expect(
      createIssue(db, {
        actor: owner.actor,
        labelIds: [gone.id],
        teamId: owner.teamId,
        title: "Archived label",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("the unique index folds case, so a raced or bypassing write cannot add 'bug' beside 'Bug'", async () => {
    // Mutation captured: a binary (workspaceId, name) index lets both rows in.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await createLabel(db, { actor: owner.actor, name: "Bug" })
    const now = new Date()
    await expect(
      db.insert(label).values({
        archivedAt: null,
        color: "gray",
        createdAt: now,
        description: "",
        id: generateId(),
        name: "BUG",
        updatedAt: now,
        workspaceId: owner.workspaceId,
      }),
    ).rejects.toSatisfy((error) =>
      isUniqueViolation(error, "label_workspace_name_unique"),
    )
    // Another workspace may use the same name.
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await expect(
      createLabel(db, { actor: other.actor, name: "bug" }),
    ).resolves.toMatchObject({ name: "bug" })
    // Two concurrent creates of the same name: the pre-check passes for both,
    // the index decides, and the loser gets the domain error with no event.
    const raced = beforeFirstBatch(db, async () => {
      await createLabel(db, { actor: owner.actor, name: "Ops" })
    })
    await expect(
      createLabel(raced, { actor: owner.actor, name: "ops" }),
    ).rejects.toMatchObject({ key: "errors.label.nameTaken" })
    const mine = await listLabels(db, owner.actor)
    expect(mine.map((row) => row.name).sort()).toEqual(["Bug", "Ops"])
    const created = await db.query.activityEvent.findMany({
      where: and(
        eq(activityEvent.workspaceId, owner.workspaceId),
        eq(activityEvent.type, "label.created"),
      ),
    })
    expect(created.map((row) => row.targetId).sort()).toEqual(
      mine.map((row) => row.id).sort(),
    )
  })

  test("a rename racing another label taking the name loses cleanly", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "Alpha" })
    const raced = beforeFirstBatch(db, async () => {
      await createLabel(db, { actor: owner.actor, name: "beta" })
    })
    await expect(
      updateLabel(raced, { actor: owner.actor, labelId: a.id, name: "Beta" }),
    ).rejects.toMatchObject({ key: "errors.label.nameTaken" })
    const rows = await listLabels(db, owner.actor)
    expect(rows.map((row) => row.name).sort()).toEqual(["Alpha", "beta"])
    const updated = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "label.updated"),
    })
    expect(updated).toEqual([])
  })

  test("an issue carries at most issueLabelsMax labels", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const labels = await Promise.all(
      Array.from({ length: issueLabelsMax + 1 }, (_, index) =>
        createLabel(db, { actor: owner.actor, name: `L${index}` }),
      ),
    )
    const ids = labels.map((row) => row.id)
    await expect(
      createIssue(db, {
        actor: owner.actor,
        labelIds: ids,
        teamId: owner.teamId,
        title: "Too many",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyLabels" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      labelIds: ids.slice(0, issueLabelsMax),
      teamId: owner.teamId,
      title: "Just enough",
    })
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: ids,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyLabels" })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels).toHaveLength(issueLabelsMax)
  })

  test("setIssueLabels writes removals, additions and the event as one unit", async () => {
    // Mutation captured: three separate statements leave the removal (and no
    // event) behind when the addition fails.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const b = await createLabel(db, { actor: owner.actor, name: "B" })
    const c = await createLabel(db, { actor: owner.actor, name: "C" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      labelIds: [a.id, b.id],
      teamId: owner.teamId,
      title: "Atomic",
    })
    await expect(
      setIssueLabels(failingIssueLabelInsert(db), {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [b.id, c.id],
      }),
    ).rejects.toThrow("injected insert failure")
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels.map((row) => row.name)).toEqual(["A", "B"])
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: issue.id })
    ).filter((row) => row.type === "issue.labels_changed")
    expect(events).toEqual([])
  })

  test("concurrent replaces never merge into a union: the retried one wins from the fresh set", async () => {
    // Mutation captured: a diff computed before the batch inserts A beside B
    // although neither call asked for [A, B].
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const b = await createLabel(db, { actor: owner.actor, name: "B" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Replaced",
    })
    const raced = beforeFirstBatch(db, async () => {
      await setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [b.id],
      })
    })
    await expect(
      setIssueLabels(raced, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [a.id],
      }),
    ).resolves.toMatchObject({ labelIds: [a.id] })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels.map((row) => row.id)).toEqual([a.id])
    const events = (
      await db.query.activityEvent.findMany({
        where: and(
          eq(activityEvent.issueId, issue.id),
          eq(activityEvent.type, "issue.labels_changed"),
        ),
      })
    ).map((row) => JSON.parse(row.payload))
    expect(events).toMatchObject([
      { added: b.id, removed: "" },
      { added: a.id, removed: b.id },
    ])
    // The same replace landing first makes the second a silent no-op.
    const same = beforeFirstBatch(db, async () => {
      await setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [b.id],
      })
    })
    await setIssueLabels(same, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: [b.id],
    })
    const all = (
      await listActivity(db, { actor: owner.actor, issueId: issue.id })
    ).filter((row) => row.type === "issue.labels_changed")
    expect(all).toHaveLength(3)
  })

  test("exhausted label association claims return a conflict", async () => {
    // Mutation captured: treating an exhausted guarded-write retry as a
    // validation error hides the concurrent writer from the caller.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const b = await createLabel(db, { actor: owner.actor, name: "B" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Retry conflict",
    })
    let bAttached = false
    const raced = beforeEveryBatch(db, async () => {
      if (bAttached) {
        await db
          .delete(issueLabel)
          .where(
            and(eq(issueLabel.issueId, issue.id), eq(issueLabel.labelId, b.id)),
          )
        bAttached = false
      } else {
        await db.insert(issueLabel).values({
          createdAt: new Date(),
          issueId: issue.id,
          labelId: b.id,
        })
        bAttached = true
      }
    })

    await expect(
      setIssueLabels(raced, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [a.id],
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      key: "errors.common.conflict",
      status: 409,
    })
  })

  test("two concurrent sets of issueLabelsMax labels leave issueLabelsMax, not double", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const labels = await Promise.all(
      Array.from({ length: issueLabelsMax * 2 }, (_, index) =>
        createLabel(db, { actor: owner.actor, name: `L${index}` }),
      ),
    )
    const first = labels.slice(0, issueLabelsMax).map((row) => row.id)
    const second = labels.slice(issueLabelsMax).map((row) => row.id)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Capped",
    })
    const raced = beforeFirstBatch(db, async () => {
      await setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: first,
      })
    })
    await setIssueLabels(raced, {
      actor: owner.actor,
      issueId: issue.id,
      labelIds: second,
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels).toHaveLength(issueLabelsMax)
    expect(detail.labels.map((row) => row.id).sort()).toEqual(
      [...second].sort(),
    )
  })

  test("a label archived between the read and the batch is not added", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const c = await createLabel(db, { actor: owner.actor, name: "C" })
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Archived meanwhile",
    })
    const raced = beforeFirstBatch(db, async () => {
      await archiveLabel(db, { actor: owner.actor, labelId: c.id })
    })
    await expect(
      setIssueLabels(raced, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: [c.id],
      }),
    ).rejects.toMatchObject({ key: "errors.label.archived" })
    const detail = await getIssue(db, { actor: owner.actor, issueId: issue.id })
    expect(detail.labels).toEqual([])
    const events = (
      await listActivity(db, { actor: owner.actor, issueId: issue.id })
    ).filter((row) => row.type === "issue.labels_changed")
    expect(events).toEqual([])
  })

  test("createIssue lands issue, labels and event together or not at all", async () => {
    // Mutation captured: separate statements leave a keyed issue without its
    // labels or its `issue.created` when a later statement fails.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    await expect(
      createIssue(failingIssueLabelInsert(db), {
        actor: owner.actor,
        labelIds: [a.id],
        teamId: owner.teamId,
        title: "Partial",
      }),
    ).rejects.toThrow("injected insert failure")
    expect(await listIssues(db, owner.actor)).toEqual([])
    const created = await createIssue(db, {
      actor: owner.actor,
      labelIds: [a.id],
      teamId: owner.teamId,
      title: "Whole",
    })
    // The failed attempt did not consume a number.
    expect(created.key).toBe("PLA-1")
    const detail = await getIssue(db, {
      actor: owner.actor,
      issueId: created.id,
    })
    expect(detail.labels.map((row) => row.id)).toEqual([a.id])
    const types = (
      await listActivity(db, { actor: owner.actor, issueId: created.id })
    ).map((row) => row.type)
    expect(types).toEqual(["issue.created"])
    await expect(
      createIssue(db, {
        actor: owner.actor,
        teamId: "missing-team",
        title: "No team",
      }),
    ).rejects.toMatchObject({ key: "errors.team.notFound" })
  })

  test("createIssue refuses a label archived between the read and the batch, consuming nothing", async () => {
    // Mutation captured: associations guarded only by the issue existing let
    // an archive that lands in between attach the archived label.
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const raced = beforeFirstBatch(db, async () => {
      await archiveLabel(db, { actor: owner.actor, labelId: a.id })
    })
    await expect(
      createIssue(raced, {
        actor: owner.actor,
        labelIds: [a.id],
        teamId: owner.teamId,
        title: "Archived meanwhile",
      }),
    ).rejects.toMatchObject({ key: "errors.label.archived" })
    expect(await listIssues(db, owner.actor)).toEqual([])
    const next = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Next",
    })
    expect(next.key).toBe("PLA-1")
  })

  test("labelIds are deduplicated and capped before any query reaches the database", async () => {
    // Mutation captured: loading 150 ids with `IN (...)` before the cap
    // binds 150 parameters on D1.
    const statements: string[] = []
    const db = createMemoryDb({ onQuery: (query) => statements.push(query) })
    const owner = await seedOwner(db)
    const issue = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Capped",
    })
    const many = Array.from({ length: 150 }, (_, index) => `label-${index}`)
    statements.length = 0
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: many,
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyLabels" })
    expect(statements.some((query) => query.includes('"label"'))).toBe(false)
    statements.length = 0
    await expect(
      createIssue(db, {
        actor: owner.actor,
        labelIds: many,
        teamId: owner.teamId,
        title: "Too many",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyLabels" })
    expect(statements).toEqual([])
    // Repeats collapse: 40 entries of the same 2 labels are 2 labels.
    const a = await createLabel(db, { actor: owner.actor, name: "A" })
    const b = await createLabel(db, { actor: owner.actor, name: "B" })
    await expect(
      setIssueLabels(db, {
        actor: owner.actor,
        issueId: issue.id,
        labelIds: Array.from({ length: 40 }, (_, index) =>
          index % 2 ? a.id : b.id,
        ),
      }),
    ).resolves.toMatchObject({ labelIds: expect.arrayContaining([a.id, b.id]) })
  })

  test("the workspace catalog holds at most workspaceLabelsMax labels, also under concurrent creates", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db)
    await Promise.all(
      Array.from({ length: workspaceLabelsMax - 1 }, (_, index) =>
        createLabel(db, { actor: owner.actor, name: `L${index}` }),
      ),
    )
    // Two creates at 199: both pre-checks pass, the batch claims the quota.
    const raced = beforeFirstBatch(db, async () => {
      await createLabel(db, { actor: owner.actor, name: "Last" })
    })
    await expect(
      createLabel(raced, { actor: owner.actor, name: "One too many" }),
    ).rejects.toMatchObject({ key: "errors.label.tooMany" })
    await expect(
      createLabel(db, { actor: owner.actor, name: "Still too many" }),
    ).rejects.toMatchObject({ key: "errors.label.tooMany" })
    // Archived labels keep their slot (and their name).
    const all = await listLabels(db, owner.actor, { includeArchived: true })
    expect(all).toHaveLength(workspaceLabelsMax)
    await archiveLabel(db, { actor: owner.actor, labelId: all[0]?.id ?? "" })
    await expect(
      createLabel(db, { actor: owner.actor, name: "After archive" }),
    ).rejects.toMatchObject({ key: "errors.label.tooMany" })
    expect(await listLabels(db, owner.actor)).toHaveLength(
      workspaceLabelsMax - 1,
    )
    expect(await listLabels(db, owner.actor, { limit: 5 })).toHaveLength(5)
    expect(
      await listLabels(db, owner.actor, {
        includeArchived: true,
        limit: 10_000,
      }),
    ).toHaveLength(workspaceLabelsMax)
    // Another workspace has its own quota.
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await expect(
      createLabel(db, { actor: other.actor, name: "Fresh" }),
    ).resolves.toMatchObject({ name: "Fresh" })
  })
})
