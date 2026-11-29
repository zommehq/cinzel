import { getRouteApi } from "@tanstack/react-router"
import * as React from "react"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Separator } from "@/components/ui/separator"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssuePriority,
  type IssueStatus,
  issuePriorities,
  priorityKey,
  statusKey,
  statusOrder,
} from "@/lib/issue-fields"
import { registerShortcuts, type ShortcutAction } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"
import {
  archiveIssueFn,
  assignIssueFn,
  deleteIssueFn,
  moveIssuesToTeamFn,
  setIssueLabelsFn,
  setIssueProjectFn,
  updateIssuePriorityFn,
  updateIssueStatusFn,
} from "@/server/fns"
import ArchiveIcon from "~icons/tabler/archive"
import CheckIcon from "~icons/tabler/check"
import CheckCheckIcon from "~icons/tabler/checks"
import FolderIcon from "~icons/tabler/folder"
import TagIcon from "~icons/tabler/tag"
import Trash2Icon from "~icons/tabler/trash"
import CircleUserIcon from "~icons/tabler/user-circle"
import UsersGroupIcon from "~icons/tabler/users-group"
import XIcon from "~icons/tabler/x"
import { IconButton } from "./icon-button"
import type { IssueFilterOptions } from "./issue-filters"
import { labelDotClass } from "./label-colors"
import { PriorityIcon } from "./priority-icon"
import { StatusIcon } from "./status-icon"

/** What the bulk actions need from each selected row. */
export interface SelectedIssue {
  id: string
  key: string
  labels: { id: string }[]
}

interface BulkRun {
  done: number
  failures: { key: string; message: string }[]
  finished: boolean
  total: number
}

const appRoute = getRouteApi("/_app")

/**
 * Floating "N selecionadas" bar. Every action runs the existing per-issue
 * server function once per selected row under `Promise.allSettled`, so one
 * failure never undoes the others — except the team move, which writes one
 * all-or-nothing batch of at most 200 ids per call, in order. Progress and
 * the failed keys are shown inline and the page reloads its loader through
 * `onSettled` at the end.
 */
export function SelectionBar({
  issues,
  onClear,
  onSelectAll,
  onSettled,
  options,
  total,
}: {
  issues: SelectedIssue[]
  options: IssueFilterOptions
  total: number
  onClear: () => void
  onSelectAll: () => void
  onSettled: () => Promise<void>
}) {
  const { t } = useI18n()
  const [run, setRun] = React.useState<BulkRun | null>(null)
  const busy = run !== null && !run.finished

  // Latest values for the long-lived shortcut handlers and async runs.
  const latest = React.useRef({ busy, issues, onSettled, t })
  latest.current = { busy, issues, onSettled, t }

  const apply = React.useCallback(
    async (action: (issue: SelectedIssue) => Promise<unknown>) => {
      const {
        busy: isBusy,
        issues: targets,
        onSettled: settled,
      } = latest.current
      if (targets.length === 0 || isBusy) return
      // Mark busy at once: the state update below lands after the first await.
      latest.current.busy = true
      setRun({ done: 0, failures: [], finished: false, total: targets.length })
      const results = await Promise.allSettled(
        targets.map(async (issue) => {
          try {
            await action(issue)
          } finally {
            setRun((current) =>
              current ? { ...current, done: current.done + 1 } : current,
            )
          }
        }),
      )
      const failures = results.flatMap((result, index) =>
        result.status === "rejected"
          ? [
              {
                key: targets[index]?.key ?? "",
                message: translateError(result.reason, latest.current.t),
              },
            ]
          : [],
      )
      setRun((current) =>
        current ? { ...current, failures, finished: true } : current,
      )
      await settled()
    },
    [],
  )

  /**
   * Team move (DJA-639): one all-or-nothing `moveIssuesToTeamFn` call per
   * batch of at most 200 ids (the server's cap), run in list order so the
   * destination's sequence stays consecutive. A failed batch counts every
   * one of its issues in the failures, so the status reads how many were
   * not moved and which batches failed.
   */
  const moveToTeam = React.useCallback(async (teamId: string) => {
    const { busy: isBusy, issues: targets, onSettled: settled } = latest.current
    if (targets.length === 0 || isBusy) return
    // Mark busy at once: the state update below lands after the first await.
    latest.current.busy = true
    setRun({ done: 0, failures: [], finished: false, total: targets.length })
    const failures: { key: string; message: string }[] = []
    let done = 0
    for (let start = 0; start < targets.length; start += 200) {
      const batch = targets.slice(start, start + 200)
      try {
        await moveIssuesToTeamFn({
          data: { issueIds: batch.map((issue) => issue.id), teamId },
        })
      } catch (reason) {
        const message = translateError(reason, latest.current.t)
        for (const issue of batch) failures.push({ key: issue.key, message })
      } finally {
        done += batch.length
        setRun((current) => (current ? { ...current, done } : current))
      }
    }
    setRun((current) =>
      current ? { ...current, failures, finished: true } : current,
    )
    await settled()
  }, [])

  const labelsOf = (issue: SelectedIssue) => issue.labels.map((row) => row.id)

  // The selection's actions for the shortcut registry and `⌘K`, alive only
  // while the bar is: the same keys as on an open issue, each opening the
  // matching bulk picker; "assign to me" writes straight away.
  const { shell } = appRoute.useRouteContext()
  const shellRef = React.useRef(shell)
  shellRef.current = shell
  React.useEffect(() => {
    const openPicker = (testId: string) => () => {
      document
        .querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)
        ?.click()
    }
    const picker = (
      id: string,
      keys: string,
      labelKey: ShortcutAction["labelKey"],
      testId: string,
    ): ShortcutAction => ({
      enabled: () => !latest.current.busy,
      id,
      keys,
      labelKey,
      run: openPicker(testId),
      scope: "selection",
    })
    return registerShortcuts([
      picker("selection-status", "s", "shortcuts.status", "bulk-status"),
      picker("selection-priority", "p", "shortcuts.priority", "bulk-priority"),
      picker("selection-assignee", "a", "shortcuts.assignee", "bulk-assignee"),
      {
        enabled: () => !latest.current.busy,
        id: "selection-assign-me",
        keys: "i",
        labelKey: "shortcuts.assignMe",
        run: () => {
          const current = shellRef.current
          if (!current.authenticated || current.needsWorkspace) return
          const assigneeUserId = current.user.id
          void apply((issue) =>
            assignIssueFn({ data: { assigneeUserId, issueId: issue.id } }),
          )
        },
        scope: "selection",
      },
      picker("selection-labels", "l", "shortcuts.labels", "bulk-labels"),
      picker(
        "selection-project",
        "shift+p",
        "shortcuts.project",
        "bulk-project",
      ),
    ])
  }, [apply])

  return (
    <div
      className="pointer-events-none sticky bottom-3 z-30 flex justify-center px-3"
      data-testid="selection-bar"
    >
      <div className="pointer-events-auto flex max-w-full flex-col gap-1 rounded-lg bg-popover p-1.5 text-popover-foreground shadow-md ring-1 ring-foreground/10">
        <div className="flex flex-wrap items-center gap-1">
          <span className="px-2 text-xs font-medium tabular-nums">
            {t("issues.selected", { count: issues.length })}
          </span>
          {issues.length < total ? (
            <IconButton
              disabled={busy}
              label={t("issues.selectAll")}
              onClick={onSelectAll}
            >
              <CheckCheckIcon />
            </IconButton>
          ) : null}
          <Separator
            className="mx-1 h-4 data-vertical:self-center"
            orientation="vertical"
          />
          <BulkPicker
            data-testid="bulk-status"
            disabled={busy}
            icon={<StatusIcon status="todo" />}
            label={t("issue.status")}
            options={statusOrder.map((status) => ({
              icon: <StatusIcon status={status} />,
              id: status,
              label: t(statusKey(status)),
            }))}
            onPick={(status) =>
              apply((issue) =>
                updateIssueStatusFn({
                  data: { issueId: issue.id, status: status as IssueStatus },
                }),
              )
            }
          />
          <BulkPicker
            data-testid="bulk-priority"
            disabled={busy}
            icon={<PriorityIcon priority="none" />}
            label={t("issue.priority")}
            options={issuePriorities.map((priority) => ({
              icon: <PriorityIcon priority={priority} />,
              id: priority,
              label: t(priorityKey(priority)),
            }))}
            onPick={(priority) =>
              apply((issue) =>
                updateIssuePriorityFn({
                  data: {
                    issueId: issue.id,
                    priority: priority as IssuePriority,
                  },
                }),
              )
            }
          />
          <BulkPicker
            data-testid="bulk-assignee"
            disabled={busy}
            icon={<CircleUserIcon />}
            label={t("issue.assignee")}
            options={[
              { id: "", label: t("issue.unassigned") },
              ...options.members
                .filter((row) => !(row.kind === "agent" && row.banned))
                .map((row) => ({
                  icon: <MemberAvatar member={row} size="xs" />,
                  kind: row.kind,
                  id: row.id,
                  label: row.name,
                })),
            ]}
            onPick={(userId) =>
              apply((issue) =>
                assignIssueFn({
                  data: { assigneeUserId: userId || null, issueId: issue.id },
                }),
              )
            }
          />
          <BulkPicker
            data-testid="bulk-labels"
            disabled={busy}
            icon={<TagIcon />}
            label={t("issue.labels")}
            options={options.labels.map((row) => ({
              icon: (
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    labelDotClass[row.color],
                  )}
                />
              ),
              id: row.id,
              label: row.name,
              /** Mixed when only some of the selected rows carry it. */
              state: labelState(issues, row.id),
            }))}
            onPick={(labelId) => {
              // Add when any selected row lacks the label; remove only when
              // every row already carries it, so a mixed pick converges to
              // "all have it" first.
              const state = labelState(issues, labelId)
              void apply((issue) => {
                const current = labelsOf(issue)
                const next =
                  state === "all"
                    ? current.filter((id) => id !== labelId)
                    : current.includes(labelId)
                      ? current
                      : [...current, labelId]
                return setIssueLabelsFn({
                  data: { issueId: issue.id, labelIds: next },
                })
              })
            }}
          />
          <BulkPicker
            data-testid="bulk-project"
            disabled={busy}
            icon={<FolderIcon />}
            label={t("issue.project")}
            options={[
              { id: "", label: t("issue.unassignedProject") },
              ...options.projects
                .filter((row) => !row.archivedAt)
                .map((row) => ({
                  id: row.id,
                  label: row.name,
                })),
            ]}
            onPick={(projectId) =>
              apply((issue) =>
                setIssueProjectFn({
                  data: { issueId: issue.id, projectId: projectId || null },
                }),
              )
            }
          />
          {options.teams ? (
            <BulkPicker
              data-testid="bulk-team"
              disabled={busy}
              icon={<UsersGroupIcon />}
              label={t("issue.team")}
              options={options.teams.map((row) => ({
                id: row.id,
                label: `${row.key} · ${row.name}`,
              }))}
              onPick={(teamId) => {
                void moveToTeam(teamId)
              }}
            />
          ) : null}
          {/*
            Archive and trash used to share one "Arquivar / lixeira" picker;
            with icon triggers each action is direct and needs no menu.
          */}
          <IconButton
            data-testid="bulk-archive"
            disabled={busy}
            label={t("issues.archive")}
            onClick={() =>
              apply((issue) => archiveIssueFn({ data: { issueId: issue.id } }))
            }
          >
            <ArchiveIcon />
          </IconButton>
          <IconButton
            data-testid="bulk-trash"
            disabled={busy}
            label={t("issues.moveToTrash")}
            onClick={() =>
              apply((issue) => deleteIssueFn({ data: { issueId: issue.id } }))
            }
          >
            <Trash2Icon />
          </IconButton>
          <Separator
            className="mx-1 h-4 data-vertical:self-center"
            orientation="vertical"
          />
          <IconButton
            data-testid="selection-clear"
            disabled={busy}
            label={t("issues.clearSelection")}
            onClick={onClear}
          >
            <XIcon />
          </IconButton>
        </div>
        {run ? (
          <div
            aria-live="polite"
            className="px-2 pb-0.5 text-xs"
            data-testid="selection-bar-status"
            role="status"
          >
            {!run.finished ? (
              <span className="text-muted-foreground">
                {t("issues.bulkProgress", { done: run.done, total: run.total })}
              </span>
            ) : run.failures.length > 0 ? (
              <>
                <p className="text-destructive">
                  {t("issues.bulkFailed", { count: run.failures.length })}
                </p>
                <ul className="text-muted-foreground">
                  {run.failures.map((failure) => (
                    <li key={failure.key}>
                      <span className="text-foreground">{failure.key}</span>
                      {" · "}
                      {failure.message}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <span className="text-muted-foreground">
                {t("issues.bulkApplied", { count: run.total })}
              </span>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}

type LabelState = "all" | "none" | "some"

function labelState(issues: SelectedIssue[], labelId: string): LabelState {
  const carrying = issues.filter((issue) =>
    issue.labels.some((row) => row.id === labelId),
  ).length
  if (carrying === 0) return "none"
  return carrying === issues.length ? "all" : "some"
}

/** One bar action: an icon trigger and a single-pick menu that closes on choice. */
function BulkPicker({
  "data-testid": testId,
  disabled,
  icon,
  label,
  onPick,
  options,
}: {
  "data-testid": string
  disabled: boolean
  icon: React.ReactNode
  label: string
  options: {
    icon?: React.ReactNode
    id: string
    kind?: string
    label: string
    state?: LabelState
  }[]
  onPick: (id: string) => void
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        disabled={disabled}
        render={
          <IconButton data-testid={testId} label={label}>
            {icon}
          </IconButton>
        }
      />
      <DropdownMenuContent aria-label={label} className="w-52" side="top">
        {options.map((option) => (
          <DropdownMenuItem key={option.id} onClick={() => onPick(option.id)}>
            {option.icon}
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            <AgentBadge member={{ kind: option.kind }} />
            {option.state && option.state !== "none" ? (
              <CheckIcon
                className={option.state === "some" ? "opacity-40" : undefined}
              />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
