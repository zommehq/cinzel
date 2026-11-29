import { createFileRoute } from "@tanstack/react-router"

/**
 * Literal `/_health/ready` — the private app + database health probe (P6).
 *
 * The `[_]` keeps the leading underscore LITERAL: an unescaped `_health`
 * file would be a pathless layout and would publish `/ready` instead
 * (review T001137 F1) — the generated route tree is asserted by
 * `src/server/health.test.ts`. One common Start handler serves the Node,
 * Cloudflare and EdgeR builds (mcp.ts pattern); the proxy guard, the
 * strict-literal path check, the GET-only policy and the exact bodies live
 * in `@/server/health`.
 *
 * Start dispatches with `handlers[method] ?? handlers.ANY`: without `ANY`,
 * every method that is not registered here (OPTIONS, PROPFIND, TRACE, a
 * forged token) falls through to the document render and answers 200 HTML
 * on a private path, bypassing the guard (review T082815 F1, executed).
 * `ANY: healthHandler` routes the catch-all into the same handler, which
 * answers 405 for any non-GET method and 404 when any proxy header is
 * present — before env or SQL.
 */
export const Route = createFileRoute("/_health/ready")({
  server: {
    handlers: {
      ANY: healthHandler,
      DELETE: healthHandler,
      GET: healthHandler,
      HEAD: healthHandler,
      PATCH: healthHandler,
      POST: healthHandler,
      PUT: healthHandler,
    },
  },
})

async function healthHandler({ request }: { request: Request }) {
  const { handleHealthReadyRequest } = await import("@/server/health")
  return handleHealthReadyRequest(request)
}
