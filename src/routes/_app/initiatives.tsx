import { createFileRoute, Outlet } from "@tanstack/react-router"

export const Route = createFileRoute("/_app/initiatives")({
  component: InitiativesLayout,
})

function InitiativesLayout() {
  return <Outlet />
}
