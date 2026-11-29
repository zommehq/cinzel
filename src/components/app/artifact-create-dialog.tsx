import { useRouter } from "@tanstack/react-router"
import * as React from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  ARTIFACT_KINDS,
  type ArtifactKind,
  artifactKindKey,
} from "@/lib/artifact-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { createArtifactFn } from "@/server/fns"

export interface ArtifactCreateDialogProps {
  defaultKind?: ArtifactKind
  link?: { id: string; type: "project" | "initiative" }
  onOpenChange: (open: boolean) => void
  open: boolean
}

export function ArtifactCreateDialog({
  defaultKind,
  link,
  onOpenChange,
  open,
}: ArtifactCreateDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg sm:max-w-lg" showCloseButton={false}>
        {open ? (
          <ArtifactCreateDialogPanel
            defaultKind={defaultKind}
            link={link}
            onOpenChange={onOpenChange}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function ArtifactCreateDialogPanel({
  defaultKind,
  link,
  onOpenChange,
}: Omit<ArtifactCreateDialogProps, "open">) {
  const { t } = useI18n()
  const router = useRouter()
  // Spec is the most common document; a picker left empty only produced an
  // "invalid type" error on submit. The panel remounts on every open, so the
  // default is read once; edits go through the picker below.
  const [kind, setKind] = React.useState<ArtifactKind | null>(
    defaultKind ?? "spec",
  )
  const [title, setTitle] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const titleElement = React.useRef<HTMLInputElement>(null)

  const kindOptions: PickerChoice[] = ARTIFACT_KINDS.map((value) => ({
    label: t(artifactKindKey(value)),
    value,
  }))

  React.useEffect(() => {
    titleElement.current?.focus()
  }, [])

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (pending) return
    const currentTitle = title.trim()
    if (!kind) {
      setError(t("errors.artifact.invalidKind"))
      return
    }
    if (!currentTitle) {
      setError(t("errors.artifact.titleRequired"))
      titleElement.current?.focus()
      return
    }

    setPending(true)
    setError(null)
    try {
      const artifact = await createArtifactFn({
        data: {
          kind,
          links: link
            ? [{ target: { id: link.id, type: link.type } }]
            : undefined,
          title: currentTitle,
        },
      })
      // Client navigation, not a full page load: React drops clicks that
      // land before hydration, so a reload made the first "Editar" click on
      // the new document a no-op. The router's output rewrite keeps the
      // tab's workspace slug in the address (DJA-290 part 3). `sync` waits
      // for the lists to reload, so going back shows the new document.
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { artifactId: artifact.id },
        to: "/documents/$artifactId",
      })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <form className="flex flex-col gap-3" noValidate onSubmit={submit}>
      <DialogTitle>{t("artifacts.createTitle")}</DialogTitle>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="artifact-create-kind">
            {t("artifacts.kindLabel")}
          </FieldLabel>
          <OptionPicker
            aria-label={t("artifacts.kindLabel")}
            id="artifact-create-kind"
            mode="fixed"
            options={kindOptions}
            placeholder={t("artifacts.kindLabel")}
            value={kind}
            variant="outline"
            onSelect={(value) => {
              const selected = ARTIFACT_KINDS.find(
                (candidate) => candidate === value,
              )
              if (!selected) return false
              setKind(selected)
              setError(null)
              return true
            }}
          />
        </Field>
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor="artifact-create-name">
            {t("artifacts.titleLabel")}
          </FieldLabel>
          <Input
            ref={titleElement}
            aria-invalid={error ? true : undefined}
            aria-required="true"
            id="artifact-create-name"
            value={title}
            onChange={(event) => {
              setTitle(event.currentTarget.value)
              setError(null)
            }}
          />
          {error ? <FieldError>{error}</FieldError> : null}
        </Field>
      </FieldGroup>
      <DialogFooter className="flex-row justify-end">
        <Button
          disabled={pending}
          type="button"
          variant="ghost"
          onClick={() => onOpenChange(false)}
        >
          {t("composer.cancel")}
        </Button>
        <Button disabled={pending} type="submit">
          {t("artifacts.create")}
        </Button>
      </DialogFooter>
    </form>
  )
}
