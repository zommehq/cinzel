import { useLocation } from "@tanstack/react-router"
import { useMemo } from "react"
import { type IssueQuery, parseIssueQuery } from "@/lib/issue-query"

/**
 * What the header's layout controls (the list/board switches, the "Exibição"
 * menu and the filter chips) act on, read from the router's location store.
 *
 * TanStack Router commits the URL when a navigation starts and only swaps the
 * rendered matches once the loaders settle, so `Route.useSearch()` keeps the
 * previous query while a read is in flight: the URL already says
 * `priority=high` and the header's links still carry the old one. The sidebar
 * reads the location store for the same reason (`app-shell`); the header's
 * actions follow it, so a click never acts on a query older than the filter
 * the user just applied. The page body keeps rendering the rows the loader
 * returned for the committed query.
 *
 * The same subscription says whether this page is still the one the URL
 * points at. During a layout switch the outgoing page stays mounted until the
 * destination settles: its menu is a stale surface, not an actionable one, so
 * `current` gates the trigger, the shortcut and an open menu. A hover preload
 * or a background refresh changes neither pathname nor search, so the gate
 * never closes on those.
 */
export function useIssueLayoutTransition(ownPathname: string): {
  /** The query the URL carries right now, in the shape the controls write. */
  current: boolean
  query: IssueQuery
} {
  const pathname = useLocation({ select: (location) => location.pathname })
  // Read through `parseIssueQuery` so the controls agree with the list whether
  // the router hands over raw strings or the validated arrays.
  const search = useLocation({
    select: (location) => location.search as Record<string, unknown>,
  })
  const query = useMemo(() => parseIssueQuery(search), [search])
  return { current: pathname === ownPathname, query }
}
