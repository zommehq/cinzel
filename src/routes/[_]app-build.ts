import { createFileRoute } from "@tanstack/react-router"

// A leading underscore cannot be a workspace slug. This public endpoint
// stays stable across builds and does not load session or database state.
export const Route = createFileRoute("/_app-build")({
  server: {
    handlers: {
      GET: () =>
        Response.json(
          { build: __CINZEL_BUILD_ID__ },
          {
            headers: { "Cache-Control": "no-store" },
          },
        ),
    },
  },
})
