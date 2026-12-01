import type { HocuspocusProvider } from "@hocuspocus/provider"
import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { Awareness } from "y-protocols/awareness"
import type { Doc } from "yjs"
import { IconButton } from "@/components/app/icon-button"
import { MentionEditor } from "@/components/app/mention-editor"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import XIcon from "~icons/tabler/x"

type Failure = "fallback" | "denied"

/** Entity whose description this editor owns; the room is `<kind>:<id>`. */
type CollabEntityKind = "initiative" | "issue" | "project"

/**
 * Per-entity chrome (CIN-89 S3): the labels and ids the entity's normal
 * editor already uses and the store key for its 20,000-character limit.
 * The collab mode reuses them, so an entity looks and reads the same in
 * both modes and no new translation keys are invented.
 */
const ENTITY_CHROME: Record<
  CollabEntityKind,
  {
    editorId: string | undefined
    labelKey: MessageKey
    placeholderKey: MessageKey
    testId: string
    tooLongKey: MessageKey
  }
> = {
  initiative: {
    editorId: undefined,
    labelKey: "initiatives.description",
    placeholderKey: "initiatives.descriptionPlaceholder",
    testId: "initiative-description",
    tooLongKey: "errors.initiative.descriptionTooLong",
  },
  issue: {
    editorId: "issue-detail-description",
    labelKey: "issue.description",
    placeholderKey: "issue.descriptionPlaceholder",
    testId: "issue-description",
    tooLongKey: "errors.issue.descriptionTooLong",
  },
  project: {
    editorId: undefined,
    labelKey: "project.description",
    placeholderKey: "project.descriptionPlaceholder",
    testId: "project-description",
    tooLongKey: "errors.project.descriptionTooLong",
  },
}

interface Session {
  attempt: number
  document: Doc
  provider: HocuspocusProvider
}

/** Keyed by the full room, so two entities sharing an id never share one. */
interface AcceptedGeneration {
  room: string
  value: string
}

interface CollabDescriptionSharedProps {
  fallback: ReactNode
  readonly: boolean
  user: { id: string; name: string }
  value: string
  onChange: (markdown: string) => void
}

/**
 * The issue route keeps the S2 shape (`issueId`, room `issue:<issueId>`,
 * the issue's labels and editor id); S3 entities pass `entity` plus
 * `entityId`, which selects the room `<entity>:<entityId>` and the same
 * entity's labels, test id and limit key. Exactly one shape is set.
 */
export type CollabDescriptionProps =
  | (CollabDescriptionSharedProps & {
      entity?: undefined
      entityId?: undefined
      issueId: string
    })
  | (CollabDescriptionSharedProps & {
      entity: "initiative" | "project"
      entityId: string
      issueId?: undefined
    })

/** A provider and its Y.Doc share one lifetime; loader refreshes never reseed them. */
export function CollabDescription(props: CollabDescriptionProps) {
  const { t } = useI18n()
  const kind: CollabEntityKind = props.entity ?? "issue"
  // The union keeps exactly one id shape set; the empty default is
  // unreachable for typed call sites and fails closed to normal mode.
  const entityId = props.entityId ?? props.issueId ?? ""
  const chrome = ENTITY_CHROME[kind]
  const room = `${kind}:${entityId}`
  const [attempt, setAttempt] = useState(0)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [synced, setSynced] = useState(false)
  const [pending, setPending] = useState(true)
  const [readonly, setReadonly] = useState(true)
  const [tooLong, setTooLong] = useState(false)
  const [changesNotSaved, setChangesNotSaved] = useState(false)
  // A store failure the hub reports over the wire (DJA-515 S2b, emenda 4):
  // the draft keeps editing. The notice stays until the user dismisses it,
  // the page reloads, or the hub acknowledges the next successful store
  // with the stateless "stored" (DJA-515 S2, F3). The network key never
  // reaches the UI text.
  const [saveFailed, setSaveFailed] = useState(false)
  const [user] = useState(() => ({ id: props.user.id }))
  const restartedTooLarge = useRef(false)
  const acceptedGeneration = useRef<AcceptedGeneration | null>(null)
  const current = useRef(props)
  current.current = props
  // The 5-second fallback timer is disarmed only when the collaborative
  // editor is *mounted and synced*: the provider can sync while the editor
  // bundle is still loading, and a late (or rejected) editor import must
  // still reach normal mode instead of a frozen "synchronized" placeholder
  // (DJA-515 S2b, P3-1). The refs bridge the two moments because the
  // editor's mount callback lives outside the effect that owns the timer.
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncedRef = useRef(false)
  const editorReadyRef = useRef(false)
  const failRef = useRef<(kind: Failure) => void>(() => {})
  const disarmFallbackTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])
  const markEditorReady = () => {
    if (editorReadyRef.current) return
    editorReadyRef.current = true
    if (syncedRef.current) disarmFallbackTimer()
  }
  const handleMountError = () => {
    // A rejected editor bundle at any moment (placeholder or collab phase)
    // never leaves the page without an editor: fall back to normal mode.
    failRef.current("fallback")
  }

  useEffect(() => {
    if (failure !== null) return
    let active = true
    let ending = false
    let live: Session | undefined
    let doc: Doc | undefined
    let awareness: Awareness | undefined
    const fail = (kind: Failure) => {
      if (!active || ending) return
      ending = true
      live?.provider.disconnect()
      setFailure(kind)
    }
    failRef.current = fail
    const timer = setTimeout(() => fail("fallback"), 5000)
    timerRef.current = timer
    // A close without a reason after the first sync (a network drop, or the
    // hub cutting a socket that stopped reading its output) is transient:
    // the provider reconnects on its own with the same document, and the
    // editor waits read-only until it syncs again. No sync within 10 s, or
    // three drops within a minute, falls back to normal mode with the draft.
    let reconnect: ReturnType<typeof setTimeout> | undefined
    const drops: number[] = []
    const drop = () => {
      if (!active || ending) return
      if (!syncedRef.current) {
        fail("fallback")
        return
      }
      if (reconnect !== undefined) return
      const now = Date.now()
      while (drops.length > 0 && now - (drops[0] ?? now) >= 60_000)
        drops.shift()
      drops.push(now)
      if (drops.length >= 3) {
        fail("fallback")
        return
      }
      setSynced(false)
      reconnect = setTimeout(() => fail("fallback"), 10_000)
    }
    const restart = () => {
      if (!active || ending) return
      ending = true
      live?.provider.disconnect()
      syncedRef.current = false
      editorReadyRef.current = false
      setSynced(false)
      setPending(true)
      setReadonly(true)
      setSession(null)
      setAttempt((value) => value + 1)
    }
    const checkGeneration = () => {
      if (!live || !active || ending) return
      const next: unknown = live.document.getMap("cinzel").get("generation")
      if (typeof next !== "string") return
      const previous = acceptedGeneration.current
      // The accepted generation belongs to one room: the same id under a
      // different entity kind is a different document and never inherits
      // the previous acceptance (a new room simply re-accepts).
      acceptedGeneration.current = { room, value: next }
      if (previous?.room === room && previous.value !== next) restart()
    }
    void Promise.all([
      import("@/lib/collab-provider"),
      import("yjs"),
      import("y-protocols/awareness"),
    ])
      .then(([{ createCollabProvider }, { Doc }, { Awareness }]) => {
        if (!active || ending) return
        const document = new Doc()
        doc = document
        awareness = new Awareness(document)
        awareness.setLocalState(null)
        document.getMap("cinzel").observe(checkGeneration)
        const url = new URL("/collab", window.location.href)
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
        const provider = createCollabProvider({
          awareness,
          document,
          name: room,
          url: url.href,
          onAuthenticated: ({ scope }) => {
            if (!active || ending) return
            const readOnly = scope === "readonly"
            awareness?.setLocalState(
              readOnly ? null : { user: { id: user.id } },
            )
            setReadonly(readOnly)
          },
          onAuthenticationFailed: ({ reason }) => {
            fail(reason === "collab.forbidden" ? "denied" : "fallback")
          },
          onClose: ({ event }) => {
            if (!active || ending) return
            if (event.reason === "collab.closed") restart()
            else if (event.reason === "collab.tooLarge") {
              setChangesNotSaved(true)
              if (restartedTooLarge.current) fail("fallback")
              else {
                restartedTooLarge.current = true
                acceptedGeneration.current = null
                restart()
              }
            } else if (event.reason === "collab.forbidden") fail("denied")
            else if (!event.reason) drop()
            else fail("fallback")
          },
          onDisconnect: () => drop(),
          onStateless: ({ payload }) => {
            if (!active || ending) return
            let message: unknown
            try {
              message = JSON.parse(payload)
            } catch {
              return // Invalid JSON never becomes UI text or a console error.
            }
            if (
              message === null ||
              typeof message !== "object" ||
              !("type" in message) ||
              typeof message.type !== "string"
            )
              return
            if (message.type === "stored") {
              // The next successful store after a reported checkpoint error
              // (DJA-515 S2, F3): the notices go away on their own and the
              // draft and the live editing keep going. Without a visible
              // notice this is a no-op.
              setSaveFailed(false)
              setTooLong(false)
              return
            }
            if (
              message.type !== "error" ||
              !("key" in message) ||
              typeof message.key !== "string"
            )
              return
            if (message.key === chrome.tooLongKey) setTooLong(true)
            // Any other AppError key maps to the same generic notice: the
            // key itself is never shown nor translated directly.
            else setSaveFailed(true)
          },
          onSynced: ({ state }) => {
            if (!active || ending || !state) return
            if (reconnect !== undefined) {
              clearTimeout(reconnect)
              reconnect = undefined
            }
            // Sync alone does not disarm the fallback timer: the collab
            // editor must also be mounted before the page is considered up.
            syncedRef.current = true
            checkGeneration()
            if (ending || !live) return
            setSession(live)
            setSynced(true)
            setPending(provider.hasUnsyncedChanges)
            if (editorReadyRef.current) disarmFallbackTimer()
          },
          onUnsyncedChanges: ({ number }) => {
            if (active && !ending) setPending(number > 0)
          },
        })
        live = { attempt, document, provider }
      })
      .catch(() => fail("fallback"))
    return () => {
      active = false
      if (reconnect !== undefined) clearTimeout(reconnect)
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      failRef.current = () => {}
      if (live) live.provider.destroy()
      else awareness?.destroy()
      doc?.destroy()
    }
  }, [attempt, chrome, disarmFallbackTimer, failure, room, user.id])

  if (failure === "fallback")
    return (
      <>
        <p className="mb-2 text-muted-foreground text-xs/relaxed" role="status">
          {t("issue.collabUnavailable")}
        </p>
        {changesNotSaved ? (
          <p className="mb-2 text-destructive text-xs/relaxed" role="alert">
            {t("issue.collabChangesNotSaved")}
          </p>
        ) : null}
        {props.fallback}
      </>
    )

  return (
    <div className="mt-3" data-testid="collab-description">
      <MentionEditor
        aria-label={t(chrome.labelKey)}
        collaboration={
          session === null || failure !== null
            ? undefined
            : { ...session, readonly, user }
        }
        disabled={!synced || readonly || props.readonly || failure !== null}
        id={chrome.editorId}
        key={
          session === null || failure !== null ? "static" : `live-${attempt}`
        }
        onChange={(markdown) => {
          setTooLong(false)
          current.current.onChange(markdown)
        }}
        // Only the live collab editor counts as "mounted" for the fallback
        // timer; the static placeholder is a different editor instance.
        onEditorReady={session === null ? undefined : markEditorReady}
        onMountError={handleMountError}
        placeholder={t(chrome.placeholderKey)}
        testId={chrome.testId}
        value={props.value}
        variant="document"
      />
      <p
        aria-live="polite"
        className="mt-2 min-h-4 text-muted-foreground text-xs/relaxed"
        data-testid="collab-status"
        role={failure === "denied" ? "alert" : "status"}
      >
        {failure === "denied"
          ? t("issue.collabDenied")
          : !synced || pending
            ? t("issue.collabSynchronizing")
            : t("issue.collabSynchronized")}
      </p>
      {changesNotSaved ? (
        <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
          {t("issue.collabChangesNotSaved")}
        </p>
      ) : null}
      {saveFailed ? (
        <div
          className="mt-2 flex items-center gap-2 text-destructive text-xs/relaxed"
          data-testid="collab-save-error"
          role="alert"
        >
          <span className="min-w-0 flex-1">{t("issue.collabSaveFailed")}</span>
          <IconButton
            label={t("issues.dismissError")}
            side="bottom"
            size="icon-sm"
            onClick={() => setSaveFailed(false)}
          >
            <XIcon />
          </IconButton>
        </div>
      ) : null}
      {tooLong ? (
        <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
          {t(chrome.tooLongKey)}
        </p>
      ) : null}
    </div>
  )
}
