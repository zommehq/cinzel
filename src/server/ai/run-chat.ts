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
} from "./provider"
import {
  createAiSecretStreamRedactor,
  redactAiSecrets,
  redactForAudit,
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
      if (safeMessage) console.error(sanitizeDiagnosticText(safeMessage))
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
    const sanitizeMetadataModel = (metadata: unknown): unknown => {
      if (
        !metadata ||
        typeof metadata !== "object" ||
        Array.isArray(metadata)
      ) {
        return metadata
      }
      const record = metadata as Record<string, unknown>
      const tanstack = record.tanstack
      if (
        !tanstack ||
        typeof tanstack !== "object" ||
        Array.isArray(tanstack)
      ) {
        return metadata
      }
      const tanstackModel = (tanstack as { model?: unknown }).model
      if (typeof tanstackModel !== "string") return metadata
      return {
        ...record,
        tanstack: { ...tanstack, model: model(tanstackModel) },
      }
    }
    const tailEvent = (): StreamChunk | undefined => {
      const tail = textRedactor.flush()
      if (!tail || lastTextMessageId === undefined) return undefined
      return {
        delta: tail,
        messageId: lastTextMessageId,
        type: EventType.TEXT_MESSAGE_CONTENT,
      } as StreamChunk
    }
    const yieldTailThen = async function* (
      runError: StreamChunk,
    ): AsyncGenerator<StreamChunk> {
      const tail = tailEvent()
      if (tail) yield tail
      yield runError
    }
    try {
      for await (const chunk of stream) {
        if (chunk.type === EventType.RUN_ERROR) {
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
          resultText += delta
          lastTextMessageId =
            (chunk as { messageId?: string }).messageId ?? lastTextMessageId
        }
        usage = finishedUsage(chunk) ?? usage
        // A non-text-delta event closes a text segment: the tail that may still
        // hide a split key is delivered first, so the visible answer keeps its
        // order relative to the rest of the stream (RUN_FINISHED, tool
        // tracing, and reasoning do not consume the text stream).
        const isReasoningDelta =
          !delta &&
          chunk.type === EventType.REASONING_MESSAGE_CONTENT &&
          "delta" in chunk &&
          typeof chunk.delta === "string"
        if (!delta && !isReasoningDelta) {
          const tail = tailEvent()
          if (tail) yield tail
        }
        const rawModel = (chunk as { model?: unknown }).model
        const rawMetadata = (chunk as { metadata?: unknown }).metadata
        let sanitized: StreamChunk =
          typeof rawModel === "string" || rawMetadata !== undefined
            ? ({
                ...chunk,
                metadata: sanitizeMetadataModel(rawMetadata),
              } as StreamChunk)
            : chunk
        if (typeof rawModel === "string") {
          sanitized = { ...sanitized, model: model(rawModel) } as StreamChunk
        }
        if (delta) {
          sanitized = {
            ...sanitized,
            delta: textRedactor.push(delta),
          } as StreamChunk
        } else if (isReasoningDelta) {
          // Reasoning deltas travel on their own stream and are never part of
          // the visible answer; a key can still ride in here, so exact keys are
          // stripped per chunk. A key split across reasoning deltas is not
          // caught (no cross-chunk buffer here: text deltas carry the run's
          // visible answer).
          sanitized = {
            ...sanitized,
            delta: redactAiSecrets(chunk.delta, secretKeys),
          } as StreamChunk
        }
        yield sanitized
      }
      const tail = tailEvent()
      if (tail) yield tail
      if (timedOut) {
        await failRun()
        finalized = true
        yield runErrorEvent(PROVIDER_FAILED_KEY, {
          model: model(gatewayFailure?.model ?? activeModel),
          runId: run.id,
          threadId,
        })
      } else if (responseController.signal.aborted) {
        await cancelRun()
        finalized = true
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
      }
      finalized = true
    } catch (error) {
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
