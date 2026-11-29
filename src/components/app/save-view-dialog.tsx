import { useRouter } from "@tanstack/react-router"
import * as React from "react"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent } from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  type IssueQuery,
  isViewVisibility,
  type ViewVisibility,
  viewDescriptionMax,
  viewNameMax,
  viewVisibilities,
} from "@/lib/issue-query"
import { markWritten } from "@/lib/router-data-cache"
import { activeShortcutMode, isTypingTarget } from "@/lib/shortcuts"
import { createViewFn } from "@/server/fns"
import BookmarkIcon from "~icons/tabler/bookmark"
import { IconButton } from "./icon-button"

export const visibilityKey: Record<ViewVisibility, MessageKey> = {
  personal: "views.visibility.personal",
  team: "views.visibility.team",
  workspace: "views.visibility.workspace",
}

export interface SaveViewTeam {
  id: string
  key: string
  name: string
}

/** What "save as" starts from when the user is already on a view. */
export interface SaveViewInitial {
  description: string
  name: string
  teamId: string | null
  visibility: ViewVisibility
}

/**
 * "Salvar view" (`⌥V`): a popover form anchored to the toolbar button that
 * persists the current `IssueQuery` as a saved view. The team of a `team`
 * view is the query's own team when the list is scoped to one; otherwise
 * the user picks it. On success the new view opens and the sidebar reloads
 * its list. Owns its shortcut so the pages mounting it only place the
 * button; `⌥V` is matched on `code`, since Alt+V types "√" on macOS.
 */
export function SaveViewDialog({
  initial,
  mode,
  query,
  teams,
}: {
  initial?: SaveViewInitial
  /** `save` from a plain list, `saveAs` when already on a view. */
  mode: "save" | "saveAs"
  query: IssueQuery
  teams: SaveViewTeam[]
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [open, setOpen] = React.useState(false)
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [visibility, setVisibility] = React.useState<ViewVisibility>("personal")
  const [teamId, setTeamId] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const queryTeam = query.team ?? null
  const visibilityOptions: PickerChoice[] = viewVisibilities.map((value) => ({
    label: t(visibilityKey[value]),
    value,
  }))
  const teamOptions: PickerChoice[] = teams.map((team) => ({
    label: `${team.key} · ${team.name}`,
    value: team.id,
  }))
  // On a view the button reads "duplicate"; the form it opens saves a copy.
  const triggerLabel = t(mode === "saveAs" ? "views.duplicate" : "views.save")
  const label = t(mode === "saveAs" ? "views.saveAs" : "views.save")

  const reset = () => {
    setName(initial?.name ?? "")
    setDescription(initial?.description ?? "")
    setVisibility(initial?.visibility ?? "personal")
    setTeamId(queryTeam ?? initial?.teamId ?? teams[0]?.id ?? null)
    setError(null)
  }
  const resetRef = React.useRef(reset)
  resetRef.current = reset

  const onOpenChange = React.useCallback((next: boolean) => {
    if (next) resetRef.current()
    setOpen(next)
  }, [])

  React.useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // ⌥⇧V is Display (`shift+v` in the ⌥ mode), not Save view.
      if (!event.altKey || event.shiftKey || event.metaKey || event.ctrlKey)
        return
      if (activeShortcutMode() === "off") return
      if (event.code !== "KeyV" || isTypingTarget(event.target, event)) return
      event.preventDefault()
      onOpenChange(true)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onOpenChange])

  const canSubmit =
    !pending &&
    name.trim().length > 0 &&
    (visibility !== "team" || teamId !== null)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!canSubmit) return
    setPending(true)
    setError(null)
    try {
      const created = await createViewFn({
        data: {
          description,
          name,
          query,
          teamId: visibility === "team" ? teamId : null,
          visibility,
        },
      })
      setOpen(false)
      // The previous list matches (and the sidebar views) are cached
      // fresh; drop the state so the new view and its saved query show.
      markWritten(router)
      // `href`: the view route is ported by another slice; swap for the typed
      // `to: "/views/$viewId"` then.
      await router.navigate({ href: `/views/${created.id}` })
    } catch (caught) {
      setError(translateError(caught, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <IconButton
        asPopoverTrigger
        data-testid="save-view-trigger"
        label={triggerLabel}
        shortcut="⌥V"
        side="bottom"
      >
        <BookmarkIcon />
      </IconButton>
      <PopoverContent align="end" aria-label={label} className="w-72">
        <form className="flex flex-col gap-3" onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="save-view-name">
                {t("views.name")}
              </FieldLabel>
              <Input
                autoComplete="off"
                id="save-view-name"
                maxLength={viewNameMax}
                name="name"
                placeholder={t("views.namePlaceholder")}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="save-view-description">
                {t("views.description")}
              </FieldLabel>
              <Input
                autoComplete="off"
                id="save-view-description"
                maxLength={viewDescriptionMax}
                name="description"
                placeholder={t("views.descriptionPlaceholder")}
                value={description}
                onChange={(event) => setDescription(event.currentTarget.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="save-view-visibility">
                {t("views.visibility.label")}
              </FieldLabel>
              <OptionPicker
                aria-label={t("views.visibility.label")}
                id="save-view-visibility"
                options={visibilityOptions}
                placeholder={t("views.visibility.label")}
                value={visibility}
                variant="outline"
                onSelect={(value) => {
                  if (!isViewVisibility(value)) return false
                  setVisibility(value)
                  return true
                }}
              />
            </Field>
            {visibility === "team" ? (
              <Field>
                <FieldLabel htmlFor="save-view-team">
                  {t("composer.team")}
                </FieldLabel>
                <OptionPicker
                  aria-label={t("composer.team")}
                  disabled={queryTeam !== null}
                  emptyText={t("composer.needTeam")}
                  id="save-view-team"
                  options={teamOptions}
                  placeholder={t("composer.team")}
                  value={teamId}
                  variant="outline"
                  onSelect={(value) => {
                    setTeamId(value || null)
                    return true
                  }}
                />
              </Field>
            ) : null}
          </FieldGroup>
          {error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-1">
            <Button
              size="default"
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              {t("views.cancel")}
            </Button>
            <Button disabled={!canSubmit} size="default" type="submit">
              {label}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}
