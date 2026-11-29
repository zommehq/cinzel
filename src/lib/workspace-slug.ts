import { APP_SECTIONS } from "./chrome"

/**
 * Workspace slugs in the URL path (DJA-290 part 3): `/<slug>/issues/<id>`
 * identifies the workspace on its own — two tabs can sit in different
 * workspaces at once, and a card link opens in the right context in any
 * browser. The router (`src/router.tsx`) strips the slug on input and puts
 * it back on output; the server resolves the workspace from the same slug
 * (`src/server/session.ts`), never from the path alone.
 *
 * Everything here is pure (no I/O, no router): the slugify of a new
 * workspace name, the decision of whether a path carries a slug, and the
 * output prefix. The reserved set and the slug pattern are the single
 * source both sides share.
 */

/** Shape every slug must have: `[a-z0-9][a-z0-9-]{1,47}` (2 to 48 chars). */
export const WORKSPACE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/

/**
 * Top-level path segments that can never be a workspace slug: the app
 * sections (so `/<section>/…` keeps its meaning), the app's own
 * `settings`/`onboarding` sections, the auth routes, and the server
 * endpoints. Generated from the `src/routes` tree (2026-10-12) plus the
 * explicit list of the DJA-290 decision; adding a new top-level route must
 * extend this set.
 */
export const RESERVED_WORKSPACE_SLUGS: ReadonlySet<string> = new Set([
  // src/routes/_app/*
  "activity",
  "assistant",
  "board",
  "cycles",
  "dashboard",
  "documents",
  "inbox",
  "initiatives",
  "intakes",
  "issues",
  "my-issues",
  "onboarding",
  "projects",
  "roadmap",
  "settings",
  "views",
  // src/routes/_auth/*
  "forgot-password",
  "reset-password",
  "sign-in",
  "sign-up",
  "verify-email",
  // src/routes top-level routes and server endpoints
  "ai",
  "attachments",
  "auth",
  "mcp",
  // `server/index.ts` answers the literal `/health` path before the app
  "health",
  "[_]health",
  "_health",
  // reserved by the decision even without a route yet
  "api",
  "assets",
  "index",
])

/** First segments the output rewrite prefixes and the input parses. */
const APP_SECTION_SEGMENTS: ReadonlySet<string> = new Set([
  ...APP_SECTIONS,
  "settings",
  "onboarding",
])

export function isReservedWorkspaceSlug(segment: string): boolean {
  return RESERVED_WORKSPACE_SLUGS.has(segment)
}

/**
 * The slug of a new workspace name: NFD without combining marks, lowercased,
 * every run of non `[a-z0-9]` collapsed to `-`, no leading/trailing `-`, at
 * most 48 characters. An empty (or otherwise unusable) result means the
 * caller falls back to `ws-<first 8 of the id>`. Renaming a workspace never
 * changes its slug.
 */
export function slugifyWorkspaceName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "")
}

/**
 * The base slug made unique against the slugs already taken: the base, then
 * `-2`, `-3`, … (the database's unique index is the backstop for the race
 * between the read and the insert). `undefined` when the base is reserved
 * or not slug-shaped: a candidate that cannot stay inside the slug shape is
 * unusable in the URL, and the caller falls back to `workspaceFallbackSlug`
 * instead. The base is truncated before the suffix so the candidate stays
 * within the 48-character shape even for the longest base.
 */
export function uniqueWorkspaceSlug(
  base: string,
  taken: ReadonlySet<string>,
): string | undefined {
  if (isReservedWorkspaceSlug(base)) return undefined
  if (!WORKSPACE_SLUG_PATTERN.test(base)) return undefined
  if (!taken.has(base)) return base
  for (let suffix = 2; ; suffix += 1) {
    const suffixPart = `-${suffix}`
    const head = base.slice(0, 48 - suffixPart.length)
    const candidate = `${head}${suffixPart}`
    if (WORKSPACE_SLUG_PATTERN.test(candidate) && !taken.has(candidate)) {
      return candidate
    }
    // The base passed the shape check above, so every suffix candidate does
    // too until the truncation runs out; then no candidate can fit the 48-
    // character shape.
    if (head.length === 0) return undefined
  }
}

/**
 * The slug of a workspace whose name yields nothing usable (reserved or not
 * slug-shaped): `ws-<first 8 of the id>`, made unique the same way (`-2`,
 * `-3`, …) against the slugs already taken. The base starts with `ws-`
 * (a letter) and is never reserved, so `uniqueWorkspaceSlug` always answers
 * for it; the backstop keeps the type honest.
 */
export function workspaceFallbackSlug(
  id: string,
  taken: ReadonlySet<string>,
): string {
  const base = `ws-${id.slice(0, 8)}`
  return uniqueWorkspaceSlug(base, taken) ?? base
}

/**
 * The canonical form of a slug-free app URL: the active workspace's slug
 * prefixed to the public href — only when that slug can be a URL segment
 * (slug-shaped and not reserved). A slug that `parseWorkspaceSlugFromPath`
 * could never resolve back must not be prefixed: re-prefixing it on every
 * navigation is a redirect loop, so such a workspace keeps the slug-free
 * URL, the pre-DJA-290 behavior. The prefix always starts with a single
 * `/`, so even a hostile `publicHref` (`//evil.com`) resolves against the
 * app's own origin, never another host.
 */
export function canonicalWorkspaceHref(
  publicHref: string,
  activeSlug: string | null | undefined,
): string {
  if (
    activeSlug === null ||
    activeSlug === undefined ||
    !WORKSPACE_SLUG_PATTERN.test(activeSlug) ||
    isReservedWorkspaceSlug(activeSlug)
  ) {
    return publicHref
  }
  return `/${activeSlug}${publicHref}`
}

/**
 * `true` when the first segment of the pathname is a workspace slug: not
 * reserved, shaped like a slug, and followed by an app section
 * (`APP_SECTIONS`, `settings` or `onboarding`). A bare `/<slug>` (no second
 * segment) is not a slug path — it has no internal route to belong to.
 */
export function parseWorkspaceSlugFromPath(pathname: string): string | null {
  const segments = pathname.split("/").filter((segment) => segment !== "")
  if (segments.length < 2) return null
  const [first, second] = segments
  if (isReservedWorkspaceSlug(first)) return null
  if (!WORKSPACE_SLUG_PATTERN.test(first)) return null
  if (!APP_SECTION_SEGMENTS.has(second)) return null
  return first
}

/**
 * Whether the output rewrite may prefix the pathname with a slug: the bare
 * root and non-app paths (sign-in, /auth/*, /mcp, server endpoints) never
 * are.
 */
export function isAppSectionPath(pathname: string): boolean {
  if (pathname === "/") return false
  const first = pathname.split("/")[1]
  return first !== undefined && APP_SECTION_SEGMENTS.has(first)
}

/**
 * `/<slug><pathname>` for app-section paths, the pathname unchanged when
 * there is no slug, the slug is malformed, or the path is not an app
 * section. Idempotent on the caller's decision: the router passes only
 * internal paths, never one it just prefixed.
 */
export function withWorkspaceSlugPath(
  pathname: string,
  slug: string | undefined,
): string {
  if (slug === undefined || !WORKSPACE_SLUG_PATTERN.test(slug)) {
    return pathname
  }
  if (!isAppSectionPath(pathname)) return pathname
  return `/${slug}${pathname}`
}

/**
 * What the `/_app` layout does with the slug of a real navigation (never a
 * preload), given the public href and the workspaces of the loaded shell:
 * - `stay`: the URL's slug is the shell's workspace (or the URL carries no
 *   slug and the active one cannot be a URL segment);
 * - `canonicalize`: a slug-free URL gets the active workspace's slug;
 * - `notFound`: the slug is not one of the user's workspaces;
 * - `switch`: the slug is another of the user's workspaces. `invalidate`
 *   is true only on the client: a server router lives for one request, and
 *   invalidating it re-runs the same load in-process — its server
 *   functions still resolve the old cookie, so the load lands on `switch`
 *   again and never ends. There the redirect alone switches: the response
 *   carries the new cookie.
 *
 * A full-page load of `/<slug>/…` normally lands on `stay`: in SSR the
 * session already resolves the workspace from the page path ahead of the
 * cookie (`resolveActiveWorkspace` in `src/server/session.ts`), so the shell
 * is that workspace. That load also records the path's workspace in the
 * active-workspace cookie — the same write a client navigation makes,
 * guarded to the path's slug and skipped when it equals the cookie's — so a
 * following slug-free load keeps the URL's workspace.
 */
export type WorkspaceSlugDecision =
  | { kind: "stay" }
  | { kind: "canonicalize"; href: string }
  | { kind: "notFound" }
  | { kind: "switch"; workspaceId: string; invalidate: boolean }

export function decideWorkspaceSlug(input: {
  activeSlug: string | null | undefined
  isClient: boolean
  publicHref: string
  workspaces: ReadonlyArray<{ id: string; slug: string | null }>
}): WorkspaceSlugDecision {
  // The public pathname (never the full href): a query string would smear
  // into the second segment (`/issues?team=…`) and hide a slug.
  const urlSlug = parseWorkspaceSlugFromPath(input.publicHref.split(/[?#]/)[0])
  if (urlSlug === null) {
    // The canonical href differs from the input exactly when the active
    // slug can be resolved back as a URL segment; a slug that could never
    // parse keeps the slug-free URL instead of a prefix-growing loop.
    const href = canonicalWorkspaceHref(input.publicHref, input.activeSlug)
    return href === input.publicHref
      ? { kind: "stay" }
      : { href, kind: "canonicalize" }
  }
  if (urlSlug === input.activeSlug) return { kind: "stay" }
  const target = input.workspaces.find((row) => row.slug === urlSlug)
  if (!target) return { kind: "notFound" }
  return { invalidate: input.isClient, kind: "switch", workspaceId: target.id }
}
