/**
 * Notification events shared by the Inbox and Telegram channels.
 * The Inbox stores `notification.<event>` in `user_preference` and defaults
 * to on. Telegram stores separate opt-ins under `telegram.<event>`.
 *
 * The fan-out in `commands/notification.ts` gates only the activity types
 * listed in `notificationActivityTypes`. Every other `activity_event` type
 * still notifies.
 */

export const notificationEvents = [
  "assigned",
  "commented",
  "status_changed",
  "project_update",
  "initiative_update",
  "mentioned",
  "issue_updates",
  // CIN-133: the three pending-decision notices (AI draft awaiting a
  // decision, intake waiting for the creator's answer, project update past
  // the cadence).
  "agent_draft_review",
  "intake_clarification",
  "project_update_overdue",
] as const

export type NotificationEvent = (typeof notificationEvents)[number]

export const notificationPreferenceValues = ["on", "off"] as const
export type NotificationPreferenceValue =
  (typeof notificationPreferenceValues)[number]

export const notificationPreferenceDefault: NotificationPreferenceValue = "on"
export const notificationPreferenceOn: NotificationPreferenceValue = "on"
export const notificationPreferenceOff: NotificationPreferenceValue = "off"

/** What the inbox delivers for each preference. Source of the fan-out CASE. */
export const notificationActivityTypes = {
  assigned: ["issue.assigned"],
  commented: ["issue.commented"],
  initiative_update: ["initiative.update_posted"],
  // The smaller changes of an issue one follows (DJA-442), as one switch.
  issue_updates: [
    "issue.priority_changed",
    "issue.labels_changed",
    "issue.due_date_changed",
    "issue.estimate_changed",
    "issue.cycle_changed",
    "issue.project_changed",
    "issue.milestone_changed",
    "issue.parent_changed",
    "issue.title_changed",
    "issue.description_changed",
    "issue.relation_added",
    "issue.relation_removed",
    "issue.team_changed",
    "issue.archived",
    "issue.unarchived",
    "issue.deleted",
    "issue.restored",
  ],
  mentioned: ["issue.mentioned"],
  project_update: ["project.update_posted"],
  // CIN-133 pending-decision notices. The queue itself always derives from
  // live state; these switches only gate the inbox rows.
  agent_draft_review: ["agent_draft.proposed"],
  intake_clarification: ["intake.clarification_requested"],
  project_update_overdue: ["project.update_overdue"],
  status_changed: ["issue.status_changed"],
} as const satisfies Record<NotificationEvent, readonly string[]>

export type NotificationPreferences = Record<NotificationEvent, boolean>

const keyPrefix = "notification."

export function notificationPreferenceKey(event: NotificationEvent): string {
  return `${keyPrefix}${event}`
}

export function isNotificationEvent(value: string): value is NotificationEvent {
  return (notificationEvents as readonly string[]).includes(value)
}

/** The preference that gates `type`, or null when the type always notifies. */
export function notificationEventForActivityType(
  type: string,
): NotificationEvent | null {
  for (const event of notificationEvents) {
    if (
      (notificationActivityTypes[event] as readonly string[]).includes(type)
    ) {
      return event
    }
  }
  return null
}

/**
 * Channels a member can be reached on (CIN-76 adds the second). Keys are
 * stored per channel: the inbox keeps the historical `notification.<event>`
 * prefix; every other channel prefixes its own name, so one row per
 * (channel, event) and never a shared value.
 */
export const notificationChannels = ["inbox", "telegram"] as const
export type NotificationChannel = (typeof notificationChannels)[number]

export function channelNotificationPreferenceKey(
  channel: NotificationChannel,
  event: NotificationEvent,
): string {
  return channel === "inbox"
    ? notificationPreferenceKey(event)
    : `telegram.${event}`
}

export type TelegramNotificationPreferences = Record<NotificationEvent, boolean>

/** Telegram is opt-in (CIN-76): absent is off, and only `"on"` turns on. */
export function defaultTelegramNotificationPreferences(): TelegramNotificationPreferences {
  return {
    agent_draft_review: false,
    assigned: false,
    commented: false,
    initiative_update: false,
    intake_clarification: false,
    issue_updates: false,
    mentioned: false,
    project_update: false,
    project_update_overdue: false,
    status_changed: false,
  }
}

export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    agent_draft_review: true,
    assigned: true,
    commented: true,
    initiative_update: true,
    intake_clarification: true,
    issue_updates: true,
    mentioned: true,
    project_update: true,
    project_update_overdue: true,
    status_changed: true,
  }
}
