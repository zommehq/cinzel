import {
  deleteCookie,
  getCookie,
  getRequest,
  setCookie,
} from "@tanstack/react-start/server"
import { parseWorkspaceSlugFromPath } from "@/lib/workspace-slug"
import { createAuth } from "./auth"
import { acceptPendingInvites } from "./commands/membership"
import type { AppDatabase } from "./commands/types"
import { listWorkspacesForUser, requireActor } from "./commands/workspace"
import { getDb } from "./db-provider"
import { getEnv } from "./env"
import { UnauthorizedError, ValidationError } from "./errors"

export const activeWorkspaceCookie = "cinzel_active_workspace_id"
export const legacyActiveWorkspaceCookie = "planner_active_workspace_id"

/**
 * The single write of the active-workspace cookie: the httpOnly cookie that
 * slug-free URLs resolve to, with the legacy cookie deleted in the same
 * response. Every caller — `createWorkspaceFn`, `selectWorkspaceFn` and the
 * full-page load's slug switch below — goes through it, so the options
 * (180 days, `lax`, root path) cannot drift between them.
 */
export function setActiveWorkspaceCookie(workspaceId: string) {
  setCookie(activeWorkspaceCookie, workspaceId, {
    httpOnly: true,
    maxAge: 60 * 60 * 24 * 180,
    path: "/",
    sameSite: "lax",
  })
  deleteCookie(legacyActiveWorkspaceCookie, { path: "/" })
}

/**
 * The tab's workspace slug, sent by the client function middleware
 * (`src/start.ts`) on every server function call so each tab resolves its
 * own workspace on the server instead of the shared cookie's.
 */
export const workspaceSlugHeader = "x-cinzel-workspace"
/** Set by TanStack Start on every server function RPC request. */
const SERVER_FN_HEADER = "x-tsr-serverFn"

function publicUser(user: { email: string; id: string; name: string }) {
  return { email: user.email, id: user.id, name: user.name }
}

export async function getSession(headers?: Headers) {
  const reqHeaders = headers ?? getRequest().headers
  const env = getEnv()
  const auth = createAuth(env)
  return await auth.api.getSession({ headers: reqHeaders })
}

export async function requireSession(headers?: Headers) {
  const result = await getSession(headers)
  if (!result?.session || !result.user) {
    throw new UnauthorizedError()
  }
  return { session: result.session, user: result.user }
}

/**
 * Workspaces the signed-in user belongs to, after consuming any invite
 * addressed to their verified e-mail: an invitee lands inside the workspace on
 * the first session load instead of being sent to create one.
 */
export async function listWorkspacesForSessionUser(
  db: AppDatabase,
  user: { email: string; emailVerified: boolean; id: string },
) {
  await acceptPendingInvites(db, {
    email: user.email,
    emailVerified: user.emailVerified,
    userId: user.id,
  })
  return listWorkspacesForUser(db, user.id)
}

/**
 * Which workspace a request resolves to, from the caller's memberships and
 * the request-derived sources. Priority: the client header's slug, the SSR
 * page path's slug, then the cookie. A slug source that is present must
 * resolve to one of the caller's own workspaces — it never falls through to
 * the cookie, so a wrong slug is an error, not a silent switch. Unknown or
 * foreign slugs raise the same `errors.workspace.invalid`: the answer never
 * reveals whether the workspace exists.
 */
export function resolveActiveWorkspace<
  T extends { id: string; slug: string | null },
>(
  workspaces: ReadonlyArray<T>,
  sources: {
    cookieWorkspaceId?: string | null
    headerSlug?: string | null
    pathSlug?: string | null
  },
): T {
  const bySlug = (slug: string | null | undefined) =>
    workspaces.find((row) => slug !== null && row.slug === slug)
  if (sources.headerSlug) {
    const match = bySlug(sources.headerSlug)
    if (!match) throw new ValidationError("errors.workspace.invalid")
    return match
  }
  if (sources.pathSlug) {
    const match = bySlug(sources.pathSlug)
    if (!match) throw new ValidationError("errors.workspace.invalid")
    return match
  }
  const byCookie = workspaces.find(
    (row) =>
      sources.cookieWorkspaceId !== undefined &&
      row.id === sources.cookieWorkspaceId,
  )
  const active = byCookie ?? workspaces[0]
  if (!active) throw new UnauthorizedError("errors.workspace.createFirst")
  return active
}

export async function requireWorkspaceMember(headers?: Headers) {
  const { user } = await requireSession(headers)
  const env = getEnv()
  const db = getDb(env)
  const reqHeaders = headers ?? getRequest().headers
  const cookieWorkspaceId =
    getCookie(activeWorkspaceCookie) ?? getCookie(legacyActiveWorkspaceCookie)
  const workspaces = await listWorkspacesForSessionUser(db, user)
  if (workspaces.length === 0) {
    throw new UnauthorizedError("errors.workspace.createFirst")
  }
  // The slug is explicit in the request: the client function middleware
  // sends the tab's slug in the header; in SSR (no header on in-process
  // server function calls) the page path carries it. A server function RPC
  // request (x-tsr-serverFn) never uses the path: its endpoint path is the
  // function id, not the page.
  const headerSlug = reqHeaders.get(workspaceSlugHeader)
  const pathSlug =
    headers === undefined && reqHeaders.get(SERVER_FN_HEADER) !== "true"
      ? parseWorkspaceSlugFromPath(new URL(getRequest().url).pathname)
      : null
  const active = resolveActiveWorkspace(workspaces, {
    cookieWorkspaceId,
    headerSlug,
    pathSlug,
  })
  // A full-page load of `/<slug>/…` resolves the workspace from the page
  // path and records it in the cookie, the same as a client navigation:
  // without the write, the next slug-free load (`/issues`) would fall back
  // to the cookie's old workspace. Only the path's slug writes — the
  // tab's header slug (one RPC per open tab) must never flip the shared
  // cookie, and a slug that equals the cookie's workspace is already the
  // default, so the matching load adds no (even no-op) Set-Cookie.
  if (
    pathSlug !== null &&
    headerSlug === null &&
    active.id !== cookieWorkspaceId
  ) {
    setActiveWorkspaceCookie(active.id)
  }
  const actor = await requireActor(db, {
    userId: user.id,
    workspaceId: active.id,
  })
  return {
    actor,
    user: publicUser(user),
    workspace: {
      id: active.id,
      name: active.name,
      role: actor.role,
      slug: active.slug,
    },
    workspaces: workspaces.map((row) => ({
      id: row.id,
      name: row.name,
      role: row.role,
      slug: row.slug,
    })),
  }
}
