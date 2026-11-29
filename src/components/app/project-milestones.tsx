import { Link } from "@tanstack/react-router"
import * as React from "react"
import { IconButton } from "@/components/app/icon-button"
import { DatePicker } from "@/components/app/issue-property-pickers"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemTitle,
} from "@/components/ui/item"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { isMilestoneStatus, statusKey } from "@/lib/milestone-fields"
import {
  completeMilestoneFn,
  createMilestoneFn,
  deleteMilestoneFn,
  reorderMilestonesFn,
  updateMilestoneFn,
} from "@/server/fns"
import ArrowDownIcon from "~icons/tabler/arrow-down"
import ArrowUpIcon from "~icons/tabler/arrow-up"
import CheckIcon from "~icons/tabler/check"
import SquarePenIcon from "~icons/tabler/edit"
import Trash2Icon from "~icons/tabler/trash"

/** Milestone row as the project page receives it from `listMilestonesFn`. */
export type MilestoneRow = {
  description: string
  doneCount: number
  id: string
  name: string
  status: string
  targetDate: string | null
  totalCount: number
}

/**
 * Ordered milestone list for one project: create, edit name/description/date,
 * complete, move up or down, and delete with a second confirming click.
 * Reorder is buttons only; drag-and-drop is out of this slice.
 */
export function ProjectMilestones({
  milestones,
  onChanged,
  onOpen,
  projectId,
}: {
  milestones: MilestoneRow[]
  onChanged: () => Promise<void>
  onOpen: (milestoneId: string) => void
  projectId: string
}) {
  const { t } = useI18n()
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [targetDate, setTargetDate] = React.useState<string | null>(null)
  const [editingId, setEditingId] = React.useState<string | null>(null)
  const [editName, setEditName] = React.useState("")
  const [editDescription, setEditDescription] = React.useState("")
  const [editDate, setEditDate] = React.useState<string | null>(null)
  const [confirmId, setConfirmId] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const statusLabel = (status: string) =>
    isMilestoneStatus(status) ? t(statusKey(status)) : status

  async function run(action: () => Promise<void>) {
    setPending(true)
    setError(null)
    try {
      await action()
      await onChanged()
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  function create() {
    const trimmed = name.trim()
    if (!trimmed) {
      setError(t("errors.milestone.nameRequired"))
      return
    }
    void run(async () => {
      await createMilestoneFn({
        data: {
          description: description.trim(),
          name: trimmed,
          projectId,
          targetDate,
        },
      })
      setName("")
      setDescription("")
      setTargetDate(null)
    })
  }

  function beginEdit(row: MilestoneRow) {
    setConfirmId(null)
    setEditingId(row.id)
    setEditName(row.name)
    setEditDescription(row.description)
    setEditDate(row.targetDate)
    setError(null)
  }

  function saveEdit(milestoneId: string) {
    const trimmed = editName.trim()
    if (!trimmed) {
      setError(t("errors.milestone.nameRequired"))
      return
    }
    void run(async () => {
      await updateMilestoneFn({
        data: {
          description: editDescription.trim(),
          milestoneId,
          name: trimmed,
          targetDate: editDate,
        },
      })
      setEditingId(null)
    })
  }

  function move(id: string, direction: -1 | 1) {
    const ids = milestones.map((row) => row.id)
    const index = ids.indexOf(id)
    const next = index + direction
    if (index < 0 || next < 0 || next >= ids.length) return
    const order = [...ids]
    const [moved] = order.splice(index, 1)
    if (!moved) return
    order.splice(next, 0, moved)
    void run(async () => {
      await reorderMilestonesFn({ data: { milestoneIds: order, projectId } })
    })
  }

  function remove(id: string) {
    if (confirmId !== id) {
      setConfirmId(id)
      return
    }
    void run(async () => {
      await deleteMilestoneFn({ data: { milestoneId: id } })
      setConfirmId(null)
      if (editingId === id) setEditingId(null)
    })
  }

  return (
    <section
      className="mt-6 border-t border-border pt-4"
      data-testid="project-milestones"
    >
      <h2 className="mb-2 text-xs font-medium">
        {t("project.milestones.title")}
      </h2>
      <div className="flex flex-col gap-2">
        <Input
          aria-label={t("project.milestones.name")}
          data-testid="milestone-name"
          disabled={pending}
          placeholder={t("project.milestones.namePlaceholder")}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault()
              create()
            }
          }}
        />
        <Input
          aria-label={t("project.milestones.description")}
          disabled={pending}
          placeholder={t("project.milestones.descriptionPlaceholder")}
          value={description}
          onChange={(event) => setDescription(event.currentTarget.value)}
        />
        <DatePicker
          align="end"
          aria-label={t("picker.targetDate")}
          data-testid="milestone-create-date"
          disabled={pending}
          fieldLabel={t("project.targetDate")}
          placeholder={t("project.noTargetDate")}
          value={targetDate}
          variant="outline"
          onApply={(value) => {
            setTargetDate(value)
            return true
          }}
        />
        <Button
          data-testid="milestone-create"
          disabled={pending || !name.trim()}
          size="default"
          type="button"
          onClick={create}
        >
          {t("project.milestones.create")}
        </Button>
      </div>
      {error ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {milestones.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {t("project.milestones.empty")}
        </p>
      ) : (
        <ul className="mt-3 flex flex-col gap-2">
          {milestones.map((milestone, index) => {
            const id = milestone.id
            const rowName = milestone.name
            const confirming = confirmId === id
            return (
              <Item
                key={id}
                data-testid="milestone-row"
                render={<li />}
                size="sm"
                variant="outline"
              >
                <ItemContent className="min-w-0">
                  <Link
                    className="flex min-w-0 items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                    params={{ projectId }}
                    search={{ milestone: id }}
                    to="/projects/$projectId"
                    onClick={() => onOpen(id)}
                  >
                    <span className="shrink-0 text-muted-foreground uppercase">
                      {statusLabel(milestone.status)}
                    </span>
                    <ItemTitle className="min-w-0 max-w-full">
                      <span className="truncate">{rowName}</span>
                    </ItemTitle>
                  </Link>
                  <ItemDescription>
                    {milestone.targetDate ?? t("project.noTargetDate")}
                  </ItemDescription>
                </ItemContent>
                <ItemActions className="shrink-0 self-start text-muted-foreground tabular-nums">
                  {t("project.progressCount", {
                    done: milestone.doneCount,
                    total: milestone.totalCount,
                  })}
                </ItemActions>
                <ItemFooter className="flex-wrap justify-start gap-1">
                  <IconButton
                    disabled={pending || index === 0}
                    label={t("project.milestones.moveUpNamed", {
                      name: rowName,
                    })}
                    onClick={() => move(id, -1)}
                  >
                    <ArrowUpIcon />
                  </IconButton>
                  <IconButton
                    disabled={pending || index === milestones.length - 1}
                    label={t("project.milestones.moveDownNamed", {
                      name: rowName,
                    })}
                    onClick={() => move(id, 1)}
                  >
                    <ArrowDownIcon />
                  </IconButton>
                  <IconButton
                    disabled={pending}
                    label={t("project.milestones.editNamed", { name: rowName })}
                    onClick={() => beginEdit(milestone)}
                  >
                    <SquarePenIcon />
                  </IconButton>
                  {milestone.status !== "completed" ? (
                    <IconButton
                      disabled={pending}
                      label={t("project.milestones.completeNamed", {
                        name: rowName,
                      })}
                      onClick={() =>
                        void run(async () => {
                          await completeMilestoneFn({
                            data: { milestoneId: id },
                          })
                        })
                      }
                    >
                      <CheckIcon />
                    </IconButton>
                  ) : null}
                  <IconButton
                    disabled={pending}
                    label={
                      confirming
                        ? t("project.milestones.deleteConfirmNamed", {
                            name: rowName,
                          })
                        : t("project.milestones.deleteNamed", { name: rowName })
                    }
                    variant={confirming ? "destructive" : "ghost"}
                    onClick={() => remove(id)}
                  >
                    <Trash2Icon />
                  </IconButton>
                </ItemFooter>
                {editingId === id ? (
                  <div className="flex basis-full flex-col gap-2">
                    <Input
                      aria-label={t("project.milestones.name")}
                      data-testid="milestone-edit-name"
                      disabled={pending}
                      value={editName}
                      onChange={(event) =>
                        setEditName(event.currentTarget.value)
                      }
                    />
                    <Input
                      aria-label={t("project.milestones.description")}
                      disabled={pending}
                      value={editDescription}
                      onChange={(event) =>
                        setEditDescription(event.currentTarget.value)
                      }
                    />
                    <DatePicker
                      align="end"
                      aria-label={t("picker.targetDate")}
                      data-testid="milestone-edit-date"
                      disabled={pending}
                      fieldLabel={t("project.targetDate")}
                      placeholder={t("project.noTargetDate")}
                      value={editDate}
                      variant="outline"
                      onApply={(value) => {
                        setEditDate(value)
                        return true
                      }}
                    />
                    <div className="flex gap-1">
                      <Button
                        disabled={pending || !editName.trim()}
                        size="default"
                        type="button"
                        onClick={() => saveEdit(id)}
                      >
                        {t("project.milestones.save")}
                      </Button>
                      <Button
                        disabled={pending}
                        size="default"
                        type="button"
                        variant="ghost"
                        onClick={() => setEditingId(null)}
                      >
                        {t("project.cancel")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </Item>
            )
          })}
        </ul>
      )}
    </section>
  )
}
