import { useRouter } from "@tanstack/react-router"
import { useState } from "react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import type { getAgentRunFn } from "@/server/fns"
import { rejectAgentRunFn, setAgentRunFeedbackFn } from "@/server/fns"
import ThumbsDownIcon from "~icons/tabler/thumb-down"
import ThumbsUpIcon from "~icons/tabler/thumb-up"

type AgentRun = Awaited<ReturnType<typeof getAgentRunFn>>

export function AgentRunReviewControls(props: {
  onRefresh: () => Promise<void>
  run: AgentRun
}) {
  const router = useRouter()
  const { t } = useI18n()
  const [feedback, setFeedback] = useState<"up" | "down" | null>(() =>
    props.run.feedback === "up" || props.run.feedback === "down"
      ? props.run.feedback
      : null,
  )
  const [note, setNote] = useState(() => props.run.feedbackNote ?? "")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [saved, setSaved] = useState(() => Boolean(props.run.feedback))
  const hasPendingDrafts = props.run.drafts.some(
    (draft) => draft.status === "pending",
  )

  async function saveFeedback(value: "up" | "down") {
    setPending(true)
    setError(null)
    try {
      await setAgentRunFeedbackFn({
        data: {
          feedback: value,
          note: note.trim() || undefined,
          runId: props.run.id,
        },
      })
      setFeedback(value)
      setSaved(true)
      await router.invalidate({ sync: true })
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  async function rejectAll() {
    setPending(true)
    setError(null)
    try {
      await rejectAgentRunFn({ data: { runId: props.run.id } })
      setConfirming(false)
      await props.onRefresh()
    } catch (cause) {
      setError(translateError(cause, t))
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-3 border-t border-border/70 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium text-foreground text-xs/relaxed">
          {t("agentRuns.feedback")}
        </h2>
        {hasPendingDrafts ? (
          <Button
            disabled={pending}
            type="button"
            variant="destructive"
            onClick={() => setConfirming(true)}
          >
            {t("agentRuns.rejectAll")}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          aria-pressed={feedback === "up" ? "true" : "false"}
          disabled={pending}
          type="button"
          variant={feedback === "up" ? "secondary" : "outline"}
          onClick={() => void saveFeedback("up")}
        >
          <ThumbsUpIcon />
          {t("agentRuns.feedbackUp")}
        </Button>
        <Button
          aria-pressed={feedback === "down" ? "true" : "false"}
          disabled={pending}
          type="button"
          variant={feedback === "down" ? "secondary" : "outline"}
          onClick={() => void saveFeedback("down")}
        >
          <ThumbsDownIcon />
          {t("agentRuns.feedbackDown")}
        </Button>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="agent-run-feedback-note">
          {t("agentRuns.feedbackNote")}
        </Label>
        <Textarea
          className="min-h-20 resize-y"
          disabled={pending}
          id="agent-run-feedback-note"
          maxLength={2000}
          placeholder={t("agentRuns.feedbackNotePlaceholder")}
          value={note}
          onChange={(event) => setNote(event.currentTarget.value)}
        />
        <p className="text-right text-muted-foreground text-xs tabular-nums">
          {t("agentRuns.characterCount", { count: note.length, max: 2000 })}
        </p>
      </div>
      {saved ? (
        <p
          aria-live="polite"
          className="text-muted-foreground text-xs"
          role="status"
        >
          {t("agentRuns.feedbackSaved", {
            value:
              feedback === "up"
                ? t("agentRuns.feedbackUp")
                : t("agentRuns.feedbackDown"),
          })}
          {props.run.feedbackNote ? (
            <span> · {props.run.feedbackNote}</span>
          ) : null}
        </p>
      ) : null}
      {error ? (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      ) : null}
      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !pending) setConfirming(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("agentRuns.rejectConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("agentRuns.rejectConfirmBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>
              {t("agentRuns.cancelReject")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              type="button"
              variant="destructive"
              onClick={() => void rejectAll()}
            >
              {t("agentRuns.rejectAll")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
