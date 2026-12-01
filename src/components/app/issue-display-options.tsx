import { Link } from "@tanstack/react-router"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import {
  boardViewSearch,
  type IssueGrouping,
  type IssueOrder,
  type IssueQuery,
  issueGroupings,
  issueOrders,
} from "@/lib/issue-query"
import { cn } from "@/lib/utils"
import SlidersHorizontalIcon from "~icons/tabler/adjustments-horizontal"
import { IconButton } from "./icon-button"

/**
 * The groupings the list renders: exactly the closed enum of `IssueQuery`,
 * so every `group=` value the URL keeps is one the list draws. A grouping
 * that leaves the enum is a type error here, not a silent fallback.
 */
export const listGroupings = issueGroupings
export type ListGrouping = IssueGrouping

export function isListGrouping(value: unknown): value is ListGrouping {
  return (listGroupings as readonly unknown[]).includes(value)
}

export const groupingKey: Record<ListGrouping, MessageKey> = {
  assignee: "issues.group.assignee",
  cycle: "issues.group.cycle",
  label: "issues.group.label",
  none: "issues.group.none",
  priority: "issues.group.priority",
  project: "issues.group.project",
  status: "issues.group.status",
}

export const orderKey: Record<IssueOrder, MessageKey> = {
  created: "issues.order.created",
  dueDate: "issues.order.dueDate",
  priority: "issues.order.priority",
  updated: "issues.order.updated",
}

/** The list groups by status and orders by last update unless the URL says otherwise. */
export const defaultGrouping: ListGrouping = "status"
export const defaultOrder: IssueOrder = "updated"

/**
 * "Exibição": layout, group by and order by, each a single-choice list.
 * The chosen values go straight into the URL through `onChange`; defaults
 * are dropped so the URL only carries what differs from the list's own.
 * The trigger is a 28px icon button with the sliders; the page places it by
 * placing this component and picks the panel edge with `align` (`end` by
 * default, the header's right-side actions).
 */
export function IssueDisplayOptions({
  align = "end",
  className,
  disabled = false,
  onChange,
  onOpenChange,
  open,
  query,
  tooltipSide = "bottom",
}: {
  /** Edge of the trigger the panel aligns to; defaults to `end`. */
  align?: "end" | "start"
  className?: string
  /**
   * The page these controls belong to is no longer the one the URL points at:
   * the trigger renders as a disabled control and the menu stays shut, so a
   * click on a page that is on its way out cannot open a menu that dies when
   * the destination mounts. Callers that do not pass it keep the behavior of
   * a page that is always current.
   */
  disabled?: boolean
  open: boolean
  query: IssueQuery
  /** Tooltip side; `bottom` (default) keeps it inside the inset panel. */
  tooltipSide?: "bottom" | "top"
  onChange: (query: IssueQuery) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useI18n()
  const grouping: ListGrouping = isListGrouping(query.group)
    ? query.group
    : defaultGrouping
  const order = query.order ?? defaultOrder

  const setGrouping = (value: ListGrouping) => {
    const next: IssueQuery = { ...query }
    if (value === defaultGrouping) delete next.group
    else next.group = value
    onChange(next)
  }
  const setOrder = (value: IssueOrder) => {
    const next: IssueQuery = { ...query }
    if (value === defaultOrder) delete next.order
    else next.order = value
    onChange(next)
  }
  // Archived issues stay out of the default views; the toggle opts in.
  // Absent (or `false`) is the default, so it is dropped from the URL.
  const setArchived = (value: boolean) => {
    const next: IssueQuery = { ...query }
    if (value) next.archived = true
    else delete next.archived
    onChange(next)
  }

  return (
    <div className={cn("relative", className)}>
      <DropdownMenu
        modal={false}
        open={disabled ? false : open}
        onOpenChange={(next) => onOpenChange(disabled ? false : next)}
      >
        <DropdownMenuTrigger
          render={
            <IconButton
              data-testid="issue-display-trigger"
              disabled={disabled}
              label={t("issues.display")}
              shortcut="⇧V"
              side={tooltipSide}
            >
              <SlidersHorizontalIcon />
            </IconButton>
          }
        />
        <DropdownMenuContent
          align={align}
          aria-label={t("issues.display")}
          className="w-56"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("issues.layout")}</DropdownMenuLabel>
            <Tabs className="px-2 pb-1" value="list">
              <TabsList aria-label={t("issues.layout")} className="w-full">
                <TabsTrigger value="list">{t("issues.list")}</TabsTrigger>
                <TabsTrigger
                  nativeButton={false}
                  render={<Link search={boardViewSearch(query)} to="/board" />}
                  value="board"
                >
                  {t("issues.board")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </DropdownMenuGroup>
          <DropdownMenuRadioGroup
            value={grouping}
            onValueChange={(value) => {
              if (isListGrouping(value)) setGrouping(value)
            }}
          >
            <DropdownMenuLabel>{t("issues.groupBy")}</DropdownMenuLabel>
            {listGroupings.map((value) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {t(groupingKey[value])}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuRadioGroup
            value={order}
            onValueChange={(value) => setOrder(value as IssueOrder)}
          >
            <DropdownMenuLabel>{t("issues.orderBy")}</DropdownMenuLabel>
            {issueOrders.map((value) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {t(orderKey[value])}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("issues.visibility")}</DropdownMenuLabel>
            <DropdownMenuCheckboxItem
              checked={query.archived === true}
              data-testid="issue-show-archived"
              onCheckedChange={(checked) => setArchived(checked)}
            >
              {t("issues.showArchived")}
            </DropdownMenuCheckboxItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
