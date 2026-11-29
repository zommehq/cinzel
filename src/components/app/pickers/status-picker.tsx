import { useI18n } from "@/lib/i18n/context"
import { type IssueStatus, issueStatuses, statusKey } from "@/lib/issue-fields"
import { updateIssueStatusFn } from "@/server/fns"
import { StatusIcon } from "../status-icon"
import {
  PickerContent,
  PickerOption,
  PickerPanel,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

export function StatusPicker({
  align,
  className,
  issueId,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  value: IssueStatus
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.status")}
        data-testid="picker-status"
      >
        <StatusIcon status={value} />
        <span className="truncate">{t(statusKey(value))}</span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.status")}>
        <PickerPanel error={mutation.error} pending={mutation.pending}>
          {issueStatuses.map((status) => (
            <PickerOption
              key={status}
              selected={status === value}
              value={status}
              onSelect={() =>
                mutation.run(() =>
                  updateIssueStatusFn({ data: { issueId, status } }),
                )
              }
            >
              <StatusIcon status={status} />
              <span>{t(statusKey(status))}</span>
            </PickerOption>
          ))}
        </PickerPanel>
      </PickerContent>
    </PickerPopover>
  )
}
