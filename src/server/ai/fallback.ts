import { EventType, type StreamChunk } from "@tanstack/ai"
import { isCapacityError, isCapacityErrorPayload } from "./provider"

const FAILURE_THRESHOLD = 3
const FAILURE_WINDOW_MS = 60_000
const CIRCUIT_OPEN_MS = 120_000
const MIN_FALLBACK_MS = 30_000
const INITIAL_PROGRESS_TIMEOUT_MS = 60_000

type FailureKind = "retry_next" | "fatal" | "budget"

export interface FailedModelAttempt {
  model: string
  category: FailureKind
  status?: number
}

interface Circuit {
  failures: number[]
  openUntil?: number
}

// One circuit per Gateway endpoint and model, shared by turns in this process.
const circuits = new Map<string, Circuit>()

function openCircuit(key: string, now: number): boolean {
  const circuit = circuits.get(key)
  if (!circuit) return false
  if (circuit.openUntil !== undefined && now < circuit.openUntil) return true
  if (circuit.failures.every((at) => at < now - FAILURE_WINDOW_MS)) {
    circuits.delete(key)
  }
  return false
}

function recordFailure(key: string, now: number) {
  const failures = (circuits.get(key)?.failures ?? [])
    .filter((at) => at >= now - FAILURE_WINDOW_MS)
    .slice(1 - FAILURE_THRESHOLD)
  failures.push(now)
  circuits.set(key, {
    failures,
    openUntil:
      failures.length >= FAILURE_THRESHOLD ? now + CIRCUIT_OPEN_MS : undefined,
  })
}

export function classifyModelFailure(
  error: unknown,
  status: number | undefined,
  transportError: unknown,
  /**
   * The structured code the Gateway reported on the error: the SDK parses
   * the body's `error.code` but drops it from the error object itself, so
   * the caller extracts it and passes it here (the chat path attaches it
   * to the error object instead). Explicit code wins over `error.code`.
   */
  structuredCode?: unknown,
): FailureKind {
  const details = error as {
    code?: unknown
    message?: unknown
    name?: unknown
  } | null
  const transport = transportError as { name?: unknown } | null
  const message = String(details?.message ?? error).toLowerCase()
  const code = String(structuredCode ?? details?.code ?? "").toLowerCase()
  if (details?.name === "AbortError" || transport?.name === "AbortError")
    return "fatal"
  if (
    status === 402 ||
    /budget|insufficient[_ ]quota/.test(`${code} ${message}`)
  ) {
    return "budget"
  }
  if (status !== undefined && status < 500 && status !== 429) return "fatal"
  if (
    status === 429 ||
    (status !== undefined && status >= 500) ||
    isCapacityError(error) ||
    isCapacityErrorPayload(message, code) ||
    transport?.name === "TypeError" ||
    transport?.name === "TimeoutError" ||
    code === "timeout" ||
    /timeout|etimedout|econnreset|fetch failed|connection error|network error/.test(
      message,
    )
  ) {
    return "retry_next"
  }
  return "fatal"
}

interface FallbackOptions {
  baseURL: string
  deadline: number
  fetchImpl?: typeof fetch
  signal: AbortSignal
  open: (
    model: string,
    controller: AbortController,
    fetchImpl: typeof fetch,
  ) => AsyncIterable<StreamChunk>
  onModel: (model: string) => Promise<void>
  onAttemptFailure: (attempt: FailedModelAttempt) => void
  onFallback: (
    model: string,
    category: "attempt_failed" | "turn_budget",
    status: number | undefined,
  ) => Promise<void>
}

function isPreamble(chunk: StreamChunk): boolean {
  switch (chunk.type) {
    case EventType.RUN_STARTED:
    case EventType.STEP_STARTED:
    case EventType.STEP_FINISHED:
    case EventType.TEXT_MESSAGE_START:
    case EventType.REASONING_START:
      return true
    default:
      return false
  }
}

export async function* streamWithFallback(
  models: readonly string[],
  options: FallbackOptions,
): AsyncGenerator<StreamChunk> {
  let lastFailure:
    | {
        error: unknown
        model: string
        preamble: StreamChunk[]
        status?: number
      }
    | undefined
  const fetchProvider = options.fetchImpl ?? globalThis.fetch
  for (const model of models) {
    options.signal.throwIfAborted()
    const remaining = options.deadline - performance.now()
    if (remaining <= 0 && !lastFailure) break

    const key = JSON.stringify([options.baseURL, model])
    if (openCircuit(key, Date.now())) continue

    if (lastFailure) {
      await options.onFallback(
        lastFailure.model,
        "attempt_failed",
        lastFailure.status,
      )
      if (options.deadline - performance.now() < MIN_FALLBACK_MS) {
        await options.onFallback(
          lastFailure.model,
          "turn_budget",
          lastFailure.status,
        )
        break
      }
      options.signal.throwIfAborted()
      lastFailure = undefined
    }

    const controller = new AbortController()
    const abort = () => controller.abort(options.signal.reason)
    options.signal.addEventListener("abort", abort, { once: true })
    let initialTimeout = false
    const timer = setTimeout(() => {
      initialTimeout = true
      controller.abort(new DOMException("AI model timed out", "TimeoutError"))
    }, INITIAL_PROGRESS_TIMEOUT_MS)
    let status: number | undefined
    let transportError: unknown
    const fetchImpl: typeof fetch = async (request, init) => {
      status = undefined
      transportError = undefined
      try {
        const response = await fetchProvider(request, init)
        if (!response.ok) status = response.status
        return response
      } catch (error) {
        transportError = error
        throw error
      }
    }

    let committed = false
    const preamble: StreamChunk[] = []
    try {
      for await (const chunk of options.open(model, controller, fetchImpl)) {
        options.signal.throwIfAborted()
        if (initialTimeout) throw controller.signal.reason
        if (chunk.type === EventType.RUN_ERROR) {
          throw Object.assign(new Error(chunk.message), { code: chunk.code })
        }
        if (!committed) {
          if (isPreamble(chunk)) {
            preamble.push(chunk)
            continue
          }
          // Reasoning and tool calls are also observable content. In
          // particular, a tool step must never execute in a retried turn.
          committed = true
          clearTimeout(timer)
          await options.onModel(model)
          options.signal.throwIfAborted()
          yield* preamble
        }
        yield chunk
      }
      options.signal.throwIfAborted()
      if (initialTimeout) throw controller.signal.reason
      if (!committed) {
        committed = true
        await options.onModel(model)
        yield* preamble
      }
      circuits.delete(key)
      return
    } catch (error) {
      clearTimeout(timer)
      const kind = initialTimeout
        ? "retry_next"
        : classifyModelFailure(error, status, transportError)
      options.onAttemptFailure({ model, category: kind, status })
      if (options.signal.aborted && !initialTimeout) throw options.signal.reason
      if (committed || kind !== "retry_next") {
        if (!committed) yield* preamble
        throw error
      }
      recordFailure(key, Date.now())
      lastFailure = { error, model, preamble, status }
    } finally {
      clearTimeout(timer)
      options.signal.removeEventListener("abort", abort)
      controller.abort()
    }
  }
  if (lastFailure) {
    yield* lastFailure.preamble
    throw lastFailure.error
  }
  throw new Error("No Gateway model available")
}
