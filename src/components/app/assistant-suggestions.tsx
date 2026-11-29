import { Button } from "@/components/ui/button"

interface AssistantSuggestionsProps {
  suggestions: readonly string[]
  onSuggestion: (text: string) => void
}

/** AI Elements Suggestion: an outline Button that fills the prompt. */
export function AssistantSuggestions(props: AssistantSuggestionsProps) {
  return props.suggestions.map((text) => (
    <Button
      className="max-w-full"
      data-testid="assistant-suggestion"
      key={text}
      size="sm"
      type="button"
      variant="outline"
      onClick={() => props.onSuggestion(text)}
    >
      <span className="truncate">{text}</span>
    </Button>
  ))
}
