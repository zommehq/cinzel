import { useRouter } from "@tanstack/react-router"
import { Command as CommandPrimitive } from "cmdk"
import * as React from "react"
import { POPUP_OPEN_CLASS } from "@/components/app/icon-button"
import { buttonVariants } from "@/components/ui/button"
import {
  Command,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { cn } from "@/lib/utils"
import SelectorIcon from "~icons/tabler/selector"

/**
 * Anatomy shared by every inline picker: a ghost 28px trigger, a popover
 * holding a `cmdk` command list (the shadcn combobox pattern) and an error
 * line. Pickers own their write: on success the router is invalidated and
 * the popover closes; on failure the translated error stays inside the panel
 * and the popover stays open so the user can retry.
 */

export interface PickerMember {
  banned?: boolean | null
  image?: string | null
  kind?: string
  id: string
  name: string
}

export interface PickerProject {
  id: string
  name: string
}

/** What the team picker offers (the shell's `teams`). */
export interface PickerTeam {
  id: string
  key: string
  name: string
}

export interface PickerIssueRef {
  id: string
  key: string
  title: string
}

/** What the cycle picker shows for the current value (`getIssue.cycle`). */
export interface PickerCycle {
  id: string
  name: string | null
  number: number
}

/**
 * Kept for call sites written against the Kobalte popover. The Base UI popover
 * portals its content, so a scrolling modal body never clips it and both modes
 * behave the same.
 */
export type PopoverMode = "fixed" | "inline"

/** Server write wrapped with pending/error state and a router refresh. */
export function usePickerMutation() {
  const router = useRouter()
  const { t } = useI18n()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const run = React.useCallback(
    async (action: () => Promise<unknown>): Promise<boolean> => {
      setPending(true)
      setError(null)
      try {
        await action()
        await router.invalidate({ sync: true })
        return true
      } catch (caught) {
        setError(translateError(caught, t))
        return false
      } finally {
        setPending(false)
      }
    },
    [router, t],
  )
  return { error, pending, run, setError }
}

const PickerPopoverContext = React.createContext<{ close: () => void }>({
  close: () => {},
})

/** `{ close }` of the enclosing `PickerPopover`. */
export function usePickerPopover() {
  return React.useContext(PickerPopoverContext)
}

/**
 * Popover root of a picker. Controlled with `open`/`onOpenChange` or
 * uncontrolled; `close()` is exposed to options through context.
 */
export function PickerPopover({
  children,
  className,
  onOpenChange,
  open: openProp,
}: {
  children: React.ReactNode
  className?: string
  /** Accepted for parity with the Kobalte popover; has no effect. */
  mode?: PopoverMode
  onOpenChange?: (open: boolean) => void
  open?: boolean
}) {
  const [inner, setInner] = React.useState(false)
  const open = openProp ?? inner
  const setOpen = React.useCallback(
    (next: boolean) => {
      setInner(next)
      onOpenChange?.(next)
    },
    [onOpenChange],
  )
  const context = React.useMemo(
    () => ({ close: () => setOpen(false) }),
    [setOpen],
  )
  return (
    <PickerPopoverContext.Provider value={context}>
      <div className={cn("relative", className)} data-slot="popover">
        <Popover open={open} onOpenChange={setOpen}>
          {children}
        </Popover>
      </div>
    </PickerPopoverContext.Provider>
  )
}

/**
 * Panel of a picker: the popover content with the tight picker padding.
 * `max-w-(--available-width)` caps the panel to the width the positioner has
 * free: without it a long label (e.g. an 80-char project name) makes the
 * panel wider than a narrow viewport and the row's check is clipped off
 * screen; with it the row's `truncate` span takes over and ellipsizes.
 */
export function PickerContent({
  align,
  "aria-label": ariaLabel,
  children,
  className,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  "aria-label"?: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <PopoverContent
      align={align}
      aria-label={ariaLabel}
      className={cn(
        "w-auto max-w-(--available-width) min-w-56 gap-0 p-1",
        className,
      )}
    >
      {children}
    </PopoverContent>
  )
}

/** Look of a picker trigger: inline ghost (default) or a bordered field. */
export type PickerTriggerVariant = "ghost" | "outline"

const triggerClass = "w-full min-w-0 justify-start font-normal text-foreground"

/**
 * Ghost 28px trigger showing the current value; the popover anchors to it.
 * While open it shows the open state (`POPUP_OPEN_CLASS`) on its text; the
 * value's status and priority icons keep their own fill and stroke.
 */
export function PickerTrigger({
  "aria-label": ariaLabel,
  children,
  className,
  "data-testid": testId,
  disabled,
  id,
  muted,
  variant = "ghost",
}: {
  "aria-label": string
  children: React.ReactNode
  className?: string
  "data-testid"?: string
  disabled?: boolean
  id?: string
  /** Renders the value in `muted-foreground`, for empty states. */
  muted?: boolean
  /** `outline` draws the trigger as a form field (create forms). */
  variant?: PickerTriggerVariant
}) {
  return (
    <PopoverTrigger
      aria-label={ariaLabel}
      className={cn(
        buttonVariants({ size: "default", variant }),
        triggerClass,
        muted ? "text-muted-foreground" : undefined,
        POPUP_OPEN_CLASS,
        className,
      )}
      data-testid={testId}
      disabled={disabled}
      id={id}
      title={ariaLabel}
    >
      {children}
      {/* A form-field picker shows the Select's affordance at its end. */}
      {variant === "outline" ? (
        <SelectorIcon
          aria-hidden="true"
          className="ml-auto shrink-0 text-muted-foreground"
        />
      ) : null}
    </PopoverTrigger>
  )
}

const PanelContext = React.createContext<{
  pending: boolean
  /** Highlights the option that carries the current value, once. */
  preselect: (value: string) => void
}>({ pending: false, preselect: () => {} })

/** cmdk value of an option; the "none" option has an empty `value`. */
const optionKey = (value: string) => (value === "" ? "__none__" : value)

/**
 * Panel body: optional search box, an arrow-navigable `cmdk` option list and
 * the error line. Filtering is done by the picker, not by `cmdk`. Without a
 * search box a visually hidden input keeps the arrow keys working.
 */
export function PickerPanel({
  busy = false,
  children,
  error,
  pending = false,
  search,
}: {
  busy?: boolean
  children: React.ReactNode
  error?: string | null
  pending?: boolean
  search?: {
    onInput: (value: string) => void
    placeholder: string
    value: string
  }
}) {
  // cmdk paints `aria-selected` on the highlighted item. Start with the
  // option that carries the current value highlighted, then follow the user.
  const [highlight, setHighlight] = React.useState<string | undefined>()
  const preselect = React.useCallback((value: string) => {
    setHighlight((current) => current ?? value)
  }, [])
  const { t } = useI18n()
  const context = React.useMemo(
    () => ({ pending, preselect }),
    [pending, preselect],
  )
  return (
    <PanelContext.Provider value={context}>
      <Command
        aria-busy={pending ? true : undefined}
        className="max-h-80 min-w-56 rounded-none bg-transparent p-0"
        data-slot="picker-panel"
        loop
        shouldFilter={false}
        value={highlight}
        onValueChange={setHighlight}
      >
        {search ? (
          <CommandInput
            aria-label={search.placeholder}
            data-slot="picker-search"
            disabled={pending}
            placeholder={search.placeholder}
            value={search.value}
            onValueChange={search.onInput}
          />
        ) : (
          // Tabbable on purpose: Base UI focuses the first tabbable element
          // of the popup, and cmdk only sees arrows/Enter from inside Command.
          <CommandPrimitive.Input
            aria-label={t("picker.search")}
            className="sr-only"
            readOnly
          />
        )}
        <CommandList
          aria-busy={busy || pending ? true : undefined}
          className="min-h-0 flex-1"
          role="listbox"
        >
          {children}
        </CommandList>
        {error ? (
          <p className="px-2 py-1 text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </Command>
    </PanelContext.Provider>
  )
}

/**
 * One row of a picker. `onSelect` may return `false` (or resolve to it) to
 * keep the popover open, which is how a failed write stays visible.
 */
export function PickerOption({
  children,
  className,
  disabled,
  onSelect,
  selected,
  value,
}: {
  children: React.ReactNode
  className?: string
  disabled?: boolean
  onSelect: () => Promise<boolean | undefined> | boolean | undefined
  selected?: boolean
  value: string
}) {
  const popover = usePickerPopover()
  const panel = React.useContext(PanelContext)
  const { preselect } = panel
  React.useEffect(() => {
    if (selected) preselect(optionKey(value))
  }, [preselect, selected, value])
  return (
    <CommandItem
      className={className}
      data-checked={selected ? "true" : undefined}
      data-picker-option=""
      data-value={value}
      disabled={disabled || panel.pending}
      value={optionKey(value)}
      onSelect={() => {
        void (async () => {
          const result = await onSelect()
          if (result !== false) popover.close()
        })()
      }}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
    </CommandItem>
  )
}

export function PickerEmpty({ children }: { children: React.ReactNode }) {
  return <p className="px-2 py-1.5 text-xs text-muted-foreground">{children}</p>
}

export function matches(
  query: string,
  ...fields: Array<string | null | undefined>
) {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return fields.some((field) => field?.toLowerCase().includes(needle))
}

/** An icon, or a factory for it (the Kobalte API passed factories). */
export type PickerIcon = React.ReactNode | (() => React.ReactNode)

export function renderPickerIcon(icon: PickerIcon | undefined) {
  return typeof icon === "function" ? icon() : icon
}

/** Name kept from the Solid module; prefer `usePickerMutation` in new code. */
export const createPickerMutation = usePickerMutation
