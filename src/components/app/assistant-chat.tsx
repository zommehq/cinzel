import { getRouteApi } from "@tanstack/react-router"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { composerPromptAfterSend } from "@/components/app/assistant-composer-state"
import { resolveAssistantContextChoice } from "@/components/app/assistant-context-choices"
import { useAssistantContextMentions } from "@/components/app/assistant-context-mentions"
import {
  createDictationController,
  DICTATION_MAX_DURATION_MS,
  type DictationErrorKind,
  type DictationInsertAction,
  type DictationStatus,
  formatDictationClock,
} from "@/components/app/assistant-dictation"
import { AssistantEmptyState } from "@/components/app/assistant-empty-state"
import {
  type AssistantContextChoice,
  parseAssistantContext,
} from "@/components/app/assistant-panel-state"
import {
  AssistantTrace,
  stepsFromMessages,
  stepsFromRunEvents,
} from "@/components/app/assistant-trace"
import {
  AssistantVoiceWave,
  voiceWaveBars,
} from "@/components/app/assistant-voice-wave"
import {
  type DraftArtifactsByTarget,
  DraftReview,
  loadDraftArtifacts,
} from "@/components/app/draft-review"
import { IconButton } from "@/components/app/icon-button"
import { Bubble, BubbleContent } from "@/components/ui/bubble"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { Markdown } from "@/components/ui/markdown"
import { Message, MessageContent, MessageFooter } from "@/components/ui/message"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import {
  type AssistantChatClient,
  type AssistantChatInput,
  type AssistantContext,
  createAssistantChatClient,
} from "@/lib/ai/chat-client"
import { useI18n } from "@/lib/i18n/context"
import { translateErrorKey } from "@/lib/i18n/errors"
import { cn } from "@/lib/utils"
import { getAgentRunFn } from "@/server/fns"
import ArrowDownIcon from "~icons/tabler/arrow-down"
import ArrowUpIcon from "~icons/tabler/arrow-up"
import CheckIcon from "~icons/tabler/check"
import CopyIcon from "~icons/tabler/copy"
import SquarePenIcon from "~icons/tabler/edit"
import MicIcon from "~icons/tabler/microphone"
import CircleStopIcon from "~icons/tabler/player-stop"
import RefreshCwIcon from "~icons/tabler/refresh"
import SparklesIcon from "~icons/tabler/sparkles"
import SquareIcon from "~icons/tabler/square"
import XIcon from "~icons/tabler/x"

type AssistantRun = Awaited<ReturnType<typeof getAgentRunFn>>

const appRoute = getRouteApi("/_app")

function runContexts(run: AssistantRun): AssistantContext[] {
  return run.contexts.map(({ type, id }) => ({ type, id }))
}

/**
 * One chat client per mounted surface, re-rendering on every change.
 * `useAssistantChat` wraps the same client but hands out per-render
 * snapshots; this surface reads the state right after an awaited `send`
 * (error, run id), so it keeps the client and reads its live accessors.
 */
function useChatClient(): AssistantChatClient {
  const ref = useRef<AssistantChatClient | null>(null)
  ref.current ??= createAssistantChatClient()
  const client = ref.current
  useSyncExternalStore(client.subscribe, client.getVersion, client.getVersion)
  useEffect(() => () => client.dispose(), [client])
  return client
}

/**
 * The AI Elements Message pattern's action, drawn with the app's shared
 * `IconButton` so its size and tooltip match every other icon button.
 */
function MessageAction(props: {
  children: ReactNode
  label: string
  testId: string
  onClick: () => void
}) {
  return (
    <IconButton
      data-testid={props.testId}
      label={props.label}
      side="bottom"
      type="button"
      onClick={props.onClick}
    >
      {props.children}
    </IconButton>
  )
}

interface AssistantChatProps {
  className?: string
  /** Effective context value: `issue:<id>` … or `"none"`. */
  context: string
  /**
   * Contexts whose label the caller already knows (the page resolves its
   * `?context=` on the server). The picker searches on the server; every
   * other label comes from its hits or from a one-off resolve.
   */
  contextChoices?: readonly AssistantContextChoice[]
  /** Selection restored by the panel, where [] is an explicit choice. */
  initialContexts?: readonly AssistantContext[]
  /** AI availability (`getAiStatusFn`); `false` renders the disabled state. */
  enabled: boolean
  /**
   * Runs after a prompt's stream settled and its run resolved; the page
   * refreshes its "recent runs" list, the panel selects the new run.
   */
  onAfterSend?: (
    runId: string | null,
    contexts: readonly AssistantContext[],
  ) => void
  /** Persist the request before an asynchronous send can be interrupted by closing. */
  onSend?: (contexts: readonly AssistantContext[]) => void
  /** The conversation to display: a run id, or `null`/absent for none. */
  runId?: string | null
  /** Changes clear the composer's draft text ("Nova conversa"). */
  clearComposerToken?: number
}

/**
 * The assistant's chat() surface, built from the shadcn AI Elements
 * patterns: record mentions in the composer; the **Chat** transcript in a MessageScroller
 * (the user's prompt is a right-aligned Bubble and the turn's scroll anchor,
 * the AI's sanitized answer streams below it as a **Message** with its
 * **Tool** and **Reasoning** trace); the Message actions (edit under the prompt,
 * copy and try again under the answer); the **Confirmation** cards of the
 * drafts; and the **Prompt Input** composer — an auto-growing textarea on
 * InputGroup above the mic and round send ("Parar resposta" while
 * streaming; Enter sends, Shift+Enter breaks the line), and the voice
 * dictation bar (mic → 48-bar meter → transcript inserted, never auto-sent
 * without the ↑ action).
 *
 * Rendered by the `/assistant` page and by the panel's popover; the
 * conversation of each instance belongs to the component, so the panel
 * keeps its run across in-app navigation while the shell stays mounted.
 * A `runId` shows a stored conversation (one agent run is one exchange);
 * `null`/absent shows the empty state or the live exchange.
 *
 * "Nova conversa" and a picked conversation bump `clearComposerToken`: the
 * surface remounts under that key, which starts a fresh client with no
 * messages (the client has no clear API) and an empty draft.
 */
export function AssistantChat(props: AssistantChatProps) {
  return <AssistantChatSurface key={props.clearComposerToken ?? 0} {...props} />
}

function AssistantChatSurface(props: AssistantChatProps) {
  const { locale, t } = useI18n()
  const { shell } = appRoute.useRouteContext()
  const workspaceTeams =
    shell.authenticated && !shell.needsWorkspace ? shell.teams : []
  const userName =
    shell.authenticated && !shell.needsWorkspace
      ? (shell.user.name.split(" ")[0] ?? "")
      : ""

  const chat = useChatClient()
  const [prompt, setPromptState] = useState("")
  // Latest draft for the async paths (dictation, post-send reconciliation).
  const promptRef = useRef("")
  // A reset ("Nova conversa", a picked conversation) remounts this surface
  // and aborts its stream, but a pending `send` still resolves afterwards:
  // its continuation must not touch the new surface's selection.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const setPrompt = useCallback((value: string) => {
    promptRef.current = value
    setPromptState(value)
  }, [])
  // One id per mounted instance: the panel and the `/assistant` page can be
  // mounted at the same time, and each composer must own its textarea id.
  const promptId = useId()
  const promptElement = useRef<HTMLTextAreaElement | null>(null)
  // This surface mounts through a lazy chunk after the page hydrated: text
  // typed into the server-rendered composer in that gap is not lost — the
  // first layout effect adopts it into state, before any render can write the
  // still-empty state back into the field. The draft is pure client state, so
  // a non-empty DOM value here is always user input (SSR never pre-fills it).
  useLayoutEffect(() => {
    const adopted = promptElement.current?.value ?? ""
    if (adopted.length > 0) setPrompt(adopted)
  }, [setPrompt])
  // The last submitted request (context + prompt), kept so "try again"
  // resends exactly what the failed run carried (see `assistantRetryInput`).
  const lastRequestRef = useRef<{
    contexts: AssistantContext[]
    prompt: string
  } | null>(null)
  const [activeRun, setActiveRun] = useState<AssistantRun | null>(null)
  const [activeArtifacts, setActiveArtifacts] =
    useState<DraftArtifactsByTarget>({})
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // One id per exchange sent from this surface: the transcript rows are
  // keyed by it, so a new prompt is a new scroll anchor for MessageScroller.
  const [turn, setTurn] = useState(0)
  const formRef = useRef<HTMLFormElement | null>(null)
  const [announcement, setAnnouncement] = useState("")

  // ---- dictation ----------------------------------------------------------

  const [dictationStatus, setDictationStatus] =
    useState<DictationStatus>("idle")
  const [dictationElapsed, setDictationElapsed] = useState(0)
  const [dictationError, setDictationError] =
    useState<DictationErrorKind | null>(null)
  const waveContainer = useRef<HTMLDivElement | null>(null)
  const voiceBarRef = useRef<HTMLDivElement | null>(null)
  const dictation = useRef<ReturnType<typeof createDictationController> | null>(
    null,
  )

  /**
   * Compose the transcript into the composer and return the resulting text.
   * The value is returned instead of re-reading state: the dictation
   * callbacks run outside React's render, so a read right after the write
   * would still see the previous value.
   */
  function insertTranscript(text: string): string {
    const element = promptElement.current
    const current = promptRef.current
    let next: string
    if (element) {
      const start = element.selectionStart ?? current.length
      const end = element.selectionEnd ?? start
      const needsSpace =
        current.trim().length > 0 &&
        start > 0 &&
        !/[\s]/.test(current.slice(start - 1, start))
      element.setRangeText(needsSpace ? ` ${text}` : text, start, end, "end")
      next = element.value
    } else {
      // While the voice bar is showing the composer row is unmounted; the
      // transcript lands in state and the textarea picks it up when it
      // remounts after the recording settles.
      next =
        current.trim().length > 0 && !current.endsWith(" ")
          ? `${current} ${text}`
          : current + text
    }
    setPrompt(next)
    element?.focus()
    return next
  }

  async function handleTranscript(text: string, action: DictationInsertAction) {
    const value = insertTranscript(text)
    setAnnouncement(
      action === "insert-and-send"
        ? t("assistant.status.transcriptInsertedAndSent")
        : t("assistant.status.transcriptInserted"),
    )
    if (action !== "insert-and-send") return
    const promptText = value.trim()
    if (!promptText) return
    await sendCurrent(promptText)
  }

  // The dictation controller options keep the latest handler without
  // recreating the controller (MediaRecorder, timers, upload).
  const transcriptHandler = useRef(handleTranscript)
  transcriptHandler.current = handleTranscript

  // Client-only by contract: the controller is created after mount and
  // destroyed on unmount.
  useEffect(() => {
    const controller = createDictationController({
      getBars: (container) => voiceWaveBars(container),
      getContainer: () => waveContainer.current,
      maxDurationMs: DICTATION_MAX_DURATION_MS,
      onElapsedMs: (elapsed) => setDictationElapsed(elapsed),
      onError: (error) => setDictationError(error),
      onStatus: (status) => {
        setDictationStatus(status)
        if (status === "idle") setDictationElapsed(0)
      },
      onTranscript: (text, action) =>
        void transcriptHandler.current(text, action),
    })
    dictation.current = controller
    return () => {
      controller.destroy()
      dictation.current = null
      if (copiedTimer.current) clearTimeout(copiedTimer.current)
    }
  }, [])

  // While the voice bar is up the mic button is unmounted and focus would
  // fall back to <body>; the bar itself takes it so Escape reaches the
  // composer's keydown handler (the panel's global Escape only acts on focus
  // inside the panel).
  useEffect(() => {
    if (dictationStatus === "listening") {
      voiceBarRef.current?.focus({ preventScroll: true })
    }
  }, [dictationStatus])

  function startDictation() {
    setDictationError(null)
    dictation.current?.start()
  }

  function stopDictation(action: DictationInsertAction) {
    dictation.current?.stop(action)
  }

  function cancelDictation() {
    if (dictationStatus !== "idle") {
      dictation.current?.cancel()
      setAnnouncement(t("assistant.status.dictationCancelled"))
    }
  }

  // The dictation bar owns Escape while it is active: cancel the recording
  // and keep the panel open (the panel closes on Escape only from the rest
  // of its surface).
  function onDictationKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "Escape" || dictationStatus === "idle") return
    event.preventDefault()
    event.stopPropagation()
    cancelDictation()
  }

  // ---- conversation -------------------------------------------------------

  const mentions = useAssistantContextMentions({
    choices: props.contextChoices,
    initialContext: props.context,
    initialContexts: props.initialContexts,
    prompt,
    textarea: promptElement,
    workspaceId:
      shell.authenticated && !shell.needsWorkspace ? shell.workspace.id : "",
    onPromptChange: setPrompt,
  })
  // Labels of contexts that are not among the current hits: the one the
  // user picked (kept when the hits change) and the ones resolved once on
  // the server (the route's context, a past run's). `null` = not visible.
  const [resolvedContexts, setResolvedContexts] = useState<
    ReadonlyMap<string, AssistantContextChoice | null>
  >(() => new Map())
  const rememberContext = useCallback(
    (value: string, choice: AssistantContextChoice | null) => {
      setResolvedContexts((current) => {
        if (current.get(value) === choice) return current
        const next = new Map(current)
        next.set(value, choice)
        return next
      })
    },
    [],
  )
  const knownContext = (value: string): AssistantContextChoice | undefined =>
    props.contextChoices?.find((choice) => choice.value === value) ??
    resolvedContexts.get(value) ??
    undefined

  const selectedContextType = mentions.contexts[0]?.type ?? "none"
  const selectedLabel = mentions.firstLabel
  const selectedContextsRef = useRef(mentions.contexts)
  selectedContextsRef.current = mentions.contexts

  const status = chat.status()
  const chatError = chat.error()
  const responseText = chat
    .messages()
    .filter((message) => message.role === "assistant")
    .flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "text" ? [part.content] : [],
      ),
    )
    .join("")

  const [restoredRun, setRestoredRun] = useState<AssistantRun | null>(null)
  const restoredSequence = useRef(0)
  const runIdProp = props.runId ?? null
  useEffect(() => {
    // The sequence advances on EVERY change — including to null: a
    // restore still in flight for the previous run must not land after
    // the conversation moved on.
    restoredSequence.current += 1
    const sequence = restoredSequence.current
    // A conversation switch clears the previous live run: the restored
    // run (below) is the single source of what is displayed and
    // reviewed from here on.
    setActiveRun(null)
    setActiveArtifacts({})
    setRestoredRun(null)
    if (runIdProp) {
      void getAgentRunFn({ data: { runId: runIdProp } })
        .then((run) => {
          if (sequence !== restoredSequence.current) return
          setRestoredRun(run)
          void loadDraftArtifacts(run.drafts).then((artifacts) => {
            if (sequence === restoredSequence.current)
              setActiveArtifacts(artifacts)
          })
        })
        .catch(() => {
          if (sequence === restoredSequence.current) setRestoredRun(null)
        })
    }
    return () => {
      // In-flight restores must not resurrect on a remount of the surface.
      restoredSequence.current += 1
    }
  }, [runIdProp])

  /**
   * The run the surface displays AND reviews: the live run of an in-flight
   * send, or the restored run of an opened conversation. The draft card,
   * the refresh and the regenerate all follow this one value, so a
   * reopened conversation shows its drafts again.
   */
  const reviewRun = activeRun ?? restoredRun

  // One server resolve per context whose label is not known yet: the
  // effective context (from the route or a past run) and the reviewed
  // run's context, which the draft card names.
  const reviewContextValue =
    reviewRun?.contextId != null
      ? `${reviewRun.contextType}:${reviewRun.contextId}`
      : null
  const resolveAttempted = useRef(new Set<string>())
  const needsLabel = [props.context, reviewContextValue].filter(
    (value): value is string =>
      value !== null &&
      parseAssistantContext(value) !== null &&
      knownContext(value) === undefined &&
      !resolvedContexts.has(value),
  )
  const needsLabelKey = needsLabel.join("\n")
  useEffect(() => {
    if (!needsLabelKey) return
    for (const value of needsLabelKey.split("\n")) {
      if (resolveAttempted.current.has(value)) continue
      resolveAttempted.current.add(value)
      resolveAssistantContextChoice(value)
        .then((choice) => {
          if (mounted.current) rememberContext(value, choice)
        })
        .catch(() => {
          // No label for now (the chip and the draft card fall back to the
          // type); a failure is not cached, so the next change retries.
          resolveAttempted.current.delete(value)
        })
    }
  }, [needsLabelKey, rememberContext])

  async function refreshActiveRun(runId: string) {
    try {
      const run = await getAgentRunFn({ data: { runId } })
      setActiveArtifacts(await loadDraftArtifacts(run.drafts))
      setActiveRun(run)
    } catch {
      setActiveRun(null)
      setActiveArtifacts({})
    }
  }

  async function sendCurrent(value: string) {
    const text = value.trim()
    if (!text || text.length > 8_000 || chat.status() === "streaming") return
    await sendPrompt({
      contexts: selectedContextsRef.current,
      locale,
      prompt: text,
    })
  }

  async function sendPrompt(input: AssistantChatInput) {
    props.onSend?.(input.contexts)
    setActiveRun(null)
    setActiveArtifacts({})
    // DJA-289: the composer empties as soon as the message is sent, back to
    // its minimum height, so the user can draft the next one while the
    // answer streams.
    mentions.close()
    setPrompt("")
    lastRequestRef.current = { contexts: input.contexts, prompt: input.prompt }
    setCopied(false)
    setTurn((value) => value + 1)
    await chat.send(input)
    if (!mounted.current) return
    // A failed send (the client in error, or the send rejecting — the
    // client's send folds a rejection into the error state) puts the sent
    // text back, so a long message is never lost (PR #90), unless the user
    // already typed a new draft.
    setPrompt(
      composerPromptAfterSend(chat.error(), input.prompt, promptRef.current),
    )
    const runId = chat.runId()
    props.onAfterSend?.(runId, input.contexts)
    if (runId) await refreshActiveRun(runId)
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    await sendCurrent(promptRef.current)
  }

  function regenerate(run: AssistantRun) {
    void sendPrompt({
      contexts: runContexts(run),
      locale,
      prompt: run.prompt,
    })
  }

  function retryLast() {
    const input = lastRequestRef.current
    if (input)
      void sendPrompt({
        contexts: input.contexts,
        locale,
        prompt: input.prompt,
      })
  }

  async function refreshDrafts() {
    const runId = reviewRun?.id
    if (runId) await refreshActiveRun(runId)
  }

  // ---- transcript ----------------------------------------------------------

  const answerText =
    status !== "idle" ? responseText : (restoredRun?.resultText ?? "")
  // The run's steps for the Trace: live from the chat messages, or from the
  // audit events when a saved run is reopened.
  const traceSteps =
    status !== "idle"
      ? stepsFromMessages(chat.messages(), status === "streaming")
      : restoredRun
        ? stepsFromRunEvents(restoredRun.events)
        : []
  const tracePhase =
    status !== "streaming" ? "idle" : responseText ? "writing" : "thinking"

  // ---- per-answer actions --------------------------------------------------

  async function copyAnswer() {
    if (!answerText) return
    try {
      await navigator.clipboard.writeText(answerText)
    } catch {
      return
    }
    setCopied(true)
    setAnnouncement(t("assistant.messages.copied"))
    if (copiedTimer.current) clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => {
      setCopied(false)
      copiedTimer.current = null
    }, 2_000)
  }

  // Focus the composer after the draft text landed in it.
  const focusAfterRender = useRef(false)
  useEffect(() => {
    if (focusAfterRender.current) {
      focusAfterRender.current = false
      promptElement.current?.focus()
    }
  })

  function editLast() {
    const text =
      status !== "idle"
        ? (lastRequestRef.current?.prompt ?? "")
        : (restoredRun?.prompt ?? "")
    if (!text) return
    setPrompt(text)
    focusAfterRender.current = true
  }

  const streaming = status === "streaming"
  const dictationActive = dictationStatus !== "idle"
  const dictationTranscribing = dictationStatus === "transcribing"

  /** The exchange is new (nothing stored to show, nothing live). */
  const isInitial =
    status === "idle" && !restoredRun && !chatError && responseText === ""

  /** The prompt on display: the live request, or the stored run's. */
  const displayPrompt =
    status !== "idle"
      ? (lastRequestRef.current?.prompt ?? "")
      : (restoredRun?.prompt ?? "")

  const restoredAnswer = (() => {
    if (!restoredRun) return ""
    if (restoredRun.status === "running") return ""
    return restoredRun.resultText ?? ""
  })()

  const dictationErrorMessage = (() => {
    const error = dictationError
    if (!error) return ""
    if (typeof error === "object" && "key" in error)
      return translateErrorKey(error.key, t)
    if (error === "permission") return t("assistant.dictation.errorPermission")
    if (error === "empty") return t("assistant.dictation.errorEmpty")
    return t("assistant.dictation.errorUnsupported")
  })()

  const clock = formatDictationClock(
    dictationElapsed,
    DICTATION_MAX_DURATION_MS,
  )

  if (!props.enabled) {
    return (
      <Empty className="border bg-card">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SparklesIcon />
          </EmptyMedia>
          <EmptyTitle>{t("assistant.notConfigured")}</EmptyTitle>
          <EmptyDescription>
            {t("assistant.notConfiguredDescription")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  const showAiBubble = Boolean(
    chatError || streaming || responseText || restoredRun,
  )

  /**
   * The transcript rows' ids: one exchange per surface, keyed by the turn
   * sent from it (live) or by the stored run (restored), so a new prompt is a
   * new scroll anchor and a reopened run opens at its prompt.
   */
  const turnKey =
    status === "idle" && restoredRun ? `run-${restoredRun.id}` : `turn-${turn}`

  const showRetry = Boolean(
    chatError ||
      restoredRun?.status === "failed" ||
      responseText ||
      restoredAnswer,
  )

  // Prompt Input: Enter sends, Shift+Enter breaks the line; an IME
  // composition keeps its own Enter (Safari reports the confirming Enter
  // with `isComposing` false but `keyCode` 229).
  function onPromptKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (mentions.onKeyDown(event)) return
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    )
      return
    event.preventDefault()
    if (streaming) return
    formRef.current?.requestSubmit()
  }

  return (
    <div className={cn("flex min-h-0 flex-col", props.className)}>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {isInitial ? (
          <section
            aria-label={t("assistant.currentRun")}
            className="min-h-0 flex-1 overflow-y-auto"
            data-testid="assistant-current-run"
          >
            <AssistantEmptyState
              contextType={selectedContextType}
              onSuggestion={(text) => {
                setPrompt(text)
                focusAfterRender.current = true
              }}
              userName={userName}
            />
          </section>
        ) : (
          // AI Elements Chat: the prompt is the turn's scroll anchor (it
          // settles near the top), the reply streams in below it, and the
          // view follows the live edge only while the reader is there.
          <MessageScrollerProvider
            autoScroll
            defaultScrollPosition="last-anchor"
          >
            <MessageScroller className="min-h-0 flex-1">
              <MessageScrollerViewport
                aria-label={t("assistant.currentRun")}
                data-testid="assistant-current-run"
              >
                <MessageScrollerContent
                  aria-busy={streaming}
                  className="gap-4 p-3"
                >
                  {displayPrompt ? (
                    <MessageScrollerItem
                      key={`${turnKey}-prompt`}
                      messageId={`${turnKey}-prompt`}
                      scrollAnchor
                    >
                      <Message align="end">
                        <MessageContent className="gap-1">
                          <Bubble
                            align="end"
                            data-testid="assistant-user-bubble"
                            variant="muted"
                          >
                            <BubbleContent className="whitespace-pre-wrap">
                              {displayPrompt}
                            </BubbleContent>
                          </Bubble>
                          {!streaming ? (
                            <MessageFooter>
                              <MessageAction
                                label={t("assistant.messages.edit")}
                                testId="assistant-edit-last"
                                onClick={editLast}
                              >
                                <SquarePenIcon />
                              </MessageAction>
                            </MessageFooter>
                          ) : null}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  ) : null}
                  {showAiBubble ? (
                    <MessageScrollerItem
                      key={`${turnKey}-reply`}
                      messageId={`${turnKey}-reply`}
                    >
                      <Message data-testid="assistant-ai-bubble">
                        <MessageContent className="gap-3">
                          <AssistantTrace
                            phase={tracePhase}
                            steps={traceSteps}
                          />
                          {streaming || chatError || responseText ? (
                            responseText ? (
                              <Markdown
                                className="min-w-0 break-words"
                                source={responseText}
                              />
                            ) : null
                          ) : restoredRun ? (
                            restoredAnswer ? (
                              <Markdown
                                className="min-w-0 break-words"
                                source={restoredAnswer}
                              />
                            ) : chatError === null ? (
                              <p
                                aria-live="polite"
                                className="text-muted-foreground text-xs"
                              >
                                {t(
                                  restoredRun.status === "failed"
                                    ? "assistant.tryAgain"
                                    : "assistant.waitingForResponse",
                                )}
                              </p>
                            ) : null
                          ) : null}
                          {chatError ? (
                            <Bubble
                              className="max-w-full"
                              variant="destructive"
                            >
                              <BubbleContent role="alert">
                                {translateErrorKey(chatError, t)}
                              </BubbleContent>
                            </Bubble>
                          ) : null}
                          {!streaming && (answerText || showRetry) ? (
                            <MessageFooter className="px-0">
                              {answerText ? (
                                <MessageAction
                                  label={
                                    copied
                                      ? t("assistant.messages.copied")
                                      : t("assistant.messages.copy")
                                  }
                                  testId="assistant-copy-answer"
                                  onClick={() => void copyAnswer()}
                                >
                                  {copied ? <CheckIcon /> : <CopyIcon />}
                                </MessageAction>
                              ) : null}
                              {showRetry ? (
                                <MessageAction
                                  label={t("assistant.tryAgain")}
                                  testId="assistant-retry-answer"
                                  onClick={() => {
                                    if (reviewRun && chat.status() === "idle")
                                      regenerate(reviewRun)
                                    else retryLast()
                                  }}
                                >
                                  <RefreshCwIcon />
                                </MessageAction>
                              ) : null}
                            </MessageFooter>
                          ) : null}
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  ) : null}
                  {/* Only runs that proposed something get the review row; a plain
                      answer has nothing to review. The run page still lists
                      "no drafts" for its audit. */}
                  {reviewRun && reviewRun.drafts.length > 0 ? (
                    <MessageScrollerItem
                      key={`${turnKey}-drafts`}
                      messageId={`${turnKey}-drafts`}
                    >
                      <DraftReview
                        contextLabel={
                          // The selected label only names the run's own
                          // context, never a different record.
                          reviewContextValue &&
                          reviewContextValue !== props.context
                            ? knownContext(reviewContextValue)?.label
                            : ((reviewContextValue
                                ? knownContext(reviewContextValue)?.label
                                : undefined) ?? selectedLabel)
                        }
                        currentArtifacts={activeArtifacts}
                        drafts={reviewRun.drafts}
                        onRefresh={refreshDrafts}
                        onRegenerate={() => regenerate(reviewRun)}
                        run={reviewRun}
                        teams={workspaceTeams}
                      />
                    </MessageScrollerItem>
                  ) : null}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton
                aria-label={t("assistant.messages.backToBottom")}
                className="z-10 rounded-full"
                data-testid="assistant-back-to-bottom"
                size="icon"
              >
                <ArrowDownIcon />
              </MessageScrollerButton>
            </MessageScroller>
          </MessageScrollerProvider>
        )}
      </div>

      {/*
        biome-ignore lint/a11y/noStaticElementInteractions: the composer container only listens for Escape (dictation cancel); it has no pointer handlers and is not a control.
      */}
      <div
        className="shrink-0 space-y-2 p-3"
        data-testid="assistant-composer"
        onKeyDown={onDictationKeyDown}
      >
        {dictationError ? (
          <p className="text-destructive text-xs" role="alert">
            {dictationErrorMessage}
          </p>
        ) : null}
        {dictationActive ? (
          <div
            className="flex items-center gap-2 rounded-full border border-border/70 bg-muted/40 px-3 py-2 outline-none"
            data-testid="assistant-voice-bar"
            ref={voiceBarRef}
            tabIndex={-1}
          >
            <MicIcon
              aria-hidden="true"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <AssistantVoiceWave
              onContainer={(element) => {
                waveContainer.current = element
              }}
              processing={dictationTranscribing}
            />
            <span
              className="text-muted-foreground w-16 shrink-0 text-right text-xs tabular-nums"
              data-testid="assistant-voice-clock"
            >
              {clock}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <IconButton
                label={t("assistant.dictation.cancel")}
                data-testid="assistant-voice-cancel"
                side="bottom"
                type="button"
                onClick={cancelDictation}
              >
                <XIcon />
              </IconButton>
              <IconButton
                disabled={dictationTranscribing}
                label={t("assistant.dictation.insert")}
                data-testid="assistant-voice-insert"
                side="bottom"
                type="button"
                onClick={() => stopDictation("insert")}
              >
                <SquareIcon className="*:fill-current" />
              </IconButton>
              <IconButton
                disabled={dictationTranscribing}
                label={t("assistant.dictation.insertAndSend")}
                data-testid="assistant-voice-insert-send"
                side="bottom"
                type="button"
                onClick={() => stopDictation("insert-and-send")}
              >
                <ArrowUpIcon />
              </IconButton>
            </span>
          </div>
        ) : (
          // AI Elements Prompt Input on InputGroup: the auto-growing field,
          // then the mic and the round send/stop button below it.
          <form
            className="relative min-w-0"
            onSubmit={(event) => void submit(event)}
            ref={formRef}
          >
            {mentions.popup}
            <InputGroup>
              {mentions.chips ? (
                <InputGroupAddon align="block-start">
                  {mentions.chips}
                </InputGroupAddon>
              ) : null}
              <InputGroupTextarea
                {...mentions.fieldProps}
                aria-label={t("assistant.promptLabel")}
                className="max-h-34 min-h-12"
                data-testid="assistant-prompt"
                id={promptId}
                maxLength={8_000}
                onBlur={mentions.close}
                onChange={(event) =>
                  mentions.update(
                    event.currentTarget.value,
                    event.currentTarget.selectionStart,
                  )
                }
                onKeyDown={onPromptKeyDown}
                placeholder={t("assistant.promptPlaceholder")}
                ref={promptElement}
                value={prompt}
              />
              <InputGroupAddon align="block-end">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <InputGroupButton
                        aria-label={t("assistant.dictation.mic")}
                        className="text-muted-foreground"
                        data-testid="assistant-dictate"
                        disabled={streaming}
                        size="icon-sm"
                        onClick={startDictation}
                      />
                    }
                  >
                    <MicIcon />
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {t("assistant.dictation.mic")}
                  </TooltipContent>
                </Tooltip>
                <InputGroupButton
                  aria-label={
                    streaming
                      ? t("assistant.stopResponse")
                      : t("assistant.send")
                  }
                  className="ml-auto"
                  data-testid="assistant-send"
                  disabled={
                    !streaming && (!prompt.trim() || prompt.length > 8_000)
                  }
                  size="icon-sm"
                  type={streaming ? "button" : "submit"}
                  variant="default"
                  onClick={() => {
                    if (streaming) chat.stop()
                  }}
                >
                  {streaming ? <CircleStopIcon /> : <ArrowUpIcon />}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            {mentions.limitHint}
          </form>
        )}
        <span
          aria-live="polite"
          className="sr-only"
          data-testid="assistant-status"
        >
          {announcement}
        </span>
      </div>
    </div>
  )
}
