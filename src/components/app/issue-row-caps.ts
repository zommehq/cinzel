/**
 * Option (c) of the `/issues` SSR slice: the server renders only the first
 * rows of a long list; the rest mount client-side right after hydration.
 * This module is plain TypeScript (no JSX) so the budget helper stays
 * unit-testable in the unit lane, where the `.tsx` component cannot be
 * imported (the project's tsconfig keeps `jsx: preserve`).
 */

/** Rows the server renders before handing the list to the client. */
export const SSR_ROW_LIMIT = 50

/** Row root is `h-10` (40px) — `issue-row.tsx`. */
export const ISSUE_ROW_HEIGHT_PX = 40

/** Group header is `h-9` (36px) — the issue-list group headers. */
export const GROUP_HEADER_HEIGHT_PX = 36

/**
 * Exact final height of a deferred issue-list region: every row plus one
 * group header per rendered group. The `/issues` and `/my-issues` routes
 * put this value in the `min-height` of the list container in the SSR HTML
 * (an attribute of an existing element — never a new node inside the
 * keyed list, which shifts the hydration child-id allocation and detaches
 * the whole row subtree, so the tail never extends). With the reserved
 * height the SSR page is as tall as the hydrated page, so a restored
 * scroll position beyond the 50-row SSR head is not clamped when the tail
 * mounts. After hydration the natural content equals the reservation and
 * it is a no-op (no layout shift).
 */
export function deferredListHeightPx(
  totalRows: number,
  groupHeaders: number,
): number {
  return totalRows * ISSUE_ROW_HEIGHT_PX + groupHeaders * GROUP_HEADER_HEIGHT_PX
}

/**
 * The reserved list height for the current groups: every rendered header,
 * plus the rows of the **open** groups only. A collapsed group renders its
 * header alone, so counting its rows would leave a blank band below.
 */
export function reservedListHeightPx(
  groups: readonly { id: string; items: readonly unknown[] }[],
  collapsed: ReadonlySet<string>,
  withHeaders: boolean,
): number {
  const rows = groups.reduce(
    (sum, group) => (collapsed.has(group.id) ? sum : sum + group.items.length),
    0,
  )
  return deferredListHeightPx(rows, withHeaders ? groups.length : 0)
}

/**
 * Allocates a global row budget across status groups in visible order.
 * Each group gets at most its row count and the remaining budget; a group
 * that empties the budget leaves the later groups to client hydration
 * (cap 0). A collapsed group is skipped entirely — it spends nothing and
 * does not appear in the result. The budget is global, not per group:
 * with the default view grouped by status, five 40-row groups render 40 +
 * 10 + 0 + 0 + 0 rows on the server, not 50 × 5.
 */
export function groupRowCaps<
  T extends { id: string; items: readonly unknown[] },
>(
  groups: ReadonlyArray<T>,
  collapsed: ReadonlySet<string>,
  limit: number,
): Map<string, number> {
  const caps = new Map<string, number>()
  let remaining = limit
  for (const group of groups) {
    if (collapsed.has(group.id)) continue
    const cap = Math.min(group.items.length, remaining)
    caps.set(group.id, cap)
    remaining -= cap
  }
  return caps
}
