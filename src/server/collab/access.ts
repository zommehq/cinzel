import { and, eq, gt } from "drizzle-orm"
import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import { type AuthEnv, createAuth } from "@/server/auth"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  type OpenArtifactCollabResult,
  openArtifactCollab,
} from "@/server/commands/collab-artifact"
import {
  type DescriptionTarget,
  descriptionTargetWorkspace,
  type OpenDescriptionCollabResult,
  openDescriptionCollab,
} from "@/server/commands/collab-description-target"
import {
  type OpenIssueCollabResult,
  openIssueCollab,
} from "@/server/commands/collab-document"
import type { AppDatabase } from "@/server/commands/types"
import { requireActor } from "@/server/commands/workspace"
import { artifact, issue, session, user } from "@/server/db/schema"

/**
 * The four targets a collaborative room can hold (ADR 0006): an issue's
 * description (S2), a project's or an initiative's (S3), or a document's
 * canonical Markdown body (S4). A room is named after its target
 * (`<type>:<id>`), which is how the domain commands — each keyed by its own
 * table — stay told apart: a body is never read through a description's
 * prefix, nor a description through `artifact:`.
 */
export const COLLAB_TARGET_TYPES = [
  "artifact",
  "initiative",
  "issue",
  "project",
] as const
export type CollabTargetType = (typeof COLLAB_TARGET_TYPES)[number]

/** The target of one collaborative room. */
export type CollabTarget =
  | { id: string; type: "artifact" }
  | { id: string; type: "issue" }
  | DescriptionTarget

/**
 * What a connection is allowed to do, per document session. The target (not a
 * bare issue id) is what a revalidation re-checks, so a room cannot be kept
 * open by a grant of another entity.
 */
export interface CollabContext {
  sessionId: string
  target: CollabTarget
  userId: string
  workspaceId: string
}

interface AccessOptions {
  db: AppDatabase
  env: AuthEnv
}

/**
 * One opened room, whichever text it holds: a description or an artifact's
 * body. The domain reads answer in their own field names (`issueId`,
 * `targetId`/`targetType`, `bodyMarkdown`); this is where they meet, so the hub
 * holds one shape: `description`/`descriptionHash` carry the room's canonical
 * Markdown whatever its kind.
 */
export interface OpenCollabResult {
  /** The Yjs cache, only while it matches the stored Markdown; else null. */
  cache: { generation: string; state: Buffer } | null
  description: string
  descriptionHash: string
  /** True while a session's effects still await finalization. */
  pendingFinalize: boolean
  readOnly: boolean
  target: CollabTarget
  workspaceId: string
}

export interface AuthenticatedAccess {
  actor: WorkspaceActor
  context: CollabContext
  opened: OpenCollabResult
}

export interface CollabIdentity {
  sessionId: string
  userId: string
}

type AuthFailure =
  | { reason: "collab.forbidden" }
  | { reason: "collab.unauthenticated" }

const TARGET_DOCUMENT =
  /^(artifact|initiative|issue|project):([A-Za-z0-9-]{1,128})$/

function fail(reason: AuthFailure["reason"]): never {
  throw { reason } satisfies AuthFailure
}

/**
 * The target a document name addresses, or null when the name is not a
 * description room at all. A room of a kind that exists answers with that kind,
 * so `project:<an issue's id>` is a real target that then fails its own
 * workspace lookup rather than falling back to the issue's room.
 */
export function parseCollabDocument(documentName: string): CollabTarget | null {
  const match = TARGET_DOCUMENT.exec(documentName)
  if (!match?.[1] || !match[2]) return null
  return { id: match[2], type: match[1] as CollabTargetType }
}

export function assertOrigin(headers: Headers, env: AuthEnv): void {
  const origin = headers.get("origin")
  if (!origin || !isTrustedOrigin(origin, resolveTrustedOrigins(env)))
    fail("collab.forbidden")
}

async function sessionRecord(
  db: AppDatabase,
  identity: CollabIdentity,
): Promise<CollabIdentity> {
  const [row] = await db
    .select({ sessionId: session.id, userId: session.userId })
    .from(session)
    .where(
      and(
        eq(session.id, identity.sessionId),
        eq(session.userId, identity.userId),
        gt(session.expiresAt, new Date()),
      ),
    )
  if (!row) fail("collab.forbidden")
  return row
}

/**
 * The workspace that owns a target. An issue's is read from the issue's row, as
 * it has been since S2; a document's from the artifact's row; a project's or an
 * initiative's comes from the domain query that knows those tables. A missing id
 * and the wrong kind of an existing id both answer forbidden, which is what
 * keeps one entity's id from opening another entity's room.
 */
async function targetWorkspace(
  db: AppDatabase,
  target: CollabTarget,
): Promise<string> {
  if (target.type === "issue") {
    const [row] = await db
      .select({ workspaceId: issue.workspaceId })
      .from(issue)
      .where(eq(issue.id, target.id))
    if (!row) fail("collab.forbidden")
    return row.workspaceId
  }
  if (target.type === "artifact") {
    const [row] = await db
      .select({ workspaceId: artifact.workspaceId })
      .from(artifact)
      .where(eq(artifact.id, target.id))
    if (!row) fail("collab.forbidden")
    return row.workspaceId
  }
  const row = await descriptionTargetWorkspace(db, target).catch(() =>
    fail("collab.forbidden"),
  )
  return row.workspaceId
}

function openedIssue(result: OpenIssueCollabResult): OpenCollabResult {
  const { issueId, ...opened } = result
  return { ...opened, target: { id: issueId, type: "issue" } }
}
function openedDescription(
  result: OpenDescriptionCollabResult,
): OpenCollabResult {
  const { targetId, targetType, ...opened } = result
  return { ...opened, target: { id: targetId, type: targetType } }
}
/** The artifact's canonical body arrives under the room text's field names. */
function openedArtifact(result: OpenArtifactCollabResult): OpenCollabResult {
  const { artifactId, bodyMarkdown, bodyMarkdownHash, ...opened } = result
  return {
    ...opened,
    description: bodyMarkdown,
    descriptionHash: bodyMarkdownHash,
    target: { id: artifactId, type: "artifact" },
  }
}

interface OpenUserInput {
  expectedWorkspaceId?: string
  sessionId: string
  target: CollabTarget
  userId: string
}
async function openForUser(
  db: AppDatabase,
  { expectedWorkspaceId, sessionId, target, userId }: OpenUserInput,
): Promise<AuthenticatedAccess> {
  const [identity] = await db
    .select({ kind: user.kind })
    .from(user)
    .where(eq(user.id, userId))
  if (identity?.kind !== "human") fail("collab.forbidden")

  const workspaceId = await targetWorkspace(db, target)
  if (expectedWorkspaceId && workspaceId !== expectedWorkspaceId)
    fail("collab.forbidden")

  const actor = await requireActor(db, { userId, workspaceId }).catch(() =>
    fail("collab.forbidden"),
  )
  if (actor.kind !== "human") fail("collab.forbidden")
  const opened =
    target.type === "issue"
      ? await openIssueCollab(db, actor, { issueId: target.id })
          .then(openedIssue)
          .catch(() => fail("collab.forbidden"))
      : target.type === "artifact"
        ? await openArtifactCollab(db, actor, { artifactId: target.id })
            .then(openedArtifact)
            .catch(() => fail("collab.forbidden"))
        : await openDescriptionCollab(db, actor, { target })
            .then(openedDescription)
            .catch(() => fail("collab.forbidden"))
  return {
    actor,
    context: { sessionId, target, userId, workspaceId },
    opened,
  }
}

export function createCollabAccess({ db, env }: AccessOptions) {
  const auth = createAuth(env)

  async function authenticateUpgrade(
    headers: Headers,
  ): Promise<CollabIdentity> {
    assertOrigin(headers, env)
    const result = await auth.api
      .getSession({
        headers,
        query: { disableCookieCache: true },
      })
      .catch(() => null)
    if (!result?.session || !result.user) fail("collab.unauthenticated")
    const [identity] = await db
      .select({ kind: user.kind, banned: user.banned })
      .from(user)
      .where(eq(user.id, result.user.id))
    if (identity?.kind !== "human" || identity.banned)
      fail("collab.unauthenticated")
    return { sessionId: result.session.id, userId: result.user.id }
  }

  async function authorize(
    documentName: string,
    identity: CollabIdentity,
  ): Promise<AuthenticatedAccess> {
    await sessionRecord(db, identity)
    const target = parseCollabDocument(documentName)
    if (!target) fail("collab.forbidden")
    return openForUser(db, { ...identity, target })
  }

  // Kept as a composed access primitive for callers that do not own a transport.
  async function authenticate(documentName: string, headers: Headers) {
    return authorize(documentName, await authenticateUpgrade(headers))
  }

  async function revalidate(
    context: CollabContext,
  ): Promise<AuthenticatedAccess> {
    await sessionRecord(db, context)
    return openForUser(db, {
      expectedWorkspaceId: context.workspaceId,
      sessionId: context.sessionId,
      target: context.target,
      userId: context.userId,
    })
  }

  return { authenticate, authenticateUpgrade, authorize, revalidate }
}
