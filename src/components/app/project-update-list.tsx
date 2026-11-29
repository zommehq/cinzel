import { AgentBadge } from "@/components/app/member-identity"
import { Card, CardContent, CardHeader } from "@/components/ui/card"
import { useI18n } from "@/lib/i18n/context"
import { isProjectHealth } from "@/lib/project-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import { ProjectHealthBadge, toInstant } from "./project-health-badge"

/** One update as the list receives it; `createdAt` may arrive serialized. */
export type ProjectUpdateItem = {
  author: {
    id: string
    image?: string | null
    kind?: string
    name: string
  } | null
  body: string
  createdAt: Date | number | string
  health: string
  id: string
}

/**
 * Chronological feed of a project's updates, newest first as the server
 * orders them. Updates are append-only in the pilot, so rows carry no edit
 * or delete control.
 */
export function ProjectUpdateList({
  className,
  updates,
}: {
  className?: string
  updates: ProjectUpdateItem[]
}) {
  const { t } = useI18n()
  if (updates.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-muted-foreground">
        {t("project.noUpdates")}
      </p>
    )
  }
  return (
    <ol
      className={cn("flex flex-col gap-2", className)}
      data-project-updates=""
    >
      {updates.map((update) => (
        <ProjectUpdateRow key={update.id} update={update} />
      ))}
    </ol>
  )
}

/** A single update, shared by the feed and the "latest update" block. */
export function ProjectUpdateRow({
  className,
  update,
}: {
  className?: string
  update: ProjectUpdateItem
}) {
  const { t, formatDateTime } = useI18n()
  const hydrated = useHydrated()
  const createdAt = toInstant(update.createdAt) ?? new Date(0)
  const health = isProjectHealth(update.health) ? update.health : "none"
  return (
    <li className={className} data-project-update={update.id}>
      <Card size="sm">
        <CardHeader className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <ProjectHealthBadge showAge={false} state={health} />
          <span className="text-muted-foreground">·</span>
          <span className="font-medium text-foreground">
            {update.author?.name || t("inbox.someone")}
          </span>
          <AgentBadge member={update.author} />
          {/* Browser timezone: formatted only after hydration. */}
          {hydrated ? (
            <time
              className="text-muted-foreground"
              dateTime={createdAt.toISOString()}
            >
              {formatDateTime(createdAt)}
            </time>
          ) : null}
        </CardHeader>
        <CardContent>
          <p className="whitespace-pre-wrap text-xs/relaxed text-foreground">
            {update.body}
          </p>
        </CardContent>
      </Card>
    </li>
  )
}
