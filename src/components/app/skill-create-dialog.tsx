import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { SKILL_SCOPES, type SkillScope } from "@/lib/agent-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { createSkillFn } from "@/server/fns"

interface SkillCreateDialogProps {
  onOpenChange: (open: boolean) => void
  open: boolean
  role: "admin" | "member" | "owner"
  teams: Array<{ id: string; name: string }>
}

export function SkillCreateDialog(props: SkillCreateDialogProps) {
  const { open, onOpenChange, role, teams } = props
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="flex max-h-[80vh] flex-col overflow-hidden sm:max-w-xl"
        initialFocus={() => document.getElementById("skill-create-name")}
        showCloseButton={false}
      >
        {/* The popup unmounts when closed, so every opening starts empty. */}
        <SkillCreateDialogPanel
          onOpenChange={onOpenChange}
          role={role}
          teams={teams}
        />
      </DialogContent>
    </Dialog>
  )
}

function SkillCreateDialogPanel(props: Omit<SkillCreateDialogProps, "open">) {
  const router = useRouter()
  const { t } = useI18n()
  const [scope, setScope] = useState<SkillScope | null>(null)
  const [teamId, setTeamId] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [description, setDescription] = useState("")
  const [bodyMarkdown, setBodyMarkdown] = useState("")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const scopeOptions: PickerChoice[] = SKILL_SCOPES.filter(
    (value) => value !== "workspace" || props.role !== "member",
  ).map((value) => ({ label: t(`skills.scope.${value}`), value }))
  const teamOptions: PickerChoice[] = props.teams.map((team) => ({
    label: team.name,
    value: team.id,
  }))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const selectedScope = scope
    if (!selectedScope || (selectedScope === "team" && !teamId)) return
    setPending(true)
    setError(null)
    try {
      await createSkillFn({
        data: {
          bodyMarkdown,
          description,
          name: name.trim(),
          scope: selectedScope,
          teamId: selectedScope === "team" ? (teamId ?? undefined) : undefined,
        },
      })
      props.onOpenChange(false)
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col gap-4"
      onSubmit={(event) => void submit(event)}
    >
      <DialogTitle className="shrink-0">{t("skills.createTitle")}</DialogTitle>
      {/* The form is capped to the viewport (safe 80vh margin) and the
            fields scroll inside: the title and the actions stay in place. */}
      <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-create-scope">{t("skills.scopeLabel")}</Label>
          <OptionPicker
            aria-label={t("skills.scopeLabel")}
            disabled={pending}
            id="skill-create-scope"
            mode="fixed"
            onSelect={(value: string) => {
              const selected = SKILL_SCOPES.find(
                (candidate) =>
                  candidate === value &&
                  scopeOptions.some((option) => option.value === candidate),
              )
              if (!selected) return false
              setScope(selected)
              setTeamId(null)
              return true
            }}
            options={scopeOptions}
            placeholder={t("skills.scopePlaceholder")}
            value={scope}
          />
        </div>
        {scope === "team" ? (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="skill-create-team">{t("skills.team")}</Label>
            {props.teams.length === 0 ? (
              <p className="text-muted-foreground text-xs" role="status">
                {t("skills.noTeams")}
              </p>
            ) : null}
            <OptionPicker
              aria-label={t("skills.team")}
              disabled={pending}
              id="skill-create-team"
              mode="fixed"
              onSelect={(value: string) => {
                if (!props.teams.some((team) => team.id === value)) return false
                setTeamId(value)
                return true
              }}
              options={teamOptions}
              placeholder={t("skills.teamPlaceholder")}
              value={teamId}
            />
          </div>
        ) : null}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-create-name">{t("skills.name")}</Label>
          <Input
            disabled={pending}
            id="skill-create-name"
            maxLength={80}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={t("skills.namePlaceholder")}
            required
            value={name}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-create-description">
            {t("skills.description")}
          </Label>
          <Input
            disabled={pending}
            id="skill-create-description"
            maxLength={280}
            onChange={(event) => setDescription(event.currentTarget.value)}
            placeholder={t("skills.descriptionPlaceholder")}
            value={description}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="skill-create-body">{t("skills.body")}</Label>
          <Textarea
            className="min-h-32 resize-y font-mono"
            disabled={pending}
            id="skill-create-body"
            maxLength={12000}
            onChange={(event) => setBodyMarkdown(event.currentTarget.value)}
            placeholder={t("skills.bodyPlaceholder")}
            required
            value={bodyMarkdown}
          />
          <p className="text-right text-muted-foreground text-xs tabular-nums">
            {t("skills.characterCount", {
              count: bodyMarkdown.length,
              max: 12000,
            })}
          </p>
        </div>
        {error ? (
          <p className="text-destructive text-xs" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 justify-end gap-2">
        <Button
          disabled={pending}
          onClick={() => props.onOpenChange(false)}
          type="button"
          variant="outline"
        >
          {t("skills.cancel")}
        </Button>
        <Button
          disabled={
            pending ||
            !scope ||
            !name.trim() ||
            !bodyMarkdown.trim() ||
            (scope === "team" && !teamId)
          }
          type="submit"
        >
          {t("skills.create")}
        </Button>
      </div>
    </form>
  )
}
