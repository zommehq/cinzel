import { createFileRoute } from "@tanstack/react-router"

/**
 * MCP Streamable HTTP endpoint. GET and DELETE are registered so the SDK can
 * answer them with 405 (stateless mode) instead of the Start 404 page.
 */
export const Route = createFileRoute("/mcp")({
  server: {
    handlers: {
      DELETE: async ({ request }) => {
        const { handleMcpRequest } = await import("@/server/mcp-http")
        return handleMcpRequest(request)
      },
      GET: async ({ request }) => {
        const { handleMcpRequest } = await import("@/server/mcp-http")
        return handleMcpRequest(request)
      },
      POST: async ({ request }) => {
        const { handleMcpRequest } = await import("@/server/mcp-http")
        return handleMcpRequest(request)
      },
    },
  },
})
