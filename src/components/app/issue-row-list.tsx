import type * as React from "react"
import { ISSUE_ROW_HEIGHT_PX } from "./issue-row-caps"
import { VirtualList } from "./virtual-list"

// The budget constant and the per-group caps helper live in the JSX-free
// `issue-row-caps` module so the unit lane can test them; they are
// re-exported here so list consumers keep one import site.
export {
  deferredListHeightPx,
  GROUP_HEADER_HEIGHT_PX,
  groupRowCaps,
  ISSUE_ROW_HEIGHT_PX,
  reservedListHeightPx,
  SSR_ROW_LIMIT,
} from "./issue-row-caps"

/**
 * A list of issue rows (one group of `/issues`, `/my-issues`, a view, a
 * cycle). Only the rows near the visible window are mounted (TanStack
 * Virtual over the page scroller), so a list of hundreds of issues scrolls
 * with a few dozen rows in the DOM.
 *
 * Option (c) of the `/issues` SSR slice still holds for the first paint: the
 * server renders only the first `ssrLimit` rows, and the hydration render
 * emits the same rows so the markup adopts cleanly; then the window takes
 * over from the same loader data (no second fetch). Selection, keyboard
 * shortcuts and the bulk bar operate on the loader data, not the DOM, so
 * they cover every row. The reserved height of the deferred tail lives on
 * the route's list container (`min-height`, `reservedListHeightPx`), never
 * in a node of this tree.
 */
export function IssueRowList<T>({
  items,
  keyOf,
  renderRow,
  ssrLimit,
}: {
  items: readonly T[]
  keyOf: (item: T) => string
  renderRow: (item: T, index: number) => React.ReactNode
  ssrLimit: number
}) {
  return (
    <VirtualList
      estimateSize={ISSUE_ROW_HEIGHT_PX}
      items={items}
      keyOf={keyOf}
      renderItem={renderRow}
      ssrCount={ssrLimit}
    />
  )
}
