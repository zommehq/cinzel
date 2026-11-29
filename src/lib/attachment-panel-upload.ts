/**
 * One active upload of the shared Anexos section. Progress is real byte
 * progress (hash, then ACKed chunks) — never a fake 100% before the server
 * answers `ready`.
 *
 * Every attempt owns its own binding of the identities it was started
 * with: the controller, the target, the file, the deterministic key and
 * the begin id. The binding is what the stale paths read — a cancel whose
 * wait a second file has already taken over, and a reset (target change or
 * teardown), both keep reconciling the old attempt's reservation by its
 * own id (the server-side delete runs even while the newer attempt owns
 * the UI), while every paint (pending id, key, progress, ready row,
 * error) is generation- and identity-guarded after each await, so a stale
 * callback never writes the newer attempt's state or another record's
 * page. The begin answer is the identity of the reservation: the transport
 * keeps it even when the user cancels before it crosses (detached from the
 * user signal, bounded by its network timeout), so a cancel or a reset
 * waits for it and deletes the committed row; an answer that is lost keeps
 * the file and the deterministic key for an explicit retry — never a
 * claimed free quota — and a row that raced to `ready` is preserved and
 * surfaced only while the attempt still owns the UI on the target it was
 * made for.
 */

import {
  type AttachmentDetail,
  buildAttachmentIdempotencyKey,
  isAttachmentAbort,
  reconcileAttachmentCancel,
  type UploadProgress,
  uploadAttachment,
} from "@/lib/attachment-client"
import type { MessageKey, Translate } from "@/lib/i18n/dictionary"
import { createSignalScope, type SignalScope } from "@/lib/signal-store"

/** The record the section belongs to; a change re-targets the section. */
export type AttachmentPanelTarget = {
  id: string
  type: "artifact" | "initiative" | "issue" | "project"
  workspaceId: string
}

/**
 * One upload attempt and the identities it was started with. The record is
 * the attempt's own binding: its callbacks write into it (the begin id,
 * the deterministic key) even after a newer attempt owns the UI or the
 * section was reset, so the stale attempt's reconcile still finds its
 * reservation — the UI signals never hold it, and `startUpload`/`reset`
 * never zero it.
 */
interface UploadAttempt {
  /** The id the begin answered with; learned into the binding by `onBegin`. */
  beginId: string | null
  /** Aborts the chunks and the complete; the begin is detached from it. */
  controller: AbortController
  /** The exact file: an explicit retry re-uploads these bytes. */
  file: File
  /** The identity the attempt was started from; a changed page is foreign. */
  identityBefore: string
  /** The deterministic key, known once the hash finishes (before begin). */
  key: string | null
  /**
   * The in-flight work. Assigned synchronously by `startUpload` before it
   * returns, so a later cancel or reset always sees it defined.
   */
  promise?: Promise<void>
}

/**
 * Builds the upload state. Framework-free: its signals live in `scope`
 * (the panel state passes its own; a standalone state creates its own).
 * The caller must invoke `reset` on target change and disposal: the sub-state
 * owns its abort controller and the file input reference, not the
 * lifecycle. `surfaceReadyRow` lands a completed row on the section's
 * list; `fetchImpl` is the transport seam (the cookie-session `fetch` by
 * default) and `beginTimeoutMs` the bounded-wait seam (the transport's
 * default otherwise), both kept injectable so the state is testable
 * against the frozen `/attachments` contract.
 */
export function createAttachmentUploadState(deps: {
  /** The bounded wait for the begin answer (default: the transport's). */
  beginTimeoutMs?: number
  errorText: (error: unknown, fallback: MessageKey) => string
  fetchImpl?: typeof fetch
  scope?: SignalScope
  surfaceReadyRow: (row: AttachmentDetail) => void
  target: () => AttachmentPanelTarget
  t: Translate
}) {
  const { signal: createSignal } = deps.scope ?? createSignalScope()
  const [uploading, setUploading] = createSignal(false)
  const [uploadName, setUploadName] = createSignal("")
  const [uploadSize, setUploadSize] = createSignal(0)
  const [uploadPhase, setUploadPhase] = createSignal<UploadProgress>({
    fraction: 0,
    phase: "preparing",
  })
  const [uploadResumed, setUploadResumed] = createSignal(false)
  const [uploadError, setUploadError] = createSignal<string | null>(null)
  /** The selected file, kept so a retry re-uploads the exact same bytes. */
  const [uploadFile, setUploadFile] = createSignal<File | null>(null)
  const [uploadPendingId, setUploadPendingId] = createSignal<string | null>(
    null,
  )
  /** The deterministic key, known once the hash finishes (before begin). */
  const [uploadKey, setUploadKey] = createSignal<string | null>(null)

  // The attempt that owns the UI now (or `null` after a reset); its record
  // outlives the UI — the stale cancel and the stale reset read their own
  // bindings. Not UI data: the signals above are the only painted state.
  let currentAttempt: UploadAttempt | null = null
  let fileInput: HTMLInputElement | null = null

  /** The identity the section was started for; a changed page is foreign. */
  const identityOf = () => {
    const current = deps.target()
    return `${current.type}\u0000${current.workspaceId}\u0000${current.id}`
  }

  const uploadStatusLabel = () => {
    const { fraction, phase } = uploadPhase()
    const percent = Math.round(fraction * 100)
    if (phase === "preparing")
      return uploadResumed()
        ? deps.t("attachments.resuming")
        : deps.t("attachments.preparing", { percent })
    if (phase === "uploading")
      return deps.t("attachments.uploading", { percent })
    return deps.t("attachments.finalizing")
  }

  function clearUploadState() {
    setUploadError(null)
    setUploadFile(null)
    setUploadKey(null)
    setUploadName("")
    setUploadPendingId(null)
    setUploadPhase({ fraction: 0, phase: "preparing" })
    setUploadResumed(false)
    setUploadSize(0)
    setUploading(false)
  }

  /**
   * The in-flight attempt. A ready result only paints on the target it was
   * started from (generation and identity guards after the await); a
   * failure after the begin keeps the pending row, the key and the file
   * (the dismiss and the retry use them); an abort clears nothing itself —
   * the cancel and reset paths own that state and the reconcile.
   */
  async function performUpload(file: File, attempt: UploadAttempt) {
    const mediaType = file.type === "" ? "application/octet-stream" : file.type
    try {
      const current = deps.target()
      const result = await uploadAttachment({
        beginTimeoutMs: deps.beginTimeoutMs,
        fetchImpl: deps.fetchImpl,
        file,
        onBegin: (detail) => {
          // The binding keeps the id even when this attempt is stale (a
          // newer attempt owns the UI, or the section was reset): the
          // stale reconcile resolves its reservation by it.
          attempt.beginId = detail.id
          if (currentAttempt !== attempt) return
          setUploadPendingId(detail.id)
          if (detail.receivedChunkIndexes.length > 0) setUploadResumed(true)
        },
        onHashComplete: (sha256) => {
          try {
            const key = buildAttachmentIdempotencyKey({
              byteSize: file.size,
              filename: file.name,
              mediaType,
              sha256,
              target: { id: current.id, type: current.type },
              workspaceId: current.workspaceId,
            })
            attempt.key = key
            if (currentAttempt === attempt) setUploadKey(key)
          } catch {
            attempt.key = null
            if (currentAttempt === attempt) setUploadKey(null)
          }
        },
        onProgress: (progress) => {
          // A stale attempt never paints the newer attempt's progress.
          if (currentAttempt === attempt) setUploadPhase(progress)
        },
        signal: attempt.controller.signal,
        target: { id: current.id, type: current.type },
        workspaceId: current.workspaceId,
      })
      if (currentAttempt !== attempt || identityOf() !== attempt.identityBefore)
        return
      currentAttempt = null
      deps.surfaceReadyRow(result.detail)
      clearUploadState()
    } catch (error) {
      // A stale attempt (replaced, or reset) never paints: its cancel or
      // reset path owns the reservation's reconcile, and the newer attempt
      // (or the new target) owns the UI.
      if (currentAttempt !== attempt) return
      if (isAttachmentAbort(error)) {
        // The cancel path cleared the row and reconciles the reservation
        // by the attempt's own begin id.
        setUploading(false)
        return
      }
      // A failure after the begin keeps the pending row and the key: the
      // dismiss button reconciles them instead of leaving an orphan.
      setUploading(false)
      setUploadError(deps.errorText(error, "attachments.failed"))
    }
  }

  function startUpload(file: File) {
    if (uploading()) return
    setUploadError(null)
    setUploadName(file.name)
    setUploadSize(file.size)
    setUploadFile(file)
    setUploadPendingId(null)
    setUploadKey(null)
    setUploadResumed(false)
    setUploadPhase({ fraction: 0, phase: "preparing" })
    setUploading(true)
    const controller = new AbortController()
    const attempt: UploadAttempt = {
      beginId: null,
      controller,
      file,
      identityBefore: identityOf(),
      key: null,
    }
    currentAttempt = attempt
    attempt.promise = performUpload(file, attempt)
  }

  function retryUpload() {
    const file = uploadFile()
    if (file === null || uploading()) return
    void startUpload(file)
  }

  /**
   * Reconciles one pending row by id after a cancel's or a reset's awaits:
   * the server-side read/delete always runs (the reservation must not
   * outlive the attempt that started it), while the painting is gated — a
   * row that raced to `ready` is preserved and surfaced only while the
   * attempt still owns the UI and the section still shows the target the
   * row was made for, and a reconcile that fails becomes the page's error
   * only in the same case. A moved or taken-over page is left untouched.
   */
  async function reconcileAttempt(
    attempt: UploadAttempt | null,
    id: string,
    identityBefore: string,
  ) {
    const stillOwned = () => currentAttempt === attempt
    try {
      const outcome = await reconcileAttachmentCancel({
        fetchImpl: deps.fetchImpl,
        id,
      })
      if (outcome === null || outcome.status !== "ready") return
      if (!stillOwned() || identityOf() !== identityBefore) return
      deps.surfaceReadyRow(outcome)
    } catch (error) {
      if (isAttachmentAbort(error) || !stillOwned()) return
      if (identityOf() !== identityBefore) return
      setUploadError(deps.errorText(error, "attachments.failed"))
    }
  }

  /**
   * Aborts the in-flight work, then reconciles the pending row by id. The
   * begin answer is kept by the transport even when the user cancels
   * before it crosses (it is detached from this signal and bounded by its
   * network timeout), so the cancel waits for it and deletes the committed
   * reservation — the id is learned into the attempt's own binding, which
   * a second file or a reset never zeroes: a second file selected during
   * the wait uploads intact, and this reconcile still deletes the first
   * row without touching its state; a row that raced to `ready` is kept
   * and surfaced as the completed file, never reported as a cancelled
   * upload; an answer that was lost keeps the file and the deterministic
   * key for an explicit retry, never a claimed free quota. After a failure
   * the same path clears the local row and reconciles the server row, so
   * a partial upload is never left orphaned.
   */
  async function cancelUpload() {
    const attempt = currentAttempt
    const identityBefore = identityOf()
    const pendingId = uploadPendingId()
    // The cancel interrupts in-flight work (the progress row's X); the
    // dismiss clears a settled failure (the error row's button).
    const interruptsInFlight = attempt !== null && uploading()
    if (attempt !== null) attempt.controller.abort()
    clearUploadState()
    if (attempt === null) {
      // A never started upload with a known row: the dismiss reconciles
      // the pending row, if any.
      if (pendingId !== null)
        await reconcileAttempt(null, pendingId, identityBefore)
      return
    }
    // In flight: wait for the attempt's bounded work — the begin cannot be
    // aborted away by this signal and is bounded by the transport's
    // network timeout, so the wait always ends and the id, when it exists,
    // is learned into the attempt's own binding.
    await (attempt.promise ?? Promise.resolve())
    const id = attempt.beginId ?? pendingId
    if (id !== null) {
      // The reservation is reconciled by id even when a newer attempt now
      // owns the UI (a second file during the cancel) or the section was
      // reset: the server-side delete keeps running; only the painting
      // inside the reconcile stays gated.
      await reconcileAttempt(attempt, id, identityBefore)
      return
    }
    // The answer never crossed: the reservation may still exist on the
    // server under the deterministic key. Only an interrupted in-flight
    // attempt keeps the explicit retry state (file + key + error) — a
    // dismiss of a settled failure just clears — and only while this
    // attempt still owns the UI; never a false success or a free-quota
    // claim.
    if (!interruptsInFlight) return
    if (currentAttempt !== attempt) return
    if (attempt.key === null) return
    setUploadFile(attempt.file)
    setUploadKey(attempt.key)
    if (uploadError() === null)
      setUploadError(deps.errorText(null, "attachments.failed"))
  }

  /**
   * Aborts the in-flight work and clears the whole upload state (target
   * change, or teardown after hydration). The attempt's own binding keeps
   * the begin id and the promise: the protected begin keeps running
   * (detached, bounded by its watchdog) and, when it answers, its pending
   * row is reconciled by id from the binding — a server-side delete, never
   * a setter on the new or disposed target.
   */
  function reset() {
    const attempt = currentAttempt
    if (attempt !== null) attempt.controller.abort()
    currentAttempt = null
    clearUploadState()
    if (attempt === null) return
    // The stale guard compares against the identity the attempt itself
    // captured (`attempt.identityBefore`). Reading `identityOf()` here for
    // the discarded `attempt === null` path was a dead reactive read — and
    // inside the effect callback it fired the strict-read warnings, so it
    // is removed, not untracked.
    void (attempt.promise ?? Promise.resolve()).then(() => {
      const id = attempt.beginId
      if (id !== null)
        void reconcileAttempt(attempt, id, attempt.identityBefore)
    })
  }

  function attachFileInput(element: HTMLInputElement | null | undefined) {
    fileInput = element ?? null
  }

  function triggerFilePicker() {
    fileInput?.click()
  }

  function onFileSelected(event: { currentTarget: EventTarget | null }) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (file === undefined) return
    void startUpload(file)
  }

  return {
    attachFileInput,
    cancelUpload,
    onFileSelected,
    retryUpload,
    reset,
    triggerFilePicker,
    uploadError,
    uploadFile,
    uploadKey,
    uploadName,
    uploadPhase,
    uploadSize,
    uploadStatusLabel,
    uploading,
  }
}
