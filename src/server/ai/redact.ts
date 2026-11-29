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
