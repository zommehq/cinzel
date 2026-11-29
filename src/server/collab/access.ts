import { and, eq, gt } from "drizzle-orm"
import { isTrustedOrigin, resolveTrustedOrigins } from "@/lib/trusted-origins"
import { type AuthEnv, createAuth } from "@/server/auth"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  type OpenIssueCollabResult,
  openIssueCollab,
} from "@/server/commands/collab-document"
import type { AppDatabase } from "@/server/commands/types"
import { requireActor } from "@/server/commands/workspace"
import { issue, session, user } from "@/server/db/schema"

export interface CollabContext {
  issueId: string
  sessionId: string
  userId: string
  workspaceId: string
}

interface AccessOptions {
  db: AppDatabase
  env: AuthEnv
}

interface AuthenticatedAccess {
  actor: WorkspaceActor
  context: CollabContext
  opened: OpenIssueCollabResult
}

export interface CollabIdentity {
  sessionId: string
  userId: string
}

type AuthFailure =
  | { reason: "collab.forbidden" }
  | { reason: "collab.unauthenticated" }

const ISSUE_DOCUMENT = /^issue:([A-Za-z0-9-]{1,128})$/

function fail(reason: AuthFailure["reason"]): never {
  throw { reason } satisfies AuthFailure
}

function issueIdFromDocument(documentName: string): string {
  const match = ISSUE_DOCUMENT.exec(documentName)
  if (!match?.[1]) fail("collab.forbidden")
  return match[1]
}

export function assertOrigin(headers: Headers, env: AuthEnv): void {
  const origin = headers.get("origin")
  if (!origin || !isTrustedOrigin(origin, resolveTrustedOrigins(env)))
    fail("collab.forbidden")
}

async function sessionRecord(
  db: AppDatabase,
  context: CollabContext,
): Promise<CollabIdentity> {
  const [row] = await db
    .select({ sessionId: session.id, userId: session.userId })
    .from(session)
    .where(
      and(
        eq(session.id, context.sessionId),
        eq(session.userId, context.userId),
        gt(session.expiresAt, new Date()),
      ),
    )
  if (!row) fail("collab.forbidden")
  return row
}

interface OpenUserInput {
  expectedWorkspaceId?: string
  issueId: string
  sessionId: string
  userId: string
}
async function openForUser(
  db: AppDatabase,
  { expectedWorkspaceId, issueId, sessionId, userId }: OpenUserInput,
): Promise<AuthenticatedAccess> {
  const [identity] = await db
    .select({ kind: user.kind })
    .from(user)
    .where(eq(user.id, userId))
  if (identity?.kind !== "human") fail("collab.forbidden")

  const [issueRow] = await db
    .select({ id: issue.id, workspaceId: issue.workspaceId })
    .from(issue)
    .where(eq(issue.id, issueId))
  if (!issueRow) fail("collab.forbidden")
  if (expectedWorkspaceId && issueRow.workspaceId !== expectedWorkspaceId)
    fail("collab.forbidden")

  const actor = await requireActor(db, {
    userId,
    workspaceId: issueRow.workspaceId,
  }).catch(() => fail("collab.forbidden"))
  if (actor.kind !== "human") fail("collab.forbidden")
  const opened = await openIssueCollab(db, actor, { issueId }).catch(() =>
    fail("collab.forbidden"),
  )
  return {
    actor,
    context: {
      issueId,
      sessionId,
      userId,
      workspaceId: issueRow.workspaceId,
    },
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
    await sessionRecord(db, { ...identity, issueId: "", workspaceId: "" })
    return openForUser(db, {
      issueId: issueIdFromDocument(documentName),
      ...identity,
    })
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
      issueId: context.issueId,
      sessionId: context.sessionId,
      userId: context.userId,
    })
  }

  return { authenticate, authenticateUpgrade, authorize, revalidate }
}
