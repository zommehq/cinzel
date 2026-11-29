import * as React from "react"
import { POPUP_OPEN_CLASS } from "@/components/app/icon-button"
import { buttonVariants } from "@/components/ui/button"
import { PopoverTrigger } from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import {
  isRelationType,
  type RelationType,
  relationKey,
  relationTypes,
} from "@/lib/issue-fields"
import { cn } from "@/lib/utils"
import { addIssueRelationFn } from "@/server/fns"
import PlusIcon from "~icons/tabler/plus"
import { IssueSearchList } from "./issue-search-list"
import { OptionPicker, type PickerChoice } from "./option-picker"
import { PickerContent, PickerPopover, usePickerMutation } from "./picker-base"

/** "Add relation" control: pick the type, then the other issue. */
export function RelationAdder({
  align,
  className,
  exclude,
  issueId,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  /** Issues already related in the chosen direction are hidden from the list. */
  exclude: string[]
  issueId: string
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const [type, setType] = React.useState<RelationType>("blocks")
  const typeOptions: PickerChoice[] = relationTypes.map((value) => ({
    label: t(relationKey(value, "outgoing")),
    value,
  }))
  const add = (relatedIssueId: string) =>
    mutation.run(() =>
      addIssueRelationFn({ data: { issueId, relatedIssueId, type } }),
    )
  return (
    <PickerPopover className={className}>
      <PopoverTrigger
        aria-label={t("issue.addRelation")}
        className={cn(
          buttonVariants({ size: "sm", variant: "ghost" }),
          "text-muted-foreground",
          POPUP_OPEN_CLASS,
        )}
        data-testid="relation-add"
      >
        <PlusIcon data-icon="inline-start" />
        <span>{t("issue.addRelation")}</span>
      </PopoverTrigger>
      <PickerContent
        align={align}
        aria-label={t("issue.addRelation")}
        className="w-72"
      >
        <div className="mb-1 flex flex-col gap-1 px-1 text-xs text-muted-foreground">
          <span>{t("issue.relationType")}</span>
          <OptionPicker
            aria-label={t("issue.relationType")}
            data-testid="relation-type"
            options={typeOptions}
            placeholder={t("issue.relationType")}
            value={type}
            variant="outline"
            onSelect={(value) => {
              if (isRelationType(value)) setType(value)
              return true
            }}
          />
        </div>
        <IssueSearchList
          error={mutation.error}
          exclude={[issueId, ...exclude]}
          pending={mutation.pending}
          onSelect={(issue) => add(issue.id)}
        />
      </PickerContent>
    </PickerPopover>
  )
}
