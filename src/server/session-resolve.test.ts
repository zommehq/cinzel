import { describe, expect, test, vi } from "vitest"
import { ValidationError } from "./errors"

// `session.ts` reads the in-flight request for the path slug and the cookie;
// the resolver under test is pure, so the request primitives are stubbed
// (the same pattern `fns.test.ts` uses for the solid-start module chain).
vi.mock("@tanstack/react-start/server", () => ({
  getCookie: () => undefined,
  getRequest: () => {
    throw new Error("no in-flight request in unit tests")
  },
}))
// The resolver under test is pure; `session.ts` only reads the env for the
// request primitives, which this suite stubs.
vi.mock("@/server/env", () => ({ getEnv: () => ({}) }))

import { resolveActiveWorkspace } from "./session"

const WORKSPACES = [
  { id: "ws-a", slug: "alpha" },
  { id: "ws-b", slug: "beta" },
] as const

describe("resolveActiveWorkspace", () => {
  test("the header slug wins over the path and the cookie", () => {
    expect(
      resolveActiveWorkspace(WORKSPACES, {
        cookieWorkspaceId: "ws-a",
        headerSlug: "beta",
        pathSlug: "alpha",
      }),
    ).toEqual({ id: "ws-b", slug: "beta" })
  })

  test("the path slug wins over the cookie", () => {
    expect(
      resolveActiveWorkspace(WORKSPACES, {
        cookieWorkspaceId: "ws-a",
        pathSlug: "beta",
      }),
    ).toEqual({ id: "ws-b", slug: "beta" })
  })

  test("the cookie resolves when no slug source is present", () => {
    expect(
      resolveActiveWorkspace(WORKSPACES, {
        cookieWorkspaceId: "ws-b",
        headerSlug: null,
        pathSlug: null,
      }),
    ).toEqual({ id: "ws-b", slug: "beta" })
  })

  test("without a cookie the first membership is the default", () => {
    expect(resolveActiveWorkspace(WORKSPACES, {})).toEqual({
      id: "ws-a",
      slug: "alpha",
    })
  })

  test("an invalid header slug is an error, never a fallthrough to the cookie", () => {
    expect(() =>
      resolveActiveWorkspace(WORKSPACES, {
        cookieWorkspaceId: "ws-a",
        headerSlug: "gamma",
      }),
    ).toThrowError(ValidationError)
  })

  test("a non-member slug (a workspace the caller does not own) is an error", () => {
    // `gamma` is a well-formed slug of a workspace this user is not part of;
    // the refusal is the same error as a nonexistent one, so the answer
    // never reveals which case it is.
    expect(() =>
      resolveActiveWorkspace(WORKSPACES, {
        headerSlug: "gamma",
      }),
    ).toThrowError(ValidationError)
  })

  test("an invalid path slug is an error even with a valid cookie", () => {
    expect(() =>
      resolveActiveWorkspace(WORKSPACES, {
        cookieWorkspaceId: "ws-a",
        pathSlug: "gamma",
      }),
    ).toThrowError(ValidationError)
  })

  test("a row without a backfilled slug never matches a slug source", () => {
    expect(() =>
      resolveActiveWorkspace([{ id: "ws-old", slug: null }], {
        pathSlug: "alpha",
      }),
    ).toThrowError(ValidationError)
    expect(
      resolveActiveWorkspace([{ id: "ws-old", slug: null }], {
        cookieWorkspaceId: "ws-old",
      }),
    ).toEqual({ id: "ws-old", slug: null })
  })

  test("with no memberships a slug source is an invalid-workspace error", () => {
    // The caller belongs to nothing, so no slug can resolve: the pure
    // function refuses with the same error as a foreign slug. The
    // zero-workspace case in `requireWorkspaceMember` answers
    // create-first before it ever calls the resolver.
    expect(() =>
      resolveActiveWorkspace([], { pathSlug: "alpha" }),
    ).toThrowError(ValidationError)
  })
})
