import type { StreamChunk } from "@tanstack/ai"
import {
  chat,
  EventType,
  maxIterations,
  toServerSentEventsResponse,
} from "@tanstack/ai"
import { and, count, eq, gte } from "drizzle-orm"
import type { AgentContext, AgentContextType } from "@/lib/agent-fields"
import type { WorkspaceActor } from "@/server/commands/actor"
import {
  appendAgentRunEvent,
  finishAgentRun,
  startAgentRun,
} from "@/server/commands/agent-run"
import type { AppDatabase } from "@/server/commands/types"
import { agentRun, team } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { AppError, NotFoundError } from "@/server/errors"
import { loadRunContext } from "./context"
import { parseAgentContexts } from "./contexts"
import { fakeAiFetch } from "./fake-fetch"
import {
  classifyModelFailure,
  type FailedModelAttempt,
  streamWithFallback,
} from "./fallback"
import { buildSystemPrompt } from "./prompt"
import {
  aiSecretKeys,
  CAPACITY_ERROR_KEY,
  createSafeAiLogger,
  createTextAdapter,
  isCapacityError,
  isCapacityErrorPayload,
  redactConfiguredSecrets,
  resolveAiConfig,
  withholdToolArgsSample,
} from "./provider"
import {
  type AiSecretStreamRedactor,
  createAiSecretStreamRedactor,
  redactAiSecrets,
  redactForAudit,
  redactProviderValues,
  sanitizeDiagnosticText,
  sanitizeSseModel,
} from "./redact"
import { resolveSkillsForRun } from "./skill-resolution"
import { createAgentTools } from "./tools"

const HEARTBEAT_INTERVAL_MS = 10_000
const RUN_TIMEOUT_MS = 120_000
const PROVIDER_FAILED_KEY = "errors.ai.providerFailed"

export interface RunAgentChatInput {
  contexts?: AgentContext[]
  contextId?: string | null
  contextType: AgentContextType
  fetchImpl?: typeof fetch
  locale: string
  now?: Date
  prompt: string
  signal?: AbortSignal
}

export interface RunAgentChatDependencies {
  heartbeatIntervalMs?: number
  loadContext?: typeof loadRunContext
  maxRunsPerHour?: number
  now?: () => Date
  timeoutMs?: number
}

function tokenUsage(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  const candidate = Array.isArray(value) ? value[0] : value
  if (!candidate || typeof candidate !== "object") return undefined
  const record = candidate as Record<string, unknown>
  const input = record.inputTokens ?? record.input_tokens ?? record.promptTokens
  const output =
    record.outputTokens ?? record.output_tokens ?? record.completionTokens
  return {
    ...(typeof input === "number" ? { inputTokens: input } : {}),
    ...(typeof output === "number" ? { outputTokens: output } : {}),
  }
}

function runErrorEvent(
  key: string,
  details: { model: string; runId: string; threadId: string },
): StreamChunk {
  return {
    type: EventType.RUN_ERROR,
    code:
      key === CAPACITY_ERROR_KEY
        ? "CAPACITY"
        : key === PROVIDER_FAILED_KEY
          ? "PROVIDER_FAILED"
          : "ABORTED",
    message: key,
    model: details.model,
    runId: details.runId,
    threadId: details.threadId,
  }
}

function textDelta(chunk: StreamChunk) {
  return chunk.type === "TEXT_MESSAGE_CONTENT" && "delta" in chunk
    ? chunk.delta
    : ""
}

function finishedUsage(chunk: StreamChunk) {
  return chunk.type === "RUN_FINISHED" && "usage" in chunk
    ? tokenUsage(chunk.usage)
    : undefined
}

/** Wrap an SSE response with a comment frame if the source is quiet. */
export function withHeartbeat(
  response: Response,
  intervalMs = HEARTBEAT_INTERVAL_MS,
): Response {
  if (!response.body || intervalMs <= 0) return response
  const reader = response.body.getReader()
  const encoder = new TextEncoder()
  const heartbeatBody = new ReadableStream<Uint8Array>({
    async start(controller) {
      let nextRead = reader.read()
      try {
        while (true) {
          let timeoutId: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
            timeoutId = setTimeout(
              () => resolve({ kind: "timeout" }),
              intervalMs,
            )
          })
          const result = await Promise.race([
            nextRead.then((value) => ({ kind: "read" as const, value })),
            timeout,
          ])
          if (timeoutId !== undefined) clearTimeout(timeoutId)
          if (result.kind === "timeout") {
            controller.enqueue(encoder.encode(": ping\n\n"))
            continue
          }
          if (result.value.done) {
            controller.close()
            return
          }
          controller.enqueue(result.value.value)
          nextRead = reader.read()
        }
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return new Response(heartbeatBody, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  })
}

export async function runAgentChat(
  input: {
    actor: WorkspaceActor
    db: AppDatabase
    env: AppEnv
    input: RunAgentChatInput
  },
  dependencies: RunAgentChatDependencies = {},
): Promise<{ response: Response; runId: string }> {
  const config = resolveAiConfig(input.env)
  const secretKeys = aiSecretKeys(input.env)
  if (config.state === "disabled") {
    throw new AppError("errors.ai.notConfigured", "NOT_CONFIGURED", 503)
  }

  const contexts =
    input.input.contexts === undefined
      ? undefined
      : parseAgentContexts(input.input.contexts)
  const runContextInput = {
    contextId:
      contexts === undefined
        ? (input.input.contextId ?? null)
        : (contexts[0]?.id ?? null),
    contextType:
      contexts === undefined
        ? input.input.contextType
        : (contexts[0]?.type ?? "none"),
    contexts,
  }
  const skills = await resolveSkillsForRun(
    input.db,
    input.actor,
    runContextInput,
  )
  const run = await startAgentRun(input.db, input.actor, {
    ...runContextInput,
    ...(dependencies.maxRunsPerHour !== undefined
      ? { maxRunsPerHour: dependencies.maxRunsPerHour }
      : {}),
    model: config.model,
    now: input.input.now,
    prompt: input.input.prompt,
    provider: config.state,
    skillVersionIds: skills.map((skill) => skill.versionId),
  })
  const now = dependencies.now ?? (() => new Date())
  const contextPairIsInvalid =
    runContextInput.contextType === "none"
      ? runContextInput.contextId != null
      : !runContextInput.contextId
  if (contextPairIsInvalid) {
    await finishAgentRun(input.db, run.id, {
      errorKey: "errors.agentRun.contextNotFound",
      now: now(),
      status: "failed",
    })
    throw new NotFoundError("errors.agentRun.contextNotFound")
  }

  const responseController = new AbortController()
  const providerController = new AbortController()
  const abortProvider = () =>
    providerController.abort(responseController.signal.reason)
  const abortResponse = () =>
    responseController.abort(input.input.signal?.reason)
  responseController.signal.addEventListener("abort", abortProvider, {
    once: true,
  })
  if (input.input.signal?.aborted) abortResponse()
  else
    input.input.signal?.addEventListener("abort", abortResponse, { once: true })

  let timedOut = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let resultText = ""
  let activeModel = config.model
  const gatewayModels = config.state === "remote" ? config.models : undefined
  let gatewayFailure: FailedModelAttempt | undefined
  let legacyAttempted = false
  let legacyStatus: number | undefined
  let legacyTransportError: unknown

  function errorKeyFor(error: unknown) {
    return isCapacityError(error) ||
      (gatewayModels &&
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        isCapacityErrorPayload(error.message))
      ? CAPACITY_ERROR_KEY
      : PROVIDER_FAILED_KEY
  }

  async function failRun(error?: unknown) {
    const key = errorKeyFor(error)
    const providerMessage =
      typeof error === "object" && error !== null
        ? String((error as { message?: unknown }).message ?? "")
        : error
          ? String(error)
          : undefined
    if (providerMessage) {
      // `redactForAudit` catches the sk-/Bearer shapes; the exact configured
      // key value is stripped on top so an opaque gateway key echoed in a
      // 401 body never reaches the log in either form.
      const redacted = redactForAudit(providerMessage)
      const safeMessage =
        typeof redacted === "string"
          ? redactConfiguredSecrets(redacted, input.env)
          : undefined
      // A thrown tool-argument parse failure embeds the provider's raw
      // sample in the message: the log keeps the identified failure and
      // withholds the sample.
      if (safeMessage)
        console.error(
          sanitizeDiagnosticText(withholdToolArgsSample(safeMessage)),
        )
    }
    const attempt =
      gatewayFailure ??
      (legacyAttempted
        ? {
            model: config.model,
            category: classifyModelFailure(
              error,
              legacyStatus,
              legacyTransportError,
            ),
            status: legacyStatus,
          }
        : undefined)
    await appendAgentRunEvent(input.db, run.id, {
      keys: secretKeys,
      now: now(),
      payload: {
        key,
        ...(attempt && {
          model: redactConfiguredSecrets(attempt.model, input.env),
          category: timedOut ? "timeout" : attempt.category,
          status: attempt.status,
        }),
      },
      type: "error",
    })
    await finishAgentRun(input.db, run.id, {
      errorKey: key,
      keys: secretKeys,
      now: now(),
      resultText,
      status: "failed",
    })
  }

  function removeAbortListeners() {
    input.input.signal?.removeEventListener("abort", abortResponse)
    responseController.signal.removeEventListener("abort", abortProvider)
  }

  let context: Awaited<ReturnType<typeof loadRunContext>>
  try {
    context = await (dependencies.loadContext ?? loadRunContext)(
      input.db,
      input.actor,
      runContextInput,
      input.env,
    )
  } catch (error) {
    if (
      error instanceof AppError &&
      (error.status === 404 ||
        (contexts !== undefined && error.key === "errors.issue.deleted"))
    ) {
      const refusal =
        error.status === 404
          ? new NotFoundError("errors.agentRun.contextNotFound")
          : error
      removeAbortListeners()
      await finishAgentRun(input.db, run.id, {
        errorKey: refusal.key,
        now: now(),
        status: "failed",
      })
      throw refusal
    }
    await failRun(error)
    removeAbortListeners()
    throw error
  }
  async function openStream() {
    const teams = await input.db
      .select({ id: team.id, key: team.key, name: team.name })
      .from(team)
      .where(eq(team.workspaceId, input.actor.workspaceId))
      .orderBy(team.key)

    const systemPrompt = buildSystemPrompt({
      context,
      locale: input.input.locale,
      skills,
      teams,
    })
    const tools = createAgentTools({
      actor: input.actor,
      db: input.db,
      env: input.env,
      run,
    })
    // `maxRetries: 0` on the adapter client and a no-op SDK logger keep the
    // provider's own diagnostics out of the console; TanStack's fatal log
    // still arrives, through this sanitizer, with the configured key values
    // removed (a 401 body can echo the Authorization header back).
    const safeLogger = createSafeAiLogger(input.env)
    function open(
      model: string,
      abortController: AbortController,
      fetchImpl?: typeof fetch,
    ) {
      const adapter = createTextAdapter(
        { ...config, model },
        {
          fetchImpl,
          sessionId: run.id,
        },
      )
      return chat({
        abortController,
        adapter,
        agentLoopStrategy: maxIterations(6),
        debug: {
          agentLoop: false,
          config: false,
          errors: true,
          logger: safeLogger,
          middleware: false,
          output: false,
          provider: false,
          request: false,
          sandbox: false,
          tools: false,
        },
        messages: [{ role: "user", content: input.input.prompt }],
        systemPrompts: [systemPrompt],
        tools,
      })
    }

    if (gatewayModels) {
      return streamWithFallback(gatewayModels, {
        baseURL: config.baseURL,
        deadline:
          performance.now() + (dependencies.timeoutMs ?? RUN_TIMEOUT_MS),
        fetchImpl: input.input.fetchImpl,
        open,
        signal: providerController.signal,
        onModel: async (model) => {
          if (model !== config.model) {
            await input.db
              .update(agentRun)
              .set({ model })
              .where(eq(agentRun.id, run.id))
          }
          activeModel = model
        },
        onAttemptFailure: (attempt) => {
          gatewayFailure = attempt
        },
        onFallback: async (model, category, status) => {
          try {
            await appendAgentRunEvent(input.db, run.id, {
              keys: secretKeys,
              now: now(),
              payload: {
                model: redactConfiguredSecrets(model, input.env),
                category,
                status,
              },
              type: "model_fallback",
            })
          } catch (error) {
            // A write may have reached the database. Keep the turn moving
            // without retrying the insert or logging a raw database error.
            const cause =
              error instanceof Error && error.cause instanceof Error
                ? error.cause
                : error
            safeLogger.error("Could not record AI model fallback", {
              cause: cause instanceof Error ? cause.message : String(cause),
            })
          }
        },
      })
    }
    const fetchProvider =
      input.input.fetchImpl ??
      (config.state === "fake" ? fakeAiFetch : globalThis.fetch)
    return open(config.model, providerController, async (request, init) => {
      legacyAttempted = true
      legacyStatus = undefined
      legacyTransportError = undefined
      try {
        const response = await fetchProvider(request, init)
        if (!response.ok) legacyStatus = response.status
        return response
      } catch (error) {
        legacyTransportError = error
        throw error
      }
    })
  }

  // Anything between the reservation and the stream (team query, adapter,
  // prompt) must close the run instead of leaving it running.
  let stream: Awaited<ReturnType<typeof openStream>>
  try {
    stream = await openStream()
  } catch (error) {
    await failRun(error)
    removeAbortListeners()
    throw error
  }
  timeoutId = setTimeout(() => {
    timedOut = true
    providerController.abort(new Error("AI run timed out"))
  }, dependencies.timeoutMs ?? RUN_TIMEOUT_MS)
  const threadId = run.id
  let usage: { inputTokens?: number; outputTokens?: number } | undefined

  async function cancelRun() {
    await finishAgentRun(input.db, run.id, {
      now: now(),
      status: "cancelled",
    })
  }

  async function* trackedStream(): AsyncGenerator<StreamChunk> {
    let finalized = false
    let failedErrorKey: string | undefined
    const textRedactor = createAiSecretStreamRedactor(secretKeys)
    let lastTextMessageId: string | undefined
    const model = (value: string) => sanitizeSseModel(value, secretKeys)
    // Events that arrive while the redactor still holds a key-safe tail are
    // held, not emitted: an event may not release a prefix of a key without
    // redaction. The text redactor state is kept pending until the next text
    // delta resolves it (or the end of the stream confirms there was no key),
    // and the held events go out after the text is resolved, keeping the
    // visible answer's order.
    const buffered: StreamChunk[] = []
    const emitBuffered = function* (): Generator<StreamChunk> {
      while (buffered.length > 0) yield buffered.shift() as StreamChunk
    }
    // Tool-argument fragments carry the provider's arguments, so they get the
    // same retention as the visible text (key-prefix hold-back + tail buffer),
    // held per toolCallId. The state of a call lives for the whole stream: no
    // event zeroes it — a new TOOL_CALL_START of another call never ends the
    // state of an in-flight call, and a TOOL_CALL_END followed by a continuation
    // with the same id does not restart it with an empty state. At a boundary
    // event the tail's safe part goes out redacted (the key-prefix part is
    // kept in the id's state, so a continuation that completes the key resolves
    // it); only the end of the stream releases everything that is still
    // retained, with every key prefix replaced by `[redacted]`. The client
    // concatenates only the safe parts and the redacted tails, so it never
    // sees the key.
    const argsRedactors = new Map<string, AiSecretStreamRedactor>()
    const argsRedactorFor = (id: string): AiSecretStreamRedactor => {
      let redactor = argsRedactors.get(id)
      if (!redactor) {
        redactor = createAiSecretStreamRedactor(secretKeys)
        argsRedactors.set(id, redactor)
      }
      return redactor
    }
    const toolCallIdOf = (chunk: StreamChunk): string =>
      typeof (chunk as { toolCallId?: unknown }).toolCallId === "string"
        ? (chunk as { toolCallId: string }).toolCallId
        : "<unknown>"
    const argsTailEvent = (
      redactor: AiSecretStreamRedactor,
      id: string,
      tail: string,
    ): StreamChunk | undefined => {
      if (!tail) return undefined
      return {
        delta: tail,
        toolCallId: id,
        type: EventType.TOOL_CALL_ARGS,
      } as StreamChunk
    }
    const flushArgsTail = (id: string): StreamChunk | undefined => {
      const redactor = argsRedactors.get(id)
      if (!redactor) return undefined
      return argsTailEvent(redactor, id, redactor.flush())
    }
    const flushAllArgsTails = (): StreamChunk[] => {
      const tails: StreamChunk[] = []
      for (const id of [...argsRedactors.keys()]) {
        const tail = flushArgsTail(id)
        if (tail) tails.push(tail)
      }
      return tails
    }
    const flushArgsBoundaryTail = (id: string): StreamChunk | undefined => {
      const redactor = argsRedactors.get(id)
      if (!redactor) return undefined
      return argsTailEvent(redactor, id, redactor.flushForBoundary())
    }
    // Reasoning messages get the same retention as the tool arguments: a
    // key split across reasoning deltas must never reach the client, and the
    // client concatenates the deltas of a reasoning message in arrival order.
    // The state of a message lives for the whole stream — the same rule as
    // the tool-argument retention: a boundary event emits the safe part of
    // the tail and keeps the key-prefix part, the end of the stream releases
    // everything still retained, with every key prefix replaced by
    // `[redacted]`.
    const reasoningRedactors = new Map<string, AiSecretStreamRedactor>()
    const reasoningRedactorFor = (id: string): AiSecretStreamRedactor => {
      let redactor = reasoningRedactors.get(id)
      if (!redactor) {
        redactor = createAiSecretStreamRedactor(secretKeys)
        reasoningRedactors.set(id, redactor)
      }
      return redactor
    }
    const reasoningMessageIdOf = (chunk: StreamChunk): string =>
      typeof (chunk as { messageId?: unknown }).messageId === "string"
        ? (chunk as { messageId: string }).messageId
        : "<unknown>"
    const reasoningTailEvent = (
      redactor: AiSecretStreamRedactor,
      id: string,
      tail: string,
    ): StreamChunk | undefined => {
      if (!tail) return undefined
      return {
        delta: tail,
        messageId: id,
        type: EventType.REASONING_MESSAGE_CONTENT,
      } as StreamChunk
    }
    const flushReasoningTail = (id: string): StreamChunk | undefined => {
      const redactor = reasoningRedactors.get(id)
      if (!redactor) return undefined
      return reasoningTailEvent(redactor, id, redactor.flush())
    }
    const flushAllReasoningTails = (): StreamChunk[] => {
      const tails: StreamChunk[] = []
      for (const id of [...reasoningRedactors.keys()]) {
        const tail = flushReasoningTail(id)
        if (tail) tails.push(tail)
      }
      return tails
    }
    const flushReasoningBoundaryTail = (
      id: string,
    ): StreamChunk | undefined => {
      const redactor = reasoningRedactors.get(id)
      if (!redactor) return undefined
      return reasoningTailEvent(redactor, id, redactor.flushForBoundary())
    }
    const sanitizeChunk = (chunk: StreamChunk): StreamChunk => {
      const next: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(
        chunk as Record<string, unknown>,
      )) {
        // The text, tool-argument and reasoning deltas are redacted by the
        // stream redactors (below); every
        // other provider-controlled field is redacted here, recursively.
        if (key === "delta") {
          next[key] = value
          continue
        }
        if (key === "model") {
          next[key] = typeof value === "string" ? model(value) : value
          continue
        }
        next[key] = redactProviderValues(value, secretKeys)
      }
      const metadata = next.metadata
      if (
        metadata &&
        typeof metadata === "object" &&
        !Array.isArray(metadata)
      ) {
        const record = metadata as Record<string, unknown>
        const tanstack = record.tanstack
        if (
          tanstack &&
          typeof tanstack === "object" &&
          !Array.isArray(tanstack)
        ) {
          const tanstackModel = (tanstack as { model?: unknown }).model
          if (typeof tanstackModel === "string") {
            next.metadata = {
              ...record,
              tanstack: { ...tanstack, model: model(tanstackModel) },
            }
          }
        }
      }
      return next as StreamChunk
    }
    // The retained text tail resolves once, into a pending event, before
    // anything persists the run. `resultText` is built from exactly what the
    // client sees — the safe parts `push` emitted plus this resolved tail —
    // so the SSE answer and the stored transcript cannot diverge. A clean
    // end releases a trailing run shorter than a sensitive key prefix as the
    // ordinary text it is; every other release (a provider error, an abort,
    // a timeout) keeps the conservative flush that masks every key-prefix
    // run, and resolves before the run is persisted so the stored text
    // carries the same masked tail the client received.
    let resolvedTextTail: StreamChunk | undefined
    const resolveTextTail = (mode: "clean-end" | "conservative"): void => {
      if (resolvedTextTail !== undefined || !textRedactor.hasPending()) return
      const tail =
        mode === "clean-end"
          ? textRedactor.flushAtCleanEnd()
          : textRedactor.flush()
      if (!tail) return
      resultText += tail
      if (lastTextMessageId !== undefined) {
        resolvedTextTail = {
          delta: tail,
          messageId: lastTextMessageId,
          type: EventType.TEXT_MESSAGE_CONTENT,
        } as StreamChunk
      }
    }
    const yieldResolved = async function* (): AsyncGenerator<StreamChunk> {
      if (resolvedTextTail) yield resolvedTextTail
      for (const argsTail of flushAllArgsTails()) yield argsTail
      for (const reasoningTail of flushAllReasoningTails()) yield reasoningTail
      yield* emitBuffered()
    }
    const yieldTailThen = async function* (
      runError: StreamChunk,
    ): AsyncGenerator<StreamChunk> {
      yield* yieldResolved()
      yield runError
    }
    try {
      for await (const chunk of stream) {
        if (chunk.type === EventType.RUN_ERROR) {
          // The run persists its text below: resolve the retained tail first,
          // conservatively, so the stored text is the masked text the client
          // is about to receive.
          resolveTextTail("conservative")
          if (timedOut) {
            await failRun()
          } else if (responseController.signal.aborted) {
            await cancelRun()
            finalized = true
            yield* yieldTailThen(
              runErrorEvent("errors.common.unknown", {
                model: model(activeModel),
                runId: run.id,
                threadId,
              }),
            )
            return
          } else {
            const providerError = {
              code: "code" in chunk ? chunk.code : undefined,
              message: "message" in chunk ? chunk.message : undefined,
            }
            // The adapter keeps only the message and the code of the provider
            // error on the chunk; the gateway capacity signal survives there
            // as `code: llm_capacity` (503 before admission) or inside the
            // message (an error event inside the SSE stream).
            const failedKey =
              isCapacityErrorPayload(
                providerError.message,
                providerError.code,
              ) || isCapacityError(providerError)
                ? CAPACITY_ERROR_KEY
                : PROVIDER_FAILED_KEY
            await failRun(providerError)
            failedErrorKey = failedKey
          }
          finalized = true
          yield* yieldTailThen(
            runErrorEvent(failedErrorKey ?? PROVIDER_FAILED_KEY, {
              model: model(activeModel),
              runId: run.id,
              threadId,
            }),
          )
          return
        }
        const delta = textDelta(chunk)
        if (delta) {
          lastTextMessageId =
            (chunk as { messageId?: string }).messageId ?? lastTextMessageId
        }
        usage = finishedUsage(chunk) ?? usage
        if (delta) {
          const sanitized = sanitizeChunk(chunk)
          // The text delta is redacted by the stream redactor: the tail is
          // held back and only released once the key is resolved. The stored
          // transcript follows the emission, never the raw provider delta,
          // so what the client sees is what the run keeps.
          const emitted = textRedactor.push(delta)
          resultText += emitted
          ;(sanitized as { delta?: string }).delta = emitted
          yield sanitized
          // Events held while the text was pending go out now, after the
          // retained text is resolved, so the visible answer keeps its order.
          yield* emitBuffered()
          continue
        }
        const sanitized = sanitizeChunk(chunk)
        // Tool-argument deltas and reasoning fragments never join the visible
        // answer; they get the same per-message retention as the visible
        // text. Any other delta-bearing chunk (reasoning shorthand, reasoning
        // encrypted value, ...) gets exact keys stripped per chunk.
        const rawDelta = (sanitized as { delta?: unknown }).delta
        if (
          (chunk.type === EventType.TOOL_CALL_ARGS ||
            chunk.type === EventType.REASONING_MESSAGE_CONTENT ||
            chunk.type === EventType.REASONING_MESSAGE_CHUNK) &&
          typeof rawDelta === "string" &&
          rawDelta.length > 0
        ) {
          ;(sanitized as { delta?: string }).delta =
            chunk.type === EventType.TOOL_CALL_ARGS
              ? argsRedactorFor(toolCallIdOf(sanitized)).push(rawDelta)
              : reasoningRedactorFor(reasoningMessageIdOf(sanitized)).push(
                  rawDelta,
                )
        } else if (typeof rawDelta === "string" && rawDelta.length > 0) {
          ;(sanitized as { delta?: string }).delta = redactAiSecrets(
            rawDelta,
            secretKeys,
          )
        }
        // An event that ends a call (TOOL_CALL_END ends its call) or a message
        // (REASONING_MESSAGE_END / REASONING_END close that message) releases
        // the retained tail's safe part redacted before the event goes out; the
        // key-prefix part of the tail stays in that id's state and is released
        // — with every key prefix replaced by `[redacted]` — only at the end of
        // the stream. A new TOOL_CALL_START or a REASONING_START /
        // REASONING_MESSAGE_START of another call or message never ends the
        // state of any in-flight one, so no tail is flushed for it. The events
        // are held inside the same buffering as the event, so they never
        // overtake the text tail.
        const tails: StreamChunk[] = []
        if (chunk.type === EventType.TOOL_CALL_END) {
          const tail = flushArgsBoundaryTail(toolCallIdOf(sanitized))
          if (tail) tails.push(tail)
        }
        if (
          chunk.type === EventType.REASONING_MESSAGE_END ||
          chunk.type === EventType.REASONING_END
        ) {
          const tail = flushReasoningBoundaryTail(
            reasoningMessageIdOf(sanitized),
          )
          if (tail) tails.push(tail)
        }
        if (textRedactor.hasPending()) {
          buffered.push(...tails)
          buffered.push(sanitized)
          continue
        }
        for (const tail of tails) yield tail
        yield sanitized
      }
      // The end of the stream resolves the retained text: a clean end
      // releases an ordinary short key-prefix run as text, any other end
      // masks every run; the held events go out after it. The run persists
      // first so the stored transcript already contains the resolved tail.
      resolveTextTail(
        timedOut || responseController.signal.aborted
          ? "conservative"
          : "clean-end",
      )
      if (timedOut) {
        await failRun()
        finalized = true
        yield* yieldResolved()
        yield runErrorEvent(PROVIDER_FAILED_KEY, {
          model: model(gatewayFailure?.model ?? activeModel),
          runId: run.id,
          threadId,
        })
      } else if (responseController.signal.aborted) {
        await cancelRun()
        finalized = true
        yield* yieldResolved()
      } else {
        if (resultText) {
          await appendAgentRunEvent(input.db, run.id, {
            keys: secretKeys,
            now: now(),
            payload: { text: resultText },
            type: "text",
          })
        }
        await finishAgentRun(input.db, run.id, {
          keys: secretKeys,
          now: now(),
          resultText,
          status: "completed",
          usage,
        })
        yield* yieldResolved()
      }
      finalized = true
    } catch (error) {
      // Resolve the retained tail conservatively before anything persists:
      // the stored text and the text the client receives are the same text.
      resolveTextTail("conservative")
      if (timedOut) {
        await failRun()
        finalized = true
        yield* yieldTailThen(
          runErrorEvent(PROVIDER_FAILED_KEY, {
            model: model(gatewayFailure?.model ?? activeModel),
            runId: run.id,
            threadId,
          }),
        )
      } else if (responseController.signal.aborted) {
        await cancelRun()
        finalized = true
        yield* yieldTailThen(
          runErrorEvent("errors.common.unknown", {
            model: model(activeModel),
            runId: run.id,
            threadId,
          }),
        )
      } else {
        const failedKey = errorKeyFor(error)
        await failRun(error)
        finalized = true
        yield* yieldTailThen(
          runErrorEvent(failedKey, {
            model: model(gatewayFailure?.model ?? activeModel),
            runId: run.id,
            threadId,
          }),
        )
      }
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      removeAbortListeners()
      if (!finalized && responseController.signal.aborted) {
        resolveTextTail("conservative")
        if (timedOut) await failRun()
        else await cancelRun()
      }
    }
  }

  const rawResponse = toServerSentEventsResponse(trackedStream(), {
    abortController: responseController,
  })
  const headers = new Headers(rawResponse.headers)
  headers.set("x-agent-run-id", run.id)
  const response = new Response(rawResponse.body, {
    headers,
    status: rawResponse.status,
    statusText: rawResponse.statusText,
  })
  return {
    response: withHeartbeat(
      response,
      dependencies.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
    ),
    runId: run.id,
  }
}

export async function countRecentAgentRuns(
  db: AppDatabase,
  actor: WorkspaceActor,
  now = new Date(),
) {
  const [row] = await db
    .select({ value: count() })
    .from(agentRun)
    .where(
      and(
        eq(agentRun.actorUserId, actor.userId),
        gte(agentRun.startedAt, new Date(now.getTime() - 60 * 60 * 1000)),
      ),
    )
  return row?.value ?? 0
}
