import { describe, expect, test } from "vitest"
import {
  canonicalWorkspaceHref,
  decideWorkspaceSlug,
  isAppSectionPath,
  isReservedWorkspaceSlug,
  parseWorkspaceSlugFromPath,
  slugifyWorkspaceName,
  uniqueWorkspaceSlug,
  WORKSPACE_SLUG_PATTERN,
  withWorkspaceSlugPath,
  workspaceFallbackSlug,
} from "./workspace-slug"

describe("slugifyWorkspaceName", () => {
  test("drops accents, lowercases and keeps alphanumerics", () => {
    expect(slugifyWorkspaceName("Zôme")).toBe("zome")
    expect(slugifyWorkspaceName("Fábrica/DJA")).toBe("fabrica-dja")
  })

  test("collapses every run of non-alphanumerics into one dash", () => {
    expect(slugifyWorkspaceName("Acme Engineering")).toBe("acme-engineering")
    expect(slugifyWorkspaceName("  Spaces  and   dashes  ")).toBe(
      "spaces-and-dashes",
    )
  })

  test("truncates to 48 characters without a trailing dash", () => {
    const long = "a".repeat(60)
    expect(slugifyWorkspaceName(long)).toBe("a".repeat(48))
    const dashAtCut = `abc ${"x".repeat(47)} y`
    const value = slugifyWorkspaceName(dashAtCut)
    expect(value.length).toBeLessThanOrEqual(48)
    expect(value.endsWith("-")).toBe(false)
    expect(WORKSPACE_SLUG_PATTERN.test(value)).toBe(true)
  })

  test("is empty for names with no usable characters", () => {
    expect(slugifyWorkspaceName("!!!")).toBe("")
    expect(slugifyWorkspaceName("")).toBe("")
  })
})

describe("uniqueWorkspaceSlug", () => {
  test("keeps the base when it is free", () => {
    expect(uniqueWorkspaceSlug("acme", new Set(["other"]))).toBe("acme")
  })

  test("appends -2, -3 for each collision, in order", () => {
    const taken = new Set(["acme", "acme-2"])
    expect(uniqueWorkspaceSlug("acme", taken)).toBe("acme-3")
  })

  test("a reserved base is unusable (the caller falls back to ws-<id8>)", () => {
    for (const reserved of ["issues", "settings", "projects", "health"]) {
      expect(uniqueWorkspaceSlug(reserved, new Set()), reserved).toBe(undefined)
    }
  })

  test("a base that is not slug-shaped is unusable", () => {
    expect(uniqueWorkspaceSlug("", new Set())).toBe(undefined)
    expect(uniqueWorkspaceSlug("a", new Set())).toBe(undefined) // 1 char
    expect(uniqueWorkspaceSlug("-a", new Set())).toBe(undefined) // leading dash
  })

  test("a 48-character base in collision stays within the 48-character shape", () => {
    const base = "a".repeat(48)
    const head46 = base.slice(0, 46)
    const taken = new Set([base, `${head46}-2`, `${head46}-3`])
    const slug = uniqueWorkspaceSlug(base, taken)
    expect(slug).toBe(`${head46}-4`)
    expect(WORKSPACE_SLUG_PATTERN.test(slug ?? "")).toBe(true)
    expect(slug?.length).toBeLessThanOrEqual(48)
  })
})

describe("workspaceFallbackSlug", () => {
  test("uses ws-<first 8 of the id> when it is free", () => {
    const id = "99999999-0000-4000-8000-000000000099"
    expect(workspaceFallbackSlug(id, new Set(["issues"]))).toBe("ws-99999999")
  })

  test("disambiguates against the slugs already taken", () => {
    const id = "99999999-0000-4000-8000-000000000099"
    const taken = new Set(["ws-99999999"])
    expect(workspaceFallbackSlug(id, taken)).toBe("ws-99999999-2")
    expect(WORKSPACE_SLUG_PATTERN.test("ws-99999999-2")).toBe(true)
  })
})

describe("reserved slugs", () => {
  test("every app section, auth route and server endpoint is reserved", () => {
    for (const segment of [
      "issues",
      "projects",
      "settings",
      "onboarding",
      "sign-in",
      "sign-up",
      "forgot-password",
      "reset-password",
      "verify-email",
      "auth",
      "mcp",
      "ai",
      "attachments",
      "health",
      "[_]health",
      "_health",
      "api",
      "assets",
      "index",
    ]) {
      expect(isReservedWorkspaceSlug(segment), segment).toBe(true)
    }
  })

  test("real workspace names are not reserved", () => {
    expect(isReservedWorkspaceSlug("ada")).toBe(false)
    expect(isReservedWorkspaceSlug("acme-engineering")).toBe(false)
  })
})

describe("parseWorkspaceSlugFromPath (rewrite input)", () => {
  test("a slug in front of an app section is the slug", () => {
    expect(parseWorkspaceSlugFromPath("/ada/issues/x")).toBe("ada")
    expect(parseWorkspaceSlugFromPath("/acme/projects")).toBe("acme")
    expect(parseWorkspaceSlugFromPath("/acme/settings/preferences")).toBe(
      "acme",
    )
    expect(parseWorkspaceSlugFromPath("/acme/onboarding")).toBe("acme")
  })

  test("a path without a slug has no slug", () => {
    expect(parseWorkspaceSlugFromPath("/issues/x")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/issues?team=x")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/")).toBe(null)
  })

  test("a reserved first segment is never a slug", () => {
    expect(parseWorkspaceSlugFromPath("/issues/ada")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/sign-in")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/mcp")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/ai/chat")).toBe(null)
    // `server/index.ts` answers the literal `/health` before the app
    expect(parseWorkspaceSlugFromPath("/health/issues")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/health")).toBe(null)
  })

  test("a second segment that is not an app section is not a slug path", () => {
    expect(parseWorkspaceSlugFromPath("/ada/sign-in")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/ada")).toBe(null)
    expect(parseWorkspaceSlugFromPath("/ada/")).toBe(null)
  })

  test("a first segment that is not slug-shaped is not a slug", () => {
    expect(parseWorkspaceSlugFromPath("/a/issues")).toBe(null) // 1 char
    expect(parseWorkspaceSlugFromPath("/-a/issues")).toBe(null) // leading dash
    expect(parseWorkspaceSlugFromPath(`/${"a".repeat(49)}/issues`)).toBe(null) // 49 chars
    expect(parseWorkspaceSlugFromPath("/ada%2Fz/issues")).toBe(null)
  })
})

describe("withWorkspaceSlugPath (rewrite output)", () => {
  test("prefixes app section paths with the slug", () => {
    expect(withWorkspaceSlugPath("/issues/x", "ada")).toBe("/ada/issues/x")
    expect(withWorkspaceSlugPath("/settings/preferences", "acme")).toBe(
      "/acme/settings/preferences",
    )
  })

  test("never prefixes the root or non-app paths", () => {
    expect(withWorkspaceSlugPath("/", "ada")).toBe("/")
    expect(withWorkspaceSlugPath("/sign-in", "ada")).toBe("/sign-in")
    expect(withWorkspaceSlugPath("/auth/sign-in", "ada")).toBe("/auth/sign-in")
    expect(withWorkspaceSlugPath("/mcp", "ada")).toBe("/mcp")
    expect(withWorkspaceSlugPath("/issues/x", undefined)).toBe("/issues/x")
  })

  test("a malformed slug is not applied", () => {
    expect(withWorkspaceSlugPath("/issues/x", "Bad/Slug")).toBe("/issues/x")
    expect(withWorkspaceSlugPath("/issues/x", "UPPER")).toBe("/issues/x")
    expect(withWorkspaceSlugPath("/issues/x", "a")).toBe("/issues/x")
  })
})

describe("isAppSectionPath", () => {
  test("the app sections and settings/onboarding qualify", () => {
    expect(isAppSectionPath("/issues")).toBe(true)
    expect(isAppSectionPath("/issues/x")).toBe(true)
    expect(isAppSectionPath("/settings")).toBe(true)
    expect(isAppSectionPath("/onboarding")).toBe(true)
    expect(isAppSectionPath("/")).toBe(false)
    expect(isAppSectionPath("/sign-in")).toBe(false)
    expect(isAppSectionPath("/mcp")).toBe(false)
  })
})

describe("canonicalWorkspaceHref (canonicalize decision)", () => {
  test("a slug the URL could never resolve back does not prefix", () => {
    // reserved
    expect(canonicalWorkspaceHref("/issues", "issues")).toBe("/issues")
    expect(canonicalWorkspaceHref("/issues", "health")).toBe("/issues")
    // not slug-shaped
    expect(canonicalWorkspaceHref("/issues", "")).toBe("/issues")
    expect(canonicalWorkspaceHref("/issues", "Bad/Slug")).toBe("/issues")
    expect(canonicalWorkspaceHref("/issues", "UPPER")).toBe("/issues")
    expect(canonicalWorkspaceHref("/issues", "a".repeat(49))).toBe("/issues")
    // null / undefined
    expect(canonicalWorkspaceHref("/issues", null)).toBe("/issues")
    expect(canonicalWorkspaceHref("/issues", undefined)).toBe("/issues")
  })

  test("a valid slug prefixes the public href", () => {
    expect(canonicalWorkspaceHref("/issues", "ada")).toBe("/ada/issues")
    expect(canonicalWorkspaceHref("/settings/preferences", "acme")).toBe(
      "/acme/settings/preferences",
    )
  })

  test("hostile publicHrefs stay on the app's own host once prefixed", () => {
    for (const publicHref of [
      "//evil.com",
      "/\\evil.com",
      "/\\\\evil.com",
      "/%2F%2Fevil.com",
      "/%5Cevil.com",
      "https://evil.com",
    ]) {
      const href = canonicalWorkspaceHref(publicHref, "ada")
      expect(href.startsWith("/ada"), publicHref).toBe(true)
      expect(new URL(href, "https://cinzel.app").host, publicHref).toBe(
        "cinzel.app",
      )
    }
  })
})

describe("decideWorkspaceSlug (the /_app layout's slug decision)", () => {
  const workspaces = [
    { id: "w-home", slug: "home" },
    { id: "w-ops", slug: "design-ops" },
  ]

  test("stays when the URL's slug is the shell's workspace", () => {
    expect(
      decideWorkspaceSlug({
        activeSlug: "home",
        isClient: true,
        publicHref: "/home/issues?team=t1",
        workspaces,
      }),
    ).toEqual({ kind: "stay" })
  })

  test("canonicalizes a slug-free URL with the active slug", () => {
    expect(
      decideWorkspaceSlug({
        activeSlug: "home",
        isClient: false,
        publicHref: "/issues?team=t1",
        workspaces,
      }),
    ).toEqual({ href: "/home/issues?team=t1", kind: "canonicalize" })
  })

  test("a slug that can never be a URL segment keeps the slug-free URL", () => {
    expect(
      decideWorkspaceSlug({
        activeSlug: "issues",
        isClient: true,
        publicHref: "/issues",
        workspaces,
      }),
    ).toEqual({ kind: "stay" })
  })

  test("a slug outside the user's workspaces is not found", () => {
    expect(
      decideWorkspaceSlug({
        activeSlug: "home",
        isClient: true,
        publicHref: "/someone-else/issues",
        workspaces,
      }),
    ).toEqual({ kind: "notFound" })
  })

  test("another own workspace switches and the client invalidates", () => {
    expect(
      decideWorkspaceSlug({
        activeSlug: "home",
        isClient: true,
        publicHref: "/design-ops/issues",
        workspaces,
      }),
    ).toEqual({ invalidate: true, kind: "switch", workspaceId: "w-ops" })
  })

  test("the server switches by redirect alone, never invalidating its router", () => {
    // A server router invalidated mid-load re-runs the same load in-process,
    // where the shell still resolves the old cookie: an endless loop.
    expect(
      decideWorkspaceSlug({
        activeSlug: "home",
        isClient: false,
        publicHref: "/design-ops/issues",
        workspaces,
      }),
    ).toEqual({ invalidate: false, kind: "switch", workspaceId: "w-ops" })
  })
})
