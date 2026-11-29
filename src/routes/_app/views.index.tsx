import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import { useMemo, useState } from "react"
import { IconButton } from "@/components/app/icon-button"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { ListEmpty } from "@/components/app/my-issues-groups"
import { PageHeader } from "@/components/app/page-header"
import {
  SaveViewDialog,
  visibilityKey,
} from "@/components/app/save-view-dialog"
import { Button } from "@/components/ui/button"
import { Chip } from "@/components/ui/chip"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import { type ViewsTab, viewsTabs } from "@/lib/preference-fields"
import { useKeyPlatform } from "@/lib/shortcut-mode-context"
import { localizeKeys } from "@/lib/shortcuts"
import { favoriteViewFn, listViewsFn, unfavoriteViewFn } from "@/server/fns"
import FolderIcon from "~icons/tabler/folder"
import ListIcon from "~icons/tabler/list"
import PlusIcon from "~icons/tabler/plus"
import StarIcon from "~icons/tabler/star"

const appRoute = getRouteApi("/_app")

type ViewsSearch = { tab?: ViewsTab }
type SavedView = Awaited<ReturnType<typeof listViewsFn>>[number]

/**
 * Favorites stand alone (BR-PAR-045). The rest keep the server order
 * (name, then createdAt — BR-PAR-046) inside each visibility
 * (BR-PAR-043/044). A favorite is not repeated in its visibility group.
 */
const groups = ["favorites", "workspace", "team", "personal"] as const
type ViewGroup = (typeof groups)[number]

const groupKey: Record<ViewGroup, MessageKey> = {
  favorites: "views.group.favorites",
  personal: "views.group.personal",
  team: "views.group.team",
  workspace: "views.group.workspace",
}

const tabKey: Record<ViewsTab, MessageKey> = {
  issues: "views.tab.issues",
  projects: "views.tab.projects",
}

function isViewsTab(value: string): value is ViewsTab {
  return (viewsTabs as readonly string[]).includes(value)
}

function groupOf(view: SavedView): ViewGroup {
  if (view.favorite) return "favorites"
  if (view.visibility === "workspace") return "workspace"
  if (view.visibility === "team") return "team"
  return "personal"
}

export const Route = createFileRoute("/_app/views/")({
  component: ViewsIndexPage,
  loader: async () => ({ views: await listViewsFn() }),
  validateSearch: (search: Record<string, unknown>): ViewsSearch =>
    typeof search.tab === "string" && isViewsTab(search.tab)
      ? { tab: search.tab }
      : {},
})

function ViewsIndexPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const { shell } = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()
  const keyPlatform = useKeyPlatform()
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const tab: ViewsTab = search.tab ?? "issues"
  const views = data.views
  const byGroup = useMemo(() => {
    const buckets: Record<ViewGroup, SavedView[]> = {
      favorites: [],
      personal: [],
      team: [],
      workspace: [],
    }
    for (const view of views) buckets[groupOf(view)].push(view)
    return buckets
  }, [views])
  const teams =
    !shell.authenticated || shell.needsWorkspace
      ? []
      : shell.teams.map((team) => ({
          id: team.id,
          key: team.key,
          name: team.name,
        }))

  const setTab = (value: string) => {
    if (!isViewsTab(value) || value === tab) return
    void navigate({
      search: value === "issues" ? {} : { tab: value },
      to: "/views",
    })
  }

  /** The header dialog owns the popover; the empty state reuses its trigger. */
  function openCreate() {
    document
      .querySelector<HTMLButtonElement>("[data-testid=save-view-trigger]")
      ?.click()
  }

  async function toggleFavorite(view: SavedView) {
    setPendingId(view.id)
    setActionError(null)
    try {
      const payload = { data: { viewId: view.id } }
      if (view.favorite) await unfavoriteViewFn(payload)
      else await favoriteViewFn(payload)
      await router.invalidate({ sync: true })
    } catch (error) {
      setActionError(translateError(error, t))
    } finally {
      setPendingId(null)
    }
  }

  return (
    <div className="flex min-h-full flex-col" data-testid="views-index">
      <PageHeader
        actions={<SaveViewDialog mode="save" query={{}} teams={teams} />}
        className="max-sm:[&_[data-slot=page-header-actions]]:w-full max-sm:[&_[data-slot=page-header-actions]]:min-w-0 max-sm:[&_[data-slot=page-header-actions]]:shrink"
        crumbs={[{ label: t("views.title") }]}
        tabs={
          <Tabs
            onValueChange={(value) => {
              if (typeof value === "string") setTab(value)
            }}
            value={tab}
          >
            <TabsList aria-label={t("views.tabsAria")}>
              {viewsTabs.map((value) => (
                <TabsTrigger
                  data-testid={`views-tab-${value}`}
                  key={value}
                  value={value}
                >
                  {t(tabKey[value])}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
      />
      {actionError ? (
        <p className="px-3 py-2 text-destructive text-xs" role="alert">
          {actionError}
        </p>
      ) : null}
      {tab === "issues" && views.length === 0 ? (
        <ListEmpty
          action={
            <Button
              data-testid="views-index-create"
              onClick={openCreate}
              type="button"
            >
              <PlusIcon data-icon="inline-start" />
              {t("views.emptyAction")}
            </Button>
          }
          description={t("views.emptyHint", {
            keys: localizeKeys("⌥V", keyPlatform),
          })}
          icon={ListIcon}
          title={t("views.empty")}
        />
      ) : null}
      {tab === "issues" && views.length > 0 ? (
        <div className="flex flex-col">
          {groups.map((name) =>
            byGroup[name].length > 0 ? (
              <section data-testid={`views-group-${name}`} key={name}>
                <header className="flex h-9 items-center gap-2 px-3 text-muted-foreground text-xs/relaxed">
                  <span className="font-medium text-foreground">
                    {t(groupKey[name])}
                  </span>
                  <span className="tabular-nums">{byGroup[name].length}</span>
                </header>
                <div className="divide-y divide-border border-border border-y">
                  {byGroup[name].map((view) => (
                    <ViewIndexRow
                      key={view.id}
                      onToggle={toggleFavorite}
                      pending={pendingId === view.id}
                      view={view}
                    />
                  ))}
                </div>
              </section>
            ) : null,
          )}
        </div>
      ) : null}
      {tab === "projects" ? (
        <ListEmpty
          description={t("views.projectsEmpty")}
          icon={FolderIcon}
          title={t("views.projectsEmptyTitle")}
        />
      ) : null}
    </div>
  )
}

function ViewIndexRow({
  onToggle,
  pending,
  view,
}: {
  pending: boolean
  view: SavedView
  onToggle: (view: SavedView) => void
}) {
  const { t } = useI18n()
  const owner = view.owner
  return (
    <div
      className="flex h-10 items-center gap-2 px-3"
      data-testid="views-index-row"
    >
      <IconButton
        aria-pressed={view.favorite ? "true" : "false"}
        data-testid="views-index-favorite"
        disabled={pending}
        label={view.favorite ? t("views.unfavorite") : t("views.favorite")}
        onClick={() => onToggle(view)}
        side="bottom"
      >
        <StarIcon
          className="*:fill-[inherit]"
          fill={view.favorite ? "currentColor" : "none"}
        />
      </IconButton>
      <Link
        className="min-w-0 flex-1 truncate font-medium text-xs/relaxed text-foreground hover:underline"
        params={{ viewId: view.id }}
        to="/views/$viewId"
      >
        {view.name}
      </Link>
      <Chip variant="project">{t(visibilityKey[view.visibility])}</Chip>
      {owner ? (
        <>
          <MemberAvatar decorative={false} member={owner} size="xs" />
          <AgentBadge member={owner} />
        </>
      ) : null}
    </div>
  )
}
