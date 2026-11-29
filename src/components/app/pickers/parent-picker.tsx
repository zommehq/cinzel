import { useI18n } from "@/lib/i18n/context"
import { setIssueParentFn } from "@/server/fns"
import XIcon from "~icons/tabler/x"
import { IssueSearchList } from "./issue-search-list"
import {
  PickerContent,
  type PickerIssueRef,
  PickerOption,
  PickerPopover,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

export function ParentPicker({
  align,
  className,
  issueId,
  subIssueIds,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  issueId: string
  /** Own sub-issues cannot become the parent (the command refuses the cycle). */
  subIssueIds: string[]
  value: PickerIssueRef | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const setParent = (parentId: string | null) =>
    mutation.run(() => setIssueParentFn({ data: { issueId, parentId } }))
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.parent")}
        data-testid="picker-parent"
        muted={!value}
      >
        {value ? (
          <>
            <span className="shrink-0 text-muted-foreground">{value.key}</span>
            <span className="truncate">{value.title}</span>
          </>
        ) : (
          <span>{t("issue.noParent")}</span>
        )}
      </PickerTrigger>
      <PickerContent
        align={align}
        aria-label={t("picker.parent")}
        className="w-72"
      >
        <IssueSearchList
          error={mutation.error}
          exclude={[issueId, ...subIssueIds]}
          pending={mutation.pending}
          prepend={
            value ? (
              <PickerOption value="" onSelect={() => setParent(null)}>
                <XIcon />
                <span>{t("issue.removeParent")}</span>
              </PickerOption>
            ) : null
          }
          onSelect={(issue) => setParent(issue.id)}
        />
      </PickerContent>
    </PickerPopover>
  )
}
