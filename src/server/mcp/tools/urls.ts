import { WORKSPACE_SLUG_PATTERN } from "@/lib/workspace-slug"

/**
 * Canonical absolute URLs of the app's navigable records, for the `url`
 * field the MCP card tools return. The routes are the ones under
 * `src/routes/_app/` — `/issues/<id>`, `/projects/<id>`, `/documents/<id>`
 * and `/initiatives/<id>` — each prefixed with the workspace's slug, the
 * way the app's own URLs read: `${base}/<slug>/<segment>/<id>`. The slug
 * identifies the workspace on its own, so the link opens the card in the
 * right context in any browser.
 *
 * The base is the deployment's `APP_URL`: `mcp-http.ts` fills it into
 * `McpToolContext.appUrl` (trailing slash removed), and it resolves the
 * caller's workspace slug into `McpToolContext.workspaceSlug` once per
 * request. Without a base there is no canonical host to point at, and
 * without a slug there is no workspace in the path, so the `url` field
 * stays out of the payload — never invented.
 */

export type EntityUrlKind = "document" | "initiative" | "issue" | "project"

/** Route segment of each entity; the id is always appended, percent-encoded. */
const ENTITY_PATHS: Record<EntityUrlKind, string> = {
  document: "documents",
  initiative: "initiatives",
  issue: "issues",
  project: "projects",
}

/**
 * The app base with any trailing slash removed, or `undefined` when the
 * input is absent or only slashes: a base that cannot host a path cannot
 * build a URL, and a trailing slash must not survive into `entityUrl`.
 */
export function appUrlBase(appUrl?: string): string | undefined {
  if (!appUrl) return undefined
  const base = appUrl.replace(/\/+$/, "")
  return base === "" ? undefined : base
}

/**
 * `${base}/<slug>/<segment>/<id>` for one entity, `undefined` when the base
 * or the workspace slug is absent. The id is percent-encoded so a hostile
 * or legacy id cannot break the path (ids are UUIDs in practice). The slug
 * is `[a-z0-9-]{2,48}` by construction (workspace creation and migration
 * 0030 enforce the shape); a value that does not match it is hostile input
 * and yields no URL rather than a broken path. Idempotent on the base, so a
 * caller that did not strip the trailing slash still gets a single `/`.
 */
export function entityUrl(
  appUrl: string | undefined,
  kind: EntityUrlKind,
  id: string,
  workspaceSlug: string | undefined,
): string | undefined {
  const base = appUrlBase(appUrl)
  if (!base || !workspaceSlug) return undefined
  if (!WORKSPACE_SLUG_PATTERN.test(workspaceSlug)) return undefined
  return `${base}/${workspaceSlug}/${ENTITY_PATHS[kind]}/${encodeURIComponent(id)}`
}

/**
 * `{ url }` when the base and the slug can build one, `{}` otherwise:
 * spread into a payload so the field is present exactly when both exist.
 */
export function urlField(
  appUrl: string | undefined,
  kind: EntityUrlKind,
  id: string,
  workspaceSlug: string | undefined,
): { url: string } | Record<string, never> {
  const url = entityUrl(appUrl, kind, id, workspaceSlug)
  return url === undefined ? {} : { url }
}

/** Canonical raw-byte upload route; the caller substitutes the block index. */
export function attachmentChunkUrlTemplate(
  appUrl: string | undefined,
  id: string,
): string | undefined {
  const base = appUrlBase(appUrl)
  if (!base) return undefined
  return `${base}/attachments/${encodeURIComponent(id)}/chunks/{index}`
}
