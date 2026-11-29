import { eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { issueRelationsMax } from "@/lib/issue-fields"
import { activityEvent } from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import {
  createIssue,
  getIssue,
  listActivity,
  listIssues,
  updateIssueStatus,
} from "./issue"
import {
  addIssueRelation,
  listIssueRelations,
  removeIssueRelation,
} from "./relation"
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

async function twoIssues(db: ReturnType<typeof createMemoryDb>) {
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
  return { a, b, owner }
}

describe("relation commands", () => {
  test("blocks is stored once and read as blocked-by from the other side", async () => {
    // Mutation captured: writing a mirrored row would make the pair show up twice.
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const relation = await addIssueRelation(db, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "blocks",
    })
    const fromA = await listIssueRelations(db, {
      actor: owner.actor,
      issueId: a.id,
    })
    const fromB = await listIssueRelations(db, {
      actor: owner.actor,
      issueId: b.id,
    })
    expect(fromA).toEqual([
      {
        direction: "outgoing",
        id: relation.id,
        issue: { id: b.id, key: "PLA-2", status: "todo", title: "B" },
        type: "blocks",
      },
    ])
    expect(fromB).toMatchObject([
      { direction: "incoming", issue: { id: a.id }, type: "blocks" },
    ])
    const listed = await listIssues(db, owner.actor)
    const counts = Object.fromEntries(
      listed.map((row) => [row.key, row.blockedByCount]),
    )
    expect(counts).toEqual({ "PLA-1": 0, "PLA-2": 1 })
    // A closed blocker stops blocking.
    await updateIssueStatus(db, {
      actor: owner.actor,
      issueId: a.id,
      status: "done",
    })
    const after = await listIssues(db, owner.actor)
    expect(after.find((row) => row.id === b.id)?.blockedByCount).toBe(0)
  })

  test("refuses self, unknown type, foreign issue and duplicates (related is symmetric)", async () => {
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: a.id,
        relatedIssueId: a.id,
        type: "blocks",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.relationSelf" })
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: a.id,
        relatedIssueId: b.id,
        type: "depends",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.relationInvalid" })
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    const foreign = await createIssue(db, {
      actor: other.actor,
      teamId: other.teamId,
      title: "Foreign",
    })
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: a.id,
        relatedIssueId: foreign.id,
        type: "related",
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await addIssueRelation(db, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "related",
    })
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: b.id,
        relatedIssueId: a.id,
        type: "related",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.relationExists" })
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: a.id,
        relatedIssueId: b.id,
        type: "related",
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("duplicate cancels the duplicate issue and audits both steps", async () => {
    // Mutation captured: skipping the status write would leave the duplicate open in every list.
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    await addIssueRelation(db, {
      actor: { ...owner.actor, credentialId: "key-1", kind: "ai_agent" },
      issueId: a.id,
      relatedIssueId: b.id,
      type: "duplicate",
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: a.id })
    expect(detail.status).toBe("canceled")
    expect(detail.relations).toMatchObject([
      { direction: "outgoing", issue: { id: b.id }, type: "duplicate" },
    ])
    const original = await getIssue(db, { actor: owner.actor, issueId: b.id })
    expect(original.status).toBe("todo")
    const types = (
      await listActivity(db, { actor: owner.actor, issueId: a.id })
    ).map((row) => row.type)
    expect(types).toEqual([
      "issue.created",
      "issue.relation_added",
      "issue.status_changed",
    ])
  })

  test("remove deletes the row, audits it and is scoped to the workspace", async () => {
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const relation = await addIssueRelation(db, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "blocks",
    })
    const other = await seedOwner(db, { email: "other@cinzel.local" })
    await expect(
      removeIssueRelation(db, {
        actor: other.actor,
        relationId: relation.id,
      }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await removeIssueRelation(db, {
      actor: owner.actor,
      relationId: relation.id,
    })
    expect(
      await listIssueRelations(db, { actor: owner.actor, issueId: b.id }),
    ).toEqual([])
    const types = (
      await listActivity(db, { actor: owner.actor, issueId: a.id })
    ).map((row) => row.type)
    expect(types).toContain("issue.relation_removed")
  })

  test("a symmetric relation raced from both sides is stored once", async () => {
    // Mutation captured: check-then-insert lets A→B and B→A both land.
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const raced = beforeFirstBatch(db, async () => {
      await addIssueRelation(db, {
        actor: owner.actor,
        issueId: b.id,
        relatedIssueId: a.id,
        type: "related",
      })
    })
    await expect(
      addIssueRelation(raced, {
        actor: owner.actor,
        issueId: a.id,
        relatedIssueId: b.id,
        type: "related",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.relationExists" })
    expect(
      await listIssueRelations(db, { actor: owner.actor, issueId: a.id }),
    ).toHaveLength(1)
    const added = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "issue.relation_added"),
    })
    expect(added).toHaveLength(1)
  })

  test("duplicate does not cancel an issue closed meanwhile, and records nothing for it", async () => {
    // Mutation captured: an unconditional cancel would overwrite a `done`
    // that landed between the load and the batch, with a stale event.
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const raced = beforeFirstBatch(db, async () => {
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: a.id,
        status: "done",
      })
    })
    await addIssueRelation(raced, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "duplicate",
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: a.id })
    expect(detail.status).toBe("done")
    expect(detail.relations).toHaveLength(1)
    const statuses = (
      await listActivity(db, { actor: owner.actor, issueId: a.id })
    ).filter((row) => row.type === "issue.status_changed")
    expect(statuses.map((row) => JSON.parse(row.payload))).toEqual([
      { from: "todo", to: "done" },
    ])
  })

  test("an issue takes part in at most issueRelationsMax relations", async () => {
    const db = createMemoryDb()
    const { a, owner } = await twoIssues(db)
    const others = await Promise.all(
      Array.from({ length: issueRelationsMax }, (_, index) =>
        createIssue(db, {
          actor: owner.actor,
          teamId: owner.teamId,
          title: `Other ${index}`,
        }),
      ),
    )
    for (const [index, other] of others.entries()) {
      // Half incoming, half outgoing: both directions count.
      await addIssueRelation(db, {
        actor: owner.actor,
        issueId: index % 2 === 0 ? a.id : other.id,
        relatedIssueId: index % 2 === 0 ? other.id : a.id,
        type: "blocks",
      })
    }
    const extra = await createIssue(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "One too many",
    })
    await expect(
      addIssueRelation(db, {
        actor: owner.actor,
        issueId: extra.id,
        relatedIssueId: a.id,
        type: "related",
      }),
    ).rejects.toMatchObject({ key: "errors.issue.tooManyRelations" })
    expect(
      await listIssueRelations(db, { actor: owner.actor, issueId: a.id }),
    ).toHaveLength(issueRelationsMax)
    expect(
      await listIssueRelations(db, { actor: owner.actor, issueId: extra.id }),
    ).toEqual([])
  })

  test("removing a relation twice concurrently records one event", async () => {
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const relation = await addIssueRelation(db, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "blocks",
    })
    const raced = beforeFirstBatch(db, async () => {
      await removeIssueRelation(db, {
        actor: owner.actor,
        relationId: relation.id,
      })
    })
    await removeIssueRelation(raced, {
      actor: owner.actor,
      relationId: relation.id,
    })
    const removed = await db.query.activityEvent.findMany({
      where: eq(activityEvent.type, "issue.relation_removed"),
    })
    expect(removed).toHaveLength(1)
  })

  test("duplicate cancels after a concurrent transition that leaves the issue open", async () => {
    // Mutation captured: a claim on the status observed at load skips the
    // cancel when todo → in_progress lands in between, leaving the duplicate open.
    const db = createMemoryDb()
    const { a, b, owner } = await twoIssues(db)
    const raced = beforeFirstBatch(db, async () => {
      // A later millisecond, as with real I/O: the cancel must still be
      // stamped after this transition, not with the time the request began.
      await new Promise((resolve) => setTimeout(resolve, 5))
      await updateIssueStatus(db, {
        actor: owner.actor,
        issueId: a.id,
        status: "in_progress",
      })
    })
    await addIssueRelation(raced, {
      actor: owner.actor,
      issueId: a.id,
      relatedIssueId: b.id,
      type: "duplicate",
    })
    const detail = await getIssue(db, { actor: owner.actor, issueId: a.id })
    expect(detail.status).toBe("canceled")
    const trail = await listActivity(db, { actor: owner.actor, issueId: a.id })
    expect(trail.map((row) => row.type)).toEqual([
      "issue.created",
      "issue.status_changed",
      "issue.relation_added",
      "issue.status_changed",
    ])
    const [, transition, added, cancel] = trail
    expect(JSON.parse(transition?.payload ?? "{}")).toEqual({
      from: "todo",
      to: "in_progress",
    })
    expect(JSON.parse(cancel?.payload ?? "{}")).toEqual({
      from: "in_progress",
      to: "canceled",
    })
    // Stamped by the batch, after the transition it observed.
    expect(added?.createdAt.getTime()).toBeGreaterThanOrEqual(
      transition?.createdAt.getTime() ?? Number.POSITIVE_INFINITY,
    )
    expect(cancel?.createdAt.getTime()).toBeGreaterThanOrEqual(
      transition?.createdAt.getTime() ?? Number.POSITIVE_INFINITY,
    )
    expect(detail.relations[0]?.id).toBeDefined()
  })
})
