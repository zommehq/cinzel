import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import { CollabArtifactBody } from "@/components/app/collab-artifact-body"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Markdown } from "@/components/ui/markdown"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { updateArtifactFn } from "@/server/fns"

type EditorTab = "edit" | "preview"

/** Who owns the body surface when live editing is available (DJA-515 S4). */
export interface ArtifactCollabContext {
  readonly: boolean
  user: { id: string; name: string }
}

interface SavedBodyRefresh {
  savedBody: string
  savedBodyHash: string
  staleBody: string
}

function ArtifactEditor({
  artifactId,
  bodyMarkdown,
  bodyMarkdownHash,
  collab,
  currentVersion,
  onVersionChange,
}: {
  artifactId: string
  bodyMarkdown: string
  bodyMarkdownHash: string
  /** Set to mount the live session; null keeps today's normal path. */
  collab: ArtifactCollabContext | null
  currentVersion: number
  onVersionChange: (version: number) => void
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [body, setBody] = useState(bodyMarkdown)
  const [editingBase, setEditingBase] = useState({
    body: bodyMarkdown,
    hash: bodyMarkdownHash,
  })
  const [tab, setTab] = useState<EditorTab>("edit")
  const [bodySurface, setBodySurface] = useState<"collab" | "normal">("normal")
  const [editing, setEditing] = useState(false)
  const [editingVersion, setEditingVersion] = useState(currentVersion)
  const [remoteBodyChanged, setRemoteBodyChanged] = useState(false)
  const [savedBodyRefresh, setSavedBodyRefresh] =
    useState<SavedBodyRefresh | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // While the live session holds the body, the shared text is the draft: a
  // loader refresh must not overwrite it, and there is no normal-save conflict
  // to reconcile. The ref reads the surface of the render that saw the data.
  const liveRef = useRef(false)
  liveRef.current = collab !== null && bodySurface === "collab"

  // Reconciles the server copy with the local draft when the loader data
  // changes. Reads the other state from the render that saw the new data.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the server copy only
  useEffect(() => {
    if (liveRef.current) return
    const nextBody = bodyMarkdown
    const nextVersion = currentVersion
    const refresh = savedBodyRefresh
    const staleBody = refresh?.staleBody === nextBody
    if (refresh && !staleBody) setSavedBodyRefresh(null)
    const effectiveBody = staleBody ? refresh.savedBody : nextBody
    if (!editing) {
      if (staleBody) return
      setBody(nextBody)
      return
    }
    if (effectiveBody !== editingBase.body) {
      setRemoteBodyChanged(true)
      return
    }
    if (!remoteBodyChanged && nextVersion > editingVersion) {
      setEditingVersion(nextVersion)
    }
  }, [bodyMarkdown, currentVersion])

  async function save() {
    setPending(true)
    setError(null)
    try {
      const detail = await updateArtifactFn({
        data: {
          artifactId,
          bodyMarkdown: body,
          expectedBodyMarkdownHash: editingBase.hash,
          expectedVersion: editingVersion,
        },
      })
      setSavedBodyRefresh({
        savedBody: detail.bodyMarkdown,
        savedBodyHash: detail.bodyMarkdownHash,
        staleBody: bodyMarkdown,
      })
      setBody(detail.bodyMarkdown)
      setEditing(false)
      onVersionChange(detail.currentVersion)
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  const latestServerCopy =
    savedBodyRefresh && bodyMarkdown === savedBodyRefresh.staleBody
      ? {
          body: savedBodyRefresh.savedBody,
          hash: savedBodyRefresh.savedBodyHash,
        }
      : { body: bodyMarkdown, hash: bodyMarkdownHash }

  /**
   * Leaves live editing. No save command runs here: the hub owns checkpoints,
   * and the child already waited for the room to acknowledge pending changes.
   * The refresh pulls the copy the hub persisted back into the preview.
   */
  function finishEditing() {
    setError(null)
    setBodySurface("normal")
    setRemoteBodyChanged(false)
    setEditing(false)
    setTab("edit")
    void router.invalidate({ sync: true })
  }

  const normalBodyTextarea = (
    <Textarea
      aria-label={t("artifacts.editorPlaceholder")}
      className="min-h-20 resize-y font-mono"
      disabled={pending}
      id="artifact-body"
      name="bodyMarkdown"
      onChange={(event) => setBody(event.currentTarget.value)}
      placeholder={t("artifacts.editorPlaceholder")}
      rows={12}
      value={body}
    />
  )

  return (
    <section
      className="flex min-w-0 flex-col gap-3"
      data-testid="artifact-editor"
    >
      {!editing ? (
        body.trim() ? (
          <Markdown expandable source={body} />
        ) : (
          <p className="text-xs text-muted-foreground">
            {t("artifacts.emptyBody")}
          </p>
        )
      ) : null}
      {editing ? (
        <>
          <Tabs
            className="min-w-0"
            onValueChange={(value) => {
              if (value === "edit" || value === "preview") setTab(value)
            }}
            value={tab}
          >
            <TabsList aria-label={t("artifacts.documentTab")}>
              <TabsTrigger value="edit">{t("artifacts.edit")}</TabsTrigger>
              <TabsTrigger value="preview">
                {t("artifacts.preview")}
              </TabsTrigger>
            </TabsList>
            <TabsContent
              className="mt-2"
              keepMounted={collab !== null}
              value="edit"
            >
              <Label className="sr-only" htmlFor="artifact-body">
                {t("artifacts.documentTab")}
              </Label>
              {collab === null ? (
                normalBodyTextarea
              ) : (
                <CollabArtifactBody
                  artifactId={artifactId}
                  fallback={normalBodyTextarea}
                  onChange={setBody}
                  onFinish={finishEditing}
                  onModeChange={setBodySurface}
                  readonly={collab.readonly}
                  user={collab.user}
                  value={body}
                />
              )}
            </TabsContent>
            <TabsContent className="mt-2 min-h-20" value="preview">
              <Markdown expandable source={body} />
            </TabsContent>
          </Tabs>
          {bodySurface === "collab" ? null : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={pending || body === latestServerCopy.body}
                onClick={() => void save()}
              >
                {t("artifacts.save")}
              </Button>
              <Button
                disabled={pending}
                variant="ghost"
                onClick={() => {
                  setBody(latestServerCopy.body)
                  setBodySurface("normal")
                  setError(null)
                  setEditing(false)
                }}
              >
                {t("composer.cancel")}
              </Button>
            </div>
          )}
        </>
      ) : (
        <Button
          className="self-start"
          disabled={pending}
          onClick={() => {
            setError(null)
            setBodySurface("normal")
            setTab("edit")
            setEditingBase(latestServerCopy)
            setEditingVersion(currentVersion)
            setRemoteBodyChanged(false)
            setEditing(true)
          }}
          size="sm"
          variant="outline"
        >
          {t("artifacts.edit")}
        </Button>
      )}
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  )
}

export { ArtifactEditor }
