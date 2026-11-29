import * as React from "react"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { listIssuesFn } from "@/server/fns"
import {
  matches,
  PickerEmpty,
  type PickerIssueRef,
  PickerOption,
  PickerPanel,
} from "./picker-base"

/**
 * Searchable workspace issue list, loaded when the panel mounts (the panel
 * only exists while its popover is open). Used to pick a parent or the other
 * end of a relation.
 *
 * The domain has no text search yet (`searchIssues` lands with S11), so this
 * loads the most recently updated issues up to the `listIssues` cap
 * (`issueListLimitMax`, 500) and filters by key/title on the client. Past
 * that cap an older issue is not reachable from here until the server-side
 * search exists.
 */
export function IssueSearchList({
  error,
  exclude,
  onSelect,
  pending,
  prepend,
}: {
  error?: string | null
  exclude: string[]
  onSelect: (issue: PickerIssueRef) => Promise<boolean>
  pending?: boolean
  /** Rendered before the results, e.g. a "remove parent" option. */
  prepend?: React.ReactNode
}) {
  const { t } = useI18n()
  const [query, setQuery] = React.useState("")
  const [issues, setIssues] = React.useState<PickerIssueRef[] | null>(null)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  React.useEffect(() => {
    let current = true
    listIssuesFn({ data: { order: "updated" } })
      .then((rows) => {
        if (!current) return
        setIssues(
          rows.map((row) => ({ id: row.id, key: row.key, title: row.title })),
        )
      })
      .catch((caught) => {
        if (current) setLoadError(translateError(caught, t))
      })
    return () => {
      current = false
    }
  }, [t])

  const excluded = new Set(exclude)
  const results = (issues ?? [])
    .filter((row) => !excluded.has(row.id))
    .filter((row) => matches(query, row.key, row.title))
    .slice(0, 50)

  return (
    <PickerPanel
      error={error ?? loadError}
      pending={pending}
      search={{
        onInput: setQuery,
        placeholder: t("picker.searchIssues"),
        value: query,
      }}
    >
      {prepend}
      {issues === null && !loadError ? (
        <PickerEmpty>{t("picker.loading")}</PickerEmpty>
      ) : null}
      {results.map((row) => (
        <PickerOption
          key={row.id}
          value={row.id}
          onSelect={() => onSelect(row)}
        >
          <span className="shrink-0 text-muted-foreground">{row.key}</span>
          <span className="truncate">{row.title}</span>
        </PickerOption>
      ))}
      {issues !== null && results.length === 0 ? (
        <PickerEmpty>{t("picker.noResults")}</PickerEmpty>
      ) : null}
    </PickerPanel>
  )
}
