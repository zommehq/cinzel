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
  isProjectUpdateHealth,
  type ProjectUpdateHealth,
  projectUpdateBodyMax,
  projectUpdateHealths,
} from "@/lib/project-fields"
import { postProjectUpdateFn } from "@/server/fns"

/**
 * Dialog that posts one project update: the health the author reports plus
 * the text. Health only moves through here (`postProjectUpdateFn`); the project
 * form no longer edits it. Opened from the page toolbar (BR-UX-001), it closes
 * itself after a successful post. A click outside keeps it open, so it cannot
 * throw away what was typed, and a post in flight cannot be dismissed, because
 * its error would have nowhere to show.
 */
export function ProjectUpdateComposer({
  onOpenChange,
  onPosted,
  open,
  projectId,
}: {
  onOpenChange: (open: boolean) => void
  onPosted: () => Promise<void> | void
  open: boolean
  projectId: string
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
        initialFocus={() => document.getElementById("project-update-body")}
        showCloseButton={false}
      >
        {open ? (
          <ProjectUpdateForm
            posting={posting}
            projectId={projectId}
            setPosting={setPosting}
            onCancel={() => onOpenChange(false)}
            onPosted={onPosted}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function ProjectUpdateForm({
  onCancel,
  onPosted,
  posting,
  projectId,
  setPosting,
}: {
  onCancel: () => void
  onPosted: () => Promise<void> | void
  posting: boolean
  projectId: string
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
      setError(t("errors.projectUpdate.bodyRequired"))
      return
    }
    setPosting(true)
    setError(null)
    try {
      await postProjectUpdateFn({ data: { body: text, health, projectId } })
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
      data-project-update-composer=""
      onSubmit={handleSubmit}
    >
      <DialogTitle>{t("project.postUpdate")}</DialogTitle>
      <FieldGroup>
        <Field className="sm:w-64">
          <FieldLabel htmlFor="project-update-health">
            {t("project.healthSelect")}
          </FieldLabel>
          <OptionPicker
            aria-label={t("project.healthSelect")}
            disabled={posting}
            id="project-update-health"
            options={options}
            pending={posting}
            placeholder={t("project.healthSelect")}
            value={health}
            variant="outline"
            onSelect={(value) => {
              if (isProjectUpdateHealth(value)) setHealth(value)
              return true
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="project-update-body">
            {t("project.updateBody")}
          </FieldLabel>
          <Textarea
            className="max-h-64 min-h-20 resize-y overflow-y-auto"
            disabled={posting}
            id="project-update-body"
            maxLength={projectUpdateBodyMax}
            name="body"
            placeholder={t("project.updatePlaceholder")}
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
          {t("project.cancel")}
        </Button>
        <Button
          disabled={posting || !body.trim()}
          id="project-update-submit"
          size="default"
          type="submit"
        >
          {t("project.publish")}
        </Button>
      </DialogFooter>
    </form>
  )
}
