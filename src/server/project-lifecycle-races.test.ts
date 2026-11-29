import { createHash } from "node:crypto"
import { eq } from "drizzle-orm"
import { expect, test, vi } from "vitest"
import { applyDraft, proposeDraft } from "@/server/commands/agent-draft"
import { startAgentRun } from "@/server/commands/agent-run"
import {
  createArtifact,
  linkArtifact,
  unlinkArtifact,
} from "@/server/commands/artifact"
import { beginAttachment } from "@/server/commands/attachment"
import { addFavorite } from "@/server/commands/favorite"
import {
  createInitiative,
  linkInitiativeProject,
  unlinkInitiativeProject,
} from "@/server/commands/initiative"
import { createIntake, promoteIntake } from "@/server/commands/intake"
import { createIssue, deleteIssue } from "@/server/commands/issue"
import {
  completeMilestone,
  createMilestone,
  deleteMilestone,
  recordProjectMilestoneClears,
  reopenMilestone,
  reorderMilestones,
  updateMilestone,
} from "@/server/commands/milestone"
import {
  archiveProject,
  createProject,
  getProject,
  restoreProject,
  setIssueProject,
  trashProject,
  updateProject,
} from "@/server/commands/project"
import { postProjectUpdate } from "@/server/commands/project-update"
import type { AppDatabase } from "@/server/commands/types"
import { createWebhook } from "@/server/commands/webhook"
import * as schema from "@/server/db/schema"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedOwner,
} from "@/server/test/memory-db"

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db)
  const project = await createProject(db, {
    actor: owner.actor,
    name: "Guarded parent",
    primaryTeamId: owner.teamId,
  })
  return { ...owner, db, projectId: project.id }
}

test("trash stamp avoids an earlier issue timestamp with Date-only frozen clock", async () => {
  const f = await fixture()
  const prior = await createIssue(f.db, { ...f, title: "Previously removed" })
  const live = await createIssue(f.db, { ...f, title: "Cascade" })
  await archiveProject(f.db, f)
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-04T16:00:00.123Z"))
  try {
    await deleteIssue(f.db, { ...f, issueId: prior.id })
    const before = await f.db.query.issue.findFirst({
      where: eq(schema.issue.id, prior.id),
    })
    await trashProject(f.db, { ...f, expectedIssueCount: 1 })
    const trashed = await getProject(f.db, f)
    expect(trashed.deletedAt?.getTime()).toBe(
      (before?.deletedAt?.getTime() ?? 0) + 1,
    )
    expect(
      await f.db.query.issue.findFirst({ where: eq(schema.issue.id, live.id) }),
    ).toMatchObject({ deletedAt: trashed.deletedAt })
    await restoreProject(f.db, f)
    expect(
      await f.db.query.issue.findFirst({
        where: eq(schema.issue.id, prior.id),
      }),
    ).toMatchObject({
      deletedAt: before?.deletedAt,
      deletedByUserId: before?.deletedByUserId,
    })
    expect(
      await f.db.query.issue.findFirst({ where: eq(schema.issue.id, live.id) }),
    ).toMatchObject({ deletedAt: null })
  } finally {
    vi.useRealTimers()
  }
})

test("trash stamp claim loses if a prior trash adopts the chosen stamp before batch", async () => {
  const f = await fixture()
  const prior = await createIssue(f.db, { ...f, title: "Prior" })
  await deleteIssue(f.db, { ...f, issueId: prior.id, now: new Date(1000) })
  await archiveProject(f.db, f)
  const before = await f.db.select().from(schema.activityEvent)
  const raced = beforeFirstBatch(f.db, async () => {
    await f.db
      .update(schema.issue)
      .set({ deletedAt: new Date(2000) })
      .where(eq(schema.issue.id, prior.id))
  })
  await expect(
    trashProject(raced, { ...f, now: new Date(2000), expectedIssueCount: 0 }),
  ).rejects.toMatchObject({ key: "errors.common.conflict" })
  expect((await getProject(f.db, f)).deletedAt).toBeNull()
  expect(await f.db.select().from(schema.activityEvent)).toEqual(before)
})

async function writerFixture() {
  const f = await fixture()
  const m = await createMilestone(f.db, { ...f, name: "First" })
  const second = await createMilestone(f.db, { ...f, name: "Second" })
  const linked = await createIssue(f.db, {
    ...f,
    milestoneId: m.id,
    title: "Linked",
  })
  const free = await createIssue(f.db, {
    ...f,
    projectId: undefined,
    title: "Free",
  })
  const initiative = await createInitiative(f.db, {
    actor: f.actor,
    name: "Initiative",
  })
  const artifact = await createArtifact(f.db, f.actor, {
    kind: "spec",
    title: "Existing",
  })
  const intake = await createIntake(f.db, { ...f, title: "Request" })
  const run = await startAgentRun(f.db, f.actor, {
    contextType: "project",
    contextId: f.projectId,
    provider: "fake",
    model: "fake",
    prompt: "Race",
  })
  const draft = await proposeDraft(f.db, {
    run,
    kind: "issue.create",
    payload: { teamId: f.teamId, title: "Race issue" },
  })
  return { ...f, m, second, linked, free, initiative, artifact, intake, draft }
}
type WriterFixture = Awaited<ReturnType<typeof writerFixture>>
type WriteCase = {
  name: string
  key?: string
  singleInsert?: boolean
  prepare?: (f: WriterFixture) => Promise<unknown>
  write: (db: AppDatabase, f: WriterFixture) => Promise<unknown>
}
const cases: WriteCase[] = [
  {
    name: "applyDraft issue.create",
    write: (db, f) => applyDraft(db, f.actor, { draftId: f.draft.id }),
  },
  ...(["project", "milestone"] as const).map((type) => ({
    name: `unlinkArtifact ${type}`,
    prepare: (f: WriterFixture) =>
      linkArtifact(f.db, f.actor, {
        artifactId: f.artifact.id,
        target: { type, id: type === "project" ? f.projectId : f.m.id },
      }),
    write: async (db: AppDatabase, f: WriterFixture) => {
      const link = await f.db.query.artifactLink.findFirst()
      if (!link) throw new Error("Missing fixture link")
      return unlinkArtifact(db, f.actor, {
        artifactId: f.artifact.id,
        linkId: link.id,
      })
    },
  })),
  {
    name: "updateProject",
    write: (db, f) => updateProject(db, { ...f, name: "Changed" }),
  },
  {
    name: "postProjectUpdate",
    write: (db, f) =>
      postProjectUpdate(db, {
        ...f,
        health: "on_track",
        body: "Must not land",
      }),
  },
  {
    name: "createMilestone",
    write: (db, f) => createMilestone(db, { ...f, name: "New" }),
  },
  {
    name: "updateMilestone",
    write: (db, f) =>
      updateMilestone(db, { ...f, milestoneId: f.m.id, name: "Changed" }),
  },
  {
    name: "reorderMilestones",
    write: (db, f) =>
      reorderMilestones(db, { ...f, milestoneIds: [f.second.id, f.m.id] }),
  },
  {
    name: "completeMilestone",
    write: (db, f) => completeMilestone(db, { ...f, milestoneId: f.m.id }),
  },
  {
    name: "reopenMilestone",
    prepare: (f) => completeMilestone(f.db, { ...f, milestoneId: f.m.id }),
    write: (db, f) => reopenMilestone(db, { ...f, milestoneId: f.m.id }),
  },
  {
    name: "deleteMilestone",
    write: (db, f) => deleteMilestone(db, { ...f, milestoneId: f.m.id }),
  },
  {
    name: "recordProjectMilestoneClears",
    write: (db, f) => recordProjectMilestoneClears(db, f),
  },
  {
    name: "setIssueProject",
    write: (db, f) => setIssueProject(db, { ...f, issueId: f.free.id }),
  },
  {
    name: "createIssue",
    write: (db, f) => createIssue(db, { ...f, title: "New" }),
  },
  {
    name: "linkInitiativeProject",
    write: (db, f) =>
      linkInitiativeProject(db, { ...f, initiativeId: f.initiative.id }),
  },
  {
    name: "unlinkInitiativeProject",
    prepare: (f) =>
      linkInitiativeProject(f.db, { ...f, initiativeId: f.initiative.id }),
    write: (db, f) =>
      unlinkInitiativeProject(db, { ...f, initiativeId: f.initiative.id }),
  },
  {
    name: "createArtifact",
    write: (db, f) =>
      createArtifact(db, f.actor, {
        kind: "spec",
        title: "New",
        links: [{ target: { type: "project", id: f.projectId } }],
      }),
  },
  {
    name: "linkArtifact",
    write: (db, f) =>
      linkArtifact(db, f.actor, {
        artifactId: f.artifact.id,
        target: { type: "project", id: f.projectId },
      }),
  },
  {
    name: "createWebhook",
    singleInsert: true,
    write: (db, f) =>
      createWebhook(db, {
        ...f,
        url: "https://example.com/hook",
        env: {
          ENV: "test",
          BETTER_AUTH_SECRET: "synthetic-test-secret-32-characters",
        },
      }),
  },
  {
    name: "addFavorite",
    write: (db, f) =>
      addFavorite(db, f.actor, { kind: "project", targetId: f.projectId }),
  },
  {
    name: "beginAttachment",
    key: "errors.project.notFound",
    singleInsert: true,
    write: (db, f) =>
      beginAttachment(db, f.actor, {
        byteSize: 1,
        filename: "fixture.bin",
        mediaType: "application/octet-stream",
        sha256: createHash("sha256")
          .update(new Uint8Array([42]))
          .digest("hex"),
        target: { type: "project", id: f.projectId },
      }),
  },
  {
    name: "promoteIntake milestone",
    write: (db, f) =>
      promoteIntake(db, {
        ...f,
        intakeId: f.intake.id,
        targetType: "milestone",
      }),
  },
]

async function state(db: AppDatabase) {
  return {
    drafts: await db.select().from(schema.agentDraft),
    projects: await db.select().from(schema.project),
    updates: await db.select().from(schema.projectUpdate),
    issues: await db.select().from(schema.issue),
    milestones: await db.select().from(schema.milestone),
    teams: await db.select().from(schema.team),
    links: await db.select().from(schema.initiativeProject),
    artifacts: await db.select().from(schema.artifact),
    artifactLinks: await db.select().from(schema.artifactLink),
    versions: await db.select().from(schema.artifactVersion),
    favorites: await db.select().from(schema.favorite),
    webhooks: await db.select().from(schema.webhook),
    attachments: await db.select().from(schema.attachment),
    chunks: await db.select().from(schema.attachmentChunk),
    intakes: await db.select().from(schema.intake),
    promotions: await db.select().from(schema.intakePromotion),
    events: await db.select().from(schema.activityEvent),
    inbox: await db.select().from(schema.notification),
    outbox: await db.select().from(schema.webhookDelivery),
  }
}

// Single-statement consumers have no runAtomic BEGIN: intercept their lazy INSERT
// execution, at the same read/write window, without changing production batching.
function beforeSingleInsert(
  db: AppDatabase,
  interleave: () => Promise<void>,
): AppDatabase {
  const wrap = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (key === "then")
          return (
            resolve: (value: unknown) => unknown,
            reject: (reason: unknown) => unknown,
          ) =>
            interleave()
              .then(() => Promise.resolve(target))
              .then(resolve, reject)
        if (typeof value !== "function") return value
        return (...args: unknown[]) => {
          const next = Reflect.apply(value, target, args)
          return next !== null &&
            typeof next === "object" &&
            ("then" in next || "getSQL" in next)
            ? wrap(next)
            : next
        }
      },
    })
  return new Proxy(db, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver)
      if (key === "insert")
        return (...args: unknown[]) => {
          const builder = Reflect.apply(value, target, args)
          if (typeof builder !== "object" || builder === null)
            throw new Error("Expected insert builder")
          return wrap(builder)
        }
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

test.each(cases)("trash wins read/write window: $name", async (c) => {
  const f = await writerFixture()
  await c.prepare?.(f)
  await archiveProject(f.db, f)
  let afterTrash: Awaited<ReturnType<typeof state>> | undefined
  const interleave = async () => {
    if (afterTrash) return
    await trashProject(f.db, { ...f, expectedIssueCount: 1 })
    afterTrash = await state(f.db)
    if (c.name === "applyDraft issue.create")
      afterTrash.drafts = afterTrash.drafts.map((d) => ({
        ...d,
        status: "pending",
      }))
  }
  const raced = c.singleInsert
    ? beforeSingleInsert(f.db, interleave)
    : beforeFirstBatch(f.db, interleave)
  await expect(c.write(raced, f)).rejects.toMatchObject({
    key: c.key ?? "errors.project.deleted",
  })
  expect(afterTrash).toBeDefined()
  expect(await state(f.db)).toEqual(afterTrash)
})
