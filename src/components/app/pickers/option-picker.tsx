import * as React from "react"
import { useI18n } from "@/lib/i18n/context"
import { cn } from "@/lib/utils"
import {
  matches,
  PickerContent,
  PickerEmpty,
  type PickerIcon,
  PickerOption,
  PickerPanel,
  PickerPopover,
  PickerTrigger,
  type PickerTriggerVariant,
  type PopoverMode,
  renderPickerIcon,
} from "./picker-base"

/** One choice of `OptionPicker`; `icon` may be a node or a factory. */
export interface PickerChoice {
  disabled?: boolean
  icon?: PickerIcon
  label: string
  /** Renders the label in `muted-foreground` (the "none" choice). */
  muted?: boolean
  value: string
}

/**
 * Generic single-choice picker for anything that is not an issue property
 * (project status, lead, primary team, linking an issue): the same trigger,
 * panel and option anatomy, with the write and its pending/error state owned
 * by the consumer. `onSelect` returning `false` keeps the panel open, which
 * is how a failed write stays visible. Search shows when `searchPlaceholder`
 * is given; `open`/`onOpenChange` make the popover controlled.
 *
 * `serverSearch` opts a picker into searching on the server: the typed text
 * is reported through `onQueryChange`, `options` are taken as the hits and
 * not filtered again here, and `loading` shows `loadingText` under them
 * while a search is in flight. `selected` labels the trigger when `value` is not among the
 * current hits. Pickers without these props behave as before.
 */
export function OptionPicker({
  align,
  "aria-label": ariaLabel,
  className,
  contentClassName,
  "data-testid": testId,
  disabled,
  emptyText,
  error,
  icon,
  id,
  mode,
  onOpenChange,
  onSelect,
  open,
  options,
  pending,
  placeholder,
  searchPlaceholder,
  selected,
  serverSearch,
  value,
  variant,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  "aria-label": string
  className?: string
  /** Classes for the popup (e.g. `w-(--anchor-width)` to match the trigger). */
  contentClassName?: string
  "data-testid"?: string
  disabled?: boolean
  emptyText?: string
  error?: string | null
  /** Trigger icon, in front of the current label. */
  icon?: PickerIcon
  id?: string
  mode?: PopoverMode
  onOpenChange?: (open: boolean) => void
  onSelect: (
    value: string,
  ) => Promise<boolean | undefined> | boolean | undefined
  open?: boolean
  options: readonly PickerChoice[]
  pending?: boolean
  /** Trigger text when no option carries `value`. */
  placeholder: string
  searchPlaceholder?: string
  /** Trigger choice when `value` is not among `options` (server hits). */
  selected?: PickerChoice
  /** Server-side search; see the component's comment. */
  serverSearch?: {
    loading: boolean
    loadingText: string
    onQueryChange: (query: string) => void
  }
  value: string | null
  /** Trigger look; `outline` inside create forms. */
  variant?: PickerTriggerVariant
}) {
  const { t } = useI18n()
  const [query, setQuery] = React.useState("")
  const current =
    options.find((row) => row.value === value) ??
    (selected && selected.value === value ? selected : undefined)
  const filtered = serverSearch
    ? options
    : options.filter((row) => matches(query, row.label))
  const setSearch = (next: string) => {
    setQuery(next)
    serverSearch?.onQueryChange(next)
  }
  return (
    <PickerPopover
      className={className}
      mode={mode}
      open={open}
      onOpenChange={(next) => {
        if (!next) setSearch("")
        onOpenChange?.(next)
      }}
    >
      <PickerTrigger
        aria-label={ariaLabel}
        data-testid={testId}
        disabled={disabled}
        id={id}
        muted={!current || current.muted}
        variant={variant}
      >
        {renderPickerIcon(current?.icon) ?? renderPickerIcon(icon)}
        <span className="truncate">{current?.label ?? placeholder}</span>
      </PickerTrigger>
      <PickerContent
        align={align}
        aria-label={ariaLabel}
        className={contentClassName}
      >
        <PickerPanel
          busy={serverSearch?.loading}
          error={error}
          pending={pending}
          search={
            searchPlaceholder
              ? {
                  onInput: setSearch,
                  placeholder: searchPlaceholder,
                  value: query,
                }
              : undefined
          }
        >
          {filtered.map((option) => (
            <PickerOption
              disabled={option.disabled}
              key={option.value}
              selected={option.value === value}
              value={option.value}
              onSelect={() => onSelect(option.value)}
            >
              {renderPickerIcon(option.icon)}
              <span
                className={cn(
                  "truncate",
                  option.muted ? "text-muted-foreground" : undefined,
                )}
                // The full label when a long one is cut by the ellipsis.
                title={option.label}
              >
                {option.label}
              </span>
            </PickerOption>
          ))}
          {serverSearch?.loading ? (
            <PickerEmpty>{serverSearch.loadingText}</PickerEmpty>
          ) : filtered.length === 0 ? (
            <PickerEmpty>
              {query.trim() ? t("picker.noResults") : emptyText}
            </PickerEmpty>
          ) : null}
        </PickerPanel>
      </PickerContent>
    </PickerPopover>
  )
}
