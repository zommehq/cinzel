import { createMemoryHistory } from "@tanstack/history"
import {
  BaseRootRoute,
  BaseRoute,
  createNonReactiveMutableStore,
  createNonReactiveReadonlyStore,
  RouterCore,
} from "@tanstack/router-core"
import { afterEach, expect, test, vi } from "vitest"
import { cachedShell, resetSessionCaches } from "@/lib/router-data-cache"

// The Solid router pulls client-only Solid APIs into this Node test, so the
// test drives the framework-agnostic core it is built on. The app registers
// its own route tree type, so this ad hoc router is typed by hand.
type TestRouter = {
  clearCache: () => void
  load: () => Promise<void>
  navigate: (options: { to: string }) => Promise<void>
  state: {
    matches: {
      context: { shell?: { user: string } }
      loaderData?: unknown
      routeId: string
    }[]
  }
}
const Router = RouterCore as unknown as new (
  options: object,
  stores: () => object,
) => TestRouter
const Root = BaseRootRoute as unknown as new (
  options: object,
) => {
  addChildren: (children: unknown[]) => unknown
}
const Route = BaseRoute as unknown as new (options: object) => unknown

afterEach(() => {
  vi.unstubAllGlobals()
})

// The production `defaultStaleTime`: user A's loader result is still fresh
// when B signs in on the same tab within 30 s.
test("signing in as another user never shows the previous user's shell or data", async () => {
  vi.stubGlobal("window", { location: { origin: "http://localhost" } })
  let user = "A"
  const root = new Root({
    beforeLoad: async () => ({
      shell: await cachedShell(async () => ({
        authenticated: true,
        needsWorkspace: false,
        user,
      })),
    }),
  })
  const issues = new Route({
    getParentRoute: () => root,
    loader: () => ({ owner: user }),
    path: "issues",
  })
  const signIn = new Route({ getParentRoute: () => root, path: "sign-in" })
  const router = new Router(
    {
      defaultStaleTime: 30_000,
      history: createMemoryHistory({ initialEntries: ["/issues"] }),
      isServer: false,
      routeTree: root.addChildren([issues, signIn]),
    },
    () => ({
      batch: (fn: () => void) => fn(),
      createMutableStore: createNonReactiveMutableStore,
      createReadonlyStore: createNonReactiveReadonlyStore,
    }),
  )
  await router.load()

  resetSessionCaches(router) // sign-out
  await router.navigate({ to: "/sign-in" })
  user = "B"
  resetSessionCaches(router) // sign-in
  await router.navigate({ to: "/issues" })

  const match = router.state.matches.find((m) => m.routeId === "/issues")
  expect(match?.loaderData).toEqual({ owner: "B" })
  expect(match?.context.shell?.user).toBe("B")
})
