import type { GatewayError } from "@ai-sdk/gateway"
import { lt, ne, or, sql } from "drizzle-orm"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { AppDatabase } from "@/server/commands/types"
import { otpSendThrottle } from "@/server/db/schema"
import type { AppEnv } from "@/server/env"
import { AppError, ValidationError } from "@/server/errors"
import { fakeAiFetch } from "./fake-fetch"
import { classifyModelFailure } from "./fallback"
import {
  CAPACITY_ERROR_CODE,
  redactConfiguredSecrets,
  resolveLegacyAiConfig,
} from "./provider"
import { redactForAudit, truncateForAudit } from "./redact"

/** Gateway transcription model; overridable per host. */
export const DEFAULT_TRANSCRIPTION_MODEL = "parakeet-tdt-0.6b-v3"
const MAI_TRANSCRIPTION_MODEL = "microsoft/mai-transcribe-2"
const DEFAULT_GATEWAY_TRANSCRIPTION_MODELS = [
  "openai/gpt-transcribe",
  "openai/whisper-1",
  MAI_TRANSCRIPTION_MODEL,
] as const
/** Per-user transcription budget: the same spirit as the chat 20/h run cap. */
export const TRANSCRIPTIONS_PER_HOUR = 60
/**
 * Upload cap for `POST /ai/transcribe`. There is deliberately NO server-side
 * duration cap: the client records at 32 kbps with a 60 s auto-stop
 * (~240 KB), and the gateway cost is bounded by this byte cap plus the
 * 60/hour per-user budget.
 */
export const MAX_TRANSCRIPTION_BYTES = 2 * 1024 * 1024
/** Gateway deadline for one transcription; aborts the fetch when it lapses. */
export const TRANSCRIPTION_TIMEOUT_MS = 30_000
const TRANSCRIPTION_HOP_TIMEOUT_MS = 15_000
/** Same TTL the OTP throttle prunes with: rows older than 2 days. */
const THROTTLE_ROW_TTL_MS = 2 * 24 * 60 * 60 * 1000

/**
 * Accepted media types, matched on the base type before any `;codecs=…`
 * parameter: exactly what the client's recorder produces — `audio/webm`
 * (Chromium; the codec suffix is ignored) or `audio/ogg` (Firefox). Nothing
 * else is accepted: the contract is the recording path, and the byte cap +
 * per-user budget bound the cost (there is no duration parsing on the
 * server).
 */
export const TRANSCRIPTION_AUDIO_BASE_TYPES = [
  "audio/ogg",
  "audio/webm",
] as const

/** Base media type of a `Content-Type` header (`audio/webm;codecs=opus` → `audio/webm`). */
export function audioBaseType(contentType: string | null | undefined): string {
  return (contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? ""
}

/** True when the upload's content type is one of the accepted audio types. */
export function audioTypeSupported(
  contentType: string | null | undefined,
): boolean {
  return TRANSCRIPTION_AUDIO_BASE_TYPES.includes(
    audioBaseType(
      contentType,
    ) as (typeof TRANSCRIPTION_AUDIO_BASE_TYPES)[number],
  )
}

export type TranscriptionConfig =
  | { apiKey: string; models: readonly string[]; state: "gateway" }
  | { apiKey: string; baseURL: string; model: string; state: "remote" }
  | { baseURL: string; model: string; state: "fake" }
  | { state: "disabled" }

export function resolveTranscriptionConfig(env: AppEnv): TranscriptionConfig {
  const apiKey = env.AI_GATEWAY_API_KEY?.trim()
  if (apiKey) {
    const models = env.AI_TRANSCRIPTION_MODELS?.split(",")
      .map((model) => model.trim())
      .filter(Boolean)
    return {
      apiKey,
      models: models?.length
        ? [...new Set(models)]
        : DEFAULT_GATEWAY_TRANSCRIPTION_MODELS,
      state: "gateway",
    }
  }
  const provider = resolveLegacyAiConfig(env)
  if (provider.state === "disabled") return { state: "disabled" }
  const model =
    env.AI_TRANSCRIPTION_MODEL?.trim() || DEFAULT_TRANSCRIPTION_MODEL
  if (provider.state === "fake") {
    return { baseURL: provider.baseURL, model, state: "fake" }
  }
  return {
    apiKey: provider.apiKey,
    baseURL: provider.baseURL,
    model,
    state: "remote",
  }
}

/**
 * Namespaced throttle key of a user in `otp_send_throttle`: it shares the
 * table and the TTL pruning with the OTP sends and the invite sends, but the
 * `transcribe:` prefix can never collide with a bare address or an
 * `invite:` key (a user id is a UUID, no `@`).
 */
export function transcriptionClaimKey(userId: string): string {
  return `transcribe:${userId}`
}

/** UTC hour bucket (`YYYY-MM-DDTHH`): the budget window is one UTC hour. */
export function utcHour(now: number): string {
  return new Date(now).toISOString().slice(0, 13)
}

export type TranscriptionClaim = { allowed: boolean }

/**
 * Claims one transcription for `userId` (budget
 * `TRANSCRIPTIONS_PER_HOUR` per UTC hour). Returns `{ allowed: false }`
 * when the user already claimed the full budget this hour.
 *
 * The decision and the reservation are ONE conditional upsert (the same
 * pattern as `claimOtpSend`): the budget is re-checked against the row as
 * the statement runs, and only a granted claim writes a row, so two
 * processes claiming the same user at the same instant cannot both pass.
 * The count advances from the row in the database (`dayCount + 1`, or a
 * reset to `1` when the UTC hour rolls over) inside the same expression.
 */
export async function claimTranscriptionSlot(
  db: AppDatabase,
  userId: string,
  now: number = Date.now(),
): Promise<TranscriptionClaim> {
  await db
    .delete(otpSendThrottle)
    .where(lt(otpSendThrottle.lastSentAt, now - THROTTLE_ROW_TTL_MS))
  const hour = utcHour(now)
  const [claim] = await db
    .insert(otpSendThrottle)
    .values({
      day: hour,
      dayCount: 1,
      email: transcriptionClaimKey(userId),
      lastSentAt: now,
    })
    .onConflictDoUpdate({
      target: otpSendThrottle.email,
      where: or(
        ne(otpSendThrottle.day, hour),
        sql`${otpSendThrottle.dayCount} < ${TRANSCRIPTIONS_PER_HOUR}`,
      ),
      set: {
        day: hour,
        dayCount: sql`CASE WHEN ${otpSendThrottle.day} = ${hour} THEN ${otpSendThrottle.dayCount} + 1 ELSE 1 END`,
        lastSentAt: now,
      },
    })
    .returning({ lastSentAt: otpSendThrottle.lastSentAt })
  return { allowed: claim !== undefined }
}

export interface TranscribeAudioInput {
  actor: WorkspaceActor
  audio: Uint8Array
  contentType: string | null
  db: AppDatabase
  env: AppEnv
  /** Test hook; the fake provider uses `fakeAiFetch` by default. */
  fetchImpl?: typeof fetch
  now?: Date
  /** The request's abort signal (client went away). */
  signal?: AbortSignal
  /** Test hook for the gateway deadline. */
  timeoutMs?: number
}

export interface TranscribeAudioDependencies {
  claimSlot?: typeof claimTranscriptionSlot
}

/** Logs a provider failure without the audio, the transcript or the key. */
function logTranscriptionFailure(message: string, env: AppEnv): void {
  const redacted = redactForAudit(message)
  const safe =
    typeof redacted === "string"
      ? truncateForAudit(redactConfiguredSecrets(redacted, env), 2_000)
      : undefined
  if (safe) console.error(safe)
}

/** True when the gateway's 503 body carries the capacity signal. */
function isCapacityBody(body: string): boolean {
  // Bounded: a capacity body is small JSON; only the first bytes are read
  // for the code decision. The body itself is never logged.
  return body.slice(0, 8_000).includes(CAPACITY_ERROR_CODE)
}

/**
 * True when the bytes are an MPEG audio Layer III frame header: byte 0 is
 * `0xff` and the second byte carries the 3 sync bits, a non-reserved
 * version (`00`/`10`/`11`) and Layer III (`layer bits 01`). Any protection
 * bit (CRC present or not) is accepted.
 */
function isMp3Layer3Frame(audio: Uint8Array): boolean {
  if (audio.length < 2 || audio[0] !== 0xff) return false
  const b = audio[1]
  return (
    (b & 0xe0) === 0xe0 && ((b >> 3) & 0x3) !== 0x1 && ((b >> 1) & 0x3) === 0x1
  )
}

/** MAI accepts WAV (RIFF/WAVE) and MP3 (ID3 or a Layer III frame header). */
function maiMediaType(audio: Uint8Array): string | undefined {
  if (
    audio.length >= 12 &&
    audio[0] === 0x52 &&
    audio[1] === 0x49 &&
    audio[2] === 0x46 &&
    audio[3] === 0x46 &&
    audio[8] === 0x57 &&
    audio[9] === 0x41 &&
    audio[10] === 0x56 &&
    audio[11] === 0x45
  )
    return "audio/wav"
  if (
    (audio.length >= 3 &&
      audio[0] === 0x49 &&
      audio[1] === 0x44 &&
      audio[2] === 0x33) ||
    isMp3Layer3Frame(audio)
  )
    return "audio/mpeg"
}

/**
 * The structured code the Gateway reported on an error. The SDK parses the
 * body's `error.code` but drops it from the error object itself, so the
 * code is read off the wrapped cause chain (the APICallError carrying the
 * parsed body). Returns undefined when the code is absent.
 */
function gatewayStructuredCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; current !== undefined && depth < 4; depth += 1) {
    if (typeof current !== "object") break
    const candidate = current as {
      code?: unknown
      cause?: unknown
      data?: unknown
      error?: unknown
    }
    if (
      typeof candidate.code === "string" ||
      typeof candidate.code === "number"
    ) {
      const value = String(candidate.code)
      if (value) return value
    }
    if (candidate.data !== undefined && typeof candidate.data === "object") {
      const inner = (candidate.data as { error?: unknown }).error
      if (inner !== undefined && typeof inner === "object") {
        const innerCode = (inner as { code?: unknown }).code
        if (typeof innerCode === "string" || typeof innerCode === "number") {
          const value = String(innerCode)
          if (value) return value
        }
      }
    }
    current = candidate.cause ?? candidate.error
  }
  return undefined
}

function gatewayTranscriptionFailure(
  error: unknown,
  gatewayError?: GatewayError,
) {
  const status = gatewayError?.statusCode
  const transport = gatewayError?.cause
  const category = classifyModelFailure(
    error,
    status,
    transport,
    gatewayStructuredCode(gatewayError ?? error),
  )
  if (
    category === "budget" ||
    (gatewayError &&
      /insufficient[_ -]credits?|credits?[_ -](?:exhausted|limit|balance)|out of credits|no credits/i.test(
        gatewayError.message,
      ))
  )
    return { category: "budget", status }
  if (
    status === 408 &&
    !(transport instanceof Error && transport.name === "AbortError")
  ) {
    return { category: "retry_next", status }
  }
  return { category, status }
}

/** Race the SDK as well as aborting its fetch, including stalled body reads. */
async function withinTranscriptionHop<T>(
  generate: (signal: AbortSignal) => PromiseLike<T>,
  ms: number,
  clientSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const signal = clientSignal
    ? AbortSignal.any([clientSignal, controller.signal])
    : controller.signal
  signal.throwIfAborted()
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException("Transcription attempt timeout", "TimeoutError"),
    )
  }, ms)
  let onAbort = () => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const result = await Promise.race([aborted, generate(signal)])
    signal.throwIfAborted()
    return result
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
  }
}

function transcriptionProviderFailed(): AppError {
  return new AppError("errors.ai.providerFailed", "PROVIDER_FAILED", 502)
}

function transcriptionAborted(): AppError {
  return new AppError("errors.common.unknown", "ABORTED", 408)
}

async function transcribeThroughGateway(
  input: TranscribeAudioInput,
  config: Extract<TranscriptionConfig, { state: "gateway" }>,
): Promise<{ model: string; text: string }> {
  if (input.signal?.aborted) throw transcriptionAborted()
  const timeoutMs = input.timeoutMs ?? TRANSCRIPTION_TIMEOUT_MS
  const deadline = performance.now() + timeoutMs
  // Keep the SDK and its runtime initialization out of the legacy path.
  const { createGateway, GatewayError } = await withinTranscriptionHop(
    () => import("@ai-sdk/gateway"),
    timeoutMs,
    input.signal,
  ).catch(() => {
    if (input.signal?.aborted) throw transcriptionAborted()
    logTranscriptionFailure(
      "transcription Gateway SDK could not load",
      input.env,
    )
    throw transcriptionProviderFailed()
  })
  const gateway = createGateway({
    apiKey: config.apiKey,
    fetch: input.fetchImpl,
  })
  const detectedType = maiMediaType(input.audio)
  const mediaType = detectedType ?? audioBaseType(input.contentType)
  for (const model of config.models) {
    if (input.signal?.aborted) throw transcriptionAborted()
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    if (model === MAI_TRANSCRIPTION_MODEL && !detectedType) continue
    try {
      const { text } = await withinTranscriptionHop(
        (abortSignal) =>
          gateway.transcription(model).doGenerate({
            abortSignal,
            audio: input.audio,
            mediaType,
          }),
        Math.min(remaining, TRANSCRIPTION_HOP_TIMEOUT_MS),
        input.signal,
      )
      if (performance.now() >= deadline) break
      return { model, text }
    } catch (error) {
      if (input.signal?.aborted) throw transcriptionAborted()
      const { category, status } = gatewayTranscriptionFailure(
        error,
        GatewayError.isInstance(error) ? error : undefined,
      )
      logTranscriptionFailure(
        `transcription Gateway failure: ${category} (${status ?? "transport"})`,
        input.env,
      )
      if (category !== "retry_next") throw transcriptionProviderFailed()
    }
  }
  throw transcriptionProviderFailed()
}

/**
 * Validates the upload and claims the hourly budget once before contacting
 * any provider. The legacy endpoint keeps its existing result and error
 * mapping; the Gateway returns the model that produced the transcript.
 *
 * Every log line on this path is a constant message or an internal code:
 * the success path logs nothing, and the failure path never prints
 * `error.message`, a provider body, a parse error text or the transcript
 * (a non-JSON 200 or a 503 can echo the request, and a parse error can
 * carry the body). What is printed goes through `redactForAudit` + the
 * exact-value key redaction anyway.
 *
 * The gateway deadline and the client-abort listener stay armed until the
 * response body is fully consumed: the fetch's `signal` covers the whole
 * response lifetime, so a slow body read trips the timeout (or follows a
 * client that went away) and the abort cancels the in-flight body.
 */
export async function transcribeAudio(
  input: TranscribeAudioInput,
  dependencies: TranscribeAudioDependencies = {},
): Promise<{ text: string; model?: string }> {
  const contentType = input.contentType ?? ""
  if (!audioTypeSupported(contentType) || input.audio.byteLength === 0) {
    throw new ValidationError("errors.ai.audioTypeUnsupported")
  }
  if (input.audio.byteLength > MAX_TRANSCRIPTION_BYTES) {
    throw new AppError("errors.ai.audioTooLarge", "TOO_LARGE", 413)
  }

  const config = resolveTranscriptionConfig(input.env)
  if (config.state === "disabled") {
    throw new AppError("errors.ai.notConfigured", "NOT_CONFIGURED", 503)
  }

  const now = input.now?.getTime() ?? Date.now()
  const claim = await (dependencies.claimSlot ?? claimTranscriptionSlot)(
    input.db,
    input.actor.userId,
    now,
  )
  if (!claim.allowed) {
    throw new AppError("errors.ai.rateLimited", "RATE_LIMITED", 429)
  }

  if (config.state === "gateway") return transcribeThroughGateway(input, config)

  const fetchImpl =
    input.fetchImpl ?? (config.state === "fake" ? fakeAiFetch : fetch)
  const form = new FormData()
  form.append(
    "file",
    new Blob([input.audio.slice()], { type: contentType }),
    "dictation.audio",
  )
  form.append("model", config.model)

  const controller = new AbortController()
  const timeoutId = setTimeout(() => {
    controller.abort(new Error("AI transcription timed out"))
  }, input.timeoutMs ?? TRANSCRIPTION_TIMEOUT_MS)
  const onClientAbort = () => controller.abort(input.signal?.reason)
  if (input.signal) {
    if (input.signal.aborted) controller.abort(input.signal.reason)
    else input.signal.addEventListener("abort", onClientAbort, { once: true })
  }

  let response: Response
  let parsed: unknown
  try {
    response = await fetchImpl(`${config.baseURL}/audio/transcriptions`, {
      body: form,
      headers:
        config.state === "remote"
          ? { Authorization: `Bearer ${config.apiKey}` }
          : undefined,
      method: "POST",
      signal: controller.signal,
    })

    if (response.status === 503) {
      // The 503 body can echo the request (headers included): it is read
      // only for the allow-listed capacity code and never logged.
      const body = await response.text()
      if (isCapacityBody(body)) {
        logTranscriptionFailure(
          `transcription 503: ${CAPACITY_ERROR_CODE}`,
          input.env,
        )
        throw new AppError("errors.ai.capacity", "CAPACITY", 503)
      }
      logTranscriptionFailure(
        `transcription failed: HTTP ${response.status}`,
        input.env,
      )
      throw new AppError("errors.ai.providerFailed", "PROVIDER_FAILED", 502)
    }

    if (!response.ok) {
      logTranscriptionFailure(
        `transcription failed: HTTP ${response.status}`,
        input.env,
      )
      throw new AppError("errors.ai.providerFailed", "PROVIDER_FAILED", 502)
    }

    parsed = await response.json()
  } catch (error) {
    if (error instanceof AppError) throw error
    const clientAborted = input.signal?.aborted === true
    // Constant message only: a parse or transport error can carry the
    // provider's body (a non-JSON 200 echoes it in the error message), and
    // the body can echo the request — so `error.message` never reaches a
    // log line on this path.
    if (!clientAborted)
      logTranscriptionFailure(
        "transcription request or body read failed",
        input.env,
      )
    if (clientAborted) {
      throw new AppError("errors.common.unknown", "ABORTED", 408)
    }
    throw new AppError("errors.ai.providerFailed", "PROVIDER_FAILED", 502)
  } finally {
    // The deadline and the client-abort listener stay armed until the body
    // above is fully consumed (or the failure path exits).
    clearTimeout(timeoutId)
    input.signal?.removeEventListener("abort", onClientAbort)
  }

  const text =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { text?: unknown }).text
      : undefined
  if (typeof text !== "string") {
    logTranscriptionFailure("transcription response has no text", input.env)
    throw new AppError("errors.ai.providerFailed", "PROVIDER_FAILED", 502)
  }
  return { text }
}
