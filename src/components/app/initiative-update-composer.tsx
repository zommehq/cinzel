import * as React from "react"
import { OptionPicker } from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  healthKey,
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import { postInitiativeUpdateFn } from "@/server/fns"

/**
 * Dialog that posts one initiative update. Health is an `OptionPicker` (no
 * native select). The first post is rejected by the server unless the actor is
 * the owner (BR-PAR-007); a completed initiative is rejected too. A click
 * outside keeps it open, so it cannot throw away what was typed, and a post in
 * flight cannot be dismissed, because its error would have nowhere to show.
 */
export function InitiativeUpdateComposer({
  initiativeId,
  onOpenChange,
  onPosted,
  open,
}: {
  initiativeId: string
  onOpenChange: (open: boolean) => void
  onPosted: () => Promise<void> | void
  open: boolean
}) {
  const [posting, setPosting] = React.useState(false)
  return (
    <Dialog
      disablePointerDismissal
      open={open}
      onOpenChange={(next) => {
        if (!posting) onOpenChange(next)
      }}
    >
      <DialogContent
        className="max-h-[80vh] overflow-y-auto sm:max-w-lg"
        initialFocus={() => document.getElementById("initiative-update-body")}
        showCloseButton={false}
      >
        {open ? (
          <InitiativeUpdateForm
            initiativeId={initiativeId}
            posting={posting}
            setPosting={setPosting}
            onCancel={() => onOpenChange(false)}
            onPosted={onPosted}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function InitiativeUpdateForm({
  initiativeId,
  onCancel,
  onPosted,
  posting,
  setPosting,
}: {
  initiativeId: string
  onCancel: () => void
  onPosted: () => Promise<void> | void
  posting: boolean
  setPosting: (posting: boolean) => void
}) {
  const { t } = useI18n()
  const [health, setHealth] = React.useState<ProjectUpdateHealth>("on_track")
  const [body, setBody] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const options = projectUpdateHealths.map((value) => ({
    label: t(healthKey(value)),
    value,
  }))

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const text = body.trim()
    if (!text) {
      setError(t("errors.initiativeUpdate.bodyRequired"))
      return
    }
    setPosting(true)
    setError(null)
    try {
      await postInitiativeUpdateFn({
        data: { body: text, health, initiativeId },
      })
      setBody("")
      setHealth("on_track")
      await onPosted()
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPosting(false)
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      data-testid="initiative-update-composer"
      onSubmit={handleSubmit}
    >
      <DialogTitle>{t("initiatives.postUpdate")}</DialogTitle>
      <FieldGroup>
        <Field className="sm:w-64">
          <FieldLabel htmlFor="initiative-update-health">
            {t("project.healthSelect")}
          </FieldLabel>
          <OptionPicker
            aria-label={t("project.healthSelect")}
            data-testid="initiative-update-health"
            disabled={posting}
            id="initiative-update-health"
            options={options}
            pending={posting}
            placeholder={t("project.healthSelect")}
            value={health}
            variant="outline"
            onSelect={(value) => {
              if ((projectUpdateHealths as readonly string[]).includes(value)) {
                setHealth(value as ProjectUpdateHealth)
              }
              return true
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="initiative-update-body">
            {t("project.updateBody")}
          </FieldLabel>
          <Textarea
            className="max-h-64 min-h-20 resize-y overflow-y-auto"
            data-testid="initiative-update-body"
            disabled={posting}
            id="initiative-update-body"
            maxLength={projectUpdateBodyMax}
            placeholder={t("initiatives.updatePlaceholder")}
            value={body}
            onChange={(event) => setBody(event.currentTarget.value)}
          />
        </Field>
        {error ? (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </FieldGroup>
      <DialogFooter className="flex-row justify-end">
        <Button
          disabled={posting}
          size="default"
          type="button"
          variant="ghost"
          onClick={onCancel}
        >
          {t("initiatives.cancel")}
        </Button>
        <Button
          data-testid="initiative-update-submit"
          disabled={posting || !body.trim()}
          size="default"
          type="submit"
        >
          {t("project.publish")}
        </Button>
      </DialogFooter>
    </form>
  )
}
