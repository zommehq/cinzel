import { openaiCompatibleText } from "@tanstack/ai-openai/compatible"
import type { AppEnv } from "@/server/env"
import { AppError } from "@/server/errors"
import { fakeAiFetch } from "./fake-fetch"
import { MIN_REDACTABLE_KEY_LENGTH, sanitizeDiagnosticText } from "./redact"

const DEFAULT_API = "responses"
const DEFAULT_BASE_URL = "https://opencode.ai/zen/v1"
const DEFAULT_CHAT_BASE_URL = "https://ai-gateway.vercel.sh/v1"
const DEFAULT_CHAT_MODELS = [
  "anthropic/claude-haiku-5.5",
  "openai/gpt-6-luna",
  "deepseek/deepseek-v4.1-flash",
] as const
const DEFAULT_MODEL = "gpt-6-luna"
export const DEFAULT_EMBEDDINGS_MODEL = "embeddinggemma-300m"
const DEFAULT_GATEWAY_EMBEDDINGS_MODEL = "openai/text-embedding-3-small"
export const DEFAULT_EMBEDDINGS_DIMENSIONS = 256
const FAKE_BASE_URL = "http://fake.ai.local/v1"

/** Error code the gateway reports when its capacity is exhausted. */
export const CAPACITY_ERROR_CODE = "llm_capacity"
/** i18n key recorded on the run and shown to the user for a capacity error. */
export const CAPACITY_ERROR_KEY = "errors.ai.capacity"

export type AiApi = "chat-completions" | "responses"

export type AiConfig =
  | {
      api: AiApi
      apiKey: string
      baseURL: string
      model: string
      models?: readonly string[]
      state: "remote"
    }
  | {
      api: AiApi
      baseURL: string
      model: string
      state: "fake"
    }
  | {
      api: AiApi
      baseURL: string
      model: string
      state: "disabled"
    }

type AiEnvironment = Pick<
  AppEnv,
  | "AI_API"
  | "AI_API_KEY"
  | "AI_BASE_URL"
  | "AI_CHAT_BASE_URL"
  | "AI_CHAT_MODELS"
  | "AI_GATEWAY_API_KEY"
  | "AI_EMBEDDINGS_DIMENSIONS"
  | "AI_EMBEDDINGS_MODEL"
  | "AI_MODEL"
  | "AI_PROVIDER"
  | "ENV"
  | "OPENCODE_CINZEL_API_KEY"
>

/** Resolved embedding endpoint and its request format. */
export type EmbeddingsConfig = {
  apiKey: string
  baseURL: string
  dimensions: number
  fake: boolean
  gateway: boolean
  model: string
} | null

function configuredValue(value: string | undefined, fallback: string): string {
  return value?.trim() || fallback
}

function configuredDimensions(value: string | undefined): number {
  const raw = value?.trim()
  if (!raw) return DEFAULT_EMBEDDINGS_DIMENSIONS
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1) {
    throw new Error("invalid AI_EMBEDDINGS_DIMENSIONS")
  }
  return Number(raw)
}

export function aiNotConfiguredError(): AppError {
  return new AppError("errors.ai.notConfigured", "NOT_CONFIGURED", 503)
}

/**
 * For the generic compatible OpenAI gateway, `AI_API_KEY` is the generic
 * name and `OPENCODE_CINZEL_API_KEY` stays as the fallback for self-hosted
 * deployments.
 */
export function resolveAiApiKey(env: AiEnvironment): string | undefined {
  const generic = env.AI_API_KEY?.trim()
  if (generic) return generic
  return env.OPENCODE_CINZEL_API_KEY?.trim() || undefined
}

/**
 * Every configured gateway key value that may reach a log: the resolved
 * winner and the raw fallback (a key configured in the env that is not
 * being used still must not be echoed). Every non-empty value counts: the
 * gateway accepts whatever is configured, so no length makes it safe to log.
 */
function configuredKeyValues(env: AiEnvironment): string[] {
  const values = [
    env.AI_API_KEY?.trim(),
    env.AI_GATEWAY_API_KEY?.trim(),
    env.OPENCODE_CINZEL_API_KEY?.trim(),
  ].filter((value): value is string => Boolean(value))
  return [...new Set(values)].sort((a, b) => b.length - a.length)
}

/**
 * The exact AI credential values configured in the environment of this request,
 * long enough to carry an exact marker without rewriting unrelated text.
 * Used by the provider-output redaction; the audit path keeps the stricter
 * all-values behavior of configuredKeyValues.
 */
export function aiSecretKeys(env: AiEnvironment): string[] {
  return configuredKeyValues(env).filter(
    (value) => value.length >= MIN_REDACTABLE_KEY_LENGTH,
  )
}

/**
 * Replaces the exact configured key values in a diagnostic string with a
 * fixed marker. Provider error messages embed the request body (headers
 * included on some gateways), so the key can ride in a 401 message; this
 * strips it at the boundary before anything logs the message.
 */
export function redactConfiguredSecrets(
  message: string,
  env: AiEnvironment,
): string {
  const secrets = configuredKeyValues(env)
  if (secrets.length === 0) return message
  let redacted = message
  for (const secret of secrets) {
    redacted = redacted.split(secret).join("[redacted]")
  }
  return redacted
}

const NOOP_LOG = (): void => {}

/**
 * OpenAI client logger that drops everything: the SDK logs its request
 * diagnostics (including response bodies on failed calls) through this
 * hook, and Cinzel records its own sanitized view of failures in the run
 * events, so nothing from the SDK may reach a console.
 */
export const NOOP_AI_LOGGER = {
  debug: NOOP_LOG,
  error: NOOP_LOG,
  info: NOOP_LOG,
  warn: NOOP_LOG,
} as const

function redactedJson(
  value: unknown,
  env: AiEnvironment,
  withholdSample: boolean,
): string {
  const text = JSON.stringify(value, (key, item) => {
    // A tool-argument parse failure carries the provider's raw sample under
    // `rawArguments` on any depth: it is provider content, so the bridge
    // replaces every string under that name with a fixed marker.
    if (withholdSample && key === "rawArguments" && typeof item === "string")
      return "[withheld]"
    if (typeof item === "string") return redactConfiguredSecrets(item, env)
    if (typeof item === "function" || typeof item === "bigint") return undefined
    return item
  })
  if (text === undefined) return "[unserializable]"
  return redactConfiguredSecrets(text, env)
}

/**
 * Marker of the adapter's tool-argument parse-failure log line
 * (`<adapter>.processStreamChunks tool-args JSON parse failed`). The line is
 * a real diagnostic and stays, but its `rawArguments` sample is provider
 * content: the bridge withholds the sample and tags the line so the failure
 * is recorded with its source without echoing the provider text.
 */
const TOOL_ARGS_PARSE_FAILURE_MARKER = "tool-args JSON parse failed"

/**
 * An error thrown by the SDK for malformed tool arguments embeds the raw
 * provider sample after the failure name. The log path keeps the failure
 * identity and drops the sample; without a marker the message passes through
 * unchanged.
 */
export function withholdToolArgsSample(message: string): string {
  return /failed to parse tool arguments as json|error parsing tool call arguments/i.test(
    message,
  )
    ? "cinzel-ai.chatStream tool-args JSON parse failed source=adapter sample=withheld"
    : message
}

/**
 * TanStack AI logger for `chat({ debug: { logger } })`: routes to the
 * console exactly like the default `ConsoleLogger` would, but every message
 * and the serialized meta is stripped of the configured key values first, so
 * the adapter's fatal log (`cinzel-ai.chatStream fatal`) cannot echo the
 * provider's 401/503 body with the Authorization header. Meta crosses as
 * redacted JSON text: structured fidelity is worth less than a secret that
 * cannot ride a nested error object. A tool-argument parse failure keeps its
 * identity (message, source, call ids) and crosses without the provider
 * sample: `sample=withheld` marks the withheld content.
 */
export function createSafeAiLogger(env: AiEnvironment) {
  const through =
    (target: (message: string, ...rest: unknown[]) => void) =>
    (message: string, meta?: Record<string, unknown>): void => {
      const safeMessage = redactConfiguredSecrets(message, env)
      const parseFailure = safeMessage.includes(TOOL_ARGS_PARSE_FAILURE_MARKER)
      // The meta is serialized and sanitized on every path, secrets
      // configured or not: an unbounded body or raw CR/LF in a provider
      // error must not drown or split the log line either way.
      const metaText =
        meta === undefined ? undefined : redactedJson(meta, env, parseFailure)
      target(
        sanitizeDiagnosticText(
          parseFailure ? `${safeMessage} sample=withheld` : safeMessage,
        ),
        ...(metaText === undefined ? [] : [sanitizeDiagnosticText(metaText)]),
      )
    }
  return {
    debug: through(console.debug),
    error: through(console.error),
    info: through(console.info),
    warn: through(console.warn),
  }
}

export function resolveAiConfig(env: AiEnvironment): AiConfig {
  const apiKey = env.AI_GATEWAY_API_KEY?.trim()
  if (!apiKey || env.AI_PROVIDER?.trim()) return resolveLegacyAiConfig(env)

  const configuredModels = env.AI_CHAT_MODELS?.split(",")
    .map((model) => model.trim())
    .filter(Boolean)
  const models = configuredModels?.length
    ? [...new Set(configuredModels)]
    : DEFAULT_CHAT_MODELS
  return {
    api: "chat-completions",
    apiKey,
    baseURL: configuredValue(env.AI_CHAT_BASE_URL, DEFAULT_CHAT_BASE_URL),
    model: models[0] ?? DEFAULT_CHAT_MODELS[0],
    models,
    state: "remote",
  }
}

export function resolveLegacyAiConfig(env: AiEnvironment): AiConfig {
  const api = configuredValue(env.AI_API, DEFAULT_API)
  if (api !== "responses" && api !== "chat-completions") {
    throw new Error("invalid AI_API")
  }

  const baseURL = configuredValue(env.AI_BASE_URL, DEFAULT_BASE_URL)
  const model = configuredValue(env.AI_MODEL, DEFAULT_MODEL)
  const provider = env.AI_PROVIDER?.trim() ?? ""
  const apiKey = resolveAiApiKey(env)
  const isLocal = env.ENV === "local" || env.ENV === "test"

  if (provider === "fake") {
    if (!isLocal) throw new Error("invalid AI_PROVIDER")
    return { api, baseURL, model, state: "fake" }
  }
  if (provider) throw new Error("invalid AI_PROVIDER")
  if (apiKey) return { api, apiKey, baseURL, model, state: "remote" }
  if (env.ENV === "local") return { api, baseURL, model, state: "fake" }
  return { api, baseURL, model, state: "disabled" }
}

/**
 * Embeddings use the Gateway when configured and the legacy provider otherwise.
 * `null` indicates the provider is disabled.
 */
export function resolveEmbeddingsConfig(env: AiEnvironment): EmbeddingsConfig {
  const gatewayKey = env.AI_GATEWAY_API_KEY?.trim()
  if (gatewayKey) {
    const dimensions = configuredDimensions(env.AI_EMBEDDINGS_DIMENSIONS)
    if (!Number.isSafeInteger(dimensions)) {
      throw new Error("invalid AI_EMBEDDINGS_DIMENSIONS")
    }
    return {
      apiKey: gatewayKey,
      baseURL: configuredValue(env.AI_CHAT_BASE_URL, DEFAULT_CHAT_BASE_URL),
      dimensions,
      fake: false,
      gateway: true,
      model: configuredValue(
        env.AI_EMBEDDINGS_MODEL,
        DEFAULT_GATEWAY_EMBEDDINGS_MODEL,
      ),
    }
  }

  const provider = resolveLegacyAiConfig(env)
  if (provider.state === "disabled") return null
  const model = configuredValue(
    env.AI_EMBEDDINGS_MODEL,
    DEFAULT_EMBEDDINGS_MODEL,
  )
  const dimensions = configuredDimensions(env.AI_EMBEDDINGS_DIMENSIONS)
  if (provider.state === "fake") {
    return {
      apiKey: "fake",
      baseURL: FAKE_BASE_URL,
      dimensions,
      fake: true,
      gateway: false,
      model,
    }
  }
  return {
    apiKey: provider.apiKey,
    baseURL: provider.baseURL,
    dimensions,
    fake: false,
    gateway: false,
    model,
  }
}

/**
 * `true` when the error the provider layer produced is the gateway capacity
 * signal: a 503 before admission, or the same code arriving inside an
 * already-admitted SSE stream (HTTP 200). Walks the `cause`/`error` chain so
 * a wrapped `APIError` is still recognized.
 */
export function isCapacityError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; current && depth < 4; depth += 1) {
    if (typeof current !== "object") break
    const candidate = current as {
      code?: unknown
      cause?: unknown
      error?: unknown
      status?: unknown
    }
    if (candidate.code === CAPACITY_ERROR_CODE) return true
    if (
      candidate.status === 503 &&
      String(error instanceof Error ? error.message : "").includes(
        CAPACITY_ERROR_CODE,
      )
    ) {
      return true
    }
    current = candidate.cause ?? candidate.error
  }
  return false
}

/**
 * `true` when a TanStack `RUN_ERROR` chunk (only `message` and `code`
 * survive the adapter boundary) carries the gateway capacity signal.
 */
export function isCapacityErrorPayload(
  message: unknown,
  code?: unknown,
): boolean {
  if (code === CAPACITY_ERROR_CODE) return true
  return typeof message === "string" && message.includes(CAPACITY_ERROR_CODE)
}

export function createTextAdapter(
  config: AiConfig,
  options: { fetchImpl?: typeof fetch; sessionId: string },
) {
  if (config.state === "disabled") throw aiNotConfiguredError()

  // The OpenAI client merges `defaultHeaders` into every request, including
  // the SSE stream, so the conversation id reaches the gateway's prefix
  // cache on both the non-streaming and the streaming path. `maxRetries: 0`
  // keeps the SDK from replaying a refused request (the embeddings path
  // owns its own single `Retry-After` retry); the SDK's own request/error
  // logs go to a no-op logger because its diagnostics embed response bodies
  // (a 401 can carry the Authorization header back in the message).
  const adapterOptions = {
    api: config.api,
    defaultHeaders: {
      "User-Agent": "cinzel",
      "X-Conversation-Id": options.sessionId,
      "x-opencode-session": options.sessionId,
    },
    logger: NOOP_AI_LOGGER,
    maxRetries: 0,
    name: "cinzel-ai",
  }

  if (config.state === "fake") {
    return openaiCompatibleText(config.model, {
      ...adapterOptions,
      apiKey: "fake",
      baseURL: FAKE_BASE_URL,
      fetch: options.fetchImpl ?? fakeAiFetch,
    })
  }

  return openaiCompatibleText(config.model, {
    ...adapterOptions,
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
  })
}
