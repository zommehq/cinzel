import {
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import {
  resolveAssistantContextChoice,
  searchAssistantContextChoices,
} from "@/components/app/assistant-context-choices"
import { contextIcon } from "@/components/app/assistant-context-icon"
import {
  type AssistantContextChoice,
  parseAssistantContext,
} from "@/components/app/assistant-panel-state"
import { IconButton } from "@/components/app/icon-button"
import type { AssistantContext } from "@/lib/ai/chat-client"
import { useI18n } from "@/lib/i18n/context"
import { cn } from "@/lib/utils"
import XIcon from "~icons/tabler/x"

interface MentionRange {
  end: number
  query: string
  start: number
}

interface ContextMentionsInput {
  choices?: readonly AssistantContextChoice[]
  initialContext: string
  initialContexts?: readonly AssistantContext[]
  prompt: string
  workspaceId: string
  textarea: RefObject<HTMLTextAreaElement | null>
  onPromptChange: (text: string) => void
}

/** Record mentions belong to the request; they never use member mention markup. */
export function useAssistantContextMentions(input: ContextMentionsInput) {
  const { t } = useI18n()
  const listId = useId()
  const initialValuesKey =
    input.initialContexts?.map(({ id, type }) => `${type}:${id}`).join("\n") ??
    input.initialContext
  const [values, setValues] = useState<string[]>(() =>
    initialValuesKey
      .split("\n")
      .filter((value) => parseAssistantContext(value) !== null),
  )
  const [labels, setLabels] = useState<Map<string, AssistantContextChoice>>(
    () => new Map(),
  )
  const [range, setRange] = useState<MentionRange | null>(null)
  const [hits, setHits] = useState<AssistantContextChoice[]>([])
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [active, setActive] = useState(0)
  const sequence = useRef(0)
  const workspaceId = input.workspaceId
  const previousWorkspace = useRef(workspaceId)
  useLayoutEffect(() => {
    const sameWorkspace = previousWorkspace.current === workspaceId
    setValues(
      sameWorkspace
        ? initialValuesKey
            .split("\n")
            .filter((value) => parseAssistantContext(value) !== null)
        : [],
    )
    previousWorkspace.current = workspaceId
    setRange(null)
    if (!sameWorkspace) setLabels(new Map())
  }, [initialValuesKey, workspaceId])
  const query = range?.query ?? null
  useEffect(() => {
    const request = ++sequence.current
    if (query === null) {
      setHits([])
      setBusy(false)
      return
    }
    setBusy(true)
    setFailed(false)
    const timer = setTimeout(
      () => {
        void searchAssistantContextChoices(query.trim())
          .then((choices) => {
            if (sequence.current !== request) return
            setHits(choices)
            setActive(0)
          })
          .catch(() => {
            if (sequence.current !== request) return
            setHits([])
            setFailed(true)
          })
          .finally(() => {
            if (sequence.current === request) setBusy(false)
          })
      },
      query ? 200 : 0,
    )
    return () => {
      clearTimeout(timer)
      sequence.current += 1
    }
  }, [query])
  const known = (value: string) =>
    input.choices?.find((choice) => choice.value === value) ??
    labels.get(value) ??
    hits.find((choice) => choice.value === value)
  const unresolved = values.filter((value) => !known(value)).join("\n")
  useEffect(() => {
    let cancelled = false
    if (unresolved)
      for (const value of unresolved.split("\n")) {
        void resolveAssistantContextChoice(value)
          .then((choice) => {
            if (!cancelled && choice)
              setLabels((previous) => new Map(previous).set(value, choice))
          })
          .catch(() => {})
      }
    return () => {
      cancelled = true
    }
  }, [unresolved])
  const contexts: AssistantContext[] = values.flatMap((value) => {
    const parsed = parseAssistantContext(value)
    return parsed ? [parsed] : []
  })
  const visible = hits.filter((hit) => !values.includes(hit.value))
  function close() {
    sequence.current += 1
    setRange(null)
  }
  function update(text: string, caret: number) {
    input.onPromptChange(text)
    const match = /(?:^|\s)@([^\n@]*)$/.exec(text.slice(0, caret))
    if (!match || values.length >= 5) {
      close()
      return
    }
    const next = {
      end: caret,
      query: match[1],
      start: caret - match[1].length - 1,
    }
    if (next.query !== query) {
      sequence.current += 1
      setBusy(true)
      setActive(0)
    }
    setRange(next)
  }
  function select(choice: AssistantContextChoice) {
    if (!range || busy || values.length >= 5 || values.includes(choice.value))
      return
    setLabels((previous) => new Map(previous).set(choice.value, choice))
    setValues((previous) =>
      previous.length >= 5 || previous.includes(choice.value)
        ? previous
        : [...previous, choice.value],
    )
    input.onPromptChange(
      input.prompt.slice(0, range.start) + input.prompt.slice(range.end),
    )
    const caret = range.start
    close()
    requestAnimationFrame(() => {
      input.textarea.current?.focus()
      input.textarea.current?.setSelectionRange(caret, caret)
    })
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
      return false
    if (
      range &&
      ["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(event.key)
    ) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === "Escape") close()
      else if (event.key === "Enter") {
        const hit = visible[active]
        if (hit) select(hit)
      } else if (!busy && visible.length)
        setActive(
          (index) =>
            (index + (event.key === "ArrowDown" ? 1 : -1) + visible.length) %
            visible.length,
        )
      return true
    }
    if (
      event.key === "Backspace" &&
      !input.prompt &&
      event.currentTarget.selectionStart === 0 &&
      values.length
    ) {
      event.preventDefault()
      setValues((previous) => previous.slice(0, -1))
      return true
    }
    return false
  }
  const chips = values.length ? (
    <div
      className="flex w-full min-w-0 flex-wrap gap-1"
      data-testid="assistant-context-chips"
    >
      {values.map((value) => {
        const parsed = parseAssistantContext(value)
        if (!parsed) return null
        const label =
          known(value)?.label ?? t(`assistant.context.${parsed.type}`)
        return (
          <span
            className="flex h-6 max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-muted px-2 text-xs"
            data-testid="assistant-context-chip"
            key={value}
            title={label}
          >
            {contextIcon(parsed.type)}
            <span className="min-w-0 truncate">{label}</span>
            <IconButton
              label={t("assistant.context.remove", { name: label })}
              size="icon-xs"
              type="button"
              onClick={() =>
                setValues((previous) =>
                  previous.filter((item) => item !== value),
                )
              }
            >
              <XIcon />
            </IconButton>
          </span>
        )
      })}
    </div>
  ) : null
  const popup = range ? (
    <div
      className="absolute inset-x-0 bottom-full z-50 mb-2 max-h-60 overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
      data-testid="assistant-context-popup"
    >
      <div
        aria-busy={busy}
        aria-label={t("assistant.context.label")}
        id={listId}
        role="listbox"
      >
        {visible.map((choice, index) => (
          <button
            aria-disabled={busy}
            aria-selected={index === active}
            className={cn(
              "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs/relaxed outline-none focus-visible:ring-2 focus-visible:ring-ring",
              index === active && "bg-accent text-accent-foreground",
              busy && "opacity-50",
            )}
            id={`${listId}-${index}`}
            key={choice.value}
            role="option"
            tabIndex={-1}
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => select(choice)}
          >
            {contextIcon(choice.type)}
            <span className="min-w-0 truncate">{choice.label}</span>
          </button>
        ))}
      </div>
      {busy || failed || visible.length === 0 ? (
        <p
          className="px-2 py-1 text-muted-foreground text-xs"
          role={failed ? "alert" : "status"}
        >
          {t(
            busy
              ? "assistant.context.searching"
              : failed
                ? "assistant.context.searchFailed"
                : "assistant.context.empty",
          )}
        </p>
      ) : null}
    </div>
  ) : null
  return {
    chips,
    close,
    contexts,
    popup,
    update,
    onKeyDown,
    firstLabel: values[0] ? known(values[0])?.label : undefined,
    limitHint:
      values.length >= 5 ? (
        <>
          <span
            className="text-muted-foreground text-xs"
            data-testid="assistant-context-limit"
          >
            {t("assistant.context.limit")}
          </span>
          <span aria-live="polite" className="sr-only">
            {t("assistant.context.limit")}
          </span>
        </>
      ) : null,
    fieldProps: {
      "aria-activedescendant":
        range && !busy && visible[active] ? `${listId}-${active}` : undefined,
      "aria-autocomplete": "list" as const,
      "aria-controls": range ? listId : undefined,
      "aria-haspopup": "listbox" as const,
    },
  }
}
