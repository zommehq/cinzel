import {
  type Announcements,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  type UniqueIdentifier,
  useDndContext,
  useDndMonitor,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  type ComponentProps,
  type ComponentType,
  type Ref,
  useEffect,
  useMemo,
  useState,
} from "react"
import { cycleLabel } from "@/components/app/cycle-progress"
import { useFavorites } from "@/components/app/favorite-toggle"
import { favoritePageNav } from "@/components/app/sidebar-tree"
import { AppLink, type NavIcon } from "@/components/nav-main"
import { buttonVariants } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useI18n } from "@/lib/i18n/context"
import type { FavoriteItem } from "@/server/commands/favorite"
import CalendarIcon from "~icons/tabler/calendar"
import CompassIcon from "~icons/tabler/compass"
import FileTextIcon from "~icons/tabler/file-text"
import FolderIcon from "~icons/tabler/folder"
import InboxIcon from "~icons/tabler/inbox"
import ListIcon from "~icons/tabler/list"
import ListTreeIcon from "~icons/tabler/list-tree"
import SparklesIcon from "~icons/tabler/sparkles"
import StarOffIcon from "~icons/tabler/star-off"

/**
 * Drops the click that follows a pointer drag. dnd-kit stops that click at
 * the document, before React's handlers (the router's link handler included)
 * see it, so the anchor's default action would be a full page load. A
 * capture listener on `window` runs first and cancels that default.
 */
function swallowNextClick() {
  const cancel = (event: Event) => event.preventDefault()
  window.addEventListener("click", cancel, { capture: true, once: true })
  setTimeout(() => window.removeEventListener("click", cancel, true), 0)
}

/** `AppLink` with the `ref` the drag activator needs (React 19 passes it). */
const ChipLink = AppLink as unknown as ComponentType<
  ComponentProps<typeof AppLink> & { ref?: Ref<HTMLElement> }
>

/** Where a chip links to and how it reads, per kind. */
interface ChipView {
  Icon: NavIcon
  /** The visible text (issue: key, then title). */
  label: string
  link: {
    params?: Record<string, string>
    search?: Record<string, unknown>
    to: string
  }
}

function chipView(
  item: FavoriteItem,
  t: ReturnType<typeof useI18n>["t"],
): ChipView {
  switch (item.kind) {
    case "page": {
      const nav = favoritePageNav[item.targetId]
      return {
        Icon: nav.icon,
        label: t(nav.labelKey),
        link: { search: nav.search, to: nav.to },
      }
    }
    case "view":
      return {
        Icon: ListTreeIcon,
        label: item.label,
        link: {
          params: { viewId: item.viewId },
          search: {},
          to: "/views/$viewId",
        },
      }
    case "project":
      return {
        Icon: FolderIcon,
        label: item.label,
        link: {
          params: { projectId: item.projectId },
          to: "/projects/$projectId",
        },
      }
    case "document":
      return {
        Icon: FileTextIcon,
        label: item.label,
        link: {
          params: { artifactId: item.artifactId },
          to: "/documents/$artifactId",
        },
      }
    case "issue":
      return {
        Icon: ListIcon,
        label: `${item.key} ${item.label}`,
        link: {
          params: { issueId: item.issueId },
          to: "/issues/$issueId",
        },
      }
    case "intake":
      return {
        Icon: InboxIcon,
        label: item.label,
        link: {
          params: { intakeId: item.intakeId },
          to: "/intakes/$intakeId",
        },
      }
    case "initiative":
      return {
        Icon: CompassIcon,
        label: item.label,
        link: {
          params: { initiativeId: item.initiativeId },
          to: "/initiatives/$initiativeId",
        },
      }
    case "cycle":
      return {
        Icon: CalendarIcon,
        label: cycleLabel({ name: item.name, number: item.number }, t),
        link: {
          params: { cycleId: item.cycleId },
          to: "/cycles/$cycleId",
        },
      }
    case "agent_run":
      return {
        Icon: SparklesIcon,
        label: item.label,
        link: {
          params: { runId: item.runId },
          to: "/assistant/runs/$runId",
        },
      }
  }
}

/**
 * One sortable chip. The ghost `Button` is the drag activator (pointer and
 * keyboard) and the link; a context menu takes the favorite off. The
 * assistant's chip links to the full assistant page like any other favorite.
 * The menu closes and refuses to open while this chip's drag is pending or
 * any chip's drag is active. This covers the touch delay (250ms) and mouse
 * distance (6px) before activation, as well as the menu's long press (500ms).
 * Without a pending or active drag, right click and keyboard keys open it.
 */
function FavoriteChip({
  item,
  onRemove,
}: {
  item: FavoriteItem
  onRemove: () => void
}) {
  const { t } = useI18n()
  const view = chipView(item, t)
  const [dragPending, setDragPending] = useState(false)
  const dragging = useDndContext().active !== null || dragPending
  const [menuOpen, setMenuOpen] = useState(false)
  const clearDragPending = () => setDragPending(false)
  useDndMonitor({
    onDragAbort: clearDragPending,
    onDragCancel: clearDragPending,
    onDragEnd: clearDragPending,
    onDragPending: ({ id }) => setDragPending(id === item.id),
    onDragStart: clearDragPending,
  })
  useEffect(() => {
    if (dragging) setMenuOpen(false)
  }, [dragging])
  const {
    attributes,
    isDragging,
    listeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({
    attributes: {
      role: "link",
      roleDescription: t("favorites.sortable"),
    },
    id: item.id,
  })
  const style = {
    // Horizontal only: the bar never moves a chip off its row.
    transform: CSS.Translate.toString(
      transform ? { ...transform, y: 0 } : null,
    ),
    transition,
    zIndex: isDragging ? 1 : undefined,
  }
  const drag = { ...attributes, ...listeners }

  return (
    <ContextMenu
      onOpenChange={(open) => setMenuOpen(open && !dragging)}
      open={menuOpen}
    >
      <ContextMenuTrigger
        render={
          <div
            className="shrink-0"
            data-kind={item.kind}
            data-target-id={item.targetId}
            data-testid="favorite-chip"
            ref={setNodeRef}
            style={style}
          />
        }
      >
        <Tooltip>
          <TooltipTrigger
            render={
              <ChipLink
                {...drag}
                className={buttonVariants({ variant: "ghost" })}
                data-slot="button"
                draggable={false}
                params={view.link.params}
                ref={setActivatorNodeRef}
                search={view.link.search}
                to={view.link.to}
              />
            }
          >
            <view.Icon data-icon="inline-start" />
            <span className="max-w-48 truncate">{view.label}</span>
          </TooltipTrigger>
          <TooltipContent side="top">{view.label}</TooltipContent>
        </Tooltip>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem data-testid="favorite-remove" onClick={onRemove}>
          <StarOffIcon />
          {t("favorites.remove")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/**
 * The footer's favorites bar: the user's pinned pages and records as chips,
 * left-aligned, in the order the server keeps. The row scrolls sideways when
 * the chips do not fit (the footer stays 40px). A drop reorders at once,
 * saves through `reorderFavoritesFn` and revalidates the shell; a refusal puts
 * the old order back and shows the translated error.
 */
export function FavoritesBar() {
  const { t } = useI18n()
  const favorites = useFavorites()
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null)

  const items = useMemo(() => {
    if (!pendingOrder) return favorites.items
    const byId = new Map(favorites.items.map((item) => [item.id, item]))
    return pendingOrder.flatMap((id) => byId.get(id) ?? [])
  }, [favorites.items, pendingOrder])
  const ids = useMemo(() => items.map((item) => item.id), [items])

  const sensors = useSensors(
    // A click still activates the chip: a drag needs 6px of travel.
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 5 },
    }),
    // Space picks a chip up; Enter stays the link's own activation until a
    // chip is held, when it drops it.
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: {
        cancel: ["Escape"],
        end: ["Space", "Enter"],
        start: ["Space"],
      },
    }),
  )

  const nameOf = (id: UniqueIdentifier) => {
    const item = items.find((candidate) => candidate.id === id)
    return item ? chipView(item, t).label : String(id)
  }
  const announcements: Announcements = {
    onDragCancel: ({ active }) =>
      t("favorites.announce.cancelled", { name: nameOf(active.id) }),
    onDragEnd: ({ active, over }) =>
      t("favorites.announce.dropped", {
        name: nameOf(active.id),
        position: ids.indexOf(String(over?.id ?? active.id)) + 1,
        total: ids.length,
      }),
    onDragOver: ({ active, over }) =>
      over
        ? t("favorites.announce.moved", {
            name: nameOf(active.id),
            position: ids.indexOf(String(over.id)) + 1,
            total: ids.length,
          })
        : undefined,
    onDragStart: ({ active }) =>
      t("favorites.announce.pickedUp", {
        name: nameOf(active.id),
        position: ids.indexOf(String(active.id)) + 1,
        total: ids.length,
      }),
  }

  const onDragEnd = async ({ active, over }: DragEndEvent) => {
    swallowNextClick()
    if (!over || active.id === over.id) return
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))
    if (from < 0 || to < 0) return
    setPendingOrder(arrayMove(ids, from, to))
    // On success the reloaded shell carries the new order; on a refusal the
    // server order (the old one) comes back.
    await favorites.reorder(arrayMove(ids, from, to))
    setPendingOrder(null)
  }

  return (
    <nav
      aria-label={t("nav.favorites")}
      className="flex min-w-0 flex-1 items-center justify-start gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      data-testid="favorites-bar"
      onWheel={(event) => {
        // A mouse wheel scrolls the row sideways; a trackpad's own sideways
        // scroll is left alone.
        const row = event.currentTarget
        if (Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
        if (row.scrollWidth <= row.clientWidth) return
        row.scrollLeft += event.deltaY
      }}
    >
      <DndContext
        accessibility={{
          announcements,
          screenReaderInstructions: { draggable: t("favorites.instructions") },
        }}
        id="favorites-bar"
        onDragEnd={(event) => void onDragEnd(event)}
        sensors={sensors}
      >
        <SortableContext items={ids} strategy={horizontalListSortingStrategy}>
          {items.map((item) => (
            <FavoriteChip
              item={item}
              key={item.id}
              onRemove={() => void favorites.remove(item.kind, item.targetId)}
            />
          ))}
        </SortableContext>
      </DndContext>
    </nav>
  )
}
