import { useEffect, useRef } from "react"
/**
 * Shared Anexos section for the issue, document, project and initiative
 * pages. One surface, four records: uploads with real byte progress, a
 * resumable retry on the same file, a cancel that reconciles the pending
 * row, a paginated list (≤100 per page, "Carregar mais"), and a
 * single-shot download whose bytes are re-hashed against the stored digest
 * before the browser consumes them.
 *
 * Client-only by construction: all state and IO live in
 * `useAttachmentPanelState` (started from an effect), so SSR renders
 * just the section chrome and no `File`/`URL`/`document` global is touched
 * before hydration. No API key crosses the wire: the cookie session talks
 * to `/attachments` directly.
 */

import { IconButton } from "@/components/app/icon-button"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import {
  type AttachmentPanelTarget,
  useAttachmentPanelState,
} from "@/lib/attachment-panel-state"
import { useI18n } from "@/lib/i18n/context"
import ArrowDownIcon from "~icons/tabler/arrow-down"
import FileTextIcon from "~icons/tabler/file-text"
import PlusIcon from "~icons/tabler/plus"
import XIcon from "~icons/tabler/x"

type AttachmentPanelProps = {
  /** The record the section belongs to; a change re-targets the section. */
  target: { id: string; type: AttachmentPanelTarget["type"] }
  /** The session workspace of that record (from the page data). */
  workspaceId: string
  liveVersion?: number
}

export function AttachmentPanel({
  target,
  workspaceId,
  liveVersion,
}: AttachmentPanelProps) {
  const i18n = useI18n()
  const { t } = i18n
  const s = useAttachmentPanelState(
    { id: target.id, type: target.type, workspaceId },
    i18n,
  )
  const previousLive = useRef(liveVersion)
  useEffect(() => {
    if (previousLive.current === liveVersion) return
    previousLive.current = liveVersion
    void s.reload()
  }, [liveVersion, s.reload])
  const downloading = s.downloading

  return (
    <section className="mt-8" data-testid="attachment-section">
      <div className="mb-2 flex items-center justify-between gap-2 text-xs/relaxed">
        <h2 className="font-medium text-sm">{t("attachments.title")}</h2>
        {s.canUpload === true ? (
          <>
            <input
              accept="*/*"
              aria-label={t("attachments.fileInput")}
              className="sr-only"
              data-testid="attachment-file-input"
              onChange={s.onFileSelected}
              ref={s.attachFileInput}
              type="file"
            />
            <Button
              data-testid="attachment-upload-button"
              disabled={s.uploading}
              onClick={() => s.triggerFilePicker()}
              size="sm"
              type="button"
              variant="ghost"
            >
              <PlusIcon />
              {t("attachments.attach")}
            </Button>
          </>
        ) : null}
      </div>

      {s.uploading || s.uploadError !== null ? (
        <div
          className="mb-2 flex h-10 items-center gap-2 rounded-md border border-border bg-muted/40 px-2 text-muted-foreground text-xs/relaxed"
          data-testid="attachment-upload-row"
        >
          <FileTextIcon className="size-4 shrink-0" />
          <span
            className="min-w-0 flex-1 truncate"
            data-testid="attachment-upload-name"
          >
            {s.uploadName}
          </span>
          <span className="shrink-0 tabular-nums">
            {s.formatSize(s.uploadSize)}
          </span>
          {s.uploadError === null ? (
            <>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {s.uploadStatusLabel}
              </span>
              <IconButton
                data-testid="attachment-upload-cancel"
                label={t("attachments.cancelUpload")}
                onClick={() => void s.cancelUpload()}
                side="bottom"
                type="button"
              >
                <XIcon />
              </IconButton>
            </>
          ) : (
            <>
              <span
                className="shrink-0 text-destructive"
                data-testid="attachment-upload-error"
              >
                {s.uploadError}
              </span>
              {s.uploadFile !== null ? (
                <Button
                  data-testid="attachment-retry-button"
                  onClick={() => s.retryUpload()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("attachments.retry")}
                </Button>
              ) : (
                <span
                  className="shrink-0 text-destructive"
                  data-testid="attachment-reselect-hint"
                >
                  {t("attachments.reselect")}
                </span>
              )}
              <Button
                data-testid="attachment-upload-dismiss"
                onClick={() => void s.cancelUpload()}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("attachments.cancelUpload")}
              </Button>
            </>
          )}
        </div>
      ) : null}

      {s.listError !== null ? (
        <p
          className="mb-2 text-destructive text-xs/relaxed"
          data-testid="attachment-list-error"
          role="alert"
        >
          {s.listError}
        </p>
      ) : null}

      {s.loadingList && s.rows.length === 0 ? (
        <div
          className="flex h-10 items-center gap-2 text-xs/relaxed"
          data-testid="attachment-list-loading"
        >
          <Spinner aria-hidden="true" className="text-muted-foreground" />
          <span className="text-muted-foreground">
            {t("attachments.loading")}
          </span>
        </div>
      ) : null}

      {s.rows.length === 0 && !s.loadingList ? (
        <p
          className="text-muted-foreground text-xs/relaxed"
          data-testid="attachment-empty"
        >
          {t("attachments.empty")}
        </p>
      ) : null}

      {s.rows.length > 0 ? (
        <>
          <ul
            className="divide-y divide-border border-border border-y"
            data-testid="attachment-list"
          >
            {s.rows.map((row) => (
              <li
                className="flex h-10 items-center gap-2 text-xs/relaxed"
                data-testid="attachment-row"
                key={row.id}
              >
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <span
                  className="min-w-0 flex-1 truncate text-foreground"
                  data-testid="attachment-row-name"
                  title={row.filename}
                >
                  {row.filename}
                </span>
                <span
                  className="shrink-0 text-muted-foreground tabular-nums"
                  data-testid="attachment-row-size"
                >
                  {s.formatSize(row.byteSize)}
                </span>
                {downloading.id === row.id ? (
                  <>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {t("attachments.downloading", {
                        percent: Math.round(
                          (downloading.done / Math.max(1, downloading.total)) *
                            100,
                        ),
                      })}
                    </span>
                    <IconButton
                      data-testid="attachment-download-cancel"
                      label={t("attachments.cancelDownload")}
                      onClick={s.cancelDownload}
                      side="bottom"
                      type="button"
                    >
                      <XIcon />
                    </IconButton>
                  </>
                ) : (
                  <IconButton
                    data-testid="attachment-row-download"
                    label={t("attachments.download")}
                    onClick={() => void s.downloadRow(row)}
                    side="bottom"
                    type="button"
                  >
                    <ArrowDownIcon />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
          {s.nextCursor !== null ? (
            <Button
              className="mt-2"
              data-testid="attachment-load-more"
              disabled={s.loadMorePending}
              onClick={() => void s.loadMore()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("attachments.loadMore")}
            </Button>
          ) : null}
        </>
      ) : null}

      {s.downloadError !== null ? (
        <p
          className="mt-2 text-destructive text-xs/relaxed"
          data-testid="attachment-download-error"
          role="alert"
        >
          {s.downloadError}
        </p>
      ) : null}
    </section>
  )
}
