import type { HocuspocusProvider } from "@hocuspocus/provider"
import type { ReactNode } from "react"
import { useCallback, useEffect, useRef, useState } from "react"
import type { Awareness } from "y-protocols/awareness"
import type { Doc, RelativePosition, Text } from "yjs"
import { IconButton } from "@/components/app/icon-button"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { contentHash } from "@/server/content-hash"
import XIcon from "~icons/tabler/x"

/**
 * Live (collaborative) editing of a document body, DJA-515 S4.
 *
 * The body stays the Markdown textarea it already is: the shared type is a
 * `Y.Text` under the root key `markdown`, so the textarea is the editor and
 * Yjs only carries deltas. Nothing here seeds the room from the loader — the
 * hub owns seeding and checkpoints (ADR 0006, decision 6) — and the
 * collaborative surface mounts after the room syncs. Before that, and on any
 * refusal or drop the session cannot recover from, the parent's normal
 * textarea (with its `expectedVersion` save) is rendered instead, holding the
 * draft the live session had already produced.
 *
 * A textarea's API value never holds CR (HTML sanitizes CRLF and CR to LF),
 * so the editor shows the LF projection of the shared text and every delta is
 * translated back to the raw Y.Text offsets before it is sent: a pre-existing
 * CRLF or CR body stays editable in the room, and newlines the person never
 * touched keep their bytes.
 *
 * Transport sync is not persistence: after a local edit, the hub echoing
 * `onUnsyncedChanges(0)` only says the bytes left this side. The way out
 * waits for the hub's stateless `{type:"stored", bodyHash}` receipt, digested
 * over the raw body the domain stores (the same SHA-256 as `contentHash`), so
 * CRLF and CR bytes count as stored, not the textarea's LF view. A receipt of
 * an older body, without a hash or malformed confirms nothing.
 */

type Failure = "fallback" | "denied"

/** The shared type the hub and this client agree on for a markdown body. */
const MARKDOWN_FIELD = "markdown"

/** Typing reaches Yjs as a delta tagged with this origin, never a whole write. */
const LOCAL_ORIGIN = "cinzel-textarea"

/** How long "Concluir" waits for the hub to acknowledge pending changes. */
const FINISH_TIMEOUT_MS = 10_000

interface Session {
  attempt: number
  document: Doc
  provider: HocuspocusProvider
}

interface AcceptedGeneration {
  artifactId: string
  value: string
}

/** The IME draft, in the coordinates it was started in. */
interface Composition {
  /** The raw shared text under the LF view, to translate the draft's range. */
  raw: string
  /** Relative so a remote change that lands mid-draft cannot move it. */
  position: RelativePosition | null
  text: string
}

/**
 * The LF view of the shared text — what a textarea holds for it, since HTML
 * sanitizes CRLF and CR to LF. A lone CR costs one UTF-16 unit on both sides;
 * only a CRLF pair makes the view and the raw text diverge.
 */
function apiValue(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

/** True when the boundary at `index` would cut a surrogate pair in two. */
function splitsPair(text: string, index: number): boolean {
  const before = text.charCodeAt(index - 1)
  const after = text.charCodeAt(index)
  return (
    index > 0 &&
    index < text.length &&
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  )
}

/**
 * Maps a range counted in the LF view onto the same range in the raw shared
 * text, where every view newline that came from a CRLF costs one extra unit.
 */
function viewRangeToRaw(
  raw: string,
  viewStart: number,
  viewEnd: number,
): { rawEnd: number; rawStart: number } {
  let rawStart = -1
  let rawEnd = -1
  let viewIndex = 0
  let rawIndex = 0
  while (rawIndex < raw.length) {
    if (rawStart === -1 && viewIndex === viewStart) rawStart = rawIndex
    if (rawEnd === -1 && viewIndex === viewEnd) {
      rawEnd = rawIndex
      if (rawStart !== -1) break
    }
    rawIndex +=
      raw.charCodeAt(rawIndex) === 13 && raw.charCodeAt(rawIndex + 1) === 10
        ? 2
        : 1
    viewIndex += 1
  }
  if (rawStart === -1) rawStart = rawIndex
  if (rawEnd === -1) rawEnd = rawIndex
  return { rawStart, rawEnd }
}

export interface CollabArtifactBodyProps {
  artifactId: string
  /** The normal editing surface, rendered when the room is not usable. */
  fallback: ReactNode
  onChange: (markdown: string) => void
  /** Leaves live editing (back to the preview); never calls a save command. */
  onFinish: () => void
  /** Reports which surface the user is on, so the parent drops its own buttons. */
  onModeChange?: (mode: "collab" | "normal") => void
  readonly: boolean
  user: { id: string; name: string }
  /** The server copy: the starting text of the textarea, never a seed. */
  value: string
}

interface TextChange {
  insert: string
  offset: number
  removed: number
}

/**
 * The smallest single replace between two strings. Everything outside the
 * changed region stays where it is, which is what keeps a keystroke a delta
 * instead of a rewrite of the document. Region boundaries never cut a
 * surrogate pair: a delta replaces a whole emoji or leaves it shared.
 */
export function diffStrings(previous: string, next: string): TextChange {
  const shared = Math.min(previous.length, next.length)
  let offset = 0
  while (
    offset < shared &&
    previous.charCodeAt(offset) === next.charCodeAt(offset)
  ) {
    offset += 1
  }
  // A shared prefix may end between the halves of a pair that differs only
  // in its low surrogate; pull the boundary back before the pair.
  if (offset > 0 && offset < previous.length && splitsPair(previous, offset))
    offset -= 1
  let endPrevious = previous.length
  let endNext = next.length
  while (
    endPrevious > offset &&
    endNext > offset &&
    previous.charCodeAt(endPrevious - 1) === next.charCodeAt(endNext - 1)
  ) {
    endPrevious -= 1
    endNext -= 1
  }
  // Symmetrically, a shared suffix may start between the halves of a pair
  // the change replaces; push the boundary past the pair.
  if (endPrevious < previous.length && splitsPair(previous, endPrevious))
    endPrevious += 1
  if (endNext < next.length && splitsPair(next, endNext)) endNext += 1
  return {
    insert: next.slice(offset, endNext),
    offset,
    removed: endPrevious - offset,
  }
}

/**
 * Writes a new string into the textarea without disturbing the caret, the
 * selection or the scroll position when the change sits elsewhere in the text.
 * Only positions at or after the changed region shift.
 */
export function applyTextAreaValue(
  element: HTMLTextAreaElement,
  previous: string,
  next: string,
): void {
  const change = diffStrings(previous, next)
  const regionEnd = change.offset + change.removed
  const growth = change.insert.length - change.removed
  const focused = document.activeElement === element
  const selectionStart = element.selectionStart
  const selectionEnd = element.selectionEnd
  const scrollTop = element.scrollTop
  element.value = next
  if (!focused) return
  const adjust = (position: number) => {
    let shifted: number
    if (position <= change.offset) shifted = position
    else if (position >= regionEnd) shifted = position + growth
    else shifted = Math.min(position, change.offset + change.insert.length)
    // A restored caret never sits between the halves of an emoji.
    if (splitsPair(next, shifted)) shifted += 1
    return shifted
  }
  const start = adjust(selectionStart)
  const end = Math.max(start, adjust(selectionEnd))
  element.setSelectionRange(start, end)
  element.scrollTop = scrollTop
}

/**
 * Live editing of one document body. A provider and its Y.Doc share one
 * lifetime, so a loader refresh never reseeds the text of another session.
 */
export function CollabArtifactBody(props: CollabArtifactBodyProps) {
  const { t } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const [changesNotSaved, setChangesNotSaved] = useState(false)
  // A local edit whose persistence the hub has not yet confirmed with a
  // matching "stored". Remote changes never set it: their author waits.
  const [dirty, setDirty] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [finishing, setFinishing] = useState(false)
  const [pending, setPending] = useState(true)
  const [readonly, setReadonly] = useState(true)
  const [saveFailed, setSaveFailed] = useState(false)
  const [synced, setSynced] = useState(false)
  const [tooLong, setTooLong] = useState(false)
  // The session identity the awareness publishes: only the id, never the name.
  const [user] = useState(() => ({ id: props.user.id }))
  const acceptedGeneration = useRef<AcceptedGeneration | null>(null)
  const current = useRef(props)
  current.current = props
  const restartedTooLarge = useRef(false)
  const composeBox = useRef<{ active: boolean; draft: Composition | null }>({
    active: false,
    draft: null,
  })
  // Mirror of the dirty state for provider callbacks, which run outside the
  // render that set it.
  const dirtyRef = useRef(false)
  // The raw body last known stored: the exact text the hub confirmed with a
  // matching "stored", or the room text as the session synced it with nothing
  // of ours in flight. A local edit back to this snapshot stores nothing new.
  const confirmedRawRef = useRef<string | null>(null)
  const failRef = useRef<(kind: Failure) => void>(() => {})
  // The LF view the textarea holds; every delta is computed against it.
  const localValue = useRef(apiValue(props.value))
  // The raw shared text those view coordinates belong to, kept current even
  // while an IME draft defers the DOM pull.
  const rawRef = useRef(props.value)
  // The Yjs position helpers, taken from the same module load as the Doc.
  const positionsRef = useRef<{
    absolute: (
      position: RelativePosition,
      document: Doc,
    ) => { index: number } | null
    relative: (ytext: Text, index: number) => RelativePosition
  } | null>(null)
  // The drop rules run from provider callbacks that outlive the render that
  // set the state, so the sync flag they read lives in a ref.
  const syncedRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The shared type of the live session, or the cleared slot after a handoff.
  const typesRef = useRef<{ doc: Doc | null; ytext: Text | null }>({
    doc: null,
    ytext: null,
  })

  /** Pulls the shared text into the textarea after a remote change. */
  const pullRemote = useCallback(() => {
    const ytext = typesRef.current.ytext
    if (ytext === null) return
    const nextRaw = ytext.toString()
    rawRef.current = nextRaw
    const next = apiValue(nextRaw)
    const previous = localValue.current
    localValue.current = next
    const element = textareaRef.current
    // The view only moves when the sanitized text moved; a shared-text change
    // that only swapped newline forms never touches the DOM, the caret or the
    // scroll, and the parent's draft still gets the room's exact bytes.
    if (next !== previous && element !== null)
      applyTextAreaValue(element, previous, next)
    // A remote change never makes this draft dirty; it can only carry it
    // back to the body the hub already confirmed.
    if (dirtyRef.current && nextRaw === confirmedRawRef.current) {
      dirtyRef.current = false
      setDirty(false)
    }
    current.current.onChange(nextRaw)
  }, [])

  /**
   * Applies one raw-coordinate [offset, removed, insert] edit and reconciles
   * the textarea's LF view with it.
   */
  const applyChange = useCallback((change: TextChange, previous: string) => {
    const types = typesRef.current
    if (types.doc === null || types.ytext === null) return
    types.doc.transact(() => {
      if (change.removed > 0) types.ytext?.delete(change.offset, change.removed)
      if (change.insert.length > 0)
        types.ytext?.insert(change.offset, change.insert)
    }, LOCAL_ORIGIN)
    const nextRaw = types.ytext.toString()
    rawRef.current = nextRaw
    const next = apiValue(nextRaw)
    localValue.current = next
    const element = textareaRef.current
    // The DOM is only rewritten when it is behind the shared text (a remote
    // change that waited, or a rebased draft); for a plain keystroke the
    // browser already holds the text and the caret the person left.
    if (element !== null && element.value !== next)
      applyTextAreaValue(element, previous, next)
    // A local edit is unconfirmed unless it carried the body back to the
    // snapshot the hub already stored: then there is nothing to wait for.
    const nextDirty = nextRaw !== confirmedRawRef.current
    if (nextDirty !== dirtyRef.current) {
      dirtyRef.current = nextDirty
      setDirty(nextDirty)
    }
    current.current.onChange(nextRaw)
  }, [])

  /** Pushes what the textarea holds as one delta on the raw shared text. */
  const pushLocal = useCallback(() => {
    const element = textareaRef.current
    if (element === null) return
    const previous = localValue.current
    const change = diffStrings(previous, element.value)
    if (change.insert.length === 0 && change.removed === 0) return
    // The diff counts LF-view positions; the shared text counts raw UTF-16
    // units. Every new delta crosses that boundary here.
    const region = viewRangeToRaw(
      rawRef.current,
      change.offset,
      change.offset + change.removed,
    )
    applyChange(
      {
        insert: change.insert,
        offset: region.rawStart,
        removed: region.rawEnd - region.rawStart,
      },
      previous,
    )
  }, [applyChange])

  // The IME draft is held back while it is uncommitted, and applied at the
  // position its caret now holds, so a remote change that lands mid-draft
  // cannot move the edit to the wrong offset.
  const handleCompositionStart = useCallback(() => {
    const element = textareaRef.current
    const types = typesRef.current
    const positions = positionsRef.current
    const raw = rawRef.current
    composeBox.current = {
      active: true,
      draft:
        element === null || types.ytext === null || positions === null
          ? null
          : {
              // The caret is a view position; the anchor rides the raw text.
              position: positions.relative(
                types.ytext,
                viewRangeToRaw(
                  raw,
                  element.selectionStart,
                  element.selectionStart,
                ).rawStart,
              ),
              raw,
              text: element.value,
            },
    }
  }, [])

  const handleCompositionEnd = useCallback(() => {
    const element = textareaRef.current
    const draft = composeBox.current.draft
    composeBox.current = { active: false, draft: null }
    if (element === null) return
    const base = draft === null ? localValue.current : draft.text
    const change = diffStrings(base, element.value)
    if (change.insert.length > 0 || change.removed > 0) {
      const region = viewRangeToRaw(
        draft === null ? rawRef.current : draft.raw,
        change.offset,
        change.offset + change.removed,
      )
      const positions = positionsRef.current
      const doc = typesRef.current.doc
      const absolute =
        draft?.position !== null &&
        draft !== null &&
        positions !== null &&
        doc !== null
          ? positions.absolute(draft.position, doc)
          : null
      applyChange(
        {
          insert: change.insert,
          offset: absolute === null ? region.rawStart : absolute.index,
          removed: region.rawEnd - region.rawStart,
        },
        base,
      )
    }
    // Whatever arrived while the draft was open goes into the textarea now.
    pullRemote()
  }, [applyChange, pullRemote])

  // The 5-second fallback timer covers the room, not an editor bundle: this
  // surface is the textarea itself, so a synced room is a ready editor.
  const disarmFallbackTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    props.onModeChange?.(failure === "fallback" ? "normal" : "collab")
  }, [failure, props.onModeChange])

  useEffect(() => {
    if (failure !== null) return
    let active = true
    let ending = false
    let awareness: Awareness | undefined
    let live: Session | undefined
    let doc: Doc | undefined
    const fail = (kind: Failure) => {
      if (!active || ending) return
      ending = true
      live?.provider.disconnect()
      // Handing the text back while the hub holds changes we have not seen
      // stored means the draft on screen may not be on the server.
      if (live?.provider.hasUnsyncedChanges) setChangesNotSaved(true)
      setFailure(kind)
    }
    failRef.current = fail
    const timer = setTimeout(() => fail("fallback"), 5000)
    timerRef.current = timer
    // A close without a reason after the first sync is transient: the provider
    // reconnects with the same document and the textarea waits read-only until
    // it syncs again. No sync within 10 s, or three drops within a minute,
    // falls back to the normal surface with the draft it already holds.
    let reconnect: ReturnType<typeof setTimeout> | undefined
    const drops: number[] = []
    const drop = () => {
      // A lost socket reports close and then disconnect, so this runs twice;
      // the second pass must not read the first one's bookkeeping as a room
      // that never synced.
      if (!active || ending || reconnect !== undefined) return
      if (!syncedRef.current) {
        fail("fallback")
        return
      }
      const now = Date.now()
      while (drops.length > 0 && now - (drops[0] ?? now) >= 60_000)
        drops.shift()
      drops.push(now)
      if (drops.length >= 3) {
        fail("fallback")
        return
      }
      // The text is held and the surface goes read-only until it syncs again.
      setSynced(false)
      syncedRef.current = false
      reconnect = setTimeout(() => fail("fallback"), 10_000)
    }
    const restart = () => {
      if (!active || ending) return
      ending = true
      live?.provider.disconnect()
      syncedRef.current = false
      setSynced(false)
      setPending(true)
      setReadonly(true)
      setAttempt((value) => value + 1)
    }
    const checkGeneration = () => {
      if (!live || !active || ending) return
      const next: unknown = live.document.getMap("cinzel").get("generation")
      if (typeof next !== "string") return
      const previous = acceptedGeneration.current
      acceptedGeneration.current = { artifactId: props.artifactId, value: next }
      if (previous?.artifactId === props.artifactId && previous.value !== next)
        restart()
    }
    void Promise.all([
      import("@/lib/collab-provider"),
      import("yjs"),
      import("y-protocols/awareness"),
    ])
      .then(([{ createCollabProvider }, yjs, { Awareness }]) => {
        if (!active || ending) return
        const { Doc } = yjs
        positionsRef.current = {
          absolute: (position, document) =>
            yjs.createAbsolutePositionFromRelativePosition(position, document),
          relative: (ytext, index) =>
            yjs.createRelativePositionFromTypeIndex(ytext, index),
        }
        const document = new Doc()
        doc = document
        awareness = new Awareness(document)
        awareness.setLocalState(null)
        const ytext = document.getText(MARKDOWN_FIELD)
        typesRef.current = { doc: document, ytext }
        ytext.observe((_event, transaction) => {
          if (transaction.origin === LOCAL_ORIGIN) return
          // The raw text is current even while a draft defers the DOM pull,
          // so a delta composed after a remote CRLF still maps correctly.
          rawRef.current = ytext.toString()
          if (composeBox.current.active) {
            // Mid-draft the DOM holds the IME's uncommitted text: the remote
            // change waits for compositionend, which rebases the draft.
            return
          }
          pullRemote()
        })
        document.getMap("cinzel").observe(checkGeneration)
        const url = new URL("/collab", window.location.href)
        url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
        const provider = createCollabProvider({
          awareness,
          document,
          name: `artifact:${props.artifactId}`,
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
              // Only the digest of the body the hub really stored is a
              // persistence receipt: a notice without one (the old stateless
              // format) confirms nothing and clears no reported failure.
              if (
                !("bodyHash" in message) ||
                typeof message.bodyHash !== "string"
              )
                return
              const receipt = message.bodyHash
              const snapshot = rawRef.current
              void contentHash(snapshot)
                .then((digest) => {
                  // The digest is async: it may only vouch for the session
                  // that received the receipt and the body it digested. A
                  // replaced session or a keystroke that landed mid-digest
                  // makes this receipt somebody else's confirmation.
                  if (!active || ending) return
                  if (rawRef.current !== snapshot) return
                  // A receipt of an older body than the one on screen
                  // confirms nothing this session still holds.
                  if (digest !== receipt) return
                  confirmedRawRef.current = snapshot
                  dirtyRef.current = false
                  setDirty(false)
                  // The hub stored the body now on screen: the notices from a
                  // reported checkpoint failure are settled (DJA-515 S2, F3).
                  setSaveFailed(false)
                  setTooLong(false)
                })
                .catch(() => {})
              return
            }
            if (
              message.type !== "error" ||
              !("key" in message) ||
              typeof message.key !== "string"
            )
              return
            if (message.key === "errors.artifact.bodyTooLong") setTooLong(true)
            // Any other AppError key maps to the same generic notice: the
            // network key is never shown nor translated directly.
            else setSaveFailed(true)
          },
          onSynced: ({ state }) => {
            if (!active || ending || !state) return
            if (reconnect !== undefined) {
              clearTimeout(reconnect)
              reconnect = undefined
            }
            // A pre-existing CRLF or CR body opens live: the textarea holds
            // its LF view and every delta carries the raw offsets, so the
            // room keeps its bytes and nothing was written by this session.
            pullRemote()
            // A synced body with nothing of ours in flight is the starting
            // point known stored: leaving without an edit waits for no write.
            if (!dirtyRef.current) confirmedRawRef.current = rawRef.current
            syncedRef.current = true
            checkGeneration()
            if (ending || !live) return
            setSynced(true)
            setPending(provider.hasUnsyncedChanges)
            disarmFallbackTimer()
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
      typesRef.current = { doc: null, ytext: null }
      composeBox.current = { active: false, draft: null }
      syncedRef.current = false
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
  }, [
    attempt,
    disarmFallbackTimer,
    failure,
    props.artifactId,
    pullRemote,
    user.id,
  ])

  // What the hub has not stored: bytes it has not acknowledged, an edit whose
  // persistence no receipt has confirmed, or a failed checkpoint it reported.
  // The label says "sending", never "saved", while any of that holds.
  const unsaved = pending || dirty || saveFailed || tooLong
  // Only an unconfirmed write holds the person in the live surface: a session
  // that never synced has nothing in flight to lose by leaving.
  const stuck = synced && (saveFailed || tooLong)

  // "Concluir" waits for the hub to store what is in flight, so a live draft
  // is never torn down before the hub holds it: the transport reaching zero
  // only moved the bytes off this side, and the wait ends on the "stored"
  // receipt that digests the body on screen. The bounded wait leaves the user
  // editing with the generic notice instead of losing the draft.
  useEffect(() => {
    if (!finishing) return
    if (!pending && !dirty) {
      setFinishing(false)
      current.current.onFinish()
      return
    }
    const timer = setTimeout(() => {
      setFinishing(false)
      setSaveFailed(true)
    }, FINISH_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [finishing, pending, dirty])

  if (failure === "fallback")
    return (
      <>
        <p
          className="mb-2 text-muted-foreground text-xs/relaxed"
          data-testid="collab-fallback"
          role="status"
        >
          {t("artifacts.collabUnavailable")}
        </p>
        {changesNotSaved ? (
          <p className="mb-2 text-destructive text-xs/relaxed" role="alert">
            {t("artifacts.collabChangesNotSaved")}
          </p>
        ) : null}
        {props.fallback}
      </>
    )

  return (
    <div className="min-w-0" data-testid="collab-artifact-body">
      <Textarea
        aria-busy={!synced}
        aria-label={t("artifacts.editorPlaceholder")}
        className="min-h-20 resize-y font-mono"
        data-testid="artifact-body"
        defaultValue={props.value}
        id="artifact-body"
        name="bodyMarkdown"
        onCompositionEnd={handleCompositionEnd}
        onCompositionStart={handleCompositionStart}
        onInput={() => {
          // Mid-draft the DOM text is the IME's uncommitted text: pushing it
          // would fragment the word. compositionend pushes it as one delta.
          if (!composeBox.current.active) pushLocal()
        }}
        placeholder={t("artifacts.editorPlaceholder")}
        readOnly={!synced || readonly || props.readonly || failure === "denied"}
        ref={textareaRef}
        rows={12}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          disabled={finishing || stuck}
          onClick={() => {
            // Nothing synced, or nothing unconfirmed (no bytes in flight and
            // no local edit without a matching receipt): leave at once, the
            // room holds no half of this session's work.
            if (!synced || (!pending && !dirty)) {
              props.onFinish()
              return
            }
            setFinishing(true)
          }}
          size="sm"
          variant="outline"
        >
          {finishing
            ? t("artifacts.collabSending")
            : t("artifacts.collabFinish")}
        </Button>
        <p
          aria-live="polite"
          className="min-w-0 flex-1 text-muted-foreground text-xs/relaxed"
          data-testid="collab-status"
          role={failure === "denied" ? "alert" : "status"}
        >
          {failure === "denied"
            ? t("artifacts.collabDenied")
            : !synced
              ? t("artifacts.collabSynchronizing")
              : unsaved || finishing
                ? t("artifacts.collabSending")
                : t("artifacts.collabSynchronized")}
        </p>
      </div>
      {changesNotSaved ? (
        <p className="mt-2 text-destructive text-xs/relaxed" role="alert">
          {t("artifacts.collabChangesNotSaved")}
        </p>
      ) : null}
      {saveFailed ? (
        <div
          className="mt-2 flex items-center gap-2 text-destructive text-xs/relaxed"
          data-testid="collab-save-error"
          role="alert"
        >
          <span className="min-w-0 flex-1">
            {t("artifacts.collabSaveFailed")}
          </span>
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
          {t("errors.artifact.bodyTooLong")}
        </p>
      ) : null}
    </div>
  )
}
