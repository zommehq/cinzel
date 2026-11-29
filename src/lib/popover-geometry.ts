/**
 * Viewport-anchored geometry for popovers in `fixed` mode
 * (`src/components/ui/popover.tsx`).
 *
 * In `fixed` mode the popover content stays in the DOM (same focus, escape,
 * outside-click and stacking behaviour as `inline` mode) but is positioned
 * with `position: fixed` against the viewport, measured from the trigger's
 * rect. That keeps pickers inside a scrolling modal body from being clipped
 * by the scroll container's overflow, while page-level popovers keep the
 * original `absolute` anchoring.
 *
 * Pure on purpose: the clipping edge cases (right edge, bottom edge, flip
 * above, narrow viewport) are unit-tested here without a DOM.
 */

/** Same gap the inline mode gets from `mt-1`. */
export const popoverFixedGap = 4

/** Safety margin between the popover and the viewport edge. */
export const popoverFixedMargin = 8

export interface PopoverTriggerRect {
  bottom: number
  left: number
  right: number
  top: number
}

/**
 * Where a fixed-positioned popover should land, given the trigger's
 * viewport rect and the content's measured size.
 *
 * - Horizontal: anchored like `left-0`/`right-0` (start/end), clamped so the
 *   content stays at least `margin` pixels inside the viewport on both
 *   sides; if the content is wider than the viewport it sits at `margin`.
 * - Vertical: below the trigger; if that would overflow the bottom and the
 *   space above fits, it opens above the trigger; if neither fits (tiny
 *   viewport), the bottom edge is kept visible.
 */
export function popoverFixedPosition(args: {
  align?: "end" | "start"
  contentHeight: number
  contentWidth: number
  gap?: number
  margin?: number
  triggerRect: PopoverTriggerRect
  viewportHeight: number
  viewportWidth: number
}): { left: number; top: number } {
  const gap = args.gap ?? popoverFixedGap
  const margin = args.margin ?? popoverFixedMargin
  const { triggerRect, contentWidth, contentHeight } = args
  const viewportWidth = args.viewportWidth
  const viewportHeight = args.viewportHeight

  const preferredLeft =
    args.align === "end" ? triggerRect.right - contentWidth : triggerRect.left
  const maxLeft = Math.max(margin, viewportWidth - contentWidth - margin)
  const left = Math.min(Math.max(preferredLeft, margin), maxLeft)

  const below = triggerRect.bottom + gap
  const above = triggerRect.top - gap - contentHeight
  let top: number
  if (below + contentHeight <= viewportHeight - margin) {
    top = below
  } else if (above >= margin) {
    top = above
  } else {
    const maxTop = Math.max(margin, viewportHeight - contentHeight - margin)
    top = Math.max(margin, Math.min(below, maxTop))
  }

  return { left, top }
}
