import * as React from "react"
// `react-day-picker/locale` extends the date-fns locales with DayPicker's
// accessible labels ("Barra de navegação", "Ir para o próximo mês", "Hoje, …");
// the month/weekday names are the same date-fns ones, so display formatting is
// unchanged.
import { enUS, ptBR } from "react-day-picker/locale"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { useI18n } from "@/lib/i18n/context"
import CalendarIcon from "~icons/tabler/calendar"
import { formatDueDate, parseDueDate } from "../issue-row"
import { DateInput, isIsoDate } from "./date-input"
import {
  PickerContent,
  PickerPopover,
  PickerTrigger,
  type PickerTriggerVariant,
  type PopoverMode,
  usePickerPopover,
} from "./picker-base"

function toIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${String(date.getFullYear()).padStart(4, "0")}-${month}-${day}`
}

/**
 * Popover date picker with explicit apply/clear (a date is committed once,
 * never per keystroke). The panel pairs the shadcn `Calendar` with the masked
 * `DateInput`; both edit the same draft. The write and its state belong to the
 * consumer, as in `OptionPicker`; `DueDatePicker` is this with the issue write
 * bound.
 */
export function DatePicker({
  align,
  "aria-label": ariaLabel,
  className,
  "data-testid": testId,
  disabled,
  error,
  fieldLabel,
  fieldTestId,
  format,
  id,
  mode,
  onApply,
  onOpenChange,
  open,
  pending,
  placeholder,
  value,
  variant,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  "aria-label": string
  className?: string
  "data-testid"?: string
  disabled?: boolean
  error?: string | null
  /** Accessible name of the field inside the panel. */
  fieldLabel: string
  /** `data-testid` of the field inside the panel. */
  fieldTestId?: string
  /** Renders the current value; defaults to the locale's medium date. */
  format?: (value: string) => string
  id?: string
  mode?: PopoverMode
  onApply: (value: string | null) => Promise<boolean | undefined> | boolean
  onOpenChange?: (open: boolean) => void
  open?: boolean
  pending?: boolean
  /** Trigger text without a value. */
  placeholder: string
  value: string | null
  /** Trigger look; `outline` inside create forms. */
  variant?: PickerTriggerVariant
}) {
  const { formatDateTime } = useI18n()
  const label = value
    ? (format ?? ((raw) => formatDueDate(raw, formatDateTime)))(value)
    : placeholder
  return (
    <PickerPopover
      className={className}
      mode={mode}
      open={open}
      onOpenChange={onOpenChange}
    >
      <PickerTrigger
        aria-label={ariaLabel}
        data-testid={testId}
        disabled={disabled}
        id={id}
        muted={!value}
        variant={variant}
      >
        <CalendarIcon />
        <span className="truncate">{label}</span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={ariaLabel}>
        <DateForm
          error={error ?? null}
          fieldLabel={fieldLabel}
          fieldTestId={fieldTestId}
          pending={pending ?? false}
          value={value}
          onApply={onApply}
        />
      </PickerContent>
    </PickerPopover>
  )
}

function DateForm({
  error,
  fieldLabel,
  fieldTestId,
  onApply,
  pending,
  value,
}: {
  error: string | null
  fieldLabel: string
  fieldTestId?: string
  pending: boolean
  onApply: (value: string | null) => Promise<boolean | undefined> | boolean
  value: string | null
}) {
  const { locale, t } = useI18n()
  const popover = usePickerPopover()
  // The popover mounts this form on open, so the draft starts from the value.
  const [draft, setDraft] = React.useState(value ?? "")
  const valid = isIsoDate(draft)
  const selected = valid ? parseDueDate(draft) : undefined
  const apply = async (next: string | null) => {
    if ((await onApply(next)) !== false) popover.close()
  }
  return (
    <form
      className="flex min-w-56 flex-col gap-2 p-1"
      onSubmit={(event) => {
        event.preventDefault()
        if (valid) void apply(draft)
      }}
    >
      <Calendar
        key={valid ? draft : "invalid"}
        className="p-0"
        defaultMonth={selected}
        locale={locale === "en" ? enUS : ptBR}
        mode="single"
        selected={selected}
        onSelect={(date) => {
          if (date) setDraft(toIsoDate(date))
        }}
      />
      <DateInput
        aria-label={fieldLabel}
        data-testid={fieldTestId}
        disabled={pending}
        value={draft}
        onInput={setDraft}
      />
      {draft !== "" && !valid ? (
        <p className="text-xs text-muted-foreground">
          {t("picker.dateInvalid")}
        </p>
      ) : null}
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-1">
        {value ? (
          <Button
            disabled={pending}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => void apply(null)}
          >
            {t("picker.clear")}
          </Button>
        ) : null}
        <Button
          disabled={pending || !valid}
          size="sm"
          type="submit"
          variant="secondary"
        >
          {t("picker.apply")}
        </Button>
      </div>
    </form>
  )
}
