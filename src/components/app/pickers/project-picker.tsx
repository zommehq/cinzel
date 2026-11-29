import * as React from "react"
import { useI18n } from "@/lib/i18n/context"
import { setIssueProjectFn } from "@/server/fns"
import FolderIcon from "~icons/tabler/folder"
import {
  matches,
  PickerContent,
  PickerEmpty,
  PickerOption,
  PickerPanel,
  PickerPopover,
  type PickerProject,
  PickerTrigger,
  usePickerMutation,
} from "./picker-base"

export function ProjectPicker({
  align,
  className,
  currentName,
  issueId,
  projects,
  value,
}: {
  /** Side of the trigger the panel hangs from; `end` for a right-hand sidebar. */
  align?: "end" | "start"
  className?: string
  /**
   * The issue's current project name, for a project that is not in
   * `projects` (e.g. archived): the trigger still shows it and the panel
   * marks it as the selected option so it can be changed or cleared.
   */
  currentName?: string | null
  issueId: string
  projects: PickerProject[]
  value: string | null
}) {
  const { t } = useI18n()
  const mutation = usePickerMutation()
  const [query, setQuery] = React.useState("")
  const current = projects.find((row) => row.id === value)
  // The listed name wins; otherwise fall back to the known current name so
  // an archived project keeps its label instead of reading as unassigned.
  const name = current?.name ?? (currentName || null)
  const filtered = projects.filter((row) => matches(query, row.name))
  // The current project is not in the list (e.g. archived): show it as the
  // marked, selected option so the value is visible and can be changed.
  const orphaned = value !== null && !current && Boolean(currentName)
  const orphanVisible = orphaned && currentName && matches(query, currentName)
  const unassignedVisible = matches(query, t("issue.unassignedProject"))
  const setProject = (projectId: string | null) =>
    mutation.run(() => setIssueProjectFn({ data: { issueId, projectId } }))
  return (
    <PickerPopover className={className}>
      <PickerTrigger
        aria-label={t("picker.project")}
        data-testid="picker-project"
        muted={!name}
      >
        <FolderIcon />
        <span className="truncate">{name ?? t("issue.unassignedProject")}</span>
      </PickerTrigger>
      <PickerContent align={align} aria-label={t("picker.project")}>
        <PickerPanel
          error={mutation.error}
          pending={mutation.pending}
          search={{
            onInput: setQuery,
            placeholder: t("picker.search"),
            value: query,
          }}
        >
          {orphanVisible ? (
            <PickerOption
              // Already the current value: selecting it is a no-op that
              // keeps the panel open so the value can be changed or cleared.
              onSelect={() => false}
              selected
              value={value}
            >
              <FolderIcon />
              <span className="truncate">{currentName}</span>
            </PickerOption>
          ) : null}
          {unassignedVisible ? (
            <PickerOption
              selected={value === null}
              value=""
              onSelect={() => setProject(null)}
            >
              <span className="text-muted-foreground">
                {t("issue.unassignedProject")}
              </span>
            </PickerOption>
          ) : null}
          {filtered.map((project) => (
            <PickerOption
              key={project.id}
              selected={project.id === value}
              value={project.id}
              onSelect={() => setProject(project.id)}
            >
              <FolderIcon />
              <span className="truncate">{project.name}</span>
            </PickerOption>
          ))}
          {filtered.length === 0 &&
          !orphanVisible &&
          !unassignedVisible &&
          query.trim() ? (
            <PickerEmpty>{t("picker.noResults")}</PickerEmpty>
          ) : null}
        </PickerPanel>
      </PickerContent>
    </PickerPopover>
  )
}
