// Real-hub tests for the collaborative descriptions of projects and
// initiatives (ADR 0006 S3). hub.test.ts holds the issue's session (S2); this
// file holds what only the two new target types exercise: their own columns,
// their own trail, the boundary that keeps a room on its own row, and the
// sweep that finalizes sessions across workspaces.
import { and, eq } from "drizzle-orm"
import { describe, expect, test } from "vitest"
import * as Y from "yjs"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  checkpointDescriptionCollab,
  listPendingDescriptionCollab,
} from "@/server/commands/collab-description-target"
import { checkpointIssueCollab } from "@/server/commands/collab-document"
import { createInitiative } from "@/server/commands/initiative"
import { removeMember } from "@/server/commands/membership"
import { createProject, updateProject } from "@/server/commands/project"
import {
  activityEvent,
  collabDocument,
  initiative as initiativeTable,
  issue as issueTable,
  notification,
  project as projectTable,
} from "@/server/db/schema"
import { seedOwner } from "@/server/test/memory-db"
import { sweepPendingCollab } from "./hub"
import {
  active,
  appendText,
  destroyProvider,
  type Fixture,
  failedProvider,
  fixture,
  login,
  provider,
  waitFor,
  waitForReason,
  waitSynced,
  xmlText,
} from "./hub-fixtures.test-utils"

type Db = Fixture["db"]
const NOW = new Date()

interface TrailRow {
  actorUserId: string | null
  payload: string
  type: string
}

/** The session trail of one target: the description event the feed reads,
 * which is not the entity's own creation event (that one is already there
 * before a room opens). */
async function trail(
  db: Db,
  type: string,
  targetId: string,
): Promise<TrailRow[]> {
  return db
    .select({
      actorUserId: activityEvent.actorUserId,
      payload: activityEvent.payload,
      type: activityEvent.type,
    })
    .from(activityEvent)
    .where(
      and(eq(activityEvent.type, type), eq(activityEvent.targetId, targetId)),
    )
}

async function projectDescription(db: Db, id: string): Promise<string> {
  const rows = await db
    .select({ description: projectTable.description })
    .from(projectTable)
    .where(eq(projectTable.id, id))
  return rows[0]?.description ?? ""
}

async function initiativeDescription(db: Db, id: string): Promise<string> {
  const rows = await db
    .select({ description: initiativeTable.description })
    .from(initiativeTable)
    .where(eq(initiativeTable.id, id))
  return rows[0]?.description ?? ""
}

/** The humans whose effects the cache still holds for one target. */
async function pendingContributors(
  db: Db,
  targetType: string,
  targetId: string,
): Promise<string[]> {
  const row = await db.query.collabDocument.findFirst({
    where: and(
      eq(collabDocument.targetType, targetType),
      eq(collabDocument.targetId, targetId),
    ),
  })
  const parsed = JSON.parse(row?.pending ?? '{"contributors":[]}') as PENDING
  return parsed.contributors
}
interface PENDING {
  contributors: string[]
}

async function notificationCount(db: Db): Promise<number> {
  return (await db.select({ id: notification.id }).from(notification)).length
}

/** A project of the actor's workspace, optionally under an id the caller chose
 * (the domain command always generates one). */
async function newProject(
  db: Db,
  actor: WorkspaceActor,
  id?: string,
): Promise<string> {
  if (!id)
    return (
      await createProject(db, {
        actor,
        description: "base",
        name: "Collaborative project",
        now: NOW,
      })
    ).id
  await db.insert(projectTable).values({
    createdAt: NOW,
    description: "base",
    id,
    name: "Collaborative project",
    updatedAt: NOW,
    workspaceId: actor.workspaceId,
  })
  return id
}

describe("collaborative project and initiative descriptions", () => {
  test("a project room converges, checkpoints silently and trails the session once", async () => {
    const f = await fixture()
    active.add(f)
    const projectId = await newProject(f.db, f.owner.actor)
    const name = `project:${projectId}`
    const ownerClient = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    const memberClient = provider({
      cookie: await login(f.auth, f.member.actor.email),
      name,
    })
    await waitSynced(ownerClient.client)
    await waitSynced(memberClient.client)

    appendText(memberClient.document, " member edit")
    await waitFor(
      () => projectDescription(f.db, projectId),
      (value) => value.includes("member edit"),
      20_000,
    )
    // An intermediate checkpoint is silent (ADR 0006): the column moved and no
    // event did, while the cache carries the session's pending author.
    expect(await trail(f.db, "project.updated", projectId)).toEqual([])
    expect(await pendingContributors(f.db, "project", projectId)).toEqual([
      f.member.userId,
    ])

    appendText(ownerClient.document, " owner edit")
    await waitFor(
      () => pendingContributors(f.db, "project", projectId),
      (ids) => ids.length === 2,
      20_000,
    )
    expect(await trail(f.db, "project.updated", projectId)).toEqual([])

    // Live convergence: each peer's document holds both edits.
    await waitFor(
      () => xmlText(ownerClient.document),
      (value) => value.includes("member edit") && value.includes("owner edit"),
      20_000,
    )
    expect(xmlText(memberClient.document)).toContain("owner edit")

    // The empty control: clearing the room stores the empty description, the
    // domain's own answer for a description with no text (a trim, no minimum).
    const paragraph = memberClient.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    paragraph.delete(0, paragraph.length)
    await waitFor(
      () => projectDescription(f.db, projectId),
      (value) => value === "",
      20_000,
    )
    expect(await trail(f.db, "project.updated", projectId)).toEqual([])

    // The session's trail is written once, at the end: one event per human who
    // edited, feed-only, and the pending effects clear with it.
    destroyProvider(memberClient)
    destroyProvider(ownerClient)
    await waitFor(
      () => trail(f.db, "project.updated", projectId),
      (rows) => rows.length === 2,
      20_000,
    )
    const rows = await trail(f.db, "project.updated", projectId)
    expect(rows.map((row) => row.type)).toEqual([
      "project.updated",
      "project.updated",
    ])
    expect(rows.map((row) => row.actorUserId).sort()).toEqual(
      [f.member.userId, f.owner.userId].sort(),
    )
    expect(JSON.parse(rows[0].payload)).toEqual({ fields: "description" })
    expect(await pendingContributors(f.db, "project", projectId)).toEqual([])
    // A project description carries no mentions, so nothing is notified.
    expect(await notificationCount(f.db)).toBe(0)
  }, 40_000)

  test("an initiative room finalizes its trail at idle and keeps serving", async () => {
    const f = await fixture({ idleFinalizeMs: 1000 })
    active.add(f)
    const created = await createInitiative(f.db, {
      actor: f.owner.actor,
      description: "base",
      name: "Collaborative initiative",
      now: NOW,
    })
    const client = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `initiative:${created.id}`,
    })
    await waitSynced(client.client)
    appendText(client.document, " initiative edit")
    await waitFor(
      () => initiativeDescription(f.db, created.id),
      (value) => value.includes("initiative edit"),
      20_000,
    )
    await waitFor(
      () => trail(f.db, "initiative.updated", created.id),
      (rows) => rows.length === 1,
      20_000,
    )
    expect(await trail(f.db, "initiative.updated", created.id)).toEqual([
      {
        actorUserId: f.owner.userId,
        payload: '{"fields":"description"}',
        type: "initiative.updated",
      },
    ])
    // Finalizing is not unloading: the room stays open for the next edit.
    expect(client.client.isAuthenticated).toBe(true)
    appendText(client.document, " second edit")
    await waitFor(
      () => initiativeDescription(f.db, created.id),
      (value) => value.includes("second edit"),
      20_000,
    )
    destroyProvider(client)
  }, 40_000)

  test("one id shared by an issue and a project stays two rooms", async () => {
    const f = await fixture()
    active.add(f)
    // The project carries the issue's id: one id, two rows, so only the room's
    // kind can tell the two descriptions apart.
    const projectId = await newProject(f.db, f.owner.actor, f.issueId)
    const cookie = await login(f.auth, f.owner.actor.email)
    const issueClient = provider({ cookie, name: `issue:${f.issueId}` })
    const projectClient = provider({ cookie, name: `project:${projectId}` })
    await waitSynced(issueClient.client)
    await waitSynced(projectClient.client)

    appendText(issueClient.document, " issue only")
    await waitFor(
      () =>
        f.db
          .select({ description: issueTable.description })
          .from(issueTable)
          .where(eq(issueTable.id, f.issueId)),
      (rows) => rows[0]?.description.includes("issue only") === true,
      20_000,
    )
    // The issue's room never touched the project's column.
    expect(await projectDescription(f.db, projectId)).toBe("base")

    appendText(projectClient.document, " project only")
    await waitFor(
      () => projectDescription(f.db, projectId),
      (value) => value.includes("project only"),
      20_000,
    )
    expect(
      await f.db
        .select({ description: issueTable.description })
        .from(issueTable)
        .where(eq(issueTable.id, f.issueId)),
    ).toEqual([{ description: "base issue only" }])
    // Each cache row is keyed by (kind, id): one id holds two states.
    const sharedRows = await f.db
      .select({
        baseMarkdownHash: collabDocument.baseMarkdownHash,
        targetType: collabDocument.targetType,
      })
      .from(collabDocument)
      .where(eq(collabDocument.targetId, f.issueId))
    expect(sharedRows.map((row) => row.targetType).sort()).toEqual([
      "issue",
      "project",
    ])
    expect(new Set(sharedRows.map((row) => row.baseMarkdownHash)).size).toBe(2)

    // A third kind cannot borrow that id: no initiative of that id exists.
    const rejected = failedProvider(cookie, `initiative:${f.issueId}`)
    await expect(waitForReason(rejected.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(rejected)
    destroyProvider(issueClient)
    destroyProvider(projectClient)
  }, 40_000)

  test("a revoked member closes the room and lends its edit to no one", async () => {
    const f = await fixture()
    active.add(f)
    const projectId = await newProject(f.db, f.owner.actor)
    const name = `project:${projectId}`
    const memberCookie = await login(f.auth, f.member.actor.email)
    let memberCloseReason = ""
    const ownerClient = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    const memberClient = provider({
      cookie: memberCookie,
      name,
      onClose: ({ event }) => {
        memberCloseReason = event.reason
      },
    })
    await waitSynced(ownerClient.client)
    await waitSynced(memberClient.client)
    appendText(memberClient.document, " member edit")
    appendText(ownerClient.document, " owner edit")
    await removeMember(f.db, { actor: f.owner.actor, userId: f.member.userId })
    await waitFor(
      () => memberCloseReason,
      (value) => value.length > 0,
      20_000,
    )
    expect(memberCloseReason).toBe("collab.forbidden")
    const refused = failedProvider(memberCookie, name)
    await expect(waitForReason(refused.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(refused)
    destroyProvider(memberClient)
    destroyProvider(ownerClient)
    // The session's trail holds the owner alone: the revoked member's edit is
    // dropped at finalization, never charged to another visitor.
    await waitFor(
      () => trail(f.db, "project.updated", projectId),
      (rows) => rows.length > 0,
      20_000,
    )
    const rows = await trail(f.db, "project.updated", projectId)
    expect(rows.map((row) => row.actorUserId)).toEqual([f.owner.userId])
    expect(await pendingContributors(f.db, "project", projectId)).toEqual([])
  }, 40_000)

  test("an archived project closes the room, writes nothing and opens read-only", async () => {
    const f = await fixture({ storeDebounceMs: 8000 })
    active.add(f)
    const projectId = await newProject(f.db, f.owner.actor)
    const cookie = await login(f.auth, f.owner.actor.email)
    let closeReason = ""
    const client = provider({
      cookie,
      name: `project:${projectId}`,
      onClose: ({ event }) => {
        closeReason = event.reason
      },
    })
    await waitSynced(client.client)
    appendText(client.document, " archived edit")
    await f.db
      .update(projectTable)
      .set({ archivedAt: NOW })
      .where(eq(projectTable.id, projectId))
    // The room closes on the next access check (the store's own guard is the
    // second door, and it is the domain command that answers there).
    await waitFor(
      () => closeReason,
      (value) => value.length > 0,
      20_000,
    )
    expect(closeReason).toBe("collab.closed")
    expect(await projectDescription(f.db, projectId)).toBe("base")
    expect(await trail(f.db, "project.updated", projectId)).toEqual([])
    destroyProvider(client)

    // An archived project opens read-only, as the domain already answers.
    const readonly = provider({ cookie, name: `project:${projectId}` })
    await waitSynced(readonly.client)
    expect(readonly.client.authorizedScope).toBe("readonly")
    destroyProvider(readonly)
  }, 40_000)

  test.each([
    { key: "errors.initiative.descriptionTooLong", type: "initiative" },
    { key: "errors.project.descriptionTooLong", type: "project" },
  ] as const)(
    "an over-long $type description asks for a correction and keeps the room",
    async ({ key, type }) => {
      const f = await fixture()
      active.add(f)
      const target =
        type === "project"
          ? await newProject(f.db, f.owner.actor)
          : (
              await createInitiative(f.db, {
                actor: f.owner.actor,
                description: "base",
                name: "Collaborative initiative",
                now: NOW,
              })
            ).id
      const read =
        type === "project"
          ? () => projectDescription(f.db, target)
          : () => initiativeDescription(f.db, target)
      let payload = ""
      const client = provider({
        cookie: await login(f.auth, f.owner.actor.email),
        name: `${type}:${target}`,
        onStateless: ({ payload: value }) => {
          payload = value
        },
      })
      await waitSynced(client.client)
      const paragraph = client.document.getXmlFragment("default").get(0)
      if (!(paragraph instanceof Y.XmlElement))
        throw new Error("Fixture paragraph missing")
      paragraph.insert(paragraph.length, [new Y.XmlText("x".repeat(20_001))])
      await waitFor(
        () => payload,
        (value) => value.length > 0,
        20_000,
      )
      // The client sees the target's own key at the target's own limit and the
      // column stays as it was; the room is not closed, so a correction lands.
      expect(JSON.parse(payload)).toEqual({ key, type: "error" })
      expect(await read()).toBe("base")
      paragraph.delete(0, paragraph.length)
      paragraph.insert(0, [new Y.XmlText("corrected")])
      await waitFor(
        () => read(),
        (value) => value === "corrected",
        20_000,
      )
      destroyProvider(client)
    },
  )

  test("a project written outside the room reaches it and the room writes from there", async () => {
    // The revalidation round is pushed past the test window, so the external
    // poll is the only path that can carry the outside write into the room.
    const f = await fixture({ externalPollMs: 200, revalidateMs: 45_000 })
    active.add(f)
    const projectId = await newProject(f.db, f.owner.actor)
    const client = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `project:${projectId}`,
    })
    await waitSynced(client.client)
    // The room's first store lands first: with a clean room and nothing to
    // write, the checkpoint's stale-conflict path has no turn to take, so the
    // external poll is the only carrier left for the write below.
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, projectId),
        }),
      (row) => row !== undefined,
      20_000,
    )
    await updateProject(f.db, {
      actor: f.owner.actor,
      description: "external base",
      projectId,
    })
    await waitFor(
      () => xmlText(client.document),
      (value) => value.includes("external base"),
      20_000,
    )
    // The hub does not rewrite what the other path wrote.
    expect(await projectDescription(f.db, projectId)).toBe("external base")
    appendText(client.document, " room edit")
    await waitFor(
      () => projectDescription(f.db, projectId),
      (value) => value.includes("external base") && value.includes("room edit"),
      20_000,
    )
    expect(client.client.isAuthenticated).toBe(true)
    destroyProvider(client)
  }, 40_000)

  test("a domain write that races the room's checkpoint preserves both texts", async () => {
    // The poll cannot run first here: this is the checkpoint's own door, the
    // compare-and-swap that makes the room lose its write and reconcile, which
    // is what preserves an edit made while the domain wrote (MCP included).
    const f = await fixture({ externalPollMs: 60_000 })
    active.add(f)
    const projectId = await newProject(f.db, f.owner.actor)
    const client = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `project:${projectId}`,
    })
    await waitSynced(client.client)
    appendText(client.document, " room edit")
    await updateProject(f.db, {
      actor: f.owner.actor,
      description: "external base",
      projectId,
    })
    await waitFor(
      () => projectDescription(f.db, projectId),
      (value) => value.includes("external base") && value.includes("room edit"),
      20_000,
    )
    expect(client.client.isAuthenticated).toBe(true)
    destroyProvider(client)
  }, 40_000)

  test("the startup sweep finalizes the pending sessions of every workspace", async () => {
    const f = await fixture()
    active.add(f)
    const mine = await newProject(f.db, f.owner.actor)
    const outsider = await seedOwner(f.db, { email: "outsider@cinzel.local" })
    const theirs = await createProject(f.db, {
      actor: outsider.actor,
      description: "base",
      name: "Other workspace project",
      now: NOW,
    })
    // Three rooms that ended without a finalize, in two workspaces: the sweep
    // has to reach the description targets and the issues of both of them.
    const sessions: [WorkspaceActor, { id: string; type: "project" }][] = [
      [f.owner.actor, { id: mine, type: "project" }],
      [outsider.actor, { id: theirs.id, type: "project" }],
    ]
    for (const [actor, target] of sessions)
      await checkpointDescriptionCollab(f.db, actor, {
        contributorUserIds: [actor.userId],
        description: "swept content",
        generation: "swept-generation",
        observedDescription: "base",
        state: Buffer.from([1, 2, 3]),
        target,
      })
    await checkpointIssueCollab(f.db, f.owner.actor, {
      contributorUserIds: [f.owner.userId],
      description: "swept issue",
      generation: "swept-generation",
      issueId: f.issueId,
      mentionInserters: {},
      observedDescription: "base",
      state: Buffer.from([1, 2, 3]),
    })
    expect(
      (await listPendingDescriptionCollab(f.db)).sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    ).toEqual(
      [
        { id: mine, type: "project" },
        { id: theirs.id, type: "project" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    )

    await sweepPendingCollab(f.db)

    expect(await listPendingDescriptionCollab(f.db)).toEqual([])
    expect(
      (await trail(f.db, "project.updated", mine)).map(
        (row) => row.actorUserId,
      ),
    ).toEqual([f.owner.userId])
    expect(
      (await trail(f.db, "project.updated", theirs.id)).map(
        (row) => row.actorUserId,
      ),
    ).toEqual([outsider.userId])
    // Each event stays in its own workspace, and the issue's own trail is
    // finalized by the same sweep.
    expect(
      await f.db
        .select({ workspaceId: activityEvent.workspaceId })
        .from(activityEvent)
        .where(
          and(
            eq(activityEvent.type, "project.updated"),
            eq(activityEvent.targetId, theirs.id),
          ),
        ),
    ).toEqual([{ workspaceId: outsider.workspaceId }])
    expect(
      (await trail(f.db, "issue.description_changed", f.issueId)).map(
        (row) => row.type,
      ),
    ).toEqual(["issue.description_changed"])
  }, 40_000)
})
