import type { MessageKey } from "@/lib/i18n/dictionary"

/**
 * DJA-289 — the composer's text once a send settles in
 * `AssistantChat.sendPrompt`, which empties the field when the message
 * goes out. An accepted send keeps whatever the user typed meanwhile
 * (usually nothing). A failed send — the client in error after a refused
 * request, or the `send` rejecting (the client's `send` folds a rejection
 * into the same error state) — puts the sent text back so a long message
 * is never lost (the PR #90 decision), unless a new draft already took the
 * field.
 */
export function composerPromptAfterSend(
  /** The chat client's error after the send settled (`chat().error()`). */
  error: MessageKey | null,
  /** The text that was sent. */
  sent: string,
  /** What the field holds now (typed while the answer streamed). */
  draft: string,
): string {
  if (error === null || draft.trim() !== "") return draft
  return sent
}
