// Real-hub tests for the collaborative document rooms (ADR 0006 S4): the
// `artifact:<id>` rooms the hub carries in the raw Markdown format. hub.test.ts
// holds the issue session and hub-description.test.ts the two description
// rooms; this file holds what only the document format exercises: the raw
// seed, the verbatim checkpoint with its stored receipt, the ADR version
// cadence (no version per pause while the session is open, one at the last
// exit), the external-write merge over the raw codec, and the raw guards.
import { and, eq } from "drizzle-orm"
import { describe, expect, test, vi } from "vitest"
import { updateArtifact } from "@/server/commands/artifact"
import {
  checkpointArtifactCollab,
  finalizeArtifactCollab,
} from "@/server/commands/collab-artifact"
import { contentHash } from "@/server/content-hash"
import {
  activityEvent,
  artifact as artifactTable,
  artifactVersion,
  collabDocument,
  issue as issueTable,
} from "@/server/db/schema"
import { type CollabLog, sweepPendingCollab } from "./hub"
import {
  active,
  appendText,
  destroyProvider,
  type Fixture,
  failedProvider,
  fixture,
  login,
  type ProviderHandle,
  provider,
  waitFor,
  waitForReason,
  waitSynced,
  xmlText,
} from "./hub-fixtures.test-utils"
import * as markdownText from "./markdown-text"

type Db = Fixture["db"]
const NOW = new Date()
const ROOM = (f: Fixture) => `artifact:${f.artifactId}`

async function artifactBody(db: Db, id: string): Promise<string> {
  const rows = await db
    .select({ bodyMarkdown: artifactTable.bodyMarkdown })
    .from(artifactTable)
    .where(eq(artifactTable.id, id))
  return rows[0]?.bodyMarkdown ?? ""
}

async function issueDescription(db: Db, id: string): Promise<string> {
  const rows = await db
    .select({ description: issueTable.description })
    .from(issueTable)
    .where(eq(issueTable.id, id))
  return rows[0]?.description ?? ""
}

async function versionCount(db: Db, id: string): Promise<number> {
  return (
    await db
      .select({ id: artifactVersion.id })
      .from(artifactVersion)
      .where(eq(artifactVersion.artifactId, id))
  ).length
}

async function updatedEvents(db: Db, id: string): Promise<number> {
  return (
    await db
      .select({ id: activityEvent.id })
      .from(activityEvent)
      .where(
        and(
          eq(activityEvent.type, "artifact.updated"),
          eq(activityEvent.targetId, id),
        ),
      )
  ).length
}

/** The humans whose effects the cache still holds for one artifact. */
async function pendingContributors(
  db: Db,
  targetId: string,
): Promise<string[]> {
  const row = await db.query.collabDocument.findFirst({
    where: and(
      eq(collabDocument.targetType, "artifact"),
      eq(collabDocument.targetId, targetId),
    ),
  })
  const parsed = JSON.parse(row?.pending ?? '{"contributors":[]}') as {
    contributors: string[]
  }
  return parsed.contributors
}

function typeMarkdown(handle: ProviderHandle, text: string): void {
  const markdown = handle.document.getText("markdown")
  markdown.insert(markdown.length, text)
}

function liveMarkdown(handle: ProviderHandle): string {
  return handle.document.getText("markdown").toString()
}

async function currentVersion(db: Db, id: string): Promise<number> {
  const row = await db.query.artifact.findFirst({
    where: eq(artifactTable.id, id),
  })
  if (!row) throw new Error("artifact row missing")
  return row.currentVersion
}

describe("artifact rooms on the real hub", () => {
  test("opens from the canonical body without writing, and checkpoints silently", async () => {
    const f = await fixture({ storeDebounceMs: 50 })
    active.add(f)
    const before = await versionCount(f.db, f.artifactId)
    const cookie = await login(f.auth, f.owner.actor.email)
    const stateless: unknown[] = []
    const client = provider({
      cookie,
      name: ROOM(f),
      onStateless: ({ payload }) => {
        stateless.push(JSON.parse(payload))
      },
    })
    await waitSynced(client.client)
    expect(liveMarkdown(client)).toBe("base body")
    typeMarkdown(client, " edited")
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "base body edited",
    )
    // The receipt names the body it stored by hash and carries no text.
    const stored = stateless
      .filter((message) => (message as { type?: string }).type === "stored")
      .at(-1)
    expect(stored).toEqual({
      bodyHash: await contentHash("base body edited"),
      type: "stored",
    })
    // An intermediate checkpoint is silent: no history, no activity event.
    expect(await versionCount(f.db, f.artifactId)).toBe(before)
    expect(await updatedEvents(f.db, f.artifactId)).toBe(0)
    destroyProvider(client)
  }, 30_000)

  test("two sessions share the room and the checkpoint keeps both edits", async () => {
    const f = await fixture({ storeDebounceMs: 50 })
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)
    const memberCookie = await login(f.auth, f.member.email)
    const owner = provider({ cookie: ownerCookie, name: ROOM(f) })
    await waitSynced(owner.client)
    const member = provider({ cookie: memberCookie, name: ROOM(f) })
    await waitSynced(member.client)
    typeMarkdown(owner, " A")
    typeMarkdown(member, " B")
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body.includes("A") && body.includes("B"),
    )
    expect(liveMarkdown(owner).includes("A")).toBe(true)
    expect(liveMarkdown(member).includes("B")).toBe(true)
    expect(await pendingContributors(f.db, f.artifactId)).toEqual(
      expect.arrayContaining([f.owner.userId, f.member.userId]),
    )
    destroyProvider(owner)
    destroyProvider(member)
  }, 30_000)

  test("an idle pause with open sessions checkpoints without finalizing", async () => {
    const f = await fixture({ idleFinalizeMs: 300, storeDebounceMs: 50 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let closed = ""
    const client = provider({
      cookie,
      name: ROOM(f),
      onClose: ({ event }) => {
        closed = event.reason ?? "(none)"
      },
    })
    await waitSynced(client.client)
    const before = await versionCount(f.db, f.artifactId)
    typeMarkdown(client, " typed")
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "base body typed",
    )
    // The description session would finalize (and version) at idle; a
    // document session keeps its people: past the idle time the room is
    // still open, the session is still pending, and no history was recorded.
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(closed).toBe("")
    expect(client.client.synced).toBe(true)
    expect(await versionCount(f.db, f.artifactId)).toBe(before)
    expect(await updatedEvents(f.db, f.artifactId)).toBe(0)
    expect(await pendingContributors(f.db, f.artifactId)).toContain(
      f.owner.userId,
    )
    destroyProvider(client)
  }, 30_000)

  test("the last exit checkpoints and versions exactly once", async () => {
    const f = await fixture({ invalidRoomTtlMs: 300, storeDebounceMs: 50 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: ROOM(f) })
    await waitSynced(client.client)
    const before = await versionCount(f.db, f.artifactId)
    typeMarkdown(client, " session work")
    destroyProvider(client)
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "base body session work",
    )
    await waitFor(
      () => updatedEvents(f.db, f.artifactId),
      (count) => count === 1,
    )
    expect(await versionCount(f.db, f.artifactId)).toBe(before + 1)
    // The session's effects are consumed once: sweeping again, or finalizing
    // again, records nothing more.
    await sweepPendingCollab(f.db)
    await expect(
      finalizeArtifactCollab(f.db, { artifactId: f.artifactId }),
    ).resolves.toMatchObject({ events: 0, version: null })
    expect(await versionCount(f.db, f.artifactId)).toBe(before + 1)
    expect(await updatedEvents(f.db, f.artifactId)).toBe(1)
    expect(await pendingContributors(f.db, f.artifactId)).toEqual([])
  }, 30_000)

  test("a sweep finalizes a document session a restart left behind", async () => {
    const f = await fixture()
    active.add(f)
    const before = await versionCount(f.db, f.artifactId)
    await checkpointArtifactCollab(f.db, f.owner.actor, {
      artifactId: f.artifactId,
      bodyMarkdown: "base body",
      contributorUserIds: [f.owner.userId],
      generation: "generation-1",
      observedBodyMarkdown: "base body",
      state: Buffer.from([1, 2]),
      now: NOW,
    })
    // A pending session whose body the current version already records sweeps
    // to nothing: no version, no event, but the session is consumed.
    await sweepPendingCollab(f.db)
    expect(await pendingContributors(f.db, f.artifactId)).toEqual([])
    expect(await versionCount(f.db, f.artifactId)).toBe(before)
    // A session that did change the body versions once at the sweep.
    await checkpointArtifactCollab(f.db, f.owner.actor, {
      artifactId: f.artifactId,
      bodyMarkdown: "recovered body",
      contributorUserIds: [f.owner.userId],
      generation: "generation-1",
      observedBodyMarkdown: "base body",
      state: Buffer.from([1, 2]),
      now: NOW,
    })
    await sweepPendingCollab(f.db)
    expect(await versionCount(f.db, f.artifactId)).toBe(before + 1)
    expect(await updatedEvents(f.db, f.artifactId)).toBe(1)
  }, 30_000)

  test("external writes merge once each, keeping the live edits", async () => {
    // The store debounce stays wide: the checkpoint that follows each merge
    // is the one the poll triggers, and no unscheduled store may pre-empt
    // the first merge.
    const f = await fixture({ externalPollMs: 100, storeDebounceMs: 10_000 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: ROOM(f) })
    await waitSynced(client.client)
    // A local edit the room has not checkpointed yet, and an external write
    // over the body the room holds: the merge applies the external delta and
    // the local edit survives.
    typeMarkdown(client, " local")
    await updateArtifact(f.db, f.owner.actor, {
      artifactId: f.artifactId,
      bodyMarkdown: "external base",
      expectedVersion: await currentVersion(f.db, f.artifactId),
    })
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "external base local",
    )
    expect(liveMarkdown(client)).toBe("external base local")
    // A second external write merges against the reconciled baseline. The
    // write appends to the body the first merge produced; had the hub not
    // advanced the baseline, its delta would re-add " local" onto the live
    // text that already holds it.
    await updateArtifact(f.db, f.owner.actor, {
      artifactId: f.artifactId,
      bodyMarkdown: "external base local EDITOR",
      expectedBodyMarkdownHash: await contentHash("external base local"),
      expectedVersion: await currentVersion(f.db, f.artifactId),
    })
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "external base local EDITOR",
    )
    const body = await artifactBody(f.db, f.artifactId)
    expect(body.match(/local/g)).toHaveLength(1)
    destroyProvider(client)
  }, 30_000)

  test("a second external write uses the reconciled base before a checkpoint", async () => {
    const f = await fixture({
      externalPollMs: 100,
      idleFinalizeMs: 60_000,
      storeDebounceMs: 60_000,
      storeMaxDebounceMs: 60_000,
    })
    active.add(f)
    const saveBody = async (bodyMarkdown: string) => {
      await updateArtifact(f.db, f.owner.actor, {
        artifactId: f.artifactId,
        bodyMarkdown,
        expectedVersion: await currentVersion(f.db, f.artifactId),
      })
    }
    const original = "first line\n\ncenter\n\nlast line"
    const firstWrite = "FIRST line\n\ncenter\n\nlast line"
    const lastWrite = "FIRST line\n\ncenter\n\nLAST line"
    await saveBody(original)
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: ROOM(f) })
    await waitSynced(client.client)
    // Keep the first merge from being masked by an intervening checkpoint.
    const projection = vi
      .spyOn(markdownText, "rawTextStateToMarkdown")
      .mockImplementation(() => {
        throw new Error("synthetic checkpoint failure between external writes")
      })
    try {
      expect(liveMarkdown(client)).toBe(original)
      const centerEnd = original.indexOf("center") + "center".length
      client.document.getText("markdown").insert(centerEnd, " LOCAL")
      await saveBody(firstWrite)
      await waitFor(
        () => liveMarkdown(client),
        (body) => body === "FIRST line\n\ncenter LOCAL\n\nlast line",
      )
      // The normal write sees the first external body and no local draft yet.
      expect(await artifactBody(f.db, f.artifactId)).toBe(firstWrite)
      await saveBody(lastWrite)
      await waitFor(
        () => liveMarkdown(client),
        (body) => body.includes("LAST line"),
      )
      expect(liveMarkdown(client)).toBe(
        "FIRST line\n\ncenter LOCAL\n\nLAST line",
      )
    } finally {
      projection.mockRestore()
      destroyProvider(client)
    }
  }, 30_000)

  test("a stored receipt after a failed checkpoint names the body that landed", async () => {
    const f = await fixture({ storeDebounceMs: 50 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const stateless: unknown[] = []
    const client = provider({
      cookie,
      name: ROOM(f),
      onStateless: ({ payload }) => {
        stateless.push(JSON.parse(payload))
      },
    })
    await waitSynced(client.client)
    // The seed lineage is persisted on load; wait for it so the injected
    // failure lands on the first edit's checkpoint, not on the seed.
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: and(
            eq(collabDocument.targetType, "artifact"),
            eq(collabDocument.targetId, f.artifactId),
          ),
        }),
      (row) => row !== undefined,
    )
    const real = markdownText.rawTextStateToMarkdown
    const projection = vi.spyOn(markdownText, "rawTextStateToMarkdown")
    let failNext = true
    projection.mockImplementation((state: Uint8Array) => {
      if (failNext) {
        failNext = false
        throw new Error("synthetic projection failure")
      }
      return real(state)
    })
    try {
      typeMarkdown(client, " v1")
      await waitFor(
        () =>
          stateless.some(
            (message) =>
              (message as { type?: string }).type === "error" &&
              (message as { key?: string }).key === "errors.common.unknown",
          ),
        (seen) => seen,
        10_000,
      )
      projection.mockRestore()
      typeMarkdown(client, " v2")
      // The store that lands carries the receipt of the whole body, so a
      // client that kept typing (or a client hearing another writer's older
      // receipt) can tell its own text from the persisted one: the hash
      // matches the final body, not the failed checkpoint's.
      const finalHash = await contentHash("base body v1 v2")
      await waitFor(
        () =>
          (
            stateless
              .filter(
                (message) => (message as { type?: string }).type === "stored",
              )
              .at(-1) as { bodyHash?: string } | undefined
          )?.bodyHash,
        (hash) => hash === finalHash,
        10_000,
      )
      expect(await artifactBody(f.db, f.artifactId)).toBe("base body v1 v2")
    } finally {
      projection.mockRestore()
      destroyProvider(client)
    }
  }, 30_000)

  test("a stale cache of the wrong format re-seeds from the canonical body", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({ logger: (entry) => entries.push(entry) })
    active.add(f)
    // The rich format's state parked under the artifact's own base hash:
    // right hash, foreign roots — not a state this room may live on.
    const rich = (await import("./content")).markdownToCollabState("other body")
    if (!rich.ok) throw new Error("rich seed failed")
    await f.db.insert(collabDocument).values({
      baseMarkdownHash: await contentHash("base body"),
      generation: "cache-generation",
      pending: '{"contributors":[],"mentions":[]}',
      pendingVersion: 0,
      state: Buffer.from(rich.update),
      targetType: "artifact",
      targetId: f.artifactId,
      updatedAt: NOW,
      workspaceId: f.owner.workspaceId,
    })
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: ROOM(f) })
    await waitSynced(client.client)
    // The room came up on the canonical body, not on the cache's text, and
    // the rejection of the cache is logged by key (never by content).
    expect(liveMarkdown(client)).toBe("base body")
    expect(
      entries.some(
        (entry) =>
          entry.type === "failure" &&
          entry.key === "collab.cacheInvalid" &&
          "target" in entry &&
          entry.target?.type === "artifact",
      ),
    ).toBe(true)
    destroyProvider(client)
  }, 30_000)

  test("hostile raw updates close the writer, back it off, and spare the other rooms", async () => {
    const f = await fixture()
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)
    const memberCookie = await login(f.auth, f.member.email)
    const thirdCookie = await login(f.auth, f.third.email)
    // One case per writer: the refusal backoff is keyed per user and room,
    // so each case gets a fresh writer and the next case does not collide
    // with the previous refusal's backoff window.
    const hostiles: Array<[string, string, (handle: ProviderHandle) => void]> =
      [
        [
          "metadata map write",
          ownerCookie,
          (handle) => {
            handle.document.getMap("cinzel").set("generation", "hijack")
          },
        ],
        [
          "foreign root",
          memberCookie,
          (handle) => {
            handle.document.getArray("foreign").insert(0, ["x"])
          },
        ],
        [
          "text over the domain ceiling",
          thirdCookie,
          (handle) => {
            typeMarkdown(handle, "x".repeat(200_001))
          },
        ],
      ]
    for (const [name, cookie, hostile] of hostiles) {
      let closed = ""
      const client = provider({
        cookie,
        name: ROOM(f),
        onClose: ({ event }) => {
          closed = event.reason ?? "(none)"
        },
      })
      await waitSynced(client.client)
      hostile(client)
      await waitFor(
        () => closed,
        (reason) => reason.length > 0,
        10_000,
      )
      expect({ case: name, reason: closed }).toEqual({
        case: name,
        reason: "collab.forbidden",
      })
      destroyProvider(client)
      // The refusal backs the writer out of this room without a database
      // round trip: the immediate retry is refused at authentication.
      const retry = failedProvider(cookie, ROOM(f))
      const retryReason = await waitForReason(retry.reason)
      expect({ case: name, reason: retryReason }).toEqual({
        case: name,
        reason: "collab.forbidden",
      })
      destroyProvider(retry)
    }
    // The body the refusals never touched, and the rich room beside it, are
    // unaffected: a refusal in one room corrupts no other state.
    expect(await artifactBody(f.db, f.artifactId)).toBe("base body")
    const issueCookie = await login(f.auth, f.member.email)
    const issue = provider({ cookie: issueCookie, name: `issue:${f.issueId}` })
    await waitSynced(issue.client)
    appendText(issue.document, " survives")
    await waitFor(
      () => issueDescription(f.db, f.issueId),
      (description) => description === "base survives",
    )
    destroyProvider(issue)
  }, 30_000)

  test("a trashed document opens read-only", async () => {
    const f = await fixture()
    active.add(f)
    await f.db
      .update(artifactTable)
      .set({ deletedAt: NOW })
      .where(eq(artifactTable.id, f.artifactId))
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: ROOM(f) })
    await waitSynced(client.client)
    const live = f.hub.hocuspocus.documents.get(ROOM(f))
    if (!live) throw new Error("live document missing")
    const connections = live.getConnections()
    expect(connections).toHaveLength(1)
    expect(connections[0]?.readOnly).toBe(true)
    expect(liveMarkdown(client)).toBe("base body")
    destroyProvider(client)
  }, 30_000)

  test("rich-text rooms keep their own codec after the raw rooms exist", async () => {
    // Control (the brief's rich-text control): the issue room still
    // round-trips the rich format and still finalizes its session at idle —
    // the description semantics S2/S3 delivered are untouched by the raw
    // rooms sharing the hub.
    const f = await fixture({ idleFinalizeMs: 300, storeDebounceMs: 50 })
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)
    const artifactClient = provider({ cookie: ownerCookie, name: ROOM(f) })
    await waitSynced(artifactClient.client)
    const issueClient = provider({
      cookie: ownerCookie,
      name: `issue:${f.issueId}`,
    })
    await waitSynced(issueClient.client)
    typeMarkdown(artifactClient, " md")
    appendText(issueClient.document, " rich")
    await waitFor(
      () => artifactBody(f.db, f.artifactId),
      (body) => body === "base body md",
    )
    await waitFor(
      () => issueDescription(f.db, f.issueId),
      (description) => description.includes("rich"),
    )
    const live = f.hub.hocuspocus.documents.get(`issue:${f.issueId}`)
    if (!live) throw new Error("live issue document missing")
    expect(xmlText(live)).toContain("rich")
    await waitFor(
      () =>
        f.db
          .select({ id: activityEvent.id })
          .from(activityEvent)
          .where(
            and(
              eq(activityEvent.type, "issue.description_changed"),
              eq(activityEvent.targetId, f.issueId),
            ),
          ),
      (rows) => rows.length >= 1,
    )
    destroyProvider(artifactClient)
    destroyProvider(issueClient)
  }, 30_000)
})
