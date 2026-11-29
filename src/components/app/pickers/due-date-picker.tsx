import { useI18n } from "@/lib/i18n/context"
import { updateIssueDueDateFn } from "@/server/fns"
import { DatePicker } from "./date-picker"
import { usePickerMutation } from "./picker-base"

/** The issue's due date through `DatePicker`, with the issue write bound. */
export function DueDatePicker({
  align,
  className,
  issueId,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  value: string | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  return (
    <DatePicker
      align={align}
      aria-label={t("picker.dueDate")}
      className={className}
      data-testid="picker-due-date"
      error={mutation.error}
      fieldLabel={t("issue.dueDate")}
      fieldTestId="due-date-input"
      pending={mutation.pending}
      placeholder={t("issue.noDueDate")}
      value={value}
      onApply={(dueDate) =>
        mutation.run(() => updateIssueDueDateFn({ data: { dueDate, issueId } }))
      }
    />
  )
}
