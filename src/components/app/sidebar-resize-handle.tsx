import { useEffect, useRef, useState } from "react"
import { useI18n } from "@/lib/i18n/context"
import {
  resetSidebarResize,
  resolveSidebarResize,
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  type SidebarResizeResult,
} from "@/lib/preference-fields"
import { cn } from "@/lib/utils"

interface DragState {
  pointerId: number
  startCollapsed: boolean
  /** The width on screen when the drag began: the rail's 48px if collapsed. */
  startShownWidth: number
  /** The stored width, kept while the drag stays collapsed. */
  startWidth: number
  startX: number
}

export interface SidebarResizeHandleProps {
  collapsed: boolean
  onCommit: (result: SidebarResizeResult) => void
  onDragChange: (dragging: boolean) => void
  onResize: (result: SidebarResizeResult) => void
  width: number
}

/**
 * The 4px drag handle on the sidebar's right edge. A drag previews through
 * `onResize` and persists through `onCommit` on release; double click resets
 * the width; Arrow keys resize by 16px. The drag listens on the window, not
 * on the handle: the pointer leaves the 4px strip as soon as the sidebar
 * lags a frame behind it. On the collapsed rail the same handle opens the
 * sidebar: a drag past the collapse threshold expands it, and a drag that
 * stays short leaves it collapsed with the stored width untouched.
 */
export function SidebarResizeHandle(props: SidebarResizeHandleProps) {
  const { t } = useI18n()
  const [dragging, setDragging] = useState(false)
  const propsRef = useRef(props)
  propsRef.current = props
  const drag = useRef<DragState | undefined>(undefined)
  const doubleClickResetPending = useRef(false)
  const listeners = useRef<{
    cancel: (event: PointerEvent) => void
    finish: (event: PointerEvent) => void
    move: (event: PointerEvent) => void
  } | null>(null)

  const draggedWidth = (clientX: number) => {
    const state = drag.current
    const startWidth = state?.startWidth ?? propsRef.current.width
    const result = resolveSidebarResize(
      state?.startShownWidth ?? startWidth,
      (state?.startShownWidth ?? startWidth) +
        clientX -
        (state?.startX ?? clientX),
    )
    // Collapsed results keep the width they started from, so a rail that
    // never opened does not store its own 48px.
    return result.collapsed ? { collapsed: true, width: startWidth } : result
  }

  const stopListening = () => {
    const current = listeners.current
    if (!current) return
    window.removeEventListener("pointermove", current.move)
    window.removeEventListener("pointerup", current.finish)
    window.removeEventListener("pointercancel", current.cancel)
    listeners.current = null
  }

  const reset = () => {
    const result = resetSidebarResize()
    propsRef.current.onResize(result)
    propsRef.current.onCommit(result)
  }

  const startListening = () => {
    const move = (event: PointerEvent) => {
      const state = drag.current
      if (!state || event.pointerId !== state.pointerId) return
      propsRef.current.onResize(draggedWidth(event.clientX))
    }
    const finish = (event: PointerEvent) => {
      const state = drag.current
      if (!state || event.pointerId !== state.pointerId) return
      const result = draggedWidth(event.clientX)
      drag.current = undefined
      stopListening()
      setDragging(false)
      propsRef.current.onDragChange(false)
      propsRef.current.onResize(result)
      propsRef.current.onCommit(result)
    }
    const cancel = (event: PointerEvent) => {
      const state = drag.current
      if (!state || event.pointerId !== state.pointerId) return
      drag.current = undefined
      stopListening()
      setDragging(false)
      propsRef.current.onDragChange(false)
      propsRef.current.onCommit({
        collapsed: state.startCollapsed,
        width: state.startWidth,
      })
    }
    listeners.current = { cancel, finish, move }
    window.addEventListener("pointermove", move)
    window.addEventListener("pointerup", finish)
    window.addEventListener("pointercancel", cancel)
  }

  // Unmounting mid-drag restores the width the drag started from. Only refs
  // are touched, so the effect has no reactive dependency.
  // biome-ignore lint/correctness/useExhaustiveDependencies: stopListening reads refs only
  useEffect(
    () => () => {
      const pending = drag.current
      drag.current = undefined
      stopListening()
      if (!pending) return
      propsRef.current.onDragChange(false)
      propsRef.current.onCommit({
        collapsed: pending.startCollapsed,
        width: pending.startWidth,
      })
    },
    [],
  )

  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable vertical separator is the WAI-ARIA window splitter
    <div
      aria-hidden={props.collapsed ? "true" : undefined}
      aria-label={t("nav.resizeSidebar")}
      aria-orientation="vertical"
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuenow={props.width}
      className={cn(
        // Spans the main panel's straight edge only: its 8px margin plus the
        // corner radius at each end (the sidebar container already ends above
        // the footer).
        // The hit area is invisible; only the small grip in its middle shows
        // (Pinar's discreet handle), darker on hover, focus and drag.
        "group/resize absolute top-[calc(--spacing(2)+var(--radius-xl))] right-0 bottom-[calc(--spacing(2)+var(--radius-xl))] z-20 flex w-2 translate-x-1/2 cursor-col-resize touch-none items-center justify-center border-0 bg-transparent outline-none",
      )}
      data-dragging={dragging ? "" : undefined}
      data-testid="sidebar-resize-handle"
      onDoubleClick={() => {
        if (doubleClickResetPending.current) {
          doubleClickResetPending.current = false
          return
        }
        reset()
      }}
      onKeyDown={(event) => {
        if (props.collapsed) return
        const delta =
          event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0
        if (delta === 0) return
        event.preventDefault()
        const result = resolveSidebarResize(props.width, props.width + delta)
        props.onResize(result)
        props.onCommit(result)
      }}
      onPointerDown={(event) => {
        doubleClickResetPending.current = false
        if (event.button !== 0) return
        event.preventDefault()
        if (event.detail >= 2) {
          reset()
          doubleClickResetPending.current = true
          return
        }
        drag.current = {
          pointerId: event.pointerId,
          startCollapsed: props.collapsed,
          startShownWidth: props.collapsed
            ? SIDEBAR_COLLAPSED_WIDTH
            : props.width,
          startWidth: props.width,
          startX: event.clientX,
        }
        startListening()
        setDragging(true)
        props.onDragChange(true)
      }}
      role="separator"
      tabIndex={props.collapsed ? -1 : 0}
      title={t("nav.resizeSidebar")}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-8 w-1 rounded-full bg-border transition-colors group-hover/resize:bg-muted-foreground/40 group-focus-visible/resize:bg-ring",
          dragging && "bg-muted-foreground/40",
        )}
      />
    </div>
  )
}
