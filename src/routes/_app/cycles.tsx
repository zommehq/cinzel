import { createFileRoute, Outlet } from "@tanstack/react-router"

export const Route = createFileRoute("/_app/cycles")({
  component: CyclesLayout,
})

function CyclesLayout() {
  return <Outlet />
}
