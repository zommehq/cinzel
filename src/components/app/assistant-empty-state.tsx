import { AssistantSuggestions } from "@/components/app/assistant-suggestions"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import type { AgentContextType } from "@/lib/agent-fields"
import { useI18n } from "@/lib/i18n/context"
import SparklesIcon from "~icons/tabler/sparkles"

/**
 * The panel's empty conversation, as the AI Elements Chat empty state plus
 * the **Suggestion** pattern: a greeting with the user's first name, a
 * one-line intro, and three outline suggestions tied to the page's context.
 * A suggestion fills the composer — it never auto-sends (the pattern sends;
 * Cinzel keeps the human in the loop). The suggestions wrap instead of
 * scrolling sideways: the floating panel is too narrow for a scroller.
 */
export function AssistantEmptyState(props: {
  contextType: AgentContextType
  onSuggestion: (text: string) => void
  userName: string
}) {
  const { t } = useI18n()
  const suggestions: readonly string[] = [
    t(`assistant.suggestions.${props.contextType}.one`),
    t(`assistant.suggestions.${props.contextType}.two`),
    t(`assistant.suggestions.${props.contextType}.three`),
  ]

  return (
    <Empty className="h-full" data-testid="assistant-empty-state">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <SparklesIcon />
        </EmptyMedia>
        <EmptyTitle>
          <h3>
            {props.userName
              ? t("assistant.empty.greeting", { name: props.userName })
              : t("assistant.empty.greetingNoName")}
          </h3>
        </EmptyTitle>
        <EmptyDescription className="max-w-60">
          {t("assistant.empty.intro")}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        <AssistantSuggestions
          suggestions={suggestions}
          onSuggestion={props.onSuggestion}
        />
      </EmptyContent>
    </Empty>
  )
}
