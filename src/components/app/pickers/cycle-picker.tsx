import * as React from "react"
import { cycleState, cycleStateKey, todayIsoDate } from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { listCyclesFn, setIssueCycleFn } from "@/server/fns"
import CalendarIcon from "~icons/tabler/calendar"
import { cycleLabel } from "../cycle-progress"
import {
  PickerContent,
  type PickerCycle,
  PickerEmpty,
  PickerOption,
  PickerPanel,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

/**
 * Cycle of the issue's own team: "Sem ciclo" plus the open cycles, loaded
 * when the panel mounts (the panel only exists while the popover is open).
 * Completed cycles are never offered, the command refuses them anyway.
 * Entering a cycle promotes `backlog` to `todo` on the server.
 */
export function CyclePicker({
  align,
  className,
  issueId,
  teamId,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  teamId: string
  value: PickerCycle | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const setCycle = (cycleId: string | null) =>
    mutation.run(() => setIssueCycleFn({ data: { cycleId, issueId } }))
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("shortcuts.cycle")}
        data-testid="picker-cycle"
        muted={!value}
      >
        <CalendarIcon />
        <span className="truncate">
          {value ? cycleLabel(value, t) : t("issue.noCycle")}
        </span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("shortcuts.cycle")}>
        <CycleOptionList
          error={mutation.error}
          pending={mutation.pending}
          prepend={
            <PickerOption
              selected={value === null}
              value=""
              onSelect={() => setCycle(null)}
            >
              <span className="text-muted-foreground">
                {t("issue.noCycle")}
              </span>
            </PickerOption>
          }
          selectedId={value?.id ?? null}
          teamId={teamId}
          onSelect={(cycleId) => setCycle(cycleId)}
        />
      </PickerContent>
    </PickerPopover>
  )
}

/**
 * The open cycles of one team as picker options, soonest first, loaded on
 * mount. Shared by the issue picker and the bulk action of the selection
 * bar, which only differ in the write.
 */
export function CycleOptionList({
  error,
  onSelect,
  pending,
  prepend,
  selectedId,
  teamId,
}: {
  error?: string | null
  onSelect: (cycleId: string) => Promise<boolean>
  pending?: boolean
  prepend?: React.ReactNode
  selectedId: string | null
  teamId: string
}) {
  const { t } = useI18n()
  const [cycles, setCycles] = React.useState<Awaited<
    ReturnType<typeof listCyclesFn>
  > | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let current = true
    listCyclesFn({ data: { teamId } })
      .then((rows) => {
        if (current) setCycles(rows)
      })
      .catch((caught) => {
        if (current) setLoadError(translateError(caught, t))
      })
    return () => {
      current = false
    }
  }, [teamId, t])

  const today = todayIsoDate()
  const open = [...(cycles ?? [])]
    .filter((row) => row.completedAt === null)
    .sort((a, b) => a.startDate.localeCompare(b.startDate))

  return (
    <PickerPanel error={error ?? loadError} pending={pending}>
      {prepend}
      {cycles === null && !loadError ? (
        <PickerEmpty>{t("picker.loading")}</PickerEmpty>
      ) : null}
      {open.map((row) => (
        <PickerOption
          key={row.id}
          selected={row.id === selectedId}
          value={row.id}
          onSelect={() => onSelect(row.id)}
        >
          <span className="truncate">{cycleLabel(row, t)}</span>
          <span className="shrink-0 text-muted-foreground">
            {t(cycleStateKey(cycleState(row, today)))}
          </span>
        </PickerOption>
      ))}
      {cycles !== null && open.length === 0 ? (
        <PickerEmpty>{t("cycle.empty")}</PickerEmpty>
      ) : null}
    </PickerPanel>
  )
}
