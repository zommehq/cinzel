import type { CycleState } from "@/lib/cycle-fields"
import type { I18n } from "@/lib/i18n/context"

/** "Ciclo 3 · Name" (or just "Ciclo 3"), the same everywhere a cycle is named. */
export function cycleLabel(
  cycle: { name: string | null; number: number },
  t: I18n["t"],
): string {
  const base = t("cycle.number", { number: cycle.number })
  return cycle.name ? `${base} · ${cycle.name}` : base
}

/** Badge variant of a derived state: active stands out, past asks for closure. */
export function cycleStateBadgeVariant(state: CycleState) {
  switch (state) {
    case "active":
      return "secondary" as const
    case "past":
      return "destructive" as const
    default:
      return "outline" as const
  }
}
