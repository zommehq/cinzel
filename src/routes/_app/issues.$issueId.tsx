import {
  createFileRoute,
  getRouteApi,
  Link,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { useCallback, useEffect, useRef, useState } from "react"
import { AttachmentPanel } from "@/components/app/attachment-panel"
import { CollabDescription } from "@/components/app/collab-description"
import { IconButton, POPUP_OPEN_CLASS } from "@/components/app/icon-button"
import { IssueGithubPrPanel } from "@/components/app/issue-github-pr-panel"
import {
  AssigneePicker,
  CyclePicker,
  DueDatePicker,
  EstimatePicker,
  MilestonePicker,
  ParentPicker,
  PriorityPicker,
  ProjectPicker,
  pickerPriority,
  pickerStatus,
  RelationAdder,
  StatusPicker,
  TeamPicker,
} from "@/components/app/issue-property-pickers"
import { IssueWatchControls } from "@/components/app/issue-watch-toggle"
import { IssueLabelsPicker } from "@/components/app/label-picker"
import { LivePresence } from "@/components/app/live-presence"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { MentionEditor } from "@/components/app/mention-editor"
import { PageHeader, type PageHeaderCrumb } from "@/components/app/page-header"
import { StatusIcon } from "@/components/app/status-icon"
import {
  createLiveTextState,
  useLivePage,
} from "@/components/app/use-live-page"
import { Alert, AlertDescription } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Markdown, MentionMembersProvider } from "@/components/ui/markdown"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { loadCollabEnabled } from "@/lib/collab-config"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { activityKey, isRelationType, relationKey } from "@/lib/issue-fields"
import type { IssueSubscriptionView } from "@/lib/issue-subscription-fields"
import { issuePageRelevance } from "@/lib/live-relevance"
import { canAdministerWorkspace } from "@/lib/roles"
import { markWritten } from "@/lib/router-data-cache"
import { registerShortcuts, type ShortcutAction } from "@/lib/shortcuts"
import {
  isTeamColor,
  isTeamIcon,
  type TeamColor,
  type TeamIcon,
} from "@/lib/team-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import { isRecordNotFoundError } from "@/lib/workspace-redirect"
import type { IssueWatcher } from "@/server/commands/issue-subscription"
import {
  addCommentFn,
  archiveIssueFn,
  assignIssueFn,
  createIssueFn,
  deleteCommentFn,
  deleteIssueFn,
  editCommentFn,
  getIssueFn,
  getLiveCursorFn,
  listMembersFn,
  listMilestonesFn,
  listProjectsFn,
  locateRecordInOtherWorkspacesFn,
  removeIssueRelationFn,
  restoreIssueFn,
  unarchiveIssueFn,
  updateIssueContentFn,
} from "@/server/fns"
import {
  getIssueGithubPrFn,
  linkIssueGithubPrFn,
  removeIssueGithubPrFn,
} from "@/server/github-pr-fns"
import ArchiveIcon from "~icons/tabler/archive"
import EllipsisIcon from "~icons/tabler/dots"
import GitBranchIcon from "~icons/tabler/git-branch"
import LinkIcon from "~icons/tabler/link"
import RotateCcwIcon from "~icons/tabler/rotate"
import Trash2Icon from "~icons/tabler/trash"
import XIcon from "~icons/tabler/x"

const appRoute = getRouteApi("/_app")

/**
 * `issue.milestone_changed` stores ids in `from`/`to`, not names. Resolve a
 * name from the project's current milestones (or the issue's own milestone).
 * An id we cannot name is omitted so the feed never prints a raw id.
 */
function milestoneEnds(
  event: { payload: string; type: string },
  milestones: readonly { id: string; name: string }[],
  issue: { milestoneId: string | null; milestoneName: string | null },
  none: string,
): { from: string; to: string } | null {
  if (event.type !== "issue.milestone_changed") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(event.payload)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object") return null
  const record = parsed as { from?: unknown; to?: unknown }
  const fromId = typeof record.from === "string" ? record.from : ""
  const toId = typeof record.to === "string" ? record.to : ""
  const nameOf = (id: string) => {
    if (!id) return none
    const row = milestones.find((item) => item.id === id)
    if (row) return row.name
    if (issue.milestoneId === id && issue.milestoneName)
      return issue.milestoneName
    return null
  }
  const from = nameOf(fromId)
  const to = nameOf(toId)
  if (from === null || to === null) return null
  return { from, to }
}

export const Route = createFileRoute("/_app/issues/$issueId")({
  component: IssueDetailRoute,
  loader: async ({ params }) => {
    const { cursor: liveCursor } = await getLiveCursorFn()
    let detail: Awaited<ReturnType<typeof getIssueFn>>
    try {
      detail = await getIssueFn({ data: { issueId: params.issueId } })
    } catch (error) {
      // The issue may have moved with its team to another workspace
      // (DJA-640): look the id up in the user's other workspaces and
      // redirect to the new home. Any other outcome keeps today's error.
      const located = isRecordNotFoundError(error)
        ? await locateRecordInOtherWorkspacesFn({
            data: { id: params.issueId, recordType: "issue" },
          })
        : null
      if (located?.slug) {
        throw redirect({ href: `/${located.slug}/issues/${params.issueId}` })
      }
      throw error
    }
    const [members, projects, collabEnabled, githubPr] = await Promise.all([
      listMembersFn(),
      listProjectsFn(),
      loadCollabEnabled(),
      getIssueGithubPrFn({ data: { issueId: detail.issue.id } }),
    ])
    const milestones = detail.issue.projectId
      ? await listMilestonesFn({
          data: { projectId: detail.issue.projectId },
        })
      : []
    return {
      ...detail,
      members,
      milestones,
      projects,
      liveCursor,
      collabEnabled,
      githubPr,
    }
  },
  remountDeps: ({ params }) => params.issueId,
})

/**
 * The members feed the `@` list of the editors and the names of the mention
 * chips in the description and the comments.
 */
function IssueDetailRoute() {
  const data = Route.useLoaderData()
  return (
    <MentionMembersProvider members={data.members}>
      <IssueDetailPage />
    </MentionMembersProvider>
  )
}

function IssueDetailPage() {
  const data = Route.useLoaderData()
  const { presence, liveVersion } = useLivePage({
    scope: { type: "issue", id: data.issue.id },
    initialCursor: data.liveCursor,
    isRelevant: issuePageRelevance({
      issueId: data.issue.id,
      parentId: data.issue.parentId,
      childIds: data.issue.subIssues.map((row) => row.id),
      relatedIssueIds: data.issue.relations.map((row) => row.issue.id),
      projectId: data.issue.projectId,
      cycleId: data.issue.cycleId,
    }),
  })
  const titleInput = useRef<HTMLTextAreaElement>(null)
  const router = useRouter()
  const issueId = data.issue.id
  const reloadGithubPr = useCallback(
    () => getIssueGithubPrFn({ data: { issueId } }),
    [issueId],
  )
  const { t, formatDateTime } = useI18n()
  // Instants are formatted in the browser's zone only: the worker's zone
  // would differ and break hydration.
  const hydrated = useHydrated()
  const [body, setBody] = useState("")
  const [title, setTitle] = useState(data.issue.title)
  const [description, setDescription] = useState(data.issue.description)
  const [descriptionConflict, setDescriptionConflict] = useState(false)
  const [descriptionRemoteChanged, setDescriptionRemoteChanged] =
    useState(false)
  const [descriptionActionPending, setDescriptionActionPending] =
    useState(false)
  const [saving, setSaving] = useState(false)
  const [contentError, setContentError] = useState<string | null>(null)
  const [subIssueTitle, setSubIssueTitle] = useState("")
  const [subIssuePending, setSubIssuePending] = useState(false)
  const [subIssueError, setSubIssueError] = useState<string | null>(null)
  const [relationError, setRelationError] = useState<string | null>(null)
  const [linkNotice, setLinkNotice] = useState<string | null>(null)
  // Lower section tabs (comments first, default); the choice does not persist.
  const [lowerTab, setLowerTab] = useState<"comments" | "activity">("comments")

  // Trash/archive lifecycle. The server refuses every write on a trashed row,
  // so the read-only state is a fieldset, not a web of flags.
  const trashed = data.issue.deletedAt !== null
  const archived = data.issue.archivedAt !== null && !trashed
  const [trashing, setTrashing] = useState(false)
  const [trashPending, setTrashPending] = useState(false)
  const [trashError, setTrashError] = useState<string | null>(null)
  const [restorePending, setRestorePending] = useState(false)
  const [archivePending, setArchivePending] = useState(false)
  const [unarchivePending, setUnarchivePending] = useState(false)

  async function moveToTrash() {
    setTrashPending(true)
    setTrashError(null)
    try {
      await deleteIssueFn({ data: { issueId: data.issue.id } })
      // The list came back from a cached fresh match; drop the state so it
      // reloads without the trashed issue.
      markWritten(router)
      await router.navigate({ to: "/issues" })
    } catch (cause) {
      setTrashError(translateError(cause, t))
    } finally {
      setTrashPending(false)
      setTrashing(false)
    }
  }

  async function restoreIssue() {
    setRestorePending(true)
    setTrashError(null)
    try {
      await restoreIssueFn({ data: { issueId: data.issue.id } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      setTrashError(translateError(cause, t))
    } finally {
      setRestorePending(false)
    }
  }

  async function archiveIssue() {
    setArchivePending(true)
    setTrashError(null)
    try {
      await archiveIssueFn({ data: { issueId: data.issue.id } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      setTrashError(translateError(cause, t))
    } finally {
      setArchivePending(false)
    }
  }

  async function unarchiveIssue() {
    setUnarchivePending(true)
    setTrashError(null)
    try {
      await unarchiveIssueFn({ data: { issueId: data.issue.id } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      setTrashError(translateError(cause, t))
    } finally {
      setUnarchivePending(false)
    }
  }

  // State is seeded at creation so SSR already renders the persisted text.
  // Realignment is per field and only when that field's server value actually
  // moved: a title save reloads the whole loader, and blindly re-seeding both
  // fields wiped a description the user was still typing.
  const titleState = useRef(createLiveTextState(data.issue.title))
  const serverDescription = useRef(data.issue.description)
  const descriptionBaseHash = useRef(data.issue.descriptionHash)
  const freshDescription = useRef<{
    description: string
    hash: string | null
    staleDescription: string
    staleHash: string
  } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const loadedTitle = data.issue.title
  const loadedDescription = data.issue.description
  const loadedDescriptionHash = data.issue.descriptionHash
  useEffect(() => {
    const remoteTitle = titleState.current.receive(
      loadedTitle,
      document.activeElement === titleInput.current,
    )
    if (remoteTitle !== undefined) setTitle(remoteTitle)
    const fresh = freshDescription.current
    if (fresh) {
      if (
        loadedDescription === fresh.description &&
        (fresh.hash === null || loadedDescriptionHash === fresh.hash)
      ) {
        freshDescription.current = null
      } else if (
        loadedDescription === fresh.staleDescription &&
        loadedDescriptionHash === fresh.staleHash
      ) {
        return
      } else {
        freshDescription.current = null
      }
    }
    if (
      loadedDescription === serverDescription.current &&
      loadedDescriptionHash === descriptionBaseHash.current
    ) {
      return
    }
    const draftDirty = description.trim() !== serverDescription.current
    if (draftDirty) {
      setDescriptionRemoteChanged(true)
      return
    }
    serverDescription.current = loadedDescription
    descriptionBaseHash.current = loadedDescriptionHash
    setDescription(loadedDescription)
    setDescriptionRemoteChanged(false)
    setDescriptionConflict(false)
  }, [description, loadedDescription, loadedDescriptionHash, loadedTitle])

  // The open issue's actions for the shortcut registry and `⌘K`: each key
  // opens the matching picker in the properties sidebar (the popover then
  // owns the keys: arrows and Enter pick, Escape closes), except "assign to
  // me", which writes straight away. `C` is the shell's "create issue", so
  // the cycle picker takes `Shift+C`.
  const { shell } = appRoute.useRouteContext()
  const latest = useRef({ data, router, shell, trashed })
  latest.current = { data, router, shell, trashed }
  useEffect(() => {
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
      id,
      keys,
      labelKey,
      run: openPicker(testId),
      scope: "issue",
    })
    return registerShortcuts([
      picker("issue-status", "s", "shortcuts.status", "picker-status"),
      picker("issue-priority", "p", "shortcuts.priority", "picker-priority"),
      picker("issue-assignee", "a", "shortcuts.assignee", "picker-assignee"),
      {
        enabled: () => {
          const current = latest.current
          return (
            current.shell.authenticated &&
            !current.shell.needsWorkspace &&
            // The shortcut writes straight away: on a trashed page it must
            // not fire (the server refusal is the fallback, not the design).
            !current.trashed &&
            current.data.issue.assigneeUserId !== current.shell.user.id
          )
        },
        id: "issue-assign-me",
        keys: "i",
        labelKey: "shortcuts.assignMe",
        run: () => {
          const current = latest.current
          if (!current.shell.authenticated || current.shell.needsWorkspace) {
            return
          }
          void assignIssueFn({
            data: {
              assigneeUserId: current.shell.user.id,
              issueId: current.data.issue.id,
            },
          }).then(() => current.router.invalidate({ sync: true }))
        },
        scope: "issue",
      },
      picker("issue-labels", "l", "shortcuts.labels", "picker-labels"),
      picker("issue-project", "shift+p", "shortcuts.project", "picker-project"),
      picker("issue-cycle", "shift+c", "shortcuts.cycle", "picker-cycle"),
    ])
  }, [])

  async function saveContent(next: { description?: string; title?: string }) {
    setSaving(true)
    setContentError(null)
    try {
      await updateIssueContentFn({
        data: {
          issueId: data.issue.id,
          ...next,
          ...(next.description !== undefined
            ? { expectedDescriptionHash: descriptionBaseHash.current }
            : {}),
        },
      })
      if (!mounted.current) return
      if (next.description !== undefined) {
        serverDescription.current = next.description.trim()
        freshDescription.current = {
          description: next.description.trim(),
          hash: null,
          staleDescription: loadedDescription,
          staleHash: loadedDescriptionHash,
        }
        setDescriptionConflict(false)
        setDescriptionRemoteChanged(false)
      }
      await router.invalidate({ sync: true })
      if (!mounted.current) return
    } catch (error) {
      if (!mounted.current) return
      if (
        error instanceof Error &&
        error.message === "errors.common.staleContent"
      ) {
        setDescriptionConflict(true)
      }
      setContentError(translateError(error, t))
    } finally {
      if (mounted.current) setSaving(false)
    }
  }

  async function reloadDescription() {
    if (saving || descriptionActionPending) return
    setDescriptionActionPending(true)
    try {
      const latest = await getIssueFn({ data: { issueId: data.issue.id } })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.issue.description,
        hash: latest.issue.descriptionHash,
        staleDescription: loadedDescription,
        staleHash: loadedDescriptionHash,
      }
      serverDescription.current = latest.issue.description
      descriptionBaseHash.current = latest.issue.descriptionHash
      setDescription(latest.issue.description)
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      setContentError(null)
    } catch (error) {
      if (!mounted.current) return
      setContentError(translateError(error, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  async function saveDescriptionAnyway() {
    if (saving || descriptionActionPending) return
    setDescriptionActionPending(true)
    const draft = description
    try {
      const latest = await getIssueFn({ data: { issueId: data.issue.id } })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.issue.description,
        hash: latest.issue.descriptionHash,
        staleDescription: loadedDescription,
        staleHash: loadedDescriptionHash,
      }
      serverDescription.current = latest.issue.description
      descriptionBaseHash.current = latest.issue.descriptionHash
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      if (!mounted.current) return
      await saveContent({ description: draft })
    } catch (error) {
      if (!mounted.current) return
      setContentError(translateError(error, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  async function submitComment() {
    try {
      await addCommentFn({ data: { body, issueId: data.issue.id } })
      setBody("")
      await router.invalidate({ sync: true })
    } catch (error) {
      setContentError(translateError(error, t))
    }
  }

  async function createSubIssue(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = subIssueTitle.trim()
    if (!trimmed) return
    setSubIssuePending(true)
    setSubIssueError(null)
    try {
      await createIssueFn({
        data: {
          parentId: data.issue.id,
          teamId: data.issue.teamId,
          title: trimmed,
        },
      })
      setSubIssueTitle("")
      await router.invalidate({ sync: true })
    } catch (error) {
      setSubIssueError(translateError(error, t))
    } finally {
      setSubIssuePending(false)
    }
  }

  async function removeRelation(relationId: string) {
    setRelationError(null)
    try {
      await removeIssueRelationFn({ data: { relationId } })
      await router.invalidate({ sync: true })
    } catch (error) {
      setRelationError(translateError(error, t))
    }
  }

  const activity = data.activity.filter(
    (event) => event.type !== "issue.commented",
  )
  // The server trims; the editor's Markdown can end in blank lines (an empty
  // trailing paragraph), so compare trimmed or the save never clears dirty.
  const descriptionDirty = description.trim() !== serverDescription.current
  const subIssueIds = data.issue.subIssues.map((row) => row.id)
  const relatedIds = data.issue.relations.map((row) => row.issue.id)
  const relationLabel = (type: string, direction: "incoming" | "outgoing") =>
    isRelationType(type) ? t(relationKey(type, direction)) : type

  // The server masks the project's name while the project is in the
  // trash (null) but keeps the link: that pair, not the paginated list,
  // is the signal. A missing project keeps the "Sem projeto" reading.
  const projectInTrash =
    data.issue.projectId !== null && data.issue.projectName === null
  /**
   * Project name for the header crumb; null when the issue has no project.
   * The mask precedes any stale list row: a trashed project reads as the
   * trash label and the crumb keeps linking to the real project id.
   */
  const projectLabel: string | null = (() => {
    const issue = data.issue
    if (!issue.projectId) return null
    if (projectInTrash) return t("issue.projectInTrash")
    const listed = data.projects.find((row) => row.id === issue.projectId)
    return listed?.name || issue.projectName || t("issue.project")
  })()
  /** The signed-in user id, or "" without a workspace session. */
  const shellUser =
    shell.authenticated && !shell.needsWorkspace ? shell.user.id : ""
  /** Owner/admin: the only non-author who may delete a comment. */
  const canManageWorkspace =
    shell.authenticated && !shell.needsWorkspace
      ? canAdministerWorkspace(shell.role)
      : false
  /** The team picker's options; empty without a workspace session. */
  const teamOptions =
    shell.authenticated && !shell.needsWorkspace
      ? shell.teams.map((row) => ({ id: row.id, key: row.key, name: row.name }))
      : []
  /** Team mark for the crumb used when the issue is not in a project. */
  const headerTeam = ((): IssueHeaderTeam | null => {
    if (projectLabel) return null
    if (!shell.authenticated || shell.needsWorkspace) return null
    const team = shell.teams.find((row) => row.id === data.issue.teamId)
    if (!team) return null
    return {
      color: isTeamColor(team.color) ? team.color : undefined,
      icon: isTeamIcon(team.icon) ? team.icon : undefined,
      name: team.name,
    }
  })()

  function focusSubIssueField() {
    document
      .querySelector<HTMLElement>("[data-testid=sub-issue-title]")
      ?.focus()
  }

  async function copyIssueLink() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setLinkNotice(t("issue.linkCopied"))
    } catch {
      setLinkNotice(t("issue.linkCopyFailed"))
    }
  }

  const normalDescription = (
    <>
      <div className="mt-3">
        <MentionEditor
          aria-label={t("issue.description")}
          // A contenteditable ignores the trashed page's <fieldset disabled>.
          disabled={
            trashed ||
            (data.collabEnabled && archived) ||
            saving ||
            descriptionActionPending
          }
          id="issue-detail-description"
          onChange={setDescription}
          placeholder={t("issue.descriptionPlaceholder")}
          testId="issue-description"
          value={description}
          variant="document"
        />
      </div>
      {descriptionDirty ? (
        <div className="mt-2 flex gap-2">
          <Button
            disabled={saving || descriptionActionPending}
            onClick={() => void saveContent({ description })}
            size="sm"
            type="button"
          >
            {t("issue.saveDescription")}
          </Button>
          <Button
            disabled={saving || descriptionActionPending}
            onClick={() => {
              setDescription(data.issue.description)
              serverDescription.current = data.issue.description
              descriptionBaseHash.current = data.issue.descriptionHash
              freshDescription.current = null
              setDescriptionRemoteChanged(false)
              setDescriptionConflict(false)
              setContentError(null)
            }}
            size="sm"
            type="button"
            variant="outline"
          >
            {t("issue.cancel")}
          </Button>
        </div>
      ) : null}
      {descriptionRemoteChanged || descriptionConflict ? (
        <Alert className="mt-2">
          <AlertDescription>
            {descriptionConflict
              ? t("common.descriptionConflict")
              : t("common.descriptionChangedWhileEditing")}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                disabled={saving || descriptionActionPending}
                size="sm"
                type="button"
                variant="outline"
                onClick={() => void reloadDescription()}
              >
                {t("common.reloadDescription")}
              </Button>
              {descriptionConflict ? (
                <Button
                  disabled={saving || descriptionActionPending}
                  size="sm"
                  type="button"
                  onClick={() => void saveDescriptionAnyway()}
                >
                  {t("common.saveDescriptionAnyway")}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  )

  return (
    <div className="flex min-h-full flex-col">
      <IssueDetailHeader
        presence={<LivePresence users={presence} />}
        archivePending={archivePending}
        archived={archived}
        issueId={data.issue.id}
        issueKey={data.issue.key}
        linkNotice={linkNotice}
        onAddSubIssue={focusSubIssueField}
        onArchive={() => void archiveIssue()}
        onCopyLink={() => void copyIssueLink()}
        onTrash={() => setTrashing(true)}
        onUnarchive={() => void unarchiveIssue()}
        projectId={data.issue.projectId}
        projectName={projectLabel}
        subscription={data.subscription}
        team={headerTeam}
        trashPending={trashPending}
        trashed={trashed}
        watchers={data.watchers}
      />
      {trashed ? (
        <div
          className="border-border border-b bg-muted/20 px-4 py-3 md:px-6"
          data-testid="issue-trash-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs/relaxed">{t("issues.trashedBanner")}</p>
            <Button
              data-testid="issue-restore"
              disabled={restorePending}
              onClick={() => void restoreIssue()}
              size="sm"
              type="button"
            >
              {restorePending ? t("issues.restoring") : t("issues.restore")}
            </Button>
          </div>
        </div>
      ) : null}
      {archived ? (
        <div
          className="border-border border-b bg-muted/20 px-4 py-3 md:px-6"
          data-testid="issue-archived-banner"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs/relaxed">{t("issues.archivedBanner")}</p>
            <Button
              data-testid="issue-unarchive-banner"
              disabled={unarchivePending}
              onClick={() => void unarchiveIssue()}
              size="sm"
              type="button"
            >
              {t("issues.unarchive")}
            </Button>
          </div>
        </div>
      ) : null}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !trashPending) setTrashing(false)
        }}
        open={trashing}
      >
        <AlertDialogContent data-testid="issue-trash-panel">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("issues.moveToTrashConfirm", { key: data.issue.key })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("issues.moveToTrashConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={trashPending}>
              {t("composer.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="issue-trash-confirm"
              disabled={trashPending}
              onClick={() => void moveToTrash()}
              type="button"
              variant="destructive"
            >
              {t("issues.moveToTrash")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {trashError ? (
        <p className="px-3 py-2 text-destructive text-xs/relaxed" role="alert">
          {trashError}
        </p>
      ) : null}
      <fieldset
        className="m-0 flex min-w-0 flex-1 flex-col border-0 p-0 lg:flex-row"
        disabled={trashed}
      >
        <aside className="border-border border-b p-4 lg:order-last lg:w-[320px] lg:shrink-0 lg:border-b-0 lg:border-l">
          <h2 className="mb-3 font-medium text-sm">{t("issue.properties")}</h2>
          <dl
            className="flex flex-col gap-1 text-xs/relaxed"
            data-testid="issue-properties"
          >
            <PropertyRow label={t("issue.status")}>
              <StatusPicker
                align="end"
                issueId={data.issue.id}
                value={pickerStatus(data.issue.status)}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.priority")}>
              <PriorityPicker
                align="end"
                issueId={data.issue.id}
                value={pickerPriority(data.issue.priority)}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.assignee")}>
              <AssigneePicker
                align="end"
                issueId={data.issue.id}
                members={data.members}
                value={data.issue.assigneeUserId}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.team")}>
              <TeamPicker
                align="end"
                issueId={data.issue.id}
                teams={teamOptions}
                value={data.issue.teamId}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.project")}>
              <ProjectPicker
                align="end"
                // Mask first: a trashed project reads as the trash label on
                // the trigger and stays the marked, changeable option;
                // its stale row (if any) leaves the default options.
                currentName={
                  projectInTrash
                    ? t("issue.projectInTrash")
                    : data.issue.projectName
                }
                issueId={data.issue.id}
                projects={
                  projectInTrash
                    ? data.projects.filter(
                        (row) => row.id !== data.issue.projectId,
                      )
                    : data.projects
                }
                value={data.issue.projectId}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.milestone")}>
              <MilestonePicker
                align="end"
                disabled={!data.issue.projectId}
                issueId={data.issue.id}
                milestones={data.milestones}
                value={data.issue.milestoneId}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.cycle")}>
              <CyclePicker
                align="end"
                issueId={data.issue.id}
                teamId={data.issue.teamId}
                value={data.issue.cycle}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.labels")}>
              <IssueLabelsPicker
                align="end"
                issueId={data.issue.id}
                value={data.issue.labels}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.dueDate")}>
              <DueDatePicker
                align="end"
                issueId={data.issue.id}
                value={data.issue.dueDate}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.estimate")}>
              <EstimatePicker
                align="end"
                issueId={data.issue.id}
                value={data.issue.estimate}
              />
            </PropertyRow>
            <PropertyRow label={t("issue.parent")}>
              <ParentPicker
                align="end"
                issueId={data.issue.id}
                subIssueIds={subIssueIds}
                value={data.issue.parent}
              />
            </PropertyRow>
          </dl>
          <IssueGithubPrPanel
            key={`${data.issue.workspaceId}:${issueId}`}
            initialState={data.githubPr}
            linkPr={async (url) => {
              const link = await linkIssueGithubPrFn({ data: { issueId, url } })
              void router.invalidate()
              return link
            }}
            readOnly={trashed}
            reload={reloadGithubPr}
            unlinkPr={async (linkId) => {
              await removeIssueGithubPrFn({ data: { issueId, linkId } })
              void router.invalidate()
              return null
            }}
          />
        </aside>
        <div className="min-w-0 flex-1 p-4">
          {data.issue.parent ? (
            <p className="text-muted-foreground text-xs/relaxed">
              <Link
                className="hover:text-foreground"
                data-testid="parent-breadcrumb"
                params={{ issueId: data.issue.parent.id }}
                title={data.issue.parent.title}
                to="/issues/$issueId"
              >
                {data.issue.parent.key}
              </Link>
            </p>
          ) : null}
          <Textarea
            aria-label={t("issue.titleAria")}
            className="mt-2 min-h-0 rounded-md border border-transparent bg-transparent px-1 py-0.5 font-semibold text-lg leading-snug tracking-tight hover:border-border focus:border-border md:text-lg"
            ref={titleInput}
            id="issue-detail-title"
            name="title"
            onBlur={() => {
              const change = titleState.current.blur()
              setTitle(change.value)
              const value = change.value.trim()
              if (!value) {
                titleState.current.reset(data.issue.title)
                setTitle(data.issue.title)
                setContentError(t("errors.issue.titleRequired"))
                return
              }
              if (change.save !== undefined) {
                titleState.current.edit(value)
                setTitle(value)
                void saveContent({ title: value })
              }
            }}
            onChange={(event) => {
              titleState.current.edit(event.currentTarget.value)
              setTitle(event.currentTarget.value)
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                event.currentTarget.blur()
              }
              if (event.key === "Escape") {
                titleState.current.reset(data.issue.title)
                setTitle(data.issue.title)
              }
            }}
            rows={1}
            value={title}
          />
          {data.collabEnabled &&
          !trashed &&
          shell.authenticated &&
          !shell.needsWorkspace ? (
            <CollabDescription
              fallback={normalDescription}
              issueId={data.issue.id}
              readonly={archived}
              user={shell.user}
              value={description}
              onChange={setDescription}
            />
          ) : (
            normalDescription
          )}
          {contentError ? (
            <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
              {contentError}
            </p>
          ) : null}
          <section className="mt-8" data-testid="sub-issues">
            <div className="mb-2 flex items-center gap-2 text-xs/relaxed">
              <h2 className="font-medium text-sm">{t("issue.subIssues")}</h2>
              <span
                className="text-muted-foreground"
                data-testid="sub-issues-progress"
                hidden={data.issue.subIssueCount === 0}
              >
                {data.issue.subIssueDoneCount}/{data.issue.subIssueCount}
              </span>
            </div>
            {data.issue.subIssues.length > 0 ? (
              <ul className="divide-y divide-border border-border border-y">
                {data.issue.subIssues.map((row) => (
                  <li
                    className="flex h-10 items-center gap-2 text-xs/relaxed"
                    data-testid="sub-issue-row"
                    key={row.id}
                  >
                    <StatusIcon status={pickerStatus(row.status)} />
                    <span className="w-14 shrink-0 text-muted-foreground">
                      {row.key}
                    </span>
                    <Link
                      className={cn(
                        "min-w-0 flex-1 truncate text-xs/relaxed text-foreground",
                        row.status === "done" || row.status === "canceled"
                          ? "text-muted-foreground"
                          : undefined,
                      )}
                      params={{ issueId: row.id }}
                      to="/issues/$issueId"
                    >
                      {row.title}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-xs/relaxed">
                {t("issue.noSubIssues")}
              </p>
            )}
            <form
              className="mt-2 flex items-center gap-2"
              onSubmit={(event) => void createSubIssue(event)}
            >
              <Input
                aria-label={t("issue.addSubIssue")}
                className="min-w-0 flex-1"
                data-testid="sub-issue-title"
                name="subIssueTitle"
                onChange={(event) =>
                  setSubIssueTitle(event.currentTarget.value)
                }
                placeholder={t("issue.subIssuePlaceholder")}
                value={subIssueTitle}
              />
              <Button
                disabled={subIssuePending || !subIssueTitle.trim()}
                size="default"
                type="submit"
                variant="secondary"
              >
                {t("issue.createSubIssue")}
              </Button>
            </form>
            {subIssueError ? (
              <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
                {subIssueError}
              </p>
            ) : null}
          </section>
          <section className="mt-8" data-testid="relations">
            <div className="mb-2 flex items-center justify-between gap-2 text-xs/relaxed">
              <h2 className="font-medium text-sm">{t("issue.relations")}</h2>
              <RelationAdder
                align="end"
                exclude={relatedIds}
                issueId={data.issue.id}
              />
            </div>
            {data.issue.relations.length > 0 ? (
              <ul className="divide-y divide-border border-border border-y">
                {data.issue.relations.map((row) => (
                  <li
                    className="flex h-10 items-center gap-2 text-xs/relaxed"
                    data-direction={row.direction}
                    data-testid="relation-row"
                    data-type={row.type}
                    key={row.id}
                  >
                    <span className="w-24 shrink-0 text-muted-foreground">
                      {relationLabel(row.type, row.direction)}
                    </span>
                    <StatusIcon status={pickerStatus(row.issue.status)} />
                    <span className="shrink-0 text-muted-foreground">
                      {row.issue.key}
                    </span>
                    <Link
                      className="min-w-0 flex-1 truncate text-xs/relaxed text-foreground"
                      params={{ issueId: row.issue.id }}
                      to="/issues/$issueId"
                    >
                      {row.issue.title}
                    </Link>
                    <Button
                      aria-label={t("issue.removeRelation")}
                      onClick={() => void removeRelation(row.id)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <XIcon />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground text-xs/relaxed">
                {t("issue.noRelations")}
              </p>
            )}
            {relationError ? (
              <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
                {relationError}
              </p>
            ) : null}
          </section>
          {!trashed ? (
            <AttachmentPanel
              liveVersion={liveVersion}
              target={{ id: data.issue.id, type: "issue" }}
              workspaceId={data.issue.workspaceId}
            />
          ) : null}
          <section className="mt-8">
            <Tabs
              className="mb-3"
              onValueChange={(value) => {
                if (value !== "comments" && value !== "activity") return
                setLowerTab(value)
              }}
              value={lowerTab}
            >
              <TabsList aria-label={t("issue.lowerTabs")}>
                <TabsTrigger data-testid="issue-tab-comments" value="comments">
                  {t("issue.comments")}
                  <span className="tabular-nums">{data.comments.length}</span>
                </TabsTrigger>
                <TabsTrigger data-testid="issue-tab-activity" value="activity">
                  {t("issue.activity")}
                  <span className="tabular-nums">{activity.length}</span>
                </TabsTrigger>
              </TabsList>
            </Tabs>
            {lowerTab === "activity" ? (
              <ul className="flex flex-col gap-2">
                {activity.map((event) => {
                  const runId = activityRunId(event.payload)
                  const ends = milestoneEnds(
                    event,
                    data.milestones,
                    data.issue,
                    t("issue.noMilestone"),
                  )
                  return (
                    <li
                      className="text-muted-foreground text-xs/relaxed"
                      key={event.id}
                    >
                      <span className="text-foreground">
                        {event.actorName ?? t("inbox.someone")}
                      </span>
                      <AgentBadge member={{ kind: event.actorUserKind }} />
                      {` ${t(activityKey(event.type))}`}
                      {ends ? (
                        <span>{` · ${t("activity.milestoneFromTo", ends)}`}</span>
                      ) : null}
                      {runId ? (
                        <>
                          {" · "}
                          <Link
                            className="rounded-sm text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30"
                            params={{ runId }}
                            to="/assistant/runs/$runId"
                          >
                            {t("activity.viewRun")}
                          </Link>
                        </>
                      ) : null}
                      {hydrated ? (
                        <span>
                          {` · ${formatDateTime(new Date(event.createdAt))}`}
                        </span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            ) : (
              <>
                <ul className="mt-2 flex flex-col gap-2">
                  {data.comments.map((comment) => (
                    <CommentCard
                      authorKind={comment.authorKind}
                      authorImage={comment.authorImage}
                      authorName={comment.authorName}
                      body={comment.body}
                      canDelete={
                        comment.authorUserId === shellUser || canManageWorkspace
                      }
                      createdAt={comment.createdAt}
                      deleted={comment.deletedAt !== null}
                      id={comment.id}
                      isAuthor={comment.authorUserId === shellUser}
                      key={comment.id}
                      onWritten={() => void router.invalidate({ sync: true })}
                      updatedAt={comment.updatedAt}
                    />
                  ))}
                </ul>
                <form
                  className="mt-3"
                  onSubmit={async (event) => {
                    event.preventDefault()
                    await submitComment()
                  }}
                >
                  <MentionEditor
                    aria-label={t("issue.commentPlaceholder")}
                    className="rounded-md border border-border p-2"
                    disabled={trashed}
                    id="issue-detail-comment"
                    onChange={setBody}
                    onSave={() => void submitComment()}
                    placeholder={t("issue.commentPlaceholder")}
                    value={body}
                    variant="compact"
                  />
                  <Button
                    className="mt-2"
                    disabled={!body.trim()}
                    type="submit"
                  >
                    {t("issue.comment")}
                  </Button>
                </form>
              </>
            )}
          </section>
        </div>
      </fieldset>
    </div>
  )
}

interface IssueHeaderTeam {
  color?: TeamColor
  icon?: TeamIcon
  name: string
}

/**
 * Issue detail bar (VP-067/068): project › key, or team › Issues › key when
 * the issue has no project. The project crumb is the only link to the
 * project, with a 16px folder in `leading`, so the heading names it once.
 * The action row is the issue's menu: archive/unarchive and the move to
 * trash (a live issue), beside the copy-link and sub-issue icons.
 */
function IssueDetailHeader({
  archivePending,
  archived,
  issueId,
  issueKey,
  linkNotice,
  onAddSubIssue,
  onArchive,
  onCopyLink,
  onTrash,
  onUnarchive,
  projectId,
  projectName,
  subscription,
  team,
  trashPending,
  trashed,
  watchers,
  presence,
}: {
  presence: React.ReactNode
  archived: boolean
  archivePending: boolean
  issueId: string
  issueKey: string
  linkNotice: string | null
  projectId: string | null
  projectName: string | null
  subscription: IssueSubscriptionView
  team: IssueHeaderTeam | null
  trashPending: boolean
  trashed: boolean
  watchers: IssueWatcher[]
  onArchive: () => void
  onAddSubIssue: () => void
  onCopyLink: () => void
  onTrash: () => void
  onUnarchive: () => void
}) {
  const { t } = useI18n()
  const project =
    projectId && projectName ? { id: projectId, name: projectName } : null
  const crumbs = ((): PageHeaderCrumb[] => {
    if (project) {
      return [
        {
          href: "/projects/$projectId",
          label: project.name,
          leading: "folder",
          params: { projectId: project.id },
        },
        { label: issueKey },
      ]
    }
    if (!team) return [{ label: t("issue.breadcrumb") }, { label: issueKey }]
    return [
      { color: team.color, icon: team.icon, label: team.name },
      { label: t("issue.breadcrumb") },
      { label: issueKey },
    ]
  })()
  return (
    <PageHeader
      presence={presence}
      favorite={{ kind: "issue", targetId: issueId }}
      assistantContext={`issue:${issueId}`}
      assistantTriggerTestId="issue-ask-ai"
      actions={
        <>
          {trashed ? null : (
            <IssueWatchControls
              issueId={issueId}
              subscription={subscription}
              watchers={watchers}
            />
          )}
          <IconButton
            data-testid="issue-copy-link"
            label={t("issue.copyLink")}
            onClick={() => onCopyLink()}
            side="bottom"
          >
            <LinkIcon />
          </IconButton>
          {trashed ? null : (
            <IconButton
              data-testid="issue-add-subissue"
              label={t("issue.addSubIssue")}
              onClick={() => onAddSubIssue()}
              side="bottom"
            >
              <GitBranchIcon />
            </IconButton>
          )}
          {linkNotice ? (
            <p className="sr-only" role="status">
              {linkNotice}
            </p>
          ) : null}
        </>
      }
      crumbs={crumbs}
      trailingActions={
        <>
          {!trashed && !archived ? (
            <IconButton
              data-testid="issue-archive"
              disabled={archivePending || trashPending}
              label={t("issues.archive")}
              onClick={onArchive}
              side="bottom"
            >
              <ArchiveIcon />
            </IconButton>
          ) : null}
          {!trashed && archived ? (
            <IconButton
              data-testid="issue-unarchive"
              disabled={archivePending || trashPending}
              label={t("issues.unarchive")}
              onClick={onUnarchive}
              side="bottom"
            >
              <RotateCcwIcon />
            </IconButton>
          ) : null}
          {trashed ? null : (
            <IconButton
              data-testid="issue-trash-start"
              disabled={archivePending || trashPending}
              label={t("issues.moveToTrash")}
              onClick={onTrash}
              side="bottom"
            >
              <Trash2Icon />
            </IconButton>
          )}
        </>
      }
    />
  )
}

function activityRunId(payload: string): string | null {
  let value: unknown
  try {
    value = JSON.parse(payload)
  } catch {
    return null
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null
  }
  return "runId" in value && typeof value.runId === "string"
    ? value.runId
    : null
}

/** Label column plus the picker; `dt`/`dd` keep the sidebar a definition list. */
function PropertyRow({
  children,
  label,
}: {
  children: React.ReactNode
  label: string
}) {
  return (
    <div className="grid grid-cols-[104px_minmax(0,1fr)] items-center gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

/**
 * One comment in the thread. The author sees «Editar» + «Excluir»;
 * owner/admin also see «Excluir» on others' comments. A deleted comment is
 * a muted placeholder with no actions, and an edited one tags the time with
 * «(editado)». Edit is inline (rich editor, Esc cancels) and delete asks
 * first; both refresh the page data through `onWritten`, the same way adding
 * does.
 */
function CommentCard({
  authorImage,
  authorKind,
  authorName,
  body,
  canDelete,
  createdAt,
  deleted,
  id,
  isAuthor,
  onWritten,
  updatedAt,
}: {
  authorImage?: string | null
  authorKind?: string
  authorName: string
  body: string
  canDelete: boolean
  createdAt: Date
  deleted: boolean
  id: string
  isAuthor: boolean
  onWritten: () => void
  updatedAt: Date | null
}) {
  const { formatDateTime, t } = useI18n()
  // The instant renders only after hydration (worker zone ≠ browser zone).
  const hydrated = useHydrated()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(body)
  const [confirming, setConfirming] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const showMenu = !deleted && (isAuthor || canDelete)

  function startEdit() {
    setConfirming(false)
    setError(null)
    setDraft(body)
    setEditing(true)
  }

  function cancelEdit() {
    setEditing(false)
    setDraft(body)
    setError(null)
  }

  async function saveEdit() {
    const next = draft.trim()
    if (!next) {
      setError(t("errors.comment.empty"))
      return
    }
    setPending(true)
    setError(null)
    try {
      await editCommentFn({ data: { body: next, commentId: id } })
      setEditing(false)
      // Any successful return refreshes the thread — including the no-op
      // (edited:false), which means a concurrent write won the claim and the
      // props (body/deleted) are stale.
      onWritten()
    } catch (err) {
      setError(translateError(err, t))
    } finally {
      setPending(false)
    }
  }

  async function removeComment() {
    setPending(true)
    setError(null)
    try {
      await deleteCommentFn({ data: { commentId: id } })
      setConfirming(false)
      // Any successful return refreshes the thread — including the no-op
      // (deleted:false), which means a concurrent delete won the claim and
      // the comment must stop showing its text and actions.
      onWritten()
    } catch (err) {
      setError(translateError(err, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <li data-testid={`comment-row-${id}`}>
      <Card size="sm">
        <CardHeader className="flex items-center gap-2">
          <MemberAvatar
            member={{ image: authorImage, kind: authorKind, name: authorName }}
            size="xs"
          />
          <p className="text-muted-foreground text-xs">{authorName}</p>
          <AgentBadge member={{ kind: authorKind }} />
          {hydrated ? (
            <span className="text-muted-foreground text-xs">
              {formatDateTime(new Date(createdAt))}
            </span>
          ) : null}
          {!deleted && updatedAt !== null ? (
            <span className="text-muted-foreground text-xs">
              {t("issue.commentEdited")}
            </span>
          ) : null}
          {showMenu ? (
            <div className="ml-auto">
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={t("issue.commentActions")}
                  render={
                    <Button
                      className={cn("text-muted-foreground", POPUP_OPEN_CLASS)}
                      size="icon-sm"
                      variant="ghost"
                    />
                  }
                >
                  <EllipsisIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-36">
                  <DropdownMenuGroup>
                    {isAuthor ? (
                      <DropdownMenuItem onClick={startEdit}>
                        {t("issue.editComment")}
                      </DropdownMenuItem>
                    ) : null}
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        setConfirming(true)
                        setError(null)
                      }}
                    >
                      {t("issue.deleteComment")}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {editing ? (
            <div data-testid={`comment-edit-form-${id}`}>
              <MentionEditor
                aria-label={t("issue.editComment")}
                className="rounded-md border border-border p-2"
                onCancel={cancelEdit}
                onChange={setDraft}
                placeholder={t("issue.editComment")}
                testId={`comment-edit-text-${id}`}
                value={draft}
                variant="compact"
              />
              <div className="mt-2 flex gap-2">
                <Button
                  disabled={pending}
                  onClick={() => void saveEdit()}
                  size="sm"
                  type="button"
                >
                  {t("issue.saveComment")}
                </Button>
                <Button
                  disabled={pending}
                  onClick={cancelEdit}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("issue.cancel")}
                </Button>
              </div>
            </div>
          ) : null}
          {error && !confirming ? (
            <p className="text-destructive text-xs/relaxed" role="alert">
              {error}
            </p>
          ) : null}
          {editing ? null : deleted ? (
            <p
              className="text-muted-foreground italic"
              data-testid="comment-deleted-placeholder"
            >
              {t("issue.commentDeleted")}
            </p>
          ) : (
            <div data-testid={`comment-body-${id}`}>
              <Markdown source={body} />
            </div>
          )}
        </CardContent>
      </Card>
      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !pending) setConfirming(false)
        }}
        open={confirming}
      >
        <AlertDialogContent data-testid={`comment-delete-confirm-${id}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("issue.deleteCommentConfirm")}
            </AlertDialogTitle>
          </AlertDialogHeader>
          {error ? (
            <p className="text-destructive text-xs/relaxed" role="alert">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("issue.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={() => void removeComment()}
              type="button"
              variant="destructive"
            >
              {t("issue.deleteComment")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}
