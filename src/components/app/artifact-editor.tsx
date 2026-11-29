import { useRouter } from "@tanstack/react-router"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Markdown } from "@/components/ui/markdown"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { updateArtifactFn } from "@/server/fns"

type EditorTab = "edit" | "preview"

interface SavedBodyRefresh {
  savedBody: string
  staleBody: string
}

function ArtifactEditor({
  artifactId,
  bodyMarkdown,
  currentVersion,
  onVersionChange,
}: {
  artifactId: string
  bodyMarkdown: string
  currentVersion: number
  onVersionChange: (version: number) => void
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [body, setBody] = useState(bodyMarkdown)
  const [editingBody, setEditingBody] = useState(bodyMarkdown)
  const [tab, setTab] = useState<EditorTab>("edit")
  const [editing, setEditing] = useState(false)
  const [editingVersion, setEditingVersion] = useState(currentVersion)
  const [remoteBodyChanged, setRemoteBodyChanged] = useState(false)
  const [savedBodyRefresh, setSavedBodyRefresh] =
    useState<SavedBodyRefresh | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Reconciles the server copy with the local draft when the loader data
  // changes. Reads the other state from the render that saw the new data.
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed on the server copy only
  useEffect(() => {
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
    if (effectiveBody !== editingBody) {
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
          expectedVersion: editingVersion,
        },
      })
      setSavedBodyRefresh({
        savedBody: detail.bodyMarkdown,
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

  const latestServerBody =
    savedBodyRefresh && bodyMarkdown === savedBodyRefresh.staleBody
      ? savedBodyRefresh.savedBody
      : bodyMarkdown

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
            <TabsContent className="mt-2" value="edit">
              <Label className="sr-only" htmlFor="artifact-body">
                {t("artifacts.documentTab")}
              </Label>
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
            </TabsContent>
            <TabsContent className="mt-2 min-h-20" value="preview">
              <Markdown expandable source={body} />
            </TabsContent>
          </Tabs>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={pending || body === latestServerBody}
              onClick={() => void save()}
            >
              {t("artifacts.save")}
            </Button>
            <Button
              disabled={pending}
              variant="ghost"
              onClick={() => {
                setBody(latestServerBody)
                setError(null)
                setEditing(false)
              }}
            >
              {t("composer.cancel")}
            </Button>
          </div>
        </>
      ) : (
        <Button
          className="self-start"
          disabled={pending}
          onClick={() => {
            setError(null)
            setTab("edit")
            setEditingBody(body)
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
