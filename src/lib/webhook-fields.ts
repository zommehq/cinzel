/**
 * Public vocabulary of workspace webhooks (DJA-383), shared by the schema,
 * the commands, the MCP tools and the settings screen. The event names are
 * the public contract receivers subscribe to; they map from activity types
 * in `commands/webhook.ts` (`issue.assigned` with an empty assignee becomes
 * `issue.unassigned`).
 */
export const WEBHOOK_EVENT_TYPES = [
  "issue.assigned",
  "issue.unassigned",
  "issue.labels_changed",
  "issue.status_changed",
  "issue.commented",
] as const

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]

export function isWebhookEventType(value: string): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value)
}

export const WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "succeeded",
  "failed",
] as const

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number]

/** Webhooks one workspace may register. */
export const webhooksPerWorkspaceMax = 20

/**
 * Pending deliveries one webhook may queue (DJA-612 cap): at the cap the
 * fan-out stops queueing new events for it, and the delivery worker disables
 * it (`disabledReason: "backlog"`) and closes the backlog as `failed` /
 * `webhook_disabled`.
 */
export const webhookPendingCap = 1000

/** Longest endpoint URL accepted (bytes of the normalized `href`). */
export const webhookUrlMax = 2048

/** Deliveries one list call returns at most. */
export const webhookDeliveriesListMax = 100
