import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import { LabelBadge, labelDotClass } from "@/components/app/label-badge"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  isLabelColor,
  type LabelColor,
  labelColorKey,
  labelColors,
} from "@/lib/issue-fields"
import { cn } from "@/lib/utils"
import { archiveLabelFn, createLabelFn, updateLabelFn } from "@/server/fns"
import ArchiveIcon from "~icons/tabler/archive"
import SquarePenIcon from "~icons/tabler/edit"

/** Row shape as the settings loader delivers it; dates may arrive serialized. */
export interface LabelRow {
  archivedAt: Date | string | null
  color: string
  description: string | null
  id: string
  name: string
}

/** Loader result for the panel: a failed listing arrives as its error key. */
export interface LabelsLoad {
  /** `Error.message` of the failed listing (an `errors.*` key), or `null`. */
  error: string | null
  items: LabelRow[]
}

interface SubmissionState {
  kind: "error" | "success"
  message: string
}

function asColor(value: string): LabelColor {
  return isLabelColor(value) ? value : "gray"
}

/**
 * Workspace label catalog: create, edit (name, color, description) and
 * archive. Archiving keeps the label on the issues that carry it and hides
 * it from the pickers; there is no delete.
 */
export function LabelsSettings(props: { data: LabelsLoad }) {
  const router = useRouter()
  const { t } = useI18n()
  const [pending, setPending] = useState(false)
  const [state, setState] = useState<SubmissionState | null>(null)
  const [name, setName] = useState("")
  const [color, setColor] = useState<LabelColor>("gray")
  const [description, setDescription] = useState("")
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName, setEditName] = useState("")
  const [editColor, setEditColor] = useState<LabelColor>("gray")
  const [editDescription, setEditDescription] = useState("")

  const active = props.data.items.filter((row) => row.archivedAt === null)
  const archived = props.data.items.filter((row) => row.archivedAt !== null)
  const loadError = props.data.error
    ? translateError(new Error(props.data.error), t)
    : null

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault()
    setPending(true)
    setState(null)
    try {
      await createLabelFn({ data: { color, description, name } })
      setName("")
      setColor("gray")
      setDescription("")
      setState({ kind: "success", message: t("settings.labels.created") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  function startEditing(row: LabelRow) {
    setEditingId(row.id)
    setEditName(row.name)
    setEditColor(asColor(row.color))
    setEditDescription(row.description ?? "")
    setState(null)
  }

  async function handleUpdate(event: React.FormEvent) {
    event.preventDefault()
    const labelId = editingId
    if (!labelId) return
    setPending(true)
    setState(null)
    try {
      await updateLabelFn({
        data: {
          color: editColor,
          description: editDescription,
          labelId,
          name: editName,
        },
      })
      setEditingId(null)
      setState({ kind: "success", message: t("settings.labels.updated") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  async function handleArchive(labelId: string) {
    setPending(true)
    setState(null)
    try {
      await archiveLabelFn({ data: { labelId } })
      if (editingId === labelId) setEditingId(null)
      setState({ kind: "success", message: t("settings.labels.archived") })
      await router.invalidate({ sync: true })
    } catch (error) {
      setState({ kind: "error", message: translateError(error, t) })
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="labels-settings">
      <form onSubmit={(event) => void handleCreate(event)}>
        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
            <Field>
              <FieldLabel htmlFor="label-create-name">
                {t("settings.labels.name")}
              </FieldLabel>
              <Input
                id="label-create-name"
                maxLength={40}
                name="labelName"
                onChange={(event) => setName(event.currentTarget.value)}
                placeholder={t("settings.labels.namePlaceholder")}
                value={name}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="label-create-color">
                {t("settings.labels.color")}
              </FieldLabel>
              <ColorSelect
                id="label-create-color"
                onChange={setColor}
                value={color}
              />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="label-create-description">
              {t("settings.labels.description")}
            </FieldLabel>
            <Input
              id="label-create-description"
              name="labelDescription"
              onChange={(event) => setDescription(event.currentTarget.value)}
              placeholder={t("settings.labels.descriptionPlaceholder")}
              value={description}
            />
          </Field>
        </FieldGroup>
        <div className="mt-3 flex items-center gap-3">
          <Button disabled={pending || !name.trim()} type="submit">
            {t("settings.labels.create")}
          </Button>
          {name.trim() ? <LabelBadge color={color} name={name.trim()} /> : null}
        </div>
      </form>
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
      {loadError ? (
        <p className="text-destructive text-xs/relaxed" role="alert">
          {loadError}
        </p>
      ) : null}
      {active.length > 0 ? (
        <ul className="divide-y divide-border border-border border-y">
          {active.map((row) => (
            <li className="py-2" data-testid="label-row" key={row.id}>
              {editingId === row.id ? (
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(event) => void handleUpdate(event)}
                >
                  <FieldGroup>
                    <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
                      <Field>
                        <FieldLabel htmlFor={`label-edit-name-${row.id}`}>
                          {t("settings.labels.name")}
                        </FieldLabel>
                        <Input
                          id={`label-edit-name-${row.id}`}
                          maxLength={40}
                          name="labelName"
                          onChange={(event) =>
                            setEditName(event.currentTarget.value)
                          }
                          value={editName}
                        />
                      </Field>
                      <Field>
                        <FieldLabel htmlFor={`label-edit-color-${row.id}`}>
                          {t("settings.labels.color")}
                        </FieldLabel>
                        <ColorSelect
                          id={`label-edit-color-${row.id}`}
                          onChange={setEditColor}
                          value={editColor}
                        />
                      </Field>
                    </div>
                    <Field>
                      <FieldLabel htmlFor={`label-edit-description-${row.id}`}>
                        {t("settings.labels.description")}
                      </FieldLabel>
                      <Input
                        id={`label-edit-description-${row.id}`}
                        name="labelDescription"
                        onChange={(event) =>
                          setEditDescription(event.currentTarget.value)
                        }
                        value={editDescription}
                      />
                    </Field>
                  </FieldGroup>
                  <div className="flex items-center gap-2">
                    <Button
                      disabled={pending || !editName.trim()}
                      type="submit"
                    >
                      {t("settings.labels.save")}
                    </Button>
                    <Button
                      onClick={() => setEditingId(null)}
                      type="button"
                      variant="outline"
                    >
                      {t("settings.labels.cancel")}
                    </Button>
                    <LabelBadge
                      className="ml-auto"
                      color={editColor}
                      name={editName.trim() || row.name}
                    />
                  </div>
                </form>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-col gap-0.5 text-xs/relaxed">
                    <LabelBadge color={asColor(row.color)} name={row.name} />
                    {row.description ? (
                      <p className="truncate text-muted-foreground">
                        {row.description}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <IconButton
                      label={t("settings.labels.edit")}
                      onClick={() => startEditing(row)}
                    >
                      <SquarePenIcon />
                    </IconButton>
                    <IconButton
                      disabled={pending}
                      label={t("settings.labels.archive")}
                      onClick={() => void handleArchive(row.id)}
                    >
                      <ArchiveIcon />
                    </IconButton>
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground text-xs/relaxed">
          {t("settings.labels.empty")}
        </p>
      )}
      {archived.length > 0 ? (
        <>
          <h3 className="text-muted-foreground text-xs/relaxed">
            {t("settings.labels.archivedTitle")}
          </h3>
          <ul className="flex flex-wrap gap-1" data-testid="archived-labels">
            {archived.map((row) => (
              <li className="opacity-60" key={row.id}>
                <LabelBadge color={asColor(row.color)} name={row.name} />
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  )
}

/** The label's color as a solid dot, for the color select. */
function ColorDot({ color }: { color: LabelColor }) {
  return (
    <span
      aria-hidden="true"
      className={cn("size-2 shrink-0 rounded-full", labelDotClass[color])}
    />
  )
}

function ColorSelect(props: {
  id: string
  onChange: (value: LabelColor) => void
  value: LabelColor
}) {
  const { t } = useI18n()
  const items = labelColors.map((value) => ({
    label: t(labelColorKey(value)),
    value,
  }))
  return (
    <Select
      items={items}
      name="labelColor"
      onValueChange={(next) => {
        if (typeof next === "string" && isLabelColor(next)) props.onChange(next)
      }}
      value={props.value}
    >
      <SelectTrigger className="w-full" id={props.id}>
        <SelectValue>
          {(value: string) => {
            const color = asColor(value)
            return (
              <>
                <ColorDot color={color} />
                {t(labelColorKey(color))}
              </>
            )
          }}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {items.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            <ColorDot color={item.value} />
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
