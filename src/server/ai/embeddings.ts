import type { AppEnv } from "@/server/env"
import { AppError } from "@/server/errors"
import { fakeAiFetch } from "./fake-fetch"
import {
  aiNotConfiguredError,
  CAPACITY_ERROR_CODE,
  CAPACITY_ERROR_KEY,
  resolveEmbeddingsConfig,
} from "./provider"

/** The gateway admits at most 32 inputs per embedding request here. */
export const EMBEDDINGS_BATCH_MAX = 32
/** A capacity retry is only worth it when the gateway asks for a short wait. */
const CAPACITY_RETRY_AFTER_MAX_MS = 5_000
/** Content fed to the model, so long Markdown bodies do not dominate. */
export const EMBEDDINGS_CONTENT_MAX = 4_000
/**
 * Similarity floor of a semantic search hit (cosine over normalized
 * vectors), measured on the production gateway with the task prefixes:
 * real hits 0.40–0.50, unrelated ≤ 0.27–0.33, median 0.16–0.25 (DJA-182).
 */
export const SEMANTIC_SEARCH_MIN = 0.35
/**
 * Similarity floor of duplicate detection (cosine over normalized
 * vectors), measured on the production gateway with the task prefixes:
 * duplicate paraphrases 0.55–0.60, related 0.49, unrelated 0.12–0.27
 * (DJA-182).
 */
export const SEMANTIC_DUPLICATE_MIN = 0.52
/** Semantic hits blended into a keyword search, on top of the keyword rows. */
export const SEMANTIC_TOP_MAX = 10

export type EmbeddingKind = "query" | "document"
export interface EmbeddingDocument {
  bodyMarkdown?: string | null
  description?: string | null
  title: string
}

/**
 * Task prefixes baked into the input text itself (DJA-182). The generic
 * compatible OpenAI gateway ignores the request's `prompt_name` field —
 * query, document and no prefix all return the same vector (measured cosine
 * 1.0) — so the embeddinggemma model runs without its task instruction and
 * the ranking degrades. The instruction therefore travels inside the text on
 * both sides (query and document); `prompt_name` is still sent because it
 * is harmless here and works on gateways that honor it.
 */
export const EMBEDDINGS_QUERY_TASK_PREFIX = "task: search result | query: "
/** The marker the document prefix writes when the indexed text has no title. */
export const EMBEDDINGS_NO_TITLE = "none"

/** The query text as sent to the model (DJA-182 — task prefix in the text). */
export function queryTaskText(text: string): string {
  return `${EMBEDDINGS_QUERY_TASK_PREFIX}${text}`
}

interface EmbeddingsApiResponse {
  data?: unknown
}

function documentBody(target: EmbeddingDocument): string {
  return `${target.description ?? ""}${target.bodyMarkdown ?? ""}`.trim()
}

export function gatewayDocumentText(target: EmbeddingDocument): string {
  return [target.title.trim(), documentBody(target)]
    .filter(Boolean)
    .join("\n")
    .slice(0, EMBEDDINGS_CONTENT_MAX)
}

function invalidEmbeddingResponse(): AppError {
  return new AppError(
    "errors.ai.providerFailed",
    "EMBEDDINGS_RESPONSE_INVALID",
    502,
  )
}

/**
 * Embeds up to 32 inputs per request. The legacy path sends the task
 * prefixes and `prompt_name` (DJA-182). The Gateway receives plain text.
 * Document input is prepared and hashed by `prepareEmbeddingDocument`.
 *
 * A 503 with error code `llm_capacity` is retried once after the
 * `Retry-After` delay when it is 5 s or less; anything else (and a second
 * capacity refusal) throws the translated `errors.ai.capacity` so callers
 * can record or skip it. The fake provider (local/tests) answers
 * deterministically, so the whole stack works offline.
 *
 * When a signal is given, the retry wait observes it: an abort settles the
 * call with the abort reason, the second request is never sent, and the
 * wait's timer and listener are removed on every path.
 */
export async function embedTexts(
  env: AppEnv,
  texts: string[],
  kind: EmbeddingKind,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  const config = resolveEmbeddingsConfig(env)
  if (config === null) throw aiNotConfiguredError()

  const fetchImpl =
    options.fetchImpl ?? (config.fake ? fakeAiFetch : globalThis.fetch)
  const inputs =
    !config.gateway && kind === "query" ? texts.map(queryTaskText) : texts
  const vectors: Float32Array[] = []

  for (let offset = 0; offset < inputs.length; offset += EMBEDDINGS_BATCH_MAX) {
    const batch = inputs.slice(offset, offset + EMBEDDINGS_BATCH_MAX)
    const body = JSON.stringify({
      dimensions: config.dimensions,
      input: batch,
      model: config.model,
      ...(config.gateway ? {} : { prompt_name: kind }),
    })
    const headers = {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    }
    const endpoint = new URL(
      config.baseURL.replace(/\/$/, ""),
      "http://localhost",
    )
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/embeddings`
    const response = await requestWithCapacityRetry(async () => {
      try {
        return await fetchImpl(endpoint.href, {
          body,
          headers,
          method: "POST",
          ...(config.gateway ? { redirect: "manual" } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        })
      } catch (error) {
        if (!config.gateway) throw error
        if (options.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError")
        }
        throw new AppError(
          "errors.ai.providerFailed",
          "EMBEDDINGS_REQUEST_FAILED",
          502,
        )
      }
    }, options.signal)
    // Re-validate a second 503's code: the retry was only warranted for the
    // capacity signal, so a second 503 that is not `llm_capacity` is a
    // provider failure, not capacity.
    if (response.status === 503) {
      await assertCapacityResponse(response)
      throw capacityError()
    }
    if (!response.ok) {
      throw new AppError(
        "errors.ai.providerFailed",
        "EMBEDDINGS_REQUEST_FAILED",
        response.status,
      )
    }
    let payload: EmbeddingsApiResponse
    try {
      payload = (await response.json()) as EmbeddingsApiResponse
    } catch (error) {
      if (!config.gateway) throw error
      if (options.signal?.aborted) {
        throw new DOMException("Aborted", "AbortError")
      }
      throw invalidEmbeddingResponse()
    }
    if (config.gateway) {
      const rows = payload?.data
      if (!Array.isArray(rows) || rows.length !== batch.length) {
        throw invalidEmbeddingResponse()
      }
      const ordered = new Map<number, Float32Array>()
      for (const row of rows) {
        if (
          row === null ||
          typeof row !== "object" ||
          !Number.isInteger(row.index) ||
          row.index < 0 ||
          row.index >= batch.length ||
          ordered.has(row.index) ||
          !Array.isArray(row.embedding) ||
          row.embedding.length !== config.dimensions ||
          !row.embedding.every(
            (value: unknown) =>
              typeof value === "number" && Number.isFinite(Math.fround(value)),
          )
        ) {
          throw invalidEmbeddingResponse()
        }
        ordered.set(row.index, float32From(row.embedding))
      }
      for (const [, vector] of [...ordered].sort(([a], [b]) => a - b)) {
        vectors.push(vector)
      }
      continue
    }
    const rows = Array.isArray(payload.data)
      ? payload.data
          .filter(
            (row): row is { embedding: number[]; index: number } =>
              typeof row === "object" &&
              row !== null &&
              Array.isArray((row as { embedding?: unknown }).embedding) &&
              typeof (row as { index?: unknown }).index === "number",
          )
          .sort((a, b) => a.index - b.index)
      : []
    if (rows.length !== batch.length) {
      throw invalidEmbeddingResponse()
    }
    for (const row of rows) {
      vectors.push(float32From(row.embedding))
    }
  }

  return vectors
}

/**
 * Runs one embeddings request and maps the gateway capacity signal:
 * HTTP 503 with error code `llm_capacity` is retried once after the
 * `Retry-After` delay when it is 5 s or less; a second refusal (or a longer
 * wait) throws the translated `errors.ai.capacity`. Any other error status
 * is a provider failure, not capacity. The response of the single retry is
 * returned as-is: the caller re-validates its 503 code.
 *
 * The wait between the refusals observes `signal`: an abort rejects with the
 * signal's abort reason instead of sleeping, so the caller can stop without
 * the full `Retry-After` and without a second request. The provider's error
 * body is consumed for the code check and never surfaced or logged.
 */
async function requestWithCapacityRetry(
  request: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await request()
  if (response.status !== 503) return response
  await assertCapacityResponse(response)
  const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"))
  if (retryAfterMs === null || retryAfterMs > CAPACITY_RETRY_AFTER_MAX_MS) {
    throw capacityError()
  }
  // At most one automatic retry, after the gateway's own wait.
  await delayMs(retryAfterMs, signal)
  return request()
}

/** Settles after `ms`, or early with the signal's abort reason. */
function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms))
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      reject(abortError(signal))
    }
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

/** The rejection an abort of this call settles with. */
function abortError(signal: AbortSignal): DOMException {
  const reason = signal.reason
  return reason instanceof DOMException
    ? reason
    : new DOMException("Aborted", "AbortError")
}

async function assertCapacityResponse(response: Response): Promise<void> {
  let code: unknown
  try {
    const payload = (await response.clone().json()) as {
      error?: { code?: unknown } | string
    }
    code =
      typeof payload.error === "string" ? payload.error : payload.error?.code
  } catch {
    code = undefined
  }
  if (code === CAPACITY_ERROR_CODE) return
  if (typeof code === "string" && code.includes(CAPACITY_ERROR_CODE)) return
  throw new AppError(
    "errors.ai.providerFailed",
    "EMBEDDINGS_REQUEST_FAILED",
    response.status,
  )
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^[0-9]+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

function capacityError(): AppError {
  return new AppError(CAPACITY_ERROR_KEY, CAPACITY_ERROR_CODE, 503)
}

export function float32From(values: readonly number[]): Float32Array {
  return Float32Array.from(values)
}

/** Float32 little-endian bytes — the portable on-disk vector encoding. */
export function float32ToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

export function blobToFloat32(bytes: Uint8Array | ArrayBuffer): Float32Array {
  const buffer =
    bytes instanceof ArrayBuffer
      ? bytes
      : bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        )
  return new Float32Array(buffer)
}

/** Cosine over unit-length vectors: the dot product is the similarity. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index]
  }
  return dot
}

/**
 * The legacy document text, with its task prefix (DJA-182):
 * `title: <título> | text: <corpo>` — the real title when the indexed text
 * has one, `none` otherwise. The body is the issue description or the
 * artifact body, trimmed to the model-friendly length. The prefixed text
 * is what gets hashed into `contentHash`, so a change of the prefix format
 * (this one) makes every stored row obsolete and the lazy refresh
 * re-embeds it gradually.
 */
export function contentFor(target: EmbeddingDocument): string {
  const text = documentBody(target)
  const title = target.title.trim() || EMBEDDINGS_NO_TITLE
  const joined = `title: ${title} | text: ${text}`
  return joined.length <= EMBEDDINGS_CONTENT_MAX
    ? joined
    : joined.slice(0, EMBEDDINGS_CONTENT_MAX)
}

/** Prepares the same document input and digest for refresh and dry-run. */
export async function prepareEmbeddingDocument(
  target: EmbeddingDocument,
  gateway: boolean,
): Promise<{ content: string; hash: string }> {
  const content = gateway ? gatewayDocumentText(target) : contentFor(target)
  // JSON preserves a lone surrogate at the truncation boundary, where
  // TextEncoder would otherwise replace it with U+FFFD before hashing.
  const hash = await contentHash(gateway ? JSON.stringify(content) : content)
  return { content, hash }
}

/** Stable digest of the indexed content; a change means a re-embed. */
export async function contentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  )
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}
