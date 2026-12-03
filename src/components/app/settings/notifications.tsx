import { useCallback, useEffect, useRef, useState } from "react"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
} from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { useI18n } from "@/lib/i18n/context"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { translateError } from "@/lib/i18n/errors"
import {
  defaultNotificationPreferences,
  defaultTelegramNotificationPreferences,
  type NotificationChannel,
  type NotificationEvent,
  type NotificationPreferences,
  notificationEvents,
} from "@/lib/notification-fields"
import { cn } from "@/lib/utils"
import {
  disconnectTelegramConnectionFn,
  getNotificationPreferencesFn,
  getTelegramNotificationsFn,
  setNotificationPreferenceFn,
  startTelegramConnectionFn,
  type TelegramNotificationsView,
} from "@/server/fns"
import { SettingsDataGate, SettingsLoadError } from "./section-state"
import { useSettingsData } from "./use-settings-data"

const events: NotificationEvent[] = [...notificationEvents]

const eventCopy = {
  agent_draft_review: {
    hint: "settings.notifications.agentDraftReviewHint",
    label: "settings.notifications.agentDraftReview",
  },
  assigned: {
    hint: "settings.notifications.assignedHint",
    label: "settings.notifications.assigned",
  },
  commented: {
    hint: "settings.notifications.commentedHint",
    label: "settings.notifications.commented",
  },
  initiative_update: {
    hint: "settings.notifications.initiativeUpdateHint",
    label: "settings.notifications.initiativeUpdate",
  },
  intake_clarification: {
    hint: "settings.notifications.intakeClarificationHint",
    label: "settings.notifications.intakeClarification",
  },
  issue_updates: {
    hint: "settings.notifications.issueUpdatesHint",
    label: "settings.notifications.issueUpdates",
  },
  mentioned: {
    hint: "settings.notifications.mentionedHint",
    label: "settings.notifications.mentioned",
  },
  project_update: {
    hint: "settings.notifications.projectUpdateHint",
    label: "settings.notifications.projectUpdate",
  },
  project_update_overdue: {
    hint: "settings.notifications.projectUpdateOverdueHint",
    label: "settings.notifications.projectUpdateOverdue",
  },
  status_changed: {
    hint: "settings.notifications.statusChangedHint",
    label: "settings.notifications.statusChanged",
  },
} as const satisfies Record<
  NotificationEvent,
  { hint: MessageKey; label: MessageKey }
>

/** One read for both channels; a load failure keeps the section renderable. */
async function loadNotificationSettings(): Promise<{
  error: string | null
  inbox: NotificationPreferences
  telegram: TelegramNotificationsView
}> {
  try {
    const [inbox, telegram] = await Promise.all([
      getNotificationPreferencesFn({ data: {} }),
      getTelegramNotificationsFn({ data: {} }),
    ])
    return { error: null, inbox, telegram }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    return {
      error: message || "errors.common.unknown",
      inbox: defaultNotificationPreferences(),
      telegram: {
        available: false,
        expiresAt: null,
        generation: null,
        preferences: defaultTelegramNotificationPreferences(),
        state: "disconnected",
      },
    }
  }
}

/** Settings › Notifications: inbox switches, plus the Telegram channel. */
export function NotificationsSettings() {
  const state = useSettingsData(loadNotificationSettings)
  const shell = useSettingsShell()
  const { t } = useI18n()
  if (!shell) return null
  return (
    <SettingsDataGate state={state}>
      {(data) => (
        <div className="min-w-0">
          {data.error ? (
            <SettingsLoadError error={new Error(data.error)} />
          ) : (
            <>
              <SettingsCard
                description={t("settings.notifications.subtitle")}
                title={t("settings.nav.notifications")}
              >
                <NotificationForm channel="inbox" preferences={data.inbox} />
              </SettingsCard>
              <SettingsCard
                description={t("settings.notifications.telegramDescription")}
                title={t("settings.notifications.telegram")}
              >
                <TelegramConnectionBlock initial={data.telegram} />
                <div className="border-border/60 border-t" />
                <NotificationForm
                  channel="telegram"
                  preferences={data.telegram.preferences}
                />
              </SettingsCard>
            </>
          )}
        </div>
      )}
    </SettingsDataGate>
  )
}

export function NotificationForm(props: {
  channel: NotificationChannel
  preferences: NotificationPreferences
}) {
  const { t } = useI18n()
  const [overrides, setOverrides] = useState<Partial<NotificationPreferences>>(
    {},
  )
  const [status, setStatus] = useState<{
    error: boolean
    text: string
  } | null>(null)
  // Writes per event run one after another. `confirmed` holds the loader
  // value until a POST for that event succeeds, including one whose click was
  // already superseded. Only the latest ticket paints status. Each channel's
  // form has its own queue and its own status line.
  const writes = useRef(new Map<NotificationEvent, Promise<void>>())
  const confirmed = useRef(new Map<NotificationEvent, boolean>())
  const latestTicket = useRef(new Map<NotificationEvent, number>())
  const ticketSeq = useRef(0)

  const confirmedValue = (event: NotificationEvent) =>
    confirmed.current.get(event) ?? props.preferences[event]

  const enabled = (event: NotificationEvent) =>
    overrides[event] ?? confirmedValue(event)

  const commit = (event: NotificationEvent, next: boolean) => {
    ticketSeq.current += 1
    const ticket = ticketSeq.current
    latestTicket.current.set(event, ticket)
    setOverrides((current) => ({ ...current, [event]: next }))
    setStatus(null)
    const run = async () => {
      try {
        await setNotificationPreferenceFn({
          data: { channel: props.channel, enabled: next, event },
        })
        confirmed.current.set(event, next)
        if (latestTicket.current.get(event) !== ticket) return
        setStatus({
          error: false,
          text: t(
            next
              ? "settings.notifications.enabled"
              : "settings.notifications.disabled",
            { event: t(eventCopy[event].label) },
          ),
        })
      } catch (error) {
        if (latestTicket.current.get(event) !== ticket) return
        setOverrides((current) => ({
          ...current,
          [event]: confirmedValue(event),
        }))
        setStatus({ error: true, text: translateError(error, t) })
      }
    }
    const queued = (writes.current.get(event) ?? Promise.resolve()).then(
      run,
      run,
    )
    writes.current.set(event, queued)
  }

  return (
    <div className="flex min-w-0 flex-col">
      {events.map((event) => (
        <NotificationToggle
          channel={props.channel}
          enabled={enabled(event)}
          event={event}
          key={event}
          onToggle={commit}
        />
      ))}
      <p
        className={cn(
          "text-xs/relaxed",
          status?.text ? "py-3" : "",
          status?.error ? "text-destructive" : "text-muted-foreground",
        )}
        role="status"
      >
        {status?.text ?? ""}
      </p>
    </div>
  )
}

function NotificationToggle(props: {
  channel: NotificationChannel
  enabled: boolean
  event: NotificationEvent
  onToggle: (event: NotificationEvent, enabled: boolean) => void
}) {
  const { t } = useI18n()
  const copy = eventCopy[props.event]
  // Ids and accessible names stay unique per channel: the same event shows a
  // switch in each card.
  const id = `${props.channel}-notification-${props.event}`
  const ariaLabel =
    props.channel === "inbox"
      ? t(copy.label)
      : t("settings.notifications.telegramSwitchAria", {
          event: t(copy.label),
        })
  return (
    <Field
      className="border-border/60 border-b py-3 last-of-type:border-b-0"
      orientation="horizontal"
    >
      <FieldContent>
        <FieldLabel htmlFor={id}>{t(copy.label)}</FieldLabel>
        <FieldDescription>{t(copy.hint)}</FieldDescription>
      </FieldContent>
      <Switch
        aria-label={ariaLabel}
        checked={props.enabled}
        id={id}
        onCheckedChange={(checked) => {
          props.onToggle(props.event, checked)
        }}
      />
    </Field>
  )
}

/** While a link is pending the section re-reads it on this cadence. */
const telegramPollIntervalMs = 3_000

/** The one-shot link of this mount, tied to the challenge generation it was minted for. */
interface TelegramMountLink {
  generation: string
  url: string
}

/**
 * The link block of the Telegram card. The fresh deep link lives only in
 * this mount (never persisted): after a reload the member regenerates it.
 * The link belongs to one challenge generation: the server reads name it
 * opaquely, so a read that reports another pending generation (another tab
 * of this session regenerated) retires the local URL the same way a terminal
 * state does, and the polling keeps running on the fresh state. While
 * pending, a periodic read picks up the confirmation; at the challenge's
 * local deadline the URL retires and one read reconciles at once — only a
 * read that still finds the challenge pending past its deadline stops the
 * polling and offers a new link, so a confirmation the server accepted
 * after the last pending sample still surfaces as connected, and a failed
 * reconciling read is retried by the still-armed polling. A read that lands
 * after a manual connect/disconnect, an unmount or a workspace reload never
 * paints over the newer state.
 */
export function TelegramConnectionBlock(props: {
  initial: TelegramNotificationsView
  /**
   * Set only by the mount that created the link (tests seed it directly),
   * with the generation the link was minted for.
   */
  initialUrl?: string | null
}) {
  const { t } = useI18n()
  const [view, setView] = useState(props.initial)
  const [link, setLinkState] = useState<TelegramMountLink | null>(
    props.initialUrl && props.initial.generation
      ? { generation: props.initial.generation, url: props.initialUrl }
      : null,
  )
  // The async poll reads the live link through the ref, not the render
  // closure (React rule 5); every mutation goes through `setLink`.
  const linkRef = useRef(link)
  const setLink = useCallback((next: TelegramMountLink | null) => {
    linkRef.current = next
    setLinkState(next)
  }, [])
  const url = link?.url ?? null
  const [expired, setExpired] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<{ error: boolean; text: string } | null>(
    null,
  )
  // Bumped by every local transition. The state (not only a ref) is what
  // re-subscribes the polling when a transition keeps the visible state at
  // "pending" (regeneration after a reload); the ref mirror drops in-flight
  // answers of the generation that just ended, before the re-subscription
  // commits (React rule 5: current values through a ref).
  const [epoch, setEpoch] = useState(0)
  const epochRef = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const bumpEpoch = useCallback(() => {
    epochRef.current += 1
    setEpoch(epochRef.current)
  }, [])

  // The section's loader re-ran (an invalidation, a workspace reload): the
  // server state is authoritative again; the one-shot link is not re-shown.
  // The mount itself keeps its state (including a link just created). The
  // local expiry flag is the old read's verdict: the fresh view re-arms (or
  // re-decides) it through the expiry effect, and a challenge another session
  // regenerated gets its polling back.
  const firstInitial = useRef(true)
  useEffect(() => {
    if (firstInitial.current) {
      firstInitial.current = false
      return
    }
    bumpEpoch()
    setView(props.initial)
    setLink(null)
    setExpired(false)
  }, [bumpEpoch, props.initial, setLink])

  // The numeric deadline, not the read's Date object: every read rebuilds
  // `expiresAt`, and a same-instant timestamp must not restart the timers
  // through object identity.
  const deadlineAt =
    view.state === "pending" && view.expiresAt !== null
      ? view.expiresAt.getTime()
      : null
  const generation = view.generation

  // `epoch` is a dep on purpose: a transition that keeps the state at
  // "pending" (a regeneration, a loader re-sync) must restart the polling
  // under the new generation, not keep answering into a stale guard. The
  // challenge's deadline rides the same effect, so the section keeps one
  // periodic timer. At the local deadline the URL retires right away and
  // one read runs immediately: the server, not the local clock, decides
  // what happened. Until a read confirms the same challenge still pending
  // past its deadline the polling stays armed — a confirmation that landed
  // after the last pending sample paints `connected` with its disconnect
  // action, and a transient read failure is recovered by the next tick.
  useEffect(() => {
    if (view.state !== "pending" || expired) return
    // The committed epoch; answers are checked against the live mirror.
    const epochAtStart = epoch
    let cancelled = false
    // Reads started earlier never answer after a later one (the
    // last-started read wins), so an older view never paints over a newer
    // answer that may carry `connected`. And a sample taken before the
    // deadline cannot speak after it: once the deadline fires (reconciling
    // flips before the reconciling read starts), an answer to a read that
    // started earlier is dropped whole — before `setView`, so it neither
    // moves the numeric deadline (which would cancel the open reconciliation
    // through the effect re-subscribe) nor carries the expiry verdict. Only
    // a sample started on or after the deadline may end the polling.
    let reads = 0
    let appliedRead = 0
    let reconciling = false
    const refresh = async () => {
      const read = reads + 1
      reads = read
      const startedReconciling = reconciling
      try {
        const next = await getTelegramNotificationsFn({ data: {} })
        if (
          cancelled ||
          !mounted.current ||
          epochRef.current !== epochAtStart ||
          read < appliedRead ||
          (reconciling && !startedReconciling)
        ) {
          return
        }
        appliedRead = read
        setView(next)
        // The link dies with its generation: a terminal state retires it,
        // and so does a pending read naming another generation (a second
        // tab of this session rotated the challenge). The interval keeps
        // running on the fresh state either way.
        if (
          next.state !== "pending" ||
          next.generation !== linkRef.current?.generation
        ) {
          setLink(null)
        }
        // "Expired" is a confirmed reading from the deadline window on,
        // never the local clock's guess nor an older sample's: only a read
        // started on or after the deadline that still finds this generation
        // pending past its deadline ends the polling. A replacement gets
        // its own effect and deadline read through setView above.
        if (
          next.state === "pending" &&
          startedReconciling &&
          next.generation === generation &&
          next.expiresAt !== null &&
          next.expiresAt.getTime() <= Date.now()
        ) {
          setExpired(true)
        }
      } catch {
        // A transient read failure: the polling stays armed and the next
        // tick retries; the section keeps its last known state.
      }
    }
    const timer = setInterval(() => {
      void refresh()
    }, telegramPollIntervalMs)
    if (deadlineAt !== null) {
      const remaining = deadlineAt - Date.now()
      const atDeadline = () => {
        // Marked before the read starts: from here, any answer to an older
        // sample is stale by construction (see the guard above).
        reconciling = true
        setLink(null)
        void refresh()
      }
      if (remaining <= 0) {
        atDeadline()
      } else {
        const deadline = setTimeout(atDeadline, remaining)
        return () => {
          cancelled = true
          clearInterval(timer)
          clearTimeout(deadline)
        }
      }
    }
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [epoch, expired, setLink, view.state, generation, deadlineAt])

  const start = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const started = await startTelegramConnectionFn({ data: {} })
      if (!mounted.current) return
      bumpEpoch()
      setExpired(false)
      setLink({ generation: started.generation, url: started.url })
      setView((current) => ({
        ...current,
        expiresAt: started.expiresAt,
        generation: started.generation,
        state: started.state,
      }))
    } catch (error) {
      if (!mounted.current) return
      setStatus({ error: true, text: translateError(error, t) })
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const disconnect = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const done = await disconnectTelegramConnectionFn({ data: {} })
      if (!mounted.current) return
      bumpEpoch()
      setLink(null)
      setView((current) => ({
        ...current,
        expiresAt: null,
        generation: null,
        state: done.state,
      }))
      setStatus({
        error: false,
        text: t("settings.notifications.telegramDisconnected"),
      })
    } catch (error) {
      if (!mounted.current) return
      setStatus({ error: true, text: translateError(error, t) })
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  let line: string
  if (view.state === "connected") {
    line = t("settings.notifications.telegramConnected")
  } else if (view.state === "pending") {
    line = expired
      ? t("settings.notifications.telegramCodeExpired")
      : url
        ? t("settings.notifications.telegramPending")
        : t("settings.notifications.telegramLinkOnce")
  } else if (view.available) {
    line = t("settings.notifications.telegramOptIn")
  } else {
    line = t("settings.notifications.telegramUnavailable")
  }
  const showConnect = view.state === "disconnected" && view.available
  const showDisconnect = view.state === "connected"
  const showRegenerate = view.state === "pending" && (expired || url === null)

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          className="min-w-0 text-muted-foreground text-xs/relaxed"
          role="status"
        >
          {line}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {view.state === "pending" && url !== null && !expired ? (
            <a
              className="text-primary underline underline-offset-2"
              href={url}
              rel="noopener noreferrer"
              target="_blank"
            >
              {t("settings.notifications.telegramOpen")}
            </a>
          ) : null}
          {showRegenerate ? (
            <Button
              disabled={busy}
              onClick={() => {
                void start()
              }}
              variant="outline"
            >
              {t("settings.notifications.telegramRegenerate")}
            </Button>
          ) : null}
          {showConnect ? (
            <Button
              disabled={busy}
              onClick={() => {
                void start()
              }}
            >
              {t("settings.notifications.telegramConnect")}
            </Button>
          ) : null}
          {showDisconnect ? (
            <Button
              disabled={busy}
              onClick={() => {
                void disconnect()
              }}
              variant="outline"
            >
              {t("settings.notifications.telegramDisconnect")}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p
          className={cn(
            "min-w-0 text-xs/relaxed",
            status?.error ? "text-destructive" : "text-muted-foreground",
          )}
          role="status"
        >
          {status?.text ?? ""}
        </p>
      </div>
    </div>
  )
}
