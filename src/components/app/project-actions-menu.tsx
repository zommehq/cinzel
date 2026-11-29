import { useRouter } from "@tanstack/react-router"
import * as React from "react"
import { toast } from "sonner"
import { IconButton } from "@/components/app/icon-button"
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
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  archiveProjectFn,
  getProjectFn,
  trashProjectFn,
  unarchiveProjectFn,
  updateProjectFn,
} from "@/server/fns"
import ArchiveIcon from "~icons/tabler/archive"
import MoreHorizontalIcon from "~icons/tabler/dots"
import EditIcon from "~icons/tabler/edit"
import RotateCcwIcon from "~icons/tabler/rotate"
import Trash2Icon from "~icons/tabler/trash"

export interface ProjectActionsMenuProps {
  archived: boolean
  /** Owner/admin: archive, unarchive and trash are offered; member: rename only. */
  canManage: boolean
  /** Menu alignment; `end` for the page header, `start` for list rows. */
  align?: "start" | "end"
  name: string
  projectId: string
}

/**
 * The ⋯ actions of a live project: rename for every member, and archive /
 * unarchive / trash for owner and admin. Trash re-reads the live issue count
 * through `getProject` when the confirm panel opens (never the list value);
 * if the count moves before the confirm, the conflict is shown in the panel
 * with the re-read count so the user confirms the new number. Success
 * invalidates the open matches and goes back to the project list. The rename
 * panel remounts on every open, so its field starts from the current name.
 */
export function ProjectActionsMenu({
  align = "end",
  archived,
  canManage,
  name,
  projectId,
}: ProjectActionsMenuProps) {
  const { t } = useI18n()
  const router = useRouter()
  const [renameOpen, setRenameOpen] = React.useState(false)
  const [trashOpen, setTrashOpen] = React.useState(false)
  const [trashCount, setTrashCount] = React.useState<number | null>(null)
  const [trashError, setTrashError] = React.useState<string | null>(null)
  const [trashPending, setTrashPending] = React.useState(false)
  const [lifecyclePending, setLifecyclePending] = React.useState(false)

  // Fetch the count first, open the panel second: the confirm text and the
  // server guard both read this number, so the panel never opens without it.
  async function openTrash() {
    setTrashError(null)
    try {
      const fresh = await getProjectFn({ data: { projectId } })
      setTrashCount(fresh.liveIssueCount)
      setTrashOpen(true)
    } catch (cause) {
      toast.error(translateError(cause, t))
    }
  }

  async function confirmTrash() {
    if (trashCount === null) return
    setTrashPending(true)
    setTrashError(null)
    try {
      await trashProjectFn({
        data: { expectedIssueCount: trashCount, projectId },
      })
      setTrashOpen(false)
      await router.invalidate({ sync: true })
      if (router.state.location.pathname.endsWith(`/projects/${projectId}`)) {
        await router.navigate({ to: "/projects" })
      }
    } catch (cause) {
      if ((cause as Error)?.message === "errors.project.issueCountChanged") {
        // Issues were linked or unlinked while the panel was open: re-read
        // and keep the panel open so the user confirms the new count.
        try {
          const fresh = await getProjectFn({ data: { projectId } })
          setTrashCount(fresh.liveIssueCount)
          setTrashError(translateError(cause, t))
        } catch {
          // Without the fresh count the panel has nothing left to show:
          // close it and report the error the way archiving does.
          setTrashOpen(false)
          toast.error(translateError(cause, t))
        }
      } else {
        // A non-conflict error is not shown inside the panel: close it and
        // report the error the way archiving does.
        setTrashOpen(false)
        toast.error(translateError(cause, t))
      }
    } finally {
      setTrashPending(false)
    }
  }

  async function setArchived(next: boolean) {
    setLifecyclePending(true)
    try {
      const fn = next ? archiveProjectFn : unarchiveProjectFn
      await fn({ data: { projectId } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      toast.error(translateError(cause, t))
    } finally {
      setLifecyclePending(false)
    }
  }

  const description =
    trashCount === null
      ? ""
      : trashCount === 0
        ? t("project.trashConfirmZero")
        : trashCount === 1
          ? t("project.trashConfirmOne")
          : t("project.trashConfirmMany", { count: trashCount })

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <IconButton
              data-testid="project-actions-menu"
              disabled={lifecyclePending || trashPending}
              label={t("project.actions")}
              side="bottom"
            >
              <MoreHorizontalIcon />
            </IconButton>
          }
        />
        <DropdownMenuContent align={align} className="w-56">
          <DropdownMenuItem
            data-testid="project-action-rename"
            disabled={lifecyclePending || trashPending}
            onClick={() => setRenameOpen(true)}
          >
            <EditIcon />
            {t("project.rename")}
          </DropdownMenuItem>
          {canManage ? (
            <>
              <DropdownMenuSeparator />
              {archived ? (
                <DropdownMenuItem
                  data-testid="project-action-unarchive"
                  disabled={lifecyclePending || trashPending}
                  onClick={() => void setArchived(false)}
                >
                  <RotateCcwIcon />
                  {t("issues.unarchive")}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem
                  data-testid="project-action-archive"
                  disabled={lifecyclePending || trashPending}
                  onClick={() => void setArchived(true)}
                >
                  <ArchiveIcon />
                  {t("issues.archive")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                data-testid="project-action-trash"
                disabled={!archived || lifecyclePending || trashPending}
                variant="destructive"
                onClick={() => void openTrash()}
              >
                <Trash2Icon />
                <span className="min-w-0 flex-1">
                  {t("issues.moveToTrash")}
                  {!archived ? (
                    <span className="block text-muted-foreground">
                      {t("project.trashRequiresArchive")}
                    </span>
                  ) : null}
                </span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      {renameOpen ? (
        <ProjectRenameDialog
          name={name}
          open={renameOpen}
          projectId={projectId}
          busy={lifecyclePending || trashPending}
          onOpenChange={setRenameOpen}
        />
      ) : null}

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !trashPending) setTrashOpen(false)
        }}
        open={trashOpen}
      >
        <AlertDialogContent data-testid="project-trash-panel">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("project.moveToTrashConfirm", { name })}
            </AlertDialogTitle>
            <AlertDialogDescription>{description}</AlertDialogDescription>
            {trashError ? (
              <p className="text-xs/relaxed text-destructive" role="alert">
                {trashError}
              </p>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={trashPending}>
              {t("composer.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="project-trash-confirm"
              disabled={trashPending}
              onClick={() => void confirmTrash()}
              type="button"
              variant="destructive"
            >
              {t("issues.moveToTrash")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/**
 * Rename through `updateProject`, the same write the detail page uses: an
 * empty name is refused by the command's existing validation. The panel
 * remounts on every open, so the field starts from the current name.
 */
function ProjectRenameDialog({
  busy,
  name,
  onOpenChange,
  open,
  projectId,
}: {
  busy: boolean
  name: string
  onOpenChange: (open: boolean) => void
  open: boolean
  projectId: string
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [value, setValue] = React.useState(name)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const inputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    inputRef.current?.focus()
  }, [])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    const submitter = (event.nativeEvent as SubmitEvent).submitter
    if (submitter?.closest("[data-slot='popover-content']")) return
    setPending(true)
    setError(null)
    try {
      await updateProjectFn({
        data: { name: value.trim(), projectId },
      })
      onOpenChange(false)
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md sm:max-w-md" showCloseButton={false}>
        <form data-testid="project-rename-panel" onSubmit={save}>
          <DialogHeader>
            <DialogTitle>{t("project.renameTitle")}</DialogTitle>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="project-rename-name">
                {t("project.name")}
              </FieldLabel>
              <Input
                id="project-rename-name"
                maxLength={80}
                ref={inputRef}
                value={value}
                onChange={(event) => setValue(event.currentTarget.value)}
              />
              {error ? <FieldError>{error}</FieldError> : null}
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              size="default"
              type="button"
              variant="ghost"
              disabled={pending || busy}
              onClick={() => onOpenChange(false)}
            >
              {t("project.cancel")}
            </Button>
            <Button size="default" type="submit" disabled={pending || busy}>
              {t("project.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
