import {
  defaultRangeExtractor,
  type Range,
  useVirtualizer,
} from "@tanstack/react-virtual"
import * as React from "react"
import { useHydrated } from "@/lib/use-hydrated"

/**
 * The element that scrolls the page: the viewport of the shell's
 * `ScrollArea`. Null on the server and until the shell commits.
 */
const PageScrollContext = React.createContext<HTMLElement | null>(null)

export const PageScrollProvider = PageScrollContext.Provider

export function usePageScrollElement(): HTMLElement | null {
  return React.useContext(PageScrollContext)
}

type Spacer = "div" | "li" | "tr"

/**
 * Lists up to this many rows render every row: they are cheap, and the
 * browser's find-in-page and tests see them all.
 */
export const VIRTUAL_MIN_COUNT = 50

interface VirtualListProps<T> {
  /** Rows rendered on the server and before hydration (default: all). */
  ssrCount?: number
  /** Expected row height in px; real heights are measured. */
  estimateSize: number | ((item: T) => number)
  items: readonly T[]
  keyOf: (item: T) => string
  /** Lists up to this many rows are not virtualized (default 50). */
  minCount?: number
  /** Rows mounted above and below the visible window. */
  overscan?: number
  renderItem: (item: T, index: number) => React.ReactNode
  /**
   * The scrolling element. Defaults to the page (the shell's viewport);
   * pass a list's own scroller (a board column, the inbox pane) otherwise.
   */
  scrollElement?: HTMLElement | null
  /** Element of the spacers, valid inside the list's parent. */
  spacer?: Spacer
}

/**
 * A long list that only mounts the rows near the visible window
 * (TanStack Virtual). Rows stay in normal flow between spacers that hold
 * the height of the rows above and below, so the parent's styling (dividers,
 * `first:`/`last:` rules, a `ul`) works as with a plain list.
 *
 * The server and the hydration render emit the first `ssrCount` rows
 * unvirtualized, so the markup hydrates as rendered; on the client the
 * window takes over as soon as the scroller is known (right away on a
 * client-side navigation). A list of up to `minCount` rows renders them
 * all. Both modes keep one tree (spacers plus rows keyed by `keyOf`), so
 * crossing between them never remounts a row. Each `renderItem` must return
 * exactly one element: it is the row that gets measured. A focused row stays
 * mounted outside the window, with a spacer for the gap to the visible rows.
 */
export function VirtualList<T>({
  estimateSize,
  items,
  keyOf,
  minCount = VIRTUAL_MIN_COUNT,
  overscan = 8,
  renderItem,
  scrollElement,
  spacer = "div",
  ssrCount,
}: VirtualListProps<T>) {
  const pageScroll = usePageScrollElement()
  const scroller = scrollElement === undefined ? pageScroll : scrollElement
  const hydrated = useHydrated()
  const long = items.length > minCount
  const windowed = hydrated && long && scroller !== null
  // Unwindowed rows: the server's head until hydrated; a bounded head while
  // a long list waits for its own scroller; every row of a short list.
  let head = items.length
  if (!hydrated) head = Math.min(items.length, ssrCount ?? items.length)
  else if (long) head = Math.min(items.length, ssrCount ?? minCount)

  const anchorRef = React.useRef<HTMLElement | null>(null)
  const rowElements = React.useRef(new Map<React.Key, Element>())
  const [focusedKey, setFocusedKey] = React.useState<React.Key | null>(null)
  const focusedIndex =
    focusedKey === null
      ? -1
      : items.findIndex((item) => keyOf(item) === focusedKey)
  const rangeExtractor = React.useCallback(
    (range: Range) => {
      const indices = defaultRangeExtractor(range)
      if (focusedIndex >= 0 && !indices.includes(focusedIndex)) {
        indices.push(focusedIndex)
        indices.sort((a, b) => a - b)
      }
      return indices
    },
    [focusedIndex],
  )
  const focusKeyOf = React.useCallback((target: EventTarget | null) => {
    if (target instanceof Node) {
      for (const [key, element] of rowElements.current) {
        if (element.contains(target)) return key
      }
    }
    return null
  }, [])
  const scrollMargin = useOffsetInScroller(
    anchorRef,
    windowed ? scroller : null,
  )
  const estimate = React.useCallback(
    (index: number) => {
      if (typeof estimateSize === "number") return estimateSize
      const item = items[index]
      return item === undefined ? 40 : estimateSize(item)
    },
    [estimateSize, items],
  )
  const itemKey = React.useCallback(
    (index: number) => {
      const item = items[index]
      return item === undefined ? index : keyOf(item)
    },
    [items, keyOf],
  )
  const virtualizer = useVirtualizer({
    count: items.length,
    enabled: windowed,
    estimateSize: estimate,
    getItemKey: itemKey,
    getScrollElement: () => scroller,
    // The virtualizer scrolls its element to this offset when it attaches;
    // the default 0 would undo the router's restored scroll position.
    initialOffset: () => scroller?.scrollTop ?? 0,
    // Enabling virtualization must not render an empty window before the
    // size observer attaches: that would unmount a short list's focused row.
    initialRect: {
      height: scroller?.clientHeight ?? 0,
      width: scroller?.clientWidth ?? 0,
    },
    overscan,
    rangeExtractor,
    scrollMargin,
    // Scroll updates render in React's normal batch instead of inside the
    // scroll event, which kept the frame busy with several lists on a page.
    useFlushSync: false,
  })

  let before = 0
  let after = 0
  let rows: { gap: number; index: number; key: React.Key }[]
  if (windowed) {
    const virtual = virtualizer.getVirtualItems()
    const total = virtualizer.getTotalSize()
    rows = virtual.map((row, index) => ({
      gap: index === 0 ? 0 : row.start - (virtual[index - 1]?.end ?? row.start),
      index: row.index,
      key: row.key,
    }))
    const first = virtual[0]
    const last = virtual[virtual.length - 1]
    before = first ? first.start - scrollMargin : 0
    after = last ? total - (last.end - scrollMargin) : total
  } else {
    rows = items
      .slice(0, head)
      .map((item, index) => ({ gap: 0, index, key: keyOf(item) }))
  }

  // No DOM wrappers: skip the gaps when measuring and recording each row.
  // Record short-list rows too, so changing the count never loses focus.
  React.useLayoutEffect(() => {
    rowElements.current.clear()
    let node = anchorRef.current?.nextElementSibling ?? null
    for (const row of rows) {
      if (row.gap > 0) node = node?.nextElementSibling ?? null
      if (!node) break
      rowElements.current.set(row.key, node)
      if (windowed) {
        node.setAttribute("data-index", String(row.index))
        virtualizer.measureElement(node)
      }
      node = node.nextElementSibling
    }
    // Removing the focused key releases the pin; the browser chooses focus
    // (normally body), rather than silently focusing a different item.
    setFocusedKey(
      focusKeyOf(anchorRef.current?.ownerDocument.activeElement ?? null),
    )
  })

  React.useLayoutEffect(() => {
    const container = anchorRef.current?.parentElement
    if (!container) return
    const onFocusIn = (event: FocusEvent) =>
      setFocusedKey(focusKeyOf(event.target))
    const onFocusOut = (event: FocusEvent) =>
      setFocusedKey(focusKeyOf(event.relatedTarget))
    container.addEventListener("focusin", onFocusIn)
    container.addEventListener("focusout", onFocusOut)
    return () => {
      container.removeEventListener("focusin", onFocusIn)
      container.removeEventListener("focusout", onFocusOut)
    }
  }, [focusKeyOf])

  const Spacer = spacer
  return (
    <>
      <Spacer
        aria-hidden="true"
        data-slot="virtual-spacer"
        ref={(node: HTMLElement | null) => {
          anchorRef.current = node
        }}
        style={spacerStyle(before)}
      />
      {rows.map((row) => {
        const item = items[row.index]
        return item === undefined ? null : (
          <React.Fragment key={row.key}>
            {row.gap > 0 ? (
              <Spacer
                aria-hidden="true"
                data-slot="virtual-spacer"
                style={spacerStyle(row.gap)}
              />
            ) : null}
            <WindowRow index={row.index} item={item} render={renderItem} />
          </React.Fragment>
        )
      })}
      <Spacer
        aria-hidden="true"
        data-slot="virtual-spacer"
        style={spacerStyle(after)}
      />
    </>
  )
}

/**
 * One row of the window. Memoized on its item, index and render function,
 * so a scroll step renders only the rows entering the window; a new
 * `renderItem` (the page re-rendered) still re-renders every mounted row.
 */
const WindowRow = React.memo(function WindowRow<T>({
  index,
  item,
  render,
}: {
  index: number
  item: T
  render: (item: T, index: number) => React.ReactNode
}) {
  return <>{render(item, index)}</>
}) as <T>(props: {
  index: number
  item: T
  render: (item: T, index: number) => React.ReactNode
}) => React.ReactNode

function spacerStyle(height: number): React.CSSProperties {
  // A zero-height spacer still exists (it anchors the list's offset), but it
  // must not draw a divider, and inside a flex column (a board column) it
  // must keep its height instead of shrinking to fit the scroller.
  return {
    border: 0,
    flexShrink: 0,
    height: Math.max(0, height),
    margin: 0,
    padding: 0,
  }
}

/**
 * The distance from the top of the scroller's content to `anchor`. It is
 * measured after every render (scroll steps included) and whenever the
 * scroller's content or the list's parent resizes, so content above the list
 * changing size (a group collapsing, a banner appearing) moves the window
 * with it. Null scroller: the list is not windowed and nothing is measured.
 */
function useOffsetInScroller(
  anchor: React.RefObject<HTMLElement | null>,
  scroller: HTMLElement | null,
): number {
  const [offset, setOffset] = React.useState(0)
  const measure = React.useCallback(() => {
    const node = anchor.current
    if (!node || !scroller) return
    const next =
      node.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop
    setOffset((current) => (Math.abs(current - next) < 1 ? current : next))
  }, [anchor, scroller])
  React.useLayoutEffect(() => {
    measure()
  })
  React.useLayoutEffect(() => {
    if (!scroller) return
    const observer = new ResizeObserver(measure)
    for (const child of Array.from(scroller.children)) observer.observe(child)
    const parent = anchor.current?.parentElement
    if (parent) observer.observe(parent)
    return () => observer.disconnect()
  }, [anchor, measure, scroller])
  return offset
}
