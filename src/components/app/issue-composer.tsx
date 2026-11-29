import { useRouter } from "@tanstack/react-router"
import { useCallback, useEffect, useRef, useState } from "react"
import type { IssueComposerDefaults } from "@/components/app/app-shell"
import { cycleLabel } from "@/components/app/cycle-progress"
import {
  DatePicker,
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import {
  LabelPicker,
  type LabelPickerValue,
} from "@/components/app/label-picker"
import { PriorityIcon } from "@/components/app/priority-icon"
import { TeamGlyph } from "@/components/app/sidebar-tree"
import { SimilarIssues } from "@/components/app/similar-issues"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { cycleState, cycleStateKey, todayIsoDate } from "@/lib/cycle-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssueKind,
  type IssuePriority,
  isIssueEstimate,
  isIssueKind,
  isIssuePriority,
  issueEstimateMax,
  issueKinds,
  issuePriorities,
  kindKey,
  priorityKey,
} from "@/lib/issue-fields"
import {
  assignIssueFn,
  listCyclesFn,
  listLabelsFn,
  setIssueCycleFn,
  setIssueProjectFn,
  updateIssueStatusFn,
} from "@/server/fns"
import CalendarIcon from "~icons/tabler/calendar"
import XIcon from "~icons/tabler/x"

export interface IssueComposerTeam {
  /** A `teamColors` entry; the glyph falls back to the id hash when absent. */
  color?: string
  /** A `teamIcons` entry; the glyph falls back to the default icon when absent. */
  icon?: string
  id: string
  key: string
  name: string
}

export interface IssueComposerParent {
  id: string
  key: string
  title: string
}

export interface IssueComposerInput {
  /**
   * Carried from `defaults` (the group a `+` was clicked in). `createIssue`
   * does not take them yet; the composer applies them right after creation
   * (see `applyHiddenDefaults`), so callers may ignore them.
   */
  assigneeUserId?: string | null
  /** Open cycle of `teamId`; applied after creation like the hidden defaults. */
  cycleId?: string | null
  description?: string
  /** Calendar date `YYYY-MM-DD`; omitted when left empty. */
  dueDate?: string | null
  estimate?: number | null
  kind: IssueKind
  labelIds?: string[]
  parentId?: string | null
  priority: IssuePriority
  projectId?: string | null
  status?: string
  teamId: string
  title: string
}

/** The group defaults `createIssue` cannot take; written right after creation. */
export type HiddenDefaults = Pick<
  IssueComposerInput,
  "assigneeUserId" | "cycleId" | "projectId" | "status"
>

export type PostCreateWrite =
  | { data: { issueId: string; status: string }; kind: "status" }
  | {
      data: { assigneeUserId: string | null; issueId: string }
      kind: "assignee"
    }
  | { data: { issueId: string; projectId: string | null }; kind: "project" }
  | { data: { cycleId: string | null; issueId: string }; kind: "cycle" }

/**
 * Pure plan of the writes that follow a creation, from a snapshot of the
 * defaults taken when the submit started. `null` is a real value (unassign,
 * no project); `undefined` means the group said nothing about the field.
 */
export function planPostCreateWrites(
  values: HiddenDefaults,
  issueId: string,
): PostCreateWrite[] {
  const writes: PostCreateWrite[] = []
  if (values.status) {
    writes.push({ data: { issueId, status: values.status }, kind: "status" })
  }
  if (values.assigneeUserId !== undefined) {
    writes.push({
      data: { assigneeUserId: values.assigneeUserId, issueId },
      kind: "assignee",
    })
  }
  if (values.projectId !== undefined) {
    writes.push({
      data: { issueId, projectId: values.projectId },
      kind: "project",
    })
  }
  // Only a chosen cycle is written: a new issue is outside any cycle already.
  if (values.cycleId) {
    writes.push({ data: { cycleId: values.cycleId, issueId }, kind: "cycle" })
  }
  return writes
}

function runPostCreateWrite(write: PostCreateWrite): Promise<unknown> {
  switch (write.kind) {
    case "status":
      return updateIssueStatusFn({ data: write.data })
    case "assignee":
      return assignIssueFn({ data: write.data })
    case "project":
      return setIssueProjectFn({ data: write.data })
    case "cycle":
      return setIssueCycleFn({ data: write.data })
  }
}

/** What the cycle select shows: the open cycles of the chosen team. */
export interface IssueComposerCycle {
  completedAt: Date | number | null
  endDate: string
  id: string
  name: string | null
  number: number
  startDate: string
}

export function IssueComposer(props: {
  /** Set when the composer opens from an issue: the new one is its sub-issue. */
  defaultParent?: IssueComposerParent | null
  defaultTeamId?: string
  /**
   * Values to start from when the composer opens (the group a `+` was
   * clicked in): `teamId` wins over `defaultTeamId`, `priority` and
   * `labelIds` fill their fields, the rest travels in the created input.
   */
  defaults?: IssueComposerDefaults
  open: boolean
  teams: IssueComposerTeam[]
  onClose: () => void
  /** Creates the issue and returns its id: the post-create writes target it. */
  onCreate: (input: IssueComposerInput) => Promise<{ id: string }>
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [title, setTitle] = useState("")
  const [description, setDescription] = useState("")
  const [kind, setKind] = useState<IssueKind>("task")
  const [priority, setPriority] = useState<IssuePriority>("none")
  const [labels, setLabels] = useState<LabelPickerValue[]>([])
  const [dueDate, setDueDate] = useState("")
  const [estimate, setEstimate] = useState("")
  const [parent, setParent] = useState<IssueComposerParent | null>(null)
  const [cycleId, setCycleId] = useState("")
  const [cycles, setCycles] = useState<IssueComposerCycle[]>([])
  const [hidden, setHidden] = useState<HiddenDefaults>({})
  const [teamId, setTeamId] = useState(() => {
    const preferred = props.defaultTeamId
    if (preferred && props.teams.some((team) => team.id === preferred)) {
      return preferred
    }
    return props.teams[0]?.id ?? ""
  })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Latest values for the async paths, which must not read a stale render.
  const teamIdRef = useRef(teamId)
  teamIdRef.current = teamId
  const tRef = useRef(t)
  tRef.current = t

  // Labels arrive as ids; the chips need name and color, so the catalog is
  // fetched per opening. The token moves on every open *and* close, so a
  // response landing after the composer closed (or reopened) is dropped
  // instead of filling a state nobody asked for.
  const openingToken = useRef(0)
  const applyLabelDefaults = useCallback((labelIds: string[]) => {
    const token = openingToken.current
    listLabelsFn({ data: {} })
      .then((rows) => {
        if (token !== openingToken.current) return
        const wanted = new Set(labelIds)
        setLabels(
          rows
            .filter((row) => wanted.has(row.id))
            .map((row) => ({ color: row.color, id: row.id, name: row.name })),
        )
      })
      .catch((caught) => {
        if (token === openingToken.current)
          setError(translateError(caught, tRef.current))
      })
  }, [])

  // The open cycles of the selected team feed the cycle select; fetched per
  // opening and again when the team changes, under the same token so a late
  // response never fills a closed composer. The requested cycle is kept
  // from the first paint on: a submit before the catalog lands still writes
  // it (the server validates), and it is only dropped when the catalog
  // proves it closed or from another team.
  const cyclesToken = useRef(0)
  const loadCycles = useCallback(
    (forTeam: string, preselect: string | null) => {
      cyclesToken.current += 1
      const token = cyclesToken.current
      setCycles([])
      setCycleId(forTeam ? (preselect ?? "") : "")
      if (!forTeam) return
      listCyclesFn({ data: { teamId: forTeam } })
        .then((rows) => {
          if (token !== cyclesToken.current) return
          const open = rows.filter((row) => row.completedAt === null)
          setCycles(open)
          if (preselect && !open.some((row) => row.id === preselect)) {
            setCycleId("")
          }
        })
        .catch((caught) => {
          if (token === cyclesToken.current)
            setError(translateError(caught, tRef.current))
        })
    },
    [],
  )

  // Fields a group filled are remembered so the next opening without that
  // default clears them; what the user typed by hand survives a cancel.
  const priorityFromDefaults = useRef(false)
  const labelsFromDefaults = useRef(false)
  const applyDefaults = useCallback(
    (defaults: IssueComposerDefaults) => {
      const next = defaults.priority
      if (next && isIssuePriority(next)) {
        setPriority(next)
        priorityFromDefaults.current = true
      } else if (priorityFromDefaults.current) {
        setPriority("none")
        priorityFromDefaults.current = false
      }
      if (defaults.labelIds?.length) {
        setLabels([])
        labelsFromDefaults.current = true
        applyLabelDefaults(defaults.labelIds)
      } else if (labelsFromDefaults.current) {
        setLabels([])
        labelsFromDefaults.current = false
      }
      setHidden({
        assigneeUserId: defaults.assigneeUserId,
        projectId: defaults.projectId,
        status: defaults.status,
      })
    },
    [applyLabelDefaults],
  )

  /**
   * `createIssue` does not take status, assignee or project, so the group's
   * defaults are written right after creation with the same server functions
   * the detail page uses. `values` is the snapshot taken before the create
   * started: closing or reopening the composer meanwhile clears the state,
   * and the created issue must still get what the group promised. Every
   * write runs; the ones that fail are reported together and the router is
   * refreshed either way.
   */
  async function applyHiddenDefaults(issueId: string, values: HiddenDefaults) {
    const plan = planPostCreateWrites(values, issueId)
    if (plan.length === 0) return []
    const results = await Promise.allSettled(plan.map(runPostCreateWrite))
    await router.invalidate({ sync: true })
    return results.flatMap((result) =>
      result.status === "rejected" ? [translateError(result.reason, t)] : [],
    )
  }

  const wasOpen = useRef(false)
  const defaultParent = props.defaultParent ?? null
  const defaultTeamId = props.defaults?.teamId ?? props.defaultTeamId
  const defaultsValue = props.defaults
  useEffect(() => {
    const opening = props.open && !wasOpen.current
    const closing = !props.open && wasOpen.current
    wasOpen.current = props.open
    if (opening || closing) openingToken.current += 1
    if (closing) setHidden({})
    if (opening) {
      setParent(defaultParent)
      applyDefaults(defaultsValue ?? {})
    }
    let resolved = teamIdRef.current
    if (
      opening &&
      defaultTeamId &&
      props.teams.some((team) => team.id === defaultTeamId)
    ) {
      resolved = defaultTeamId
    } else if (!props.teams.some((team) => team.id === resolved)) {
      resolved = props.teams[0]?.id ?? ""
    }
    setTeamId(resolved)
    if (opening) loadCycles(resolved, defaultsValue?.cycleId ?? null)
    if (closing) {
      cyclesToken.current += 1
      setCycles([])
      setCycleId("")
    }
  }, [
    applyDefaults,
    defaultParent,
    defaultTeamId,
    defaultsValue,
    loadCycles,
    props.open,
    props.teams,
  ])

  const changeTeam = (next: string) => {
    if (next === teamId) return
    setTeamId(next)
    loadCycles(next, null)
  }

  // Empty means "no estimate"; anything else must already be a valid value,
  // the field refuses to submit otherwise.
  const parsedEstimate = (): number | null | undefined => {
    if (estimate.trim() === "") return null
    const value = Number(estimate)
    return isIssueEstimate(value) ? value : undefined
  }

  async function submit() {
    if (!teamId) {
      setError(t("composer.needTeam"))
      return
    }
    const estimateValue = parsedEstimate()
    if (estimateValue === undefined) {
      setError(t("errors.issue.estimateInvalid"))
      return
    }
    setPending(true)
    setError(null)
    // Everything the request needs is read before the first await: Escape,
    // Cancel or the backdrop may close the composer while it is pending,
    // and the closing effect resets the state.
    const snapshot: HiddenDefaults = {
      ...hidden,
      cycleId: cycleId || null,
    }
    const input: IssueComposerInput = {
      ...snapshot,
      description,
      dueDate: dueDate || null,
      estimate: estimateValue,
      kind,
      labelIds: labels.map((label) => label.id),
      parentId: parent?.id ?? null,
      priority,
      teamId,
      title,
    }
    try {
      // The id comes from the creation itself, never from the current route:
      // the user may open another issue before the navigation settles, and
      // the post-create writes must not land on it.
      const created = await props.onCreate(input)
      const failures = await applyHiddenDefaults(created.id, snapshot)
      setTitle("")
      setDescription("")
      setKind("task")
      setPriority("none")
      setLabels([])
      setDueDate("")
      setEstimate("")
      setParent(null)
      setCycleId("")
      setHidden({})
      priorityFromDefaults.current = false
      labelsFromDefaults.current = false
      // The issue exists; a failed default is shown here instead of being
      // lost, and the cleared form cannot create a duplicate by accident.
      if (failures.length > 0) {
        setError(failures.join(" · "))
        return
      }
      props.onClose()
    } catch (caught) {
      setError(translateError(caught, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <IssueComposerDialog
      cycleId={cycleId}
      cycles={cycles}
      description={description}
      dueDate={dueDate}
      error={error}
      estimate={estimate}
      estimateInvalid={parsedEstimate() === undefined}
      kind={kind}
      labels={labels}
      open={props.open}
      parent={parent}
      pending={pending}
      priority={priority}
      teamId={teamId}
      teams={props.teams}
      title={title}
      onClose={props.onClose}
      onCycleId={setCycleId}
      onDescription={setDescription}
      onDueDate={setDueDate}
      onEstimate={setEstimate}
      onKind={setKind}
      onLabels={setLabels}
      onParent={setParent}
      onPriority={setPriority}
      onSubmit={() => {
        void submit()
      }}
      onTeamId={changeTeam}
      onTitle={setTitle}
    />
  )
}

function IssueComposerDialog(props: {
  cycleId: string
  cycles: IssueComposerCycle[]
  description: string
  dueDate: string
  error: string | null
  estimate: string
  estimateInvalid: boolean
  kind: IssueKind
  labels: LabelPickerValue[]
  open: boolean
  parent: IssueComposerParent | null
  pending: boolean
  priority: IssuePriority
  teamId: string
  teams: IssueComposerTeam[]
  title: string
  onClose: () => void
  onCycleId: (value: string) => void
  onDescription: (value: string) => void
  onDueDate: (value: string) => void
  onEstimate: (value: string) => void
  onKind: (value: IssueKind) => void
  onLabels: (value: LabelPickerValue[]) => void
  onParent: (value: IssueComposerParent | null) => void
  onPriority: (value: IssuePriority) => void
  onSubmit: () => void
  onTeamId: (value: string) => void
  onTitle: (value: string) => void
}) {
  const { t } = useI18n()
  const today = todayIsoDate()
  const titleRef = useRef<HTMLInputElement | null>(null)
  const teamOptions: PickerChoice[] = props.teams.map((team) => ({
    icon: (
      <TeamGlyph
        team={{
          color: team.color ?? "",
          icon: team.icon ?? "",
          id: team.id,
        }}
      />
    ),
    label: `${team.key} · ${team.name}`,
    value: team.id,
  }))
  const kindOptions: PickerChoice[] = issueKinds.map((value) => ({
    label: t(kindKey(value)),
    value,
  }))
  const priorityOptions: PickerChoice[] = issuePriorities.map((value) => ({
    icon: <PriorityIcon priority={value} />,
    label: t(priorityKey(value)),
    muted: value === "none",
    value,
  }))
  // "Sem ciclo" first, then the team's open cycles. A requested cycle the
  // catalog has not named yet (still loading) keeps its id behind a generic
  // label, so the value holds until the rows arrive.
  const cycleOptions: PickerChoice[] = [
    { label: t("issue.noCycle"), muted: true, value: "" },
    ...(props.cycleId &&
    !props.cycles.some((cycle) => cycle.id === props.cycleId)
      ? [{ label: t("issue.cycle"), value: props.cycleId }]
      : []),
    ...props.cycles.map((cycle) => ({
      label: `${cycleLabel(cycle, t)} · ${t(cycleStateKey(cycleState(cycle, today)))}`,
      value: cycle.id,
    })),
  ]

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
    >
      <DialogContent
        className="flex max-h-[80vh] flex-col overflow-hidden sm:max-w-lg"
        initialFocus={titleRef}
        showCloseButton={false}
      >
        <form
          className="flex min-h-0 flex-1 flex-col"
          onKeyDown={(event) => {
            // Picker search lives in this form: Enter would create the issue.
            if (event.key !== "Enter") return
            const target = event.target
            if (
              target instanceof HTMLInputElement &&
              target.dataset.slot === "picker-search"
            ) {
              event.preventDefault()
            }
          }}
          onSubmit={(event) => {
            event.preventDefault()
            // DatePicker applies through its own form, and that submit bubbles
            // here. Creation stays on the composer button.
            const submitter = (event.nativeEvent as SubmitEvent).submitter
            if (submitter?.closest("[data-slot='popover-content']")) return
            props.onSubmit()
          }}
        >
          <DialogTitle className="mb-3 shrink-0">
            {t("composer.title")}
          </DialogTitle>
          {props.parent ? (
            <p
              className="mb-3 flex shrink-0 items-center gap-1 text-muted-foreground text-xs"
              data-testid="composer-parent"
            >
              <span className="truncate">
                {t("composer.subIssueOf", { key: props.parent.key })} ·{" "}
                {props.parent.title}
              </span>
              <Button
                aria-label={t("composer.removeParent")}
                size="icon-xs"
                type="button"
                variant="ghost"
                onClick={() => props.onParent(null)}
              >
                <XIcon />
              </Button>
            </p>
          ) : null}
          {/* The form is capped to the viewport (safe 80vh margin) and the
            fields scroll inside: the title and the actions stay in place. */}
          <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
            <FieldGroup>
              <Field data-invalid={props.error ? true : undefined}>
                <FieldLabel htmlFor="issue-title">
                  {t("composer.titleLabel")}
                </FieldLabel>
                <Input
                  id="issue-title"
                  placeholder={t("composer.titlePlaceholder")}
                  ref={titleRef}
                  value={props.title}
                  onChange={(event) => props.onTitle(event.currentTarget.value)}
                />
              </Field>
              <SimilarIssues
                testId="composer-similar-issues"
                text={props.title}
              />
              <Field>
                <FieldLabel htmlFor="issue-description">
                  {t("composer.description")}
                </FieldLabel>
                <Textarea
                  id="issue-description"
                  placeholder={t("composer.descriptionPlaceholder")}
                  value={props.description}
                  onChange={(event) =>
                    props.onDescription(event.currentTarget.value)
                  }
                />
              </Field>
            </FieldGroup>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="issue-team">
                  {t("composer.team")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("composer.team")}
                  variant="outline"
                  data-testid="composer-team"
                  id="issue-team"
                  mode="fixed"
                  options={teamOptions}
                  placeholder={t("composer.team")}
                  searchPlaceholder={t("picker.search")}
                  value={props.teamId}
                  onSelect={(value: string) => {
                    props.onTeamId(value)
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="issue-kind">
                  {t("composer.kind")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("composer.kind")}
                  variant="outline"
                  data-testid="composer-kind"
                  id="issue-kind"
                  mode="fixed"
                  options={kindOptions}
                  placeholder={t("composer.kind")}
                  value={props.kind}
                  onSelect={(value: string) => {
                    if (isIssueKind(value)) props.onKind(value)
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="issue-priority">
                  {t("composer.priority")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("composer.priority")}
                  variant="outline"
                  data-testid="composer-priority"
                  id="issue-priority"
                  mode="fixed"
                  options={priorityOptions}
                  placeholder={t("composer.priority")}
                  value={props.priority}
                  onSelect={(value: string) => {
                    if (isIssuePriority(value)) props.onPriority(value)
                    return true
                  }}
                />
              </Field>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="issue-due-date">
                  {t("composer.dueDate")}
                </FieldLabel>
                <DatePicker
                  aria-label={t("composer.dueDate")}
                  variant="outline"
                  fieldLabel={t("composer.dueDate")}
                  fieldTestId="issue-due-date-input"
                  id="issue-due-date"
                  mode="fixed"
                  placeholder={t("issue.noDueDate")}
                  value={props.dueDate || null}
                  onApply={(value: string | null) => {
                    props.onDueDate(value ?? "")
                    return true
                  }}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="issue-estimate">
                  {t("composer.estimate")}
                </FieldLabel>
                <Input
                  aria-invalid={props.estimateInvalid ? "true" : undefined}
                  id="issue-estimate"
                  inputMode="numeric"
                  max={issueEstimateMax}
                  min={0}
                  placeholder={t("issue.noEstimate")}
                  step={1}
                  type="number"
                  value={props.estimate}
                  onChange={(event) =>
                    props.onEstimate(event.currentTarget.value)
                  }
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="issue-labels">
                  {t("composer.labels")}
                </FieldLabel>
                <LabelPicker
                  data-testid="composer-labels"
                  id="issue-labels"
                  mode="fixed"
                  variant="outline"
                  value={props.labels}
                  onChange={(_ids: string[], next: LabelPickerValue[]) => {
                    props.onLabels(next)
                    return true
                  }}
                />
              </Field>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="issue-cycle">
                  {t("issue.cycle")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("shortcuts.cycle")}
                  variant="outline"
                  data-testid="composer-cycle"
                  icon={<CalendarIcon />}
                  id="issue-cycle"
                  mode="fixed"
                  options={cycleOptions}
                  placeholder={t("issue.noCycle")}
                  value={props.cycleId}
                  onSelect={(value: string) => {
                    props.onCycleId(value)
                    return true
                  }}
                />
              </Field>
            </div>
            {props.error ? (
              <p className="mt-2 text-destructive text-xs">{props.error}</p>
            ) : null}
          </div>
          <div className="mt-4 flex shrink-0 justify-end gap-2">
            <Button type="button" variant="ghost" onClick={props.onClose}>
              {t("composer.cancel")}
            </Button>
            <Button
              disabled={props.pending || !props.title.trim()}
              type="submit"
            >
              {t("composer.create")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
