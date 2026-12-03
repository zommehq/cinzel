import { createFileRoute } from "@tanstack/react-router"

/**
 * Literal `/_internal/github-pr/tick` — the CIN-139 PR refresh tick (one
 * bounded pass over the linked pull requests due for refresh), called by
 * the EdgeR cron every 15 s (`edger/manifest.yaml`). The `[_]` keeps the
 * leading underscore literal (see `[_]health.ready.ts`). `ANY` routes every
 * other method into the same handler, which refuses it, so no method falls
 * through to the document render. Outside the EdgeR bundle the handler
 * answers 404 like a missing path (forged internal header included), so on
 * Node/Docker this path is not a public way to start a tick. The handler
 * lives in `@/server/github-pr-cron`.
 */
export const Route = createFileRoute("/_internal/github-pr/tick")({
  server: {
    handlers: {
      ANY: tickHandler,
      DELETE: tickHandler,
      GET: tickHandler,
      HEAD: tickHandler,
      PATCH: tickHandler,
      POST: tickHandler,
      PUT: tickHandler,
    },
  },
})

async function tickHandler({ request }: { request: Request }) {
  const { handleGithubPrCronRequest } = await import("@/server/github-pr-cron")
  return handleGithubPrCronRequest(request)
}
