import {
  createFileRoute,
  getRouteApi,
  Link,
  useRouter,
} from "@tanstack/react-router"
import * as React from "react"
import { ArtifactCreateDialog } from "@/components/app/artifact-create-dialog"
import {
  ArtifactList,
  type ArtifactSummary,
} from "@/components/app/artifact-list"
import { AttachmentPanel } from "@/components/app/attachment-panel"
import { CollabDescription } from "@/components/app/collab-description"
import { IconButton } from "@/components/app/icon-button"
import { InitiativeUpdateComposer } from "@/components/app/initiative-update-composer"
import {
  DatePicker,
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import {
  AgentBadge,
  MemberAvatar,
  memberPickerChoice,
} from "@/components/app/member-identity"
import { PageHeader } from "@/components/app/page-header"
import { PriorityIcon } from "@/components/app/priority-icon"
import { ProjectHealthBadge } from "@/components/app/project-health-badge"
import { ProjectTimeline } from "@/components/app/project-timeline"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card"
import { Chip } from "@/components/ui/chip"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { RichEditor } from "@/components/ui/rich-editor"
import { loadCollabEnabled } from "@/lib/collab-config"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import {
  type InitiativeStatus,
  initiativeStatuses,
  isClosedInitiativeStatus,
  isInitiativeStatus,
  statusKey,
} from "@/lib/initiative-fields"
import {
  type IssuePriority,
  isIssuePriority,
  issuePriorities,
  priorityKey,
} from "@/lib/issue-fields"
import {
  isProjectStatus,
  type ProjectHealthState,
  statusKey as projectStatusKey,
} from "@/lib/project-fields"
import { useHydrated } from "@/lib/use-hydrated"
import {
  getInitiativeFn,
  linkInitiativeProjectFn,
  listArtifactsFn,
  listInitiativeUpdatesFn,
  listMembersFn,
  listProjectsFn,
  unlinkInitiativeProjectFn,
  updateInitiativeFn,
} from "@/server/fns"
import CalendarIcon from "~icons/tabler/calendar"
import CompassIcon from "~icons/tabler/compass"
import FileTextIcon from "~icons/tabler/file-text"
import PlusIcon from "~icons/tabler/plus"
import UnlinkIcon from "~icons/tabler/unlink"

const appRoute = getRouteApi("/_app")

export const Route = createFileRoute("/_app/initiatives/$initiativeId")({
  component: InitiativeDetailPage,
  loader: async ({ params }) => {
    const [initiative, members, projects, updates, artifacts, collabEnabled] =
      await Promise.all([
        getInitiativeFn({ data: { initiativeId: params.initiativeId } }),
        listMembersFn(),
        listProjectsFn(),
        listInitiativeUpdatesFn({
          data: { initiativeId: params.initiativeId },
        }),
        listArtifactsFn({
          data: { initiativeId: params.initiativeId, limit: 50 },
        }),
        loadCollabEnabled(),
      ])
    return {
      artifacts,
      collabEnabled,
      initiative,
      members,
      projects,
      updates,
    }
  },
  remountDeps: ({ params }) => params.initiativeId,
})

type InitiativeArtifactPage = Awaited<ReturnType<typeof listArtifactsFn>>
type InitiativeArtifactCursor = NonNullable<
  InitiativeArtifactPage["nextCursor"]
>

function healthOf(value: string): ProjectHealthState {
  if (
    value === "on_track" ||
    value === "at_risk" ||
    value === "off_track" ||
    value === "none" ||
    value === "missing_update" ||
    value === "not_expected"
  ) {
    return value
  }
  return "none"
}

function EmptyBlock({
  action,
  description,
  icon,
  title,
}: {
  action?: React.ReactNode
  description?: string
  icon: React.ReactNode
  title: string
}) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        {description ? (
          <EmptyDescription>{description}</EmptyDescription>
        ) : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  )
}

function InitiativeDetailPage() {
  const data = Route.useLoaderData()
  const context = appRoute.useRouteContext()
  const router = useRouter()
  const { t } = useI18n()
  const [error, setError] = React.useState<string | null>(null)
  const [linkError, setLinkError] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState(false)
  const [composing, setComposing] = React.useState(false)
  const initiative = data.initiative
  const [artifactDialogOpen, setArtifactDialogOpen] = React.useState(false)
  const [extraArtifacts, setExtraArtifacts] = React.useState<ArtifactSummary[]>(
    [],
  )
  const [artifactCursor, setArtifactCursor] =
    React.useState<InitiativeArtifactCursor | null>(data.artifacts.nextCursor)
  const [artifactLoadingMore, setArtifactLoadingMore] = React.useState(false)
  const [artifactError, setArtifactError] = React.useState<string | null>(null)
  const artifactPageEpoch = React.useRef(0)
  const initiativeArtifacts = [...data.artifacts.items, ...extraArtifacts]
  // A fresh first page (reload, invalidate) drops every extra page.
  const firstPage = React.useRef(data.artifacts)
  React.useEffect(() => {
    if (firstPage.current === data.artifacts) return
    firstPage.current = data.artifacts
    artifactPageEpoch.current += 1
    setExtraArtifacts([])
    setArtifactCursor(data.artifacts.nextCursor)
    setArtifactError(null)
    setArtifactLoadingMore(false)
  }, [data.artifacts])

  async function loadMoreArtifacts() {
    const cursor = artifactCursor
    if (!cursor || artifactLoadingMore) return
    const requestEpoch = artifactPageEpoch.current
    setArtifactLoadingMore(true)
    setArtifactError(null)
    try {
      const page = await listArtifactsFn({
        data: { cursor, initiativeId: initiative.id, limit: 50 },
      })
      if (requestEpoch !== artifactPageEpoch.current) return
      setExtraArtifacts((items) => [...items, ...page.items])
      setArtifactCursor(page.nextCursor)
    } catch (cause) {
      if (requestEpoch === artifactPageEpoch.current) {
        setArtifactError(translateError(cause, t))
      }
    } finally {
      if (requestEpoch === artifactPageEpoch.current) {
        setArtifactLoadingMore(false)
      }
    }
  }
  const closed = isClosedInitiativeStatus(initiative.status)
  const [name, setName] = React.useState(initiative.name)
  const [description, setDescription] = React.useState(
    initiative.description ?? "",
  )
  const [descriptionConflict, setDescriptionConflict] = React.useState(false)
  const [descriptionRemoteChanged, setDescriptionRemoteChanged] =
    React.useState(false)
  const [descriptionActionPending, setDescriptionActionPending] =
    React.useState(false)
  // Follow the server only when its value changes (after a save/invalidate),
  // so typing is never overwritten by a reload of the same value.
  const serverName = React.useRef(initiative.name)
  const serverDescription = React.useRef(initiative.description ?? "")
  const descriptionBaseHash = React.useRef(initiative.descriptionHash)
  const freshDescription = React.useRef<{
    description: string
    hash: string | null
    staleDescription: string
    staleHash: string
  } | null>(null)
  const mounted = React.useRef(true)
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  React.useEffect(() => {
    const nextName = initiative.name
    const nextDescription = initiative.description ?? ""
    if (nextName !== serverName.current) {
      serverName.current = nextName
      setName(nextName)
    }
    const fresh = freshDescription.current
    if (fresh) {
      if (
        nextDescription === fresh.description &&
        (fresh.hash === null || initiative.descriptionHash === fresh.hash)
      ) {
        freshDescription.current = null
      } else if (
        nextDescription === fresh.staleDescription &&
        initiative.descriptionHash === fresh.staleHash
      ) {
        return
      } else {
        freshDescription.current = null
      }
    }
    if (
      nextDescription === serverDescription.current &&
      initiative.descriptionHash === descriptionBaseHash.current
    ) {
      return
    }
    const draftDirty = description.trim() !== serverDescription.current
    if (draftDirty) {
      setDescriptionRemoteChanged(true)
      return
    }
    serverDescription.current = nextDescription
    descriptionBaseHash.current = initiative.descriptionHash
    setDescription(nextDescription)
    setDescriptionRemoteChanged(false)
    setDescriptionConflict(false)
  }, [
    description,
    initiative.description,
    initiative.descriptionHash,
    initiative.name,
  ])
  // Server trims; the editor can end in blank lines.
  const descriptionDirty = description.trim() !== serverDescription.current

  async function save(patch: {
    description?: string
    name?: string
    ownerUserId?: string | null
    priority?: string
    status?: InitiativeStatus
    targetDate?: string | null
  }) {
    setPending(true)
    setError(null)
    try {
      await updateInitiativeFn({
        data: {
          initiativeId: initiative.id,
          ...patch,
          ...(patch.description !== undefined
            ? { expectedDescriptionHash: descriptionBaseHash.current }
            : {}),
        },
      })
      if (!mounted.current) return false
      if (patch.description !== undefined) {
        serverDescription.current = patch.description.trim()
        freshDescription.current = {
          description: patch.description.trim(),
          hash: null,
          staleDescription: initiative.description ?? "",
          staleHash: initiative.descriptionHash,
        }
        setDescriptionConflict(false)
        setDescriptionRemoteChanged(false)
      }
      await router.invalidate({ sync: true })
      if (!mounted.current) return false
      return true
    } catch (cause) {
      if (!mounted.current) return false
      if (
        cause instanceof Error &&
        cause.message === "errors.common.staleContent"
      ) {
        setDescriptionConflict(true)
      }
      setError(translateError(cause, t))
      return false
    } finally {
      if (mounted.current) setPending(false)
    }
  }

  async function reloadDescription() {
    if (pending || descriptionActionPending) return
    setDescriptionActionPending(true)
    try {
      const latest = await getInitiativeFn({
        data: { initiativeId: initiative.id },
      })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.description ?? "",
        hash: latest.descriptionHash,
        staleDescription: initiative.description ?? "",
        staleHash: initiative.descriptionHash,
      }
      serverDescription.current = latest.description ?? ""
      descriptionBaseHash.current = latest.descriptionHash
      setDescription(latest.description ?? "")
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      setError(null)
    } catch (cause) {
      if (!mounted.current) return
      setError(translateError(cause, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  async function saveDescriptionAnyway() {
    if (pending || descriptionActionPending) return
    setDescriptionActionPending(true)
    const draft = description
    try {
      const latest = await getInitiativeFn({
        data: { initiativeId: initiative.id },
      })
      if (!mounted.current) return
      freshDescription.current = {
        description: latest.description ?? "",
        hash: latest.descriptionHash,
        staleDescription: initiative.description ?? "",
        staleHash: initiative.descriptionHash,
      }
      serverDescription.current = latest.description ?? ""
      descriptionBaseHash.current = latest.descriptionHash
      setDescriptionRemoteChanged(false)
      setDescriptionConflict(false)
      if (!mounted.current) return
      await save({ description: draft })
    } catch (cause) {
      if (!mounted.current) return
      setError(translateError(cause, t))
    } finally {
      if (mounted.current) setDescriptionActionPending(false)
    }
  }

  const initiativePriority: IssuePriority = isIssuePriority(initiative.priority)
    ? initiative.priority
    : "none"
  const statusOptions: PickerChoice[] = initiativeStatuses.map((value) => ({
    label: t(statusKey(value)),
    value,
  }))
  const priorityOptions: PickerChoice[] = issuePriorities.map((value) => ({
    icon: <PriorityIcon priority={value} />,
    label: t(priorityKey(value)),
    muted: value === "none",
    value,
  }))
  const ownerOptions: PickerChoice[] = [
    { label: t("initiatives.ownerNone"), muted: true, value: "" },
    ...data.members
      .filter((member) => !(member.kind === "agent" && member.banned))
      .map((member) => memberPickerChoice(member)),
  ]
  const linked = new Set(initiative.projects.map((project) => project.id))
  const linkOptions: PickerChoice[] = data.projects
    .filter((project) => !linked.has(project.id))
    .map((project) => ({ label: project.name, value: project.id }))
  const listed = new Map(data.projects.map((project) => [project.id, project]))
  const timelineProjects = initiative.projects.flatMap((link) => {
    const full = listed.get(link.id)
    if (!full) return []
    return [
      {
        createdAt: full.createdAt,
        id: link.id,
        name: link.name,
        startDate: full.startDate,
        status: link.status,
        targetDate: full.targetDate,
      },
    ]
  })

  // The normal description flow (S1b): the editor, the dirty-draft actions
  // and the conflict alert. Under the flag it is the CollabDescription
  // fallback, so save, cancel and conflict resolution exist only when
  // collaborative mode is not live (CIN-89 S3); autosave is the hub's
  // checkpoint there. Initiatives have no archive or trash states, so the
  // collaborative room always opens read-write for a workspace member.
  const normalDescription = (
    <>
      <div className="mt-1">
        <RichEditor
          aria-label={t("initiatives.description")}
          disabled={pending || descriptionActionPending}
          placeholder={t("initiatives.descriptionPlaceholder")}
          testId="initiative-description"
          value={description}
          variant="document"
          onChange={setDescription}
        />
      </div>
      {descriptionDirty ? (
        <div className="mt-2 flex gap-2">
          <Button
            disabled={pending || descriptionActionPending}
            size="sm"
            type="button"
            onClick={() => {
              void save({ description })
            }}
          >
            {t("project.save")}
          </Button>
          <Button
            disabled={pending || descriptionActionPending}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => {
              setDescription(initiative.description ?? "")
              serverDescription.current = initiative.description ?? ""
              descriptionBaseHash.current = initiative.descriptionHash
              freshDescription.current = null
              setDescriptionRemoteChanged(false)
              setDescriptionConflict(false)
              setError(null)
            }}
          >
            {t("project.cancel")}
          </Button>
        </div>
      ) : null}
      {descriptionRemoteChanged || descriptionConflict ? (
        <Alert className="mt-2">
          <AlertDescription>
            {descriptionConflict
              ? t("common.descriptionConflict")
              : t("common.descriptionChangedWhileEditing")}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                disabled={pending || descriptionActionPending}
                size="sm"
                type="button"
                variant="outline"
                onClick={() => void reloadDescription()}
              >
                {t("common.reloadDescription")}
              </Button>
              {descriptionConflict ? (
                <Button
                  disabled={pending || descriptionActionPending}
                  size="sm"
                  type="button"
                  onClick={() => void saveDescriptionAnyway()}
                >
                  {t("common.saveDescriptionAnyway")}
                </Button>
              ) : null}
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  )

  return (
    <div
      className="flex min-h-full min-w-0 flex-col"
      data-testid="initiative-detail"
    >
      <PageHeader
        assistantContext={`initiative:${initiative.id}`}
        crumbs={[{ label: t("initiatives.title") }, { label: initiative.name }]}
        favorite={{ kind: "initiative", targetId: initiative.id }}
      />
      <div className="flex min-w-0 flex-col gap-4 px-3 py-4 md:px-4">
        <div className="flex min-w-0 items-start gap-2">
          <CompassIcon className="mt-1 size-4 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Input
              aria-label={t("initiatives.titleAria")}
              className="h-10 border-0 bg-transparent px-0 text-sm font-medium text-foreground shadow-none focus-visible:ring-0"
              disabled={pending}
              value={name}
              onBlur={() => {
                const next = name.trim()
                if (!next) {
                  setName(initiative.name)
                  setError(t("errors.initiative.nameRequired"))
                  return
                }
                if (next !== initiative.name) void save({ name: next })
              }}
              onChange={(event) => setName(event.currentTarget.value)}
            />
            {data.collabEnabled &&
            context.shell.authenticated &&
            !context.shell.needsWorkspace ? (
              <CollabDescription
                entity="initiative"
                entityId={initiative.id}
                fallback={normalDescription}
                readonly={false}
                user={context.shell.user}
                value={description}
                onChange={setDescription}
              />
            ) : (
              normalDescription
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <OptionPicker
            aria-label={t("initiatives.status")}
            data-testid="initiative-detail-status"
            disabled={pending}
            options={statusOptions}
            pending={pending}
            placeholder={t("initiatives.status")}
            value={
              isInitiativeStatus(initiative.status)
                ? initiative.status
                : "planned"
            }
            onSelect={(value) => {
              if (!isInitiativeStatus(value)) return false
              return save({ status: value })
            }}
          />
          <OptionPicker
            aria-label={t("initiatives.priority")}
            data-testid="initiative-detail-priority"
            disabled={pending}
            options={priorityOptions}
            pending={pending}
            placeholder={t("priority.none")}
            value={initiativePriority}
            onSelect={(value) => {
              if (!isIssuePriority(value)) return false
              if (value === initiativePriority) return true
              return save({ priority: value })
            }}
          />
          <OptionPicker
            aria-label={t("initiatives.owner")}
            data-testid="initiative-detail-owner"
            disabled={pending}
            options={ownerOptions}
            selected={memberPickerChoice(
              data.members.find(
                (member) => member.id === initiative.ownerUserId,
              ),
            )}
            pending={pending}
            placeholder={t("initiatives.ownerNone")}
            value={initiative.ownerUserId ?? ""}
            onSelect={(value) =>
              save({ ownerUserId: value === "" ? null : value })
            }
          />
          <DatePicker
            aria-label={t("initiatives.targetDate")}
            data-testid="initiative-detail-target"
            disabled={pending}
            error={error}
            fieldLabel={t("initiatives.targetDate")}
            pending={pending}
            placeholder={t("initiatives.noTarget")}
            value={initiative.targetDate}
            onApply={(value) =>
              value === initiative.targetDate
                ? true
                : save({ targetDate: value })
            }
          />
          <ProjectHealthBadge
            lastUpdateAt={initiative.lastUpdateAt}
            state={healthOf(initiative.healthState)}
          />
        </div>
        {error ? (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <section
          className="flex min-w-0 flex-col gap-2"
          data-testid="initiative-timeline"
        >
          <h2 className="text-xs font-medium text-foreground">
            {t("initiatives.timeline")}
          </h2>
          {timelineProjects.length === 0 ? (
            <div data-testid="initiative-timeline-empty">
              <EmptyBlock
                description={t("initiatives.timelineEmptyHint")}
                icon={<CalendarIcon />}
                title={t("initiatives.timelineEmpty")}
              />
            </div>
          ) : (
            <div
              className="min-w-0 overflow-x-auto"
              data-testid="initiative-timeline-scroll"
            >
              <ProjectTimeline
                chartId={initiative.id}
                projects={timelineProjects}
              />
            </div>
          )}
        </section>
        <section
          className="flex min-w-0 flex-col gap-2"
          data-testid="initiative-documents"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-foreground">
              {t("artifacts.title")}
            </h2>
            {initiativeArtifacts.length > 0 ? (
              <Button type="button" onClick={() => setArtifactDialogOpen(true)}>
                <PlusIcon data-icon="inline-start" />
                {t("artifacts.new")}
              </Button>
            ) : null}
          </div>
          {initiativeArtifacts.length === 0 ? (
            <EmptyBlock
              action={
                <Button
                  type="button"
                  onClick={() => setArtifactDialogOpen(true)}
                >
                  <PlusIcon data-icon="inline-start" />
                  {t("artifacts.new")}
                </Button>
              }
              icon={<FileTextIcon />}
              title={t("artifacts.empty")}
            />
          ) : (
            <ArtifactList items={initiativeArtifacts} />
          )}
          {artifactError ? (
            <p className="px-3 py-2 text-xs text-destructive" role="alert">
              {artifactError}
            </p>
          ) : null}
          {artifactCursor ? (
            <div className="flex justify-center px-3 py-3">
              <Button
                disabled={artifactLoadingMore}
                type="button"
                variant="outline"
                onClick={() => void loadMoreArtifacts()}
              >
                {t("artifacts.loadMore")}
              </Button>
            </div>
          ) : null}
        </section>
        <section className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-foreground">
              {t("initiatives.projects")}
            </h2>
            <OptionPicker
              aria-label={t("initiatives.linkProject")}
              data-testid="initiative-link"
              disabled={pending}
              emptyText={t("initiatives.noProjectsToLink")}
              error={linkError}
              options={linkOptions}
              pending={pending}
              placeholder={t("initiatives.linkProject")}
              searchPlaceholder={t("initiatives.linkSearch")}
              value={null}
              onSelect={async (projectId) => {
                setLinkError(null)
                setPending(true)
                try {
                  await linkInitiativeProjectFn({
                    data: { initiativeId: initiative.id, projectId },
                  })
                  // Close the picker before the list refreshes. Awaiting
                  // invalidate kept the panel open over the new row, and the
                  // next click only dismissed it.
                  void router.invalidate({ sync: true })
                  return true
                } catch (cause) {
                  setLinkError(translateError(cause, t))
                  return false
                } finally {
                  setPending(false)
                }
              }}
            />
          </div>
          {initiative.projects.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("initiatives.noProjects")}
            </p>
          ) : (
            <div className="min-w-0 border-y border-border">
              {initiative.projects.map((project) => {
                const status = isProjectStatus(project.status)
                  ? project.status
                  : null
                return (
                  <div
                    key={project.id}
                    className="flex h-10 min-w-0 items-center gap-2"
                    data-testid="initiative-project"
                  >
                    <Link
                      className="min-w-0 flex-1 truncate text-xs/relaxed text-foreground"
                      params={{ projectId: project.id }}
                      to="/projects/$projectId"
                    >
                      {project.name}
                    </Link>
                    {status ? (
                      <Chip className="shrink-0" variant="project">
                        {t(projectStatusKey(status))}
                      </Chip>
                    ) : null}
                    <IconButton
                      data-testid="initiative-unlink"
                      label={t("initiatives.unlink")}
                      size="icon-sm"
                      onClick={() => {
                        const projectId = project.id
                        setPending(true)
                        setError(null)
                        void unlinkInitiativeProjectFn({
                          data: { initiativeId: initiative.id, projectId },
                        })
                          .then(() => router.invalidate({ sync: true }))
                          .catch((cause) => setError(translateError(cause, t)))
                          .finally(() => setPending(false))
                      }}
                    >
                      <UnlinkIcon />
                    </IconButton>
                  </div>
                )
              })}
            </div>
          )}
        </section>
        <section className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-medium text-foreground">
              {t("initiatives.updates")}
            </h2>
            {!closed ? (
              <Button
                aria-haspopup="dialog"
                className="text-muted-foreground"
                data-testid="initiative-post-update"
                type="button"
                variant="ghost"
                onClick={() => setComposing(true)}
              >
                {t("initiatives.postUpdate")}
              </Button>
            ) : null}
          </div>
          {closed ? (
            <p className="text-xs text-muted-foreground">
              {t("errors.initiativeUpdate.closed")}
            </p>
          ) : null}
          <InitiativeUpdateComposer
            initiativeId={initiative.id}
            open={composing}
            onOpenChange={setComposing}
            onPosted={async () => {
              setComposing(false)
              await router.invalidate({ sync: true })
            }}
          />
          {data.updates.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("initiatives.noUpdates")}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {data.updates.map((update) => (
                <InitiativeUpdateArticle
                  key={update.id}
                  author={update.author?.name ?? t("initiatives.ownerNone")}
                  authorKind={update.author?.kind}
                  authorImage={update.author?.image}
                  body={update.body}
                  createdAt={update.createdAt}
                  health={update.health}
                />
              ))}
            </div>
          )}
        </section>
        <AttachmentPanel
          target={{ id: initiative.id, type: "initiative" }}
          workspaceId={initiative.workspaceId}
        />
      </div>
      <ArtifactCreateDialog
        link={{ id: initiative.id, type: "initiative" }}
        open={artifactDialogOpen}
        onOpenChange={setArtifactDialogOpen}
      />
    </div>
  )
}

function InitiativeUpdateArticle({
  author,
  authorImage,
  authorKind,
  body,
  createdAt,
  health,
}: {
  author: string
  authorImage?: string | null
  authorKind?: string
  body: string
  createdAt: Date | number | string
  health: string
}) {
  const { formatDateTime } = useI18n()
  // The instant is formatted in the browser's timezone, after hydration.
  const hydrated = useHydrated()
  return (
    <article data-testid="initiative-update">
      <Card size="sm">
        <CardHeader className="flex min-w-0 items-center gap-2">
          <ProjectHealthBadge showAge={false} state={healthOf(health)} />
          <CardDescription className="min-w-0 truncate">
            <MemberAvatar
              member={{ name: author, kind: authorKind, image: authorImage }}
              size="xs"
            />
            {author}
            <AgentBadge member={{ kind: authorKind }} />
            {hydrated
              ? ` · ${formatDateTime(new Date(createdAt), { timeStyle: undefined })}`
              : null}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-xs/relaxed whitespace-pre-wrap text-foreground">
            {body}
          </p>
        </CardContent>
      </Card>
    </article>
  )
}
