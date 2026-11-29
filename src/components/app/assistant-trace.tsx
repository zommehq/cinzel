import type { UIMessage } from "@tanstack/ai-client"
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockHeader,
  CodeBlockTitle,
} from "@/components/ui/code-block"
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@/components/ui/trace"
import { useI18n } from "@/lib/i18n/context"
import { translateError } from "@/lib/i18n/errors"
import type { getAgentRunFn } from "@/server/fns"
import AlertIcon from "~icons/tabler/alert-triangle"
import CheckIcon from "~icons/tabler/check"
import EyeIcon from "~icons/tabler/eye"
import FilePencilIcon from "~icons/tabler/file-pencil"
import LoaderIcon from "~icons/tabler/loader-2"
import SearchIcon from "~icons/tabler/search"

type Translate = ReturnType<typeof useI18n>["t"]
type AgentRunEvent = Awaited<ReturnType<typeof getAgentRunFn>>["events"][number]

/** One tool call of a run, as the trace shows it. */
export interface TraceStep {
  /** Raw arguments (JSON text) once known. */
  args: string | null
  /** Error key when the call failed. */
  error: string | null
  id: string
  name: string
  /** Raw result (JSON text) once the tool answered. */
  result: string | null
  status: "done" | "error" | "running"
}

/** The assistant's tools by their human label (`assistant.tools.*`). */
export function toolLabel(name: string, t: Translate) {
  if (name === "search_issues") return t("assistant.tools.searchIssues")
  if (name === "get_issue") return t("assistant.tools.getIssue")
  if (name === "list_projects") return t("assistant.tools.listProjects")
  if (name === "get_project") return t("assistant.tools.getProject")
  if (name === "get_artifact") return t("assistant.tools.getArtifact")
  if (name === "propose_artifact") return t("assistant.tools.proposeArtifact")
  if (name === "propose_artifact_update") {
    return t("assistant.tools.proposeArtifactUpdate")
  }
  if (name === "propose_issue") return t("assistant.tools.proposeIssue")
  if (name === "propose_intake") return t("assistant.tools.proposeIntake")
  return t("assistant.tools.unknown")
}

/** Reads (`search_`, `list_`) search, `get_` looks, `propose_` writes a draft. */
function ToolGlyph(props: { name: string }) {
  if (props.name.startsWith("propose_")) return <FilePencilIcon />
  if (props.name.startsWith("get_")) return <EyeIcon />
  return <SearchIcon />
}

function pretty(raw: string | null): string | null {
  if (raw === null || raw === "") return null
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content
  return JSON.stringify(content) ?? ""
}

/**
 * Steps of a live run from the chat messages: every `tool-call` part, joined
 * with its `tool-result` part. `live` marks unanswered calls as running.
 */
export function stepsFromMessages(
  messages: readonly UIMessage[],
  live: boolean,
): TraceStep[] {
  const results = new Map<string, { content: string; error: string | null }>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool-result") {
        results.set(part.toolCallId, {
          content: textOf(part.content),
          error: part.state === "error" ? (part.error ?? "") : null,
        })
      }
    }
  }
  return messages.flatMap((message) =>
    message.parts.flatMap((part): TraceStep[] => {
      if (part.type !== "tool-call") return []
      const result = results.get(part.id)
      const output =
        result?.content ??
        (part.output === undefined ? null : textOf(part.output))
      const failed = part.state === "error" || (result?.error ?? null) !== null
      const answered = output !== null || part.state === "complete"
      return [
        {
          args: part.arguments || null,
          error: failed ? (result?.error ?? "errors.common.unknown") : null,
          id: part.id,
          name: part.name,
          result: output,
          status: failed ? "error" : answered || !live ? "done" : "running",
        },
      ]
    }),
  )
}

/**
 * Steps of a saved run from its audit events: each `tool_call` paired with
 * the next `tool_result` (or `error`) of the same tool.
 */
export function stepsFromRunEvents(
  events: readonly AgentRunEvent[],
): TraceStep[] {
  const steps: TraceStep[] = []
  for (const event of events) {
    if (event.type === "tool_call" && event.name) {
      steps.push({
        args: event.payload,
        error: null,
        id: event.id,
        name: event.name,
        result: null,
        status: "running",
      })
      continue
    }
    if (event.type !== "tool_result" && event.type !== "error") continue
    const open = steps.find(
      (step) => step.status === "running" && step.name === event.name,
    )
    if (!open) continue
    if (event.type === "tool_result") {
      open.result = event.payload
      open.status = "done"
    } else {
      open.error = readErrorKey(event.payload)
      open.status = "error"
    }
  }
  // A saved run is over: a call without an answer did not finish.
  for (const step of steps) if (step.status === "running") step.status = "done"
  return steps
}

function readErrorKey(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload)
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "key" in parsed &&
      typeof parsed.key === "string"
    ) {
      return parsed.key
    }
  } catch {
    // not JSON: fall through
  }
  return "errors.common.unknown"
}

/**
 * The run's steps as the AI Elements **Tool** and **Reasoning** patterns on
 * shadcn Trace. A tool is a plain running line while it works and a
 * collapsible line once it answered (what it did, then its arguments and
 * result in code blocks). The phase in progress (thinking before any step,
 * writing after them) is the Reasoning pattern's streaming line; the model
 * exposes no reasoning text, so the line has nothing to expand.
 */
export function AssistantTrace(props: {
  phase: "idle" | "thinking" | "writing"
  steps: readonly TraceStep[]
}) {
  const { t } = useI18n()
  if (props.steps.length === 0 && props.phase === "idle") return null
  return (
    <Trace aria-live="polite" data-testid="assistant-trace">
      {props.steps.map((step) =>
        step.status === "running" ? (
          <TraceLine
            data-testid="assistant-trace-step"
            key={step.id}
            status="running"
          >
            <TraceIcon>
              <ToolGlyph name={step.name} />
            </TraceIcon>
            <TraceTitle>{toolLabel(step.name, t)}</TraceTitle>
          </TraceLine>
        ) : (
          <TraceCollapsible data-testid="assistant-trace-step" key={step.id}>
            <TraceCollapsibleTrigger>
              <TraceLine status={step.status === "error" ? "error" : undefined}>
                <TraceIcon>
                  <ToolGlyph name={step.name} />
                </TraceIcon>
                <TraceTitle>{toolLabel(step.name, t)}</TraceTitle>
                <TraceIcon>
                  {step.status === "error" ? <AlertIcon /> : <CheckIcon />}
                </TraceIcon>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent className="space-y-1.5">
              <TraceDetail label={t("agentRuns.arguments")} raw={step.args} />
              {step.error ? (
                <CodeBlock role="alert" size="sm" variant="destructive">
                  <CodeBlockContent className="max-h-40" wrap>
                    {translateError(new Error(step.error), t)}
                  </CodeBlockContent>
                </CodeBlock>
              ) : (
                <TraceDetail
                  label={t("agentRuns.toolResult")}
                  raw={step.result}
                />
              )}
            </TraceCollapsibleContent>
          </TraceCollapsible>
        ),
      )}
      {props.phase !== "idle" ? (
        <TraceLine data-testid="assistant-trace-phase" status="running">
          <TraceIcon>
            <LoaderIcon className="motion-safe:animate-spin" />
          </TraceIcon>
          <TraceTitle>
            {t(
              props.phase === "thinking"
                ? "assistant.messages.thinking"
                : "assistant.messages.writing",
            )}
          </TraceTitle>
          {props.steps.length > 0 ? (
            <TraceDescription>
              {t("assistant.messages.stepCount", {
                count: String(props.steps.length),
              })}
            </TraceDescription>
          ) : null}
        </TraceLine>
      ) : null}
    </Trace>
  )
}

/** One labelled payload of a tool call, as the Tool pattern's code block. */
function TraceDetail(props: { label: string; raw: string | null }) {
  const text = pretty(props.raw)
  if (text === null) return null
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{props.label}</CodeBlockTitle>
      </CodeBlockHeader>
      <CodeBlockContent className="max-h-40" wrap>
        {text}
      </CodeBlockContent>
    </CodeBlock>
  )
}
