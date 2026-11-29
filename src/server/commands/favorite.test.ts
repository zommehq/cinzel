import { and, eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { favoritesMax } from "@/lib/favorite-fields"
import { generateId } from "@/server/db/id"
import {
  agentRun,
  artifact,
  cycle as cycleTable,
  favorite,
  initiative as initiativeTable,
  intake as intakeTable,
  view,
} from "@/server/db/schema"
import { NotFoundError, ValidationError } from "@/server/errors"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOutsider,
  seedOwner,
} from "@/server/test/memory-db"
import { startAgentRun } from "./agent-run"
import { createArtifact, restoreArtifact, trashArtifact } from "./artifact"
import { createCycle } from "./cycle"
import {
  addFavorite,
  listFavorites,
  removeFavorite,
  reorderFavorites,
} from "./favorite"
import { createInitiative } from "./initiative"
import { createIntake } from "./intake"
import {
  archiveIssue,
  createIssue,
  deleteIssue,
  restoreIssue,
  unarchiveIssue,
} from "./issue"
import { acceptPendingInvites, inviteMember } from "./membership"
import { createProject } from "./project"
import type { AppDatabase } from "./types"
import { createView } from "./view"
import { createWorkspaceWithOwner, requireActor } from "./workspace"

const now = new Date("2026-10-18T12:00:00Z")

async function seedPinnedOwner(...args: Parameters<typeof seedOwner>) {
  const owner = await seedOwner(...args)
  await addFavorite(args[0], owner.actor, {
    kind: "page",
    targetId: "assistant",
  })
  return owner
}

async function seed(db: AppDatabase) {
  const owner = await seedPinnedOwner(db, { name: "Ana", now })
  const member = await seedMember(db, {
    name: "Bruno",
    now,
    role: "member",
    workspaceId: owner.workspaceId,
  })
  return { member, owner }
}

async function rows(db: AppDatabase, userId: string, workspaceId: string) {
  return db.query.favorite.findMany({
    orderBy: (table, { asc }) => [asc(table.position)],
    where: and(
      eq(favorite.userId, userId),
      eq(favorite.workspaceId, workspaceId),
    ),
  })
}

async function makeIssue(
  db: AppDatabase,
  owner: Awaited<ReturnType<typeof seedOwner>>,
  title = "An issue",
) {
  return createIssue(db, { actor: owner.actor, teamId: owner.teamId, title })
}

describe("favorite defaults", () => {
  test("createWorkspaceWithOwner starts without favorites for its owner", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    expect(await listFavorites(db, owner.actor)).toEqual([])
  })

  test("accepting an invite leaves favorites empty for the new member", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    await inviteMember(db, {
      actor: owner.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "new@cinzel.local" })

    const accepted = await acceptPendingInvites(db, {
      email: "new@cinzel.local",
      emailVerified: true,
      now,
      userId: joiner.userId,
    })
    expect(accepted.map((row) => row.joined)).toEqual([true])
    expect(
      (await rows(db, joiner.userId, owner.workspaceId)).map((row) => [
        row.kind,
        row.targetId,
        row.position,
      ]),
    ).toEqual([])
  })

  test("an invite consumed by someone already inside leaves their bar alone", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    await inviteMember(db, {
      actor: owner.actor,
      email: "late@cinzel.local",
      now,
      role: "member",
    })
    // Added another way after the invite was sent, and already curated
    // their bar: no assistant on it.
    const inside = await seedMember(db, {
      email: "late@cinzel.local",
      now,
      role: "member",
      workspaceId: owner.workspaceId,
    })

    const accepted = await acceptPendingInvites(db, {
      email: "late@cinzel.local",
      emailVerified: true,
      now,
      userId: inside.userId,
    })
    expect(accepted.map((row) => row.joined)).toEqual([false])
    expect(await rows(db, inside.userId, owner.workspaceId)).toEqual([])
  })

  test("an unverified e-mail joins nothing and gets no favorite", async () => {
    const db = createMemoryDb()
    const owner = await seedOwner(db, { now })
    await inviteMember(db, {
      actor: owner.actor,
      email: "new@cinzel.local",
      now,
      role: "member",
    })
    const joiner = await seedOutsider(db, { email: "new@cinzel.local" })
    await acceptPendingInvites(db, {
      email: "new@cinzel.local",
      emailVerified: false,
      now,
      userId: joiner.userId,
    })
    expect(await db.query.favorite.findMany()).toHaveLength(0)
  })
})

describe("addFavorite / listFavorites", () => {
  test("pins intake, initiative, cycle and agent run records", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const intake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "A new intake",
    })
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "A new initiative",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      name: "A new cycle",
      teamId: owner.teamId,
    })
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "A run prompt",
      provider: "fake",
    })

    for (const target of [
      { kind: "intake", targetId: intake.id },
      { kind: "initiative", targetId: initiative.id },
      { kind: "cycle", targetId: cycle.id },
      { kind: "agent_run", targetId: run.id },
    ] as const) {
      const first = await addFavorite(db, owner.actor, target)
      await expect(addFavorite(db, owner.actor, target)).resolves.toEqual(first)
    }

    expect(await listFavorites(db, owner.actor)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "intake",
          intakeId: intake.id,
          label: "A new intake",
          targetId: intake.id,
        }),
        expect.objectContaining({
          kind: "initiative",
          initiativeId: initiative.id,
          label: "A new initiative",
          targetId: initiative.id,
        }),
        expect.objectContaining({
          kind: "cycle",
          cycleId: cycle.id,
          label: "A new cycle",
          targetId: cycle.id,
        }),
        expect.objectContaining({
          kind: "agent_run",
          label: "A run prompt",
          runId: run.id,
          targetId: run.id,
        }),
      ]),
    )
  })

  test("pins each kind at the end, in order, with what the UI needs", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const created = await createProject(db, {
      actor: owner.actor,
      name: "Launch",
    })
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Open work",
      query: {},
      visibility: "workspace",
    })
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "The spec",
    })
    const task = await makeIssue(db, owner, "Fix it")

    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    await addFavorite(db, owner.actor, {
      kind: "page",
      targetId: "intakes/new",
    })
    await addFavorite(db, owner.actor, { kind: "view", targetId: shared.id })
    await addFavorite(db, owner.actor, {
      kind: "project",
      targetId: created.id,
    })
    await addFavorite(db, owner.actor, { kind: "document", targetId: doc.id })
    await addFavorite(db, owner.actor, { kind: "issue", targetId: task.id })

    const items = await listFavorites(db, owner.actor)
    expect(items).toEqual([
      expect.objectContaining({ kind: "page", targetId: "assistant" }),
      {
        id: expect.any(String),
        kind: "page",
        label: null,
        position: 1,
        targetId: "issues",
      },
      {
        id: expect.any(String),
        kind: "page",
        label: null,
        position: 2,
        targetId: "intakes/new",
      },
      {
        id: expect.any(String),
        kind: "view",
        label: "Open work",
        position: 3,
        targetId: shared.id,
        viewId: shared.id,
      },
      {
        id: expect.any(String),
        kind: "project",
        label: "Launch",
        position: 4,
        projectId: created.id,
        targetId: created.id,
      },
      {
        artifactId: doc.id,
        id: expect.any(String),
        kind: "document",
        label: "The spec",
        position: 5,
        targetId: doc.id,
      },
      {
        id: expect.any(String),
        issueId: task.id,
        key: task.key,
        kind: "issue",
        label: "Fix it",
        position: 6,
        targetId: task.id,
      },
    ])
    // Personal UI state: no activity event.
    expect(await db.query.activityEvent.findMany()).not.toContainEqual(
      expect.objectContaining({ type: expect.stringContaining("favorite") }),
    )
  })

  test("is idempotent: the existing favorite comes back unchanged", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const first = await addFavorite(db, owner.actor, {
      kind: "page",
      targetId: "issues",
    })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "projects" })
    const again = await addFavorite(db, owner.actor, {
      kind: "page",
      targetId: "issues",
    })
    expect(again).toEqual(first)
    const twins = await Promise.all([
      addFavorite(db, owner.actor, { kind: "page", targetId: "inbox" }),
      addFavorite(db, owner.actor, { kind: "page", targetId: "inbox" }),
    ])
    expect(twins[0]).toEqual(twins[1])
    expect(
      (await rows(db, owner.userId, owner.workspaceId)).map(
        (row) => row.targetId,
      ),
    ).toEqual(["assistant", "issues", "projects", "inbox"])
  })

  test("refuses an unknown kind and a page outside the catalog", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    await expect(
      addFavorite(db, owner.actor, { kind: "unknown_kind", targetId: "x" }),
    ).rejects.toMatchObject({ key: "errors.favorite.kindInvalid" })
    await expect(
      addFavorite(db, owner.actor, { kind: "page", targetId: "settings" }),
    ).rejects.toMatchObject({ key: "errors.favorite.targetInvalid" })
    await expect(
      removeFavorite(db, owner.actor, { kind: "nope", targetId: "x" }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  test("refuses a record of another workspace, a missing one, and a foreign personal view", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const elsewhereOwner = await seedPinnedOwner(db, { now })
    const foreignProject = await createProject(db, {
      actor: elsewhereOwner.actor,
      name: "Elsewhere",
    })
    const foreignDoc = await createArtifact(db, elsewhereOwner.actor, {
      kind: "spec",
      title: "Elsewhere doc",
    })
    const foreignIssue = await makeIssue(db, elsewhereOwner)
    const foreignIntake = await createIntake(db, {
      actor: elsewhereOwner.actor,
      teamId: elsewhereOwner.teamId,
      title: "Elsewhere intake",
    })
    const foreignInitiative = await createInitiative(db, {
      actor: elsewhereOwner.actor,
      name: "Elsewhere initiative",
    })
    const foreignCycle = await createCycle(db, {
      actor: elsewhereOwner.actor,
      teamId: elsewhereOwner.teamId,
      name: "Elsewhere cycle",
    })
    const foreignRun = await startAgentRun(db, elsewhereOwner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Elsewhere run",
      provider: "fake",
    })
    const foreignView = await createView(db, {
      actor: elsewhereOwner.actor,
      name: "Elsewhere view",
      query: {},
      visibility: "workspace",
    })
    const personal = await createView(db, {
      actor: owner.actor,
      name: "Mine",
      query: {},
      visibility: "personal",
    })

    for (const [kind, targetId] of [
      ["project", foreignProject.id],
      ["document", foreignDoc.id],
      ["issue", foreignIssue.id],
      ["intake", foreignIntake.id],
      ["initiative", foreignInitiative.id],
      ["cycle", foreignCycle.id],
      ["agent_run", foreignRun.id],
      ["view", foreignView.id],
      ["project", generateId()],
      ["view", personal.id],
    ] as const) {
      await expect(
        addFavorite(db, member.actor, { kind, targetId }),
      ).rejects.toMatchObject({ key: "errors.favorite.notFound" })
    }
    await expect(
      addFavorite(db, member.actor, { kind: "view", targetId: generateId() }),
    ).rejects.toBeInstanceOf(NotFoundError)
    // The owner still pins their own personal view.
    await addFavorite(db, owner.actor, { kind: "view", targetId: personal.id })
    // Two owners' assistants (seedMember writes no default) + the view.
    expect(await db.query.favorite.findMany()).toHaveLength(3)
  })

  test("drops deleted new record pointers while retaining their rows", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const intake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "To delete",
    })
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "To delete",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      name: "To delete",
    })
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "To delete",
      provider: "fake",
    })
    const targets = [
      ["intake", intake.id],
      ["initiative", initiative.id],
      ["cycle", cycle.id],
      ["agent_run", run.id],
    ] as const
    for (const [kind, targetId] of targets) {
      await addFavorite(db, owner.actor, { kind, targetId })
    }
    await db.delete(intakeTable).where(eq(intakeTable.id, intake.id))
    await db
      .delete(initiativeTable)
      .where(eq(initiativeTable.id, initiative.id))
    await db.delete(cycleTable).where(eq(cycleTable.id, cycle.id))
    await db.delete(agentRun).where(eq(agentRun.id, run.id))
    expect(
      (await listFavorites(db, owner.actor)).map((item) => item.targetId),
    ).toEqual(["assistant"])
    expect(await rows(db, owner.userId, owner.workspaceId)).toHaveLength(5)
  })

  test("refuses past the cap, but still answers a favorite that exists", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const existing = await addFavorite(db, owner.actor, {
      kind: "page",
      targetId: "issues",
    })
    // 2 pinned; fill to the cap with pointers to records that do not exist
    // (a bar may hold hidden ones).
    for (let index = 2; index < favoritesMax; index += 1) {
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind: "issue",
        position: index,
        targetId: generateId(),
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    }
    await expect(
      addFavorite(db, owner.actor, { kind: "page", targetId: "projects" }),
    ).rejects.toMatchObject({ key: "errors.favorite.limit" })
    expect(
      await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" }),
    ).toEqual(existing)
    expect(await rows(db, owner.userId, owner.workspaceId)).toHaveLength(
      favoritesMax,
    )
  })

  test("two adds racing for the last slot: one lands, the other is refused", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    for (let index = 1; index < favoritesMax - 1; index += 1) {
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind: "issue",
        position: index,
        targetId: generateId(),
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    }
    const settled = await Promise.allSettled([
      addFavorite(db, owner.actor, { kind: "page", targetId: "issues" }),
      addFavorite(db, owner.actor, { kind: "page", targetId: "projects" }),
    ])
    expect(settled.map((row) => row.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ])
    expect(settled.find((row) => row.status === "rejected")).toMatchObject({
      reason: { key: "errors.favorite.limit" },
    })
    expect(await rows(db, owner.userId, owner.workspaceId)).toHaveLength(
      favoritesMax,
    )
  })

  test("a record trashed between the read and the write is not pinned", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Doomed",
    })
    const raced = beforeFirstBatch(db, async () => {
      await db
        .update(artifact)
        .set({ deletedAt: now })
        .where(eq(artifact.id, doc.id))
    })
    await expect(
      addFavorite(raced, owner.actor, { kind: "document", targetId: doc.id }),
    ).rejects.toMatchObject({ key: "errors.favorite.notFound" })
    expect(
      (await rows(db, owner.userId, owner.workspaceId)).map(
        (row) => row.targetId,
      ),
    ).toEqual(["assistant"])
  })

  test("favorites are per user and per workspace", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    // `seedMember` bypasses the commands that pin the assistant.
    expect(await listFavorites(db, member.actor)).toEqual([])

    const second = await createWorkspaceWithOwner(db, {
      now,
      teamKey: "OTH",
      teamName: "Other",
      userId: owner.userId,
      workspaceName: "Other Co",
    })
    const otherActor = await requireActor(db, {
      userId: owner.userId,
      workspaceId: second.workspaceId,
    })
    expect(
      (await listFavorites(db, otherActor)).map((row) => row.targetId),
    ).toEqual([])
  })

  test("rechecks each new record kind when its row disappears during add", async () => {
    const cases = [
      {
        create: async (
          db: AppDatabase,
          owner: Awaited<ReturnType<typeof seedOwner>>,
        ) => {
          const row = await createIntake(db, {
            actor: owner.actor,
            teamId: owner.teamId,
            title: "Raced intake",
          })
          return {
            kind: "intake" as const,
            id: row.id,
            remove: () =>
              db.delete(intakeTable).where(eq(intakeTable.id, row.id)),
          }
        },
      },
      {
        create: async (
          db: AppDatabase,
          owner: Awaited<ReturnType<typeof seedOwner>>,
        ) => {
          const row = await createInitiative(db, {
            actor: owner.actor,
            name: "Raced initiative",
          })
          return {
            kind: "initiative" as const,
            id: row.id,
            remove: () =>
              db.delete(initiativeTable).where(eq(initiativeTable.id, row.id)),
          }
        },
      },
      {
        create: async (
          db: AppDatabase,
          owner: Awaited<ReturnType<typeof seedOwner>>,
        ) => {
          const row = await createCycle(db, {
            actor: owner.actor,
            name: "Raced cycle",
            teamId: owner.teamId,
          })
          return {
            kind: "cycle" as const,
            id: row.id,
            remove: () =>
              db.delete(cycleTable).where(eq(cycleTable.id, row.id)),
          }
        },
      },
      {
        create: async (
          db: AppDatabase,
          owner: Awaited<ReturnType<typeof seedOwner>>,
        ) => {
          const row = await startAgentRun(db, owner.actor, {
            contextType: "none",
            model: "test-model",
            prompt: "Raced run",
            provider: "fake",
          })
          return {
            kind: "agent_run" as const,
            id: row.id,
            remove: () => db.delete(agentRun).where(eq(agentRun.id, row.id)),
          }
        },
      },
    ] as const

    for (const entry of cases) {
      const db = createMemoryDb()
      const { owner } = await seed(db)
      const target = await entry.create(db, owner)
      const raced = beforeFirstBatch(db, async () => {
        await target.remove()
      })
      await expect(
        addFavorite(raced, owner.actor, {
          kind: target.kind,
          targetId: target.id,
        }),
      ).rejects.toMatchObject({ key: "errors.favorite.notFound" })
      expect(await rows(db, owner.userId, owner.workspaceId)).toHaveLength(1)
    }
  })

  test("renders an unnamed cycle number and truncates an agent prompt at a word", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const cycle = await createCycle(db, {
      actor: owner.actor,
      endDate: "2027-01-17",
      startDate: "2027-01-11",
      teamId: owner.teamId,
    })
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: `first\tsecond ${"x".repeat(100)}`,
      provider: "fake",
    })
    await addFavorite(db, owner.actor, { kind: "cycle", targetId: cycle.id })
    await addFavorite(db, owner.actor, { kind: "agent_run", targetId: run.id })
    const items = await listFavorites(db, owner.actor)
    const cycleItem = items.find((item) => item.kind === "cycle")
    const runItem = items.find((item) => item.kind === "agent_run")
    expect(cycleItem).toMatchObject({ name: null, number: cycle.number })
    expect(runItem).toMatchObject({ label: "first\tsecond…" })
    expect(runItem?.label.length).toBeLessThanOrEqual(80)
  })

  test("never splits a surrogate pair when it cuts an agent prompt", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: `${"a".repeat(78)}😀tail`,
      provider: "fake",
    })
    await addFavorite(db, owner.actor, { kind: "agent_run", targetId: run.id })
    const item = (await listFavorites(db, owner.actor)).find(
      (entry) => entry.kind === "agent_run",
    )
    expect(item).toMatchObject({ label: `${"a".repeat(78)}…` })
  })
})

describe("listFavorites visibility", () => {
  test("drops, without deleting, what the actor can no longer read", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Doc",
    })
    const trashedIssue = await makeIssue(db, owner, "Trashed")
    const archivedIssue = await makeIssue(db, owner, "Archived")
    const keptIssue = await makeIssue(db, owner, "Kept")
    const personal = await createView(db, {
      actor: owner.actor,
      name: "Private",
      query: {},
      visibility: "personal",
    })

    for (const actor of [owner.actor, member.actor]) {
      for (const [kind, targetId] of [
        ["document", doc.id],
        ["issue", trashedIssue.id],
        ["issue", archivedIssue.id],
        ["issue", keptIssue.id],
      ] as const) {
        await addFavorite(db, actor, { kind, targetId })
      }
      // Pointers to records that no longer exist (hard-deleted rows).
      for (const kind of ["issue", "project"] as const) {
        await db.insert(favorite).values({
          createdAt: now,
          id: generateId(),
          kind,
          position: 90,
          targetId: generateId(),
          userId: actor.userId,
          workspaceId: owner.workspaceId,
        })
      }
    }
    await addFavorite(db, owner.actor, { kind: "view", targetId: personal.id })
    // The member holds a stale pointer to the owner's personal view, as if
    // the view had been personal-ised after they pinned it.
    await db.insert(favorite).values({
      createdAt: now,
      id: generateId(),
      kind: "view",
      position: 99,
      targetId: personal.id,
      userId: member.userId,
      workspaceId: owner.workspaceId,
    })

    await trashArtifact(db, owner.actor, { artifactId: doc.id })
    await deleteIssue(db, { actor: owner.actor, issueId: trashedIssue.id })
    await archiveIssue(db, { actor: owner.actor, issueId: archivedIssue.id })

    const labelsOf = async (actor: typeof owner.actor) =>
      (await listFavorites(db, actor)).map((row) => `${row.kind}:${row.label}`)
    expect(await labelsOf(owner.actor)).toEqual([
      "page:null",
      "issue:Kept",
      "view:Private",
    ])
    expect(await labelsOf(member.actor)).toEqual(["issue:Kept"])
    // Nothing was deleted: owner 1 assistant + 4 + 2 gone + the view, member
    // 4 + 2 gone + the stale view.
    expect(await db.query.favorite.findMany()).toHaveLength(8 + 7)

    // Coming back makes them show again.
    await restoreArtifact(db, owner.actor, { artifactId: doc.id })
    await restoreIssue(db, { actor: owner.actor, issueId: trashedIssue.id })
    await unarchiveIssue(db, { actor: owner.actor, issueId: archivedIssue.id })
    expect(
      (await listFavorites(db, member.actor)).map((row) => row.label),
    ).toEqual(["Doc", "Trashed", "Archived", "Kept"])
  })

  test("a document archived by status is dropped and a deleted view is dropped", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const doc = await createArtifact(db, owner.actor, {
      kind: "spec",
      title: "Old",
    })
    const shared = await createView(db, {
      actor: owner.actor,
      name: "Shared",
      query: {},
      visibility: "workspace",
    })
    await addFavorite(db, owner.actor, { kind: "document", targetId: doc.id })
    await addFavorite(db, owner.actor, { kind: "view", targetId: shared.id })
    await db
      .update(artifact)
      .set({ status: "archived" })
      .where(eq(artifact.id, doc.id))
    await db.delete(view).where(eq(view.id, shared.id))
    expect(
      (await listFavorites(db, owner.actor)).map((row) => row.targetId),
    ).toEqual(["assistant"])
  })

  test("a page key that left the catalog and an unknown kind are dropped", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    for (const [kind, targetId] of [
      ["page", "retired-page"],
      ["cycle", "c1"],
    ] as const) {
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind,
        position: 5,
        targetId,
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    }
    expect(
      (await listFavorites(db, owner.actor)).map((row) => row.targetId),
    ).toEqual(["assistant"])
  })

  test("runs one query per record kind, not one per item", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    for (let index = 0; index < 5; index += 1) {
      const task = await makeIssue(db, owner, `Issue ${index}`)
      await addFavorite(db, owner.actor, { kind: "issue", targetId: task.id })
    }
    const created = await createProject(db, { actor: owner.actor, name: "P" })
    await addFavorite(db, owner.actor, {
      kind: "project",
      targetId: created.id,
    })
    const select = vi.spyOn(db, "select")
    const items = await listFavorites(db, owner.actor)
    // The rows, plus one for issues and one for projects.
    expect(items).toHaveLength(7)
    expect(select).toHaveBeenCalledTimes(3)
  })
})

describe("removeFavorite", () => {
  test("is idempotent and only touches the actor's own row", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    await addFavorite(db, member.actor, { kind: "page", targetId: "issues" })

    expect(
      await removeFavorite(db, owner.actor, {
        kind: "page",
        targetId: "issues",
      }),
    ).toEqual({ kind: "page", removed: true, targetId: "issues" })
    expect(
      await removeFavorite(db, owner.actor, {
        kind: "page",
        targetId: "issues",
      }),
    ).toEqual({ kind: "page", removed: false, targetId: "issues" })
    expect(
      (await listFavorites(db, member.actor)).map((row) => row.targetId),
    ).toEqual(["issues"])
  })

  test("removes a pointer to a record that is gone or hidden", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const task = await makeIssue(db, owner)
    await addFavorite(db, owner.actor, { kind: "issue", targetId: task.id })
    await deleteIssue(db, { actor: owner.actor, issueId: task.id })
    expect(
      (
        await removeFavorite(db, owner.actor, {
          kind: "issue",
          targetId: task.id,
        })
      ).removed,
    ).toBe(true)
  })

  test("a new favorite after a removal still goes to the end", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "projects" })
    await removeFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "inbox" })
    expect(
      (await listFavorites(db, owner.actor)).map((row) => row.targetId),
    ).toEqual(["assistant", "projects", "inbox"])
  })
})

describe("reorderFavorites", () => {
  async function bar(
    db: AppDatabase,
    owner: Awaited<ReturnType<typeof seedOwner>>,
  ) {
    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "projects" })
    return listFavorites(db, owner.actor)
  }

  test("rewrites positions 0..n-1 in the given order", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const [assistant, issues, projects] = await bar(db, owner)
    const ids = [projects?.id, assistant?.id, issues?.id] as string[]
    expect(await reorderFavorites(db, owner.actor, { ids })).toEqual({ ids })
    const after = await listFavorites(db, owner.actor)
    expect(after.map((row) => [row.id, row.position])).toEqual([
      [projects?.id, 0],
      [assistant?.id, 1],
      [issues?.id, 2],
    ])
  })

  test("closes the gaps left by a removal", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const [assistant, issues, projects] = await bar(db, owner)
    await removeFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    const ids = [projects?.id, assistant?.id] as string[]
    await reorderFavorites(db, owner.actor, { ids })
    expect(
      (await rows(db, owner.userId, owner.workspaceId)).map(
        (row) => row.position,
      ),
    ).toEqual([0, 1])
    expect(issues?.id).toBeDefined()
  })

  test("reorders all new record kinds atomically", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const intake = await createIntake(db, {
      actor: owner.actor,
      teamId: owner.teamId,
      title: "Reorder intake",
    })
    const initiative = await createInitiative(db, {
      actor: owner.actor,
      name: "Reorder initiative",
    })
    const cycle = await createCycle(db, {
      actor: owner.actor,
      name: "Reorder cycle",
      teamId: owner.teamId,
    })
    const run = await startAgentRun(db, owner.actor, {
      contextType: "none",
      model: "test-model",
      prompt: "Reorder run",
      provider: "fake",
    })
    for (const target of [
      { kind: "intake", targetId: intake.id },
      { kind: "initiative", targetId: initiative.id },
      { kind: "cycle", targetId: cycle.id },
      { kind: "agent_run", targetId: run.id },
    ] as const) {
      await addFavorite(db, owner.actor, target)
    }
    const listed = await listFavorites(db, owner.actor)
    const ids = listed.map((item) => item.id).reverse()
    await expect(reorderFavorites(db, owner.actor, { ids })).resolves.toEqual({
      ids,
    })
    expect(
      (await listFavorites(db, owner.actor)).map((item) => item.id),
    ).toEqual(ids)

    const before = await rows(db, owner.userId, owner.workspaceId)
    const raced = beforeFirstBatch(db, async () => {
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind: "page",
        position: 99,
        targetId: "inbox",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    })
    await expect(
      reorderFavorites(raced, owner.actor, { ids: [...ids].reverse() }),
    ).rejects.toMatchObject({ key: "errors.favorite.staleOrder" })
    const after = await rows(db, owner.userId, owner.workspaceId)
    expect(
      after
        .filter((row) => before.some((previous) => previous.id === row.id))
        .map((row) => [row.id, row.position]),
    ).toEqual(before.map((row) => [row.id, row.position]))
  })

  test("refuses a list that is not exactly the current ids", async () => {
    const db = createMemoryDb()
    const { member, owner } = await seed(db)
    const [assistant, issues, projects] = await bar(db, owner)
    const memberBar = await listFavorites(db, member.actor)
    const own = [assistant?.id, issues?.id, projects?.id] as string[]
    const before = await rows(db, owner.userId, owner.workspaceId)

    for (const ids of [
      own.slice(1),
      [...own, generateId()],
      [own[0], own[0], own[1]] as string[],
      [own[0], own[1], memberBar[0]?.id] as string[],
      [],
    ]) {
      await expect(
        reorderFavorites(db, owner.actor, { ids }),
      ).rejects.toMatchObject({ key: "errors.favorite.staleOrder" })
    }
    expect(await rows(db, owner.userId, owner.workspaceId)).toEqual(before)
    // The member's bar is not touched by any of it.
    expect(await listFavorites(db, member.actor)).toEqual(memberBar)
  })

  test("a favorite added between the read and the write fails the whole reorder", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const [assistant, issues, projects] = await bar(db, owner)
    const before = await rows(db, owner.userId, owner.workspaceId)
    const raced = beforeFirstBatch(db, async () => {
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind: "page",
        position: 3,
        targetId: "inbox",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    })
    await expect(
      reorderFavorites(raced, owner.actor, {
        ids: [projects?.id, issues?.id, assistant?.id] as string[],
      }),
    ).rejects.toMatchObject({ key: "errors.favorite.staleOrder" })
    expect(
      (await rows(db, owner.userId, owner.workspaceId)).slice(0, 3),
    ).toEqual(before)
  })

  test("a remove plus an add between the read and the write leaves the order untouched", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const [assistant, issues, projects] = await bar(db, owner)
    const before = await rows(db, owner.userId, owner.workspaceId)
    // The row count is still 3 when the batch runs, so a count-only guard
    // would let the rewrite through.
    const raced = beforeFirstBatch(db, async () => {
      await db.delete(favorite).where(eq(favorite.id, issues?.id as string))
      await db.insert(favorite).values({
        createdAt: now,
        id: generateId(),
        kind: "page",
        position: 3,
        targetId: "inbox",
        userId: owner.userId,
        workspaceId: owner.workspaceId,
      })
    })
    await expect(
      reorderFavorites(raced, owner.actor, {
        ids: [projects?.id, issues?.id, assistant?.id] as string[],
      }),
    ).rejects.toMatchObject({ key: "errors.favorite.staleOrder" })
    const after = await rows(db, owner.userId, owner.workspaceId)
    expect(after.map((row) => [row.targetId, row.position])).toEqual([
      ["assistant", 0],
      ["projects", 2],
      ["inbox", 3],
    ])
    expect(before.map((row) => row.id)).toContain(assistant?.id)
  })

  test("the listed ids reorder the bar while hidden pointers stay after them", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const trashed = await makeIssue(db, owner, "Trashed")
    await addFavorite(db, owner.actor, { kind: "issue", targetId: trashed.id })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "issues" })
    const missing = generateId()
    await db.insert(favorite).values({
      createdAt: now,
      id: generateId(),
      kind: "project",
      position: 3,
      targetId: missing,
      userId: owner.userId,
      workspaceId: owner.workspaceId,
    })
    await addFavorite(db, owner.actor, { kind: "page", targetId: "projects" })
    await deleteIssue(db, { actor: owner.actor, issueId: trashed.id })

    const listed = await listFavorites(db, owner.actor)
    expect(listed.map((row) => row.targetId)).toEqual([
      "assistant",
      "issues",
      "projects",
    ])
    const ids = [...listed].reverse().map((row) => row.id)
    expect(await reorderFavorites(db, owner.actor, { ids })).toEqual({ ids })

    expect(
      (await listFavorites(db, owner.actor)).map((row) => row.targetId),
    ).toEqual(["projects", "issues", "assistant"])
    // Nothing was deleted: the hidden rows follow the visible ones, in the
    // order they had.
    expect(
      (await rows(db, owner.userId, owner.workspaceId)).map((row) => [
        row.targetId,
        row.position,
      ]),
    ).toEqual([
      ["projects", 0],
      ["issues", 1],
      ["assistant", 2],
      [trashed.id, 3],
      [missing, 4],
    ])

    await restoreIssue(db, { actor: owner.actor, issueId: trashed.id })
    expect(
      (await listFavorites(db, owner.actor)).map((row) => row.targetId),
    ).toEqual(["projects", "issues", "assistant", trashed.id])
  })

  test("a hidden id is not a listed id: sending it is stale", async () => {
    const db = createMemoryDb()
    const { owner } = await seed(db)
    const task = await makeIssue(db, owner, "Trashed")
    const pinned = await addFavorite(db, owner.actor, {
      kind: "issue",
      targetId: task.id,
    })
    await deleteIssue(db, { actor: owner.actor, issueId: task.id })
    const [assistant] = await listFavorites(db, owner.actor)
    await expect(
      reorderFavorites(db, owner.actor, {
        ids: [assistant?.id, pinned.id] as string[],
      }),
    ).rejects.toMatchObject({ key: "errors.favorite.staleOrder" })
  })
})
