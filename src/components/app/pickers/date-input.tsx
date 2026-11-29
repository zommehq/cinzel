import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"

const isoDatePattern = /^(\d{4})-(\d{2})-(\d{2})$/

/** `YYYY-MM-DD` naming a real calendar day. */
export function isIsoDate(value: string): boolean {
  const match = isoDatePattern.exec(value)
  if (!match) return false
  const [year, month, day] = [match[1], match[2], match[3]].map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

/** Keeps the digits of what was typed and lays them out as `YYYY-MM-DD`. */
export function maskIsoDate(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 8)
  const parts = [digits.slice(0, 4), digits.slice(4, 6), digits.slice(6, 8)]
  return parts.filter((part, index) => index === 0 || part).join("-")
}

/**
 * Text field for a calendar day (no native date input). Typing is masked to
 * `YYYY-MM-DD`, so a pasted or filled ISO date lands unchanged and digits
 * typed in a row get their dashes; the value is only valid once it names a
 * real day.
 */
export function DateInput({
  "aria-label": ariaLabel,
  className,
  "data-testid": testId,
  disabled,
  id,
  onInput,
  value,
}: {
  "aria-label": string
  className?: string
  "data-testid"?: string
  disabled?: boolean
  id?: string
  onInput: (value: string) => void
  value: string
}) {
  const { t } = useI18n()
  const invalid = value !== "" && !isIsoDate(value)
  return (
    <Input
      aria-invalid={invalid ? true : undefined}
      aria-label={ariaLabel}
      autoComplete="off"
      className={className}
      data-slot="date-input"
      data-testid={testId}
      disabled={disabled}
      id={id}
      inputMode="numeric"
      maxLength={10}
      placeholder={t("picker.dateFormat")}
      type="text"
      value={value}
      onChange={(event) => onInput(maskIsoDate(event.currentTarget.value))}
    />
  )
}
