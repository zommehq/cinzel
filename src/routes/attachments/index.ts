import { createFileRoute } from "@tanstack/react-router"

/**
 * `/attachments` — begin (POST) and list (GET) of the private attachment
 * transport. A thin adapter: the shared handler owns origin, auth, the
 * closed path set, method/405, body bounds and error mapping
 * (`src/server/attachment-http.ts`). Every method is registered so the
 * handler — not the framework — answers the contract's 405 with `Allow`.
 */
export const Route = createFileRoute("/attachments/")({
  server: {
    handlers: {
      DELETE: async ({ request }) => {
        const { handleAttachmentRequest } = await import(
          "@/server/attachment-http"
        )
        return handleAttachmentRequest(request)
      },
      GET: async ({ request }) => {
        const { handleAttachmentRequest } = await import(
          "@/server/attachment-http"
        )
        return handleAttachmentRequest(request)
      },
      HEAD: async ({ request }) => {
        const { handleAttachmentRequest } = await import(
          "@/server/attachment-http"
        )
        return handleAttachmentRequest(request)
      },
      POST: async ({ request }) => {
        const { handleAttachmentRequest } = await import(
          "@/server/attachment-http"
        )
        return handleAttachmentRequest(request)
      },
      PUT: async ({ request }) => {
        const { handleAttachmentRequest } = await import(
          "@/server/attachment-http"
        )
        return handleAttachmentRequest(request)
      },
    },
  },
})
