import { and, eq } from "drizzle-orm"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { createArtifact } from "@/server/commands/artifact"
import {
  checkpointArtifactCollab,
  listPendingArtifactCollab,
} from "@/server/commands/collab-artifact"
import {
  checkpointIssueCollab,
  listPendingIssueCollab,
} from "@/server/commands/collab-document"
import { createInitiative } from "@/server/commands/initiative"
import { createIssue } from "@/server/commands/issue"
import { createProject } from "@/server/commands/project"
import {
  artifact,
  issue,
  project,
  session,
  user,
  workspaceMembership,
} from "@/server/db/schema"
import { createMemoryDb, seedOwner } from "@/server/test/memory-db"
import { createCollabAccess, parseCollabDocument } from "./access"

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
  const createdProject = await createProject(db, {
    actor: owner.actor,
    description: "base",
    name: "collab project",
    now: NOW,
  })
  const createdInitiative = await createInitiative(db, {
    actor: owner.actor,
    description: "base",
    name: "collab initiative",
    now: NOW,
  })
  const createdArtifact = await createArtifact(db, owner.actor, {
    bodyMarkdown: "base body",
    kind: "doc",
    title: "collab document",
    now: NOW,
  })
  // A second workspace, with a project and a document of its own: the
  // cross-workspace and the same-id-two-kinds cases both need targets the
  // owner must not see.
  const outsider = await seedOwner(db, { now: NOW })
  const foreign = await createProject(db, {
    actor: outsider.actor,
    name: "foreign project",
    now: NOW,
  })
  const foreignArtifact = await createArtifact(db, outsider.actor, {
    bodyMarkdown: "foreign body",
    kind: "doc",
    title: "foreign document",
    now: NOW,
  })
  return {
    artifactId: createdArtifact.id,
    db,
    foreignArtifactId: foreignArtifact.id,
    foreignProjectId: foreign.id,
    initiativeId: createdInitiative.id,
    issueId: created.id,
    outsider,
    owner,
    projectId: createdProject.id,
    sessionId,
  }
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
      sessionId: f.sessionId,
      target: { id: f.issueId, type: "issue" },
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

const ownerHeaders = () =>
  new Headers({
    cookie: "cinzel.session_token=opaque",
    origin: ENV.APP_URL,
  })

describe("collaborative descriptions of projects and initiatives", () => {
  test.each([
    { key: "initiativeId", type: "initiative" },
    { key: "projectId", type: "project" },
  ] as const)(
    "authenticates the $type room with its own target",
    async ({ key, type }) => {
      const f = await fixture()
      const access = createCollabAccess({ db: f.db, env: ENV })

      const result = await access.authenticate(
        `${type}:${f[key]}`,
        ownerHeaders(),
      )

      expect(result.context.target).toEqual({ id: f[key], type })
      expect(result.context.workspaceId).toBe(f.owner.workspaceId)
      expect(result.opened.description).toBe("base")
      expect(result.opened.readOnly).toBe(false)
      expect(result.opened.pendingFinalize).toBe(false)
    },
  )

  test.each([
    ["issue", "projectId"],
    ["issue", "initiativeId"],
    ["issue", "artifactId"],
    ["project", "issueId"],
    ["project", "initiativeId"],
    ["project", "artifactId"],
    ["initiative", "issueId"],
    ["initiative", "projectId"],
    ["initiative", "artifactId"],
    ["artifact", "issueId"],
    ["artifact", "projectId"],
    ["artifact", "initiativeId"],
  ] as const)(
    "opens no %s room from an id that belongs to a %s",
    async (kind, key) => {
      const f = await fixture()
      const access = createCollabAccess({ db: f.db, env: ENV })
      await expect(
        access.authenticate(`${kind}:${f[key]}`, ownerHeaders()),
      ).rejects.toEqual({ reason: "collab.forbidden" })
    },
  )

  test("hides a description of another workspace behind forbidden", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    await expect(
      access.authenticate(`project:${f.foreignProjectId}`, ownerHeaders()),
    ).rejects.toEqual({ reason: "collab.forbidden" })
  })

  test("keeps one id that two kinds share apart, each room on its own row", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    // The outsider's project carries the issue's id: one id, two entities, two
    // workspaces. A room must be checked against the row of its own kind, so
    // neither human can reach the other's description through that id.
    await f.db.insert(project).values({
      createdAt: NOW,
      description: "base",
      id: f.issueId,
      name: "same id",
      updatedAt: NOW,
      workspaceId: f.outsider.workspaceId,
    })
    await f.db.insert(session).values({
      createdAt: NOW,
      expiresAt: new Date(Date.now() + 60_000),
      id: "session-collab-outsider",
      token: "token-collab-outsider",
      updatedAt: NOW,
      userId: f.outsider.userId,
    })

    const mine = await access.authenticate(`issue:${f.issueId}`, ownerHeaders())
    expect(mine.context.workspaceId).toBe(f.owner.workspaceId)
    await expect(
      access.authenticate(`project:${f.issueId}`, ownerHeaders()),
    ).rejects.toEqual({ reason: "collab.forbidden" })

    getSession.mockResolvedValue({
      session: { id: "session-collab-outsider" },
      user: { id: f.outsider.userId, kind: "human" },
    })
    const theirs = await access.authenticate(
      `project:${f.issueId}`,
      ownerHeaders(),
    )
    expect(theirs.context.workspaceId).toBe(f.outsider.workspaceId)
    await expect(
      access.authenticate(`issue:${f.issueId}`, ownerHeaders()),
    ).rejects.toEqual({ reason: "collab.forbidden" })
  })

  test("revalidating a description room refuses a revoked member", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `project:${f.projectId}`,
      ownerHeaders(),
    )
    await f.db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, f.owner.userId),
          eq(workspaceMembership.workspaceId, f.owner.workspaceId),
        ),
      )
    await expect(access.revalidate(authenticated.context)).rejects.toEqual({
      reason: "collab.forbidden",
    })
  })

  test.each([
    ["archived", { archivedAt: NOW }],
    ["trashed", { deletedAt: NOW }],
  ])(
    "revalidating a %s project's room answers read-only",
    async (_case, set) => {
      const f = await fixture()
      const access = createCollabAccess({ db: f.db, env: ENV })
      const authenticated = await access.authenticate(
        `project:${f.projectId}`,
        ownerHeaders(),
      )
      await f.db.update(project).set(set).where(eq(project.id, f.projectId))
      expect(
        (await access.revalidate(authenticated.context)).opened.readOnly,
      ).toBe(true)
    },
  )
})

describe("collaborative artifact bodies", () => {
  test("authenticates the artifact room with its own target and canonical body", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })

    const result = await access.authenticate(
      `artifact:${f.artifactId}`,
      ownerHeaders(),
    )

    expect(result.context.target).toEqual({
      id: f.artifactId,
      type: "artifact",
    })
    expect(result.context.workspaceId).toBe(f.owner.workspaceId)
    // The domain's body arrives under the room text's field names, and the
    // hash is the SHA-256 of exactly that body (the receipt the UI compares).
    expect(result.opened.description).toBe("base body")
    expect(result.opened.descriptionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(result.opened.readOnly).toBe(false)
    expect(result.opened.pendingFinalize).toBe(false)
  })

  test("hides an artifact of another workspace behind forbidden", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    await expect(
      access.authenticate(`artifact:${f.foreignArtifactId}`, ownerHeaders()),
    ).rejects.toEqual({ reason: "collab.forbidden" })
  })

  test("reads one shared id through the prefix's own table only", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    // An artifact that carries the issue's id, in the same workspace: the
    // `artifact:` room opens the artifact's row (its body is the foreign
    // body), while the issue's id under `issue:` stays the issue's room.
    await f.db.insert(artifact).values({
      bodyMarkdown: "shared id body",
      createdAt: NOW,
      currentVersion: 1,
      fieldsJson: "{}",
      id: f.issueId,
      kind: "doc",
      status: "draft",
      title: "shared id",
      updatedAt: NOW,
      workspaceId: f.owner.workspaceId,
    })
    const bodyRoom = await access.authenticate(
      `artifact:${f.issueId}`,
      ownerHeaders(),
    )
    expect(bodyRoom.opened.description).toBe("shared id body")
    const descriptionRoom = await access.authenticate(
      `issue:${f.issueId}`,
      ownerHeaders(),
    )
    expect(descriptionRoom.opened.description).toBe("base")
    // The outsider's artifact carries the issue's id too: its prefix reads
    // the outsider's row, and the owner is refused the room.
    await f.db.insert(artifact).values({
      bodyMarkdown: "outsider body",
      createdAt: NOW,
      currentVersion: 1,
      fieldsJson: "{}",
      id: f.projectId,
      kind: "doc",
      status: "draft",
      title: "outsider shared id",
      updatedAt: NOW,
      workspaceId: f.outsider.workspaceId,
    })
    await expect(
      access.authenticate(`artifact:${f.projectId}`, ownerHeaders()),
    ).rejects.toEqual({ reason: "collab.forbidden" })
  })

  test("revalidating a trashed artifact's room answers read-only", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `artifact:${f.artifactId}`,
      ownerHeaders(),
    )
    await f.db
      .update(artifact)
      .set({ deletedAt: NOW })
      .where(eq(artifact.id, f.artifactId))
    expect(
      (await access.revalidate(authenticated.context)).opened.readOnly,
    ).toBe(true)
  })

  test("revalidating an artifact room refuses a revoked member", async () => {
    const f = await fixture()
    const access = createCollabAccess({ db: f.db, env: ENV })
    const authenticated = await access.authenticate(
      `artifact:${f.artifactId}`,
      ownerHeaders(),
    )
    await f.db
      .delete(workspaceMembership)
      .where(
        and(
          eq(workspaceMembership.userId, f.owner.userId),
          eq(workspaceMembership.workspaceId, f.owner.workspaceId),
        ),
      )
    await expect(access.revalidate(authenticated.context)).rejects.toEqual({
      reason: "collab.forbidden",
    })
  })

  test("recognizes exactly the four room families", () => {
    expect(parseCollabDocument("artifact:abc-1")).toEqual({
      id: "abc-1",
      type: "artifact",
    })
    expect(parseCollabDocument("issues:abc")).toBeNull()
    expect(parseCollabDocument("artifactx:abc")).toBeNull()
    expect(parseCollabDocument("artifact:")).toBeNull()
    expect(parseCollabDocument("artifact:has space")).toBeNull()
  })
})

test("lists only artifacts with pending finalization", async () => {
  const f = await fixture()
  expect(await listPendingArtifactCollab(f.db)).toEqual([])
  await checkpointArtifactCollab(f.db, f.owner.actor, {
    artifactId: f.artifactId,
    bodyMarkdown: "changed",
    contributorUserIds: [f.owner.userId],
    generation: "generation-1",
    observedBodyMarkdown: "base body",
    state: Buffer.from([1, 2]),
    now: NOW,
  })
  expect(await listPendingArtifactCollab(f.db)).toEqual([f.artifactId])
})
