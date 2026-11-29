import { useCallback, useMemo, useState } from "react"

/**
 * Multi-selection over an ordered list of ids, Linear style: click toggles
 * one row, `Shift`+click extends from the last anchor over the visible order,
 * `Esc` clears. The state is immutable and the transitions are pure functions
 * so the rules are unit-tested without a DOM; `useSelection` wraps them in
 * React state for the list page.
 */
export interface SelectionState {
  /** Row the next range selection extends from; the last toggled id. */
  anchor: string | null
  ids: readonly string[]
}

export const emptySelection: SelectionState = { anchor: null, ids: [] }

export function isSelected(state: SelectionState, id: string): boolean {
  return state.ids.includes(id)
}

/** Adds or removes one id and moves the anchor onto it. */
export function toggleSelection(
  state: SelectionState,
  id: string,
): SelectionState {
  const ids = isSelected(state, id)
    ? state.ids.filter((value) => value !== id)
    : [...state.ids, id]
  return { anchor: id, ids }
}

/**
 * Selects every id between the anchor and `id` in `order` (both ends
 * included). Without an anchor, or when the anchor is no longer visible, it
 * behaves like a toggle. The anchor stays put so a second `Shift`+click
 * re-extends from the same origin, as in Linear and the file managers.
 */
export function selectRange(
  state: SelectionState,
  id: string,
  order: readonly string[],
): SelectionState {
  const from = state.anchor === null ? -1 : order.indexOf(state.anchor)
  const to = order.indexOf(id)
  if (from === -1 || to === -1) return toggleSelection(state, id)
  const [start, end] = from <= to ? [from, to] : [to, from]
  const range = order.slice(start, end + 1)
  const ids = [...state.ids]
  for (const value of range) if (!ids.includes(value)) ids.push(value)
  return { anchor: state.anchor, ids }
}

/** Selects every visible id; the anchor becomes the first one. */
export function selectAll(order: readonly string[]): SelectionState {
  return { anchor: order[0] ?? null, ids: [...order] }
}

/**
 * Drops ids that left the visible list (filter change, reload, deletion)
 * so a stale selection never targets a hidden row. Returns the same object
 * when nothing changed, which keeps React state from re-rendering.
 */
export function pruneSelection(
  state: SelectionState,
  order: readonly string[],
): SelectionState {
  const visible = new Set(order)
  const ids = state.ids.filter((id) => visible.has(id))
  const anchor =
    state.anchor !== null && visible.has(state.anchor) ? state.anchor : null
  if (ids.length === state.ids.length && anchor === state.anchor) return state
  return { anchor, ids }
}

/**
 * `useSelection(order: readonly string[])`: `order` is the visible id list
 * of the page, in display order (pass the current array each render).
 *
 * Returns:
 * - `ids`: selected ids still visible; `size`: how many;
 * - `isSelected(id)`;
 * - `toggle(id, range = false)`: toggles one row, or extends from the
 *   anchor over `order` when `range` (Shift+click);
 * - `selectAll()`, `clear()`;
 * - `prune(visible = order)`: drops ids that left the list from the stored
 *   state (call it from an effect when the list changes).
 */
export function useSelection(order: readonly string[]) {
  const [state, setState] = useState<SelectionState>(emptySelection)
  const visible = useMemo(() => pruneSelection(state, order), [state, order])
  const clear = useCallback(() => setState(emptySelection), [])
  const prune = useCallback(
    (list: readonly string[] = order) =>
      setState((current) => pruneSelection(current, list)),
    [order],
  )
  const selectAllRows = useCallback(() => setState(selectAll(order)), [order])
  const toggle = useCallback(
    (id: string, range = false) =>
      setState((current) =>
        range ? selectRange(current, id, order) : toggleSelection(current, id),
      ),
    [order],
  )
  return {
    clear,
    ids: visible.ids,
    isSelected: (id: string) => isSelected(state, id),
    prune,
    selectAll: selectAllRows,
    size: visible.ids.length,
    toggle,
  }
}
