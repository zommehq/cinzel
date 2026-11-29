import { createFileRoute, Outlet } from "@tanstack/react-router"
import type { MessageKey } from "@/lib/i18n/dictionary"
import {
  INTAKE_ORIGINS,
  INTAKE_STATUSES,
  type IntakeOrigin,
  type IntakeStatus,
} from "@/lib/intake-fields"

export type IntakeSearch = { team?: string }

export function parseIntakeSearch(
  search: Record<string, unknown>,
): IntakeSearch {
  return typeof search.team === "string" && search.team.length > 0
    ? { team: search.team }
    : {}
}

export function intakeStatusKey(status: string): MessageKey {
  if ((INTAKE_STATUSES as readonly string[]).includes(status)) {
    return `intakes.status.${status as IntakeStatus}`
  }
  return "intakes.status.unknown"
}

export function intakeOriginKey(origin: string): MessageKey {
  if ((INTAKE_ORIGINS as readonly string[]).includes(origin)) {
    return `intakes.origin.${origin as IntakeOrigin}`
  }
  return "intakes.origin.unknown"
}

export const Route = createFileRoute("/_app/intakes")({
  component: IntakesLayout,
})

function IntakesLayout() {
  return <Outlet />
}
