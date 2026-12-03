import { createFileRoute } from "@tanstack/react-router"

/**
 * Literal `/_internal/telegram/tick` — the CIN-76 runtime tick (confirm
 * pending links, drain the delivery queue), called by the EdgeR cron every
 * 15 s (`edger/manifest.yaml`). The `[_]` keeps the leading underscore
 * literal (see `[_]health.ready.ts`). `ANY` routes every other method into
 * the same handler, which refuses it, so no method falls through to the
 * document render. Outside the EdgeR bundle the handler answers 404 like a
 * missing path (forged internal header included), so on Node/Docker this
 * path is not a public way to start a tick. The handler lives in
 * `@/server/telegram-cron`.
 */
export const Route = createFileRoute("/_internal/telegram/tick")({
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
  const { handleTelegramCronRequest } = await import("@/server/telegram-cron")
  return handleTelegramCronRequest(request)
}
