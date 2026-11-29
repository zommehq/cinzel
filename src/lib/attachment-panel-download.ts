/**
 * One active download of the shared Anexos section. The bytes are re-read
 * through the client transport (bounded ranges, exact `Content-Range`,
 * incremental digest compared with the stored SHA-256) before the browser
 * consumes them; the object URL is revoked after the browser consumed the
 * anchor and when the section is torn down.
 */

import {
  type AttachmentDetail,
  downloadAttachment,
  isAttachmentAbort,
} from "@/lib/attachment-client"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { createSignalScope, type SignalScope } from "@/lib/signal-store"

/** One in-flight download: which row and how far it has read. */
export type DownloadProgress = {
  done: number
  id: string | null
  total: number
}

/**
 * Builds the download state. Framework-free: its signals live in `scope`
 * (the panel state passes its own so one subscription covers everything;
 * a standalone state creates its own). The caller must invoke `reset` on
 * target change and disposal: the sub-state owns its abort controller and
 * object URLs, not the lifecycle.
 * `fetchImpl` is the transport seam (the cookie-session `fetch` by
 * default), kept injectable so the state is testable against the frozen
 * `/attachments` contract.
 */
export function createAttachmentDownloadState(deps: {
  errorText: (error: unknown, fallback: MessageKey) => string
  fetchImpl?: typeof fetch
  scope?: SignalScope
}) {
  const { signal: createSignal } = deps.scope ?? createSignalScope()
  const [downloading, setDownloading] = createSignal<DownloadProgress>({
    done: 0,
    id: null,
    total: 0,
  })
  const [downloadError, setDownloadError] = createSignal<string | null>(null)

  // Closure state, not UI data: one active download, its URLs.
  let downloadAbort: AbortController | null = null
  const pendingUrls = new Set<string>()

  async function downloadRow(detail: AttachmentDetail) {
    if (downloading().id !== null) return
    setDownloadError(null)
    const controller = new AbortController()
    downloadAbort = controller
    setDownloading({ done: 0, id: detail.id, total: detail.byteSize })
    try {
      const blob = await downloadAttachment({
        detail,
        fetchImpl: deps.fetchImpl,
        onProgress: (done, total) =>
          setDownloading({ done, id: detail.id, total }),
        signal: controller.signal,
      })
      const url = URL.createObjectURL(blob)
      pendingUrls.add(url)
      const anchor = document.createElement("a")
      anchor.download = detail.filename
      anchor.href = url
      anchor.rel = "noopener"
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => {
        pendingUrls.delete(url)
        URL.revokeObjectURL(url)
      }, 1000)
    } catch (error) {
      if (isAttachmentAbort(error)) return
      setDownloadError(deps.errorText(error, "attachments.downloadFailed"))
    } finally {
      // Only the current attempt clears the state: an aborted attempt's
      // finally must not clobber a download that started after it (a
      // navigation re-targets the section while the old read is still due).
      if (downloadAbort === controller) {
        downloadAbort = null
        setDownloading({ done: 0, id: null, total: 0 })
      }
    }
  }

  function cancelDownload() {
    downloadAbort?.abort()
  }

  /** Aborts the in-flight read, clears the row state and revokes the URLs. */
  function reset() {
    downloadAbort?.abort()
    downloadAbort = null
    setDownloading({ done: 0, id: null, total: 0 })
    setDownloadError(null)
    for (const url of pendingUrls) URL.revokeObjectURL(url)
    pendingUrls.clear()
  }

  return {
    cancelDownload,
    downloadError,
    downloadRow,
    downloading,
    reset,
  }
}
