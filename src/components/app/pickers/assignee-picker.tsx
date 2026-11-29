import * as React from "react"
import {
  AgentBadge,
  isAgentMember,
  MemberAvatar,
} from "@/components/app/member-identity"
import { useI18n } from "@/lib/i18n/context"
import { assignIssueFn } from "@/server/fns"
import CircleUserIcon from "~icons/tabler/user-circle"
import {
  matches,
  PickerContent,
  PickerEmpty,
  type PickerMember,
  PickerOption,
  PickerPanel,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

export function AssigneePicker({
  align,
  className,
  issueId,
  members,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  members: PickerMember[]
  value: string | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const [query, setQuery] = React.useState("")
  const current = members.find((row) => row.id === value)
  const filtered = members.filter(
    (row) => !(row.kind === "agent" && row.banned) && matches(query, row.name),
  )
  const assign = (assigneeUserId: string | null) =>
    mutation.run(() => assignIssueFn({ data: { assigneeUserId, issueId } }))
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.assignee")}
        data-testid="picker-assignee"
        muted={!current}
      >
        {current && isAgentMember(current) ? (
          <MemberAvatar member={current} size="xs" />
        ) : (
          <CircleUserIcon />
        )}
        <AgentBadge member={current} />
        <span className="truncate">
          {current?.name ?? t("issue.unassigned")}
        </span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.assignee")}>
        <PickerPanel
          error={mutation.error}
          pending={mutation.pending}
          search={{
            onInput: setQuery,
            placeholder: t("picker.search"),
            value: query,
          }}
        >
          {matches(query, t("issue.unassigned")) ? (
            <PickerOption
              selected={value === null}
              value=""
              onSelect={() => assign(null)}
            >
              <span className="text-muted-foreground">
                {t("issue.unassigned")}
              </span>
            </PickerOption>
          ) : null}
          {filtered.map((member) => (
            <PickerOption
              key={member.id}
              selected={member.id === value}
              value={member.id}
              onSelect={() => assign(member.id)}
            >
              {isAgentMember(member) ? (
                <MemberAvatar member={member} size="xs" />
              ) : null}
              <span className="truncate">{member.name}</span>
              <AgentBadge member={member} />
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
