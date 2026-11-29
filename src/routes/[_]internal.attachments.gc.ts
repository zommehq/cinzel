import { createFileRoute } from "@tanstack/react-router"

export const Route = createFileRoute("/_internal/attachments/gc")({
  server: {
    handlers: {
      ANY: gcHandler,
      DELETE: gcHandler,
      GET: gcHandler,
      HEAD: gcHandler,
      PATCH: gcHandler,
      POST: gcHandler,
      PUT: gcHandler,
    },
  },
})

async function gcHandler({ request }: { request: Request }) {
  const { handleAttachmentGcRequest } = await import("@/server/blob/cron")
  return handleAttachmentGcRequest(request)
}
