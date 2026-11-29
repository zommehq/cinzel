import { useI18n } from "@/lib/i18n/context"
import {
  type MilestoneStatus,
  statusKey as milestoneStatusKey,
} from "@/lib/milestone-fields"
import { setIssueMilestoneFn } from "@/server/fns"
import { OptionPicker, type PickerChoice } from "./option-picker"
import { usePickerMutation } from "./picker-base"

/** Milestone row the issue detail already loaded for the issue's project. */
export interface PickerMilestone {
  id: string
  name: string
  status: MilestoneStatus
}

/**
 * Milestone of the issue's project. Without a project the trigger stays
 * disabled: the domain refuses the write (BR-PAR-015, BR-PAR-020). The value
 * is the server's `milestoneId`, so a project change that clears it shows up
 * after `router.invalidate()` with no local copy.
 */
export function MilestonePicker({
  align,
  className,
  disabled,
  issueId,
  milestones,
  value,
}: {
  align?: "end" | "start"
  className?: string
  disabled?: boolean
  issueId: string
  milestones: readonly PickerMilestone[]
  value: string | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const none = t("issue.noMilestone")
  const options: PickerChoice[] = [
    { label: none, muted: true, value: "" },
    ...milestones.map((row) => ({
      label: `${row.name} · ${t(milestoneStatusKey(row.status))}`,
      value: row.id,
    })),
  ]
  return (
    <OptionPicker
      align={align}
      aria-label={
        disabled ? t("issue.milestoneNeedsProjectHint") : t("picker.milestone")
      }
      className={className}
      data-testid="picker-milestone"
      disabled={disabled}
      error={mutation.error}
      options={disabled ? [] : options}
      pending={mutation.pending}
      placeholder={disabled ? t("issue.milestoneNeedsProject") : none}
      searchPlaceholder={disabled ? undefined : t("picker.search")}
      value={value ?? ""}
      onSelect={(milestoneId) =>
        mutation.run(() =>
          setIssueMilestoneFn({
            data: { issueId, milestoneId: milestoneId || null },
          }),
        )
      }
    />
  )
}
