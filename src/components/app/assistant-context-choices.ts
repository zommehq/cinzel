import {
  type AssistantContextChoice,
  parseAssistantContext,
} from "@/components/app/assistant-panel-state"
import {
  resolveAssistantContextFn,
  searchAssistantContextFn,
} from "@/server/fns"

/**
 * Server calls behind the assistant's context picker. The picker no longer
 * downloads every project, issue, document and initiative of the workspace:
 * it sends the typed text and shows the hits (`searchAssistantContextFn`,
 * at most 8 per type; an empty text lists the most recently updated rows),
 * and a context that is not among the hits (from the route, a deep link or
 * a past run) gets its label through `resolveAssistantContextChoice`.
 *
 * Lives in its own module (not in the chat surface): the `/assistant` page
 * loader needs the resolve without loading the AI client, which only the
 * lazy chat surface may pull in.
 */
export function searchAssistantContextChoices(
  q: string,
): Promise<AssistantContextChoice[]> {
  return searchAssistantContextFn({ data: { q } })
}

/**
 * The choice of one context value (`issue:<id>` …), or `null` when the value
 * is not a context or names nothing the user can see in this workspace.
 */
export async function resolveAssistantContextChoice(
  value: string,
): Promise<AssistantContextChoice | null> {
  const parsed = parseAssistantContext(value)
  // 256: the bound of the server function (and of the page's `?context=`).
  if (!parsed || parsed.id.length > 256) return null
  return resolveAssistantContextFn({ data: parsed })
}

export interface AssistantContextPickerHit extends AssistantContextChoice {
  disabled: boolean
}

interface AssistantContextPickerHitsInput {
  hits: readonly AssistantContextChoice[]
  query: string
  searching: boolean
  selected?: AssistantContextChoice
}

/** Keep prior hits visible, with the current context fixed before typing. */
export function assistantContextPickerHits({
  hits,
  query,
  searching,
  selected,
}: AssistantContextPickerHitsInput): AssistantContextPickerHit[] {
  const fixed = query.trim() === "" ? selected : undefined
  const visible =
    fixed && !hits.some((hit) => hit.value === fixed.value)
      ? [fixed, ...hits]
      : hits
  return visible.map((hit) => ({
    ...hit,
    disabled: searching && hit.value !== fixed?.value,
  }))
}
