/**
 * Origins liberados pelo Better Auth só em ENV=local: localhost (qualquer
 * porta) e IPs privados da LAN (`vite --host`). Better Auth aceita `*`.
 * Nunca aplicar fora de local — afrouxaria staging/produção.
 * Padrão: localhost e IPs privados da LAN, sem caminho de repositório externo.
 */
export const LOCAL_WILDCARD_ORIGINS = [
  "http://localhost:*",
  "http://127.0.0.1:*",
  "http://192.168.*:*",
  "http://10.*:*",
] as const

export function resolveTrustedOrigins(env: {
  APP_URL?: string
  ENV?: string
  TRUSTED_ORIGINS?: string
}): string[] {
  const origins = (env.TRUSTED_ORIGINS ?? env.APP_URL ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
  if (env.ENV === "local") {
    origins.push(...LOCAL_WILDCARD_ORIGINS)
  }
  return origins
}

/** `scheme://host[:port]` of a wildcard entry; `new URL` refuses `*`. */
const WILDCARD_ENTRY = /^([a-z][a-z0-9+.-]*):\/\/([^/:]+)(?::([^/]+))?$/i

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function parseIpv4(hostname: string): number[] | null {
  const match = IPV4.exec(hostname)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  return octets.every((octet) => octet <= 255) ? octets : null
}

/**
 * A wildcard host is only the LAN form `<octet>[.<octet>].*`: it matches
 * numeric IPv4 hosts whose leading octets equal the prefix, never a DNS name
 * that merely starts with `10.` or `192.168.` (SEC-F23-03). Any other host
 * pattern must match the hostname exactly.
 */
function hostMatches(hostname: string, pattern: string): boolean {
  if (!pattern.includes("*")) return hostname === pattern.toLowerCase()
  if (!pattern.endsWith(".*") || pattern.indexOf("*") !== pattern.length - 1) {
    return false
  }
  const prefix = pattern.slice(0, -2).split(".")
  if (prefix.length > 3 || !prefix.every((part) => /^\d{1,3}$/.test(part))) {
    return false
  }
  const octets = parseIpv4(hostname)
  return (
    octets !== null && prefix.every((part, index) => octets[index] === +part)
  )
}

function portMatches(url: URL, pattern: string | undefined): boolean {
  if (pattern === "*") return true
  // `url.port` is empty for the scheme default; an entry without a port
  // means exactly that.
  return url.port === (pattern ?? "")
}

/**
 * Whether a request `Origin` header matches one of the trusted origins,
 * including the `*` wildcards above. Matching is by URL field (`protocol`,
 * `hostname`, `port`), never by regex over the string, so a wildcard cannot
 * spill across the host boundary. Used by hand-rolled HTTP boundaries such
 * as `/mcp`, which sit outside the Better Auth handler and must apply the
 * same policy.
 */
export function isTrustedOrigin(
  origin: string,
  trusted: ReadonlyArray<string>,
): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.origin === "null") return false
  return trusted.some((entry) => {
    if (!entry.includes("*")) {
      try {
        return new URL(entry).origin === url.origin
      } catch {
        return false
      }
    }
    const match = WILDCARD_ENTRY.exec(entry)
    if (!match) return false
    const [, scheme, host, port] = match
    return (
      url.protocol === `${(scheme ?? "").toLowerCase()}:` &&
      hostMatches(url.hostname, host ?? "") &&
      portMatches(url, port)
    )
  })
}
