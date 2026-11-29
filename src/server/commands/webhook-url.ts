import { webhookUrlMax } from "@/lib/webhook-fields"
import type { AppEnv } from "@/server/env"
import { ValidationError } from "@/server/errors"

export type WebhookUrlEnv = Pick<AppEnv, "ENV" | "WEBHOOK_ALLOWED_HOSTS">

/** Hosts a local process may always reach, so tests and dev need no env. */
const LOCAL_HOSTS = ["localhost", "127.0.0.1"] as const

type AllowedHost = { host: string; port: string | null }

/**
 * `WEBHOOK_ALLOWED_HOSTS`: a comma list of `host` (any port) or `host:port`,
 * compared lowercase. A bracketed IPv6 literal (`[::1]`, `[::1]:8443`) is
 * accepted as written. Malformed entries match nothing (fail closed).
 * `ENV=local` only (DJA-612): outside it the EdgeR egress guard is the
 * egress policy, and the list is ignored.
 */
export function parseAllowedWebhookHosts(
  value: string | undefined,
): AllowedHost[] {
  if (!value) return []
  const hosts: AllowedHost[] = []
  for (const raw of value.split(",")) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(entry)
    if (!match?.[1]) continue
    const port = match[2] ?? null
    if (port !== null && (Number(port) < 1 || Number(port) > 65535)) continue
    hosts.push({
      host: match[1],
      port: port === null ? null : String(Number(port)),
    })
  }
  return hosts
}

function defaultPort(protocol: string): string {
  return protocol === "http:" ? "80" : "443"
}

/**
 * The destination the guard revalidates on every send must use one of the
 * manifest's `egress.ports`, which stay at the default `[443]` (DJA-612
 * fix): outside `ENV=local` any other port is refused at registration with
 * `errors.webhook.urlPortNotAllowed`.
 */
export function webhookPortAllowed(port: string, local: boolean): boolean {
  if (local) return true
  return port === "" || port === "443"
}

/**
 * Host shapes the EdgeR egress guard refuses with `EGRESS_BAD_TARGET`
 * (DJA-612 fix), ported from `parse_egress_host`/`parse_dns_name`
 * (`crates/edger-core/src/egress.rs`, 2026-10-30) to the WHATWG-normalized
 * hostname the `URL` already carries: a domain label holds only
 * `[a-z0-9-]` (1-63 characters, no leading or trailing hyphen), the name
 * is at most 253 characters after one trailing dot is stripped, and a last
 * label that is entirely numeric is not a name — the guard's `inet_aton`
 * path would take it, and a WHATWG hostname that is not a canonical
 * dotted address can carry no other `inet_aton` form (an all-numeric form
 * that is not a valid IPv4, such as `1.2.3.999`, does not even parse as a
 * `URL`). IP literals take the guard's other path (`inet_aton`/IPv6)
 * instead of the DNS-name grammar: they are never shape-refused there, so
 * they are classified, and `isInternalWebhookHost` applies that exact
 * classification. The `URL` layer has already lowercased the name and
 * puny-coded it.
 */
export function isGuardRejectedHostShape(hostname: string): boolean {
  // A canonical dotted IPv4 or a bracketed IPv6 literal is a valid host
  // for the guard's parser: the decision is the classification
  // (`isInternalWebhookHost`), not a shape refusal.
  if (IPV4_HOSTNAME.test(hostname)) return false
  if (hostname.startsWith("[") && hostname.endsWith("]")) return false
  const name = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname
  if (name.length === 0 || name.length > 253) return true
  const labels = name.split(".")
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return true
    if (label.startsWith("-") || label.endsWith("-")) return true
    if (!/^[a-z0-9-]+$/.test(label)) return true
  }
  // The guard's numeric path: a last label that is all digits would be an
  // `inet_aton` form, and the only one a WHATWG hostname can carry is the
  // canonical dotted address — everything else is `Invalid` there.
  const last = labels[labels.length - 1]
  return /^\d+$/.test(last)
}

/**
 * The non-public destination classes the registration policy refuses
 * outside `ENV=local` (DJA-612) — the same classes the EdgeR egress guard
 * classifies on every send: loopback, private (RFC 1918 / ULA `fc00::/7`),
 * link-local (`169.254/16`, `fe80::/10`), CGNAT `100.64/10`, unspecified,
 * multicast, broadcast, documentation, benchmarking and the reserved /
 * non-global ranges — plus `localhost`/`*.localhost`, a single-label name,
 * and a name ending in `.svc`, `.cluster.local` or `.internal`
 * (case-insensitive, ignoring one trailing dot).
 *
 * The IP tables are ported exactly from the guard's `classify_egress_ip`
 * and its `BLOCKED_V4`/`BLOCKED_V6` data (`crates/edger-core/src/egress.rs`,
 * 2026-10-30): the app must never register an IP literal the guard would
 * refuse. For IPv6 only global unicast (`2000::/3`) is public, with the
 * specific ranges inside it keeping their own entry; an IPv4-mapped
 * address (`::ffff:0:0/96`) is classified as its IPv4, as the guard does.
 * The hostname is the WHATWG-normalized one: `https://0x7f000001/` arrives
 * as `127.0.0.1`, `https://[::ffff:10.0.0.1]/` as `[::ffff:a00:1]`.
 */
export function isInternalWebhookHost(hostname: string): boolean {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const groups = ipv6Groups(hostname.slice(1, -1))
    // Unreachable in practice (the URL layer rejects a bad literal), but
    // fail closed on anything that does not parse as IPv6.
    return groups === null || !isPublicIpv6(groups)
  }
  const v4 = IPV4_HOSTNAME.exec(hostname)
  if (v4 !== null) {
    const parts = hostname.split(".").map(Number)
    const bits =
      ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
    return !isPublicIpv4Bits(bits)
  }
  const name =
    hostname.length > 1 && hostname.endsWith(".")
      ? hostname.slice(0, -1)
      : hostname
  if (name === "localhost" || name.endsWith(".localhost")) return true
  if (!name.includes(".")) return true
  if (
    name.endsWith(".svc") ||
    name.endsWith(".cluster.local") ||
    name.endsWith(".internal")
  ) {
    return true
  }
  return false
}

const IPV4_HOSTNAME = /^\d{1,3}(?:\.\d{1,3}){3}$/

/**
 * The non-public IPv4 ranges the egress guard blocks (network, prefix),
 * ported from the guard's `BLOCKED_V4` (`crates/edger-core/src/egress.rs`,
 * 2026-10-30); nested ranges keep their own entry and the decision only
 * needs any match.
 */
const BLOCKED_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x0000_0000, 32], // 0.0.0.0/32 unspecified (RFC 9337)
  [0x0000_0000, 8], // 0.0.0.0/8 this network (RFC 791 §3.2)
  [0x0a00_0000, 8], // 10.0.0.0/8 private (RFC 1918)
  [0x6440_0000, 10], // 100.64.0.0/10 CGNAT (RFC 6598)
  [0x7f00_0000, 8], // 127.0.0.0/8 loopback (RFC 1122)
  [0xa9fe_0000, 16], // 169.254.0.0/16 link-local (RFC 3927)
  [0xac10_0000, 12], // 172.16.0.0/12 private (RFC 1918)
  [0xc000_0000, 24], // 192.0.0.0/24 IETF protocol assignments (RFC 6890 §2.1)
  [0xc000_0000, 29], // 192.0.0.0/29 IETF protocol assignments (RFC 7335)
  [0xc000_0008, 32], // 192.0.0.8/32 IETF protocol assignments (RFC 7600)
  [0xc000_0009, 32], // 192.0.0.9/32 IETF protocol assignments (RFC 7723)
  [0xc000_000a, 32], // 192.0.0.10/32 IETF protocol assignments (RFC 8155)
  [0xc000_00aa, 32], // 192.0.0.170/32 IETF protocol assignments (RFC 8880)
  [0xc000_00ab, 32], // 192.0.0.171/32 IETF protocol assignments (RFC 7050)
  [0xc000_0200, 24], // 192.0.2.0/24 documentation (TEST-NET-1, RFC 5737)
  [0xc01f_c400, 24], // 192.31.196.0/24 reserved (RFC 7535)
  [0xc034_c100, 24], // 192.52.193.0/24 reserved (RFC 7450)
  [0xc058_6300, 24], // 192.88.99.0/24 6to4 relay (RFC 7526)
  [0xc058_6302, 32], // 192.88.99.2/32 6to4 relay anycast (RFC 6751)
  [0xc0a8_0000, 16], // 192.168.0.0/16 private (RFC 1918)
  [0xc0af_3000, 24], // 192.175.48.0/24 reserved (RFC 7534)
  [0xc612_0000, 15], // 198.18.0.0/15 benchmarking (RFC 2544)
  [0xc633_6400, 24], // 198.51.100.0/24 documentation (RFC 5737)
  [0xcb00_7100, 24], // 203.0.113.0/24 documentation (RFC 5737)
  [0xe000_0000, 4], // 224.0.0.0/4 multicast (RFC 5771)
  [0xf000_0000, 4], // 240.0.0.0/4 reserved (RFC 1112 §4)
  [0xffff_ffff, 32], // 255.255.255.255 broadcast (RFC 8190)
]

function isPublicIpv4Bits(bits: number): boolean {
  for (const [network, prefix] of BLOCKED_IPV4) {
    if ((bits ^ network) >>> (32 - prefix) === 0) return false
  }
  return true
}

/** Eight 16-bit groups of an IPv6 literal, `null` when it does not parse. */
function ipv6Groups(text: string): number[] | null {
  const halves = text.toLowerCase().split("::")
  if (halves.length > 2) return null
  const groups: number[] = []
  const take = (part: string): boolean => {
    if (part === "") return true
    for (const piece of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return false
      groups.push(Number.parseInt(piece, 16))
    }
    return true
  }
  if (halves.length === 2) {
    if (!take(halves[0])) return null
    const leading = groups.length
    if (!take(halves[1])) return null
    const missing = 8 - groups.length
    if (missing < 1) return null
    groups.splice(leading, 0, ...Array<number>(missing).fill(0))
  } else {
    if (!take(halves[0]) || groups.length !== 8) return null
  }
  return groups
}

/**
 * The non-public IPv6 ranges the egress guard blocks (network, prefix),
 * ported from the guard's `BLOCKED_V6` (`crates/edger-core/src/egress.rs`,
 * 2026-10-30); the `2000::/3` gate in `isPublicIpv6` matches the guard's
 * `GLOBAL_UNICAST_V6` check, and the entries outside it (kept for the
 * exact port) are unreachable once the gate runs.
 */
const BLOCKED_IPV6: ReadonlyArray<readonly [bigint, number]> = [
  [0x0000_0000_0000_0000_0000_0000_0000_0000n, 128], // ::/128 unspecified (RFC 4291)
  [0x0000_0000_0000_0000_0000_0000_0000_0001n, 128], // ::1/128 loopback (RFC 4291)
  [0x0064_ff9b_0000_0000_0000_0000_0000_0000n, 96], // 64:ff9b::/96 NAT64 (RFC 6052)
  [0x0064_ff9b_0001_0000_0000_0000_0000_0000n, 48], // 64:ff9b:1::/48 NAT64 local (RFC 8215)
  [0x0100_0000_0000_0000_0000_0000_0000_0000n, 64], // 100::/64 reserved (RFC 6666)
  [0x0100_0000_0000_0001_0000_0000_0000_0000n, 64], // 100:0:0:1::/64 reserved (RFC 9780)
  [0x5f00_0000_0000_0000_0000_0000_0000_0000n, 16], // 5f00::/16 reserved (RFC 9602)
  [0xfc00_0000_0000_0000_0000_0000_0000_0000n, 7], // fc00::/7 ULA private (RFC 4193)
  [0xfe80_0000_0000_0000_0000_0000_0000_0000n, 10], // fe80::/10 link-local (RFC 4291)
  [0xff00_0000_0000_0000_0000_0000_0000_0000n, 8], // ff00::/8 multicast (RFC 4291)
  // Inside 2000::/3 — refused with their own entry, as in the guard.
  [0x2001_0000_0000_0000_0000_0000_0000_0000n, 23], // 2001::/23 IETF protocol (RFC 2928)
  [0x2001_0000_0000_0000_0000_0000_0000_0000n, 32], // 2001::/32 Teredo (RFC 4380)
  [0x2001_0001_0000_0000_0000_0000_0000_0001n, 128], // 2001:1::1/128 IETF protocol (RFC 7723)
  [0x2001_0001_0000_0000_0000_0000_0000_0002n, 128], // 2001:1::2/128 IETF protocol (RFC 8155)
  [0x2001_0001_0000_0000_0000_0000_0000_0003n, 128], // 2001:1::3/128 IETF protocol (RFC 9665)
  [0x2001_0002_0000_0000_0000_0000_0000_0000n, 48], // 2001:2::/48 benchmarking (RFC 5180)
  [0x2001_0003_0000_0000_0000_0000_0000_0000n, 32], // 2001:3::/32 reserved (RFC 7450)
  [0x2001_0004_0112_0000_0000_0000_0000_0000n, 48], // 2001:4:112::/48 reserved (RFC 7535)
  [0x2001_0010_0000_0000_0000_0000_0000_0000n, 28], // 2001:10::/28 reserved (RFC 4843)
  [0x2001_0020_0000_0000_0000_0000_0000_0000n, 28], // 2001:20::/28 reserved (RFC 7343)
  [0x2001_0030_0000_0000_0000_0000_0000_0000n, 28], // 2001:30::/28 reserved (RFC 9374)
  [0x2001_0db8_0000_0000_0000_0000_0000_0000n, 32], // 2001:db8::/32 documentation (RFC 3849)
  [0x2002_0000_0000_0000_0000_0000_0000_0000n, 16], // 2002::/16 6to4 (RFC 3056)
  [0x2620_004f_8000_0000_0000_0000_0000_0000n, 48], // 2620:4f:8000::/48 reserved (RFC 7534)
  [0x3fff_0000_0000_0000_0000_0000_0000_0000n, 20], // 3fff::/20 documentation (RFC 9637)
]

function ipv6PrefixMatches(
  bits: bigint,
  network: bigint,
  prefix: number,
): boolean {
  const mask = (1n << 128n) - (1n << BigInt(128 - prefix))
  return (bits & mask) === (network & mask)
}

/**
 * Only global unicast (`2000::/3`) is public, exactly as the guard's
 * `classify_v6` decides; inside it, the specific ranges of `BLOCKED_IPV6`
 * are not, and an IPv4-mapped address (`::ffff:0:0/96`) is classified as
 * its IPv4. `2002::/16` and `2001::/32` are refused whole — no
 * embedded-IPv4 extraction for 6to4 or Teredo.
 */
function isPublicIpv6(groups: number[]): boolean {
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return isPublicIpv4Bits(((groups[6] << 16) | groups[7]) >>> 0)
  }
  const bits = groups.reduce(
    (value, group) => (value << 16n) | BigInt(group),
    0n,
  )
  if (((bits >> 125n) & 0b111n) !== 0b001n) return false
  for (const [network, prefix] of BLOCKED_IPV6) {
    if (ipv6PrefixMatches(bits, network, prefix)) return false
  }
  return true
}

/**
 * The endpoint policy, applied when a webhook is created and again before
 * every send: `https:` only (`http:` too with `ENV=local`, for tests), no
 * userinfo, no fragment, at most `webhookUrlMax` characters. With
 * `ENV=local` the host (and port) must be listed in
 * `WEBHOOK_ALLOWED_HOSTS`, where `localhost` and `127.0.0.1` are always
 * allowed, and any port is accepted. Outside `ENV=local` (DJA-612) the
 * list is ignored and the policy mirrors the EdgeR egress guard, which
 * revalidates the same destination on every send: the port must be 443
 * (the manifest's `egress.ports` default), the host must be a name the
 * guard's parser accepts, and internal destinations (loopback, private,
 * link-local, CGNAT, multicast, documentation, benchmarking or reserved IP
 * literals, `localhost`/`*.localhost`, single-label names and
 * `*.svc`/`*.cluster.local`/`*.internal`) are refused. Returns the
 * normalized `href`; refusals are `errors.webhook.*` keys and never echo
 * the input.
 */
export function validateWebhookUrl(raw: string, env: WebhookUrlEnv): string {
  const local = env.ENV === "local"
  const input = raw.trim()
  if (input.length === 0 || input.length > webhookUrlMax) {
    throw new ValidationError("errors.webhook.urlInvalid")
  }
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new ValidationError("errors.webhook.urlInvalid")
  }
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ValidationError("errors.webhook.urlInsecure")
  }
  if (url.username !== "" || url.password !== "") {
    throw new ValidationError("errors.webhook.urlCredentials")
  }
  // `new URL("https://a/#").hash` is empty, so the raw `#` is checked too.
  if (url.hash !== "" || input.includes("#")) {
    throw new ValidationError("errors.webhook.urlFragment")
  }
  if (url.href.length > webhookUrlMax) {
    throw new ValidationError("errors.webhook.urlInvalid")
  }
  const hostname = url.hostname.toLowerCase()
  if (local) {
    const port = url.port || defaultPort(url.protocol)
    const allowed = parseAllowedWebhookHosts(env.WEBHOOK_ALLOWED_HOSTS)
    for (const host of LOCAL_HOSTS) allowed.push({ host, port: null })
    const listed = allowed.some(
      (entry) =>
        entry.host === hostname && (entry.port === null || entry.port === port),
    )
    if (!listed) throw new ValidationError("errors.webhook.urlHostNotAllowed")
    return url.href
  }
  // Outside `ENV=local` the guard is the egress policy, and its checks run
  // in this order: the manifest's ports (default 443), then the host.
  if (!webhookPortAllowed(url.port, local)) {
    throw new ValidationError("errors.webhook.urlPortNotAllowed")
  }
  if (isGuardRejectedHostShape(hostname)) {
    throw new ValidationError("errors.webhook.urlHostInvalid")
  }
  if (isInternalWebhookHost(hostname)) {
    throw new ValidationError("errors.webhook.urlInternalHost")
  }
  return url.href
}
