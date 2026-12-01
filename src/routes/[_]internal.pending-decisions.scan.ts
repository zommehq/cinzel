import { createFileRoute } from "@tanstack/react-router"

/**
 * Literal `/_internal/pending-decisions/scan` — the overdue-update tick
 * (CIN-133), called by the EdgeR cron every hour (`edger/manifest.yaml`).
 * The `[_]` keeps the leading underscore literal (see `[_]health.ready.ts`).
 * `ANY` routes every other method into the same handler, which refuses it,
 * so no method falls through to the document render. The handler lives in
 * `@/server/pending-decisions-cron`.
 */
export const Route = createFileRoute("/_internal/pending-decisions/scan")({
  server: {
    handlers: {
      ANY: scanHandler,
      DELETE: scanHandler,
      GET: scanHandler,
      HEAD: scanHandler,
      PATCH: scanHandler,
      POST: scanHandler,
      PUT: scanHandler,
    },
  },
})

async function scanHandler({ request }: { request: Request }) {
  const { handlePendingDecisionsCronRequest } = await import(
    "@/server/pending-decisions-cron"
  )
  return handlePendingDecisionsCronRequest(request)
}
