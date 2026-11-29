import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { createWorkspaceFn, updateWorkspaceFn } from "@/server/fns"

interface SettingsWorkspace {
  id: string
  name: string
}

interface SubmissionState {
  kind: "error" | "success"
  message: string
}

export function WorkspaceSettings(props: {
  /** The current workspace's saved description, from the route loader. */
  description: string
  role: string
  workspace: SettingsWorkspace
  workspaces: SettingsWorkspace[]
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [workspaceName, setWorkspaceName] = useState("")
  const [state, setState] = useState<SubmissionState | null>(null)

  // Rename form state (owner/admin only), seeded from the loaded values.
  const [renameName, setRenameName] = useState(props.workspace.name)
  const [renameDescription, setRenameDescription] = useState(props.description)
  const [renamePending, setRenamePending] = useState(false)
  const canEdit = props.role === "owner" || props.role === "admin"

  async function handleCreateWorkspace(event: React.FormEvent) {
    event.preventDefault()
    setPending(true)
    setState(null)
    try {
      await createWorkspaceFn({ data: { workspaceName } })
      setWorkspaceName("")
      setState({
        kind: "success",
        message: t("settings.workspaceCreated"),
      })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleRenameWorkspace(event: React.FormEvent) {
    event.preventDefault()
    setRenamePending(true)
    setState(null)
    try {
      await updateWorkspaceFn({
        data: {
          description: renameDescription,
          name: renameName,
        },
      })
      setState({ kind: "success", message: t("settings.workspaceUpdated") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setRenamePending(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => void handleCreateWorkspace(event)}
      >
        <Field className="min-w-0 flex-1">
          <FieldLabel htmlFor="workspace-create-name">
            {t("settings.workspaceName")}
          </FieldLabel>
          <Input
            id="workspace-create-name"
            name="workspaceName"
            onChange={(event) => setWorkspaceName(event.currentTarget.value)}
            value={workspaceName}
          />
        </Field>
        <Button disabled={pending || !workspaceName.trim()} type="submit">
          {t("settings.createWorkspace")}
        </Button>
      </form>
      <Separator />
      {canEdit ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => void handleRenameWorkspace(event)}
        >
          <h3 className="text-muted-foreground text-xs/relaxed font-medium">
            {t("settings.workspaceCurrent")}
          </h3>
          <Field>
            <FieldLabel htmlFor="workspace-rename-name">
              {t("settings.workspaceCurrentName")}
            </FieldLabel>
            <Input
              id="workspace-rename-name"
              name="renameName"
              onChange={(event) => setRenameName(event.currentTarget.value)}
              value={renameName}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="workspace-rename-description">
              {t("settings.workspaceCurrentDescription")}
            </FieldLabel>
            <Input
              id="workspace-rename-description"
              name="renameDescription"
              onChange={(event) =>
                setRenameDescription(event.currentTarget.value)
              }
              value={renameDescription}
            />
          </Field>
          <Button
            className="self-start"
            disabled={renamePending || !renameName.trim()}
            type="submit"
          >
            {t("settings.updateWorkspace")}
          </Button>
        </form>
      ) : (
        <div className="flex flex-col gap-1">
          <h3 className="text-muted-foreground text-xs/relaxed font-medium">
            {t("settings.workspaceCurrent")}
          </h3>
          <p className="text-xs/relaxed">{props.workspace.name}</p>
          {props.description ? (
            <p className="text-muted-foreground text-xs/relaxed">
              {props.description}
            </p>
          ) : null}
        </div>
      )}
      {state ? (
        <p
          className={
            state.kind === "error"
              ? "text-destructive text-xs/relaxed"
              : "text-muted-foreground text-xs/relaxed"
          }
          role={state.kind === "error" ? "alert" : "status"}
        >
          {state.message}
        </p>
      ) : null}
      <ul className="divide-y divide-border border-y border-border">
        {props.workspaces.map((workspace) => (
          <li
            className="flex items-center justify-between gap-3 py-2 text-xs/relaxed"
            key={workspace.id}
          >
            <span className="truncate">{workspace.name}</span>
            {workspace.id === props.workspace.id ? (
              <span className="text-muted-foreground">
                {t("settings.current")}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  )
}
