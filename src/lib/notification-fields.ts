/**
 * Inbox events a member can turn off. Cinzel only has the inbox channel.
 * Stored on `user_preference` as `notification.<event>` = `"on"` | `"off"`.
 * A missing row means on (`notificationPreferenceDefault`).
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

export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    assigned: true,
    commented: true,
    initiative_update: true,
    issue_updates: true,
    mentioned: true,
    project_update: true,
    status_changed: true,
  }
}
