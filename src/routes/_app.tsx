import {
  createFileRoute,
  notFound,
  Outlet,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { AppShell } from "@/components/app/app-shell"
import type { IssueComposerInput } from "@/components/app/issue-composer"
import { cachedShell, invalidateShellCache } from "@/lib/router-data-cache"
import {
  type SettingsSearch,
  validateSettingsSearch,
} from "@/lib/settings-sections"
import { decideWorkspaceSlug } from "@/lib/workspace-slug"
import type { WorkspaceSlugRouterContext } from "@/router"
import { createIssueFn, loadAppShell, selectWorkspaceFn } from "@/server/fns"

const invalidWorkspaceKey = "errors.workspace.invalid"

export const Route = createFileRoute("/_app")({
  // `?settings=<section>` (and `&skill=<id>`) opens the settings modal over
  // any app page (`SettingsDialog` in the shell). Validated here, once, so
  // every page shares the same contract and an unknown value reads as closed.
  validateSearch: (search: Record<string, unknown>): SettingsSearch =>
    validateSettingsSearch(search),
  beforeLoad: async (context) => {
    // The slug lane travels through the router's root `context` (set in
    // `getRouter`), never `additionalContext`: TanStack Start replaces that
    // one with `{ serverContext }` on every SSR request. The root route is
    // untyped (`createRootRoute`), so the context is cast to pull the two
    // members out.
    const { location, preload } = context
    const { invalidateMatches, workspaceSlug } =
      context.context as unknown as WorkspaceSlugRouterContext
    let shell: Awaited<ReturnType<typeof loadAppShell>>
    try {
      shell = await cachedShell(loadAppShell, { preload })
    } catch (error) {
      // The server resolves the workspace from the slug of the request (the
      // SSR page path or the client header) and refuses one that is not the
      // caller's with `errors.workspace.invalid` (a `ValidationError`, whose
      // `message` is the key and survives the server-function boundary). A
      // workspace that does not exist for this user is a 404, not the 500
      // of a loader error; the root's not-found component shows the key.
      if (error instanceof Error && error.message === invalidWorkspaceKey) {
        throw notFound({ data: { key: invalidWorkspaceKey } })
      }
      throw error
    }
    if (!shell.authenticated) {
      // Nothing outside an app section carries a slug; clear the one the
      // input rewrite saw, so the sign-in redirect is committed clean.
      workspaceSlug.current = undefined
      throw redirect({ to: "/sign-in" })
    }
    if (shell.needsWorkspace && !location.pathname.startsWith("/onboarding")) {
      workspaceSlug.current = undefined
      throw redirect({ to: "/onboarding" })
    }
    if (!shell.needsWorkspace && location.pathname.startsWith("/onboarding")) {
      throw redirect({ to: "/issues" })
    }
    // The workspace lives in the URL path (`/<slug>/issues/<id>`): the
    // input rewrite stripped it and stored it on this router instance, and
    // `location.publicHref` keeps the public form. A real navigation —
    // never a preload — decides:
    // - a slug of one of the user's workspaces is the page's workspace. If
    //   it differs from the cookie's active one, the navigation is the
    //   switch: `selectWorkspaceFn` revalidates the membership server-side
    //   and aligns the cookie (which stays the default for slug-free
    //   entry), the client drops the shell cache and every cached route
    //   match (never the server: see `decideWorkspaceSlug`), and the
    //   replace redirect re-enters the same URL so every page loads again
    //   in the new context;
    // - a slug that is not one of the user's workspaces never switches and
    //   never reveals whether that workspace exists: the app's error
    //   screen, nothing else;
    // - a slug-free URL (an old `/issues/<id>` link) is canonicalized with
    //   a replace redirect that carries the active workspace's slug: the
    //   redirect's own `href` goes through the input rewrite, which stores
    //   the slug, and the output then commits the prefixed path.
    if (!preload && !shell.needsWorkspace) {
      const decision = decideWorkspaceSlug({
        activeSlug: shell.workspace.slug,
        isClient: typeof window !== "undefined",
        publicHref: location.publicHref ?? "",
        workspaces: shell.workspaces,
      })
      if (decision.kind === "canonicalize") {
        throw redirect({ replace: true, href: decision.href })
      }
      if (decision.kind === "notFound") {
        // The router's own `notFound()` (not an `AppError`): the response is
        // a 404, not the 500 of a loader error. The root's not-found
        // component shows the translated key.
        throw notFound({ data: { key: invalidWorkspaceKey } })
      }
      if (decision.kind === "switch") {
        await selectWorkspaceFn({ data: { workspaceId: decision.workspaceId } })
        if (decision.invalidate) {
          invalidateShellCache()
          invalidateMatches()
        }
        throw redirect({ replace: true, href: location.publicHref })
      }
    }
    return { shell }
  },
  // The layout must re-run on every real navigation, not only when the
  // shell cache expires: the slug decision (switch, not-found,
  // canonicalize) is evaluated per URL. Preloads keep the default caching
  // — a hover never switches the context.
  shouldReload: ({ preload }) => !preload,
  component: AppLayout,
})

function AppLayout() {
  const { shell } = Route.useRouteContext()
  const router = useRouter()

  if (!shell.authenticated) return null
  if (shell.needsWorkspace) return <Outlet />

  return (
    <AppShell
      onCreateIssue={async (input: IssueComposerInput) => {
        const created = await createIssueFn({ data: input })
        // `sync`: wait for the background revalidation too. Without it the
        // navigation below drops the reloaded list, and the 30 s stale time
        // serves the old one when the user goes back (the new issue is missing).
        await router.invalidate({ sync: true })
        await router.navigate({
          params: { issueId: created.id },
          to: "/issues/$issueId",
        })
        return { id: created.id }
      }}
      onSelectWorkspace={async (workspaceId) => {
        const target = shell.workspaces.find((row) => row.id === workspaceId)
        await selectWorkspaceFn({ data: { workspaceId } })
        await router.invalidate()
        // The switch changes the URL, not only the context: navigate with
        // the new slug in the `href` so the input rewrite — not the stale
        // internal path — commits it.
        if (target?.slug) {
          await router.navigate({ href: `/${target.slug}/issues` })
        } else {
          await router.navigate({ search: {}, to: "/issues" })
        }
      }}
      teams={shell.teams}
      userEmail={shell.user.email}
      userName={shell.user.name}
      workspace={shell.workspace}
      workspaces={shell.workspaces}
    />
  )
}
