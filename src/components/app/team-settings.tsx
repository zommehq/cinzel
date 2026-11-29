import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import {
  type TeamMoveDestination,
  TeamWorkspaceMoveDialog,
} from "@/components/app/team-workspace-move-dialog"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  createTeamFn,
  moveTeamToWorkspaceFn,
  previewTeamWorkspaceMoveFn,
  updateTeamFn,
} from "@/server/fns"
import ArrowsExchangeIcon from "~icons/tabler/arrows-exchange"
import SquarePenIcon from "~icons/tabler/edit"

interface SettingsTeam {
  description: string
  id: string
  key: string
  name: string
}

interface SubmissionState {
  kind: "error" | "success"
  message: string
}

export function TeamSettings(props: {
  canAdminister: boolean
  canMove: boolean
  moveDestinations: readonly TeamMoveDestination[]
  teams: SettingsTeam[]
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [teamDescription, setTeamDescription] = useState("")
  const [teamKey, setTeamKey] = useState("")
  const [teamName, setTeamName] = useState("")
  const [state, setState] = useState<SubmissionState | null>(null)
  const [editingTeamId, setEditingTeamId] = useState<string | null>(null)
  const [editDescription, setEditDescription] = useState("")
  const [editName, setEditName] = useState("")
  const [moveTeam, setMoveTeam] = useState<SettingsTeam | null>(null)

  async function handleCreateTeam(event: React.FormEvent) {
    event.preventDefault()
    setPending(true)
    setState(null)
    try {
      await createTeamFn({
        data: {
          description: teamDescription,
          key: teamKey,
          name: teamName,
        },
      })
      setTeamDescription("")
      setTeamKey("")
      setTeamName("")
      setState({ kind: "success", message: t("settings.teamCreated") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  function startEditing(team: SettingsTeam) {
    setEditingTeamId(team.id)
    setEditDescription(team.description)
    setEditName(team.name)
    setState(null)
  }

  async function handleUpdateTeam(event: React.FormEvent) {
    event.preventDefault()
    const teamId = editingTeamId
    if (!teamId) return
    setPending(true)
    setState(null)
    try {
      await updateTeamFn({
        data: {
          description: editDescription,
          name: editName,
          teamId,
        },
      })
      setEditingTeamId(null)
      setState({ kind: "success", message: t("settings.teamUpdated") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      {props.canAdminister ? (
        <form onSubmit={(event) => void handleCreateTeam(event)}>
          <FieldGroup>
            <div className="grid gap-3 sm:grid-cols-[1fr_7rem]">
              <Field>
                <FieldLabel htmlFor="team-create-name">
                  {t("settings.teamName")}
                </FieldLabel>
                <Input
                  id="team-create-name"
                  name="teamName"
                  onChange={(event) => setTeamName(event.currentTarget.value)}
                  value={teamName}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="team-create-key">
                  {t("settings.teamKey")}
                </FieldLabel>
                <Input
                  id="team-create-key"
                  maxLength={6}
                  name="teamKey"
                  onChange={(event) => setTeamKey(event.currentTarget.value)}
                  value={teamKey}
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="team-create-description">
                {t("settings.teamDescription")}
              </FieldLabel>
              <Input
                id="team-create-description"
                name="teamDescription"
                onChange={(event) =>
                  setTeamDescription(event.currentTarget.value)
                }
                value={teamDescription}
              />
            </Field>
          </FieldGroup>
          <Button
            className="mt-3"
            disabled={pending || !teamName.trim() || !teamKey.trim()}
            type="submit"
          >
            {t("settings.createTeam")}
          </Button>
        </form>
      ) : null}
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
        {props.teams.map((team) => (
          <li className="py-2" key={team.id}>
            {editingTeamId === team.id ? (
              <form
                className="flex flex-col gap-3"
                onSubmit={(event) => void handleUpdateTeam(event)}
              >
                <FieldGroup>
                  <Field>
                    <FieldLabel htmlFor={`team-edit-name-${team.id}`}>
                      {t("settings.teamName")}
                    </FieldLabel>
                    <Input
                      id={`team-edit-name-${team.id}`}
                      name="teamName"
                      onChange={(event) =>
                        setEditName(event.currentTarget.value)
                      }
                      value={editName}
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`team-edit-description-${team.id}`}>
                      {t("settings.teamDescription")}
                    </FieldLabel>
                    <Input
                      id={`team-edit-description-${team.id}`}
                      name="teamDescription"
                      onChange={(event) =>
                        setEditDescription(event.currentTarget.value)
                      }
                      value={editDescription}
                    />
                  </Field>
                </FieldGroup>
                <div className="flex gap-2">
                  <Button disabled={pending || !editName.trim()} type="submit">
                    {t("settings.saveTeam")}
                  </Button>
                  <Button
                    onClick={() => setEditingTeamId(null)}
                    type="button"
                    variant="outline"
                  >
                    {t("settings.cancel")}
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 text-xs/relaxed">
                  <p className="truncate font-medium">
                    {team.key} · {team.name}
                  </p>
                  {team.description ? (
                    <p className="mt-0.5 truncate text-muted-foreground">
                      {team.description}
                    </p>
                  ) : null}
                </div>
                {props.canAdminister ? (
                  <div className="flex items-center">
                    <IconButton
                      label={t("settings.editTeam")}
                      onClick={() => startEditing(team)}
                    >
                      <SquarePenIcon />
                    </IconButton>
                    {props.canMove ? (
                      <IconButton
                        data-testid={`team-move-${team.key}`}
                        label={t("settings.teamMove.action")}
                        onClick={() => setMoveTeam(team)}
                      >
                        <ArrowsExchangeIcon />
                      </IconButton>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )}
          </li>
        ))}
      </ul>
      {moveTeam ? (
        <TeamWorkspaceMoveDialog
          destinations={props.moveDestinations}
          move={moveTeamToWorkspaceFn}
          onClose={() => setMoveTeam(null)}
          preview={previewTeamWorkspaceMoveFn}
          teamId={moveTeam.id}
          teamKey={moveTeam.key}
          teamName={moveTeam.name}
        />
      ) : null}
    </div>
  )
}
