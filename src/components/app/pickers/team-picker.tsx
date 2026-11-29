import * as React from "react"
import { useI18n } from "@/lib/i18n/context"
import { moveIssuesToTeamFn } from "@/server/fns"
import UsersGroupIcon from "~icons/tabler/users-group"
import {
  matches,
  PickerContent,
  PickerEmpty,
  PickerOption,
  PickerPanel,
  PickerPopover,
  type PickerTeam,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

/**
 * The issue's team (DJA-639): picking another team moves the issue there in
 * one all-or-nothing write — the issue takes the destination team's next
 * number and key, and the old key keeps resolving through its alias.
 */
export function TeamPicker({
  align,
  className,
  issueId,
  teams,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  teams: PickerTeam[]
  value: string
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const [query, setQuery] = React.useState("")
  const current = teams.find((row) => row.id === value)
  const filtered = teams.filter(
    (row) => matches(query, row.name) || matches(query, row.key),
  )
  const setTeam = (teamId: string) =>
    mutation.run(() =>
      moveIssuesToTeamFn({ data: { issueIds: [issueId], teamId } }),
    )
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.team")}
        data-testid="picker-team"
        muted={!current}
      >
        <UsersGroupIcon />
        <span className="truncate">
          {current ? `${current.key} · ${current.name}` : t("picker.team")}
        </span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.team")}>
        <PickerPanel
          error={mutation.error}
          pending={mutation.pending}
          search={{
            onInput: setQuery,
            placeholder: t("picker.search"),
            value: query,
          }}
        >
          {filtered.map((team) => (
            <PickerOption
              key={team.id}
              selected={team.id === value}
              value={team.id}
              onSelect={() => setTeam(team.id)}
            >
              <UsersGroupIcon />
              <span className="truncate">
                {team.key} · {team.name}
              </span>
            </PickerOption>
          ))}
          {filtered.length === 0 && query.trim() ? (
            <PickerEmpty>{t("picker.noResults")}</PickerEmpty>
          ) : null}
        </PickerPanel>
      </PickerContent>
    </PickerPopover>
  )
}
