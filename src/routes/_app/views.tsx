import { createFileRoute, Outlet } from "@tanstack/react-router"

export const Route = createFileRoute("/_app/views")({
  component: ViewsLayout,
})

function ViewsLayout() {
  return <Outlet />
}
