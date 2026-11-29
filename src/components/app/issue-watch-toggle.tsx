import { useRouter } from "@tanstack/react-router"
import { useRef, useState } from "react"
import { toast } from "sonner"
import { IconButton } from "@/components/app/icon-button"
import { AgentBadge, MemberAvatar } from "@/components/app/member-identity"
import { Popover, PopoverContent } from "@/components/ui/popover"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import type { IssueSubscriptionView } from "@/lib/issue-subscription-fields"
import type { IssueWatcher } from "@/server/commands/issue-subscription"
import { unwatchIssueFn, watchIssueFn } from "@/server/fns"
import EyeIcon from "~icons/tabler/eye"
import EyeOffIcon from "~icons/tabler/eye-off"
import UsersIcon from "~icons/tabler/users"

/** What the toggle shows: following, silenced by choice, or neither. */
export type IssueWatchState = "watching" | "ignoring" | "none"

export function issueWatchState(
  subscription: IssueSubscriptionView,
): IssueWatchState {
  if (subscription.effective) return "watching"
  return subscription.state === "ignoring" ? "ignoring" : "none"
}

/**
 * The page header's watch controls (DJA-442): a toggle that follows or
 * silences the issue for the current member, and a count of who follows it
 * with their names in a popover. A click while following (implicitly or by
 * choice) silences the issue; any other click follows it. The write is the
 * member's own state and records no activity; the page reloads its data
 * with `sync` so the toggle and the count read the stored choice.
 */
export function IssueWatchControls({
  issueId,
  subscription,
  watchers,
}: {
  issueId: string
  subscription: IssueSubscriptionView
  watchers: IssueWatcher[]
}) {
  const { t } = useI18n()
  const router = useRouter()
  const [pending, setPending] = useState(false)
  const pendingRef = useRef(false)
  const state = issueWatchState(subscription)

  async function toggle() {
    if (pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    try {
      const data = { issueId }
      if (state === "watching") await unwatchIssueFn({ data })
      else await watchIssueFn({ data })
      await router.invalidate({ sync: true })
    } catch (error) {
      toast.error(translateError(error, t))
    } finally {
      pendingRef.current = false
      setPending(false)
    }
  }

  const label =
    state === "watching"
      ? t("issue.watch.stop")
      : state === "ignoring"
        ? t("issue.watch.silenced")
        : t("issue.watch.start")
  const count = watchers.length
  const watchersLabel = t("issue.watch.watchers", { count: String(count) })
  return (
    <>
      <IconButton
        aria-pressed={state === "watching" ? "true" : "false"}
        data-state={state}
        data-testid="issue-watch-toggle"
        disabled={pending}
        label={label}
        onClick={() => void toggle()}
        side="bottom"
      >
        {state === "ignoring" ? <EyeOffIcon /> : <EyeIcon />}
      </IconButton>
      <Popover>
        <IconButton
          asPopoverTrigger
          data-testid="issue-watchers"
          label={watchersLabel}
          side="bottom"
          size="default"
        >
          <UsersIcon data-icon="inline-start" />
          <span className="tabular-nums">{count}</span>
        </IconButton>
        <PopoverContent align="end" aria-label={watchersLabel} className="w-56">
          <p className="font-medium">{watchersLabel}</p>
          {count === 0 ? (
            <p className="text-muted-foreground">{t("issue.watch.nobody")}</p>
          ) : (
            <ul
              className="flex flex-col gap-1.5"
              data-testid="issue-watchers-list"
            >
              {watchers.map((watcher) => (
                <li className="flex items-center gap-2" key={watcher.id}>
                  <MemberAvatar member={watcher} size="xs" />
                  <span className="truncate">{watcher.name}</span>
                  <AgentBadge member={watcher} />
                </li>
              ))}
            </ul>
          )}
        </PopoverContent>
      </Popover>
    </>
  )
}
