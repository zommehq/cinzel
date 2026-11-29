import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import { useI18n } from "@/lib/i18n/context"
import { isProjectHealth } from "@/lib/project-fields"
import { useHydrated } from "@/lib/use-hydrated"
import { ProjectHealthBadge, toInstant } from "./project-health-badge"
import type { ProjectUpdateItem } from "./project-update-list"

/**
 * One project update as a card: health icon, author avatar, date and body.
 * Updates stay append-only, so the card has no edit or delete control.
 */
export function ProjectUpdateCard({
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
  const authorName = update.author?.name || t("inbox.someone")
  return (
    <li className={className} data-project-update={update.id}>
      <Card size="sm">
        <CardHeader className="flex items-start gap-2">
          <MemberAvatar
            decorative={false}
            member={{ ...update.author, name: authorName }}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <CardTitle>{authorName}</CardTitle>
              <AgentBadge member={update.author} />
              {/* Browser timezone: formatted only after hydration. */}
              {hydrated ? (
                <CardDescription>
                  <time dateTime={createdAt.toISOString()}>
                    {formatDateTime(createdAt)}
                  </time>
                </CardDescription>
              ) : null}
            </div>
            <ProjectHealthBadge
              className="mt-1"
              showAge={false}
              state={health}
            />
          </div>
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

/** Newest-first feed. Empty copy matches the previous list. */
export function ProjectUpdateFeed({
  updates,
}: {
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
    <ol className="flex flex-col gap-2" data-project-updates="">
      {updates.map((update) => (
        <ProjectUpdateCard key={update.id} update={update} />
      ))}
    </ol>
  )
}
