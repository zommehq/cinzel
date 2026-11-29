/**
 * State and IO of the shared Anexos section. Lives beside the client
 * transport so the panel component is pure presentation; everything that
 * talks to the server runs here, started from an effect (never during
 * render or SSR), with one active
 * upload and one active download at a time.
 *
 * The section state composes the list/lifecycle state (this module) with
 * the one active upload (`attachment-panel-upload.ts`) and the one active
 * download (`attachment-panel-download.ts`), each owning its own signals,
 * abort controller and cleanup through the `reset` it exposes.
 *
 * Invariants kept here:
 * - progress is real byte progress (hash, then ACKed chunks), never a
 *   fake 100% before the server answers `ready`;
 * - a cancel reconciles the pending row against the server (deleted only
 *   while `uploading`; a row that raced to `ready` is surfaced as the
 *   completed file) — no partial cancel is treated as success;
 * - a target change aborts the previous target's reads and loads the new
 *   one, so one record's state never renders on another's page.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  AttachmentClientError,
  type AttachmentDetail,
  isAttachmentAbort,
  listAttachments,
} from "@/lib/attachment-client"
import type { DownloadProgress } from "@/lib/attachment-panel-download"
import { createAttachmentDownloadState } from "@/lib/attachment-panel-download"
import {
  type AttachmentPanelTarget,
  createAttachmentUploadState,
} from "@/lib/attachment-panel-upload"
import type { I18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { isKnownErrorKey, translateErrorKey } from "@/lib/i18n/errors"
import { createSignalScope } from "@/lib/signal-store"

export type { AttachmentPanelTarget, DownloadProgress }

/**
 * Builds the framework-free section state (testable without React). IO
 * starts only when `activate()` runs — the hook calls it from an effect, so
 * the server render never starts a request — and `deactivate()` aborts and
 * resets everything. State lives in one signal scope: `subscribe` and
 * `getVersion` feed `useSyncExternalStore`; the accessors return the latest
 * values. The i18n dependency keeps the module free of the provider
 * context, so the state is testable against the real catalogs.
 */
export function createAttachmentPanelState(
  target: () => AttachmentPanelTarget,
  i18n: I18n,
) {
  const { t, formatNumber } = i18n
  const scope = createSignalScope()
  const createSignal = scope.signal

  // --- list -----------------------------------------------------------------
  const [rows, setRows] = createSignal<AttachmentDetail[]>([])
  const [canUpload, setCanUpload] = createSignal<boolean | null>(null)
  const [nextCursor, setNextCursor] = createSignal<string | null>(null)
  const [loadingList, setLoadingList] = createSignal(false)
  const [listError, setListError] = createSignal<string | null>(null)
  const [loadMorePending, setLoadMorePending] = createSignal(false)

  // Controllers and closure state of the list; the transfers own their own.
  let listAbort: AbortController | null = null
  let listEpoch = 0

  const identity = () => {
    const current = target()
    return `${current.workspaceId}\u0000${current.type}\u0000${current.id}`
  }

  function errorText(error: unknown, fallback: MessageKey): string {
    // Server refusals cross as catalog keys (translated as-is); client-side
    // codes (network, hash, malformed) fall back to the per-action message
    // instead of leaking the raw code into the UI.
    const key = error instanceof AttachmentClientError ? error.key : undefined
    if (key !== undefined && isKnownErrorKey(key))
      return translateErrorKey(key, t)
    return t(fallback)
  }

  function surfaceReadyRow(row: AttachmentDetail) {
    setRows((previous) => [
      row,
      ...previous.filter((item) => item.id !== row.id),
    ])
  }

  const upload = createAttachmentUploadState({
    errorText,
    scope,
    surfaceReadyRow,
    target,
    t,
  })
  const download = createAttachmentDownloadState({ errorText, scope })

  /**
   * Starts the section for the current target: state that belongs to
   * another target is dropped (previous reads aborted) before the new list
   * loads. Call it again after the target changed.
   */
  function activate() {
    resetForNewTarget()
    void loadInitial(target())
  }

  /** Aborts the list read and every transfer; the teardown of the section. */
  function deactivate() {
    listEpoch++
    listAbort?.abort()
    upload.reset()
    download.reset()
    listAbort = null
  }

  // --- helpers ------------------------------------------------------------------

  /**
   * The human size with the active locale's number format (the provider's
   * `formatNumber`, one decimal for KB/MB/GB, none for bytes) — never a
   * locale-neutral `String()`.
   */
  function formatSize(bytes: number): string {
    if (bytes < 1024)
      return t("attachments.sizeBytes", {
        value: formatNumber(bytes, { maximumFractionDigits: 0 }),
      })
    const kib = bytes / 1024
    if (kib < 1024)
      return t("attachments.sizeKb", {
        value: formatNumber(kib, { maximumFractionDigits: 1 }),
      })
    const mib = kib / 1024
    if (mib < 1024)
      return t("attachments.sizeMb", {
        value: formatNumber(mib, { maximumFractionDigits: 1 }),
      })
    return t("attachments.sizeGb", {
      value: formatNumber(mib / 1024, { maximumFractionDigits: 1 }),
    })
  }

  function resetForNewTarget() {
    listEpoch++
    listAbort?.abort()
    listAbort = null
    setRows([])
    setCanUpload(null)
    setNextCursor(null)
    setListError(null)
    setLoadMorePending(false)
    setLoadingList(false)
    upload.reset()
    download.reset()
  }

  // --- list --------------------------------------------------------------------

  function reload() {
    setLoadMorePending(false)
    listEpoch++
    listAbort?.abort()
    return loadInitial(target())
  }

  async function loadInitial(requested: AttachmentPanelTarget) {
    setListError(null)
    setLoadingList(true)
    const controller = new AbortController()
    listAbort = controller
    const existingIds = new Set(rows().map((row) => row.id))
    try {
      const page = await listAttachments({
        limit: 100,
        signal: controller.signal,
        target: { id: requested.id, type: requested.type },
      })
      if (listAbort !== controller) return
      setCanUpload(page.canUpload)
      setNextCursor(page.nextCursor)
      // An upload can finish after the list snapshot was read. Keep its ready
      // row when it surfaced locally during this read.
      const pageIds = new Set(page.items.map((row) => row.id))
      setRows((current) => [
        ...current.filter(
          (row) => !existingIds.has(row.id) && !pageIds.has(row.id),
        ),
        ...page.items,
      ])
    } catch (error) {
      if (isAttachmentAbort(error) || listAbort !== controller) return
      setListError(errorText(error, "attachments.listFailed"))
    } finally {
      if (listAbort === controller) setLoadingList(false)
    }
  }

  async function loadMore() {
    const cursor = nextCursor()
    if (cursor === null || loadMorePending()) return
    setLoadMorePending(true)
    const currentIdentity = identity()
    const epoch = listEpoch
    try {
      const current = target()
      const page = await listAttachments({
        cursor,
        limit: 100,
        target: { id: current.id, type: current.type },
      })
      if (currentIdentity !== identity() || epoch !== listEpoch) return
      setNextCursor(page.nextCursor)
      setRows((previous) => [...previous, ...page.items])
    } catch (error) {
      if (
        epoch === listEpoch &&
        currentIdentity === identity() &&
        !isAttachmentAbort(error)
      )
        setListError(errorText(error, "attachments.listFailed"))
    } finally {
      if (epoch === listEpoch) setLoadMorePending(false)
    }
  }

  return {
    activate,
    reload,
    attachFileInput: upload.attachFileInput,
    canUpload,
    cancelDownload: download.cancelDownload,
    cancelUpload: upload.cancelUpload,
    downloadError: download.downloadError,
    downloadRow: download.downloadRow,
    downloading: download.downloading,
    deactivate,
    formatSize,
    getVersion: scope.getVersion,
    listError,
    loadingList,
    loadMorePending,
    loadMore,
    nextCursor,
    onFileSelected: upload.onFileSelected,
    retryUpload: upload.retryUpload,
    rows,
    subscribe: scope.subscribe,
    triggerFilePicker: upload.triggerFilePicker,
    uploadError: upload.uploadError,
    uploadFile: upload.uploadFile,
    uploadName: upload.uploadName,
    uploadPhase: upload.uploadPhase,
    uploadSize: upload.uploadSize,
    uploadStatusLabel: upload.uploadStatusLabel,
    uploading: upload.uploading,
  }
}

export type AttachmentPanelState = ReturnType<typeof createAttachmentPanelState>

/**
 * React hook over the section state.
 *
 * `useAttachmentPanelState(target: AttachmentPanelTarget, i18n: I18n)`
 * (`i18n` is what `useI18n()` returns; its latest value is always used).
 * A change of `target` (record or workspace) aborts the previous target's
 * IO and loads the new one; unmounting aborts everything. IO only starts in
 * an effect, so server rendering is inert.
 *
 * Returns the values (re-rendered on every change):
 * - list: `rows`, `canUpload` (`null` until known), `nextCursor`,
 *   `loadingList`, `listError`, `loadMorePending`, `loadMore()`,
 *   `formatSize(bytes)`;
 * - upload: `uploading`, `uploadName`, `uploadSize`, `uploadPhase`
 *   (`{ fraction, phase }`), `uploadStatusLabel`, `uploadError`,
 *   `uploadFile` (kept for the retry), `retryUpload()`, `cancelUpload()`
 *   (also dismisses a settled failure), `triggerFilePicker()`, with
 *   `attachFileInput` as the ref callback of the hidden
 *   `<input type="file">` and `onFileSelected` as its `onChange`;
 * - download: `downloading` (`{ id, done, total }`), `downloadError`,
 *   `downloadRow(detail)`, `cancelDownload()`.
 */
export function useAttachmentPanelState(
  target: AttachmentPanelTarget,
  i18n: I18n,
) {
  const targetRef = useRef(target)
  targetRef.current = target
  const i18nRef = useRef(i18n)
  i18nRef.current = i18n
  const make = () =>
    createAttachmentPanelState(() => targetRef.current, {
      formatDateTime: (value, options) =>
        i18nRef.current.formatDateTime(value, options),
      formatNumber: (value, options) =>
        i18nRef.current.formatNumber(value, options),
      get locale() {
        return i18nRef.current.locale
      },
      t: ((...args: Parameters<I18n["t"]>) =>
        i18nRef.current.t(...args)) as I18n["t"],
    })
  const [state] = useState(make)
  // Never activated: its accessors are the empty snapshot (no rows, unknown
  // capability, no transfer) shown while the live state belongs to a
  // different record.
  const [blank] = useState(make)
  useSyncExternalStore(state.subscribe, state.getVersion, state.getVersion)
  const identity = `${target.workspaceId}\u0000${target.type}\u0000${target.id}`
  // The identity the live state has been activated for. The state is
  // re-targeted in an effect, so the first commit for a new target would
  // otherwise render the previous target's data.
  const [activeIdentity, setActiveIdentity] = useState(identity)
  useEffect(() => {
    state.activate()
    setActiveIdentity(identity)
    return () => state.deactivate()
  }, [state, identity])
  const view = activeIdentity === identity ? state : blank
  return {
    attachFileInput: state.attachFileInput,
    canUpload: view.canUpload(),
    cancelDownload: state.cancelDownload,
    cancelUpload: state.cancelUpload,
    downloadError: view.downloadError(),
    downloadRow: state.downloadRow,
    downloading: view.downloading(),
    formatSize: state.formatSize,
    listError: view.listError(),
    loadMore: state.loadMore,
    reload: state.reload,
    loadMorePending: view.loadMorePending(),
    loadingList: view.loadingList(),
    nextCursor: view.nextCursor(),
    onFileSelected: state.onFileSelected,
    retryUpload: state.retryUpload,
    rows: view.rows(),
    triggerFilePicker: state.triggerFilePicker,
    uploadError: view.uploadError(),
    uploadFile: view.uploadFile(),
    uploadName: view.uploadName(),
    uploadPhase: view.uploadPhase(),
    uploadSize: view.uploadSize(),
    uploadStatusLabel: view.uploadStatusLabel(),
    uploading: view.uploading(),
  }
}
