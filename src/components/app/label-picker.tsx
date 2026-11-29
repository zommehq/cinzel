import * as React from "react"
import { Checkbox } from "@/components/ui/checkbox"
import { CommandItem } from "@/components/ui/command"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { cn } from "@/lib/utils"
import { createLabelFn, listLabelsFn, setIssueLabelsFn } from "@/server/fns"
import PlusIcon from "~icons/tabler/plus"
import TagIcon from "~icons/tabler/tag"
import { PickerTrigger, usePickerMutation } from "./issue-property-pickers"
import { isLabelColor, LabelBadge, labelDotClass } from "./label-badge"
import {
  PickerContent,
  PickerPanel,
  PickerPopover,
  type PickerTriggerVariant,
  type PopoverMode,
} from "./pickers/picker-base"

export interface LabelPickerValue {
  color: string
  id: string
  name: string
}

export type LabelPickerChange = (
  labelIds: string[],
  labels: LabelPickerValue[],
) => Promise<boolean | undefined> | boolean | undefined

/**
 * Multi-select of the workspace labels. The catalog is fetched when the panel
 * opens (`listLabelsFn`, active labels only), merged with the labels already
 * on the value so an archived one can still be unchecked. Typing a name that
 * matches nothing offers to create it on the spot; any member may.
 *
 * The picker does not own the write: `onChange` receives the next id set
 * (and the matching label rows, for callers that keep local state) on every
 * toggle and returns `false` to keep the panel open (a failed save).
 */
export function LabelPicker({
  align,
  className,
  "data-testid": testId,
  error,
  id,
  mode,
  onChange,
  pending,
  value,
  variant,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  "data-testid"?: string
  error?: string | null
  /** Id of the trigger, for a `FieldLabel htmlFor`. */
  id?: string
  mode?: PopoverMode
  onChange: LabelPickerChange
  pending?: boolean
  value: LabelPickerValue[]
  /** Trigger look; `outline` inside create forms. */
  variant?: PickerTriggerVariant
}) {
  const { t } = useI18n()
  return (
    <PickerPopover className={className} mode={mode}>
      <PickerTrigger
        aria-label={t("picker.labels")}
        className="h-auto min-h-7 flex-wrap py-1"
        data-testid={testId ?? "picker-labels"}
        id={id}
        muted={value.length === 0}
        variant={variant}
      >
        {value.length > 0 ? (
          value.map((label) => (
            <LabelBadge
              key={label.id}
              color={isLabelColor(label.color) ? label.color : "gray"}
              name={label.name}
            />
          ))
        ) : (
          <>
            <TagIcon />
            <span>{t("issue.noLabels")}</span>
          </>
        )}
      </PickerTrigger>
      <PickerContent
        align={align}
        aria-label={t("picker.labels")}
        className="w-64"
      >
        <LabelPickerPanel
          error={error ?? null}
          pending={pending ?? false}
          value={value}
          onChange={onChange}
        />
      </PickerContent>
    </PickerPopover>
  )
}

/** `LabelPicker` bound to `setIssueLabels`: every toggle is one write. */
export function IssueLabelsPicker({
  align,
  className,
  issueId,
  value,
}: {
  align?: "end" | "start"
  className?: string
  issueId: string
  value: LabelPickerValue[]
}) {
  const mutation = usePickerMutation()
  return (
    <LabelPicker
      align={align}
      className={className}
      data-testid="picker-labels"
      error={mutation.error}
      pending={mutation.pending}
      value={value}
      onChange={(labelIds) =>
        mutation.run(() => setIssueLabelsFn({ data: { issueId, labelIds } }))
      }
    />
  )
}

function LabelPickerPanel({
  error,
  onChange,
  pending,
  value,
}: {
  error: string | null
  onChange: LabelPickerChange
  pending: boolean
  value: LabelPickerValue[]
}) {
  const { t } = useI18n()
  const [query, setQuery] = React.useState("")
  const [catalog, setCatalog] = React.useState<LabelPickerValue[] | null>(null)
  const [localError, setLocalError] = React.useState<string | null>(null)
  const [creating, setCreating] = React.useState(false)

  React.useEffect(() => {
    let current = true
    listLabelsFn({ data: {} })
      .then((rows) => {
        if (!current) return
        setCatalog(
          rows.map((row) => ({ color: row.color, id: row.id, name: row.name })),
        )
      })
      .catch((caught) => {
        if (current) setLocalError(translateError(caught, t))
      })
    return () => {
      current = false
    }
  }, [t])

  const valueIds = value.map((label) => label.id)
  // `null` follows the issue. A local array is the optimistic set, moved
  // before the write so the checkbox does not snap back. A failed write
  // restores the previous set; a successful one is confirmed when `value`
  // catches up and the local set is dropped again.
  const [selection, setSelection] = React.useState<string[] | null>(null)
  const valueKey = valueIds.join("|")
  const firstRun = React.useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-sync when the server value changes
  React.useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false
      return
    }
    setSelection(null)
  }, [valueKey])
  const currentIds = selection ?? valueIds
  const selectedIds = new Set(currentIds)
  const known = new Map<string, LabelPickerValue>()
  for (const label of value) known.set(label.id, label)
  for (const label of catalog ?? []) known.set(label.id, label)
  const needle = query.trim().toLowerCase()
  const options = [...known.values()]
    .filter((label) => !needle || label.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name))
  const canCreate =
    needle !== "" &&
    catalog !== null &&
    !options.some((label) => label.name.toLowerCase() === needle)

  // `extra` carries rows created in this handler: `known` is the snapshot of
  // this render and does not see a `setCatalog` made before the commit.
  const commit = (ids: Set<string>, extra: LabelPickerValue[] = []) => {
    const list = [...ids]
    const rows = new Map(known)
    for (const label of extra) rows.set(label.id, label)
    return onChange(
      list,
      list.flatMap((id) => {
        const label = rows.get(id)
        return label ? [label] : []
      }),
    )
  }

  async function toggle(id: string) {
    const previous = [...currentIds]
    const next = new Set(previous)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setLocalError(null)
    setSelection([...next])
    const result = await commit(next)
    if (result === false) setSelection(previous)
  }

  async function createAndSelect() {
    const name = query.trim()
    if (!name || creating) return
    setCreating(true)
    setLocalError(null)
    try {
      const created = await createLabelFn({ data: { name } })
      const row = { color: created.color, id: created.id, name: created.name }
      setCatalog([...(catalog ?? []), row])
      setQuery("")
      await commit(new Set([...selectedIds, created.id]), [row])
    } catch (caught) {
      setLocalError(translateError(caught, t))
    } finally {
      setCreating(false)
    }
  }

  const busy = pending || creating
  return (
    // Capture phase: Enter on a name that matches nothing creates the label
    // instead of toggling the highlighted option.
    <div
      className="flex min-w-0 flex-col"
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" && canCreate) {
          event.preventDefault()
          event.stopPropagation()
          void createAndSelect()
        }
      }}
    >
      <PickerPanel
        error={error ?? localError}
        pending={busy}
        search={{
          onInput: setQuery,
          placeholder: t("picker.search"),
          value: query,
        }}
      >
        {catalog === null && !localError ? (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">
            {t("picker.loading")}
          </p>
        ) : null}
        {options.map((label) => {
          const color = isLabelColor(label.color) ? label.color : "gray"
          return (
            <CommandItem
              key={label.id}
              data-label-option=""
              data-value={label.id}
              disabled={busy}
              value={label.id}
              onSelect={() => void toggle(label.id)}
            >
              <Checkbox
                aria-labelledby={`label-option-${label.id}`}
                checked={selectedIds.has(label.id)}
                disabled={busy}
                name="labels"
                tabIndex={-1}
                value={label.id}
                onCheckedChange={() => void toggle(label.id)}
                // The row toggles on click; keep the checkbox click from
                // reaching it a second time.
                onClick={(event) => event.stopPropagation()}
              />
              <span
                aria-hidden="true"
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  labelDotClass[color],
                )}
              />
              {/* The checkbox's accessible name is this text: the row is a
                  cmdk option (not a <label>), so the association goes through
                  aria-labelledby. */}
              <span className="truncate" id={`label-option-${label.id}`}>
                {label.name}
              </span>
            </CommandItem>
          )
        })}
        {canCreate ? (
          <CommandItem
            data-testid="label-create"
            disabled={creating}
            value="__create__"
            onSelect={() => void createAndSelect()}
          >
            <PlusIcon />
            <span className="truncate">
              {t("picker.createLabel", { name: query.trim() })}
            </span>
          </CommandItem>
        ) : null}
        {catalog !== null && options.length === 0 && !canCreate ? (
          <p className="px-2 py-1.5 text-xs text-muted-foreground">
            {t("picker.noResults")}
          </p>
        ) : null}
      </PickerPanel>
    </div>
  )
}
