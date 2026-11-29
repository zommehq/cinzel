import { eq } from "drizzle-orm"
import { beforeEach, describe, expect, test, vi } from "vitest"
import {
  checkpointIssueCollab,
  listPendingIssueCollab,
} from "@/server/commands/collab-document"
import { createIssue } from "@/server/commands/issue"
import { issue, session, user } from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { createCollabAccess } from "./access"

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }))
vi.mock("@/server/auth", () => ({
  createAuth: () => ({ api: { getSession } }),
}))

const ENV = {
  APP_URL: "https://cinzel.example",
  BETTER_AUTH_SECRET: "collab-test-secret-01234567890123456789",
  DATABASE_URL: "file:collab-access-test",
  ENV: "production",
  TRUSTED_ORIGINS: "https://cinzel.example",
}
const NOW = new Date("2026-10-29T13:00:00Z")

async function fixture() {
  const db = createMemoryDb()
  const owner = await seedOwner(db, { now: NOW })
  const created = await createIssue(db, {
    actor: owner.actor,
    teamId: owner.teamId,
    title: "collab",
    description: "base",
    now: NOW,
  })
  const sessionId = "session-collab-owner"
  await db.insert(session).values({
    createdAt: NOW,
    expiresAt: new Date(Date.now() + 60_000),
    id: sessionId,
    token: "token-collab-owner",
    updatedAt: NOW,
    userId: owner.userId,
  })
  getSession.mockResolvedValue({
    session: { id: sessionId },
    user: { id: owner.userId, kind: "human" },
  })
  return { db, issueId: created.id, owner, sessionId }
}

beforeEach(() => getSession.mockReset())

describe("createCollabAccess.authenticate", () => {
  test("authenticates a trusted human session and opens the issue", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const headers = new Headers({
      cookie: "cinzel.session_token=opaque",
      origin: "https://cinzel.example",
    })

    const result = await access.authenticate(`issue:${f.issueId}`, headers)

    expect(result.context).toEqual({
      issueId: f.issueId,
      sessionId: f.sessionId,
      userId: f.owner.userId,
      workspaceId: f.owner.workspaceId,
    })
    expect(result.opened.readOnly).toBe(false)
    expect(getSession).toHaveBeenCalledWith({
      headers,
      query: { disableCookieCache: true },
    })
  })

  test.each([
    ["", "collab.forbidden"],
    ["https://evil.example", "collab.forbidden"],
    ["null", "collab.forbidden"],
    ["https://cinzel.example.evil.test", "collab.forbidden"],
    ["https://cinzel.example@evil.test", "collab.forbidden"],
    ["https://cinzel.example:444", "collab.forbidden"],
    ["not a URL", "collab.forbidden"],
  ])("rejects origin %s before session lookup", async (origin, reason) => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    await expect(
      access.authenticate(
        `issue:${f.issueId}`,
        new Headers(origin ? { origin } : {}),
      ),
    ).rejects.toEqual({ reason })
    expect(getSession).not.toHaveBeenCalled()
  })

  test.each([
    ["issue", "collab.forbidden"],
    ["issue:a:b", "collab.forbidden"],
    ["issue:a/b", "collab.forbidden"],
    ["issue:with space", "collab.forbidden"],
    ["issue:a?query", "collab.forbidden"],
    ["issue:a#fragment", "collab.forbidden"],
  ])("rejects malformed document %s", async (documentName, reason) => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    await expect(
      access.authenticate(documentName, new Headers({ origin: ENV.APP_URL })),
    ).rejects.toEqual({ reason })
    expect(getSession).toHaveBeenCalledWith({
      headers: expect.any(Headers),
      query: { disableCookieCache: true },
    })
  })

  test("rejects absent sessions, API keys and agents with stable reasons", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    getSession.mockResolvedValueOnce(null)
    await expect(
      access.authenticate(
        `issue:${f.issueId}`,
        new Headers({ origin: ENV.APP_URL }),
      ),
    ).rejects.toEqual({ reason: "collab.unauthenticated" })

    getSession.mockResolvedValueOnce(null)
    await expect(
      access.authenticate(
        `issue:${f.issueId}`,
        new Headers({ authorization: "Bearer agent-key", origin: ENV.APP_URL }),
      ),
    ).rejects.toEqual({ reason: "collab.unauthenticated" })

    getSession.mockResolvedValueOnce({
      session: { id: f.sessionId },
      user: { id: f.owner.userId, kind: "agent" },
    })
    await f.db
      .update(user)
      .set({ kind: "agent" })
      .where(eq(user.id, f.owner.userId))
    await expect(
      access.authenticate(
        `issue:${f.issueId}`,
        new Headers({ origin: ENV.APP_URL }),
      ),
    ).rejects.toEqual({ reason: "collab.unauthenticated" })
  })

  test("hides missing and cross-workspace issues behind forbidden", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    await expect(
      access.authenticate(
        "issue:missing",
        new Headers({ origin: ENV.APP_URL }),
      ),
    ).rejects.toEqual({ reason: "collab.forbidden" })

    const outsider = await seedOwner(f.db, { now: NOW })
    getSession.mockResolvedValueOnce({
      session: { id: f.sessionId },
      user: { id: outsider.userId, kind: "human" },
    })
    await expect(
      access.authenticate(
        `issue:${f.issueId}`,
        new Headers({ origin: ENV.APP_URL }),
      ),
    ).rejects.toEqual({ reason: "collab.forbidden" })
  })
})

describe("createCollabAccess.revalidate", () => {
  test("requires a live session owned by the original user", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `issue:${f.issueId}`,
      new Headers({ origin: ENV.APP_URL }),
    )
    const result = await access.revalidate(authenticated.context)
    expect(result.opened.readOnly).toBe(false)

    await f.db.delete(session).where(eq(session.id, f.sessionId))
    await expect(access.revalidate(authenticated.context)).rejects.toEqual({
      reason: "collab.forbidden",
    })
  })

  test("returns readOnly when the issue becomes archived or deleted", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `issue:${f.issueId}`,
      new Headers({ origin: ENV.APP_URL }),
    )
    await f.db
      .update(issue)
      .set({ archivedAt: NOW })
      .where(eq(issue.id, f.issueId))
    expect(
      (await access.revalidate(authenticated.context)).opened.readOnly,
    ).toBe(true)
  })

  test("rejects a member removed or banned after opening", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `issue:${f.issueId}`,
      new Headers({ origin: ENV.APP_URL }),
    )
    await f.db
      .update(user)
      .set({ banned: true })
      .where(eq(user.id, f.owner.userId))
    await expect(access.revalidate(authenticated.context)).rejects.toEqual({
      reason: "collab.forbidden",
    })
  })

  test("rejects a session whose human was promoted to an agent", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `issue:${f.issueId}`,
      new Headers({ origin: ENV.APP_URL }),
    )
    await f.db
      .update(user)
      .set({ kind: "agent" })
      .where(eq(user.id, f.owner.userId))
    await expect(access.revalidate(authenticated.context)).rejects.toEqual({
      reason: "collab.forbidden",
    })
  })
})

test("lists only issue documents with pending finalization", async () => {
  const f = await fixture()
  expect(await listPendingIssueCollab(f.db)).toEqual([])
  await checkpointIssueCollab(f.db, f.owner.actor, {
    contributorUserIds: [f.owner.userId],
    description: "changed",
    generation: "generation-1",
    issueId: f.issueId,
    mentionInserters: {},
    observedDescription: "base",
    state: Buffer.from([1, 2]),
    now: NOW,
  })
  expect(await listPendingIssueCollab(f.db)).toEqual([f.issueId])
})
