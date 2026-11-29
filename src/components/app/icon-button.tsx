import type * as React from "react"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { PopoverTrigger } from "@/components/ui/popover"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useKeyPlatform, useShortcutMode } from "@/lib/shortcut-mode-context"
import { formatShortcutHint } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

/**
 * The open state of a button that opens a popup: a light primary background
 * and the primary color while the popup is open. It keys on
 * `aria-expanded="true"`, which Base UI sets on an open popover or menu
 * trigger (with `data-popup-open`) and a button that opens a panel of its own
 * sets itself. Not on `data-popup-open`: the tooltip trigger every
 * `IconButton` wraps carries it too while its tooltip shows on hover.
 */
export const POPUP_OPEN_CLASS =
  "aria-expanded:bg-primary/10 aria-expanded:text-primary"

type IconButtonProps = Omit<React.ComponentProps<typeof Button>, "children"> & {
  children: React.ReactNode
  /** Accessible name and tooltip text, already translated. */
  label: string
  /** Makes the button the trigger of the enclosing `Popover`. */
  asPopoverTrigger?: boolean
  /** Key hint shown in the tooltip (`F`, `⇧V`). */
  shortcut?: string
  side?: "bottom" | "right" | "top"
}

/**
 * Ghost icon button (the preset's `icon` size) with the label as
 * accessible name and a tooltip
 * (with an optional key hint). While the popup it opens is open, it shows
 * the open state (`POPUP_OPEN_CLASS`). `asPopoverTrigger` composes the tooltip trigger with
 * the popover trigger of the enclosing `Popover`; `render` lets a caller
 * swap the element (a router link).
 */
export function IconButton({
  children,
  className,
  label,
  asPopoverTrigger,
  render,
  shortcut,
  side = "top",
  size = "icon",
  variant = "ghost",
  ...props
}: IconButtonProps) {
  const { mode } = useShortcutMode()
  const platform = useKeyPlatform()
  const button = (
    <Button
      aria-label={label}
      className={cn(
        "text-muted-foreground aria-pressed:bg-muted aria-pressed:text-foreground",
        POPUP_OPEN_CLASS,
        className,
      )}
      render={render}
      size={size}
      variant={variant}
      {...props}
    />
  )
  return (
    <Tooltip>
      <TooltipTrigger
        render={asPopoverTrigger ? <PopoverTrigger render={button} /> : button}
      >
        {children}
      </TooltipTrigger>
      <TooltipContent side={side}>
        {label}
        {shortcut ? (
          <Kbd>{formatShortcutHint(shortcut, mode, platform)}</Kbd>
        ) : null}
      </TooltipContent>
    </Tooltip>
  )
}
