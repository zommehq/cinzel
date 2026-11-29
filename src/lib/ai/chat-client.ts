import type { ToolCallState, UIMessage } from "@tanstack/ai-client"
import { ChatClient, fetchServerSentEvents } from "@tanstack/ai-client"
import { useEffect, useRef, useSyncExternalStore } from "react"
import type { AgentContextType } from "@/lib/agent-fields"
import type { MessageKey } from "@/lib/i18n/dictionary"
import { isKnownErrorKey } from "@/lib/i18n/errors"
import type { Locale } from "@/lib/i18n/locales"
import { createSignalScope } from "@/lib/signal-store"

export interface AssistantContext {
  id: string
  type: Exclude<AgentContextType, "none">
}

export interface AssistantForwardedProps {
  contexts: AssistantContext[]
  locale: Locale
}

export type AssistantChatStatus = "idle" | "streaming" | "done" | "error"

export interface AssistantToolCall {
  name: string
  state: ToolCallState
}

export interface AssistantChatInput extends AssistantForwardedProps {
  prompt: string
}

export interface AssistantChatClient {
  /** Stops the stream; call it when the owner goes away. */
  dispose: () => void
  error: () => MessageKey | null
  /** Changes counter for `useSyncExternalStore`. */
  getVersion: () => number
  messages: () => readonly UIMessage[]
  runId: () => string | null
  send: (input: AssistantChatInput) => Promise<void>
  status: () => AssistantChatStatus
  stop: () => void
  subscribe: (listener: () => void) => () => void
  toolCalls: () => AssistantToolCall[]
}

export function buildAssistantForwardedProps(
  input: AssistantForwardedProps,
): AssistantForwardedProps {
  return {
    contexts: input.contexts.map(({ id, type }) => ({ id, type })),
    locale: input.locale,
  }
}

export function aiErrorKeyForHttpStatus(status: number): MessageKey {
  if (status === 400) return "errors.ai.promptInvalid"
  if (status === 429) return "errors.ai.rateLimited"
  if (status === 503) return "errors.ai.notConfigured"
  return "errors.ai.providerFailed"
}

/**
 * The `/ai/chat` refusal contract: a 4xx answer carries the JSON body
 * `{ code, key }` (see `src/server/api-response.ts`), where `key` is the i18n
 * key the client must surface — e.g. `errors.issue.deleted` for a trashed
 * context issue. Only a key that is a known catalog `errors.*` leaf is
 * accepted; anything else (unknown key, non-object body, 5xx) returns `null`
 * so the caller keeps the status-based fallback. 5xx bodies are not a
 * contract and are never read.
 */
export function aiErrorKeyFromBody(
  status: number,
  body: unknown,
): MessageKey | null {
  if (status < 400 || status >= 500) return null
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return null
  }
  const key = (body as { key?: unknown }).key
  return isKnownErrorKey(key) ? key : null
}

/**
 * The framework-free assistant client (`@tanstack/ai-client` has no React
 * binding in the installed packages): accessors return the latest values and
 * `subscribe`/`getVersion` feed `useSyncExternalStore`. `useAssistantChat`
 * is the React binding.
 */
export function createAssistantChatClient(
  fetchImpl: typeof fetch = fetch,
): AssistantChatClient {
  const scope = createSignalScope()
  const createSignal = scope.signal
  const [messages, setMessages] = createSignal<readonly UIMessage[]>([])
  const [status, setStatus] = createSignal<AssistantChatStatus>("idle")
  const [error, setError] = createSignal<MessageKey | null>(null)
  const [runId, setRunId] = createSignal<string | null>(null)
  let requestErrorKey: MessageKey | null = null

  const fetchClient: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init)
    if (!response.ok) {
      let key = aiErrorKeyForHttpStatus(response.status)
      if (response.status < 500) {
        // The refusal body carries the domain key (e.g. a trashed context);
        // a non-JSON or unreadable body keeps the status fallback.
        try {
          const fromBody = aiErrorKeyFromBody(
            response.status,
            await response.json(),
          )
          if (fromBody) key = fromBody
        } catch {
          // unreadable body: keep the fallback
        }
      }
      requestErrorKey = key
    } else {
      requestErrorKey = null
    }
    if (response.ok) setRunId(response.headers.get("x-agent-run-id"))
    return response
  }

  const errorKey = (cause: unknown): MessageKey => {
    if (requestErrorKey) return requestErrorKey
    const message = cause instanceof Error ? cause.message : ""
    if (
      message === "errors.ai.capacity" ||
      message === "errors.ai.notConfigured" ||
      message === "errors.ai.promptInvalid" ||
      message === "errors.ai.rateLimited" ||
      message === "errors.ai.providerFailed"
    ) {
      return message
    }
    return "errors.ai.providerFailed"
  }

  const client = new ChatClient({
    connection: fetchServerSentEvents("/ai/chat", { fetchClient }),
    forwardedProps: {
      contexts: [],
      locale: "pt-BR",
    },
    onError: (cause) => {
      setError(errorKey(cause))
      setStatus("error")
    },
    onFinish: () => {
      setMessages(client.getMessages())
      setError(null)
      setStatus("done")
    },
    onLoadingChange: (loading) => {
      if (loading) {
        setError(null)
        setStatus("streaming")
      } else if (status() === "streaming") {
        setStatus("done")
      }
    },
    onMessagesChange: (next) => setMessages(next),
  })

  // Derived from the messages; recomputed only when they change.
  let toolCallsFor: readonly UIMessage[] | null = null
  let toolCallsCache: AssistantToolCall[] = []
  const toolCalls = () => {
    const current = messages()
    if (toolCallsFor !== current) {
      toolCallsFor = current
      toolCallsCache = current.flatMap((message) =>
        message.parts.flatMap((part) =>
          part.type === "tool-call"
            ? [{ name: part.name, state: part.state }]
            : [],
        ),
      )
    }
    return toolCallsCache
  }

  return {
    dispose: () => client.stop(),
    error,
    getVersion: scope.getVersion,
    messages,
    runId,
    send: async (input) => {
      const prompt = input.prompt.trim()
      if (!prompt) return
      requestErrorKey = null
      setError(null)
      setRunId(null)
      setStatus("idle")
      client.clear()
      client.updateOptions({
        forwardedProps: buildAssistantForwardedProps(input),
      })
      try {
        await client.sendMessage(prompt)
      } catch (cause) {
        setError(errorKey(cause))
        setStatus("error")
      }
    },
    status,
    stop: () => {
      client.stop()
      if (status() === "streaming") setStatus("done")
    },
    subscribe: scope.subscribe,
    toolCalls,
  }
}

/**
 * `useAssistantChat(fetchImpl?: typeof fetch)`: one client per component
 * (stopped on unmount; `fetchImpl` is only read on the first render).
 *
 * Returns, re-rendering on every change:
 * - `status`: `"idle" | "streaming" | "done" | "error"`;
 * - `error`: catalog error key or `null`; `runId`: `x-agent-run-id` of the
 *   last answer or `null`;
 * - `messages`: the `UIMessage[]` of the current run; `toolCalls`:
 *   `{ name, state }[]` derived from them;
 * - `send({ prompt, contexts, locale })`: clears the previous run and sends
 *   (an empty prompt is ignored); `stop()`: ends the stream.
 */
export function useAssistantChat(fetchImpl?: typeof fetch) {
  const ref = useRef<AssistantChatClient | null>(null)
  ref.current ??= createAssistantChatClient(fetchImpl)
  const client = ref.current
  useSyncExternalStore(client.subscribe, client.getVersion, client.getVersion)
  useEffect(() => () => client.dispose(), [client])
  return {
    error: client.error(),
    messages: client.messages(),
    runId: client.runId(),
    send: client.send,
    status: client.status(),
    stop: client.stop,
    toolCalls: client.toolCalls(),
  }
}
