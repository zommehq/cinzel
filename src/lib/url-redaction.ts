const MAX_EXTERNAL_URL_LENGTH = 2048
const MAX_DECODE_DEPTH = 5
const MAX_NESTED_URL_DEPTH = 2
const MAX_PATH_DECODE_DEPTH = 5
const REDACTED = "REDACTED"

const SENSITIVE_PARAM_TOKENS = new Set([
  "auth",
  "apikey",
  "apitoken",
  "authorization",
  "code",
  "credential",
  "key",
  "hmacsignature",
  "password",
  "passwd",
  "pwd",
  "secret",
  "session",
  "sig",
  "signature",
  "token",
])

const HIGH_CONFIDENCE_CREDENTIAL_PATTERN =
  /(?:\bBearer\s+\S{8,}|\bghp_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bsk-[A-Za-z0-9_-]{8,}|\begk_[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)/i

export class ExternalUrlError extends Error {
  readonly key: "errors.artifact.urlInvalid" = "errors.artifact.urlInvalid"

  constructor() {
    super("errors.artifact.urlInvalid")
    this.name = "ExternalUrlError"
  }
}

function decodeFormComponent(raw: string): string {
  return new URLSearchParams(`value=${raw}`).get("value") ?? raw
}

function decodedVariants(raw: string, maxDepth = MAX_DECODE_DEPTH): string[] {
  const variants = [raw]
  let current = raw
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const decoded = decodeFormComponent(current)
    if (decoded === current) break
    variants.push(decoded)
    current = decoded
  }
  return variants
}

function parameterName(raw: string): string {
  return decodedVariants(raw).at(-1) ?? raw
}

function sensitiveName(raw: string): boolean {
  const normalized = parameterName(raw)
    .normalize("NFKC")
    .replace(/[\t\n\r]/g, "")
  const camelSeparated = normalized.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  const tokens = camelSeparated.match(/[\p{L}\p{N}]+/gu) ?? []
  return tokens.some((token) => SENSITIVE_PARAM_TOKENS.has(token.toLowerCase()))
}

function withoutAsciiControls(value: string, bearerSeparator: string): string {
  const characters = [...value]
  let result = ""
  for (let index = 0; index < characters.length; index += 1) {
    const previous = characters[index - 1] ?? ""
    const isWordCharacter = /[A-Za-z0-9_]/.test(previous)
    if (!isWordCharacter) {
      let cursor = index
      let spelling = ""
      let hadWhitespaceInsideWord = false

      for (const letter of "bearer") {
        while (cursor < characters.length) {
          const code = (characters[cursor] ?? "").charCodeAt(0)
          if (code > 32 && code !== 127) break
          hadWhitespaceInsideWord = true
          cursor += 1
        }
        const character = characters[cursor] ?? ""
        if (character.toLowerCase() !== letter) {
          spelling = ""
          break
        }
        spelling += character
        cursor += 1
      }

      if (spelling.length === 6) {
        let hadSeparator = false
        while (cursor < characters.length) {
          const code = (characters[cursor] ?? "").charCodeAt(0)
          if (code > 32 && code !== 127) break
          hadSeparator = true
          cursor += 1
        }
        result += spelling
        if (hadWhitespaceInsideWord || hadSeparator) result += bearerSeparator
        index = cursor - 1
        continue
      }
    }

    const character = characters[index] ?? ""
    const code = character.charCodeAt(0)
    if (code > 31 && code !== 127) result += character
  }
  return result
}

function credentialInspectionVariant(variant: string): string {
  return withoutAsciiControls(variant, " ")
}

function hasHighConfidenceCredential(
  raw: string,
  maxDepth = MAX_DECODE_DEPTH,
): boolean {
  return decodedVariants(raw, maxDepth).some((variant) => {
    return (
      HIGH_CONFIDENCE_CREDENTIAL_PATTERN.test(variant) ||
      HIGH_CONFIDENCE_CREDENTIAL_PATTERN.test(
        credentialInspectionVariant(variant),
      )
    )
  })
}

function encodeAtDepth(value: string, depth: number): string {
  let encoded = value
  for (let index = 0; index < depth; index += 1) {
    encoded = encodeURIComponent(encoded)
  }
  return encoded
}

function nestedUrl(value: string): { depth: number; url: string } | undefined {
  const variants = decodedVariants(value)
  for (let depth = 0; depth < variants.length; depth += 1) {
    const candidate = variants[depth]?.trim()
    if (candidate && /^https?:\/\//i.test(candidate)) {
      return { depth, url: candidate }
    }
  }
  const lastVariant = variants.at(-1) ?? value
  if (/^https?%(?:25)*3a(?:%(?:25)*2f|\/){2}/i.test(lastVariant.trim())) {
    throw new ExternalUrlError()
  }
  return undefined
}

function redactParameters(parameters: string, depth: number): string {
  return parameters
    .split(/[&;]/)
    .map((parameter) => {
      const equalsIndex = parameter.indexOf("=")
      if (equalsIndex === -1) {
        const decoded = parameterName(parameter)
        if (hasHighConfidenceCredential(parameter)) throw new ExternalUrlError()
        return decoded.includes("=") && sensitiveName(decoded)
          ? REDACTED
          : parameter
      }

      const name = parameter.slice(0, equalsIndex)
      const value = parameter.slice(equalsIndex + 1)
      if (hasHighConfidenceCredential(name)) throw new ExternalUrlError()
      if (sensitiveName(name) || hasHighConfidenceCredential(value)) {
        return `${name}=${REDACTED}`
      }

      const nested = nestedUrl(value)
      if (!nested) return parameter
      if (depth + nested.depth > MAX_NESTED_URL_DEPTH) {
        throw new ExternalUrlError()
      }

      const normalized = normalizeUrl(nested.url, depth + 1)
      return `${name}=${encodeAtDepth(normalized, nested.depth)}`
    })
    .join("&")
}

function normalizeUrl(value: string, depth: number): string {
  if (depth > MAX_DECODE_DEPTH) throw new ExternalUrlError()

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ExternalUrlError()
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new ExternalUrlError()
  }

  const pathEnd = value.search(/[?#]/)
  const path = pathEnd === -1 ? value : value.slice(0, pathEnd)
  if (hasHighConfidenceCredential(path, MAX_PATH_DECODE_DEPTH)) {
    throw new ExternalUrlError()
  }

  const fragmentIndex = value.indexOf("#")
  const beforeFragment =
    fragmentIndex === -1 ? value : value.slice(0, fragmentIndex)
  const fragment = fragmentIndex === -1 ? "" : value.slice(fragmentIndex + 1)
  const queryIndex = beforeFragment.indexOf("?")
  const redactedUrl =
    queryIndex === -1
      ? beforeFragment
      : `${beforeFragment.slice(0, queryIndex + 1)}${redactParameters(beforeFragment.slice(queryIndex + 1), depth)}`

  if (fragmentIndex === -1) {
    if (redactedUrl.length > MAX_EXTERNAL_URL_LENGTH)
      throw new ExternalUrlError()
    return redactedUrl
  }
  if (!fragment.includes("=") && hasHighConfidenceCredential(fragment)) {
    throw new ExternalUrlError()
  }
  const normalized = `${redactedUrl}#${redactParameters(fragment, depth)}`
  if (normalized.length > MAX_EXTERNAL_URL_LENGTH) throw new ExternalUrlError()
  return normalized
}

export function normalizeExternalUrl(input: string): string {
  const trimmed = input.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_EXTERNAL_URL_LENGTH) {
    throw new ExternalUrlError()
  }
  // Preserve a Bearer separator in the inspected representation before
  // stripping other ASCII controls from the literal URL.
  const value = withoutAsciiControls(trimmed, "%20")

  try {
    return normalizeUrl(value, 0)
  } catch (error) {
    if (error instanceof ExternalUrlError) throw error
    throw new ExternalUrlError()
  }
}
