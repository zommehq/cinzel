import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"

/**
 * The hook reads the router's location store, which TanStack Router updates
 * when a navigation *starts* (the URL is committed then; the rendered matches,
 * and with them `Route.useSearch()`, follow once the loaders settle). The mock
 * is that store: `select` runs against a location the test moves by hand.
 */
const location = vi.hoisted(() => ({
  pathname: "/issues",
  search: {} as Record<string, unknown>,
}))

vi.mock("@tanstack/react-router", () => ({
  useLocation: (opts: {
    select: (value: {
      pathname: string
      search: Record<string, unknown>
    }) => unknown
  }) => opts.select(location),
}))

const { useIssueLayoutTransition } = await import(
  "./use-issue-layout-transition"
)
const { serializeIssueQuery } = await import("./issue-query")

interface Seen {
  current: boolean
  query: Record<string, string | string[]>
}

function runHook(ownPathname: string): Seen {
  let seen: Seen | null = null
  function Probe() {
    seen = useIssueLayoutTransition(ownPathname) as unknown as Seen
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  if (!seen) throw new Error("the probe did not run")
  return seen
}

test("the layout controls act on the query the URL carries", () => {
  location.pathname = "/issues"
  location.search = { priority: "high", team: "team-1" }
  const header = runHook("/issues")
  expect(header.query).toEqual({ priority: ["high"], team: "team-1" })
  expect(header.current).toBe(true)
  // What a header link writes back is the URL's own filter, so switching the
  // layout cannot drop a filter the user applied.
  expect(serializeIssueQuery({ ...header.query, layout: undefined })).toEqual({
    priority: "high",
    team: "team-1",
  })
})

test("a filter the URL drops never reaches the controls", () => {
  location.pathname = "/issues"
  location.search = { team: "team-1" }
  expect(runHook("/issues").query).toEqual({ team: "team-1" })
  // The URL moved on without the filter; the controls follow it at once,
  // whether or not the page behind them has reloaded.
  location.search = { priority: "high", team: "team-1" }
  expect(runHook("/issues").query).toEqual({
    priority: ["high"],
    team: "team-1",
  })
  location.search = { team: "team-1" }
  expect(runHook("/issues").query).toEqual({ team: "team-1" })
})

test("the gate closes on the page the URL left and opens when it comes back", () => {
  location.pathname = "/board"
  location.search = { priority: "high" }
  // The list, still mounted under a URL that moved to the board.
  expect(runHook("/issues")).toEqual({
    current: false,
    query: { priority: ["high"] },
  })
  // The board the URL points at keeps its controls.
  expect(runHook("/board").current).toBe(true)
  // Back/forward returns the URL, and with it the list's controls.
  location.pathname = "/issues"
  expect(runHook("/issues").current).toBe(true)
})

test("keys the page does not own stay out of the query the controls act on", () => {
  location.pathname = "/issues"
  location.search = {
    layout: "board",
    priority: ["high", "none"],
    settings: "general",
    skill: "x",
    unknown: "y",
  }
  expect(runHook("/issues").query).toEqual({
    layout: "board",
    priority: ["high", "none"],
  })
})
