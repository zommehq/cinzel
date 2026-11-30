import { ExternalUrlError, normalizeExternalUrl } from "@/lib/url-redaction"

const TRUNCATION_MARKER = "…[truncated]"
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi
const TRAILING_URL_PUNCTUATION = /([.,!?;:)\]}]+)$/
const ASCII_WHITESPACE = String.raw`[\u0000-\u0020\u007F]`
const ASCII_CONTROL = String.raw`[\u0000-\u001F\u007F]`
const BEARER_MARKER = String.raw`\bb${ASCII_WHITESPACE}*e${ASCII_WHITESPACE}*a${ASCII_WHITESPACE}*r${ASCII_WHITESPACE}*e${ASCII_WHITESPACE}*r`
const BEARER_TOKEN_CHARACTER = String.raw`[^\s,;"'&?#]`
const BEARER_SEPARATOR = String.raw`(${ASCII_WHITESPACE}+|%20|\+)`
const BEARER_CONTROL_CONTINUATION = `(?=${BEARER_TOKEN_CHARACTER}{8,})(?=${BEARER_TOKEN_CHARACTER}*[0-9])${BEARER_TOKEN_CHARACTER}+`
const SPLIT_BEARER_CREDENTIAL_PATTERN = new RegExp(
  `${BEARER_MARKER}${BEARER_SEPARATOR}${BEARER_TOKEN_CHARACTER}+${ASCII_CONTROL}+${BEARER_CONTROL_CONTINUATION}`,
  "gi",
)
const BEARER_CREDENTIAL_PATTERN = new RegExp(
  `${BEARER_MARKER}${BEARER_SEPARATOR}${BEARER_TOKEN_CHARACTER}+`,
  "gi",
)

function redactString(input: string): string {
  const withSplitBearerRedacted = input.replace(
    SPLIT_BEARER_CREDENTIAL_PATTERN,
    (_match, separator: string) => {
      if (separator === "%20") return "Bearer%20REDACTED"
      if (separator === "+") return "Bearer+REDACTED"
      return "Bearer [redacted]"
    },
  )
  const withRedactedBearer = withSplitBearerRedacted.replace(
    BEARER_CREDENTIAL_PATTERN,
    (_match, separator: string) => {
      if (separator === "%20") return "Bearer%20REDACTED"
      if (separator === "+") return "Bearer+REDACTED"
      return "Bearer [redacted]"
    },
  )
  const withRedactedUrls = withRedactedBearer.replace(
    URL_PATTERN,
    (candidate) => {
      const trailing = candidate.match(TRAILING_URL_PUNCTUATION)?.[1] ?? ""
      const url = trailing ? candidate.slice(0, -trailing.length) : candidate
      try {
        return `${normalizeExternalUrl(url)}${trailing}`
      } catch (error) {
        if (error instanceof ExternalUrlError) return `[redacted]${trailing}`
        throw error
      }
    },
  )

  return withRedactedUrls
    .replace(/\b(?:sk-|egk_)[^\s,;"']*/gi, "[redacted]")
    .replace(
      /\b(key|token|secret|password)\s*([=:])\s*[^\s&;,"']{16,}/gi,
      "$1$2[redacted]",
    )
}

export function redactForAudit(value: unknown): unknown {
  const seen = new WeakMap<object, unknown>()

  const visit = (current: unknown): unknown => {
    if (typeof current === "string") return redactString(current)
    if (current === null || typeof current !== "object") return current

    const prior = seen.get(current)
    if (prior !== undefined) return prior

    if (Array.isArray(current)) {
      const result: unknown[] = []
      seen.set(current, result)
      for (const item of current) result.push(visit(item))
      return result
    }

    const prototype = Object.getPrototypeOf(current)
    if (prototype !== Object.prototype && prototype !== null) return current

    const result: Record<string, unknown> =
      prototype === null ? Object.create(null) : {}
    seen.set(current, result)
    for (const [key, child] of Object.entries(current)) {
      result[key] = visit(child)
    }
    return result
  }

  return visit(value)
}

export function truncateForAudit(json: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return ""
  const limit = Math.floor(max)
  if (json.length <= limit) return json
  if (limit <= TRUNCATION_MARKER.length) {
    return TRUNCATION_MARKER.slice(0, limit)
  }
  return `${json.slice(0, limit - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
}

/**
 * Minimum length for an exact-match key to be treated as a credential.
 * Shorter values are treated as ordinary text: too short to carry one
 * replacement marker without rewriting unrelated prose.
 */
export const MIN_REDACTABLE_KEY_LENGTH = 8

/**
 * Minimum length for a retained run that matches a key prefix to count as a
 * sensitive fragment. A stream that ended cleanly cannot have cut a key
 * inside a shorter run without losing the rest of the answer, so a clean end
 * releases runs below this size as the ordinary text they are; runs of this
 * size or larger may be the start of a key and go out redacted on every
 * path.
 */
export const MIN_SENSITIVE_KEY_PREFIX_LENGTH = 5

/**
 * Distinct, longest-first list of keys long enough to guard. The longest key
 * is tried first so a key that contains another cannot mask it.
 */
function activeKeyValues(keys: readonly string[]): string[] {
  const active = [
    ...new Set(keys.filter((key) => key.length >= MIN_REDACTABLE_KEY_LENGTH)),
  ]
  active.sort((a, b) => b.length - a.length)
  return active
}

/**
 * Replaces every literal occurrence of a configured AI key with a fixed marker.
 * Pure: the keys are injected, never read from the environment.
 */
export function redactAiSecrets(text: string, keys: readonly string[]): string {
  const active = activeKeyValues(keys)
  if (active.length === 0) return text
  let redacted = text
  for (const key of active) {
    redacted = redacted.split(key).join("[redacted]")
  }
  return redacted
}

export interface AiSecretStreamRedactor {
  /**
   * Feed a text delta; returns the safe part of it that may be emitted now.
   * The tail that may still carry a prefix of a key is held back.
   */
  push: (delta: string) => string
  /**
   * End of the stream on an error or a cancel: returns everything still held
   * back, fully redacted — every key prefix (length two or more) goes out as
   * `[redacted]`, because the stream may have cut the key at any point.
   */
  flush: () => string
  /**
   * Clean end of the stream: returns everything still held back. A run that
   * matches a key prefix of `MIN_SENSITIVE_KEY_PREFIX_LENGTH` characters or
   * more (and every whole key) goes out as `[redacted]`; a shorter run is
   * indistinguishable from an ordinary sentence ending and goes out as the
   * text it is, so the released answer matches what the run stores.
   */
  flushAtCleanEnd: () => string
  /**
   * Boundary: returns the safe part of the tail that may be emitted now —
   * the text before the earliest key prefix — and keeps the rest in the
   * state, so a continuation of the same id that completes a key resolves
   * it. The client never sees anything that could still be a key start.
   */
  flushForBoundary: () => string
  /** True while the tail that may still carry a key prefix is held back. */
  hasPending: () => boolean
}

/**
 * Streaming exact-key redaction. Holds back the tail buffer of the largest
 * key minus one character so a key split across chunks (or arriving inside a
 * single delta) never reaches the client unredacted; the final flush is
 * immediate, so the stream is not delayed by the buffer. The buffer also
 * refuses to emit any character that could be the start of a key prefix of
 * length two or more; shorter prefixes can only ever be the first character
 * of an ordinary word and are left alone (one such character is the only
 * residue left after the hold-back ends).
 *
 * Three releases of the retained tail exist. `push` emits the safe part of
 * every delta and keeps the rest. `flushForBoundary` emits the safe part of
 * the retained tail at a boundary event and keeps the rest, so a continuation
 * of the same id can still resolve a key that is in flight. `flush` is for
 * the end of a stream that did not end cleanly, and emits the whole retained
 * tail with every key prefix replaced by `[redacted]`; `flushAtCleanEnd` is
 * for the clean end, and releases a trailing run under the sensitive-prefix
 * size as the ordinary text it is.
 */
export function createAiSecretStreamRedactor(
  keys: readonly string[],
): AiSecretStreamRedactor {
  const active = activeKeyValues(keys)
  const maxKeyLength = active.reduce((max, key) => Math.max(max, key.length), 0)
  const tailLength = Math.max(0, maxKeyLength - 1)
  let pending = ""

  const earliestPrefixStart = (text: string, boundary: number): number => {
    for (let index = 0; index < boundary; index += 1) {
      for (const key of active) {
        const limit = Math.min(key.length, text.length - index)
        for (let length = 2; length <= limit; length += 1) {
          if (text.slice(index, index + length) === key.slice(0, length)) {
            return index
          }
        }
      }
    }
    return -1
  }

  const longestPrefixAt = (text: string, index: number): number => {
    let longest = 0
    for (const key of active) {
      const limit = Math.min(key.length, text.length - index)
      if (limit <= longest) continue
      let length = 0
      while (length < limit && text[index + length] === key[length]) {
        length += 1
      }
      longest = Math.max(longest, length)
    }
    return longest
  }

  // The emission of a retained tail that no longer needs to be kept. Runs
  // matching a key prefix of `sensitiveMin` characters or more (and full
  // keys) go out as `[redacted]`; every other character goes out unchanged.
  // Ordinary text is never lost — only characters that could be the start
  // of a key of a sensitive size are replaced.
  const retainedEmission = (text: string, sensitiveMin: number): string => {
    let emission = ""
    let maskedThrough = 0
    for (let index = 0; index < text.length; index += 1) {
      const length = longestPrefixAt(text, index)
      if (length < sensitiveMin) continue
      if (index >= maskedThrough) {
        emission += `${text.slice(maskedThrough, index)}[redacted]`
      }
      // A second match can start inside this one and extend beyond it.
      maskedThrough = Math.max(maskedThrough, index + length)
    }
    return emission + text.slice(maskedThrough)
  }

  return {
    push(delta: string): string {
      pending += delta
      if (pending.length <= tailLength) return ""
      let boundary = Math.max(0, pending.length - tailLength)
      const prefixStart = earliestPrefixStart(pending, boundary)
      if (prefixStart >= 0) boundary = prefixStart
      const emission = pending.slice(0, boundary)
      pending = pending.slice(boundary)
      return redactAiSecrets(emission, active)
    },
    flush(): string {
      const redacted = retainedEmission(pending, 2)
      pending = ""
      return redacted
    },
    flushAtCleanEnd(): string {
      const redacted = retainedEmission(
        pending,
        MIN_SENSITIVE_KEY_PREFIX_LENGTH,
      )
      pending = ""
      return redacted
    },
    flushForBoundary(): string {
      if (!pending) return ""
      const start = earliestPrefixStart(pending, pending.length)
      if (start < 0) {
        const emission = redactAiSecrets(pending, active)
        pending = ""
        return emission
      }
      const emission = redactAiSecrets(pending.slice(0, start), active)
      pending = pending.slice(start)
      return emission
    },
    hasPending(): boolean {
      return pending.length > 0
    },
  }
}

/**
 * Recursively replaces every string value in a provider-controlled value with
 * its exact-key-redacted form, so a key never rides into a serialized JSON
 * body from an object — the value is redacted before the JSON is built, which
 * is why this never emits a raw key inside a still-unparsed fragment.
 * Non-plain objects (class instances, Maps, Dates) and non-plain prototypes
 * pass through untouched, mirroring the audit redaction.
 */
export function redactProviderValues(
  value: unknown,
  keys: readonly string[],
): unknown {
  const seen = new WeakMap<object, unknown>()

  const visit = (current: unknown): unknown => {
    if (typeof current === "string") return redactAiSecrets(current, keys)
    if (current === null || typeof current !== "object") return current

    const prior = seen.get(current)
    if (prior !== undefined) return prior

    if (Array.isArray(current)) {
      const result: unknown[] = []
      seen.set(current, result)
      for (const item of current) result.push(visit(item))
      return result
    }

    const prototype = Object.getPrototypeOf(current)
    if (prototype !== Object.prototype && prototype !== null) return current

    const result: Record<string, unknown> = {}
    seen.set(current, result)
    for (const [key, child] of Object.entries(current)) {
      result[key] = visit(child)
    }
    return result
  }

  return visit(value)
}

const SSE_MODEL_MAX = 200

/**
 * The `model` field of an SSE chunk: stripped of the configured key values
 * and capped at 200 characters so a hostile or misconfigured model string
 * cannot bloat or leak into the stream.
 */
export function sanitizeSseModel(
  model: string,
  keys: readonly string[],
  max = SSE_MODEL_MAX,
): string {
  return truncateForAudit(redactAiSecrets(model, keys), max)
}

const DIAGNOSTIC_ARGUMENT_MAX = 2_000

/**
 * A diagnostic argument for the console: capped at `max` characters with CR
 * and LF escaped, so a provider error cannot smuggle raw line breaks into
 * the log and an unbounded body cannot drown the line.
 */
export function sanitizeDiagnosticText(
  text: string,
  max = DIAGNOSTIC_ARGUMENT_MAX,
): string {
  const escaped = text.replace(/\r/g, "\\r").replace(/\n/g, "\\n")
  return truncateForAudit(escaped, max)
}
