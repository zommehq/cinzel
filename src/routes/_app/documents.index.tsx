import { createFileRoute, useRouter } from "@tanstack/react-router"
import { useEffect, useMemo, useRef, useState } from "react"
import { ArtifactCreateDialog } from "@/components/app/artifact-create-dialog"
import {
  ArtifactList,
  type ArtifactSummary,
} from "@/components/app/artifact-list"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import { PageHeader } from "@/components/app/page-header"
import { Button } from "@/components/ui/button"
import { Chip } from "@/components/ui/chip"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  ARTIFACT_KINDS,
  ARTIFACT_STATUSES,
  type ArtifactKind,
  type ArtifactStatus,
  artifactKindKey,
  artifactStatusKey,
} from "@/lib/artifact-fields"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { listArtifactsFn, restoreArtifactFn } from "@/server/fns"
import FolderIcon from "~icons/tabler/folder"
import PlusIcon from "~icons/tabler/plus"
import SearchIcon from "~icons/tabler/search"

type DocumentsSearch = {
  deleted?: boolean
  kind?: ArtifactKind
  q?: string
  status?: ArtifactStatus
}

type ArtifactPage = Awaited<ReturnType<typeof listArtifactsFn>>
type ArtifactCursor = NonNullable<ArtifactPage["nextCursor"]>

interface ArtifactListIdentity {
  deleted: boolean
  kind?: ArtifactKind
  q?: string
  status?: ArtifactStatus
}

interface ExtraArtifactPage {
  identityKey: string
  items: ArtifactSummary[]
  nextCursor: ArtifactCursor | null
  ready: boolean
}

function artifactListIdentityKey(identity: ArtifactListIdentity): string {
  return JSON.stringify([
    identity.deleted,
    identity.kind,
    identity.status,
    identity.q?.trim() || undefined,
  ])
}

function isArtifactKind(value: unknown): value is ArtifactKind {
  return (
    typeof value === "string" && ARTIFACT_KINDS.some((kind) => kind === value)
  )
}

function isArtifactStatus(value: unknown): value is ArtifactStatus {
  return (
    typeof value === "string" &&
    ARTIFACT_STATUSES.some((status) => status === value)
  )
}

function searchText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function normalizeSearch(search: DocumentsSearch): DocumentsSearch {
  return {
    ...(search.deleted ? { deleted: true } : {}),
    ...(search.kind ? { kind: search.kind } : {}),
    ...(search.status ? { status: search.status } : {}),
    ...(search.q ? { q: search.q } : {}),
  }
}

export const Route = createFileRoute("/_app/documents/")({
  component: DocumentsIndexPage,
  loader: async ({ deps }) => {
    const page = await listArtifactsFn({
      data: {
        deleted: deps.deleted,
        kind: deps.kind,
        limit: 50,
        query: deps.q?.trim() || undefined,
        status: deps.status,
      },
    })
    return { ...page, ...deps, deleted: deps.deleted === true }
  },
  loaderDeps: ({ search }: { search: DocumentsSearch }) => ({
    deleted: search.deleted,
    kind: search.kind,
    q: search.q,
    status: search.status,
  }),
  validateSearch: (search: Record<string, unknown>): DocumentsSearch =>
    normalizeSearch({
      deleted: search.deleted === true,
      kind: isArtifactKind(search.kind) ? search.kind : undefined,
      q: searchText(search.q),
      status: isArtifactStatus(search.status) ? search.status : undefined,
    }),
})

function DocumentsEmpty({
  action,
  description,
  title,
}: {
  action?: React.ReactNode
  description?: string
  title: string
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FolderIcon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description ? (
          <EmptyDescription>{description}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      {action}
    </Empty>
  )
}

function DocumentsIndexPage() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const { t } = useI18n()
  const [openCreate, setOpenCreate] = useState(false)
  const [queryDraft, setQueryDraft] = useState(search.q ?? "")
  const [moreError, setMoreError] = useState<string | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)
  const [restoringId, setRestoringId] = useState<string | null>(null)
  const [extra, setExtra] = useState<ExtraArtifactPage>({
    identityKey: "",
    items: [],
    nextCursor: null,
    ready: false,
  })
  const pageEpoch = useRef(0)

  const kindOptions: PickerChoice[] = ARTIFACT_KINDS.map((value) => ({
    label: t(artifactKindKey(value)),
    value,
  }))
  const statusOptions: PickerChoice[] = ARTIFACT_STATUSES.map((value) => ({
    label: t(artifactStatusKey(value)),
    value,
  }))

  const loadedIdentityKey = artifactListIdentityKey(data)
  const searchIdentityKey = artifactListIdentityKey({
    ...search,
    deleted: search.deleted === true,
  })
  const currentSearchLoaded = loadedIdentityKey === searchIdentityKey
  const items = useMemo(
    () => [
      ...data.items,
      ...(extra.identityKey === loadedIdentityKey ? extra.items : []),
    ],
    [data.items, extra, loadedIdentityKey],
  )
  const nextCursor = ((): ArtifactCursor | null => {
    if (!currentSearchLoaded) return null
    if (extra.identityKey !== loadedIdentityKey) return data.nextCursor
    return extra.ready ? extra.nextCursor : data.nextCursor
  })()
  const hasLoadedFilters = Boolean(data.kind || data.status || data.q?.trim())
  const inTrash = search.deleted === true
  const loadedInTrash = data.deleted

  // A new loader result replaces the accumulated extra pages.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the loader result only
  useEffect(() => {
    pageEpoch.current += 1
    setExtra({
      identityKey: artifactListIdentityKey(data),
      items: [],
      nextCursor: data.nextCursor,
      ready: true,
    })
    setMoreError(null)
    setLoadingMore(false)
    setQueryDraft(search.q ?? "")
  }, [data])

  function updateSearch(next: DocumentsSearch) {
    pageEpoch.current += 1
    setExtra({ identityKey: "", items: [], nextCursor: null, ready: false })
    setLoadingMore(false)
    void navigate({ replace: true, search: normalizeSearch(next) })
  }

  async function loadMore() {
    const pageData = data
    const identityKey = loadedIdentityKey
    if (identityKey !== searchIdentityKey) return
    const cursor = nextCursor
    if (!cursor || loadingMore) return
    const requestEpoch = pageEpoch.current
    setLoadingMore(true)
    setMoreError(null)
    try {
      const page = await listArtifactsFn({
        data: {
          cursor,
          deleted: pageData.deleted,
          kind: pageData.kind,
          limit: 50,
          query: pageData.q?.trim() || undefined,
          status: pageData.status,
        },
      })
      if (requestEpoch !== pageEpoch.current) return
      setExtra((currentExtra) => ({
        identityKey,
        items: [
          ...(currentExtra.identityKey === identityKey
            ? currentExtra.items
            : []),
          ...page.items,
        ],
        nextCursor: page.nextCursor,
        ready: true,
      }))
    } catch (cause) {
      if (requestEpoch === pageEpoch.current) {
        setMoreError(translateError(cause, t))
      }
    } finally {
      if (requestEpoch === pageEpoch.current) setLoadingMore(false)
    }
  }

  async function restore(artifactId: string) {
    setRestoringId(artifactId)
    setRestoreError(null)
    try {
      await restoreArtifactFn({ data: { artifactId } })
      await router.invalidate({ sync: true })
    } catch (cause) {
      setRestoreError(translateError(cause, t))
    } finally {
      setRestoringId(null)
    }
  }

  const newButton = (
    <Button onClick={() => setOpenCreate(true)} type="button">
      <PlusIcon data-icon="inline-start" />
      {t("artifacts.new")}
    </Button>
  )

  return (
    <div className="flex min-h-full flex-col" data-testid="documents-index">
      <PageHeader
        textActions={!loadedInTrash ? newButton : null}
        crumbs={[{ label: t("artifacts.title") }]}
        tabs={
          <div className="flex flex-wrap items-center gap-2 px-3 py-1.5">
            <Tabs
              value={inTrash ? "trash" : "current"}
              onValueChange={(value) => {
                if (value === "trash") {
                  updateSearch({ ...search, deleted: true })
                } else if (value === "current") {
                  updateSearch({ ...search, deleted: undefined })
                }
              }}
            >
              <TabsList aria-label={t("artifacts.listModes")}>
                <TabsTrigger value="current">
                  {t("artifacts.current")}
                </TabsTrigger>
                <TabsTrigger data-testid="documents-trash-tab" value="trash">
                  {t("artifacts.trash")}
                </TabsTrigger>
              </TabsList>
            </Tabs>
            <OptionPicker
              aria-label={t("artifacts.filterKind")}
              className="w-28"
              data-testid="artifact-kind-filter"
              onSelect={(value) => {
                if (!isArtifactKind(value)) return false
                updateSearch({ ...search, kind: value })
                return true
              }}
              options={kindOptions}
              placeholder={t("artifacts.filterKind")}
              value={search.kind ?? null}
            />
            <OptionPicker
              aria-label={t("artifacts.filterStatus")}
              className="w-32"
              data-testid="artifact-status-filter"
              onSelect={(value) => {
                if (!isArtifactStatus(value)) return false
                updateSearch({ ...search, status: value })
                return true
              }}
              options={statusOptions}
              placeholder={t("artifacts.filterStatus")}
              value={search.status ?? null}
            />
            <div className="relative min-w-40 flex-1 sm:max-w-64">
              <SearchIcon
                aria-hidden="true"
                className="size-4 absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                aria-label={t("artifacts.search")}
                className="pl-7"
                data-testid="artifact-search"
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setQueryDraft(value)
                  updateSearch({ ...search, q: value || undefined })
                }}
                placeholder={t("artifacts.search")}
                type="search"
                value={queryDraft}
              />
            </div>
            {search.kind ? (
              <Chip
                onRemove={() => updateSearch({ ...search, kind: undefined })}
                removeLabel={t("issues.removeFilter", {
                  name: t("artifacts.kindLabel"),
                })}
                variant="filter"
              >
                {t(artifactKindKey(search.kind))}
              </Chip>
            ) : null}
            {search.status ? (
              <Chip
                onRemove={() => updateSearch({ ...search, status: undefined })}
                removeLabel={t("issues.removeFilter", {
                  name: t("artifacts.statusLabel"),
                })}
                variant="filter"
              >
                {t(artifactStatusKey(search.status))}
              </Chip>
            ) : null}
          </div>
        }
      />
      {items.length === 0 && loadedInTrash && !hasLoadedFilters ? (
        <DocumentsEmpty
          description={t("artifacts.trashEmptyDescription")}
          title={t("artifacts.trashEmpty")}
        />
      ) : null}
      {items.length === 0 && loadedInTrash && hasLoadedFilters ? (
        <DocumentsEmpty title={t("artifacts.trashEmptyFiltered")} />
      ) : null}
      {items.length === 0 && !loadedInTrash && !hasLoadedFilters ? (
        <DocumentsEmpty
          action={newButton}
          description={t("artifacts.emptyDescription")}
          title={t("artifacts.empty")}
        />
      ) : null}
      {items.length === 0 && !loadedInTrash && hasLoadedFilters ? (
        <DocumentsEmpty title={t("artifacts.emptyFiltered")} />
      ) : null}
      {items.length > 0 ? (
        <ArtifactList
          deleted={loadedInTrash}
          items={items}
          onRestore={
            loadedInTrash ? (artifactId) => void restore(artifactId) : undefined
          }
          restoringId={restoringId}
        />
      ) : null}
      {restoreError ? (
        <p className="px-3 py-2 text-xs text-destructive" role="alert">
          {restoreError}
        </p>
      ) : null}
      {moreError ? (
        <p className="px-3 py-2 text-xs text-destructive" role="alert">
          {moreError}
        </p>
      ) : null}
      {nextCursor ? (
        <div className="flex justify-center px-3 py-3">
          <Button
            disabled={loadingMore}
            onClick={() => void loadMore()}
            type="button"
            variant="outline"
          >
            {t("artifacts.loadMore")}
          </Button>
        </div>
      ) : null}
      {!loadedInTrash ? (
        <ArtifactCreateDialog open={openCreate} onOpenChange={setOpenCreate} />
      ) : null}
    </div>
  )
}
