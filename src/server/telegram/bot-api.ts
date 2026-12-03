/**
 * The isolated Telegram Bot API transport for CIN-76: the only module that
 * talks to `https://api.telegram.org`, with `getUpdates` (the long-poll page
 * read) and `sendMessage` (one delivery). The command-binding collector and
 * the notification delivery own everything above this: offset persistence and
 * claim, message composition and MarkdownV2 escaping, `getMe`, global and per
 * chat rate limiting, chat migration and fan-out. This module never acks a
 * page by itself, never retries, and stores no offset: the caller holds the
 * update cursor and decides any backoff from the sanitized failure it gets.
 *
 * Closed by construction: POST JSON only, to
 * `https://api.telegram.org/bot<token>/<method>` with the method taken from a
 * two-value literal (the token is format-checked before any request, so it
 * cannot carry a path or authority), and redirects refused. No token value,
 * request URL, raw response, Telegram `description` or chat id ever reaches an
 * error message or a log: failures carry kinds and small numbers only.
 */

/** The single API host; built once, never derived from input. */
const API_HOST = "https://api.telegram.org"

/**
 * Telegram bot tokens are `<bot id>:<35-char secret>`; the secret is
 * base64-url style. The pattern is the injection guard: none of `/ ? # @ : %`
 * or whitespace can appear, so the token cannot rewrite the URL shape.
 */
const TOKEN_PATTERN = /^[0-9]{1,20}:[A-Za-z0-9_-]{1,64}$/

/**
 * Private chat ids stay within 52 bits so the decimal string form round-trips
 * through any JSON consumer without float loss (Telegram ids already exceed
 * int32, and 2^52 keeps them exact below the 2^53 double boundary).
 */
const CHAT_ID_MAX = 2 ** 52
const CHAT_ID_PATTERN = /^[1-9][0-9]{0,15}$/

/** A page of 100 text messages fits well under this; hostile bodies stop here. */
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024

/**
 * A deep-link payload for `/start`: one base64url token of up to 64 chars.
 * Whole-text anchored: extra arguments, an empty payload or a `@botname`
 * suffix (whose handling needs `getMe`, a later slice) all read as an
 * irrelevant message, keeping only the update id.
 */
const START_PATTERN = /^\/start ([A-Za-z0-9_-]{1,64})$/

const MIN_LONG_POLL_TIMEOUT_SECONDS = 1
const MAX_LONG_POLL_TIMEOUT_SECONDS = 50
const DEFAULT_LONG_POLL_TIMEOUT_SECONDS = 10
/** A positive integer seconds; beyond 2^31 a hostile value is treated as absent. */
const MAX_RETRY_AFTER_SECONDS = 2 ** 31 - 1
/** The local deadline must outlast the long-poll hold plus read headroom. */
const MIN_DEADLINE_HEADROOM_MS = 2_000
const DEFAULT_DEADLINE_HEADROOM_MS = 15_000

export interface TelegramBotApiConfig {
  /** Injected bot token, format-checked before the first request. */
  token: string
  /** Injectable transport; production uses the global fetch. */
  fetchImpl?: typeof fetch
  /** Long-poll hold seconds sent as `timeout`; short and positive, 1–50. */
  longPollTimeoutSeconds?: number
  /**
   * Local deadline covering the fetch and the whole response read, in ms.
   * Must exceed the long-poll hold by a read margin. Default: the hold plus
   * 15 s.
   */
  deadlineMs?: number
}

/** One update kept from a page: its id, and the private `/start` link if any. */
export interface TelegramUpdateReceipt {
  readonly updateId: number
  /**
   * Present only when the update is a `/start <code>` message in a private
   * chat with a valid code and an in-range chat id; any other update keeps
   * the id alone so the consumer can still advance past it.
   */
  readonly start?: { readonly code: string; readonly chatId: string }
}

export interface TelegramBotApi {
  /**
   * Reads one `getUpdates` page. Nothing is acked or stored here; the caller
   * advances its own offset only after persisting what it received.
   */
  getUpdates(input: {
    offset?: number
    limit: number
  }): Promise<TelegramUpdateReceipt[]>
  /**
   * Delivers one prepared message. Resolves on a validated `ok` result; any
   * failure throws a sanitized `Telegram*Error`. The chat id is never echoed.
   */
  sendMessage(input: { chatId: string; text: string }): Promise<void>
}

/** Misuse of this module (token, config or input): thrown before any request. */
export class TelegramInputError extends Error {
  constructor(reason: string) {
    super(`telegram input rejected: ${reason}`)
    this.name = "TelegramInputError"
  }
}

/**
 * Transport failure, timeout, refused redirect or a response this adapter
 * cannot trust (bad JSON, wrong envelope, malformed page). Carries no cause,
 * no URL and no body text: the caller may retry on its own schedule. One
 * exception: an HTTP 429 already confirmed in the headers stays a `limited`
 * `TelegramRetryableError` even when the body cannot be read, decoded or
 * validated — only the `retry_after` hint is lost with the body.
 */
export class TelegramTransportError extends Error {
  constructor() {
    super("telegram transport failure")
    this.name = "TelegramTransportError"
  }
}

/**
 * Definitive refusal (Telegram `ok: false`, typically a 4xx): retrying the
 * same call is pointless. `errorCode` is Telegram's integer code when the
 * envelope carried one; the `description` stays behind — it is third-party
 * prose.
 */
export class TelegramRejectedError extends Error {
  readonly httpStatus: number
  readonly errorCode: number | undefined

  constructor(httpStatus: number, errorCode: number | undefined) {
    super("telegram request refused")
    this.name = "TelegramRejectedError"
    this.httpStatus = httpStatus
    this.errorCode = errorCode
  }
}

/**
 * Temporary failure or flood limit: retryable later, never retried here.
 * `retryAfterSeconds` is Telegram's positive integer `parameters.retry_after`
 * when provided and well-formed; the consumer picks the actual schedule.
 */
export class TelegramRetryableError extends Error {
  readonly mode: "limited" | "temporary"
  readonly retryAfterSeconds: number | undefined

  constructor(
    mode: "limited" | "temporary",
    retryAfterSeconds: number | undefined,
  ) {
    super(`telegram temporarily unavailable: ${mode}`)
    this.name = "TelegramRetryableError"
    this.mode = mode
    this.retryAfterSeconds = retryAfterSeconds
  }
}

interface Envelope {
  readonly ok: boolean
  readonly result: unknown
  readonly errorCode: number | undefined
  readonly retryAfterSeconds: number | undefined
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function positiveInteger(value: unknown, max: number): number | undefined {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
  ) {
    return value
  }
  return undefined
}

/**
 * Parses the `{ ok, result | error_code, parameters }` envelope. Any response
 * without a boolean `ok` is untrusted and becomes a transport error; `description`
 * is never kept, so no third-party prose can travel further than this function.
 */
function parseEnvelope(text: string): Envelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new TelegramTransportError()
  }
  if (!isPlainObject(parsed) || typeof parsed.ok !== "boolean") {
    throw new TelegramTransportError()
  }
  let retryAfterSeconds: number | undefined
  if (!parsed.ok && isPlainObject(parsed.parameters)) {
    retryAfterSeconds = positiveInteger(
      parsed.parameters.retry_after,
      MAX_RETRY_AFTER_SECONDS,
    )
  }
  return {
    ok: parsed.ok,
    result: parsed.result,
    errorCode: parsed.ok ? undefined : positiveInteger(parsed.error_code, 599),
    retryAfterSeconds,
  }
}

/**
 * Maps an HTTP status and the envelope to one outcome, keeping only the
 * status number, the error code and the retry hint. 3xx never reaches here
 * (redirects are refused), but is answered defensively.
 */
function failureFor(
  status: number,
  envelope: Envelope,
): TelegramTransportError | TelegramRejectedError | TelegramRetryableError {
  if (status === 429) {
    return new TelegramRetryableError("limited", envelope.retryAfterSeconds)
  }
  if (status >= 500 && status <= 599) {
    return new TelegramRetryableError("temporary", undefined)
  }
  if (status >= 400 && status <= 499) {
    return new TelegramRejectedError(status, envelope.errorCode)
  }
  return new TelegramTransportError()
}

/** Rejects at the deadline even when the underlying promise ignores the signal. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new TelegramTransportError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new TelegramTransportError())
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/** Reads the body capped, so a hostile stream cannot outgrow the deadline's trust. */
async function readCappedText(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) {
    throw new TelegramTransportError()
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    if (value === undefined) {
      continue
    }
    total += value.byteLength
    if (total > RESPONSE_MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new TelegramTransportError()
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged)
}

/**
 * One POST JSON round trip to one of the two allowed methods, under a
 * deadline that covers the fetch and the full response read. Every transport
 * problem (throw, abort, deadline, cap, refused redirect) collapses to a
 * `TelegramTransportError` without cause; the envelope is returned unparsed
 * of any third-party prose.
 */
async function callBotApi(
  fetchImpl: typeof fetch,
  token: string,
  deadlineMs: number,
  method: "getUpdates" | "sendMessage",
  payload: Record<string, unknown>,
): Promise<unknown> {
  const url = `${API_HOST}/bot${token}/${method}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  let status: number
  let envelope: Envelope | undefined
  try {
    const response = await withAbort(
      fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: "error",
      }),
      controller.signal,
    )
    // The status is confirmed the moment the headers arrive. Reading the
    // body and parsing the envelope only refine the outcome (the 429 hint,
    // the 4xx error code): their failure — an interrupted stream, the byte
    // cap, an undecodable or invalid body — never rewrites that status, so
    // a flood limit stays a flood limit with a body that cannot be used.
    status = response.status
    let text: string | undefined
    try {
      text = await withAbort(readCappedText(response), controller.signal)
    } catch {
      text = undefined
    }
    if (text !== undefined) {
      try {
        envelope = parseEnvelope(text)
      } catch {
        envelope = undefined
      }
    }
  } catch {
    // Any transport problem before a status exists — a fetch throw, an
    // abort, the deadline — collapses to one sanitized error, without
    // cause, URL or body: there is no confirmed status to preserve.
    throw new TelegramTransportError()
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  if (status >= 300 && status <= 399) {
    throw new TelegramTransportError()
  }
  if (envelope === undefined) {
    // Body unusable: only the flood limit keeps its meaning without one —
    // a `retry_after` hint cannot be extracted from nothing.
    if (status === 429) {
      throw new TelegramRetryableError("limited", undefined)
    }
    throw new TelegramTransportError()
  }
  if (status < 200 || status >= 300 || !envelope.ok) {
    throw failureFor(status, envelope)
  }
  return envelope.result
}

/**
 * Normalizes one page element. A missing or non-transportable update id makes
 * the whole page untrusted (no partial page is returned); everything else
 * that is unknown to this adapter degrades to "id only".
 */
function normalizeUpdate(value: unknown): TelegramUpdateReceipt | undefined {
  if (!isPlainObject(value)) {
    return undefined
  }
  const updateId = value.update_id
  if (
    typeof updateId !== "number" ||
    !Number.isSafeInteger(updateId) ||
    updateId < 1
  ) {
    return undefined
  }
  const receipt: {
    updateId: number
    start?: { code: string; chatId: string }
  } = {
    updateId,
  }
  if (isPlainObject(value.message)) {
    const message = value.message
    const text = message.text
    const match = typeof text === "string" ? START_PATTERN.exec(text) : null
    if (match !== null && isPlainObject(message.chat)) {
      const chat = message.chat
      // A link only binds a private chat; a group or channel `/start` is an
      // irrelevant update, and an out-of-range id cannot be stored losslessly.
      if (
        chat.type === "private" &&
        positiveInteger(chat.id, CHAT_ID_MAX) !== undefined
      ) {
        receipt.start = { code: match[1], chatId: String(chat.id as number) }
      }
    }
  }
  return receipt
}

/** Creates the two-method transport over the injected token and fetch. */
export function createTelegramBotApi(
  config: TelegramBotApiConfig,
): TelegramBotApi {
  if (typeof config.token !== "string" || !TOKEN_PATTERN.test(config.token)) {
    throw new TelegramInputError("token format")
  }
  const timeoutSeconds =
    config.longPollTimeoutSeconds ?? DEFAULT_LONG_POLL_TIMEOUT_SECONDS
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < MIN_LONG_POLL_TIMEOUT_SECONDS ||
    timeoutSeconds > MAX_LONG_POLL_TIMEOUT_SECONDS
  ) {
    throw new TelegramInputError("long poll timeout")
  }
  const deadlineMs =
    config.deadlineMs ?? timeoutSeconds * 1_000 + DEFAULT_DEADLINE_HEADROOM_MS
  if (
    !Number.isInteger(deadlineMs) ||
    deadlineMs < timeoutSeconds * 1_000 + MIN_DEADLINE_HEADROOM_MS
  ) {
    throw new TelegramInputError("deadline")
  }
  const fetchImpl = config.fetchImpl ?? globalThis.fetch
  const token = config.token

  return {
    async getUpdates(input) {
      if (
        !Number.isInteger(input.limit) ||
        input.limit < 1 ||
        input.limit > 100
      ) {
        throw new TelegramInputError("limit")
      }
      const payload: Record<string, unknown> = {
        limit: input.limit,
        timeout: timeoutSeconds,
        allowed_updates: ["message"],
      }
      if (input.offset !== undefined) {
        if (!Number.isSafeInteger(input.offset) || input.offset < 0) {
          throw new TelegramInputError("offset")
        }
        payload.offset = input.offset
      }
      const result = await callBotApi(
        fetchImpl,
        token,
        deadlineMs,
        "getUpdates",
        payload,
      )
      if (!Array.isArray(result)) {
        throw new TelegramTransportError()
      }
      const receipts: TelegramUpdateReceipt[] = []
      for (const value of result) {
        const receipt = normalizeUpdate(value)
        if (receipt === undefined) {
          // One untrusted element poisons the page: a half page could make
          // the consumer skip an id it never saw.
          throw new TelegramTransportError()
        }
        receipts.push(receipt)
      }
      return receipts
    },

    async sendMessage(input) {
      if (
        typeof input.chatId !== "string" ||
        !CHAT_ID_PATTERN.test(input.chatId) ||
        Number(input.chatId) > CHAT_ID_MAX
      ) {
        throw new TelegramInputError("chat id")
      }
      // The text arrives prepared by the MarkdownV2 renderer (a later slice);
      // this transport only checks the Bot API length contract.
      if (
        typeof input.text !== "string" ||
        input.text.length < 1 ||
        input.text.length > 4096
      ) {
        throw new TelegramInputError("text length")
      }
      const result = await callBotApi(
        fetchImpl,
        token,
        deadlineMs,
        "sendMessage",
        {
          chat_id: Number(input.chatId),
          text: input.text,
          parse_mode: "MarkdownV2",
          link_preview_options: { is_disabled: true },
        },
      )
      if (
        !isPlainObject(result) ||
        positiveInteger(result.message_id, Number.MAX_SAFE_INTEGER) ===
          undefined
      ) {
        throw new TelegramTransportError()
      }
    },
  }
}
