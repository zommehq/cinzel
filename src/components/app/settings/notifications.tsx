import { useRef, useState } from "react"
import { SettingsCard, useSettingsShell } from "@/components/app/settings-nav"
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
  type NotificationEvent,
  type NotificationPreferences,
  notificationEvents,
} from "@/lib/notification-fields"
import { cn } from "@/lib/utils"
import {
  getNotificationPreferencesFn,
  setNotificationPreferenceFn,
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

async function loadNotificationPreferences() {
  try {
    const preferences = await getNotificationPreferencesFn({ data: {} })
    return { error: null as string | null, preferences }
  } catch (error) {
    const message = error instanceof Error ? error.message : ""
    return {
      error: message || "errors.common.unknown",
      preferences: defaultNotificationPreferences(),
    }
  }
}

/** Settings › Notifications: one switch per inbox event. */
export function NotificationsSettings() {
  const state = useSettingsData(loadNotificationPreferences)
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
            <SettingsCard
              description={t("settings.notifications.subtitle")}
              title={t("settings.nav.notifications")}
            >
              <NotificationForm preferences={data.preferences} />
            </SettingsCard>
          )}
        </div>
      )}
    </SettingsDataGate>
  )
}

function NotificationForm(props: { preferences: NotificationPreferences }) {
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
  // already superseded. Only the latest ticket paints status.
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
        await setNotificationPreferenceFn({ data: { enabled: next, event } })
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
  enabled: boolean
  event: NotificationEvent
  onToggle: (event: NotificationEvent, enabled: boolean) => void
}) {
  const { t } = useI18n()
  const copy = eventCopy[props.event]
  const id = `notification-${props.event}`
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
        aria-label={t(copy.label)}
        checked={props.enabled}
        id={id}
        onCheckedChange={(checked) => {
          props.onToggle(props.event, checked)
        }}
      />
    </Field>
  )
}
