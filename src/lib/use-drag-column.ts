import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import {
  type IssuePriority,
  type IssueStatus,
  isIssuePriority,
  isIssueStatus,
} from "@/lib/issue-fields"
import type { IssueGrouping } from "@/lib/issue-query"
import { createSignalScope } from "@/lib/signal-store"

/**
 * Moving cards between board columns. A column is one value of the board's
 * grouping (a status, a priority, a member or a project); dropping a card on
 * a column rewrites that one property through the matching command. The
 * planning and the optimistic overlay are pure functions so the rules are
 * unit-tested without a DOM; `createDragColumn` is the framework-free state
 * machine and `useDragColumn` its React binding for the board page. The
 * pointer and keyboard gestures come from the diceui kanban (dnd-kit):
 * `dragstart` → `start`, `dragover` → `enter`/`leave`, `dragend` → `drop` or
 * `end`, `dragcancel` → `end`.
 */
export const boardGroupings = [
  "status",
  "assignee",
  "priority",
  "project",
] as const satisfies readonly IssueGrouping[]
export type BoardGrouping = (typeof boardGroupings)[number]

export function isBoardGrouping(value: unknown): value is BoardGrouping {
  return (boardGroupings as readonly unknown[]).includes(value)
}

/** Column ids for the rows without a member or a project. */
export const unassignedColumn = "unassigned"
export const noProjectColumn = "no-project"

/** The row fields a column move reads and rewrites; a subset of `listIssues`. */
export interface DraggableIssue {
  assigneeUserId: string | null
  id: string
  priority: string
  projectId: string | null
  status: string
}

export type ColumnMove =
  | { assigneeUserId: string | null; issueId: string; kind: "assignee" }
  | { issueId: string; kind: "priority"; priority: IssuePriority }
  | { issueId: string; kind: "project"; projectId: string | null }
  | { issueId: string; kind: "status"; status: IssueStatus }

/** The column an issue sits in under `grouping`. */
export function columnOf(issue: DraggableIssue, grouping: BoardGrouping) {
  switch (grouping) {
    case "status":
      return issue.status
    case "priority":
      return issue.priority
    case "assignee":
      return issue.assigneeUserId ?? unassignedColumn
    case "project":
      return issue.projectId ?? noProjectColumn
  }
}

/**
 * The command a drop stands for, or `null` when it would change nothing
 * (same column) or names a value the grouping does not accept. Member and
 * project ids are not validated here: the server owns that check and the
 * error comes back through `commit`.
 */
export function planColumnMove(
  grouping: BoardGrouping,
  issue: DraggableIssue,
  toColumn: string,
): ColumnMove | null {
  if (columnOf(issue, grouping) === toColumn) return null
  const issueId = issue.id
  switch (grouping) {
    case "status":
      return isIssueStatus(toColumn)
        ? { issueId, kind: "status", status: toColumn }
        : null
    case "priority":
      return isIssuePriority(toColumn)
        ? { issueId, kind: "priority", priority: toColumn }
        : null
    case "assignee":
      return {
        assigneeUserId: toColumn === unassignedColumn ? null : toColumn,
        issueId,
        kind: "assignee",
      }
    case "project":
      return {
        issueId,
        kind: "project",
        projectId: toColumn === noProjectColumn ? null : toColumn,
      }
  }
}

/** The fields one local mutation rewrites on a row. */
export type IssuePatch = Partial<Omit<DraggableIssue, "id">>

/** The patch a column move stands for. */
export function patchOf(move: ColumnMove): IssuePatch {
  switch (move.kind) {
    case "status":
      return { status: move.status }
    case "priority":
      return { priority: move.priority }
    case "assignee":
      return { assigneeUserId: move.assigneeUserId }
    case "project":
      return { projectId: move.projectId }
  }
}

/**
 * The optimistic overlay, one entry per card, in two layers:
 * - `pending`: a local mutation whose command is in flight; the card is
 *   busy and accepts no other gesture;
 * - `confirmed`: what the server acked and the rows may not show yet; it
 *   survives until the next successful revalidation.
 * A failed mutation drops only its pending patch: the card shows its last
 * confirmed state again while the rows reload.
 */
export interface Overlay {
  confirmed: ReadonlyMap<string, IssuePatch>
  pending: ReadonlyMap<string, IssuePatch>
}

export const emptyOverlay: Overlay = {
  confirmed: new Map(),
  pending: new Map(),
}

const without = <V>(map: ReadonlyMap<string, V>, id: string) => {
  const next = new Map(map)
  next.delete(id)
  return next
}

/** Command in flight: the card is busy and shows the patch. */
export function begin(
  overlay: Overlay,
  id: string,
  patch: IssuePatch,
): Overlay {
  return { ...overlay, pending: new Map(overlay.pending).set(id, patch) }
}

/**
 * Command acked: the patch joins what the server already confirmed for the
 * card, as a new object so a refresh that started earlier cannot mistake it
 * for the generation it saw.
 */
export function confirm(
  overlay: Overlay,
  id: string,
  patch: IssuePatch,
): Overlay {
  const merged: IssuePatch = { ...overlay.confirmed.get(id), ...patch }
  return {
    confirmed: new Map(overlay.confirmed).set(id, merged),
    pending: without(overlay.pending, id),
  }
}

/**
 * Command failed: the card goes back to its last confirmed state, which is
 * still what the server holds; only the failed patch is dropped.
 */
export function revert(overlay: Overlay, id: string): Overlay {
  return { ...overlay, pending: without(overlay.pending, id) }
}

/**
 * Revalidation succeeded: the rows now carry every patch that was confirmed
 * when it began (`seen`), so those leave the overlay. Compared by identity,
 * so a patch confirmed while the refresh was running stays.
 */
export function reconcile(
  overlay: Overlay,
  seen: ReadonlyMap<string, IssuePatch>,
): Overlay {
  const confirmed = new Map(overlay.confirmed)
  for (const [id, patch] of seen) {
    if (confirmed.get(id) === patch) confirmed.delete(id)
  }
  return { ...overlay, confirmed }
}

/** The rows as the user sees them: confirmed patches, then pending on top. */
export function applyOverlay<T extends DraggableIssue>(
  issues: readonly T[],
  overlay: Overlay,
): T[] {
  if (overlay.confirmed.size === 0 && overlay.pending.size === 0) {
    return [...issues]
  }
  return issues.map((issue) => {
    const confirmed = overlay.confirmed.get(issue.id)
    const pending = overlay.pending.get(issue.id)
    return confirmed || pending ? { ...issue, ...confirmed, ...pending } : issue
  })
}

export interface DragColumnOptions<T extends DraggableIssue> {
  /** Runs the command of a drop; a rejection means the move did not persist. */
  commit: (move: ColumnMove) => Promise<void>
  grouping: () => BoardGrouping
  issues: () => readonly T[]
  /** A command failed: the card is back to its confirmed state and reloading. */
  onError?: (error: unknown, issueId: string) => void
  /** The command persisted but the reload failed; the overlay stays. */
  onRefreshError?: (error: unknown, issueId: string) => void
  /** Reloads the rows; it must resolve only once `issues()` is up to date. */
  refresh: () => Promise<void>
}

/**
 * DOM-free drag state for the board: which card is in flight, which column
 * is under it and the overlay. The board component wires the dnd-kit events
 * (drag start, drag over, drag end and drag cancel) onto these gestures, so
 * the state stays testable in Node. Every local mutation of a card, drop or
 * not, goes through `mutate`, so one rule governs them all. Accessors return
 * the latest values; `subscribe`/`getVersion` expose the changes for
 * `useSyncExternalStore`.
 */
export function createDragColumn<T extends DraggableIssue>(
  options: DragColumnOptions<T>,
) {
  const scope = createSignalScope()
  const createSignal = scope.signal
  const [dragging, setDragging] = createSignal<string | null>(null)
  const [over, setOver] = createSignal<string | null>(null)
  const [overlay, setOverlay] = createSignal<Overlay>(emptyOverlay)

  const end = () => {
    setDragging(null)
    setOver(null)
  }

  const isPending = (issueId: string) => overlay().pending.has(issueId)
  const issues = () => applyOverlay(options.issues(), overlay())

  const refresh = async (issueId: string) => {
    const seen = new Map(overlay().confirmed)
    try {
      await options.refresh()
    } catch (error) {
      options.onRefreshError?.(error, issueId)
      return
    }
    setOverlay((current) => reconcile(current, seen))
  }

  /**
   * Shows `patch` at once, runs `command`, then reloads the rows. Success
   * keeps the patch until a reload shows it; failure reverts the card to its
   * last confirmed state, reports it and reloads anyway. A busy card refuses
   * the mutation.
   */
  const mutate = async (
    issueId: string,
    patch: IssuePatch,
    command: () => Promise<void>,
  ) => {
    if (isPending(issueId)) return
    setOverlay((current) => begin(current, issueId, patch))
    try {
      await command()
    } catch (error) {
      setOverlay((current) => revert(current, issueId))
      options.onError?.(error, issueId)
      await refresh(issueId)
      return
    }
    setOverlay((current) => confirm(current, issueId, patch))
    await refresh(issueId)
  }

  return {
    dragging,
    /** Enter or hover a column; `null` clears it (drag left the board). */
    enter: (columnId: string) => {
      if (dragging() !== null) setOver(columnId)
    },
    end,
    /** The rows to render: the loader's rows plus the overlay. */
    issues,
    /** Busy: a command of the card is in flight. */
    isPending,
    leave: (columnId: string) => {
      if (over() === columnId) setOver(null)
    },
    mutate,
    over,
    subscribe: scope.subscribe,
    /**
     * Drops the card in flight on `columnId`: plans the move against the
     * rows as the user sees them and runs it through `mutate`. A drop on
     * the card's own column is a no-op.
     */
    getVersion: scope.getVersion,
    drop: async (columnId: string) => {
      const issueId = dragging()
      end()
      if (issueId === null) return
      const issue = issues().find((row) => row.id === issueId)
      if (!issue) return
      const move = planColumnMove(options.grouping(), issue, columnId)
      if (!move) return
      await mutate(issueId, patchOf(move), () => options.commit(move))
    },
    /** A busy card cannot start another move. */
    start: (issueId: string) => {
      if (isPending(issueId)) return
      setDragging(issueId)
      setOver(null)
    },
  }
}

/**
 * `useDragColumn(options)`: pass the options of each render
 * (`DragColumnOptions<T>` with plain accessors `grouping: () => …`,
 * `issues: () => rows`; the latest ones are always used, so inline
 * closures are fine).
 *
 * Returns, re-rendering on every change:
 * - `dragging`: id of the card in flight or `null`; `over`: column id under
 *   it or `null`;
 * - `issues`: the loader's rows with the optimistic overlay applied;
 * - `isPending(issueId)`: a command of that card is in flight;
 * - `start(issueId)`, `enter(columnId)`, `leave(columnId)`, `end()`,
 *   `drop(columnId)`, `mutate(issueId, patch, command)`: the gestures, to
 *   be wired onto the dnd-kit drag events by the board component.
 */
export function useDragColumn<T extends DraggableIssue>(
  options: DragColumnOptions<T>,
) {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const [core] = useState(() =>
    createDragColumn<T>({
      commit: (move) => optionsRef.current.commit(move),
      grouping: () => optionsRef.current.grouping(),
      issues: () => optionsRef.current.issues(),
      onError: (error, issueId) => optionsRef.current.onError?.(error, issueId),
      onRefreshError: (error, issueId) =>
        optionsRef.current.onRefreshError?.(error, issueId),
      refresh: () => optionsRef.current.refresh(),
    }),
  )
  const version = useSyncExternalStore(
    core.subscribe,
    core.getVersion,
    core.getVersion,
  )
  const rows = options.issues()
  // biome-ignore lint/correctness/useExhaustiveDependencies: version tracks the overlay
  const issues = useMemo(() => core.issues(), [core, version, rows])
  useEffect(() => () => core.end(), [core])
  return {
    dragging: core.dragging(),
    drop: core.drop,
    end: core.end,
    enter: core.enter,
    isPending: core.isPending,
    issues,
    leave: core.leave,
    mutate: core.mutate,
    over: core.over(),
    start: core.start,
  }
}
