import { createFileRoute } from "@tanstack/react-router"

/**
 * Literal `/_internal/webhooks/deliver` — the webhook delivery tick
 * (DJA-383), called by the EdgeR cron every 15 s (`edger/manifest.yaml`).
 * The `[_]` keeps the leading underscore literal (see `[_]health.ready.ts`).
 * `ANY` routes every other method into the same handler, which refuses it,
 * so no method falls through to the document render. The handler lives in
 * `@/server/webhook-cron`.
 */
export const Route = createFileRoute("/_internal/webhooks/deliver")({
  server: {
    handlers: {
      ANY: deliverHandler,
      DELETE: deliverHandler,
      GET: deliverHandler,
      HEAD: deliverHandler,
      PATCH: deliverHandler,
      POST: deliverHandler,
      PUT: deliverHandler,
    },
  },
})

async function deliverHandler({ request }: { request: Request }) {
  const { handleWebhookCronRequest } = await import("@/server/webhook-cron")
  return handleWebhookCronRequest(request)
}
