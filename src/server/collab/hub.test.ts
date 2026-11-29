import { execFile, execFileSync } from "node:child_process"
import { rmSync } from "node:fs"
import net from "node:net"
import {
  HocuspocusProvider,
  type HocuspocusProviderWebsocket,
} from "@hocuspocus/provider"
import { MessageType, OutgoingMessage } from "@hocuspocus/server"
import { yDocToProsemirrorJSON } from "@tiptap/y-tiptap"
import { eq } from "drizzle-orm"
import * as decoding from "lib0/decoding"
import * as encoding from "lib0/encoding"
import { describe, expect, test, vi } from "vitest"
import { WebSocket } from "ws"
import { Awareness } from "y-protocols/awareness"
import {
  messageYjsSyncStep1,
  messageYjsSyncStep2,
  messageYjsUpdate,
} from "y-protocols/sync"
import * as Y from "yjs"
import { AGENT_API_KEY_CONFIG_ID } from "@/server/auth/api-key-config"
import { createAgent, createAgentApiKey } from "@/server/commands/agent-member"
import * as collabDomain from "@/server/commands/collab-document"
import { checkpointIssueCollab } from "@/server/commands/collab-document"
import {
  archiveIssue,
  createIssue,
  deleteIssue,
  updateIssueContent,
} from "@/server/commands/issue"
import { removeMember } from "@/server/commands/membership"
import { contentHash } from "@/server/content-hash"
import * as schema from "@/server/db/schema"
import {
  account,
  activityEvent,
  collabDocument,
  issue,
  session,
  user,
} from "@/server/db/schema"
import { ConflictError } from "@/server/errors"
import { seedOwner } from "@/server/test/memory-db"
import { wallClockBudget } from "@/server/test/wall-clock"
import * as collabAccess from "./access"
import * as collabContent from "./content"
import { collabStateToMarkdown, markdownToCollabState } from "./content"
import { type CollabLog, shutdownCollabHub, sweepPendingCollab } from "./hub"
import {
  APP_URL,
  active,
  activeProviders,
  appendText,
  authFrame,
  destroyProvider,
  type Fixture,
  failedProvider,
  fixture,
  login,
  PASSWORD,
  PORT,
  type ProviderHandle,
  provider,
  rawCollabSocket,
  socketConfig,
  upgradeStatus,
  waitFine,
  waitFor,
  waitForReason,
  waitSynced,
  xmlText,
} from "./hub-fixtures.test-utils"

// The structural benchmark below counts full-state encodes of the live
// document; the wrapper passes every call through to the real implementation.
vi.mock("yjs", async (importOriginal) => {
  const real = await importOriginal<typeof import("yjs")>()
  return {
    ...real,
    encodeStateAsUpdate: vi.fn(real.encodeStateAsUpdate),
  }
})
// And full fragment conversions (the old per-update validation path).
vi.mock("@tiptap/y-tiptap", async (importOriginal) => {
  const real = await importOriginal<typeof import("@tiptap/y-tiptap")>()
  return {
    ...real,
    yDocToProsemirrorJSON: vi.fn(real.yDocToProsemirrorJSON),
  }
})
// The revalidation-cap test hangs revalidation checks for the users it
// names; every other user keeps the real implementation.
const hungRevalidationUsers = vi.hoisted(() => new Set<string>())
vi.mock("@/server/collab/access", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/collab/access")>()
  return {
    ...real,
    createCollabAccess: (
      options: Parameters<typeof real.createCollabAccess>[0],
    ) => {
      const access = real.createCollabAccess(options)
      return {
        ...access,
        revalidate: (context: Parameters<typeof access.revalidate>[0]) =>
          hungRevalidationUsers.has(context.userId)
            ? new Promise<never>(() => {})
            : access.revalidate(context),
      }
    },
  }
})

describe.sequential("cinzel-collab hub", () => {
  test("two authenticated members converge, persist silently, and finalize authors/mentions on unload", async () => {
    const f = await fixture()
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)
    const memberCookie = await login(f.auth, f.member.email)
    const a = provider({ cookie: ownerCookie, name: `issue:${f.issueId}` })
    const b = provider({ cookie: memberCookie, name: `issue:${f.issueId}` })
    try {
      await Promise.all([waitSynced(a.client), waitSynced(b.client)])
      expect(a.client.authorizedScope).toBe("read-write")
      expect(b.client.authorizedScope).toBe("read-write")
      const before = await f.db
        .select({ id: activityEvent.id })
        .from(activityEvent)
        .where(eq(activityEvent.issueId, f.issueId))
      appendText(a.document, " from A")
      appendText(b.document, " from B")
      const paragraph = b.document.getXmlFragment("default").get(0)
      if (!(paragraph instanceof Y.XmlElement))
        throw new Error("Fixture paragraph missing")
      const mention = new Y.XmlElement("mention")
      mention.setAttribute("id", f.third.userId)
      mention.setAttribute("label", "Third")
      paragraph.insert(paragraph.length, [mention])
      await waitFor(
        () =>
          f.db
            .select({
              description: issue.description,
            })
            .from(issue)
            .where(eq(issue.id, f.issueId)),
        (rows) => rows[0]?.description !== "base",
      )
      const expected = collabStateToMarkdown(Y.encodeStateAsUpdate(a.document))
      expect(collabStateToMarkdown(Y.encodeStateAsUpdate(b.document))).toBe(
        expected,
      )
      expect(expected).toContain("from A")
      expect(expected).toContain("from B")
      expect(expected).toContain(`mention:${f.third.userId}`)
      expect(
        (await f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }))
          ?.description,
      ).toBe(expected)
      expect(
        (
          await f.db
            .select({ id: activityEvent.id })
            .from(activityEvent)
            .where(eq(activityEvent.issueId, f.issueId))
        ).length,
      ).toBe(before.length)
    } finally {
      destroyProvider(a)
      destroyProvider(b)
    }
    await waitFor(
      () =>
        f.db
          .select({ id: activityEvent.id, type: activityEvent.type })
          .from(activityEvent)
          .where(eq(activityEvent.issueId, f.issueId)),
      (rows) =>
        rows.filter((row) => row.type === "issue.description_changed")
          .length === 2,
    )
    const events = await f.db
      .select({
        actorUserId: activityEvent.actorUserId,
        type: activityEvent.type,
      })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, f.issueId))
    expect(
      events
        .filter((event) => event.type === "issue.description_changed")
        .map((event) => event.actorUserId),
    ).toEqual(expect.arrayContaining([f.owner.userId, f.member.userId]))
    expect(events.filter((event) => event.type === "issue.mentioned")).toEqual([
      expect.objectContaining({ actorUserId: f.member.userId }),
    ])
  }, 30_000)

  test("a mention recreated after external removal keeps the recreating author", async () => {
    // The checkpoint's diff against the observed description must not
    // re-attribute a mention to a peer whose edit only touched the node:
    // a label edit carries no attribution, an external removal drops the
    // live count to zero and clears authorship, and the recreation is
    // attributed to its writer alone.
    const f = await fixture({
      revalidateMs: 45_000,
      externalPollMs: 100,
      storeDebounceMs: 60_000,
      storeMaxDebounceMs: 60_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: `base [@Third](mention:${f.third.userId})`,
    })
    const a = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    const b = provider({ cookie: await login(f.auth, f.member.email), name })
    try {
      await Promise.all([waitSynced(a.client), waitSynced(b.client)])
      // A label edit does not insert the mention, but it touches its node.
      const p = a.document.getXmlFragment("default").get(0)
      if (!(p instanceof Y.XmlElement)) throw new Error("paragraph missing")
      const mention = p
        .toArray()
        .find(
          (node) => node instanceof Y.XmlElement && node.nodeName === "mention",
        ) as Y.XmlElement | undefined
      if (!mention) throw new Error("mention missing")
      mention.setAttribute("label", "Renamed")
      await waitFor(
        () => xmlText(b.document),
        (text) => text.includes("Renamed"),
        60_000,
      )
      // A also mentions the owner: A owns that mention until A removes it
      // again, which drops the live count to zero. A self-mention never
      // persists on its own, so the leak is only visible when B reinserts
      // it: a hub that never clears authorship on zero would keep A as its
      // pending author instead of B.
      const aMention = new Y.XmlElement("mention")
      aMention.setAttribute("id", f.owner.userId)
      aMention.setAttribute("label", "Amention")
      p.insert(p.length, [aMention])
      await waitFor(
        () => xmlText(b.document),
        (text) => text.includes("Amention"),
        60_000,
      )
      const aMentionAt = p
        .toArray()
        .findIndex(
          (node) =>
            node instanceof Y.XmlElement &&
            node.getAttribute("label") === "Amention",
        )
      if (aMentionAt < 0) throw new Error("aMention position missing")
      p.delete(aMentionAt, 1)
      await waitFor(
        () => xmlText(b.document),
        (text) => !text.includes("Amention"),
        60_000,
      )
      // An external writer removes it before the delayed checkpoint.
      await updateIssueContent(f.db, {
        actor: f.owner.actor,
        issueId: f.issueId,
        description: "base",
      })
      await waitFor(
        () => xmlText(b.document),
        (text) => !text.includes("<mention"),
        60_000,
      )
      // B recreates it: only B owns the new mention. B also reinserts the
      // mention A had removed: its author is B again, not A.
      const q = b.document.getXmlFragment("default").get(0)
      if (!(q instanceof Y.XmlElement)) throw new Error("paragraph missing")
      const again = new Y.XmlElement("mention")
      again.setAttribute("id", f.third.userId)
      again.setAttribute("label", "Recreated")
      q.insert(q.length, [again])
      const againOwner = new Y.XmlElement("mention")
      againOwner.setAttribute("id", f.owner.userId)
      againOwner.setAttribute("label", "Again")
      q.insert(q.length, [againOwner])
      await waitFor(
        () => xmlText(a.document),
        (text) => text.includes("Recreated") && text.includes("Again"),
        60_000,
      )
      // Force the store now: the Hocuspocus store debounce (widened above)
      // would otherwise run the checkpoint only when the last connection
      // disconnects, past this test's window. `storeDocumentHooks` is the
      // same public path the hub's own `afterLoadDocument` uses; the third
      // argument 0 runs it immediately.
      const liveDoc = f.hub.hocuspocus.documents.get(name)
      if (!liveDoc) throw new Error("missing live document")
      await f.hub.hocuspocus.storeDocumentHooks(
        liveDoc,
        {
          clientsCount: 2,
          document: liveDoc,
          documentName: name,
          instance: f.hub.hocuspocus,
          // The hub's `onStoreDocument` handler only reads `document` and
          // `documentName`; these fields exist to satisfy the payload type.
          lastContext: undefined as never,
          lastTransactionOrigin: undefined,
        },
        true,
      )
      const pending = await waitFor(
        () =>
          f.db.query.collabDocument
            .findFirst({
              where: eq(collabDocument.targetId, f.issueId),
            })
            .then((row) => (row ? JSON.parse(row.pending) : null)),
        (pendingRow) => (pendingRow?.mentions.length ?? 0) > 0,
        60_000,
      )
      expect(pending.mentions).toEqual([
        { by: f.member.userId, userId: f.third.userId },
        { by: f.member.userId, userId: f.owner.userId },
      ])
    } finally {
      destroyProvider(a)
      destroyProvider(b)
    }
  }, 120_000)

  test("a mention deleted with its paragraph and recreated by another member is attributed to the recreator", async () => {
    // Deleting a paragraph marks its children deleted before the hub
    // observes the update: the mention count must still drop to zero, so
    // that B's recreation is a new absent-to-present transition owned by B.
    const f = await fixture({
      revalidateMs: 45_000,
      storeDebounceMs: 60_000,
      storeMaxDebounceMs: 60_000,
    })
    active.add(f)
    const name = `issue:${f.issueId}`
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: "base\n\nsecond",
    })
    const a = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name,
    })
    const b = provider({ cookie: await login(f.auth, f.member.email), name })
    try {
      await Promise.all([waitSynced(a.client), waitSynced(b.client)])
      const second = a.document.getXmlFragment("default").get(1)
      if (!(second instanceof Y.XmlElement))
        throw new Error("paragraph missing")
      const byA = new Y.XmlElement("mention")
      byA.setAttribute("id", f.third.userId)
      byA.setAttribute("label", "ByA")
      second.insert(second.length, [byA])
      await waitFor(
        () => xmlText(b.document),
        (text) => text.includes("ByA"),
        60_000,
      )
      // B deletes the whole paragraph holding A's mention, then mentions
      // the same person in the first paragraph.
      b.document.getXmlFragment("default").delete(1, 1)
      await waitFor(
        () => xmlText(a.document),
        (text) => !text.includes("ByA"),
        60_000,
      )
      const first = b.document.getXmlFragment("default").get(0)
      if (!(first instanceof Y.XmlElement)) throw new Error("paragraph missing")
      const byB = new Y.XmlElement("mention")
      byB.setAttribute("id", f.third.userId)
      byB.setAttribute("label", "ByB")
      first.insert(first.length, [byB])
      await waitFor(
        () => xmlText(a.document),
        (text) => text.includes("ByB"),
        60_000,
      )
      const liveDoc = f.hub.hocuspocus.documents.get(name)
      if (!liveDoc) throw new Error("missing live document")
      await f.hub.hocuspocus.storeDocumentHooks(
        liveDoc,
        {
          clientsCount: 2,
          document: liveDoc,
          documentName: name,
          instance: f.hub.hocuspocus,
          // The hub's `onStoreDocument` handler only reads `document` and
          // `documentName`; these fields exist to satisfy the payload type.
          lastContext: undefined as never,
          lastTransactionOrigin: undefined,
        },
        true,
      )
      const pending = await waitFor(
        () =>
          f.db.query.collabDocument
            .findFirst({
              where: eq(collabDocument.targetId, f.issueId),
            })
            .then((row) => (row ? JSON.parse(row.pending) : null)),
        (pendingRow) => (pendingRow?.mentions.length ?? 0) > 0,
        60_000,
      )
      expect(pending.mentions).toEqual([
        { by: f.member.userId, userId: f.third.userId },
      ])
    } finally {
      destroyProvider(a)
      destroyProvider(b)
    }
  }, 120_000)

  test("sync step 1 and read-only peers bypass malformed update validation immediately", async () => {
    // The guard keeps a malformed payload out of the shadow: step 1 carries
    // only the state vector, and a read-only peer sends no updates. Both
    // must resolve without touching the document or the shadow.
    const f = await fixture({ revalidateMs: 45_000 })
    active.add(f)
    const hook = f.hub.hocuspocus.configuration.beforeSync
    if (!hook) throw new Error("missing beforeSync hook")
    const started = performance.now()
    await expect(
      hook({
        // The sync budget reads the user before the guard: both stubs
        // carry one, so the guard alone decides the outcome.
        connection: { readOnly: false, context: { userId: "guard-user" } },
        document: {},
        type: 0,
        payload: new Uint8Array([255]),
      } as never),
    ).resolves.toBeUndefined()
    await expect(
      hook({
        connection: { readOnly: true, context: { userId: "guard-user" } },
        document: {},
        type: 2,
        payload: new Uint8Array([255]),
      } as never),
    ).resolves.toBeUndefined()
    expect(performance.now() - started).toBeLessThan(wallClockBudget(1_000))
  }, 20_000)

  test("opening and synchronization do not write an unchanged issue", async () => {
    const f = await fixture()
    active.add(f)
    const before = await f.db
      .select({ description: issue.description, updatedAt: issue.updatedAt })
      .from(issue)
      .where(eq(issue.id, f.issueId))
    const eventsBefore = await f.db
      .select()
      .from(activityEvent)
      .where(eq(activityEvent.issueId, f.issueId))
    const cookie = await login(f.auth, f.owner.actor.email)
    const opened = provider({ cookie: cookie, name: `issue:${f.issueId}` })
    await waitSynced(opened.client)
    expect(opened.client.authorizedScope).toBe("read-write")
    await new Promise((resolve) => setTimeout(resolve, 2300))
    destroyProvider(opened)
    expect(
      await f.db
        .select({ description: issue.description, updatedAt: issue.updatedAt })
        .from(issue)
        .where(eq(issue.id, f.issueId)),
    ).toEqual(before)
    expect(
      await f.db
        .select()
        .from(activityEvent)
        .where(eq(activityEvent.issueId, f.issueId)),
    ).toEqual(eventsBefore)
  }, 30_000)

  test("refuses untrusted origins, missing sessions, agents, outsiders, bans and bad names", async () => {
    const f = await fixture()
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)

    expect(await upgradeStatus(ownerCookie, {})).toBe(403)
    expect(
      await upgradeStatus(ownerCookie, { Origin: "https://evil.example" }),
    ).toBe(403)
    expect(await upgradeStatus("", { Origin: APP_URL })).toBe(401)

    const agent = await createAgent(f.db, {
      actor: f.owner.actor,
      name: "Collab Agent",
    })
    const agentKey = await createAgentApiKey(f.db, f.auth, {
      actor: f.owner.actor,
      agentId: agent.id,
      expiresInDays: 1,
      name: "Collab agent key",
      scopes: ["issues:read"],
    })
    expect(
      (
        await f.auth.api.verifyApiKey({
          body: { configId: AGENT_API_KEY_CONFIG_ID, key: agentKey.key },
        })
      ).valid,
    ).toBe(true)

    expect(
      await upgradeStatus("", {
        Origin: APP_URL,
        Authorization: `Bearer ${agentKey.key}`,
      }),
    ).toBe(401)
    expect(
      await upgradeStatus("", { Origin: APP_URL, "x-api-key": agentKey.key }),
    ).toBe(401)

    socketConfig.apiKey = ""
    const malformed = failedProvider(ownerCookie, "issue:")
    await expect(waitForReason(malformed.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(malformed)

    const missing = failedProvider(ownerCookie, "issue:does-not-exist")
    await expect(waitForReason(missing.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(missing)

    const outsider = await seedOwner(f.db, {
      email: `outsider-${Date.now()}@cinzel.local`,
    })
    const context = await f.auth.$context
    const hashed = await context.password.hash(PASSWORD)
    const now = new Date()
    await f.db.insert(account).values({
      accountId: outsider.userId,
      createdAt: now,
      id: `${outsider.userId}-account`,
      password: hashed,
      providerId: "credential",
      updatedAt: now,
      userId: outsider.userId,
    })
    const outsiderCookie = await login(f.auth, outsider.actor.email)
    const crossWorkspace = failedProvider(outsiderCookie, `issue:${f.issueId}`)
    await expect(waitForReason(crossWorkspace.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(crossWorkspace)

    const memberCookie = await login(f.auth, f.member.email)
    await f.db
      .update(user)
      .set({ banned: true })
      .where(eq(user.id, f.member.userId))
    expect(await upgradeStatus(memberCookie, { Origin: APP_URL })).toBe(401)
  }, 30_000)

  test("rejects an unrepresentable description without changing it", async () => {
    const f = await fixture()
    active.add(f)
    await f.db
      .update(issue)
      .set({ description: "```\na\n\n" })
      .where(eq(issue.id, f.issueId))
    const bad = { id: f.issueId }
    const before = await f.db
      .select({ description: issue.description, updatedAt: issue.updatedAt })
      .from(issue)
      .where(eq(issue.id, bad.id))
    const cookie = await login(f.auth, f.owner.actor.email)
    const rejected = failedProvider(cookie, `issue:${bad.id}`)
    await expect(waitForReason(rejected.reason)).resolves.toBe(
      "collab.unsupported",
    )
    destroyProvider(rejected)
    expect(
      await f.db
        .select({ description: issue.description, updatedAt: issue.updatedAt })
        .from(issue)
        .where(eq(issue.id, bad.id)),
    ).toEqual(before)
    expect(markdownToCollabState("```\na\n\n").ok).toBe(false)
  }, 30_000)

  test("trash and archive are read-only and revalidation closes removed or revoked sessions", async () => {
    const f = await fixture()
    active.add(f)
    const memberCookie = await login(f.auth, f.member.email)
    await archiveIssue(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
    })
    const archivedBefore = await f.db
      .select({ description: issue.description, updatedAt: issue.updatedAt })
      .from(issue)
      .where(eq(issue.id, f.issueId))
    const archived = provider({
      cookie: memberCookie,
      name: `issue:${f.issueId}`,
    })
    await waitSynced(archived.client)
    expect(archived.client.isAuthenticated).toBe(true)
    expect(archived.client.authorizedScope).toBe("readonly")
    appendText(archived.document, "client edit")
    await new Promise((resolve) => setTimeout(resolve, 2300))
    expect(
      await f.db
        .select({ description: issue.description, updatedAt: issue.updatedAt })
        .from(issue)
        .where(eq(issue.id, f.issueId)),
    ).toEqual(archivedBefore)
    destroyProvider(archived)

    const trashed = await createIssue(f.db, {
      actor: f.owner.actor,
      teamId: f.owner.teamId,
      title: "Trashed collaborative issue",
      description: "trash base",
      now: new Date(),
    })
    await deleteIssue(f.db, { actor: f.owner.actor, issueId: trashed.id })
    const trashedBefore = await f.db
      .select({ description: issue.description, updatedAt: issue.updatedAt })
      .from(issue)
      .where(eq(issue.id, trashed.id))
    const trashedClient = provider({
      cookie: memberCookie,
      name: `issue:${trashed.id}`,
    })
    await waitSynced(trashedClient.client)
    expect(trashedClient.client.isAuthenticated).toBe(true)
    expect(trashedClient.client.authorizedScope).toBe("readonly")
    appendText(trashedClient.document, "client edit")
    await new Promise((resolve) => setTimeout(resolve, 2300))
    expect(
      await f.db
        .select({ description: issue.description, updatedAt: issue.updatedAt })
        .from(issue)
        .where(eq(issue.id, trashed.id)),
    ).toEqual(trashedBefore)
    destroyProvider(trashedClient)

    const live = await createIssue(f.db, {
      actor: f.owner.actor,
      teamId: f.owner.teamId,
      title: "Live collaborative issue",
      description: "live base",
      now: new Date(),
    })
    let removedCloseReason = ""
    const removed = provider({
      cookie: memberCookie,
      name: `issue:${live.id}`,
      document: new Y.Doc(),
      onAuthenticationFailed: () => {},
      onClose: ({ event }) => {
        removedCloseReason = event.reason
      },
    })
    await waitSynced(removed.client)
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, live.id),
        }),
      (value) => value !== undefined,
    )
    await removeMember(f.db, {
      actor: f.owner.actor,
      userId: f.member.userId,
    })
    await waitFor(
      () => removed.client.isAuthenticated,
      (value) => value === false,
    )
    await waitFor(
      () => removedCloseReason,
      (value) => value.length > 0,
    )
    expect(removedCloseReason).toBe("collab.forbidden")
    destroyProvider(removed)
    const rejected = failedProvider(memberCookie, `issue:${live.id}`)
    await expect(waitForReason(rejected.reason)).resolves.toBe(
      "collab.forbidden",
    )
    destroyProvider(rejected)

    const ownerCookie = await login(f.auth, f.owner.actor.email)
    let ownerCloseReason = ""
    const ownerLive = provider({
      cookie: ownerCookie,
      name: `issue:${live.id}`,
      document: new Y.Doc(),
      onAuthenticationFailed: () => {},
      onClose: ({ event }) => {
        ownerCloseReason = event.reason
      },
    })
    await waitSynced(ownerLive.client)
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, live.id),
        }),
      (value) => value !== undefined,
    )
    const ownerSessions = await f.db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, f.owner.userId))
    await f.db.delete(session).where(eq(session.userId, f.owner.userId))
    expect(ownerSessions.length).toBeGreaterThan(0)
    await waitFor(
      () => ownerLive.client.isAuthenticated,
      (value) => value === false,
    )
    await waitFor(
      () => ownerCloseReason,
      (value) => value.length > 0,
    )
    expect(ownerCloseReason).toBe("collab.forbidden")
    destroyProvider(ownerLive)
    expect(await upgradeStatus(ownerCookie, { Origin: APP_URL })).toBe(401)
  }, 30_000)

  test("trashing an open issue closes its connection and reconnects read-only", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let reason = ""
    const live = provider({
      cookie,
      name: `issue:${f.issueId}`,
      onClose: ({ event }) => {
        reason = event.reason
      },
    })
    await waitSynced(live.client)
    await deleteIssue(f.db, { actor: f.owner.actor, issueId: f.issueId })
    await waitFor(
      () => reason,
      (value) => value.length > 0,
    )
    expect(reason).toBe("collab.closed")
    expect(live.client.isAuthenticated).toBe(false)
    destroyProvider(live)
    const readonly = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(readonly.client)
    expect(readonly.client.authorizedScope).toBe("readonly")
    destroyProvider(readonly)
  }, 30_000)

  test("external issue write invalidates the live cache and stale Y.Doc reconnect does not duplicate", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const first = provider({ cookie: cookie, name: `issue:${f.issueId}` })
    await waitSynced(first.client)
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: "external",
      title: undefined,
    })
    await waitFor(
      () => xmlText(first.document),
      (value) => value.includes("external"),
    )
    expect(
      await f.db
        .select({ description: issue.description })
        .from(issue)
        .where(eq(issue.id, f.issueId)),
    ).toEqual([{ description: "external" }])
    const originalGeneration = first.document.getMap("cinzel").get("generation")
    const originalMarkdown = collabStateToMarkdown(
      Y.encodeStateAsUpdate(first.document),
    )
    first.client.destroy()
    first.socket.destroy()
    activeProviders.delete(first)
    await waitFor(
      () => f.hub.hocuspocus.getDocumentsCount(),
      (count) => count === 0,
    )
    const cached = await f.db.query.collabDocument.findFirst({
      where: eq(collabDocument.targetId, f.issueId),
    })
    expect(JSON.parse(cached?.pending ?? "null")).toEqual({
      contributors: [],
      mentions: [],
    })
    const second = provider({
      cookie,
      name: `issue:${f.issueId}`,
      document: first.document,
    })
    await waitSynced(second.client)
    expect(second.document.getMap("cinzel").get("generation")).toBe(
      originalGeneration,
    )
    expect(collabStateToMarkdown(Y.encodeStateAsUpdate(second.document))).toBe(
      originalMarkdown,
    )
    expect(originalMarkdown).toBe("external")
    destroyProvider(second)
  }, 30_000)

  test("idle finalization emits the pending author without unloading the room", async () => {
    const f = await fixture({ idleFinalizeMs: 1000 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie: cookie, name: `issue:${f.issueId}` })
    await waitSynced(client.client)
    appendText(client.document, " idle")
    await waitFor(
      () =>
        f.db
          .select({
            type: activityEvent.type,
            actorUserId: activityEvent.actorUserId,
          })
          .from(activityEvent)
          .where(eq(activityEvent.issueId, f.issueId)),
      (events) =>
        events.some((event) => event.type === "issue.description_changed"),
      10_000,
    )
    expect(client.client.isAuthenticated).toBe(true)
    const events = await f.db
      .select({
        actorUserId: activityEvent.actorUserId,
        type: activityEvent.type,
      })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, f.issueId))
    expect(
      events.filter((event) => event.type === "issue.description_changed"),
    ).toEqual([expect.objectContaining({ actorUserId: f.owner.userId })])
    destroyProvider(client)
  }, 30_000)

  test("oversized content sends a stateless validation error and can be corrected", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let payload = ""
    const client = provider({
      cookie: cookie,
      name: `issue:${f.issueId}`,
      document: new Y.Doc(),
      onAuthenticationFailed: () => {},
      onClose: () => {},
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
      10_000,
    )
    expect(JSON.parse(payload)).toEqual({
      key: "errors.issue.descriptionTooLong",
      type: "error",
    })
    expect(
      await f.db
        .select({ description: issue.description })
        .from(issue)
        .where(eq(issue.id, f.issueId)),
    ).toEqual([{ description: "base" }])
    paragraph.delete(0, paragraph.length)
    paragraph.insert(0, [new Y.XmlText("corrected")])
    await waitFor(
      () =>
        f.db
          .select({ description: issue.description })
          .from(issue)
          .where(eq(issue.id, f.issueId)),
      (rows) => rows[0]?.description === "corrected",
      10_000,
    )
    destroyProvider(client)
  }, 30_000)

  test("startup sweep finalizes pending rows and health/HTTP paths are exposed", async () => {
    const f = await fixture()
    active.add(f)
    await checkpointIssueCollab(f.db, f.owner.actor, {
      contributorUserIds: [f.owner.userId],
      description: "pending content",
      generation: "pending-generation",
      issueId: f.issueId,
      mentionInserters: {},
      observedDescription: "base",
      state: Buffer.from([1, 2, 3]),
    })
    const pending = await f.db
      .select({ type: activityEvent.type })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, f.issueId))
    expect(
      pending.filter((event) => event.type === "issue.description_changed"),
    ).toHaveLength(0)
    const result = await sweepPendingCollab(f.db)
    expect(result).toBeUndefined()
    const finalized = await f.db
      .select({ type: activityEvent.type })
      .from(activityEvent)
      .where(eq(activityEvent.issueId, f.issueId))
    expect(
      finalized.filter((event) => event.type === "issue.description_changed"),
    ).toHaveLength(1)
    const response = await fetch(`${APP_URL}/collab/health`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect((await fetch(`${APP_URL}/wrong`)).status).toBe(404)
    await expect(
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${PORT}/wrong`)
        const timer = setTimeout(() => {
          socket.terminate()
          reject(new Error("unexpected websocket upgrade success"))
        }, 2000)
        socket.once("unexpected-response", (_request, response) => {
          clearTimeout(timer)
          resolve(response.statusCode ?? 0)
        })
        socket.once("error", () => {
          clearTimeout(timer)
          resolve(0)
        })
      }),
    ).resolves.toBe(404)
  }, 30_000)

  test.each([
    {
      label: "attribute blob",
      // A single attribute holds most of the state: a full conversion per
      // update would copy ~900KB every time.
      seed: (f: Fixture) =>
        updateIssueContent(f.db, {
          actor: f.owner.actor,
          issueId: f.issueId,
          description: "x".repeat(5_000),
          title: undefined,
        }),
      bloat: true,
    },
    {
      label: "20k paragraphs",
      // Twenty thousand tiny paragraphs: the fragment itself is large, so a
      // full fragment conversion per update is O(document).
      seed: (f: Fixture) =>
        f.db
          .update(schema.issue)
          .set({ description: `${"x\n\n".repeat(19_999)}x` })
          .where(eq(schema.issue.id, f.issueId)),
      bloat: false,
      kind: "fragment" as const,
    },
    {
      label: "15k-item list",
      // A list near the hub's 1MiB state ceiling (the largest the hub will
      // open): a structural insert inside it is checked by a type scan of
      // the list, not by a re-projection of it. The 20k-item shape is
      // covered by the direct Yjs cost probe (20k items exceed the ceiling).
      seed: (f: Fixture) =>
        f.db
          .update(schema.issue)
          .set({ description: `${"- item\n".repeat(14_999)}- item` })
          .where(eq(schema.issue.id, f.issueId)),
      bloat: false,
      kind: "list" as const,
    },
  ])(
    "30 tiny updates on the $label document validate the touched nodes only",
    async ({ label, seed, bloat, kind }) => {
      // The checkpoint is a per-idle cost (a full Markdown round trip of the
      // document). Widening its debounce keeps it out of the measurement
      // window: the structural assertions below cover the per-update path.
      const f = await fixture({
        revalidateMs: 45_000,
        storeDebounceMs: 120_000,
      })
      active.add(f)
      const cookie = await login(f.auth, f.owner.actor.email)
      const name = `issue:${f.issueId}`
      await seed(f)
      const a = provider({ cookie, name })
      await waitSynced(a.client)
      if (bloat) {
        const paragraph = a.document.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("Fixture paragraph missing")
        paragraph.setAttribute("bloat", "z".repeat(890_000))
        // Wait for the bloat to reach the live document, not the checkpoint:
        // the store's debounce is widened below, so the DB cache may stay
        // stale for the whole measurement window.
        // Re-look the document up on every tick: the server may replace the
        // Hocuspocus Document object (unload/reload), and the bloat must be
        // observed in whatever document is live when the update lands.
        await waitFor(
          () => {
            const doc = f.hub.hocuspocus.documents.get(name)
            return (
              (
                doc?.getXmlFragment("default").get(0) as Y.XmlElement | null
              )?.getAttribute("bloat") ?? null
            )
          },
          (value) => typeof value === "string" && value.length >= 890_000,
          60_000,
        )
      }
      const b = provider({ cookie, name })
      await waitSynced(b.client)
      // The raw client starts from the live state, so its handshake moves only
      // the diff instead of the full document.
      const raw = await rawCollabSocket(cookie)
      const writer = new Y.Doc()
      let known: Uint8Array = new Uint8Array()
      let serverStep2 = false
      try {
        const live = f.hub.hocuspocus.documents.get(name)
        if (!live) throw new Error("missing live document")
        Y.applyUpdate(writer, Y.encodeStateAsUpdate(live))
        raw.on("message", (frame) => {
          const decoder = decoding.createDecoder(frame as Uint8Array)
          if (decoding.readVarString(decoder) !== name) return
          if (decoding.readVarUint(decoder) !== MessageType.Sync) return
          const step = decoding.readVarUint(decoder)
          if (step === messageYjsSyncStep1) {
            // The server's state vector; answer with our (empty) diff.
            const serverVector = decoding.readVarUint8Array(decoder)
            const encoder = encoding.createEncoder()
            encoding.writeVarString(encoder, name)
            encoding.writeVarUint(encoder, MessageType.Sync)
            encoding.writeVarUint(encoder, messageYjsSyncStep2)
            encoding.writeVarUint8Array(
              encoder,
              Y.encodeStateAsUpdate(writer, serverVector),
            )
            raw.send(encoding.toUint8Array(encoder))
          } else if (step === messageYjsSyncStep2) {
            Y.applyUpdate(writer, decoding.readVarUint8Array(decoder))
            serverStep2 = true
          } else if (step === messageYjsUpdate) {
            Y.applyUpdate(writer, decoding.readVarUint8Array(decoder))
          }
        })
        raw.send(authFrame(name))
        // The client drives the first sync step, as the provider does.
        {
          const encoder = encoding.createEncoder()
          encoding.writeVarString(encoder, name)
          encoding.writeVarUint(encoder, MessageType.Sync)
          encoding.writeVarUint(encoder, messageYjsSyncStep1)
          encoding.writeVarUint8Array(encoder, Y.encodeStateVector(writer))
          raw.send(encoding.toUint8Array(encoder))
        }
        // A full-document sync or a single event-loop turn can take seconds
        // on a loaded machine; the sync is not under test, only the
        // structural counts below are. Generous waits keep the test
        // deterministic without asserting on timing.
        await waitFine(
          () => serverStep2,
          (done) => done,
          90_000,
        )
        // After the handshake the client knows the server's state; the window
        // starts with the state vectors up to date on both sides.
        known = Y.encodeStateVector(writer)
        const encodeSpy = Y.encodeStateAsUpdate as unknown as ReturnType<
          typeof vi.fn
        >
        const conversionSpy = yDocToProsemirrorJSON as unknown as ReturnType<
          typeof vi.fn
        >
        const fragmentSpy = vi.spyOn(collabContent, "collabFragmentIsValid")
        encodeSpy.mockClear()
        conversionSpy.mockClear()
        fragmentSpy.mockClear()
        const startedAt = performance.now()
        for (let i = 0; i < 30; i += 1) {
          if (kind === "list") {
            const list = writer.getXmlFragment("default").get(0)
            if (!(list instanceof Y.XmlElement)) throw new Error("missing list")
            const item = new Y.XmlElement("listItem")
            const inner = new Y.XmlElement("paragraph")
            inner.insert(0, [new Y.XmlText(`m${i}`)])
            item.insert(0, [inner])
            list.insert(list.length, [item])
          } else {
            const next = new Y.XmlElement("paragraph")
            next.insert(0, [new Y.XmlText(`m${i}`)])
            const fragment = writer.getXmlFragment("default")
            fragment.insert(fragment.length, [next])
          }
          const encoder = encoding.createEncoder()
          encoding.writeVarString(encoder, name)
          encoding.writeVarUint(encoder, MessageType.Sync)
          encoding.writeVarUint(encoder, messageYjsUpdate)
          encoding.writeVarUint8Array(
            encoder,
            Y.encodeStateAsUpdate(writer, known),
          )
          known = Y.encodeStateVector(writer)
          raw.send(encoding.toUint8Array(encoder))
        }
        await waitFine(
          () => xmlText(b.document),
          (text) => text.includes("m29"),
          90_000,
        )
        const elapsedMs = performance.now() - startedAt
        const text = xmlText(b.document)
        for (let i = 0; i < 30; i += 1) expect(text).toContain(`m${i}`)
        // Structural: the per-update cost is O(affected nodes), not
        // O(document). During the 30-update window there is no full fragment
        // conversion of any document (the live one or the shadow) and no
        // full shadow validation; at most one exact encode of the live
        // document may run (a store measurement, never the per-update check).
        expect(
          encodeSpy.mock.calls.filter(([doc]) => doc === live).length,
        ).toBeLessThanOrEqual(1)
        expect(conversionSpy).not.toHaveBeenCalled()
        expect(fragmentSpy).not.toHaveBeenCalled()
        console.log(
          `collab benchmark ${label}: 30 tiny updates in ${elapsedMs.toFixed(0)}ms; full live encodes <= 1, full conversions 0, full shadow validations 0`,
        )
        fragmentSpy.mockRestore()
      } finally {
        raw.close()
        writer.destroy()
        destroyProvider(a)
        destroyProvider(b)
        // The seed exceeds the product's description cap, so this document can
        // never be checkpointed; drop it from the hub so the fixture's
        // shutdown has nothing to save (a shutdown failure is not the point
        // under test here).
        const liveDoc = f.hub.hocuspocus.documents.get(name)
        if (liveDoc) {
          liveDoc.destroy()
          f.hub.hocuspocus.documents.delete(name)
        }
      }
    },
    300_000,
  )

  test("a paragraph nested in a paragraph is refused and leaves the room savable", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const name = `issue:${f.issueId}`
    let closed = ""
    const client = provider({
      cookie,
      name,
      onClose: ({ event }) => {
        closed = event.reason
      },
    })
    await waitSynced(client.client)
    const before = await f.db
      .select({ description: issue.description })
      .from(issue)
      .where(eq(issue.id, f.issueId))
    const paragraph = client.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("Fixture paragraph missing")
    const nested = new Y.XmlElement("paragraph")
    nested.insert(0, [new Y.XmlText("nested")])
    paragraph.insert(0, [nested])
    await waitFor(
      () => closed,
      (reason) => reason === "collab.forbidden",
      10_000,
    )
    const after = await f.db
      .select({ description: issue.description })
      .from(issue)
      .where(eq(issue.id, f.issueId))
    expect(after).toEqual(before)
    // The room is still usable for an honest editor: the refused update
    // never reached the live document, so the reloaded document comes back
    // from the untouched database description.
    const memberCookie = await login(f.auth, f.member.email)
    const member = provider({ cookie: memberCookie, name })
    await waitSynced(member.client)
    const live = f.hub.hocuspocus.documents.get(name)
    if (!live) throw new Error("missing live document")
    const outer = live.getXmlFragment("default").get(0)
    expect(outer instanceof Y.XmlElement).toBe(true)
    if (outer instanceof Y.XmlElement) expect(outer.length).toBe(1)
    expect(xmlText(live)).not.toContain("nested")
    appendText(member.document, " survives")
    await waitFor(
      () =>
        f.db
          .select({ description: issue.description })
          .from(issue)
          .where(eq(issue.id, f.issueId)),
      (rows) => rows[0]?.description === "base survives",
    )
    destroyProvider(member)
    destroyProvider(client)
  }, 30_000)

  test("a room that cannot be stored is logged and answers with the stateless error", async () => {
    const entries: CollabLog[] = []
    const f = await fixture({ logger: (entry) => entries.push(entry) })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let payload = ""
    const client = provider({
      cookie,
      name: `issue:${f.issueId}`,
      onStateless: ({ payload: value }) => {
        payload = value
      },
    })
    await waitSynced(client.client)
    appendText(client.document, " saved")
    const store = vi.spyOn(collabContent, "collabStateToMarkdown")
    store.mockImplementation(() => {
      throw new Error("synthetic conversion failure")
    })
    try {
      await waitFor(
        () => payload,
        (value) => value.length > 0,
        10_000,
      )
    } finally {
      store.mockRestore()
      destroyProvider(client)
    }
    expect(JSON.parse(payload)).toEqual({
      key: "errors.common.unknown",
      type: "error",
    })
    expect(
      entries.some(
        (entry) =>
          entry.type === "storeFailed" &&
          entry.issueId === f.issueId &&
          entry.key === "errors.common.unknown",
      ),
    ).toBe(true)
  }, 30_000)

  test("a hung revalidation closes only on the second indeterminate round", async () => {
    const realCreate = collabAccess.createCollabAccess
    const hang = { current: false }
    const hungCalls = { current: 0 }
    const hangResolvers: Array<() => void> = []
    const spy = vi.spyOn(collabAccess, "createCollabAccess")
    spy.mockImplementation(({ db, env }) => {
      const real = realCreate({ db, env })
      return {
        ...real,
        revalidate: (context: Parameters<typeof real.revalidate>[0]) => {
          if (!hang.current) return real.revalidate(context)
          hungCalls.current += 1
          // The hung checks resolve only when the test releases them, so
          // the fixture's shutdown store cannot wait on a hung revalidate.
          return new Promise<Awaited<ReturnType<typeof real.revalidate>>>(
            (resolve) => {
              hangResolvers.push(() => resolve(real.revalidate(context)))
            },
          )
        },
      }
    })
    let closed = ""
    try {
      const f = await fixture({ revalidateMs: 2000 })
      active.add(f)
      const cookie = await login(f.auth, f.owner.actor.email)
      const client = provider({
        cookie,
        name: `issue:${f.issueId}`,
        onClose: ({ event }) => {
          closed = event.reason
        },
      })
      await waitSynced(client.client)
      // The seed store ran while the checks were healthy; only now do we
      // hang them, so the first hung round starts at the next boundary.
      hang.current = true
      // The first hung round is in flight.
      await waitFine(
        () => hungCalls.current,
        (count) => count >= 1,
      )
      // Past the first deadline (1s), before the second (2s): a healthy
      // implementation is still connected, the old one closed at 1s.
      await new Promise((resolve) => setTimeout(resolve, 1250))
      expect(closed).toBe("")
      await waitFor(
        () => closed,
        (reason) => reason === "collab.forbidden",
        15_000,
      )
    } finally {
      hang.current = false
      for (const resolve of hangResolvers.splice(0)) resolve()
      spy.mockRestore()
    }
  }, 30_000)
})

describe.sequential("collab security boundaries", () => {
  test("upgrade rejects missing Origin/session before frames and retains no cookie in connection hooks", async () => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    expect(await upgradeStatus(cookie, {})).toBe(403)
    expect(await upgradeStatus("", { Origin: APP_URL })).toBe(401)
    const client = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(client.client)
    const connections =
      f.hub.hocuspocus.documents.get(`issue:${f.issueId}`)?.getConnections() ??
      []
    expect(connections).toHaveLength(1)
    for (const connection of connections) {
      expect(connection.request.headers.has("cookie")).toBe(false)
      expect(connection.request.clone().headers.has("cookie")).toBe(false)
      expect(Object.keys(connection.context).sort()).toEqual([
        "issueId",
        "sessionId",
        "userId",
        "workspaceId",
      ])
      expect(JSON.stringify(connection.context).includes(cookie)).toBe(false)
    }
  }, 30_000)

  test("the configured IP header admits 30 handshakes per minute and rejects the 31st", async () => {
    const f = await fixture({ ipHeader: "x-real-ip" })
    active.add(f)
    for (let i = 0; i < 30; i++)
      expect(
        await upgradeStatus("", { Origin: APP_URL, "x-real-ip": "192.0.2.1" }),
      ).toBe(401)
    expect(
      await upgradeStatus("", { Origin: APP_URL, "x-real-ip": "192.0.2.1" }),
    ).toBe(429)
    expect(
      await upgradeStatus("", { Origin: APP_URL, "x-real-ip": "192.0.2.2" }),
    ).toBe(401)
  }, 30_000)

  test.each(["foreign", "cinzel"])(
    "rejects client changes to root %s before applying or persisting them",
    async (root) => {
      const f = await fixture()
      active.add(f)
      const cookie = await login(f.auth, f.owner.actor.email)
      let closed = ""
      const client = provider({
        cookie,
        name: `issue:${f.issueId}`,
        onClose: ({ event }) => {
          closed = event.reason
        },
      })
      await waitSynced(client.client)
      const name = `issue:${f.issueId}`
      const before = await waitFor(
        () =>
          f.db.query.collabDocument.findFirst({
            where: eq(collabDocument.targetId, f.issueId),
          }),
        (cache) => cache !== undefined,
      )
      expect(before?.state.byteLength).toBeGreaterThan(0)
      const live = f.hub.hocuspocus.documents.get(name)
      expect(live?.getMap("cinzel").get("generation")).toBe(before?.generation)
      client.document
        .getMap(root)
        .set("untrusted", "x".repeat(root === "foreign" ? 524288 : 1))
      await waitFor(
        () => closed,
        (reason) => reason === "collab.forbidden",
      )
      destroyProvider(client)
      expect(live?.share.has("foreign")).toBe(false)
      expect(live?.getMap("cinzel").has("untrusted")).toBe(false)
      expect(
        await f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      ).toEqual(before)
    },
    30_000,
  )

  test("a frame above 1 MiB is rejected while 20,000 characters with editing history synchronize", async () => {
    const f = await fixture()
    active.add(f)
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: "x".repeat(20_000),
    })
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(client.client)
    const paragraph = client.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("missing paragraph")
    for (let i = 0; i < 100; i++) paragraph.setAttribute("history", String(i))
    const other = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(other.client)
    await waitFor(
      () => xmlText(other.document),
      (text) => text.includes("x".repeat(20_000)),
    )
    expect(Y.encodeStateAsUpdate(other.document).byteLength).toBeLessThan(
      1024 * 1024,
    )
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/collab`, {
      headers: { Cookie: cookie, Origin: APP_URL },
    })
    try {
      ws.on("error", () => {})
      const code = await new Promise<number>((resolve) => {
        ws.on("open", () => ws.send(Buffer.alloc(1024 * 1024 + 1)))
        ws.on("close", (code) => resolve(code))
      })
      expect(code).toBe(1009)
    } finally {
      ws.terminate()
    }
  }, 30_000)

  test("state overflow closes the whole room, preserves the last valid cache and reconnects to it", async () => {
    const f = await fixture({ revalidateMs: 45_000 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let aClosed = "",
      bClosed = ""
    const a = provider({
      cookie,
      name: `issue:${f.issueId}`,
      onClose: ({ event }) => {
        aClosed = event.reason
      },
    })
    const b = provider({
      cookie,
      name: `issue:${f.issueId}`,
      onClose: ({ event }) => {
        bClosed = event.reason
      },
    })
    await Promise.all([waitSynced(a.client), waitSynced(b.client)])
    const paragraph = a.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("missing paragraph")
    paragraph.setAttribute("first", "x".repeat(600_000))
    const before = await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      (cache) => (cache?.state.byteLength ?? 0) > 600_000,
    )
    paragraph.setAttribute("second", "y".repeat(600_000))
    await waitFor(
      () => [aClosed, bClosed],
      (values) => values.every((value) => value === "collab.tooLarge"),
    )
    destroyProvider(a)
    destroyProvider(b)
    await waitFor(
      () => f.hub.hocuspocus.documents.size,
      (size) => size === 0,
    )
    expect(
      (
        await f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        })
      )?.state,
    ).toEqual(before?.state)
    const fresh = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(fresh.client)
    expect(xmlText(fresh.document)).toContain("base")
    const restored = fresh.document.getXmlFragment("default").get(0)
    if (!(restored instanceof Y.XmlElement))
      throw new Error("missing restored paragraph")
    expect(restored.getAttribute("first")).toBe("x".repeat(600_000))
    expect(restored.getAttribute("second")).toBeUndefined()
  }, 30_000)

  test("an invalid disconnected room is discarded after its TTL without changing durable text", async () => {
    const f = await fixture({ invalidRoomTtlMs: 100 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    let failed = false
    const client = provider({
      cookie,
      name: `issue:${f.issueId}`,
      onStateless: () => {
        failed = true
      },
    })
    await waitSynced(client.client)
    appendText(client.document, "x".repeat(20_001))
    await waitFor(() => failed, Boolean)
    destroyProvider(client)
    await waitFor(
      () => f.hub.hocuspocus.documents.size,
      (size) => size === 0,
    )
    expect(
      (await f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }))
        ?.description,
    ).toBe("base")
  }, 30_000)

  test("the eleventh socket is refused and closing releases the per-user quota", async () => {
    const f = await fixture({ revalidateMs: 45_000 })
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const clients: ProviderHandle[] = []
    for (let i = 0; i < 10; i++) {
      const client = provider({ cookie, name: `issue:${f.issueId}` })
      clients.push(client)
      await waitSynced(client.client)
    }
    expect(await upgradeStatus(cookie, { Origin: APP_URL })).toBe(429)
    destroyProvider(clients[0])
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(`issue:${f.issueId}`)
          ?.getConnectionsCount(),
      (count) => count === 9,
    )
    expect(await upgradeStatus(cookie, { Origin: APP_URL })).toBe(101)
  }, 30_000)

  test.each(["readonly", "identity", "size", "rate"])(
    "awareness %s is not forwarded while valid presence is",
    async (mode) => {
      const f = await fixture({ revalidateMs: 45_000 })
      active.add(f)
      if (mode === "readonly")
        await archiveIssue(f.db, { actor: f.owner.actor, issueId: f.issueId })
      const cookie = await login(f.auth, f.owner.actor.email)
      const a = provider({ cookie, name: `issue:${f.issueId}` })
      const b = provider({ cookie, name: `issue:${f.issueId}` })
      await Promise.all([waitSynced(a.client), waitSynced(b.client)])
      const awareness = a.client.awareness
      if (!awareness || !b.client.awareness)
        throw new Error("missing awareness")
      if (mode !== "readonly") {
        awareness.setLocalState({ user: { id: f.owner.userId }, valid: true })
        await waitFor(
          () => b.client.awareness?.getStates().get(a.document.clientID)?.valid,
          (value) => value === true,
        )
      }
      if (mode === "readonly")
        awareness.setLocalState({
          user: { id: f.owner.userId },
          rejected: true,
        })
      if (mode === "identity")
        awareness.setLocalState({
          user: { id: f.member.userId },
          rejected: true,
        })
      if (mode === "size")
        awareness.setLocalState({
          user: { id: f.owner.userId },
          rejected: "x".repeat(8192),
        })
      if (mode === "rate")
        for (let i = 0; i < 15; i++)
          awareness.setLocalState({
            user: { id: f.owner.userId },
            sequence: i,
            ...(i >= 10 ? { rejected: true } : {}),
          })
      if (mode === "rate") {
        // The latest over-limit state is held until the window ends, then
        // applied with its original awareness clock and broadcast normally.
        await waitFor(
          () => b.client.awareness?.getStates().get(a.document.clientID),
          (state) => state?.sequence === 14,
          3000,
        )
        expect(
          b.client.awareness?.getStates().get(a.document.clientID)?.rejected,
        ).toBe(true)
        awareness.setLocalState({ user: { id: f.owner.userId }, sequence: 15 })
        await waitFor(
          () =>
            b.client.awareness?.getStates().get(a.document.clientID)?.sequence,
          (sequence) => sequence === 15,
          3000,
        )
        expect(a.socket.webSocket?.readyState).toBe(WebSocket.OPEN)
      } else {
        // Observe the real receiver after protocol processing, not a hook spy.
        await new Promise((resolve) => setTimeout(resolve, 250))
        expect(
          [...b.client.awareness.getStates().values()].some(
            (state) => state.rejected,
          ),
        ).toBe(false)
      }
    },
    30_000,
  )
})

test("the twenty-first document is refused and document close releases its quota", async () => {
  const f = await fixture({ revalidateMs: 45_000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const base = provider({ cookie, name: `issue:${f.issueId}` })
  await waitSynced(base.client)
  // The quota is per user across sockets; two sockets keep each socket's
  // auth budget (20 per 10 s) clear of the per-user document quota.
  const other = provider({ cookie, name: `issue:${f.issueId}` })
  await waitSynced(other.client)
  const handles: ProviderHandle[] = [base, other]
  async function attach(socket: HocuspocusProviderWebsocket) {
    const created = await createIssue(f.db, {
      actor: f.owner.actor,
      teamId: f.owner.teamId,
      title: "quota",
      description: "base",
    })
    let resolveFailure: (reason: string) => void = () => {}
    const failure = new Promise<string>((resolve) => {
      resolveFailure = resolve
    })
    const document = new Y.Doc()
    const client = new HocuspocusProvider({
      document,
      name: `issue:${created.id}`,
      token: null,
      websocketProvider: socket,
      onAuthenticationFailed: ({ reason }) => resolveFailure(reason),
    })
    client.attach()
    const handle = { client, document, socket }
    activeProviders.add(handle)
    handles.push(handle)
    return { ...handle, failure }
  }
  for (let i = 1; i < 10; i++)
    await waitSynced((await attach(base.socket)).client)
  for (let i = 1; i < 10; i++)
    await waitSynced((await attach(other.socket)).client)
  const refused = await attach(base.socket)
  expect(await waitForReason(refused.failure)).toBe("collab.forbidden")
  handles[10].client.destroy()
  handles[10].document.destroy()
  activeProviders.delete(handles[10])
  await waitFor(
    () => f.hub.hocuspocus.getDocumentsCount(),
    (count) => count === 18,
  )
  const accepted = await attach(base.socket)
  await waitSynced(accepted.client)
  expect(accepted.client.authorizedScope).toBe("read-write")
}, 60_000)

test("the global connection limit releases on raw socket close", async () => {
  const f = await fixture({ maxConnections: 1, revalidateMs: 45_000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const client = provider({ cookie, name: `issue:${f.issueId}` })
  await waitSynced(client.client)
  const otherCookie = await login(f.auth, f.member.email)
  expect(await upgradeStatus(otherCookie, { Origin: APP_URL })).toBe(429)
  destroyProvider(client)
  await waitFor(
    () => f.hub.hocuspocus.getDocumentsCount(),
    (count) => count === 0,
  )
  expect(await upgradeStatus(otherCookie, { Origin: APP_URL })).toBe(101)
}, 30_000)

test("revocation physically closes a socket that ignores protocol close and releases its quota", async () => {
  const f = await fixture({ maxConnections: 1 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const client = provider({ cookie, name: `issue:${f.issueId}` })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (cache) => cache !== undefined,
  )
  const raw = client.socket.webSocket
  if (!raw) throw new Error("missing raw socket")
  client.socket.shouldConnect = false
  raw.onmessage = null
  await f.db.delete(session).where(eq(session.userId, f.owner.userId))
  await waitFor(
    () => raw.readyState,
    (state) => state === WebSocket.CLOSED,
    5000,
  )
  const otherCookie = await login(f.auth, f.member.email)
  expect(await upgradeStatus(otherCookie, { Origin: APP_URL })).toBe(101)
}, 30_000)

test("TTL discards an invalid room even if finalization fails and keeps its durable pending effects", async () => {
  const f = await fixture({ invalidRoomTtlMs: 100 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  let invalid = false
  const client = provider({
    cookie,
    name: `issue:${f.issueId}`,
    onStateless: () => {
      invalid = true
    },
  })
  await waitSynced(client.client)
  appendText(client.document, " saved")
  await waitFor(
    () => f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }),
    (row) => row?.description === "base saved",
  )
  appendText(client.document, "x".repeat(20_001))
  await waitFor(() => invalid, Boolean)
  const failure = vi
    .spyOn(collabDomain, "finalizeIssueCollab")
    .mockRejectedValue({ reason: "synthetic database failure" })
  try {
    destroyProvider(client)
    await waitFor(
      () => f.hub.hocuspocus.documents.size,
      (size) => size === 0,
      5000,
    )
    expect(
      (
        await f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        })
      )?.pending,
    ).not.toBe('{"contributors":[],"mentions":[]}')
  } finally {
    failure.mockRestore()
  }
}, 30_000)

test("shutdown tears down all rooms and the listener when the first store fails", async () => {
  const f = await fixture()
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  let invalid = false
  const bad = provider({
    cookie,
    name: `issue:${f.issueId}`,
    onStateless: () => {
      invalid = true
    },
  })
  await waitSynced(bad.client)
  const created = await createIssue(f.db, {
    actor: f.owner.actor,
    teamId: f.owner.teamId,
    title: "second",
    description: "base",
  })
  const good = provider({ cookie, name: `issue:${created.id}` })
  await waitSynced(good.client)
  appendText(bad.document, "x".repeat(20_001))
  await waitFor(() => invalid, Boolean)
  appendText(good.document, " survives")
  // The good room's edit reaches the server asynchronously: the onChange
  // hook marks the room dirty fire-and-forget, so the shutdown below can
  // otherwise run before this room is dirty and the explicit store would
  // be a no-op. The debounced store is the observable proof that the hook
  // ran; the shutdown still performs the store itself.
  await waitFor(
    () =>
      f.hub.hocuspocus.debouncer.isDebounced(
        `onStoreDocument-issue:${created.id}`,
      ),
    (pending) => pending === true,
  )
  bad.socket.shouldConnect = false
  good.socket.shouldConnect = false
  try {
    await expect(shutdownCollabHub(f.hub)).rejects.toEqual({
      reason: "collab.shutdownFailed",
    })
    expect(f.hub.httpServer.listening).toBe(false)
    expect(f.hub.hocuspocus.documents.size).toBe(0)
    expect(
      (await f.db.query.issue.findFirst({ where: eq(issue.id, created.id) }))
        ?.description,
    ).toBe("base survives")
  } finally {
    destroyProvider(bad)
    destroyProvider(good)
    active.delete(f)
    if (f.hub.httpServer.listening) {
      for (const document of f.hub.hocuspocus.documents.values())
        document.destroy()
      f.hub.hocuspocus.documents.clear()
      await f.hub.destroy()
    }
    f.fileDb.close()
    rmSync(f.dir, { force: true, recursive: true })
  }
}, 30_000)

test.each(["identity", "size", "clientID"])(
  "two repeated %s awareness violations physically close a peer that ignores protocol close",
  async (mode) => {
    const f = await fixture()
    active.add(f)
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: `issue:${f.issueId}` })
    await waitSynced(client.client)
    const raw = client.socket.webSocket
    const awareness = client.client.awareness
    if (!raw || !awareness) throw new Error("missing transport or awareness")
    awareness.setLocalState({ user: { id: f.owner.userId } })
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(`issue:${f.issueId}`)
          ?.awareness.getStates()
          .get(client.document.clientID)?.user?.id,
      (id) => id === f.owner.userId,
    )
    client.socket.shouldConnect = false
    raw.onmessage = null
    let fake: Awareness | undefined
    let fakeDoc: Y.Doc | undefined
    try {
      if (mode === "clientID") {
        fakeDoc = new Y.Doc()
        fake = new Awareness(fakeDoc)
        for (let i = 0; i < 2; i++) {
          fake.setLocalState({ user: { id: f.owner.userId }, invalid: i })
          client.socket.send(
            new OutgoingMessage(client.client.effectiveName)
              .createAwarenessUpdateMessage(fake)
              .toUint8Array(),
          )
        }
      } else {
        for (let i = 0; i < 2; i++)
          awareness.setLocalState(
            mode === "identity"
              ? { user: { id: f.member.userId }, invalid: i }
              : { user: { id: f.owner.userId }, invalid: "x".repeat(8192 + i) },
          )
      }
      await waitFor(
        () => raw.readyState,
        (state) => state === WebSocket.CLOSED,
        5000,
      )
    } finally {
      fake?.destroy()
      fakeDoc?.destroy()
    }
  },
  30_000,
)

test("a coalesced awareness update is cancelled when its peer disconnects", async () => {
  const f = await fixture()
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const a = provider({ cookie, name: `issue:${f.issueId}` })
  const b = provider({ cookie, name: `issue:${f.issueId}` })
  await Promise.all([waitSynced(a.client), waitSynced(b.client)])
  const awareness = a.client.awareness
  if (!awareness || !b.client.awareness) throw new Error("missing awareness")
  awareness.setLocalState({ user: { id: f.owner.userId }, sequence: 0 })
  await waitFor(
    () => b.client.awareness?.getStates().get(a.document.clientID)?.sequence,
    (sequence) => sequence === 0,
  )
  for (let sequence = 1; sequence < 16; sequence++)
    awareness.setLocalState({
      deferred: sequence === 15,
      sequence,
      user: { id: f.owner.userId },
    })
  destroyProvider(a)
  await new Promise((resolve) => setTimeout(resolve, 1250))
  expect(
    [...b.client.awareness.getStates().values()].some(
      (state) => state.deferred === true,
    ),
  ).toBe(false)
}, 30_000)

test("a connection cannot publish a second awareness client ID", async () => {
  const f = await fixture()
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const a = provider({ cookie, name: `issue:${f.issueId}` })
  const b = provider({ cookie, name: `issue:${f.issueId}` })
  await Promise.all([waitSynced(a.client), waitSynced(b.client)])
  a.client.awareness?.setLocalState({
    user: { id: f.owner.userId },
    valid: true,
  })
  await waitFor(
    () => b.client.awareness?.getStates().get(a.document.clientID)?.valid,
    (value) => value === true,
  )
  const fakeDoc = new Y.Doc()
  const fake = new Awareness(fakeDoc)
  try {
    fake.setLocalState({ user: { id: f.owner.userId }, rejected: true })
    a.socket.send(
      new OutgoingMessage(a.client.effectiveName)
        .createAwarenessUpdateMessage(fake)
        .toUint8Array(),
    )
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(b.client.awareness?.getStates().has(fakeDoc.clientID)).toBe(false)
  } finally {
    fake.destroy()
    fakeDoc.destroy()
  }
}, 30_000)

test.each(["checkpoint", "poll"])(
  "external writes merge another paragraph without losing uncheckpointed edits, authors or lineage: %s",
  async (trigger) => {
    const f = await fixture({
      revalidateMs: 45000,
      externalPollMs: trigger === "poll" ? 100 : 60000,
    })
    active.add(f)
    const base = "alpha\n\nbeta"
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: base,
    })
    const cookie = await login(f.auth, f.owner.actor.email)
    const client = provider({ cookie, name: `issue:${f.issueId}` })
    const old = new Y.Doc()
    try {
      await waitSynced(client.client)
      const initial = await waitFor(
        () =>
          f.db.query.collabDocument.findFirst({
            where: eq(collabDocument.targetId, f.issueId),
          }),
        (cache) => cache !== undefined,
      )
      const before = await f.db.select().from(activityEvent)
      f.hub.hocuspocus.configuration.debounce = 60000
      f.hub.hocuspocus.configuration.maxDebounce = 60000
      appendText(client.document, " local")
      await waitFor(
        () =>
          f.hub.hocuspocus.documents
            .get(`issue:${f.issueId}`)
            ?.getXmlFragment("default")
            .toString(),
        (text) => text?.includes(" local") === true,
      )
      Y.applyUpdate(old, Y.encodeStateAsUpdate(client.document))
      expect(
        (await f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }))
          ?.description,
      ).toBe(base)
      await updateIssueContent(f.db, {
        actor: f.member.actor,
        issueId: f.issueId,
        description: "alpha\n\nexternal",
        expectedDescriptionHash: await contentHash(base),
      })
      if (trigger === "checkpoint") f.hub.hocuspocus.flushPendingStores()
      await waitFor(
        () => xmlText(client.document),
        (text) => text.includes("external"),
      )
      expect(
        collabStateToMarkdown(Y.encodeStateAsUpdate(client.document)),
      ).toBe("alpha local\n\nexternal")
      // The external write's reconcile scheduled the checkpoint; run it
      // explicitly. The test must not rely on a connection closing to
      // trigger the store.
      f.hub.hocuspocus.flushPendingStores()
      await waitFor(
        () => f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }),
        (row) => row?.description === "alpha local\n\nexternal",
      )
      client.client.destroy()
      client.socket.destroy()
      activeProviders.delete(client)
      await waitFor(
        () => f.hub.hocuspocus.getDocumentsCount(),
        (count) => count === 0,
      )
      const cached = await f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      })
      expect(cached?.generation).toBe(initial?.generation)
      const events = (await f.db.select().from(activityEvent)).filter(
        (event) => !before.some((old) => old.id === event.id),
      )
      expect(events.map((event) => [event.type, event.actorUserId])).toEqual([
        ["issue.description_changed", f.member.userId],
        ["issue.description_changed", f.owner.userId],
      ])
      const reconnected = provider({
        cookie,
        name: `issue:${f.issueId}`,
        document: old,
      })
      await waitSynced(reconnected.client)
      expect(collabStateToMarkdown(Y.encodeStateAsUpdate(old))).toBe(
        "alpha local\n\nexternal",
      )
      expect(old.getMap("cinzel").get("generation")).toBe(initial?.generation)
    } finally {
      old.destroy()
    }
  },
  30000,
)

test("external polling uses one query for all unchanged rooms and delivers changes without typing", async () => {
  const queries: string[] = []
  const f = await fixture({
    externalPollMs: 100,
    revalidateMs: 45000,
    onQuery: (query) => queries.push(query),
  })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const ids = [f.issueId]
  for (let i = 0; i < 2; i++)
    ids.push(
      (
        await createIssue(f.db, {
          actor: f.owner.actor,
          teamId: f.owner.teamId,
          title: "poll room",
          description: "base",
        })
      ).id,
    )
  const clients = ids.map((id) => provider({ cookie, name: `issue:${id}` }))
  await Promise.all(clients.map((client) => waitSynced(client.client)))
  await waitFor(
    () => f.db.select().from(collabDocument),
    (rows) => rows.length === 3,
  )
  const realRead = collabDomain.listIssueCollabDescriptions
  const batches: string[][] = []
  const poll = vi
    .spyOn(collabDomain, "listIssueCollabDescriptions")
    .mockImplementation(async (...args) => {
      const start = queries.length
      const result = await realRead(...args)
      batches.push(queries.slice(start))
      return result
    })
  try {
    queries.length = 0
    await waitFor(
      () => batches.length,
      (count) => count >= 2,
    )
    expect(
      batches.every(
        (batch) => batch.length === 1 && batch[0].startsWith("select"),
      ),
    ).toBe(true)
    expect(queries.length).toBe(batches.length)
    for (const call of poll.mock.calls)
      expect([...call[1]].sort()).toEqual([...ids].sort())
  } finally {
    poll.mockRestore()
  }
  const start = Date.now()
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: ids[1],
    description: "external without typing",
    expectedDescriptionHash: await contentHash("base"),
  })
  await waitFor(
    () => xmlText(clients[1].document),
    (text) => text.includes("external without typing"),
  )
  expect(Date.now() - start).toBeLessThan(wallClockBudget(3000))
  expect(xmlText(clients[0].document)).toContain("base")
  expect(xmlText(clients[2].document)).toContain("base")
}, 30000)

test("a stale external base conflicts without changing the live room or database", async () => {
  const f = await fixture({ externalPollMs: 100, revalidateMs: 45000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const client = provider({ cookie, name: `issue:${f.issueId}` })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (cache) => cache !== undefined,
  )
  const state = Y.encodeStateAsUpdate(client.document)
  const cache = await f.db.query.collabDocument.findFirst({
    where: eq(collabDocument.targetId, f.issueId),
  })
  const events = await f.db.select().from(activityEvent)
  await expect(
    updateIssueContent(f.db, {
      actor: f.member.actor,
      issueId: f.issueId,
      description: "stale replacement",
      expectedDescriptionHash: await contentHash("stale"),
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    key: "errors.common.staleContent",
  })
  expect(Y.encodeStateAsUpdate(client.document)).toEqual(state)
  expect(
    await f.db.query.collabDocument.findFirst({
      where: eq(collabDocument.targetId, f.issueId),
    }),
  ).toEqual(cache)
  expect(await f.db.select().from(activityEvent)).toEqual(events)
  expect(
    (await f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }))
      ?.description,
  ).toBe("base")
}, 30000)

test("unsupported external text wins without checkpointing pending local edits", async () => {
  const f = await fixture({ externalPollMs: 100, revalidateMs: 45000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  let reason = ""
  const client = provider({
    cookie,
    name: `issue:${f.issueId}`,
    onClose: ({ event }) => {
      reason = event.reason
    },
  })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (cache) => cache !== undefined,
  )
  f.hub.hocuspocus.configuration.debounce = 60000
  f.hub.hocuspocus.configuration.maxDebounce = 60000
  appendText(client.document, " unsaved")
  await waitFor(
    () =>
      f.hub.hocuspocus.documents
        .get(`issue:${f.issueId}`)
        ?.getXmlFragment("default")
        .toString(),
    (text) => text?.includes("unsaved") === true,
  )
  const unsupported = "```\na\n\n"
  // This existing unsupported fixture depends on trailing newlines, which the
  // normal command trims. Exercise the poll against that exact stored text.
  await f.db
    .update(issue)
    .set({ description: unsupported })
    .where(eq(issue.id, f.issueId))
  await waitFor(
    () => reason,
    (value) => value === "collab.unsupported",
  )
  destroyProvider(client)
  await waitFor(
    () => f.hub.hocuspocus.documents.size,
    (count) => count === 0,
  )
  expect(
    (await f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }))
      ?.description,
  ).toBe(unsupported)
}, 30000)

test.each([false, true])(
  "merge retains live contributors and mention inserters through finalization (another writer first: %s)",
  async (anotherWriterFirst) => {
    const f = await fixture({ revalidateMs: 45000, externalPollMs: 60000 })
    active.add(f)
    const base = "alpha\n\nbeta"
    await updateIssueContent(f.db, {
      actor: f.owner.actor,
      issueId: f.issueId,
      description: base,
    })
    const a = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `issue:${f.issueId}`,
    })
    const x = provider({
      cookie: await login(f.auth, f.member.email),
      name: `issue:${f.issueId}`,
    })
    await Promise.all([waitSynced(a.client), waitSynced(x.client)])
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      (row) => row !== undefined,
    )
    f.hub.hocuspocus.configuration.debounce = 60000
    f.hub.hocuspocus.configuration.maxDebounce = 60000
    if (anotherWriterFirst) {
      appendText(a.document, " live")
      await waitFor(
        () => xmlText(x.document),
        (text) => text.includes(" live"),
      )
    }
    const paragraph = x.document.getXmlFragment("default").get(0)
    if (!(paragraph instanceof Y.XmlElement))
      throw new Error("missing paragraph")
    const mention = new Y.XmlElement("mention")
    mention.setAttribute("id", f.third.userId)
    mention.setAttribute("label", "Third")
    paragraph.insert(paragraph.length, [mention])
    await waitFor(
      () =>
        f.hub.hocuspocus.documents
          .get(`issue:${f.issueId}`)
          ?.getXmlFragment("default")
          .toString(),
      (text) => text?.includes("mention") === true,
    )
    await updateIssueContent(f.db, {
      actor: f.third.actor,
      issueId: f.issueId,
      description: "alpha\n\nexternal",
      expectedDescriptionHash: await contentHash(base),
    })
    const before = await f.db.select().from(activityEvent)
    f.hub.hocuspocus.flushPendingStores()
    const cached = await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      (row) =>
        row !== undefined &&
        collabStateToMarkdown(row.state).includes("external"),
    )
    const contributors = anotherWriterFirst
      ? [f.owner.userId, f.member.userId]
      : [f.member.userId]
    expect(JSON.parse(cached?.pending ?? "null")).toEqual({
      contributors,
      mentions: [{ by: f.member.userId, userId: f.third.userId }],
    })
    destroyProvider(a)
    destroyProvider(x)
    const finalized = await waitFor(
      () =>
        f.db
          .select()
          .from(activityEvent)
          .where(eq(activityEvent.issueId, f.issueId)),
      (rows) => rows.some((row) => row.type === "issue.mentioned"),
    )
    const events = finalized.filter(
      (event) => !before.some((old) => old.id === event.id),
    )
    const descriptions = events.filter(
      (event) => event.type === "issue.description_changed",
    )
    expect(descriptions.map((event) => event.actorUserId)).toEqual(contributors)
    const mentioned = events.filter((event) => event.type === "issue.mentioned")
    expect(mentioned).toHaveLength(1)
    expect(mentioned[0].actorUserId).toBe(f.member.userId)
    expect(JSON.parse(mentioned[0].payload)).toMatchObject({
      userIds: f.third.userId,
      sourceEventId: descriptions.find(
        (event) => event.actorUserId === f.member.userId,
      )?.id,
    })
    expect(
      (
        await f.db
          .select()
          .from(schema.notification)
          .where(eq(schema.notification.activityEventId, mentioned[0].id))
      ).map((row) => row.userId),
    ).toEqual([f.third.userId])
    expect(
      (
        await f.db.query.issueSubscription.findMany({
          where: eq(schema.issueSubscription.issueId, f.issueId),
        })
      ).find((row) => row.userId === f.third.userId)?.state,
    ).toBe("watching")
  },
  30000,
)

test("merge without live edits checkpoints no contributor and no pending mention", async () => {
  const f = await fixture({ revalidateMs: 45000, externalPollMs: 100 })
  active.add(f)
  const client = provider({
    cookie: await login(f.auth, f.owner.actor.email),
    name: `issue:${f.issueId}`,
  })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (row) => row !== undefined,
  )
  const checkpoint = vi.spyOn(collabDomain, "checkpointIssueCollab")
  try {
    const external = `base [@Third](mention:${f.third.userId})`
    await updateIssueContent(f.db, {
      actor: f.member.actor,
      issueId: f.issueId,
      description: external,
      expectedDescriptionHash: await contentHash("base"),
    })
    const before = await f.db.select().from(activityEvent)
    const hash = await contentHash(external)
    const cached = await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      (row) => row?.baseMarkdownHash === hash,
    )
    expect(JSON.parse(cached?.pending ?? "null")).toEqual({
      contributors: [],
      mentions: [],
    })
    expect(checkpoint.mock.calls).toHaveLength(1)
    expect(checkpoint.mock.calls[0][2]).toMatchObject({
      contributorUserIds: [],
      mentionInserters: {},
      observedDescription: external,
      description: external,
    })
    destroyProvider(client)
    await waitFor(
      () => f.hub.hocuspocus.documents.size,
      (count) => count === 0,
    )
    expect(await f.db.select().from(activityEvent)).toEqual(before)
  } finally {
    checkpoint.mockRestore()
  }
}, 30000)

function rawUpgradeAbort(
  lines: string,
  { delayMs = 0 }: { delayMs?: number } = {},
): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.connect(PORT, "127.0.0.1", () => {
      socket.write(lines)
      setTimeout(() => {
        socket.destroy()
        resolve()
      }, delayMs)
    })
    socket.on("error", () => {})
  })
}

// A plain destroy() sends a FIN, which runtimes absorb; a hard RST
// (SO_LINGER 1,0 plus close, the way a proxy abort does) is what resets the
// peer while the hub holds the raw socket. Python drives the RST client.
const PYTHON_RST_AVAILABLE = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
})()

function rstUpgradeAbort(request: string, sleepMs: number): Promise<void> {
  const payload = Buffer.from(request, "utf8").toString("base64")
  return new Promise((resolve, reject) => {
    execFile(
      "python3",
      [
        "-c",
        "import base64, socket, struct, sys, time\n" +
          "s = socket.socket()\n" +
          "s.settimeout(3)\n" +
          `s.connect(("127.0.0.1", ${PORT}))\n` +
          "s.sendall(base64.b64decode(sys.argv[1]))\n" +
          `time.sleep(${(sleepMs / 1000).toFixed(3)})\n` +
          's.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))\n' +
          "s.close()\n",
        payload,
      ],
      (error) => (error ? reject(error) : resolve()),
    )
  })
}

test("two external writes before a checkpoint merge without duplicating the first", async () => {
  const f = await fixture({ revalidateMs: 45000, externalPollMs: 100 })
  active.add(f)
  const client = provider({
    cookie: await login(f.auth, f.owner.actor.email),
    name: `issue:${f.issueId}`,
  })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (row) => row !== undefined,
  )
  f.hub.hocuspocus.configuration.debounce = 60000
  f.hub.hocuspocus.configuration.maxDebounce = 60000
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: f.issueId,
    description: "base A",
    expectedDescriptionHash: await contentHash("base"),
  })
  await waitFor(
    () => xmlText(client.document),
    (text) => text.includes("base A"),
  )
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: f.issueId,
    description: "base A B",
    expectedDescriptionHash: await contentHash("base A"),
  })
  await waitFor(
    () => collabStateToMarkdown(Y.encodeStateAsUpdate(client.document)),
    (markdown) => markdown === "base A B",
  )
  f.hub.hocuspocus.flushPendingStores()
  await waitFor(
    () => f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }),
    (row) => row?.description === "base A B",
  )
}, 30000)

test("a live edit between two external writes is kept without duplication", async () => {
  const f = await fixture({ revalidateMs: 45000, externalPollMs: 100 })
  active.add(f)
  const client = provider({
    cookie: await login(f.auth, f.owner.actor.email),
    name: `issue:${f.issueId}`,
  })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (row) => row !== undefined,
  )
  f.hub.hocuspocus.configuration.debounce = 60000
  f.hub.hocuspocus.configuration.maxDebounce = 60000
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: f.issueId,
    description: "base A",
    expectedDescriptionHash: await contentHash("base"),
  })
  await waitFor(
    () => xmlText(client.document),
    (text) => text.includes("base A"),
  )
  appendText(client.document, " live")
  await waitFor(
    () =>
      f.hub.hocuspocus.documents
        .get(`issue:${f.issueId}`)
        ?.getXmlFragment("default")
        .toString(),
    (text) => text?.includes(" live") === true,
  )
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: f.issueId,
    description: "base A B",
    expectedDescriptionHash: await contentHash("base A"),
  })
  await waitFor(
    () => collabStateToMarkdown(Y.encodeStateAsUpdate(client.document)),
    (markdown) => markdown.includes(" live") && markdown.includes(" A B"),
  )
  const markdown = collabStateToMarkdown(Y.encodeStateAsUpdate(client.document))
  // Every word once: the base, both external tails and the live edit.
  expect(markdown).toBe("base A B live")
  f.hub.hocuspocus.flushPendingStores()
  await waitFor(
    () => f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }),
    (row) => row?.description === markdown,
  )
}, 30000)

test("a failed checkpoint CAS followed by an external write does not duplicate", async () => {
  const f = await fixture({ revalidateMs: 45000, externalPollMs: 100 })
  active.add(f)
  const client = provider({
    cookie: await login(f.auth, f.owner.actor.email),
    name: `issue:${f.issueId}`,
  })
  await waitSynced(client.client)
  await waitFor(
    () =>
      f.db.query.collabDocument.findFirst({
        where: eq(collabDocument.targetId, f.issueId),
      }),
    (row) => row !== undefined,
  )
  f.hub.hocuspocus.configuration.debounce = 60000
  f.hub.hocuspocus.configuration.maxDebounce = 60000
  await updateIssueContent(f.db, {
    actor: f.owner.actor,
    issueId: f.issueId,
    description: "base A",
    expectedDescriptionHash: await contentHash("base"),
  })
  const realCheckpoint = collabDomain.checkpointIssueCollab
  const checkpoint = vi
    .spyOn(collabDomain, "checkpointIssueCollab")
    .mockImplementation(async (db, actor, input) => {
      if (input.observedDescription === "base A") {
        // The external write lands between the room's read and the CAS.
        await updateIssueContent(db, {
          actor,
          issueId: f.issueId,
          description: "base A B",
          expectedDescriptionHash: await contentHash("base A"),
        })
        throw new ConflictError("errors.common.staleContent")
      }
      return realCheckpoint(db, actor, input)
    })
  try {
    // The external poll merges "base A" into the live document and schedules
    // the checkpoint. Wait for the merge, then run the checkpoint explicitly:
    // its mocked CAS refusal and retry happen inside the store, and the test
    // must not rely on a connection closing to trigger the store.
    await waitFor(
      () => collabStateToMarkdown(Y.encodeStateAsUpdate(client.document)),
      (markdown) => markdown === "base A",
    )
    f.hub.hocuspocus.flushPendingStores()
    await waitFor(
      () => collabStateToMarkdown(Y.encodeStateAsUpdate(client.document)),
      (markdown) => markdown === "base A B",
    )
    await waitFor(
      () => f.db.query.issue.findFirst({ where: eq(issue.id, f.issueId) }),
      (row) => row?.description === "base A B",
    )
    const mergedHash = await contentHash("base A B")
    await waitFor(
      () =>
        f.db.query.collabDocument.findFirst({
          where: eq(collabDocument.targetId, f.issueId),
        }),
      (row) => row?.baseMarkdownHash === mergedHash,
    )
  } finally {
    checkpoint.mockRestore()
  }
}, 30000)

test("aborted upgrades (partial request, close and RST during refuse and auth) keep the hub up", async () => {
  const f = await fixture({ revalidateMs: 45000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const request = (headers: Record<string, string>) => {
    const lines = [
      `GET /collab HTTP/1.1`,
      `Host: 127.0.0.1:${PORT}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
    ]
    for (const [name, value] of Object.entries(headers))
      lines.push(`${name}: ${value}`)
    return lines.join("\r\n")
  }
  // Truncated upgrade requests, aborted before the headers complete.
  for (let round = 0; round < 4; round++)
    await rawUpgradeAbort(
      `${request({ Cookie: cookie, Origin: APP_URL })}\r\n`,
      { delayMs: 30 },
    )
  if (PYTHON_RST_AVAILABLE) {
    // Hard RSTs inside the window the hub holds the raw socket: the origin
    // refuse and the async authenticateUpgrade. The window is short, so the
    // rounds stagger their sleeps to land inside it (a 0 ms RST arrives
    // ~1 ms after the request, inside the authentication read).
    for (const sleepMs of [0, 0, 2, 4, 6, 8]) {
      await rstUpgradeAbort(
        `${request({ Cookie: cookie, Origin: APP_URL })}\r\n\r\n`,
        sleepMs,
      )
      await rstUpgradeAbort(
        request({ Cookie: cookie, Origin: "https://evil.example" }) +
          "\r\n\r\n",
        sleepMs,
      )
    }
  } else {
    // Without a hard RST, a plain close inside the window is the closest
    // abort: runtimes still must keep the hub up.
    for (let round = 0; round < 4; round++) {
      await Promise.all([
        rawUpgradeAbort(
          request({ Cookie: cookie, Origin: "https://evil.example" }) +
            "\r\n\r\n",
          { delayMs: 5 },
        ),
        rawUpgradeAbort(
          `${request({ Cookie: cookie, Origin: APP_URL })}\r\n\r\n`,
          { delayMs: 5 },
        ),
      ])
    }
  }
  const health = await fetch(`http://127.0.0.1:${PORT}/collab/health`)
  expect(health.status).toBe(200)
  expect(await health.text()).toBe("ok")
  expect(await upgradeStatus(cookie, { Origin: APP_URL })).toBe(101)
}, 60000)

test("every authentication re-checks the database and 21 auths in 10 s close the socket", async () => {
  const queries: string[] = []
  const f = await fixture({
    revalidateMs: 45000,
    onQuery: (query) => queries.push(query),
  })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const name = `issue:${f.issueId}`
  const sessionQueries = () =>
    queries.filter((query) => query.includes('from "session"')).length
  const before = sessionQueries()
  // One socket authorizes one document; the authorization is never cached
  // for the socket's life, so a re-authentication after the document
  // connection is dropped re-checks the database.
  const socket = await rawCollabSocket(cookie)
  socket.send(authFrame(name))
  await waitFor(
    () => f.hub.hocuspocus.documents.get(name)?.getConnectionsCount(),
    (count) => count === 1,
  )
  // The first authorization of a fresh document costs two session reads:
  // the authorization itself and the document load's revalidation.
  const afterFirst = sessionQueries()
  expect(afterFirst).toBe(before + 2)
  const connections =
    f.hub.hocuspocus.documents.get(name)?.getConnections() ?? []
  expect(connections).toHaveLength(1)
  const connection = connections[0]
  // Closing the last connection runs the pending seed store (one
  // revalidation) and unloads the document, whatever the close lands in the
  // store's debounce window.
  connection.close({ code: 4403, reason: "test close" })
  await waitFor(
    () => f.hub.hocuspocus.documents.size,
    (count) => count === 0,
  )
  // Re-authentication on the same socket goes back to the database: the
  // authorization's session read plus the load's revalidation, on top of
  // the close's seed-store revalidation. A cached grant would cost only the
  // load's revalidation (one fewer session read) and would survive a
  // revocation.
  socket.send(authFrame(name))
  await waitFor(
    () => f.hub.hocuspocus.documents.get(name)?.getConnectionsCount(),
    (count) => count === 1,
  )
  expect(sessionQueries()).toBe(afterFirst + 3)
  socket.close()
  // A second socket floods 21 fresh document names in one 10 s window: the
  // first 20 each cost one authorization, the 21st closes the socket.
  const flood = await rawCollabSocket(cookie)
  const floodBefore = sessionQueries()
  let close: { code: number; reason: string } | undefined
  flood.on("close", (code, reason) => {
    close = { code, reason: reason.toString() }
  })
  for (let i = 0; i < 21; i++) flood.send(authFrame(`issue:missing-${i}`))
  await waitFor(
    () => close,
    (value) => value !== undefined,
    5000,
  )
  expect(close).toEqual({ code: 4403, reason: "collab.tooManyRequests" })
  expect(sessionQueries()).toBe(floodBefore + 20)
  flood.terminate()
  // The limit is per 10 s window, not global: 10 + 12 across a reset stays
  // open, and the 21st of the second window closes.
  const windowed = await rawCollabSocket(cookie)
  let windowedClose: { code: number; reason: string } | undefined
  windowed.on("close", (code, reason) => {
    windowedClose = { code, reason: reason.toString() }
  })
  for (let i = 0; i < 10; i++) windowed.send(authFrame(`issue:window-${i}`))
  await new Promise((resolve) => setTimeout(resolve, 10_500))
  for (let i = 0; i < 12; i++) windowed.send(authFrame(`issue:window-${i}`))
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(windowedClose).toBeUndefined()
  for (let i = 0; i < 9; i++) windowed.send(authFrame(`issue:window-${i}`))
  await waitFor(
    () => windowedClose,
    (value) => value !== undefined,
    5000,
  )
  expect(windowedClose).toEqual({
    code: 4403,
    reason: "collab.tooManyRequests",
  })
  windowed.terminate()
}, 60000)

for (const variant of ["workspace removal", "session revocation"] as const) {
  test(`an idle socket re-authenticates against the database after ${variant}`, async () => {
    const refused: Array<{ reason?: string }> = []
    const f = await fixture({
      revalidateMs: 2000,
      logger: (entry) => {
        if (entry.type === "refused") refused.push(entry as { reason?: string })
      },
    })
    active.add(f)
    const ownerCookie = await login(f.auth, f.owner.actor.email)
    const memberCookie = await login(f.auth, f.member.email)
    const name = `issue:${f.issueId}`
    const keeper = provider({ cookie: ownerCookie, name })
    await waitSynced(keeper.client)
    // The member authorizes the document, then the document connection is
    // closed while the socket stays open (an idle tab).
    const socket = await rawCollabSocket(memberCookie)
    socket.send(authFrame(name))
    await waitFor(
      () => f.hub.hocuspocus.documents.get(name)?.getConnectionsCount(),
      (count) => count === 2,
    )
    const connections =
      f.hub.hocuspocus.documents.get(name)?.getConnections() ?? []
    expect(connections).toHaveLength(2)
    // The owner's connection was created first; the last one is the member's.
    connections[connections.length - 1].close({
      code: 4403,
      reason: "test close",
    })
    await waitFor(
      () => f.hub.hocuspocus.documents.get(name)?.getConnectionsCount(),
      (count) => count === 1,
    )
    if (variant === "workspace removal") {
      await removeMember(f.db, {
        actor: f.owner.actor,
        userId: f.member.userId,
      })
    } else {
      await f.db.delete(session).where(eq(session.userId, f.member.userId))
    }
    // Two revalidation windows pass (1 s each); the removed member no longer
    // holds a connection, so no check of theirs is scheduled.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const live = f.hub.hocuspocus.documents.get(name)
    if (!live) throw new Error("missing live document")
    appendText(keeper.document, " after-revocation")
    await waitFor(
      () => xmlText(live),
      (text) => text.includes(" after-revocation"),
      5000,
    )
    // The member re-authenticates on the still-open socket: the grant is
    // re-checked against the database and refused, not replayed from any
    // socket-scoped cache.
    refused.length = 0
    socket.send(authFrame(name))
    await waitFor(
      () => refused,
      (entries) => entries.some((entry) => entry.reason === "collab.forbidden"),
      5000,
    )
    // The refusal grants nothing: the owner's connection is still the only
    // one, and the owner keeps working.
    expect(f.hub.hocuspocus.documents.get(name)?.getConnectionsCount()).toBe(1)
    expect(keeper.client.synced).toBe(true)
    // A fresh socket of the same user is refused as well: either the
    // upgrade itself is refused or the document grant re-checks the
    // database and finds nothing.
    let freshRefused = false
    try {
      const fresh = await rawCollabSocket(memberCookie)
      fresh.send(authFrame(name))
      await new Promise((resolve) => setTimeout(resolve, 750))
      freshRefused = refused.some(
        (entry) => entry.reason === "collab.forbidden",
      )
      fresh.terminate()
    } catch {
      freshRefused = true
    }
    expect(f.hub.hocuspocus.documents.get(name)?.getConnectionsCount()).toBe(1)
    expect(freshRefused).toBe(true)
    socket.close()
    destroyProvider(keeper)
  }, 30_000)
}

test("a burst of 60 document updates within 2 s closes the socket", async () => {
  const f = await fixture({ revalidateMs: 45_000 })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const name = `issue:${f.issueId}`
  const a = provider({ cookie, name })
  await waitSynced(a.client)
  const live = f.hub.hocuspocus.documents.get(name)
  if (!live) throw new Error("missing live document")
  const raw = await rawCollabSocket(cookie)
  const writer = new Y.Doc()
  let known: Uint8Array = new Uint8Array()
  let serverStep2 = false
  let close: { code: number; reason: string } | undefined
  raw.on("message", (frame) => {
    const decoder = decoding.createDecoder(frame as Uint8Array)
    if (decoding.readVarString(decoder) !== name) return
    if (decoding.readVarUint(decoder) !== MessageType.Sync) return
    const step = decoding.readVarUint(decoder)
    if (step === messageYjsSyncStep1) {
      const serverVector = decoding.readVarUint8Array(decoder)
      const encoder = encoding.createEncoder()
      encoding.writeVarString(encoder, name)
      encoding.writeVarUint(encoder, MessageType.Sync)
      encoding.writeVarUint(encoder, messageYjsSyncStep2)
      encoding.writeVarUint8Array(
        encoder,
        Y.encodeStateAsUpdate(writer, serverVector),
      )
      raw.send(encoding.toUint8Array(encoder))
    } else if (step === messageYjsSyncStep2) {
      Y.applyUpdate(writer, decoding.readVarUint8Array(decoder))
      serverStep2 = true
    } else if (step === messageYjsUpdate) {
      Y.applyUpdate(writer, decoding.readVarUint8Array(decoder))
    }
  })
  raw.on("close", (code, reason) => {
    close = { code, reason: reason.toString() }
  })
  try {
    raw.send(authFrame(name))
    {
      const encoder = encoding.createEncoder()
      encoding.writeVarString(encoder, name)
      encoding.writeVarUint(encoder, MessageType.Sync)
      encoding.writeVarUint(encoder, messageYjsSyncStep1)
      encoding.writeVarUint8Array(encoder, Y.encodeStateVector(writer))
      raw.send(encoding.toUint8Array(encoder))
    }
    await waitFine(
      () => serverStep2,
      (done) => done,
    )
    // The handshake completed against the live document: the client's base
    // vector now matches the server's state, so every later diff is an
    // honest update on top of it (and is refused only by the rate).
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(live))
    known = Y.encodeStateVector(writer)
    await waitFor(
      () => f.hub.hocuspocus.documents.get(name)?.getConnectionsCount(),
      (count) => count === 2,
    )
    // Step 1 of the protocol is free; every update message counts against
    // the per-connection window (50 per 2 s).
    for (let i = 0; i < 60; i += 1) {
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.insert(0, [new Y.XmlText(`f${i}`)])
      writer
        .getXmlFragment("default")
        .insert(writer.getXmlFragment("default").length, [paragraph])
      const encoder = encoding.createEncoder()
      encoding.writeVarString(encoder, name)
      encoding.writeVarUint(encoder, MessageType.Sync)
      encoding.writeVarUint(encoder, messageYjsUpdate)
      encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(writer, known))
      known = Y.encodeStateVector(writer)
      raw.send(encoding.toUint8Array(encoder))
    }
    await waitFor(
      () => close,
      (value) => value !== undefined,
      5000,
    )
    expect(close).toEqual({
      code: 4403,
      reason: "collab.tooManyRequests",
    })
    // The flooded document was refused: the victim keeps the original
    // content (none of the burst's last paragraphs reached it).
    const text = xmlText(a.document)
    expect(text).not.toContain("f59")
  } finally {
    raw.terminate()
    writer.destroy()
    destroyProvider(a)
  }
}, 30_000)

test("a full revalidation queue still closes a removed member (fail-closed)", async () => {
  const entries: Array<{ key?: string; type: string }> = []
  const f = await fixture({
    revalidateMs: 400,
    logger: (entry) => entries.push(entry as never),
  })
  active.add(f)
  const ownerCookie = await login(f.auth, f.owner.actor.email)
  const memberCookie = await login(f.auth, f.member.email)
  const thirdCookie = await login(f.auth, f.third.email)
  const name = `issue:${f.issueId}`
  const keeper = provider({ cookie: ownerCookie, name })
  await waitSynced(keeper.client)
  // Sink connections whose revalidation checks never settle: eight per
  // round, abandoned at the 400 ms deadline, accumulating until the queue
  // reaches the 32-abandoned cap. Each socket closes after a couple of
  // indeterminate rounds, so the cap may need more than one cycle; the
  // loop stops as soon as a skipped round is logged.
  for (let cycle = 0; cycle < 8; cycle += 1) {
    const skipped = entries.filter(
      (entry) => entry.key === "collab.revalidationSkipped",
    ).length
    if (skipped > 0) break
    const sink = await rawCollabSocket(thirdCookie)
    for (let i = 0; i < 8; i += 1) sink.send(authFrame(`${name}\u0000sink${i}`))
    hungRevalidationUsers.add(f.third.userId)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    hungRevalidationUsers.delete(f.third.userId)
    sink.terminate()
  }
  expect(
    entries.filter((entry) => entry.key === "collab.revalidationSkipped")
      .length,
  ).toBeGreaterThanOrEqual(1)
  // The victim of a later revocation: the member, connected now.
  const memberCloses: string[] = []
  const member = provider({
    cookie: memberCookie,
    name,
    onClose: ({ event }) => memberCloses.push(event.reason),
  })
  await waitSynced(member.client)
  await removeMember(f.db, {
    actor: f.owner.actor,
    userId: f.member.userId,
  })
  const removedAt = Date.now()
  await waitFor(
    () => memberCloses,
    (reasons) => reasons.length > 0,
    15_000,
  )
  expect(Date.now() - removedAt).toBeLessThan(15_000)
  expect(memberCloses).toContain("collab.forbidden")
  destroyProvider(keeper)
  destroyProvider(member)
}, 60_000)

test("a store failure reaches the client and the next store confirms it once with stored", async () => {
  const payloads: string[] = []
  const entries: CollabLog[] = []
  const f = await fixture({
    logger: (entry) => entries.push(entry),
    storeDebounceMs: 100,
    storeMaxDebounceMs: 100,
  })
  active.add(f)
  const cookie = await login(f.auth, f.owner.actor.email)
  const client = provider({
    cookie,
    name: `issue:${f.issueId}`,
    onStateless: ({ payload: value }) => {
      payloads.push(value)
    },
  })
  await waitSynced(client.client)
  // The seed store (first visitor, no edit) is persisted before the
  // failing store below: its checkpoint log is the boundary.
  await waitFor(
    () => entries.some((entry) => entry.type === "checkpoint"),
    (found) => found,
    10_000,
  )
  const store = vi.spyOn(collabContent, "collabStateToMarkdown")
  store.mockImplementation(() => {
    throw new Error("synthetic conversion failure")
  })
  try {
    appendText(client.document, " failed")
    // The failing store reports its generic error to the clients.
    await waitFor(
      () => payloads,
      (values) => values.length > 0,
      10_000,
    )
  } finally {
    store.mockRestore()
  }
  expect(JSON.parse(payloads[0])).toEqual({
    key: "errors.common.unknown",
    type: "error",
  })
  // The next store succeeds: the acknowledged recovery reaches the client
  // exactly once, after the write.
  appendText(client.document, " recovered")
  await waitFor(
    () => payloads,
    (values) => values.length > 1,
    10_000,
  )
  expect(JSON.parse(payloads[1])).toEqual({ type: "stored" })
  expect(
    await f.db
      .select({ description: issue.description })
      .from(issue)
      .where(eq(issue.id, f.issueId)),
  ).toEqual([{ description: "base failed recovered" }])
  // A store with no prior failure acknowledges nothing: the write is
  // persisted and no further stateless message is sent.
  appendText(client.document, " again")
  await waitFor(
    () =>
      f.db
        .select({ description: issue.description })
        .from(issue)
        .where(eq(issue.id, f.issueId)),
    (rows) => rows[0]?.description === "base failed recovered again",
  )
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect(payloads).toHaveLength(2)
  destroyProvider(client)
}, 30_000)

test("a cached state that is invalid as a state is refused and the room reseeds from the Markdown (E1/H1)", async () => {
  // The cache gate (validCollabCache) runs on the row's state when the room
  // loads: a state that decodes and applies fine but is invalid as a state
  // (a row written before a newer content rule) is treated as no cache —
  // the room seeds from the Markdown, which is the canonical text, so
  // nothing is lost, and one collab.cacheInvalid log is written per load.
  // Each case isolates one rule the whole-state check enforces.
  const lineage = "lineage"
  const baseHash = await contentHash("base") // the fixture issue description
  const deepList = (doc: Y.Doc, levels: number) => {
    // bulletList > listItem > paragraph per level: levels n give a maximum
    // depth of 2n+1 (n=31 → 63 stays inside COLLAB_MAX_DEPTH, n=32 → 65
    // does not), the same shape the incremental depth gate (F6) refuses.
    const top = new Y.XmlElement("bulletList")
    let list = top
    for (let d = 0; d < levels; d++) {
      const li = new Y.XmlElement("listItem")
      const p = new Y.XmlElement("paragraph")
      p.insert(0, [new Y.XmlText(`d${d}`)])
      li.insert(0, [p])
      list.insert(0, [li])
      if (d < levels - 1) {
        const next = new Y.XmlElement("bulletList")
        li.insert(1, [next])
        list = next
      }
    }
    doc.getXmlFragment("default").insert(1, [top])
  }
  const poisonState = (mutate: (doc: Y.Doc) => void): Buffer => {
    const doc = new Y.Doc()
    try {
      const paragraph = new Y.XmlElement("paragraph")
      paragraph.insert(0, [new Y.XmlText("base")])
      doc.getXmlFragment("default").insert(0, [paragraph])
      doc.getMap("cinzel").set("generation", lineage)
      mutate(doc)
      return Buffer.from(Y.encodeStateAsUpdate(doc))
    } finally {
      doc.destroy()
    }
  }
  const cases: [string, Buffer][] = [
    [
      "a __proto__ element attribute",
      poisonState((doc) => {
        const paragraph = doc.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        paragraph.setAttribute("__proto__", "evil")
      }),
    ],
    [
      "a __proto__ text format",
      poisonState((doc) => {
        const paragraph = doc.getXmlFragment("default").get(0)
        if (!(paragraph instanceof Y.XmlElement))
          throw new Error("missing paragraph")
        const text = paragraph.get(0) as Y.XmlText
        // An object literal cannot create a "__proto__" own key (the
        // literal syntax is the prototype setter), so the attribute is
        // defined the way a decoded ContentFormat struct carries it.
        const attrs: Record<string, unknown> = {}
        Object.defineProperty(attrs, "__proto__", {
          value: "evil",
          enumerable: true,
        })
        text.format(0, text.length, attrs)
      }),
    ],
    ["a depth-65 list chain", poisonState((doc) => deepList(doc, 32))],
    [
      "a heading level outside the attribute table",
      poisonState((doc) => {
        const heading = new Y.XmlElement("heading")
        // A string level is not a value the incremental path admits for the
        // heading's level attribute (a number in the table), so the
        // whole-state check refuses the state.
        heading.setAttribute("level", String(2 ** 27))
        heading.insert(0, [new Y.XmlText("deep")])
        doc.getXmlFragment("default").insert(1, [heading])
      }),
    ],
    [
      "a foreign share root",
      poisonState((doc) => {
        doc.getMap("evil").set("x", "y")
      }),
    ],
    [
      "an out-of-schema node type",
      poisonState((doc) => {
        doc
          .getXmlFragment("default")
          .insert(1, [new Y.XmlElement("notARealNode")])
      }),
    ],
    [
      "extra metadata beyond the generation",
      poisonState((doc) => {
        doc.getMap("cinzel").set("extra", "x")
      }),
    ],
    [
      "a wrong generation",
      poisonState((doc) => {
        doc.getMap("cinzel").set("generation", "other")
      }),
    ],
    [
      "a state that needs missing history (pending structs)",
      (() => {
        const doc = new Y.Doc()
        try {
          const fragment = doc.getXmlFragment("default")
          const first = new Y.XmlElement("paragraph")
          first.insert(0, [new Y.XmlText("first")])
          fragment.insert(0, [first])
          doc.getMap("cinzel").set("generation", lineage)
          // The first paragraph stays in the base vector, so the encoded
          // update names it only through the pending leftStart of the
          // second paragraph.
          const vector = Y.encodeStateVector(doc)
          const second = new Y.XmlElement("paragraph")
          second.insert(0, [new Y.XmlText("later")])
          fragment.insert(1, [second])
          return Buffer.from(Y.encodeStateAsUpdate(doc, vector))
        } finally {
          doc.destroy()
        }
      })(),
    ],
  ]
  for (const [label, state] of cases) {
    const entries: CollabLog[] = []
    const f = await fixture({ logger: (entry) => entries.push(entry) })
    active.add(f)
    await f.db.insert(collabDocument).values({
      targetType: "issue",
      targetId: f.issueId,
      workspaceId: f.owner.workspaceId,
      state,
      generation: lineage,
      baseMarkdownHash: baseHash,
      updatedAt: new Date(),
    })
    const client = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `issue:${f.issueId}`,
    })
    await waitSynced(client.client)
    // The room seeded from the Markdown, not the cached (invalid) state:
    // the live document is the fresh seed of the description.
    const live = f.hub.hocuspocus.documents.get(`issue:${f.issueId}`)
    if (!live) throw new Error("missing live document")
    const seed = markdownToCollabState("base")
    if (!seed.ok) throw new Error("missing seed")
    const seedDoc = new Y.Doc()
    try {
      Y.applyUpdate(seedDoc, seed.update)
      // The content, not the update bytes: the live document's structs carry
      // the hub document's client id, the seed's carry its own, so the same
      // content encodes differently in the two.
      expect(yDocToProsemirrorJSON(live, "default"), label).toEqual(
        yDocToProsemirrorJSON(seedDoc, "default"),
      )
    } finally {
      seedDoc.destroy()
    }
    // One cacheInvalid log per load, naming the issue.
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" &&
          entry.key === "collab.cacheInvalid" &&
          entry.issueId === f.issueId,
      ),
      label,
    ).toHaveLength(1)
    destroyProvider(client)
  }
  // The valid control: a cached state that is a valid state (a 63-deep
  // list chain) is used as-is, and no cacheInvalid log is written.
  {
    const entries: CollabLog[] = []
    const f = await fixture({ logger: (entry) => entries.push(entry) })
    active.add(f)
    const state = poisonState((doc) => deepList(doc, 31))
    await f.db.insert(collabDocument).values({
      targetType: "issue",
      targetId: f.issueId,
      workspaceId: f.owner.workspaceId,
      state,
      generation: lineage,
      baseMarkdownHash: baseHash,
      updatedAt: new Date(),
    })
    const client = provider({
      cookie: await login(f.auth, f.owner.actor.email),
      name: `issue:${f.issueId}`,
    })
    await waitSynced(client.client)
    const live = f.hub.hocuspocus.documents.get(`issue:${f.issueId}`)
    if (!live) throw new Error("missing live document")
    // Buffer for Buffer: the live encode is a Uint8Array and vitest's
    // toEqual does not treat a Buffer and a Uint8Array with equal bytes as
    // the same value.
    expect(Buffer.from(Y.encodeStateAsUpdate(live))).toEqual(state)
    expect(xmlText(live)).toContain("d15")
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" && entry.key === "collab.cacheInvalid",
      ),
    ).toHaveLength(0)
    destroyProvider(client)
  }
}, 120_000)

test("an undecodable cached state reseeds the room from the Markdown instead of answering collab.forbidden", async () => {
  const entries: CollabLog[] = []
  const f = await fixture({ logger: (entry) => entries.push(entry) })
  active.add(f)
  await f.db.insert(collabDocument).values({
    targetType: "issue",
    targetId: f.issueId,
    workspaceId: f.owner.workspaceId,
    state: Buffer.from([255]),
    generation: "lineage",
    baseMarkdownHash: await contentHash("base"),
    updatedAt: new Date(),
  })
  let failed = ""
  const client = provider({
    cookie: await login(f.auth, f.owner.actor.email),
    name: `issue:${f.issueId}`,
    onAuthenticationFailed: ({ reason }) => {
      failed = reason
    },
  })
  try {
    await waitFor(
      () => (client.client.synced ? "synced" : failed),
      (state) => state !== "",
      15_000,
    )
    expect(client.client.synced).toBe(true)
    expect(failed).toBe("")
    // The live document is the fresh seed of the canonical description.
    expect(xmlText(client.document)).toContain("base")
    expect(
      entries.filter(
        (entry) =>
          entry.type === "failure" &&
          entry.key === "collab.cacheInvalid" &&
          entry.issueId === f.issueId,
      ),
    ).toHaveLength(1)
  } finally {
    destroyProvider(client)
  }
}, 20_000)
