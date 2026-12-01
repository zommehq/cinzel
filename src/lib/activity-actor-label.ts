import type { Translate } from "@/lib/i18n/dictionary"

/**
 * Event types the product shows as a system notice: no member did them (the
 * scheduler reminds the lead; the agent proposes the draft), so every surface
 * that renders one names the product instead of the generic "someone"
 * fallback. One set for all surfaces (CIN-133 review F1): the notification
 * row, the notification detail, and both activity feeds.
 */
export const systemNoticeTypes = new Set([
  "agent_draft.proposed",
  "project.update_overdue",
])

/**
 * The one actor-label rule for activity-shaped rows: a system notice reads
 * "Cinzel", a real actor reads their own name, and a row without one keeps
 * the "someone" fallback. Callers pass the event type and the actor name
 * already on the row, so an older event type never loses its real author.
 */
export function activityActorLabel(
  type: string,
  actorName: string | null | undefined,
  t: Translate,
): string {
  if (systemNoticeTypes.has(type)) return t("pendingDecision.system")
  if (actorName) return actorName
  return t("inbox.someone")
}
