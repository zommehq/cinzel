import { Buffer } from "node:buffer"
import { and, asc, eq, sql } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  artifact,
  artifactVersion,
  collabDocument,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { createLocalLibsqlDb } from "@/server/test/local-libsql-db"
import {
  beforeFirstBatch,
  createMemoryDb,
  seedMember,
  seedOwner,
} from "@/server/test/memory-db"
import {
  createArtifact,
  linkArtifact,
  trashArtifact,
  updateArtifact,
} from "./artifact"
import {
  type CheckpointArtifactCollabInput,
  COLLAB_ARTIFACT_VERSION_INTERVAL_MS,
  checkpointArtifactCollab,
  finalizeArtifactCollab,
  listArtifactCollabBodies,
  listPendingArtifactCollab,
  openArtifactCollab,
} from "./collab-artifact"
import type { AppDatabase } from "./types"

const NOW = new Date("2026-11-01T12:00:00Z")
const MINUTE = 60_000
const drivers = ["sqlite", "libsql"] as const

type Seeded = Awaited<ReturnType<typeof seedOwner>>

interface Fixture {
  artifactId: string
  close: () => void
  db: AppDatabase
  member: { actor: Seeded["actor"]; userId: string }
  owner: Seeded
  workspaceId: string
}

async function fixture(
  driver: (typeof drivers)[number] = "sqlite",
): Promise<Fixture> {
  const local = driver === "libsql" ? await createLocalLibsqlDb() : undefined
  const db = local?.db ?? createMemoryDb()
  const owner = await seedOwner(db)
  const member = await seedMember(db, {
    role: "member",
    workspaceId: owner.workspaceId,
  })
  const created = await createArtifact(db, owner.actor, {
    bodyMarkdown: "base",
    kind: "doc",
    now: NOW,
    title: "Collaborative document",
  })
  return {
    artifactId: created.id,
    close: () => local?.close(),
    db,
    member: { actor: member.actor, userId: member.userId },
    owner,
    workspaceId: owner.workspaceId,
  }
}

const target = (f: Fixture) => ({ artifactId: f.artifactId })

/** One room step, in the shape the hub sends it. */
function checkpoint(
  f: Fixture,
  input: Partial<CheckpointArtifactCollabInput> & { bodyMarkdown: string },
  actor = f.owner.actor,
) {
  return checkpointArtifactCollab(f.db, actor, {
    artifactId: f.artifactId,
    contributorUserIds: [actor.userId],
    generation: "generation-1",
    now: new Date(NOW.getTime() + MINUTE),
    observedBodyMarkdown: "base",
    state: Buffer.from([1, 2]),
    ...input,
  })
}

/** Every row of the database, so "no write" is proved, not assumed. */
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

async function versions(db: AppDatabase) {
  return db
    .select({
      actorKind: artifactVersion.actorKind,
      actorUserId: artifactVersion.actorUserId,
      bodyMarkdown: artifactVersion.bodyMarkdown,
      title: artifactVersion.title,
      version: artifactVersion.version,
    })
    .from(artifactVersion)
    .orderBy(asc(artifactVersion.version))
}

/** The document's own trail: the workspace event of the fixture is not it. */
async function events(db: AppDatabase, artifactId: string) {
  return db
    .select({
      actorKind: activityEvent.actorKind,
      actorUserId: activityEvent.actorUserId,
      payload: activityEvent.payload,
      type: activityEvent.type,
      workspaceId: activityEvent.workspaceId,
    })
    .from(activityEvent)
    .where(eq(activityEvent.targetId, artifactId))
    .orderBy(asc(activityEvent.createdAt), asc(activityEvent.id))
}

async function state(db: AppDatabase) {
  const [row] = await db
    .select({
      bodyMarkdown: artifact.bodyMarkdown,
      currentVersion: artifact.currentVersion,
      title: artifact.title,
      updatedAt: artifact.updatedAt,
    })
    .from(artifact)
    .limit(1)
  return row
}

async function pendingOf(db: AppDatabase): Promise<string | undefined> {
  const row = await db.query.collabDocument.findFirst()
  return row?.pending
}

describe("openArtifactCollab", () => {
  test("reads absent, matching and stale caches without writing any table", async () => {
    const f = await fixture()
    try {
      let before = await dump(f.db)
      expect(await openArtifactCollab(f.db, f.owner.actor, target(f))).toEqual({
        artifactId: f.artifactId,
        bodyMarkdown: "base",
        bodyMarkdownHash: await contentHash("base"),
        cache: null,
        pendingFinalize: false,
        readOnly: false,
        workspaceId: f.workspaceId,
      })
      expect(await dump(f.db)).toEqual(before)
      await checkpoint(f, { bodyMarkdown: "next" })
      before = await dump(f.db)
      const opened = await openArtifactCollab(f.db, f.owner.actor, target(f))
      expect(opened.cache).toEqual({
        generation: "generation-1",
        state: Buffer.from([1, 2]),
      })
      expect(opened.pendingFinalize).toBe(true)
      expect(await dump(f.db)).toEqual(before)
      // A body moved outside the room: the cache of the old base is gone.
      await f.db
        .update(artifact)
        .set({ bodyMarkdown: "external" })
        .where(eq(artifact.id, f.artifactId))
      before = await dump(f.db)
      const stale = await openArtifactCollab(f.db, f.owner.actor, target(f))
      expect(stale.cache).toBeNull()
      expect(stale.bodyMarkdown).toBe("external")
      expect(await dump(f.db)).toEqual(before)
    } finally {
      f.close()
    }
  })

  test("answers read-only for the trash, keeps an archived document writable and hides another workspace", async () => {
    const f = await fixture()
    try {
      await f.db
        .update(artifact)
        .set({ deletedAt: NOW })
        .where(eq(artifact.id, f.artifactId))
      const trashed = await openArtifactCollab(f.db, f.owner.actor, target(f))
      expect(trashed.readOnly).toBe(true)
      expect(trashed.bodyMarkdown).toBe("base")
      await f.db
        .update(artifact)
        .set({ deletedAt: null, status: "archived" })
        .where(eq(artifact.id, f.artifactId))
      // The artifact domain refuses no write on an archived document.
      const archived = await openArtifactCollab(f.db, f.owner.actor, target(f))
      expect(archived.readOnly).toBe(false)
      await f.db
        .update(artifact)
        .set({ status: "draft" })
        .where(eq(artifact.id, f.artifactId))
      // Every workspace role may write a document, so only the trash (and a
      // role the domain would refuse) makes a room read-only.
      expect(
        (await openArtifactCollab(f.db, f.member.actor, target(f))).readOnly,
      ).toBe(false)
      const elsewhere = await fixture()
      try {
        // A foreign document answers like a missing one, and opening it from
        // the other workspace writes nothing here.
        const beforeOther = await dump(f.db)
        await expect(
          openArtifactCollab(elsewhere.db, elsewhere.owner.actor, target(f)),
        ).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: "errors.artifact.notFound",
        })
        expect(await dump(f.db)).toEqual(beforeOther)
      } finally {
        elsewhere.close()
      }
    } finally {
      f.close()
    }
  })

  test("an actor of another workspace cannot read or write the room", async () => {
    const f = await fixture()
    try {
      const other = await fixture()
      try {
        const before = await dump(f.db)
        await expect(
          openArtifactCollab(f.db, other.owner.actor, target(f)),
        ).rejects.toMatchObject({ message: "errors.artifact.notFound" })
        await expect(
          checkpointArtifactCollab(f.db, other.owner.actor, {
            artifactId: f.artifactId,
            bodyMarkdown: "cross",
            contributorUserIds: [other.owner.userId],
            generation: "g",
            observedBodyMarkdown: "base",
            state: Buffer.from([1]),
          }),
        ).rejects.toMatchObject({ message: "errors.artifact.notFound" })
        await expect(
          finalizeArtifactCollab(f.db, { artifactId: f.artifactId }),
        ).resolves.toEqual({ events: 0, version: null })
        expect(await dump(f.db)).toEqual(before)
      } finally {
        other.close()
      }
    } finally {
      f.close()
    }
  })
})

describe("checkpointArtifactCollab", () => {
  test("stores the Markdown verbatim, complex and empty, with no version and no activity", async () => {
    const f = await fixture()
    try {
      const complex =
        "# Título\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```ts\nconst x = 1;\n```\n\n  trailing spaces  \nCRLF\r\núltima linha sem nova linha"
      const created = await versions(f.db)
      const logged = await events(f.db, f.artifactId)
      expect(await checkpoint(f, { bodyMarkdown: complex })).toEqual({
        bodyMarkdownHash: await contentHash(complex),
        changed: true,
        version: null,
      })
      expect(await state(f.db)).toEqual({
        bodyMarkdown: complex,
        currentVersion: 1,
        title: "Collaborative document",
        updatedAt: new Date(NOW.getTime() + MINUTE),
      })
      // Silent: no history, no trail, nothing the normal path did not create.
      expect(await versions(f.db)).toEqual(created)
      expect(await events(f.db, f.artifactId)).toEqual(logged)
      const cache = await f.db.query.collabDocument.findFirst()
      expect(cache?.baseMarkdownHash).toBe(await contentHash(complex))
      expect(cache?.pending).toBe(
        JSON.stringify({
          contributors: [f.owner.userId],
          mentions: [],
          dueAt: NOW.getTime() + MINUTE + COLLAB_ARTIFACT_VERSION_INTERVAL_MS,
        }),
      )
      // Whitespace and the empty document are bytes like any other.
      await checkpoint(f, {
        bodyMarkdown: "   \n",
        observedBodyMarkdown: complex,
      })
      expect((await state(f.db)).bodyMarkdown).toBe("   \n")
      await checkpoint(f, { bodyMarkdown: "", observedBodyMarkdown: "   \n" })
      expect((await state(f.db)).bodyMarkdown).toBe("")
      expect(
        (await openArtifactCollab(f.db, f.owner.actor, target(f)))
          .bodyMarkdownHash,
      ).toBe(await contentHash(""))
    } finally {
      f.close()
    }
  })

  test("starts the cadence clock at the first checkpoint and records one version per interval", async () => {
    const f = await fixture()
    try {
      const logged = await events(f.db, f.artifactId)
      expect(
        await checkpoint(f, {
          bodyMarkdown: "v1",
          now: new Date(NOW.getTime() + MINUTE),
        }),
      ).toMatchObject({ version: null })
      expect(
        await checkpoint(f, {
          bodyMarkdown: "v2",
          now: new Date(NOW.getTime() + 5 * MINUTE),
          observedBodyMarkdown: "v1",
        }),
      ).toMatchObject({ version: null })
      expect((await state(f.db)).currentVersion).toBe(1)
      expect(
        await checkpoint(f, {
          bodyMarkdown: "v3",
          now: new Date(NOW.getTime() + 12 * MINUTE),
          observedBodyMarkdown: "v2",
        }),
      ).toMatchObject({ version: 2 })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "v3",
        currentVersion: 2,
      })
      expect(await versions(f.db)).toEqual([
        {
          actorKind: "human",
          actorUserId: f.owner.userId,
          bodyMarkdown: "base",
          title: "Collaborative document",
          version: 1,
        },
        {
          actorKind: "human",
          actorUserId: f.owner.userId,
          bodyMarkdown: "v3",
          title: "Collaborative document",
          version: 2,
        },
      ])
      const trail = await events(f.db, f.artifactId)
      expect(trail.slice(logged.length)).toEqual([
        {
          actorKind: "human",
          actorUserId: f.owner.userId,
          payload: JSON.stringify({ changed: ["body"], version: 2 }),
          type: "artifact.updated",
          workspaceId: f.workspaceId,
        },
      ])
      // The clock restarted with that version: the next interval stays silent.
      expect(
        await checkpoint(f, {
          bodyMarkdown: "v4",
          now: new Date(NOW.getTime() + 15 * MINUTE),
          observedBodyMarkdown: "v3",
        }),
      ).toMatchObject({ version: null })
      expect(
        await checkpoint(f, {
          bodyMarkdown: "v5",
          now: new Date(NOW.getTime() + 23 * MINUTE),
          observedBodyMarkdown: "v4",
        }),
      ).toMatchObject({ version: 3 })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "v5",
        currentVersion: 3,
      })
      // Typing is not history: five writes over 23 minutes, two versions.
      expect((await versions(f.db)).length).toBe(3)
    } finally {
      f.close()
    }
  })

  test("records no version for a body the current version already holds", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      await f.db
        .update(artifactVersion)
        .set({ bodyMarkdown: "back" })
        .where(eq(artifactVersion.version, 1))
      const before = await dump(f.db)
      // Undoing back to recorded text has nothing to add to the history.
      expect(
        await checkpoint(f, {
          bodyMarkdown: "back",
          now: new Date(NOW.getTime() + 30 * MINUTE),
          observedBodyMarkdown: "mine",
        }),
      ).toMatchObject({ version: null })
      const after = await dump(f.db)
      expect(after.artifact_version).toEqual(before.artifact_version)
      expect(after.activity_event).toEqual(before.activity_event)
      expect((await state(f.db)).currentVersion).toBe(1)
    } finally {
      f.close()
    }
  })

  test("keeps updatedAt on a store that changed nothing and still moves the state forward", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "next" })
      const row = await state(f.db)
      expect(
        await checkpoint(f, {
          bodyMarkdown: "next",
          generation: "generation-2",
          observedBodyMarkdown: "next",
          now: new Date(NOW.getTime() + 2000),
          state: Buffer.from([3]),
        }),
      ).toEqual({
        bodyMarkdownHash: await contentHash("next"),
        changed: false,
        version: null,
      })
      expect(await state(f.db)).toEqual(row)
      const cache = await f.db.query.collabDocument.findFirst()
      expect(cache?.generation).toBe("generation-2")
      expect(cache?.state).toEqual(Buffer.from([3]))
    } finally {
      f.close()
    }
  })

  test("keeps the checkpoint version and its trail together when the base record moves under the write", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, {
        bodyMarkdown: "mine",
        observedBodyMarkdown: "base",
      })
      const logged = await events(f.db, f.artifactId)
      // The cadence is due, so this store would record history. Between the
      // checkpoint's reads and its batch the record of the base comes to hold
      // the text being written (an import, a replay, a write outside the
      // room): the claim of the trail is blocked, and a version may not be
      // recorded without the trail it belongs to.
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .update(artifactVersion)
          .set({ bodyMarkdown: "back" })
          .where(
            and(
              eq(artifactVersion.artifactId, f.artifactId),
              eq(artifactVersion.version, 1),
            ),
          )
      })
      expect(
        await checkpointArtifactCollab(raced, f.owner.actor, {
          artifactId: f.artifactId,
          bodyMarkdown: "back",
          contributorUserIds: [f.owner.userId],
          generation: "g",
          observedBodyMarkdown: "mine",
          state: Buffer.from([9]),
          now: new Date(NOW.getTime() + 30 * MINUTE),
        }),
      ).toEqual({
        bodyMarkdownHash: await contentHash("back"),
        changed: true,
        version: null,
      })
      const settled = await state(f.db)
      expect(settled).toMatchObject({ bodyMarkdown: "back", currentVersion: 1 })
      expect(await versions(f.db)).toMatchObject([{ bodyMarkdown: "back" }])
      expect(await events(f.db, f.artifactId)).toEqual(logged)
      // The session stays open and loses nothing: a store that recorded no
      // history does not restart the cadence clock, so the session is still
      // due and the next change of text records history at once.
      expect(JSON.parse((await pendingOf(f.db)) ?? "{}")).toMatchObject({
        contributors: [f.owner.userId],
        dueAt: NOW.getTime() + MINUTE + COLLAB_ARTIFACT_VERSION_INTERVAL_MS,
      })
    } finally {
      f.close()
    }
  })

  test("refuses stale observed text, including a write inside the read/write window", async () => {
    const f = await fixture()
    try {
      const before = await dump(f.db)
      await expect(
        checkpoint(f, { bodyMarkdown: "next", observedBodyMarkdown: "stale" }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "errors.common.staleContent",
      })
      expect(await dump(f.db)).toEqual(before)
      let concurrent: unknown
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .update(artifact)
          .set({ bodyMarkdown: "concurrent", updatedAt: new Date() })
          .where(eq(artifact.id, f.artifactId))
        concurrent = await dump(f.db)
      })
      await expect(
        checkpointArtifactCollab(raced, f.owner.actor, {
          artifactId: f.artifactId,
          bodyMarkdown: "mine",
          contributorUserIds: [f.owner.userId],
          generation: "g",
          observedBodyMarkdown: "base",
          state: Buffer.from([9]),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(await dump(f.db)).toEqual(concurrent)
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
    } finally {
      f.close()
    }
  })

  test("leaves a concurrent metadata save in place and still writes the body", async () => {
    const f = await fixture()
    try {
      const raced = beforeFirstBatch(f.db, async () => {
        await updateArtifact(f.db, f.owner.actor, {
          artifactId: f.artifactId,
          expectedVersion: 1,
          now: new Date(NOW.getTime() + 2 * MINUTE),
          title: "Renamed outside the room",
        })
      })
      expect(
        await checkpointArtifactCollab(raced, f.owner.actor, {
          artifactId: f.artifactId,
          bodyMarkdown: "mine",
          contributorUserIds: [f.owner.userId],
          generation: "g",
          observedBodyMarkdown: "base",
          state: Buffer.from([4]),
          now: new Date(NOW.getTime() + MINUTE),
        }),
      ).toMatchObject({ changed: true, version: null })
      // The save of the title survived, the body of the room survived, and
      // the version that save recorded is the one the room builds on. The
      // room's write never moves `updatedAt` back: that is what keeps the
      // public CAS of `updateArtifact` and the "updated recently" order true.
      const settled = await state(f.db)
      expect(settled).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 2,
        title: "Renamed outside the room",
      })
      expect(+settled.updatedAt).toBeGreaterThanOrEqual(
        NOW.getTime() + 2 * MINUTE,
      )
      expect(await versions(f.db)).toMatchObject([
        { bodyMarkdown: "base", version: 1 },
        { bodyMarkdown: "base", title: "Renamed outside the room", version: 2 },
      ])
    } finally {
      f.close()
    }
  })

  test("refuses the trash, an overlong body, an agent, an outsider and a revoked member without writes", async () => {
    const f = await fixture()
    try {
      await trashArtifact(f.db, f.owner.actor, { artifactId: f.artifactId })
      let before = await dump(f.db)
      await expect(
        checkpoint(f, { bodyMarkdown: "next" }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "errors.artifact.notFound",
      })
      expect(await dump(f.db)).toEqual(before)
      await f.db
        .update(artifact)
        .set({ deletedAt: null })
        .where(eq(artifact.id, f.artifactId))
      before = await dump(f.db)
      await expect(
        checkpoint(f, { bodyMarkdown: "x".repeat(200_001) }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
        message: "errors.artifact.bodyTooLong",
      })
      expect(await dump(f.db)).toEqual(before)
      // The limit itself stays the domain's own: exactly at it, it lands.
      expect(
        await checkpoint(f, { bodyMarkdown: "x".repeat(200_000) }),
      ).toMatchObject({ changed: true })
      // The roles of a workspace may all write a document, so the identity
      // refusals are the ones that matter: an agent key, a member of another
      // workspace, and a member whose membership ended after the hub's check.
      const banned = await seedMember(f.db, {
        role: "member",
        workspaceId: f.workspaceId,
      })
      before = await dump(f.db)
      await expect(
        checkpoint(
          f,
          { bodyMarkdown: "agent", observedBodyMarkdown: "x".repeat(200_000) },
          { ...f.owner.actor, kind: "ai_agent" },
        ),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "errors.workspace.forbidden",
      })
      const outsider = await fixture()
      try {
        await expect(
          checkpoint(
            f,
            {
              bodyMarkdown: "outsider",
              observedBodyMarkdown: "x".repeat(200_000),
            },
            outsider.owner.actor,
          ),
        ).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: "errors.artifact.notFound",
        })
      } finally {
        outsider.close()
      }
      await f.db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, banned.userId))
      await expect(
        checkpoint(
          f,
          { bodyMarkdown: "banned", observedBodyMarkdown: "x".repeat(200_000) },
          banned.actor,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "errors.common.staleContent",
      })
      // A revocation that landed after the hub's last check is caught where
      // the batch writes, and the pending row never appears.
      await f.db
        .delete(workspaceMembership)
        .where(eq(workspaceMembership.userId, f.owner.userId))
      before = await dump(f.db)
      await expect(
        checkpoint(f, {
          bodyMarkdown: "revoked",
          observedBodyMarkdown: "x".repeat(200_000),
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "errors.common.staleContent",
      })
      expect(await dump(f.db)).toEqual(before)
      // The pending row of the write that did land is still the only one.
      expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
    } finally {
      f.close()
    }
  })

  test("credits the actor when the room reports nobody and checks the ids it is handed", async () => {
    const f = await fixture()
    try {
      expect(
        await checkpoint(f, { bodyMarkdown: "edited", contributorUserIds: [] }),
      ).toMatchObject({ changed: true })
      // A changed body was written by a human: the actor is always credited.
      expect(await pendingOf(f.db)).toContain(f.owner.userId)
      const result = await checkpoint(f, {
        bodyMarkdown: "edited again",
        contributorUserIds: [
          "",
          "x".repeat(65),
          f.member.userId,
          f.member.userId,
        ],
        observedBodyMarkdown: "edited",
      })
      expect(result).toMatchObject({ changed: true, version: null })
      const pending = JSON.parse((await pendingOf(f.db)) ?? "{}") as {
        contributors: string[]
      }
      expect(pending.contributors).toEqual([f.owner.userId, f.member.userId])
    } finally {
      f.close()
    }
  })

  test("reads a corrupt pending row lenient, keeps the room usable and says what it dropped", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "first" })
      await f.db
        .update(collabDocument)
        .set({ pending: "{not json" })
        .where(eq(collabDocument.targetId, f.artifactId))
      expect(
        (await openArtifactCollab(f.db, f.owner.actor, target(f)))
          .pendingFinalize,
      ).toBe(false)
      expect(
        await checkpoint(f, {
          bodyMarkdown: "second",
          observedBodyMarkdown: "first",
        }),
      ).toMatchObject({ discarded: 1 })
      expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 2 * MINUTE),
        }),
      ).toMatchObject({ events: 1, version: 2 })
    } finally {
      f.close()
    }
  })
})

describe("finalizeArtifactCollab", () => {
  test("records one version and one event credited to a human of the session, then repeats empty", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      await checkpoint(f, {
        bodyMarkdown: "ours",
        contributorUserIds: [f.member.userId],
        observedBodyMarkdown: "mine",
      })
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 1, version: 2 })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "ours",
        currentVersion: 2,
      })
      expect(await versions(f.db)).toEqual([
        {
          actorKind: "human",
          actorUserId: f.owner.userId,
          bodyMarkdown: "base",
          title: "Collaborative document",
          version: 1,
        },
        {
          actorKind: "human",
          actorUserId: f.member.userId,
          bodyMarkdown: "ours",
          title: "Collaborative document",
          version: 2,
        },
      ])
      expect(await events(f.db, f.artifactId)).toMatchObject([
        { actorUserId: f.owner.userId, type: "artifact.created" },
        {
          actorKind: "human",
          actorUserId: f.member.userId,
          payload: JSON.stringify({ changed: ["body"], version: 2 }),
          type: "artifact.updated",
        },
      ])
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
      const settled = await dump(f.db)
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 4 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(await dump(f.db)).toEqual(settled)
      // A store of text nobody changed moves the cache row only: no history,
      // no trail, and the next finalize still has nothing to record.
      await checkpoint(f, {
        bodyMarkdown: "ours",
        observedBodyMarkdown: "ours",
      })
      const afterNoop = await dump(f.db)
      expect(afterNoop.artifact).toEqual(settled.artifact)
      expect(afterNoop.artifact_version).toEqual(settled.artifact_version)
      expect(afterNoop.activity_event).toEqual(settled.activity_event)
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 5 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(await dump(f.db)).not.toEqual(settled)
    } finally {
      f.close()
    }
  })

  test("races a concurrent finalize: one version, one event, the loser records nothing", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      const raced = beforeFirstBatch(f.db, async () => {
        expect(
          await finalizeArtifactCollab(f.db, {
            artifactId: f.artifactId,
            now: new Date(NOW.getTime() + 2 * MINUTE),
          }),
        ).toEqual({ events: 1, version: 2 })
      })
      expect(
        await finalizeArtifactCollab(raced, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect((await versions(f.db)).length).toBe(2)
      expect(
        (await events(f.db, f.artifactId)).filter(
          (event) => event.type === "artifact.updated",
        ).length,
      ).toBe(1)
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 2,
      })
    } finally {
      f.close()
    }
  })

  test("does not move the version counter back when metadata saves landed between its reads and its batch", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      // Two title saves record versions of their own inside the finalize's read
      // and write window. The finalize may not write the version number it
      // read: it retries and builds on what the saves left behind.
      const raced = beforeFirstBatch(f.db, async () => {
        await updateArtifact(f.db, f.owner.actor, {
          artifactId: f.artifactId,
          expectedVersion: 1,
          now: new Date(NOW.getTime() + 2 * MINUTE),
          title: "Renamed outside the room",
        })
        await updateArtifact(f.db, f.owner.actor, {
          artifactId: f.artifactId,
          expectedVersion: 2,
          now: new Date(NOW.getTime() + 2 * MINUTE + 1000),
          title: "Renamed twice outside the room",
        })
      })
      // The two saves recorded versions 2 and 3 of their own, and those records
      // already hold the text of the room: the finalize consumes the session
      // without inventing a version of its own and without moving the version
      // counter back to the number it read.
      expect(
        await finalizeArtifactCollab(raced, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 3,
        title: "Renamed twice outside the room",
      })
      expect(await versions(f.db)).toMatchObject([
        { bodyMarkdown: "base", version: 1 },
        {
          bodyMarkdown: "mine",
          title: "Renamed outside the room",
          version: 2,
        },
        {
          bodyMarkdown: "mine",
          title: "Renamed twice outside the room",
          version: 3,
        },
      ])
      expect(
        (await events(f.db, f.artifactId)).filter(
          (event) => event.type === "artifact.updated",
        ),
      ).toHaveLength(2)
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
    } finally {
      f.close()
    }
  })

  test("a store that lands while the finalize is in flight is not swallowed", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      // Another hub stores new text inside the finalize's read and write
      // window. The finalize may not consume a session it did not see: it
      // retries and records the text that is canonical when it runs again.
      const raced = beforeFirstBatch(f.db, async () => {
        expect(
          await checkpointArtifactCollab(f.db, f.owner.actor, {
            artifactId: f.artifactId,
            bodyMarkdown: "later",
            contributorUserIds: [f.owner.userId],
            generation: "g2",
            observedBodyMarkdown: "mine",
            state: Buffer.from([7]),
            now: new Date(NOW.getTime() + 2 * MINUTE),
          }),
        ).toMatchObject({ changed: true, version: null })
      })
      expect(
        await finalizeArtifactCollab(raced, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 1, version: 2 })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "later",
        currentVersion: 2,
      })
      expect(await versions(f.db)).toMatchObject([
        { bodyMarkdown: "base", version: 1 },
        { actorUserId: f.owner.userId, bodyMarkdown: "later", version: 2 },
      ])
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
    } finally {
      f.close()
    }
  })

  test("never moves updatedAt back when a link write lands inside its window", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      const [created] = await f.db
        .select({ eventId: activityEvent.id })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.targetId, f.artifactId),
            eq(activityEvent.type, "artifact.created"),
          ),
        )
        .limit(1)
      // A link moves the row's `updatedAt` and records no version, so the row
      // still looks writable to the finalize. The finalize may not write the
      // timestamp it read: that would move the row's order back and leave its
      // version record behind the row it points at.
      let moved = 0
      const raced = beforeFirstBatch(f.db, async () => {
        await linkArtifact(f.db, f.owner.actor, {
          artifactId: f.artifactId,
          target: { id: created?.eventId ?? "missing", type: "activity_event" },
        })
        moved = +(await state(f.db)).updatedAt
      })
      expect(
        await finalizeArtifactCollab(raced, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 1, version: 2 })
      const settled = await state(f.db)
      expect(settled).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 2,
      })
      expect(+settled.updatedAt).toBeGreaterThan(moved)
      expect(await versions(f.db)).toMatchObject([
        { bodyMarkdown: "base", version: 1 },
        { actorUserId: f.owner.userId, bodyMarkdown: "mine", version: 2 },
      ])
    } finally {
      f.close()
    }
  })

  test("consumes a session whose text someone else already recorded, and never bumps the version without its trail", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, {
        bodyMarkdown: "ours",
        observedBodyMarkdown: "base",
      })
      // Between the finalize's reads and its batch the record of the version
      // the room sits on comes to hold the room's text (an import, a replay, a
      // write outside the room). The claim of the trail is blocked then, and
      // the version bump may not go ahead of the trail it belongs to: the
      // session is consumed and the history stays as the other path left it.
      const raced = beforeFirstBatch(f.db, async () => {
        await f.db
          .update(artifactVersion)
          .set({ bodyMarkdown: "ours" })
          .where(
            and(
              eq(artifactVersion.artifactId, f.artifactId),
              eq(artifactVersion.version, 1),
            ),
          )
      })
      expect(
        await finalizeArtifactCollab(raced, { artifactId: f.artifactId }),
      ).toEqual({ events: 0, version: null })
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "ours",
        currentVersion: 1,
      })
      expect(await versions(f.db)).toMatchObject([{ bodyMarkdown: "ours" }])
      expect(
        (await events(f.db, f.artifactId)).filter(
          (event) => event.type === "artifact.updated",
        ),
      ).toEqual([])
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
    } finally {
      f.close()
    }
  })

  test("records nothing when a write outside the room already recorded the body", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      await updateArtifact(f.db, f.owner.actor, {
        artifactId: f.artifactId,
        expectedVersion: 1,
        now: new Date(NOW.getTime() + 2 * MINUTE),
        title: "Renamed outside the room",
      })
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
      expect(await versions(f.db)).toMatchObject([
        { bodyMarkdown: "base", version: 1 },
        { bodyMarkdown: "mine", version: 2 },
      ])
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 2,
      })
    } finally {
      f.close()
    }
  })

  test("credits the most recent contributor still entitled to write", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      await checkpoint(f, {
        bodyMarkdown: "ours",
        contributorUserIds: [f.member.userId],
        observedBodyMarkdown: "mine",
      })
      await f.db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, f.owner.userId))
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 1, version: 2 })
      expect(await versions(f.db)).toMatchObject([
        {},
        { actorUserId: f.member.userId },
      ])
    } finally {
      f.close()
    }
  })

  test("finalizes a trashed document and a session with no human left to nothing, consuming the pending either way", async () => {
    const f = await fixture()
    try {
      await checkpoint(f, { bodyMarkdown: "mine" })
      await trashArtifact(f.db, f.owner.actor, { artifactId: f.artifactId })
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 3 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
      expect(await state(f.db)).toMatchObject({
        bodyMarkdown: "mine",
        currentVersion: 1,
      })
      expect((await versions(f.db)).length).toBe(1)

      await f.db
        .update(artifact)
        .set({ deletedAt: null })
        .where(eq(artifact.id, f.artifactId))
      await checkpoint(f, {
        bodyMarkdown: "orphan",
        contributorUserIds: [f.owner.userId, f.member.userId],
        observedBodyMarkdown: "mine",
      })
      expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
      await f.db
        .update(user)
        .set({ banned: true })
        .where(eq(user.kind, "human"))
      // The humans of the session are gone: the Markdown stays canonical and
      // the pending row is still consumed, saying what could not be credited.
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 4 * MINUTE),
        }),
      ).toEqual({ events: 0, unattributed: 2, version: null })
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
      expect((await state(f.db)).bodyMarkdown).toBe("orphan")
      expect((await versions(f.db)).length).toBe(1)
    } finally {
      f.close()
    }
  })
})

describe("hub listings", () => {
  test("lists each pending document once and reads canonical bodies in batch", async () => {
    const f = await fixture()
    try {
      const other = await createArtifact(f.db, f.owner.actor, {
        bodyMarkdown: "other",
        kind: "doc",
        now: NOW,
        title: "Second document",
      })
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
      expect(await listArtifactCollabBodies(f.db, [])).toEqual([])
      await checkpoint(f, { bodyMarkdown: "mine" })
      expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
      expect(
        await listArtifactCollabBodies(f.db, [
          f.artifactId,
          f.artifactId,
          other.id,
        ]),
      ).toEqual(
        expect.arrayContaining([
          {
            artifactId: f.artifactId,
            bodyMarkdown: "mine",
            bodyMarkdownHash: await contentHash("mine"),
          },
          {
            artifactId: other.id,
            bodyMarkdown: "other",
            bodyMarkdownHash: await contentHash("other"),
          },
        ]),
      )
      expect(
        await listArtifactCollabBodies(f.db, [f.artifactId, f.artifactId]),
      ).toHaveLength(1)
      await finalizeArtifactCollab(f.db, { artifactId: f.artifactId })
      expect(await listPendingArtifactCollab(f.db)).toEqual([])
    } finally {
      f.close()
    }
  })
})

describe.each(drivers)("collab document commands on %s", (driver) => {
  test("the body CAS, the cadence and the one-shot finalize hold on this driver", async () => {
    const f = await fixture(driver)
    try {
      expect(await checkpoint(f, { bodyMarkdown: "mine" })).toMatchObject({
        changed: true,
        version: null,
      })
      await expect(
        checkpoint(f, { bodyMarkdown: "other", observedBodyMarkdown: "base" }),
      ).rejects.toMatchObject({ code: "CONFLICT" })
      expect(
        await checkpoint(f, {
          bodyMarkdown: "ours",
          observedBodyMarkdown: "mine",
        }),
      ).toMatchObject({ version: null })
      expect(
        await checkpoint(f, {
          bodyMarkdown: "due",
          now: new Date(NOW.getTime() + 11 * MINUTE),
          observedBodyMarkdown: "ours",
        }),
      ).toMatchObject({ version: 2 })
      expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 12 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect(
        await finalizeArtifactCollab(f.db, {
          artifactId: f.artifactId,
          now: new Date(NOW.getTime() + 13 * MINUTE),
        }),
      ).toEqual({ events: 0, version: null })
      expect((await versions(f.db)).length).toBe(2)
      expect(
        (await events(f.db, f.artifactId)).filter(
          (e) => e.type === "artifact.updated",
        ).length,
      ).toBe(1)
      expect((await state(f.db)).currentVersion).toBe(2)
    } finally {
      f.close()
    }
  })
})
