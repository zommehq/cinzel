import { beforeEach, describe, expect, test, vi } from "vitest"
import { activeWorkspaceCookie, legacyActiveWorkspaceCookie } from "./session"

// `requireWorkspaceMember` reads the in-flight request for the page slug,
// the cookie and the tab's header, and (for an in-process SSR page load)
// records the path's workspace back into the response's cookies. Every
// request primitive is a per-test stub (the same pattern `fns.test.ts`
// uses for the start-server module), so the suite proves which calls —
// and only which — write the cookie.
const { getCookie, getRequest, setCookie, deleteCookie } = vi.hoisted(() => ({
  deleteCookie: vi.fn(),
  getCookie: vi.fn(),
  getRequest: vi.fn(),
  setCookie: vi.fn(),
}))

vi.mock("@tanstack/react-start/server", () => ({
  deleteCookie,
  getCookie,
  getRequest,
  setCookie,
}))

const { getSession, listWorkspacesForUser, requireActor } = vi.hoisted(() => ({
  getSession: vi.fn(),
  listWorkspacesForUser: vi.fn(),
  requireActor: vi.fn(),
}))

vi.mock("@/server/auth", () => ({
  createAuth: () => ({ api: { getSession } }),
}))
vi.mock("@/server/commands/membership", () => ({
  acceptPendingInvites: vi.fn(),
}))
vi.mock("@/server/commands/workspace", () => ({
  listWorkspacesForUser,
  requireActor,
}))
vi.mock("@/server/db-provider", () => ({ getDb: vi.fn(() => ({})) }))
vi.mock("@/server/env", () => ({ getEnv: vi.fn(() => ({})) }))

import { requireWorkspaceMember } from "./session"

const WORKSPACES = [
  {
    createdAt: new Date(0),
    id: "ws-a",
    name: "Alpha",
    role: "owner",
    slug: "alpha",
  },
  {
    createdAt: new Date(0),
    id: "ws-b",
    name: "Beta",
    role: "owner",
    slug: "beta",
  },
]

/** An in-process SSR page request: no `x-tsr-serverFn`, no tab header. */
function pageRequest(pathname: string) {
  getRequest.mockReturnValue({
    headers: new Headers(),
    url: `http://cinzel.localhost${pathname}`,
  })
}

beforeEach(() => {
  deleteCookie.mockClear()
  getCookie.mockReset()
  // The default session: a verified member of both workspaces.
  getSession.mockReset()
  getSession.mockResolvedValue({
    session: { id: "session-1" },
    user: {
      email: "piloto@example.com",
      emailVerified: true,
      id: "user-1",
      name: "Piloto",
    },
  })
  getRequest.mockReset()
  listWorkspacesForUser.mockReset()
  listWorkspacesForUser.mockResolvedValue(WORKSPACES)
  requireActor.mockReset()
  requireActor.mockResolvedValue({
    id: "actor-1",
    userId: "user-1",
    workspaceId: "ws-b",
  })
  setCookie.mockClear()
})

describe("the active-workspace cookie on a full-page load", () => {
  test("records another workspace's path slug in the cookie, deleting the legacy one", async () => {
    getCookie.mockImplementation((name: string) =>
      name === activeWorkspaceCookie ? "ws-a" : undefined,
    )
    pageRequest("/beta/issues")

    const { workspace } = await requireWorkspaceMember()

    expect(workspace.id).toBe("ws-b")
    // The same serialization `selectWorkspaceFn` uses: the options must not
    // drift between the switcher's write and the full load's write.
    expect(setCookie).toHaveBeenCalledTimes(1)
    expect(setCookie).toHaveBeenCalledWith(activeWorkspaceCookie, "ws-b", {
      httpOnly: true,
      maxAge: 60 * 60 * 24 * 180,
      path: "/",
      sameSite: "lax",
    })
    expect(deleteCookie).toHaveBeenCalledTimes(1)
    expect(deleteCookie).toHaveBeenCalledWith(legacyActiveWorkspaceCookie, {
      path: "/",
    })
  })

  test("records the path's workspace when no cookie exists at all", async () => {
    getCookie.mockImplementation(() => undefined)
    pageRequest("/beta/issues")

    const { workspace } = await requireWorkspaceMember()

    expect(workspace.id).toBe("ws-b")
    expect(setCookie).toHaveBeenCalledTimes(1)
    expect(setCookie).toHaveBeenCalledWith(activeWorkspaceCookie, "ws-b", {
      httpOnly: true,
      maxAge: 60 * 60 * 24 * 180,
      path: "/",
      sameSite: "lax",
    })
  })

  test("the tab's header slug never records the cookie, even on a mismatch", async () => {
    // A server function RPC from a tab parked on `/beta/…` while the cookie
    // says `ws-a`: the header resolves the call to `ws-b`, but open tabs in
    // different workspaces must not flip the shared cookie on every call.
    getCookie.mockImplementation((name: string) =>
      name === activeWorkspaceCookie ? "ws-a" : undefined,
    )
    getRequest.mockReturnValue({
      headers: new Headers({
        "x-cinzel-workspace": "beta",
        "x-tsr-serverFn": "true",
      }),
      url: "http://cinzel.localhost/__server_fn__",
    })

    const { workspace } = await requireWorkspaceMember()

    expect(workspace.id).toBe("ws-b")
    expect(setCookie).not.toHaveBeenCalled()
    expect(deleteCookie).not.toHaveBeenCalled()
  })

  test("a path slug equal to the cookie does not rewrite it", async () => {
    // Same workspace through the path and the cookie: the write's only job
    // is to record a switch, so the matching load adds no Set-Cookie — not
    // even one with the same value, which would ride every page load.
    getCookie.mockImplementation((name: string) =>
      name === activeWorkspaceCookie ? "ws-b" : undefined,
    )
    pageRequest("/beta/issues")

    const { workspace } = await requireWorkspaceMember()

    expect(workspace.id).toBe("ws-b")
    expect(setCookie).not.toHaveBeenCalled()
    expect(deleteCookie).not.toHaveBeenCalled()
  })

  test("an invalid path slug raises the error and records nothing", async () => {
    getCookie.mockImplementation((name: string) =>
      name === activeWorkspaceCookie ? "ws-a" : undefined,
    )
    pageRequest("/gamma/issues")

    await expect(requireWorkspaceMember()).rejects.toMatchObject({
      key: "errors.workspace.invalid",
    })
    expect(setCookie).not.toHaveBeenCalled()
    expect(deleteCookie).not.toHaveBeenCalled()
  })
})
