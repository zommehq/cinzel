import {
  createRouter as createTanStackRouter,
  type ErrorComponentProps,
} from "@tanstack/react-router"
import { HydrationMarker } from "@/components/app/hydration-marker"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { invalidateShellCache } from "@/lib/router-data-cache"
import {
  parseWorkspaceSlugFromPath,
  withWorkspaceSlugPath,
} from "@/lib/workspace-slug"
import { routeTree } from "./routeTree.gen"

/**
 * The per-router-instance state of the workspace slug in the URL (DJA-290
 * part 3), exposed to route loaders through the router's root `context`
 * (the parent context of every route). Not `additionalContext`: TanStack
 * Start overwrites that option with `{ serverContext }` on every SSR
 * request, so a member read from it is `undefined` there. The input rewrite stores the slug it stripped; the
 * output rewrite reads it back. One instance per request on the server
 * (a fresh `getRouter()` per request) and one per tab on the client, so
 * two tabs — or two concurrent users — never share a slug.
 */
export interface WorkspaceSlugRouterContext {
  /**
   * Marks every cached route match invalid so the next lane re-runs all
   * loaders. The `/_app` layout calls it right after a workspace switch,
   * so the replace redirect that follows re-fetches every page in the new
   * context (the same effect the switcher gets from `router.invalidate()`).
   */
  invalidateMatches: () => void
  /**
   * The slug the input rewrite last saw in the URL (`undefined` while the
   * URL carries no slug). The layout compares it with the shell's active
   * workspace and clears it when no workspace may carry one (sign-in and
   * onboarding redirects).
   */
  workspaceSlug: { current: string | undefined }
}

export function getRouter() {
  const workspaceSlug: { current: string | undefined } = {
    current: undefined,
  }
  let invalidateAll: (() => void) | undefined
  const routerContext: WorkspaceSlugRouterContext = {
    invalidateMatches: () => invalidateAll?.(),
    workspaceSlug,
  }
  const router = createTanStackRouter({
    routeTree,
    defaultPreload: "intent",
    defaultPreloadDelay: 100,
    defaultStaleTime: 30_000,
    defaultErrorComponent: RouteError,
    scrollRestoration: true,
    context: routerContext,
    // `/<slug>/issues/…` in the address bar is the internal `/issues/…`:
    // the router never sees the slug as a path segment, so no route file
    // moves. `input` runs on every parse (the request URL, a popstate, a
    // navigation with an explicit `href`); `output` runs on every commit
    // (`buildLocation`), which is what `Link` renders and what history
    // stores.
    rewrite: {
      input: ({ url }) => {
        const slug = parseWorkspaceSlugFromPath(url.pathname)
        if (slug !== null) {
          workspaceSlug.current = slug
          url.pathname = url.pathname.slice(slug.length + 1)
        }
        return url
      },
      output: ({ url }) => {
        const next = withWorkspaceSlugPath(url.pathname, workspaceSlug.current)
        if (next !== url.pathname) url.pathname = next
        return url
      },
    },
  })
  // Every mutation ends in `router.invalidate()`; drop the cached app shell
  // there too, so teams, workspaces and preferences come back fresh.
  const invalidate = router.invalidate.bind(router)
  router.invalidate = (options) => {
    invalidateShellCache()
    return invalidate(options)
  }
  invalidateAll = () => router.invalidate()
  return router
}

function RouteError({ error }: ErrorComponentProps): React.JSX.Element {
  const { t } = useI18n()
  return (
    <main className="mx-auto max-w-md p-6">
      <h1 className="text-lg">{t("errors.common.pageFailed")}</h1>
      <p className="mt-2 text-destructive text-sm" role="alert">
        {translateError(error, t)}
      </p>
      <HydrationMarker />
    </main>
  )
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}
