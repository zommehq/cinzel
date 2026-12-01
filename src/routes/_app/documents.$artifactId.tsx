import {
  createFileRoute,
  getRouteApi,
  notFound,
  redirect,
  useRouter,
} from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { ArtifactEditor } from "@/components/app/artifact-editor"
import { ArtifactHistory } from "@/components/app/artifact-history"
import { ArtifactLinks } from "@/components/app/artifact-links"
import { AttachmentPanel } from "@/components/app/attachment-panel"
import { IconButton } from "@/components/app/icon-button"
import {
  OptionPicker,
  type PickerChoice,
} from "@/components/app/issue-property-pickers"
import {
  AgentBadge,
  MemberAvatar,
  memberPickerChoice,
} from "@/components/app/member-identity"
import { PageHeader } from "@/components/app/page-header"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Chip } from "@/components/ui/chip"
import { Label } from "@/components/ui/label"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import {
  ARTIFACT_STATUSES,
  type ArtifactStatus,
  artifactKindKey,
  artifactStatusKey,
} from "@/lib/artifact-fields"
import { loadCollabEnabled } from "@/lib/collab-config"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { markWritten } from "@/lib/router-data-cache"
import type { ArtifactDetail } from "@/server/commands/artifact"
import {
  getArtifactFn,
  listArtifactVersionsFn,
  listInitiativesFn,
  listMembersFn,
  listProjectsFn,
  locateRecordInOtherWorkspacesFn,
  trashArtifactFn,
  updateArtifactFn,
} from "@/server/fns"
import Trash2Icon from "~icons/tabler/trash"

const artifactTabs = ["document", "history", "links"] as const
type ArtifactTab = (typeof artifactTabs)[number]
const appRoute = getRouteApi("/_app")
type ArtifactUpdate = {
  ownerUserId?: string | null
  status?: ArtifactStatus
  title?: string
}

function isArtifactStatus(value: string): value is ArtifactStatus {
  return ARTIFACT_STATUSES.some((status) => status === value)
}

function isArtifactTab(value: string): value is ArtifactTab {
  return artifactTabs.some((tab) => tab === value)
}

export const Route = createFileRoute("/_app/documents/$artifactId")({
  component: ArtifactDetailPage,
  loader: async ({ context, params }) => {
    let artifact: Awaited<ReturnType<typeof getArtifactFn>>
    try {
      artifact = await getArtifactFn({
        data: { artifactId: params.artifactId },
      })
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "object" && error !== null && "message" in error
            ? error.message
            : undefined
      if (message === "errors.artifact.notFound") {
        // The document may have moved with its team to another workspace
        // (DJA-640): look the id up in the user's other workspaces and
        // redirect to the new home, else the not-found of today.
        const located = await locateRecordInOtherWorkspacesFn({
          data: { id: params.artifactId, recordType: "artifact" },
        })
        if (located?.slug) {
          throw redirect({
            href: `/${located.slug}/documents/${params.artifactId}`,
          })
        }
        throw notFound()
      }
      throw error
    }
    const [members, projects, initiatives, versions, collabEnabled] =
      await Promise.all([
        listMembersFn(),
        listProjectsFn(),
        listInitiativesFn(),
        listArtifactVersionsFn({ data: { artifactId: params.artifactId } }),
        loadCollabEnabled(),
      ])
    const teams =
      context.shell.authenticated && !context.shell.needsWorkspace
        ? context.shell.teams.map(({ id, name }) => ({ id, name }))
        : []
    return {
      artifact,
      collabEnabled,
      initiatives,
      members,
      projects,
      teams,
      versions,
    }
  },
})

function ArtifactDetailPage() {
  const data = Route.useLoaderData()
  const router = useRouter()
  const { shell } = appRoute.useRouteContext()
  const { t } = useI18n()
  const artifact = data.artifact
  const [title, setTitle] = useState(artifact.title)
  const [currentVersion, setCurrentVersion] = useState(artifact.currentVersion)
  const [status, setStatus] = useState<ArtifactStatus>(artifact.status)
  const [ownerUserId, setOwnerUserId] = useState<string | null>(
    artifact.ownerUserId,
  )
  const [tab, setTab] = useState<ArtifactTab>("document")
  const [metadataPending, setMetadataPending] = useState(false)
  const [titleError, setTitleError] = useState<string | null>(null)
  const [propertyError, setPropertyError] = useState<string | null>(null)
  const [confirmingTrash, setConfirmingTrash] = useState(false)
  const [trashPending, setTrashPending] = useState(false)
  const [trashError, setTrashError] = useState<string | null>(null)
  // Last values seen from the server: a loader refresh only overwrites the
  // local draft of a field when that field changed on the server.
  const serverTitle = useRef(artifact.title)
  const serverCurrentVersion = useRef(artifact.currentVersion)
  const serverStatus = useRef(artifact.status)
  const serverOwnerUserId = useRef(artifact.ownerUserId)

  useEffect(() => {
    const next = {
      currentVersion: artifact.currentVersion,
      ownerUserId: artifact.ownerUserId,
      status: artifact.status,
      title: artifact.title,
    }
    if (next.currentVersion !== serverCurrentVersion.current) {
      serverCurrentVersion.current = next.currentVersion
      setCurrentVersion(next.currentVersion)
    }
    if (next.ownerUserId !== serverOwnerUserId.current) {
      serverOwnerUserId.current = next.ownerUserId
      setOwnerUserId(next.ownerUserId)
    }
    if (next.status !== serverStatus.current) {
      serverStatus.current = next.status
      setStatus(next.status)
    }
    if (next.title !== serverTitle.current) {
      serverTitle.current = next.title
      setTitle(next.title)
    }
  }, [
    artifact.currentVersion,
    artifact.ownerUserId,
    artifact.status,
    artifact.title,
  ])

  const statusOptions: PickerChoice[] = ARTIFACT_STATUSES.map((value) => ({
    label: t(artifactStatusKey(value)),
    value,
  }))
  const ownerOptions: PickerChoice[] = data.members
    .filter((member) => !(member.kind === "agent" && member.banned))
    .map((member) => ({
      icon: (
        <>
          <MemberAvatar member={member} />
          <AgentBadge member={member} />
        </>
      ),
      label: member.name,
      value: member.id,
    }))
  const owner = data.members.find((member) => member.id === ownerUserId)
  const ownerIcon = owner ? (
    <>
      <MemberAvatar member={owner} />
      <AgentBadge member={owner} />
    </>
  ) : undefined

  function syncArtifact(next: ArtifactDetail) {
    serverCurrentVersion.current = next.currentVersion
    serverOwnerUserId.current = next.ownerUserId
    serverStatus.current = next.status
    serverTitle.current = next.title
    setCurrentVersion(next.currentVersion)
    setOwnerUserId(next.ownerUserId)
    setStatus(next.status)
    setTitle(next.title)
  }

  async function saveMetadata(
    field: "title" | "property",
    update: ArtifactUpdate,
  ): Promise<boolean> {
    setMetadataPending(true)
    setTitleError(null)
    setPropertyError(null)
    try {
      const saved = await updateArtifactFn({
        data: {
          artifactId: artifact.id,
          expectedVersion: currentVersion,
          ...update,
        },
      })
      syncArtifact(saved)
      await router.invalidate({ sync: true })
      return true
    } catch (cause) {
      const message = translateError(cause, t)
      if (field === "title") setTitleError(message)
      else setPropertyError(message)
      return false
    } finally {
      setMetadataPending(false)
    }
  }

  function saveTitle() {
    const nextTitle = title.trim()
    if (!nextTitle) {
      setTitleError(t("errors.artifact.titleRequired"))
      setTitle(serverTitle.current)
      return
    }
    if (nextTitle !== serverTitle.current) {
      void saveMetadata("title", { title: nextTitle })
    }
  }

  async function moveToTrash() {
    setTrashPending(true)
    setTrashError(null)
    try {
      await trashArtifactFn({ data: { artifactId: artifact.id } })
      // The list came back from a cached fresh match; drop the state so
      // it reloads without the trashed document.
      markWritten(router)
      await router.navigate({ to: "/documents" })
    } catch (cause) {
      setTrashError(translateError(cause, t))
    } finally {
      setTrashPending(false)
      setConfirmingTrash(false)
    }
  }

  return (
    <Tabs
      className="flex min-h-full flex-col"
      onValueChange={(value) => {
        if (typeof value === "string" && isArtifactTab(value)) setTab(value)
      }}
      value={tab}
    >
      <div className="flex min-h-full flex-col" data-artifact-detail>
        <PageHeader
          favorite={{ kind: "document", targetId: artifact.id }}
          assistantContext={`artifact:${artifact.id}`}
          assistantTriggerTestId="artifact-ask-ai"
          crumbs={[
            { href: "/documents", label: t("artifacts.title") },
            { label: title },
          ]}
          trailingActions={
            <>
              <IconButton
                data-testid="artifact-trash-start"
                label={t("artifacts.moveToTrash")}
                onClick={() => {
                  setTrashError(null)
                  setConfirmingTrash(true)
                }}
                side="bottom"
              >
                <Trash2Icon />
              </IconButton>
              <AlertDialog
                onOpenChange={(open) => {
                  if (!open && !trashPending) setConfirmingTrash(false)
                }}
                open={confirmingTrash}
              >
                <AlertDialogContent data-testid="artifact-trash-panel">
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {t("artifacts.trashConfirm")}
                    </AlertDialogTitle>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={trashPending}>
                      {t("artifacts.cancelTrash")}
                    </AlertDialogCancel>
                    <AlertDialogAction
                      data-testid="artifact-trash-confirm"
                      disabled={trashPending}
                      onClick={() => void moveToTrash()}
                      type="button"
                      variant="destructive"
                    >
                      {t("artifacts.confirmTrash")}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          }
          tabs={
            <TabsList aria-label={t("artifacts.title")}>
              <TabsTrigger value="document">
                {t("artifacts.documentTab")}
              </TabsTrigger>
              <TabsTrigger value="history">
                {t("artifacts.historyTab")}
              </TabsTrigger>
              <TabsTrigger value="links">{t("artifacts.linksTab")}</TabsTrigger>
            </TabsList>
          }
        />

        {trashError ? (
          <p className="px-3 py-2 text-xs text-destructive" role="alert">
            {trashError}
          </p>
        ) : null}

        <div className="flex flex-1 flex-col lg:flex-row">
          <aside className="border-b border-border px-4 py-4 lg:order-last lg:w-[260px] lg:shrink-0 lg:border-b-0 lg:border-l lg:py-6">
            <dl className="flex flex-col gap-3 text-xs">
              <div className="flex flex-col gap-1">
                <dt>
                  <span className="font-medium">
                    {t("artifacts.kindLabel")}
                  </span>
                </dt>
                <dd>
                  <Chip id="artifact-kind" variant="project">
                    {t(artifactKindKey(artifact.kind))}
                  </Chip>
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt>
                  <Label htmlFor="artifact-status">
                    {t("artifacts.statusLabel")}
                  </Label>
                </dt>
                <dd>
                  <OptionPicker
                    aria-label={t("artifacts.statusLabel")}
                    disabled={metadataPending}
                    id="artifact-status"
                    onOpenChange={(open) => {
                      if (open) setPropertyError(null)
                    }}
                    onSelect={(value) => {
                      if (!isArtifactStatus(value)) return false
                      return saveMetadata("property", { status: value })
                    }}
                    options={statusOptions}
                    placeholder={t("artifacts.statusLabel")}
                    value={status}
                  />
                </dd>
              </div>
              <div className="flex flex-col gap-1">
                <dt>
                  <Label htmlFor="artifact-owner">
                    {t("artifacts.ownerLabel")}
                  </Label>
                </dt>
                <dd>
                  <OptionPicker
                    aria-label={t("artifacts.ownerLabel")}
                    disabled={metadataPending}
                    icon={ownerIcon}
                    id="artifact-owner"
                    onOpenChange={(open) => {
                      if (open) setPropertyError(null)
                    }}
                    onSelect={(value) => {
                      if (!data.members.some((member) => member.id === value)) {
                        return false
                      }
                      return saveMetadata("property", { ownerUserId: value })
                    }}
                    options={ownerOptions}
                    selected={memberPickerChoice(
                      data.members.find((member) => member.id === ownerUserId),
                    )}
                    placeholder={t("artifacts.ownerLabel")}
                    value={ownerUserId}
                  />
                </dd>
              </div>
            </dl>
            {propertyError ? (
              <p className="mt-2 text-xs text-destructive" role="alert">
                {propertyError}
              </p>
            ) : null}
          </aside>

          <main className="min-w-0 flex-1 px-4 py-5 md:px-8 md:py-6">
            <div className="flex items-start gap-2">
              <Textarea
                aria-label={t("artifacts.titleLabel")}
                className="field-sizing-content min-w-0 flex-1 resize-none rounded-md border border-transparent bg-transparent px-1 py-0.5 text-lg leading-snug font-semibold tracking-tight outline-none hover:border-border focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 md:text-lg dark:bg-transparent"
                disabled={metadataPending}
                id="artifact-title"
                name="title"
                onBlur={saveTitle}
                onChange={(event) => setTitle(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault()
                    event.currentTarget.blur()
                  }
                  if (event.key === "Escape") setTitle(serverTitle.current)
                }}
                rows={1}
                value={title}
              />
            </div>
            {titleError ? (
              <p className="mt-2 text-xs text-destructive" role="alert">
                {titleError}
              </p>
            ) : null}

            <AttachmentPanel
              target={{ id: artifact.id, type: "artifact" }}
              workspaceId={artifact.workspaceId}
            />

            <div className="mt-4">
              <TabsContent value="document">
                <ArtifactEditor
                  artifactId={artifact.id}
                  bodyMarkdown={artifact.bodyMarkdown}
                  bodyMarkdownHash={artifact.bodyMarkdownHash}
                  collab={
                    data.collabEnabled &&
                    shell.authenticated &&
                    !shell.needsWorkspace
                      ? // The hub owns the read-only decision (ADR 0006,
                        // Autenticação); archived bodies open read-only here so
                        // the surface matches before the socket is even open.
                        {
                          readonly: artifact.status === "archived",
                          user: shell.user,
                        }
                      : null
                  }
                  currentVersion={currentVersion}
                  onVersionChange={setCurrentVersion}
                />
              </TabsContent>
              <TabsContent value="history">
                <ArtifactHistory
                  artifactId={artifact.id}
                  versions={data.versions}
                />
              </TabsContent>
              <TabsContent value="links">
                <ArtifactLinks
                  artifactId={artifact.id}
                  initiatives={data.initiatives}
                  links={artifact.links}
                  onChanged={() => router.invalidate({ sync: true })}
                  projects={data.projects}
                  teams={data.teams}
                />
              </TabsContent>
            </div>
          </main>
        </div>
      </div>
    </Tabs>
  )
}
