import * as React from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import { isIssueEstimate, issueEstimateMax } from "@/lib/issue-fields"
import { updateIssueEstimateFn } from "@/server/fns"
import GaugeIcon from "~icons/tabler/gauge"
import {
  PickerContent,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
  usePickerPopover,
} from "./picker-base"

export function EstimatePicker({
  align,
  className,
  issueId,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  value: number | null
}) {
  const { t, formatNumber } = useI18n()
  const mutation = usePickerMutation()
  const setEstimate = (estimate: number | null) =>
    mutation.run(() => updateIssueEstimateFn({ data: { estimate, issueId } }))
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.estimate")}
        data-testid="picker-estimate"
        muted={value === null}
      >
        <GaugeIcon />
        <span className="truncate">
          {value === null ? t("issue.noEstimate") : formatNumber(value)}
        </span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.estimate")}>
        <EstimateForm
          error={mutation.error}
          pending={mutation.pending}
          value={value}
          onApply={setEstimate}
        />
      </PickerContent>
    </PickerPopover>
  )
}

function EstimateForm({
  error,
  onApply,
  pending,
  value,
}: {
  error: string | null
  pending: boolean
  onApply: (value: number | null) => Promise<boolean>
  value: number | null
}) {
  const { t } = useI18n()
  const popover = usePickerPopover()
  const [draft, setDraft] = React.useState(value === null ? "" : String(value))
  const parsed = (() => {
    if (draft.trim() === "") return null
    const next = Number(draft)
    return isIssueEstimate(next) ? next : undefined
  })()
  const apply = async (next: number | null) => {
    if (await onApply(next)) popover.close()
  }
  return (
    <form
      className="flex min-w-56 flex-col gap-2 p-1"
      onSubmit={(event) => {
        event.preventDefault()
        if (parsed !== undefined) void apply(parsed)
      }}
    >
      <Input
        aria-invalid={parsed === undefined ? true : undefined}
        aria-label={t("issue.estimate")}
        data-testid="estimate-input"
        disabled={pending}
        inputMode="numeric"
        max={issueEstimateMax}
        min={0}
        step={1}
        type="number"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-1">
        {value !== null ? (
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
          disabled={pending || parsed === undefined || !draft}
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
