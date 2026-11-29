import { Link } from "@tanstack/react-router"
import { IconButton } from "@/components/app/icon-button"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { relativeTime } from "@/components/app/notification-row"
import { Chip, ChipLabel } from "@/components/ui/chip"
import { artifactKindKey } from "@/lib/artifact-fields"
import { useI18n } from "@/lib/i18n/context"
import { useHydrated } from "@/lib/use-hydrated"
import { cn } from "@/lib/utils"
import type { listArtifactsFn } from "@/server/fns"
import RotateCcwIcon from "~icons/tabler/rotate"
import { VirtualList } from "./virtual-list"

export type ArtifactSummary = Awaited<
  ReturnType<typeof listArtifactsFn>
>["items"][number]

export function ArtifactList({
  deleted,
  items,
  onRestore,
  restoringId,
}: {
  deleted?: boolean
  items: ArtifactSummary[]
  onRestore?: (artifactId: string) => void
  restoringId?: string | null
}) {
  return (
    <div data-testid="artifact-list">
      {/* Paged lists ("load more" grows them without bound) mount only the
          rows near the visible window. Rows divide only from a row before
          them: the window's spacers sit between the list border and the
          rows, where `divide-y` would draw a doubled edge. */}
      <ul className="m-0 list-none border-y border-border p-0">
        <VirtualList
          estimateSize={40}
          items={items}
          keyOf={(item) => item.id}
          renderItem={(item, index) => (
            <ArtifactRow
              deleted={deleted}
              divided={index > 0}
              item={item}
              onRestore={onRestore}
              restoringId={restoringId}
            />
          )}
          spacer="li"
        />
      </ul>
    </div>
  )
}

export function ArtifactRow({
  deleted,
  divided,
  item,
  onRestore,
  restoringId,
}: {
  deleted?: boolean
  /** Draws the divider above the row (every row but the list's first). */
  divided?: boolean
  item: ArtifactSummary
  onRestore?: (artifactId: string) => void
  restoringId?: string | null
}) {
  const { locale, t } = useI18n()
  const hydrated = useHydrated()
  const updatedAt = new Date(item.updatedAt)

  return (
    <li
      className={cn(
        "flex h-10 items-center gap-2 border-border px-3",
        divided && "border-t",
      )}
      data-testid="artifact-row"
    >
      <Chip className="max-w-32" variant="project">
        <ChipLabel>{t(artifactKindKey(item.kind))}</ChipLabel>
      </Chip>
      {deleted ? (
        <span className="min-w-48 flex-1 truncate text-xs/relaxed font-medium text-foreground">
          {item.title}
        </span>
      ) : (
        <Link
          className="min-w-48 flex-1 truncate text-xs/relaxed font-medium text-foreground hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:outline-none"
          params={{ artifactId: item.id }}
          to="/documents/$artifactId"
        >
          {item.title}
        </Link>
      )}
      {item.owner ? (
        <>
          <MemberAvatar decorative={false} member={item.owner} size="xs" />
          <AgentBadge member={item.owner} />
        </>
      ) : null}
      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
        {item.projects.slice(0, 2).map((project) => (
          <Chip
            key={project.id}
            className="max-w-28"
            title={project.name}
            variant="project"
          >
            <ChipLabel>{project.name}</ChipLabel>
          </Chip>
        ))}
        {item.projects.length > 2 ? (
          <span className="text-xs text-muted-foreground">
            +{item.projects.length - 2}
          </span>
        ) : null}
      </div>
      <div className="w-32 shrink-0 text-right text-xs text-muted-foreground">
        {hydrated ? (
          <time dateTime={updatedAt.toISOString()}>
            {t("artifacts.updatedAt", {
              time: relativeTime(updatedAt, new Date(), locale),
            })}
          </time>
        ) : null}
      </div>
      {deleted && onRestore ? (
        <IconButton
          data-testid={`artifact-restore-${item.id}`}
          disabled={restoringId === item.id}
          label={t("artifacts.restore")}
          size="icon-sm"
          onClick={() => onRestore(item.id)}
        >
          <RotateCcwIcon />
        </IconButton>
      ) : null}
    </li>
  )
}
