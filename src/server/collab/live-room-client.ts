/**
 * The app-side client of the live-room channel (CIN-89): one signed read to
 * the collab hub over the fixed path of `live-room-rpc`. The destination comes
 * only from build-time configuration — never from a tool argument, an
 * identity, a user header or the response — and is frozen into one absolute
 * http(s) endpoint with no credentials, query or fragment. The request carries
 * exactly the signed canonical bytes and the MAC header produced by
 * `signLiveRoomRpc`; nothing the outside world supplied rides along.
 *
 * A room state is accepted only as the pair the hub really answers: 200 with
 * the ok body, 404 with `room-absent`, 403 with `forbidden`, 401 with a
 * rejection (one reason slug) or `expired`. The same JSON on any other status
 * — 200 or 502 from an intermediate, a silence, a redirect — is a transport
 * failure, never a room state: an absent room makes the caller fall back to
 * the canonical text, so only a real 404 may claim it. `forbidden` is its own
 * state so the MCP layer can turn it into a refusal without leaking
 * authorization detail. The ok content is capped at
 * `LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS` UTF-16 units, and the whole body at
 * `LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES`, enforced before the rest of an
 * oversized body is consumed.
 *
 * The read outcome is a small discriminated state, never a thrown transport
 * detail, and the caller's `cancelled` and the local `timeout` stay
 * distinguishable from `transport-error`. The fetch call happens once — no
 * automatic retry — under the caller's signal and a local deadline shorter
 * than the signed window. Nothing here logs: no content, no secret and no
 * body ever reaches an output channel.
 *
 * A write reuses the destination, dispatch, signal, nonce, deadline, budgets
 * and no-retry of the read. Its input is derived from the write branch of
 * `LiveRoomRpcSignInput` (minus the client-managed clock, nonce, secret and
 * action) and handed to the signer whole: the client never rebuilds the
 * envelope by hand, so metadata added to the write envelope later travels
 * untouched. A write `ok` is 200 with the strict `{status:"ok", result}` body
 * — the command's plain response object, passed through uninterpreted — and a
 * domain refusal is `{status:"error", code, key}` on exactly the status its
 * AppError uses, kept as code + HTTP status + i18n key so the app can
 * reconstitute its error classes. The read pairs (`room-absent`, `forbidden`,
 * `rejected`, `expired`) keep their strict semantics here; a 404 only reads as
 * absence when the hub confirmed `room-absent` — a 404 `NOT_FOUND` is a
 * business error, and an oversized or malformed result is a transport
 * failure, never an excuse to fall back or to write a second time.
 */
import * as z from "zod"
import {
  LIVE_ROOM_RPC_MIN_SECRET_BYTES,
  LIVE_ROOM_RPC_PATH,
  type LiveRoomRpcRejectReason,
  type LiveRoomRpcSecret,
  type LiveRoomRpcSignInput,
  type LiveRoomTargetKind,
  signLiveRoomRpc,
} from "./live-room-rpc"

/** Lifetime given to a signed read; the hub caps the window at 30 s. */
export const LIVE_ROOM_CLIENT_WINDOW_MS = 10_000
/** Local deadline for one fetch; it fires before the signed window closes. */
export const LIVE_ROOM_CLIENT_TIMEOUT_MS = 7_500
/** The ceiling a caller may shorten the deadline to, never lengthen past. */
export const LIVE_ROOM_CLIENT_MAX_TIMEOUT_MS = LIVE_ROOM_CLIENT_WINDOW_MS
/** Domain ceiling for an ok body's content, in UTF-16 units. */
export const LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS = 200_000
/**
 * Response budget for the read: the 200.000-unit text ceiling costs at most
 * six UTF-8 bytes per unit once JSON-escaped (1.200.000), plus framing. The
 * request-side budget stays in `live-room-rpc`.
 */
export const LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES = 1_250_000
/**
 * Response budget for a write: the same worst-case body (200.000 units at six
 * escaped bytes each) plus room for the envelope and for the domain returning
 * body and metadata in one result object. An answer over this is refused
 * before the rest of it is consumed, never trusted and never retried.
 */
export const LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES = 1_500_000

/** The two reasons a client refuses to exist; a bad config is never a miss. */
const CLIENT_CONFIG_REASONS = ["url", "secret"] as const
export type LiveRoomClientConfigReason = (typeof CLIENT_CONFIG_REASONS)[number]
/** Thrown synchronously by `createLiveRoomClient`: a slug, never the value. */
export interface LiveRoomClientConfigRefusal {
  reason: LiveRoomClientConfigReason
}
export function isLiveRoomClientConfigRefusal(
  value: unknown,
): value is LiveRoomClientConfigRefusal {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "reason") &&
    CLIENT_CONFIG_REASONS.includes(
      (value as LiveRoomClientConfigRefusal).reason,
    )
  )
}

const HASH_PATTERN = /^[a-f0-9]{64}$/
const DECLARED_LENGTH_PATTERN = /^\d{1,15}$/

/** The hub's rejection slugs, mirrored from the protocol type. */
const REJECT_REASONS: [LiveRoomRpcRejectReason, ...LiveRoomRpcRejectReason[]] =
  ["mac", "replayed", "secret", "shape", "size"]

/**
 * The bodies of the read protocol, each strict: an extra field the contract
 * does not carry, an unknown status or a non-lowercase hex hash makes the
 * pair malformed. Authorization detail never leaves the 403 body, and a
 * `transport-error` body is deliberately outside the contract.
 */
const okBodySchema = z
  .object({
    content: z.string(),
    contentHash: z.string().regex(HASH_PATTERN),
    status: z.literal("ok"),
  })
  .strict()
const forbiddenBodySchema = z
  .object({ status: z.literal("forbidden") })
  .strict()
const authBodySchema = z.discriminatedUnion("status", [
  z
    .object({
      reason: z.enum(REJECT_REASONS),
      status: z.literal("rejected"),
    })
    .strict(),
  z.object({ status: z.literal("expired") }).strict(),
])
const absentBodySchema = z.object({ status: z.literal("room-absent") }).strict()

/** The codes the domain commands' AppErrors answer with, and the only HTTP
 * status each one may arrive on; any other pairing is malformed. */
const DOMAIN_ERROR_CODES = [
  "VALIDATION",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "TIMEOUT",
] as const
export type LiveRoomDomainErrorCode = (typeof DOMAIN_ERROR_CODES)[number]
const DOMAIN_ERROR_STATUS: Record<LiveRoomDomainErrorCode, number> = {
  CONFLICT: 409,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  RATE_LIMITED: 429,
  TIMEOUT: 504,
  UNAUTHORIZED: 401,
  VALIDATION: 400,
}
/** A domain error carries a textual i18n key, never prose. */
const ERROR_KEY_PATTERN = /^errors\.[A-Za-z0-9._-]+$/

/**
 * The write bodies: an ok answer carries the command's plain response object
 * under `result` (passed through uninterpreted, so a future command field
 * needs no client change), and a domain refusal carries the code, the i18n
 * key and nothing else. Both are strict, so a read ok body never parses as a
 * write ok and a write ok body never parses as a read ok.
 */
const writeOkBodySchema = z
  .object({
    result: z.object({}).passthrough(),
    status: z.literal("ok"),
  })
  .strict()
const domainErrorBodySchema = z
  .object({
    code: z.enum(DOMAIN_ERROR_CODES),
    key: z.string().regex(ERROR_KEY_PATTERN),
    status: z.literal("error"),
  })
  .strict()

/** The build-time configuration: a trusted origin and the hub secret. */
export interface LiveRoomClientConfig {
  /** Absolute http(s) base; no credentials, query or fragment. */
  baseUrl: string
  secret: LiveRoomRpcSecret | null | undefined
}

export interface LiveRoomClientOptions {
  /** Injectable transport; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** Injectable clock for the signed window; defaults to `Date.now`. */
  nowMs?: () => number
  /** Shortens the local deadline; clamped to `1..MAX_TIMEOUT_MS`. */
  timeoutMs?: number
}

/** Who is asking and for which record; identities go inside the MAC. */
export interface LiveRoomReadInput {
  credentialId: string
  /** The caller's cancellation, reused as-is; abort is never a miss. */
  signal?: AbortSignal
  target: { id: string; kind: LiveRoomTargetKind }
  userId: string
  workspaceId: string
}

/**
 * The discriminated read result: the hub's paired states pass through
 * unchanged, `forbidden` is its own state for the caller to refuse with, and
 * the client's two lifetime states (caller abort, local deadline) are
 * distinguishable from each other and from `transport-error`, which covers
 * fetch failure, redirect refusal, a status/body pair outside the contract,
 * an oversized body, an over-cap text or a hash-mismatched response. The body
 * never travels on a non-`ok` state.
 */
export type LiveRoomReadResult =
  | { status: "ok"; content: string; contentHash: string }
  | { status: "room-absent" }
  | { status: "forbidden" }
  | { status: "rejected"; reason: LiveRoomRpcRejectReason }
  | { status: "expired" }
  | { status: "cancelled" }
  | { status: "timeout" }
  | { status: "transport-error" }

/**
 * What a caller hands to `write`: the write branch of the signer's input
 * minus the client-managed clock, nonce, secret and action, plus the optional
 * cancellation. Derived, never restated — when the write envelope grows
 * metadata fields, they are part of this input automatically and ride to the
 * signer through the spread, unsigned-by-hand and untampered.
 */
export type LiveRoomWriteInput = Omit<
  Extract<LiveRoomRpcSignInput, { action: "write" }>,
  "action" | "expiresAtMs" | "issuedAtMs" | "nonce" | "secret"
> & { signal?: AbortSignal }

/**
 * The discriminated write result: the command's response object on `ok`; a
 * domain refusal as `domain-error` keeping the code, the HTTP status it
 * arrived on and the i18n key, so the app reconstitutes its error classes;
 * the read's protocol states with their strict pair semantics; and the three
 * lifetime states. Absence is only ever the hub-confirmed 404 `room-absent`;
 * a 404 `NOT_FOUND` is `domain-error`, and nothing else becomes absence.
 */
export type LiveRoomWriteResult =
  | { status: "ok"; result: Record<string, unknown> }
  | {
      status: "domain-error"
      code: LiveRoomDomainErrorCode
      httpStatus: number
      key: string
    }
  | { status: "room-absent" }
  | { status: "forbidden" }
  | { status: "rejected"; reason: LiveRoomRpcRejectReason }
  | { status: "expired" }
  | { status: "cancelled" }
  | { status: "timeout" }
  | { status: "transport-error" }

export interface LiveRoomClient {
  /** One signed read; never retries, never throws for a remote state. */
  read(input: LiveRoomReadInput): Promise<LiveRoomReadResult>
  /** One signed write; never retries, so a lost answer is never rewritten. */
  write(input: LiveRoomWriteInput): Promise<LiveRoomWriteResult>
}

/** The clock, nonce and secret the client itself attaches when signing; the
 * per-operation fields arrive through `send`'s factory, branch-correlated. */
interface ManagedSignFields {
  expiresAtMs: number
  issuedAtMs: number
  nonce: string
  secret: LiveRoomRpcSecret | null | undefined
}
/** The states dispatch itself can end on, shared by read and write. */
type LifetimeState = Extract<
  LiveRoomWriteResult,
  { status: "cancelled" | "timeout" | "transport-error" }
>

/**
 * Freezes the configuration into one endpoint. A base that is not absolute
 * http(s), or that carries a path prefix, credentials, a query or a fragment,
 * is refused with `{ reason: "url" }`; a missing, empty or too-short secret
 * with `{ reason: "secret" }`. The values are never echoed in the refusal.
 */
export function createLiveRoomClient(
  config: LiveRoomClientConfig,
  options: LiveRoomClientOptions = {},
): LiveRoomClient {
  const endpoint = fixedEndpoint(config.baseUrl)
  if (!endpoint) throw { reason: "url" } satisfies LiveRoomClientConfigRefusal
  const destination: string = endpoint
  const fetchFn = options.fetch ?? globalThis.fetch
  if (typeof fetchFn !== "function")
    throw { reason: "url" } satisfies LiveRoomClientConfigRefusal
  if (!secretUsable(config.secret))
    throw { reason: "secret" } satisfies LiveRoomClientConfigRefusal
  const nowMs = options.nowMs ?? (() => Date.now())
  const timeoutMs = clampTimeout(options.timeoutMs)

  /**
   * The one dispatch both operations share: sign, send the exact signed bytes
   * once, then consume the answer under the very same deadline, caller signal
   * and listener that produced it — the timer is disarmed and the caller
   * detached only after the body stream is done, because a hub that ships
   * headers and stalls the body is still inside the window. The lifetime
   * classes stay visible when the reader surfaces the abort as a stream
   * failure: an aborted deadline is `timeout` and an aborted caller is
   * `cancelled`, never `transport-error` and never an absence.
   */
  async function guarded<T>(
    signInput: (managed: ManagedSignFields) => LiveRoomRpcSignInput,
    caller: AbortSignal | undefined,
    consume: (response: Response) => Promise<T | typeof BODY_FAILED>,
  ): Promise<T | LifetimeState> {
    const now = nowMs()
    const signed = await signLiveRoomRpc(
      signInput({
        expiresAtMs: now + LIVE_ROOM_CLIENT_WINDOW_MS,
        issuedAtMs: now,
        nonce: crypto.randomUUID(),
        secret: config.secret,
      }),
    )
    // The exact signed bytes and the two headers they were computed with —
    // no caller header, credential or cookie rides along.
    const request = new Request(destination, {
      body: new Uint8Array(await signed.arrayBuffer()),
      headers: signed.headers,
      method: "POST",
    })
    const controller = new AbortController()
    let timedOut = false
    const abortFromCaller = () => controller.abort()
    if (caller) {
      if (caller.aborted) return { status: "cancelled" }
      caller.addEventListener("abort", abortFromCaller, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const lifetime = (): LifetimeState => {
      if (caller?.aborted) return { status: "cancelled" }
      if (timedOut) return { status: "timeout" }
      return TRANSPORT
    }
    try {
      // One call, redirects refused: a relocated endpoint is a transport
      // failure, never something to follow with the MAC in hand.
      const response = await fetchFn(request, {
        redirect: "error",
        signal: controller.signal,
      })
      const classified = await consume(response)
      return classified === BODY_FAILED ? lifetime() : classified
    } catch {
      return lifetime()
    } finally {
      clearTimeout(timer)
      caller?.removeEventListener("abort", abortFromCaller)
    }
  }

  return {
    async read(input: LiveRoomReadInput): Promise<LiveRoomReadResult> {
      return guarded(
        (managed) => ({
          ...managed,
          action: "read",
          credentialId: input.credentialId,
          target: input.target,
          userId: input.userId,
          workspaceId: input.workspaceId,
        }),
        input.signal,
        classify,
      )
    },
    async write(input: LiveRoomWriteInput): Promise<LiveRoomWriteResult> {
      // The fields ride to the signer as they arrived, whole and untouched:
      // no hand-rebuilding here, so envelope metadata added later is signed
      // without a client change.
      const { signal, ...fields } = input
      return guarded(
        (managed) => ({ ...fields, ...managed, action: "write" }),
        signal,
        classifyWrite,
      )
    },
  }
}

const TRANSPORT: { status: "transport-error" } = { status: "transport-error" }

/** The body stream broke mid-read; the lifetime (or transport, with neither
 * abort nor deadline) decides what that means. */
const BODY_FAILED: unique symbol = Symbol("body-failed")

/**
 * Accepts only the pairs the hub writes: 200/ok, 403/forbidden, 401 with a
 * rejection or expiry body, 404/room-absent. The size budget is checked
 * before the body is consumed, so an oversized answer fails while its rest is
 * still unread. Anything outside a pair is `transport-error` — the same body
 * on another status never becomes a room state.
 */
async function classify(
  response: Response,
): Promise<LiveRoomReadResult | typeof BODY_FAILED> {
  const declared = response.headers.get("content-length")
  if (declared !== null) {
    if (!DECLARED_LENGTH_PATTERN.test(declared)) return TRANSPORT
    if (Number.parseInt(declared, 10) > LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES) {
      await discard(response)
      return TRANSPORT
    }
  }
  const text = await readBodyCapped(
    response.body,
    LIVE_ROOM_CLIENT_MAX_RESPONSE_BYTES,
  )
  if (text === null) return BODY_FAILED
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(text)
  } catch {
    return TRANSPORT
  }
  switch (response.status) {
    case 200: {
      const parsed = okBodySchema.safeParse(parsedJson)
      if (!parsed.success) return TRANSPORT
      if (parsed.data.content.length > LIVE_ROOM_CLIENT_MAX_CONTENT_UNITS)
        return TRANSPORT
      // The hash must belong to the bytes actually received: a response that
      // pairs this content with another hash is a tampered response.
      const digest = toHex(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            encodeUtf8(parsed.data.content),
          ),
        ),
      )
      if (digest !== parsed.data.contentHash) return TRANSPORT
      return {
        content: parsed.data.content,
        contentHash: parsed.data.contentHash,
        status: "ok",
      }
    }
    case 401: {
      const parsed = authBodySchema.safeParse(parsedJson)
      if (!parsed.success) return TRANSPORT
      return parsed.data.status === "expired"
        ? { status: "expired" }
        : { reason: parsed.data.reason, status: "rejected" }
    }
    case 403:
      return forbiddenBodySchema.safeParse(parsedJson).success
        ? { status: "forbidden" }
        : TRANSPORT
    case 404:
      return absentBodySchema.safeParse(parsedJson).success
        ? { status: "room-absent" }
        : TRANSPORT
    default:
      return TRANSPORT
  }
}

/**
 * The write contract: a domain-error body is accepted only on the status its
 * code uses (anything else is an inconsistent answer, not a refusal); the
 * read's protocol pairs keep their strict bodies; 200 must carry the write
 * `result` object — a read ok body or any other shape is a transport failure,
 * never a write and never an absence. The budget is checked before the body
 * is consumed, so an oversized result fails while its rest is still unread.
 */
async function classifyWrite(
  response: Response,
): Promise<LiveRoomWriteResult | typeof BODY_FAILED> {
  const declared = response.headers.get("content-length")
  if (declared !== null) {
    if (!DECLARED_LENGTH_PATTERN.test(declared)) return TRANSPORT
    if (
      Number.parseInt(declared, 10) > LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES
    ) {
      await discard(response)
      return TRANSPORT
    }
  }
  const text = await readBodyCapped(
    response.body,
    LIVE_ROOM_CLIENT_WRITE_MAX_RESPONSE_BYTES,
  )
  if (text === null) return BODY_FAILED
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(text)
  } catch {
    return TRANSPORT
  }
  const domain = domainErrorBodySchema.safeParse(parsedJson)
  if (domain.success) {
    return DOMAIN_ERROR_STATUS[domain.data.code] === response.status
      ? {
          code: domain.data.code,
          httpStatus: response.status,
          key: domain.data.key,
          status: "domain-error",
        }
      : TRANSPORT
  }
  switch (response.status) {
    case 200: {
      const parsed = writeOkBodySchema.safeParse(parsedJson)
      if (!parsed.success) return TRANSPORT
      return { result: parsed.data.result, status: "ok" }
    }
    case 401: {
      const parsed = authBodySchema.safeParse(parsedJson)
      if (!parsed.success) return TRANSPORT
      return parsed.data.status === "expired"
        ? { status: "expired" }
        : { reason: parsed.data.reason, status: "rejected" }
    }
    case 403:
      return forbiddenBodySchema.safeParse(parsedJson).success
        ? { status: "forbidden" }
        : TRANSPORT
    case 404:
      // Only the confirmed `room-absent` body makes a write miss; a 404 with
      // no contract body is a malformed answer, not a legacy fallback.
      return absentBodySchema.safeParse(parsedJson).success
        ? { status: "room-absent" }
        : TRANSPORT
    default:
      return TRANSPORT
  }
}

/**
 * Builds the one endpoint this client can talk to: the configured origin plus
 * the fixed RPC path — a base that carries a path prefix, credentials, a
 * query or a fragment would displace that endpoint and is refused.
 */
function fixedEndpoint(baseUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
  if (parsed.username !== "" || parsed.password !== "") return null
  if (parsed.search !== "" || parsed.hash !== "") return null
  // The hub verifies the one fixed path; a base path would displace it.
  if (parsed.pathname !== "/" && parsed.pathname !== "") return null
  return `${parsed.origin}${LIVE_ROOM_RPC_PATH}`
}

function secretUsable(secret: LiveRoomRpcSecret | null | undefined): boolean {
  const bytes =
    typeof secret === "string"
      ? encoder.encode(secret)
      : secret instanceof Uint8Array
        ? secret
        : null
  return bytes !== null && bytes.byteLength >= LIVE_ROOM_RPC_MIN_SECRET_BYTES
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return LIVE_ROOM_CLIENT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs)) return LIVE_ROOM_CLIENT_TIMEOUT_MS
  return Math.min(
    Math.max(1, Math.floor(timeoutMs)),
    LIVE_ROOM_CLIENT_MAX_TIMEOUT_MS,
  )
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // A stream that will not cancel holds nothing the caller may reuse.
  }
}

const encoder = new TextEncoder()
function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(text)
}

/** Reads the response under the budget; breaks and oversize are one failure. */
async function readBodyCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string | null> {
  if (!stream) return ""
  let reader: ReadableStreamDefaultReader<Uint8Array>
  try {
    reader = stream.getReader()
  } catch {
    return null
  }
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } catch {
    await reader.cancel().catch(() => {})
    return null
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function toHex(bytes: Uint8Array): string {
  let out = ""
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0")
  return out
}
