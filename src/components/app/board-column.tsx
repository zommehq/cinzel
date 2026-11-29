import {
  type Announcements,
  closestCorners,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DroppableContainer,
  getFirstCollision,
  KeyboardCode,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import * as React from "react"
import type { IssueComposerDefaults } from "@/components/app/app-shell"
import { IssueCard, type IssueCardModel } from "@/components/app/issue-card"
import { VirtualList } from "@/components/app/virtual-list"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Kanban,
  KanbanBoard,
  KanbanColumn,
  KanbanItem,
  KanbanOverlay,
} from "@/components/ui/kanban"
import { useI18n } from "@/lib/i18n/context"
import type { IssueRowSource } from "@/lib/issue-row-model"
import {
  type BoardGrouping,
  columnOf,
  type DraggableIssue,
} from "@/lib/use-drag-column"
import { cn } from "@/lib/utils"
import MoreHorizontalIcon from "~icons/tabler/dots"
import PlusIcon from "~icons/tabler/plus"
import { IconButton } from "./icon-button"

export interface BoardColumnModel {
  /** Leading glyph of the header: the status circle or the priority bars. */
  icon?: React.ReactNode
  /** The grouping value the column stands for; the drop target id. */
  id: string
  label: string
}

export interface BoardColumnSpec extends BoardColumnModel {
  /** What the column's `+` seeds the composer with. */
  composerDefaults: IssueComposerDefaults
}

/**
 * The board's drag state: the `useDragColumn` binding. The diceui kanban
 * (dnd-kit) owns the pointer and keyboard gestures and maps them onto these
 * — `dragstart` → `start`, `dragover` → `enter`/`leave`, `dragend` → `drop`
 * or `end`, `dragcancel` → `end`; the optimistic overlay and the commit are
 * the hook's.
 */
export interface BoardDragState<T extends DraggableIssue> {
  /** Id of the card in flight, if any. */
  dragging: string | null
  /** The column the card in flight hovers, if any. */
  over: string | null
  /** The rows with the optimistic overlay applied. */
  issues: T[]
  isPending: (issueId: string) => boolean
  enter: (columnId: string) => void
  end: () => void
  drop: (columnId: string) => Promise<void> | void
  leave: (columnId: string) => void
  start: (issueId: string) => void
}

/**
 * A board row: everything the drag needs (`DraggableIssue`) plus everything
 * `toIssueRow` reads (`IssueRowSource`), so the board can hand the concrete
 * type to the diceui kanban — whose generic only resolves for a concrete
 * type. The route's `listIssues` rows satisfy both.
 */
export type BoardRow = IssueRowSource & DraggableIssue

const directions = new Set<string>([
  KeyboardCode.Down,
  KeyboardCode.Right,
  KeyboardCode.Up,
  KeyboardCode.Left,
])

function isDirectionCode(code: string): code is KeyboardCode {
  return directions.has(code)
}

/**
 * One arrow key jumps the card to the next droppable container in that
 * direction (the diceui kanban's own getter, ported here so the board's
 * sensors can carry it), so crossing a column takes a single press instead
 * of several 25px steps.
 */
const boardCoordinates: KeyboardCoordinateGetter = (event, { context }) => {
  const { active, droppableRects, droppableContainers, collisionRect } = context
  if (!isDirectionCode(event.code)) return undefined
  event.preventDefault()
  if (!active || !collisionRect) return undefined
  const filtered: DroppableContainer[] = []
  for (const entry of droppableContainers.getEnabled()) {
    if (!entry || entry.disabled) continue
    const rect = droppableRects.get(entry.id)
    if (!rect) continue
    switch (event.code) {
      case KeyboardCode.Down:
        if (collisionRect.top < rect.top) filtered.push(entry)
        break
      case KeyboardCode.Up:
        if (collisionRect.top > rect.top) filtered.push(entry)
        break
      case KeyboardCode.Left:
        if (collisionRect.left >= rect.left + rect.width) filtered.push(entry)
        break
      case KeyboardCode.Right:
        if (collisionRect.left + collisionRect.width <= rect.left)
          filtered.push(entry)
        break
    }
  }
  const collisions = closestCorners({
    active,
    collisionRect,
    droppableRects,
    droppableContainers: filtered,
    pointerCoordinates: null,
  })
  const closestId = getFirstCollision(collisions, "id")
  if (closestId == null) return undefined
  const droppable = droppableContainers.get(closestId)
  const node = droppable?.node.current
  const rect = droppable?.rect.current
  if (!node || !rect) return undefined
  return { x: rect.left, y: rect.top }
}

/**
 * The board: the diceui kanban around Cinzel's columns. Only cards move —
 * the columns carry no drag listeners (reordering stays off) but keep their
 * droppable rect, so a card can land on an empty column. There is no manual
 * order inside a column (the server orders), so the kanban's local
 * reordering is not wired: a drop plans a single-property move against the
 * `useDragColumn` state, and a drop inside the same column is a no-op.
 */
export function BoardKanban({
  canceledCount,
  canceledVisible,
  columns,
  drag,
  grouping,
  onCreate,
  onStatusCycle,
  onToggleCanceled,
  rowModel,
}: {
  /** Hidden canceled issues; shown next to the show-canceled item when > 0. */
  canceledCount?: number
  /** Whether the canceled column is currently drawn. */
  canceledVisible?: boolean
  columns: BoardColumnSpec[]
  /** The board's `useDragColumn` state. */
  drag: BoardDragState<BoardRow>
  grouping: BoardGrouping
  /** Seeds the composer when a column's `+` is used. */
  onCreate: (defaults: IssueComposerDefaults) => void
  onStatusCycle: (issue: IssueCardModel) => void
  /**
   * When set, the header `…` offers show/hide canceled. Callers that group
   * by something else omit it: the item would not fit.
   */
  onToggleCanceled?: () => void
  /** Maps a row to the card model the `IssueCard` renders. */
  rowModel: (row: BoardRow) => IssueCardModel
}) {
  const { t } = useI18n()
  const sensors = useSensors(
    // The distance threshold is what keeps a plain click a click: dnd-kit
    // swallows the click of any drag it activates.
    useSensor(MouseSensor, { activationConstraint: { distance: 2 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 5 },
    }),
    useSensor(KeyboardSensor, { coordinateGetter: boardCoordinates }),
  )

  /** The droppables the kanban sees: the columns and, inside them, the cards. */
  const value = React.useMemo(() => {
    const byColumn: Record<UniqueIdentifier, BoardRow[]> = {}
    for (const column of columns) byColumn[column.id] = []
    for (const row of drag.issues) {
      byColumn[columnOf(row, grouping)]?.push(row)
    }
    return byColumn
  }, [columns, drag.issues, grouping])

  /** The column an id (card or column) sits in, or `null` outside the board. */
  const columnOfDrop = (id: string | number | null | undefined) => {
    if (id === null || id === undefined) return null
    const key = String(id)
    if (key in value) return key
    for (const [columnId, rows] of Object.entries(value)) {
      if (rows.some((row) => row.id === key)) return columnId
    }
    return null
  }

  const cardOf = (id: string | number) => {
    const key = String(id)
    for (const rows of Object.values(value)) {
      const row = rows.find((candidate) => candidate.id === key)
      if (row) return row
    }
    return undefined
  }

  /** The issue's display key, what the announcements read aloud. */
  const keyOf = (id: string | number) => cardOf(id)?.key

  const labelOf = (columnId: string | null) =>
    columns.find((column) => column.id === columnId)?.label ?? ""

  const positionIn = (id: string, columnId: string | null) => {
    const rows = columnId ? (value[columnId] ?? []) : []
    const index = rows.findIndex((row) => row.id === id)
    return { position: index === -1 ? 1 : index + 1, total: rows.length }
  }

  /**
   * The announcements dnd-kit reads aloud while a card is in flight. Plain
   * object (no memo): the messages are computed only when the screen
   * reader asks for them.
   */
  const announcements: Announcements = {
    onDragStart({ active }) {
      const key = keyOf(active.id)
      if (key === undefined) return undefined
      const { position, total } = positionIn(
        String(active.id),
        columnOfDrop(active.id),
      )
      return t("issues.dragPickedUp", { key, position, total })
    },
    onDragOver({ active, over }) {
      if (!over) return undefined
      const key = keyOf(active.id)
      if (key === undefined) return undefined
      const overColumn = columnOfDrop(over.id)
      const activeColumn = columnOfDrop(active.id)
      // Another column: the server orders its cards, so a position there
      // would be made up (an empty column read "position 1 of 0").
      if (overColumn !== activeColumn) {
        return t("issues.dragOverIn", { column: labelOf(overColumn), key })
      }
      const { position, total } = positionIn(String(over.id), overColumn)
      return t("issues.dragOver", { key, position, total })
    },
    onDragEnd({ active, over }) {
      if (!over) return undefined
      const key = keyOf(active.id)
      if (key === undefined) return undefined
      const overColumn = columnOfDrop(over.id)
      const activeColumn = columnOfDrop(active.id)
      // Another column: the server orders its cards, so a position there
      // would be made up (an empty column read "position 1 of 0").
      if (overColumn !== activeColumn) {
        return t("issues.dragDroppedIn", { column: labelOf(overColumn), key })
      }
      const { position, total } = positionIn(String(over.id), overColumn)
      return t("issues.dragDropped", { key, position, total })
    },
    onDragCancel() {
      return t("issues.dragCancelled")
    },
  }

  return (
    <Kanban
      accessibility={{
        announcements,
        screenReaderInstructions: {
          draggable: t("issues.dragInstructions"),
        },
      }}
      getItemValue={(row: BoardRow) => row.id}
      onDragCancel={() => drag.end()}
      onDragEnd={(event: DragEndEvent) => {
        const columnId = columnOfDrop(event.over?.id)
        if (columnId) void drag.drop(columnId)
        else drag.end()
      }}
      onDragOver={(event: DragOverEvent) => {
        const columnId = columnOfDrop(event.over?.id)
        if (columnId) {
          drag.enter(columnId)
          return
        }
        if (drag.over) drag.leave(drag.over)
      }}
      onDragStart={(event: DragStartEvent) => {
        // Columns carry no listeners, so `active` is a card; the guard
        // keeps a column id (should one ever appear) from arming the hook.
        if (event.active.id in value) return
        drag.start(String(event.active.id))
      }}
      sensors={sensors}
      value={value}
    >
      <KanbanBoard className="min-h-0 flex-1 gap-3 overflow-auto p-3 md:p-4">
        {columns.map((column) => (
          <BoardColumn
            key={column.id}
            canceledCount={canceledCount}
            canceledVisible={canceledVisible}
            column={column}
            dragging={drag.dragging}
            isPending={drag.isPending}
            issues={value[column.id] ?? []}
            over={drag.over === column.id}
            onCreate={() => onCreate(column.composerDefaults)}
            onStatusCycle={onStatusCycle}
            onToggleCanceled={onToggleCanceled}
            rowModel={rowModel}
          />
        ))}
      </KanbanBoard>
      <KanbanOverlay>
        {({ value: activeId }) => {
          const card = cardOf(activeId)
          return card ? <IssueCard issue={rowModel(card)} /> : null
        }}
      </KanbanOverlay>
    </Kanban>
  )
}

/**
 * One board column: a 28px header with the value, its count, an optional
 * column menu and a `+`, then the cards. The `KanbanColumn` is the drop
 * target for the column as a whole (including when it is empty); each card
 * is a `KanbanItem` handle, so `issue-card.tsx` stays free of drag
 * concerns. The drag state itself lives in `useDragColumn`; this component
 * only renders it.
 *
 * The section does not clip overflow: the column menu opens over the cards.
 * The list itself scrolls.
 */
export function BoardColumn({
  canceledCount,
  canceledVisible,
  column,
  dragging,
  isPending,
  issues,
  onCreate,
  over,
  onStatusCycle,
  onToggleCanceled,
  rowModel,
}: {
  /** Hidden canceled issues; shown next to the show-canceled item when > 0. */
  canceledCount?: number
  /** Whether the canceled column is currently drawn. */
  canceledVisible?: boolean
  column: BoardColumnSpec
  /** Id of the card in flight, if any; it renders dimmed in its own column. */
  dragging: string | null
  isPending: (issueId: string) => boolean
  /** The column's rows, with the optimistic overlay applied. */
  issues: BoardRow[]
  /** Whether the card in flight hovers this column. */
  over: boolean
  onCreate: () => void
  onStatusCycle: (issue: IssueCardModel) => void
  /**
   * When set, the header `…` offers show/hide canceled. Callers that group
   * by something else omit it: the item would not fit. The view board keeps
   * its page-header toggle and does not pass this.
   */
  onToggleCanceled?: () => void
  rowModel: (row: BoardRow) => IssueCardModel
}) {
  const { t } = useI18n()
  /** The column's own scroller; its cards are virtualized against it. */
  const [scroller, setScroller] = React.useState<HTMLUListElement | null>(null)
  const draggingHere =
    dragging !== null && issues.some((row) => row.id === dragging)

  return (
    <KanbanColumn
      aria-label={column.label}
      value={column.id}
      className={cn(
        // `border-0` and `gap-0` step back from the primitive's defaults;
        // the background and the spacing are the board's own.
        "group/column flex h-full max-h-full w-64 shrink-0 flex-col rounded-lg border-0 bg-muted/40 gap-0 px-2 py-2 transition-colors md:w-72",
        over ? "bg-muted ring-2 ring-ring/30" : undefined,
      )}
      data-column-id={column.id}
      data-slot="board-column"
      data-over={over ? "" : undefined}
      render={<section />}
    >
      <header className="relative z-10 flex h-9 shrink-0 items-center gap-1.5 text-xs/relaxed">
        {column.icon}
        <h2 className="min-w-0 truncate font-medium">{column.label}</h2>
        <span className="shrink-0 text-muted-foreground tabular-nums">
          {issues.length}
        </span>
        <div className="ml-auto flex shrink-0 items-center max-sm:opacity-100 sm:opacity-0 sm:group-focus-within/column:opacity-100 sm:group-hover/column:opacity-100">
          {onToggleCanceled ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                render={
                  <IconButton
                    data-testid="board-column-menu"
                    label={t("issues.columnMenu")}
                    side="bottom"
                  >
                    <MoreHorizontalIcon />
                  </IconButton>
                }
              />
              <DropdownMenuContent
                align="end"
                aria-label={t("issues.columnMenu")}
                className="w-52"
              >
                <DropdownMenuItem
                  data-testid="board-column-toggle-canceled"
                  onClick={() => onToggleCanceled()}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {canceledVisible
                      ? t("issues.hideCanceled")
                      : t("issues.showCanceled")}
                  </span>
                  {!canceledVisible && (canceledCount ?? 0) > 0 ? (
                    <span className="tabular-nums">{canceledCount}</span>
                  ) : null}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <IconButton
            label={t("issues.createInGroup", { group: column.label })}
            side="bottom"
            onClick={() => onCreate()}
          >
            <PlusIcon />
          </IconButton>
        </div>
      </header>
      <ul
        className="flex min-h-0 flex-1 flex-col overflow-auto"
        ref={setScroller}
      >
        <VirtualList
          estimateSize={112}
          items={issues}
          keyOf={(row) => row.id}
          // While one of this column's cards is in flight every card stays
          // mounted (same window, wider range: nothing remounts), so the
          // dragged card and its sortable siblings keep their nodes even when
          // auto-scroll moves the column.
          overscan={draggingHere ? issues.length : undefined}
          renderItem={(row) => {
            const pending = isPending(row.id)
            return (
              <KanbanItem
                asHandle
                disabled={pending}
                value={row.id}
                className={cn(
                  // The spacing between cards lives inside the row (measured
                  // by the virtualizer); a flex gap would also open next to
                  // the window's spacers. The focus ring stays on the card.
                  "pt-2 focus-visible:ring-0 focus-visible:ring-offset-0 [&:focus-visible>[data-slot=issue-card]]:ring-1 [&:focus-visible>[data-slot=issue-card]]:ring-ring",
                  dragging === row.id ? "opacity-40" : undefined,
                  // A card with a move in flight is locked: no second drag
                  // and no status cycle until the first one settles.
                  pending
                    ? "cursor-progress opacity-60"
                    : "cursor-grab active:cursor-grabbing",
                )}
                data-pending={pending ? "" : undefined}
                data-slot="board-card"
                render={<li />}
              >
                <IssueCard
                  issue={rowModel(row)}
                  onStatusCycle={(cycled) => {
                    if (!isPending(cycled.id)) onStatusCycle(cycled)
                  }}
                />
              </KanbanItem>
            )
          }}
          scrollElement={scroller}
          spacer="li"
        />
      </ul>
    </KanbanColumn>
  )
}
