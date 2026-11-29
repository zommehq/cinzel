/**
 * The Cinzel webhook signature scheme (DJA-383), shared by the sender
 * (`commands/webhook-delivery.ts`) and by receivers, who may copy this file:
 * it only needs WebCrypto (`globalThis.crypto.subtle`), no server import.
 *
 * Every delivery carries
 *   Cinzel-Webhook-Timestamp: <unix seconds>
 *   Cinzel-Webhook-Signature: v1=<hex HMAC-SHA256(secret, `${timestamp}.${rawBody}`)>
 * where `secret` is the whole `whsec_…` string as UTF-8 bytes and `rawBody`
 * is the exact request body, before any JSON parsing. A receiver recomputes
 * the HMAC, compares in constant time, and refuses a timestamp outside its
 * tolerance (default 300 s), which bounds the replay window. The header may
 * hold several comma-separated `v1=` entries; any match is accepted.
 */

export const WEBHOOK_TIMESTAMP_HEADER = "Cinzel-Webhook-Timestamp"
export const WEBHOOK_SIGNATURE_HEADER = "Cinzel-Webhook-Signature"
export const WEBHOOK_SIGNATURE_VERSION = "v1"
export const WEBHOOK_DEFAULT_TOLERANCE_SECONDS = 300

const encoder = new TextEncoder()

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
}

/** Lowercase hex HMAC-SHA256 of `${timestamp}.${rawBody}` under `secret`. */
export async function signCinzelWebhook(input: {
  rawBody: string
  secret: string
  timestamp: number
}): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(input.secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  )
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${input.timestamp}.${input.rawBody}`),
  )
  return toHex(mac)
}

/** Equal-length strings compared without an early exit. */
function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return diff === 0
}

type HeaderSource =
  | Headers
  | Record<string, string | string[] | null | undefined>

function readHeader(headers: HeaderSource, name: string): string | null {
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name)
  }
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue
    if (Array.isArray(value)) return value.join(",")
    return value ?? null
  }
  return null
}

export type WebhookVerification =
  | { ok: true }
  | { ok: false; reason: "missing" | "stale" | "bad_signature" }

/**
 * Reference verifier for receivers: `ok` when the timestamp is within
 * `toleranceSeconds` of `now` and one `v1=` signature matches the body.
 * `missing` covers absent or malformed headers.
 */
export async function verifyCinzelWebhook(input: {
  headers: HeaderSource
  now?: Date
  rawBody: string
  secret: string
  toleranceSeconds?: number
}): Promise<WebhookVerification> {
  const timestampHeader = readHeader(
    input.headers,
    WEBHOOK_TIMESTAMP_HEADER,
  )?.trim()
  const signatureHeader = readHeader(input.headers, WEBHOOK_SIGNATURE_HEADER)
  if (
    !timestampHeader ||
    !signatureHeader ||
    !/^\d{1,12}$/.test(timestampHeader)
  ) {
    return { ok: false, reason: "missing" }
  }
  const candidates = signatureHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${WEBHOOK_SIGNATURE_VERSION}=`))
    .map((part) =>
      part.slice(WEBHOOK_SIGNATURE_VERSION.length + 1).toLowerCase(),
    )
  if (candidates.length === 0) return { ok: false, reason: "missing" }
  const timestamp = Number(timestampHeader)
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000)
  // A NaN, infinite or negative tolerance would skip or break the replay
  // check: fall back to the default.
  const requested = input.toleranceSeconds
  const tolerance =
    requested !== undefined && Number.isFinite(requested) && requested >= 0
      ? requested
      : WEBHOOK_DEFAULT_TOLERANCE_SECONDS
  if (Math.abs(nowSeconds - timestamp) > tolerance) {
    return { ok: false, reason: "stale" }
  }
  const expected = await signCinzelWebhook({
    rawBody: input.rawBody,
    secret: input.secret,
    timestamp,
  })
  let matched = false
  for (const candidate of candidates) {
    // Every candidate is compared, so the time taken does not tell which.
    if (constantTimeEqual(candidate, expected)) matched = true
  }
  return matched ? { ok: true } : { ok: false, reason: "bad_signature" }
}
