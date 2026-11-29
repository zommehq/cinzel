import {
  createCsrfMiddleware,
  createMiddleware,
  createStart,
} from "@tanstack/react-start"
import { parseWorkspaceSlugFromPath } from "@/lib/workspace-slug"

const SECURITY_HEADERS: Record<string, string> = {
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "SAMEORIGIN",
}

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value)
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

const requestHardening = createMiddleware({ type: "request" }).server(
  async ({ next }) => {
    const result = await next()
    if (result instanceof Response) {
      return withSecurityHeaders(result)
    }
    return {
      ...result,
      response: withSecurityHeaders(result.response),
    }
  },
)

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
})

/**
 * Client function middleware (DJA-290 part 3): every server function call
 * carries the workspace slug of the tab's address bar as
 * `x-cinzel-workspace`, so each tab resolves its own workspace on the
 * server instead of the shared cookie's. The slug is read from
 * `window.location` — the URL the router committed (the output rewrite put
 * the slug there), so it is always the tab's current slug. In-process SSR
 * server function calls never run this middleware: they resolve the slug
 * from the page path in `requireWorkspaceMember` instead.
 */
const workspaceSlugMiddleware = createMiddleware({
  type: "function",
}).client(async ({ next }) => {
  // Server functions called during SSR also run the client chain, where
  // there is no window: the server resolves the slug from the page path.
  if (typeof window === "undefined") return next()
  const slug = parseWorkspaceSlugFromPath(window.location.pathname)
  if (slug === null) return next()
  return next({ headers: { "x-cinzel-workspace": slug } })
})

export const startInstance = createStart(() => ({
  functionMiddleware: [workspaceSlugMiddleware],
  requestMiddleware: [requestHardening, csrfMiddleware],
}))
