import { useI18n } from "@/lib/i18n/context"
import {
  type IssuePriority,
  issuePriorities,
  priorityKey,
} from "@/lib/issue-fields"
import { updateIssuePriorityFn } from "@/server/fns"
import { PriorityIcon } from "../priority-icon"
import {
  PickerContent,
  PickerOption,
  PickerPanel,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

export function PriorityPicker({
  align,
  className,
  issueId,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  value: IssuePriority
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.priority")}
        data-testid="picker-priority"
      >
        <PriorityIcon priority={value} />
        <span className="truncate">{t(priorityKey(value))}</span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.priority")}>
        <PickerPanel error={mutation.error} pending={mutation.pending}>
          {issuePriorities.map((priority) => (
            <PickerOption
              key={priority}
              selected={priority === value}
              value={priority}
              onSelect={() =>
                mutation.run(() =>
                  updateIssuePriorityFn({ data: { issueId, priority } }),
                )
              }
            >
              <PriorityIcon priority={priority} />
              <span>{t(priorityKey(priority))}</span>
            </PickerOption>
          ))}
        </PickerPanel>
      </PickerContent>
    </PickerPopover>
  )
}
