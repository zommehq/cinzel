import { createFileRoute } from "@tanstack/react-router"

export const Route = createFileRoute("/auth/$")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { handleAuthRequest } = await import("@/server/auth-http")
        return handleAuthRequest({ request })
      },
      POST: async ({ request }) => {
        const { handleAuthRequest } = await import("@/server/auth-http")
        return handleAuthRequest({ request })
      },
    },
  },
})
