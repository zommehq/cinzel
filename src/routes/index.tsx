import { createFileRoute, redirect } from "@tanstack/react-router"
import { loadViewer } from "@/server/fns"

export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    const viewer = await loadViewer()
    if (!viewer.authenticated) {
      throw redirect({ to: "/sign-in" })
    }
    if (viewer.workspaces.length === 0) {
      throw redirect({ to: "/onboarding" })
    }
    throw redirect({ to: "/issues" })
  },
})
