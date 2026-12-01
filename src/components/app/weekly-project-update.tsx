import { Link, useRouter } from "@tanstack/react-router"
import { useState } from "react"
import { Button, buttonVariants } from "@/components/ui/button"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import { generateWeeklyProjectUpdateFn } from "@/server/fns"
import WandIcon from "~icons/tabler/wand"

export interface PendingWeeklyProjectUpdate {
  draftId: string
  runId: string
}

/**
 * Weekly-update surface in the project's updates section: a button that
 * generates the draft through the AI path (audited run, pending draft — the
 * approval in the run's review posts the update) and a banner while a weekly
 * draft waits for review. The banner deep-links the run page, where the
 * draft review (edit, approve, reject) lives. Generation is idempotent: a
 * pending draft answers a new click, so there is no double-generation state
 * to guard here beyond the in-flight button.
 */
export function WeeklyProjectUpdatePanel({
  canGenerate,
  pending,
  projectId,
}: {
  /** Write role: a viewer sees the banner but gets no generate button. */
  canGenerate: boolean
  pending: PendingWeeklyProjectUpdate | null
  projectId: string
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function generate() {
    setBusy(true)
    setError(null)
    try {
      const result = await generateWeeklyProjectUpdateFn({
        data: { projectId },
      })
      // The draft is a write: refresh loader data before leaving so the
      // pending banner is already correct on the way back.
      await router.invalidate({ sync: true })
      await router.navigate({
        params: { runId: result.runId },
        to: "/assistant/runs/$runId",
      })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2" data-weekly-update-panel="">
      {pending ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2"
          data-weekly-update-pending=""
        >
          <p className="text-xs/relaxed text-muted-foreground">
            {t("project.weekly.pending")}
          </p>
          {/* A review target is navigation, so it is a real anchor: the
              router Link styled with the preset's button variants (the same
              pattern the intake pages use). A Button rendering a Link would
              render an <a> where Base UI expects a native <button>. */}
          <Link
            className={buttonVariants({ size: "xs" })}
            params={{ runId: pending.runId }}
            to="/assistant/runs/$runId"
          >
            {t("project.weekly.review")}
          </Link>
        </div>
      ) : null}
      {canGenerate && !pending ? (
        <Button disabled={busy} onClick={generate} size="xs" variant="outline">
          <WandIcon />
          {busy ? t("project.weekly.generating") : t("project.weekly.action")}
        </Button>
      ) : null}
      {error ? (
        <p className="text-xs/relaxed text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}
