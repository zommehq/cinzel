import * as React from "react"
// `react-day-picker/locale` extends the date-fns locales with DayPicker's
// accessible labels; month/weekday names are the same, so display formatting
// is unchanged.
import { enUS, ptBR } from "react-day-picker/locale"
import CalendarIcon from "~icons/tabler/calendar"

import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import { cn } from "@/lib/utils"

/**
 * shadcn date picker pattern: a popover button that opens a single-date
 * calendar. Placeholder and formatted value come from the caller; the
 * calendar follows the active locale (month names and navigation labels).
 */
function DatePicker({
  className,
  disabled,
  formatValue,
  onValueChange,
  placeholder,
  value,
  ...props
}: Omit<React.ComponentProps<typeof Button>, "value" | "children"> & {
  formatValue: (value: Date) => string
  onValueChange: (value: Date | undefined) => void
  placeholder: string
  value?: Date
}) {
  const [open, setOpen] = React.useState(false)
  const { locale } = useI18n()
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            data-slot="date-picker"
            data-empty={value ? undefined : "true"}
            variant="outline"
            disabled={disabled}
            className={cn(
              "justify-start font-normal data-[empty=true]:text-muted-foreground",
              className
            )}
            {...props}
          />
        }
      >
        <CalendarIcon />
        {value ? formatValue(value) : placeholder}
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          locale={locale === "en" ? enUS : ptBR}
          mode="single"
          selected={value}
          onSelect={(next) => {
            onValueChange(next)
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}

export { DatePicker }
