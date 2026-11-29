import * as z from "zod"
import {
  WEBHOOK_EVENT_TYPES,
  webhookDeliveriesListMax,
  webhookUrlMax,
} from "@/lib/webhook-fields"
import {
  createWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  listWebhooks,
  setWebhookDisabled,
} from "@/server/commands/webhook"
import type { McpTool } from "../types"
import { emptyInput, tool } from "./shared"

const webhookIdInput = z.string().min(1).max(64)

/** Tools of the `webhooks` area (DJA-383; registration order inside the area). */
export const WEBHOOK_TOOLS: ReadonlyArray<McpTool<unknown>> = [
  tool({
    description:
      "Lists the workspace's webhooks, newest first: { items: [{ id, url, projectId (null = every project), eventTypes (null = all five public events), disabledAt (null = active), disabledReason (null while active; manual = the owner disabled it, backlog = the worker disabled it automatically at the pending-delivery cap of 1000), createdByUserId, createdAt, updatedAt }] }. The signing secret is never returned here; it is shown once, by create_webhook. Webhook ids feed disable_webhook, enable_webhook, delete_webhook and list_webhook_deliveries. Owner or admin only (FORBIDDEN errors.workspace.forbidden).",
    id: "list_webhooks",
    input: emptyInput,
    run: async ({ actor, db }) => ({ items: await listWebhooks(db, actor) }),
    scope: "webhooks:read",
    title: "List webhooks",
  }),
  tool({
    description:
      'Registers a webhook that POSTs signed JSON to an HTTPS endpoint when an issue of this workspace is assigned, unassigned, relabeled, changes status or gets a comment, and returns `{ webhook, secret }`. The `secret` (`whsec_…`) is returned only by this call: store it to verify the `Cinzel-Webhook-Signature` header (v1 = hex HMAC-SHA256 of `<Cinzel-Webhook-Timestamp>.<raw body>`, keyed by the whole secret); deduplicate on `Cinzel-Webhook-Id`, since delivery is at least once. The endpoint must be public and reachable through the EdgeR egress guard, which is the egress policy and revalidates the destination (and every redirect it follows, up to five) on every send: the port must be 443, and internal destinations are refused at creation and re-refused on every send — an IP literal (IPv4 or IPv6, including IPv4-mapped) in a loopback, private (RFC 1918, ULA), link-local, CGNAT, unspecified, multicast, broadcast, documentation, benchmarking or reserved range, `localhost`/`*.localhost`, a single-label name, or a name ending in `.svc`, `.cluster.local` or `.internal`. At most 20 per workspace. Backlog cap: a webhook that queues 1000 pending deliveries is disabled automatically by the worker (disabledReason "backlog") and its backlog is closed as failed; the fan-out stops queueing new events for it until enable_webhook. Owner or admin only (FORBIDDEN errors.workspace.forbidden). Errors (VALIDATION): errors.webhook.urlPortNotAllowed (port not 443), errors.webhook.urlHostInvalid (a host character or shape the guard\'s parser rejects), errors.webhook.urlInternalHost, errors.webhook.urlInsecure, errors.webhook.urlInvalid, errors.webhook.urlCredentials, errors.webhook.urlFragment, errors.webhook.eventTypesInvalid, errors.webhook.tooMany (delete one first); NOT_FOUND errors.project.notFound.',
    id: "create_webhook",
    input: z
      .object({
        eventTypes: z
          .array(
            z
              .enum(WEBHOOK_EVENT_TYPES)
              .describe(
                "Issue event: issue.assigned, issue.unassigned, issue.labels_changed, issue.status_changed or issue.commented",
              ),
          )
          .min(1)
          .max(WEBHOOK_EVENT_TYPES.length)
          .optional()
          .describe(
            "Subset of the five issue events to subscribe to (1-5, duplicates collapsed). Omit to receive all five",
          ),
        projectId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Project id from list_projects: only issues of that project trigger the webhook. Omit for every issue of the workspace",
          ),
        url: z
          .string()
          .min(1)
          .max(webhookUrlMax)
          .describe(
            `Endpoint receiving the POSTs: an https URL (trimmed, at most ${webhookUrlMax} characters) without user/password or #fragment, on port 443, on a public host the EdgeR egress guard can reach. Refusals: port not 443 with errors.webhook.urlPortNotAllowed; a host character or shape the guard's parser rejects with errors.webhook.urlHostInvalid; an internal destination with errors.webhook.urlInternalHost (an IP literal in a loopback, private, link-local, CGNAT, unspecified, multicast, broadcast, documentation, benchmarking or reserved range, localhost/*.localhost, a single-label name, or a *.svc / *.cluster.local / *.internal name). The policy is checked at creation and again before every send`,
          ),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      // Dynamic import: the catalog's load-time surface must not pull the
      // transport env module (it needs the runtime provider).
      const { getEnv } = await import("@/server/env")
      return createWebhook(db, {
        actor,
        env: getEnv(),
        eventTypes: input.eventTypes,
        projectId: input.projectId,
        url: input.url,
      })
    },
    scope: "webhooks:write",
    title: "Create webhook",
  }),
  tool({
    description:
      "Disables a webhook without deleting it: no new deliveries are queued for it and its pending deliveries close as failed (`webhook_disabled`) instead of being sent. Calling it on a disabled webhook keeps the original disabledAt. Returns the webhook (no secret). Use enable_webhook to resume, delete_webhook to remove it with its history. Owner or admin only (FORBIDDEN errors.workspace.forbidden); NOT_FOUND errors.webhook.notFound.",
    id: "disable_webhook",
    input: z
      .object({
        webhookId: webhookIdInput.describe(
          "Webhook id from list_webhooks or create_webhook",
        ),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      setWebhookDisabled(db, {
        actor,
        disabled: true,
        webhookId: input.webhookId,
      }),
    scope: "webhooks:write",
    title: "Disable webhook",
  }),
  tool({
    description:
      'Re-enables a disabled webhook (disabledAt back to null, disabledReason back to null) so new issue events are queued for it again; events that happened while it was disabled are not replayed. This also clears the automatic backlog disable (disabledReason "backlog", at the pending-delivery cap of 1000): the webhook starts receiving new events, but its closed deliveries are not re-queued. Enabling an active webhook leaves it active. Returns the webhook (no secret). Owner or admin only (FORBIDDEN errors.workspace.forbidden); NOT_FOUND errors.webhook.notFound.',
    id: "enable_webhook",
    input: z
      .object({
        webhookId: webhookIdInput.describe(
          "Webhook id from list_webhooks or create_webhook",
        ),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      setWebhookDisabled(db, {
        actor,
        disabled: false,
        webhookId: input.webhookId,
      }),
    scope: "webhooks:write",
    title: "Enable webhook",
  }),
  tool({
    description:
      "Deletes a webhook and its delivery history for good and returns { id }. Pending deliveries are dropped and the secret is gone; to pause instead, use disable_webhook. Owner or admin only (FORBIDDEN errors.workspace.forbidden); NOT_FOUND errors.webhook.notFound.",
    id: "delete_webhook",
    input: z
      .object({
        webhookId: webhookIdInput.describe(
          "Webhook id from list_webhooks or create_webhook",
        ),
      })
      .strict(),
    run: async ({ actor, db }, input) =>
      deleteWebhook(db, { actor, webhookId: input.webhookId }),
    scope: "webhooks:write",
    title: "Delete webhook",
  }),
  tool({
    description:
      "Lists one webhook's deliveries, newest first: { items, nextCursor }, each with delivery id (the receiver's Cinzel-Webhook-Id / Idempotency-Key), eventId, eventType, status (pending, succeeded, failed), attempts, lastStatusCode, lastError (a constant code such as http_status, timeout, network_error, url_not_allowed, webhook_disabled, egress_blocked when the EdgeR egress guard blocks the destination, egress_busy when the guard had no free slot for the send — retried without counting an attempt, egress_unavailable when no guard is available), createdAt, lastAttemptAt, deliveredAt and nextAttemptAt (the next scheduled retry for a pending delivery; null once the delivery is closed). No payload, url or secret. Use it to see why a receiver is not getting events. Pass the returned `nextCursor` as `before` for the next page until it is null; nextCursor is null on the page that holds the last delivery, even when that page is full. Owner or admin only (FORBIDDEN errors.workspace.forbidden); NOT_FOUND errors.webhook.notFound.",
    id: "list_webhook_deliveries",
    input: z
      .object({
        before: z
          .object({
            createdAt: z
              .number()
              .int()
              .nonnegative()
              .describe("createdAt of the cursor row, in epoch milliseconds"),
            id: z
              .string()
              .min(1)
              .max(64)
              .describe("Delivery id of the cursor row"),
          })
          .strict()
          .optional()
          .describe(
            "nextCursor of the previous page, verbatim. Omit for the newest page",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(webhookDeliveriesListMax)
          .optional()
          .describe(
            `Rows per page, 1-${webhookDeliveriesListMax}. Defaults to 50`,
          ),
        webhookId: webhookIdInput.describe(
          "Webhook id from list_webhooks or create_webhook",
        ),
      })
      .strict(),
    run: async ({ actor, db }, input) => {
      const page = await listWebhookDeliveries(db, {
        actor,
        before: input.before,
        limit: input.limit,
        webhookId: input.webhookId,
      })
      // `nextAttemptAt` names the next scheduled retry only while the
      // delivery is pending; on a closed row it is the value left where it
      // was, so the tool does not present it as a next attempt (DJA-612
      // fix).
      return {
        items: page.items.map((item) =>
          item.status === "pending" ? item : { ...item, nextAttemptAt: null },
        ),
        nextCursor: page.nextCursor,
      }
    },
    scope: "webhooks:read",
    title: "List webhook deliveries",
  }),
]
