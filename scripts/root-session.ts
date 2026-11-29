/**
 * Exchanges `CINZEL_ROOT_TOKEN` for a Playwright storage state.
 *
 *   bun run root:session -- \
 *     --url http://127.0.0.1:13000/cinzel \
 *     --host cinzel.app \
 *     --origin https://cinzel.app \
 *     [--out .data/root-storage-state.json] [--allow-remote]
 *
 * `--url` must be loopback (`127.0.0.1`, `::1`, `localhost`) unless
 * `--allow-remote` is set. `--out` must resolve inside this repository.
 * The request goes to `--url` with no proxy headers, so it matches a direct
 * port-forward. A `--url` without a path is a vhost and gets `Host: --host`;
 * with a path (the EdgeR name route, `/cinzel`) the loopback Host is kept. The cookie is rewritten for `--origin`:
 * outside `ENV=local`, Better Auth follows `APP_URL` (`cookie-security.ts`
 * leaves `useSecureCookies` unset), and an https origin gets the
 * `__Secure-` prefix. A local http request omits that prefix; this script
 * adds it when the browser origin is https, and strips it when the origin
 * is http. The token and the cookie value are never printed.
 */
import {
  chmodSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { type RedactEnv, redactSecrets } from "./lib/redact"

const usage = [
  "usage: bun run root:session -- --url <loopback url>",
  "--host <host> --origin <https origin>",
  "[--out <file inside the repository>] [--allow-remote]",
].join(" ")

const DEFAULT_OUT = ".data/root-storage-state.json"
const SECURE_PREFIX = "__Secure-"
const HOST_PREFIX = "__Host-"
const SESSION_NAMES = new Set(["cinzel.session_token", "cinzel.session_data"])

export interface RootSessionArgs {
  allowRemote: boolean
  host: string
  origin: string
  out: string
  url: string
}

/** Directory that contains `scripts/` — the checkout, not the process cwd. */
export function repositoryRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)))
}

export function isLoopbackUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  return (
    hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost"
  )
}

function assertOutInsideRepository(out: string): void {
  const target = isAbsolute(out) ? resolve(out) : resolve(process.cwd(), out)
  const rel = relative(repositoryRoot(), target)
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error(`--out must stay inside the repository\n${usage}`)
  }
}

interface ParsedSetCookie {
  httpOnly: boolean
  maxAge?: number
  name: string
  path: string
  sameSite: "Lax" | "None" | "Strict"
  value: string
}

export interface PlaywrightCookie {
  domain: string
  expires: number
  httpOnly: boolean
  name: string
  path: string
  sameSite: "Lax" | "None" | "Strict"
  secure: boolean
  value: string
}

export function parseRootSessionArgs(argv: readonly string[]): RootSessionArgs {
  const input: Partial<RootSessionArgs> = {}
  const args = argv.slice(2)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg === "--") continue
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    if (flag === "--allow-remote") {
      if (eq !== -1) {
        throw new Error(`--allow-remote does not take a value\n${usage}`)
      }
      input.allowRemote = true
      continue
    }
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (
      flag !== "--url" &&
      flag !== "--host" &&
      flag !== "--origin" &&
      flag !== "--out"
    ) {
      throw new Error(`unknown argument: ${flag}\n${usage}`)
    }
    if (value === undefined) {
      index += 1
      value = args[index]
    }
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value\n${usage}`)
    }
    if (flag === "--url") input.url = value.trim()
    else if (flag === "--host") input.host = value.trim()
    else if (flag === "--origin") input.origin = value.trim()
    else input.out = value.trim()
  }
  if (!input.url || !input.host || !input.origin) {
    throw new Error(usage)
  }
  assertHttpUrl("--url", input.url)
  assertHttpUrl("--origin", input.origin)
  if (input.host.length === 0 || /[\s/]/.test(input.host)) {
    throw new Error(`--host must be a host name\n${usage}`)
  }
  const parsed: RootSessionArgs = {
    allowRemote: input.allowRemote === true,
    host: input.host,
    origin: input.origin.replace(/\/$/, ""),
    out: input.out && input.out.length > 0 ? input.out : DEFAULT_OUT,
    url: input.url.replace(/\/$/, ""),
  }
  if (!parsed.allowRemote && !isLoopbackUrl(parsed.url)) {
    throw new Error(
      `--url must be a loopback address (127.0.0.1, ::1, or localhost)\n${usage}`,
    )
  }
  assertOutInsideRepository(parsed.out)
  return parsed
}

function assertHttpUrl(flag: string, value: string): void {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${flag} must be an http(s) URL\n${usage}`)
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${flag} must be an http(s) URL\n${usage}`)
  }
}

export function cookieDomain(host: string): string {
  return host.replace(/:\d+$/, "").replace(/^\.+/, "")
}

export function bareCookieName(name: string): string {
  if (name.startsWith(SECURE_PREFIX)) return name.slice(SECURE_PREFIX.length)
  if (name.startsWith(HOST_PREFIX)) return name.slice(HOST_PREFIX.length)
  return name
}

/**
 * `shouldUseSecureCookiesForRequest` is false for an `ENV=local` http
 * request and unset otherwise (Better Auth then follows `APP_URL`). The
 * storage state has to carry the name the browser origin will send.
 */
export function cookieNameForOrigin(name: string, origin: string): string {
  const bare = bareCookieName(name)
  return new URL(origin).protocol === "https:"
    ? `${SECURE_PREFIX}${bare}`
    : bare
}

function parseSetCookie(header: string): ParsedSetCookie | undefined {
  const parts = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const first = parts[0]
  if (!first) return undefined
  const eq = first.indexOf("=")
  if (eq <= 0) return undefined
  const name = first.slice(0, eq)
  let value = first.slice(eq + 1)
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1)
  }
  let httpOnly = false
  let path = "/"
  let maxAge: number | undefined
  let sameSite: ParsedSetCookie["sameSite"] = "Lax"
  for (const part of parts.slice(1)) {
    const separator = part.indexOf("=")
    const key = (separator === -1 ? part : part.slice(0, separator))
      .trim()
      .toLowerCase()
    const raw = separator === -1 ? "" : part.slice(separator + 1).trim()
    if (key === "httponly") httpOnly = true
    else if (key === "path" && raw.length > 0) path = raw
    else if (key === "max-age") {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) maxAge = parsed
    } else if (key === "samesite") {
      const normalized = raw.toLowerCase()
      if (normalized === "strict") sameSite = "Strict"
      else if (normalized === "none") sameSite = "None"
      else sameSite = "Lax"
    }
  }
  return { httpOnly, maxAge, name, path, sameSite, value }
}

export function toPlaywrightCookies(
  setCookies: readonly string[],
  host: string,
  origin: string,
  now = Date.now(),
): PlaywrightCookie[] {
  const secure = new URL(origin).protocol === "https:"
  const domain = cookieDomain(host)
  const cookies: PlaywrightCookie[] = []
  for (const header of setCookies) {
    const parsed = parseSetCookie(header)
    if (!parsed || !SESSION_NAMES.has(bareCookieName(parsed.name))) continue
    const expires =
      parsed.maxAge !== undefined ? Math.floor(now / 1000) + parsed.maxAge : -1
    cookies.push({
      domain,
      expires,
      httpOnly: true,
      name: cookieNameForOrigin(parsed.name, origin),
      path: parsed.path,
      sameSite: parsed.sameSite,
      secure,
      value: parsed.value,
    })
  }
  return cookies
}

export interface EstablishRootSessionInput {
  allowRemote?: boolean
  fetchImpl?: typeof fetch
  host: string
  now?: number
  origin: string
  out: string
  token: string
  url: string
}

/**
 * `auth/root-token/sign-in` under the path of `--url`, so a name-route
 * prefix (`http://127.0.0.1:13000/cinzel`) is kept; query and hash of
 * `--url` are ignored.
 */
export function rootTokenEndpoint(url: string): URL {
  const base = new URL(url)
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/`
  base.search = ""
  base.hash = ""
  return new URL("auth/root-token/sign-in", base)
}

export async function establishRootSession(
  input: EstablishRootSessionInput,
): Promise<void> {
  if (!input.allowRemote && !isLoopbackUrl(input.url)) {
    throw new Error(
      "--url must be a loopback address (127.0.0.1, ::1, or localhost)",
    )
  }
  const token = input.token.trim()
  if (token.length < 32) {
    throw new Error("CINZEL_ROOT_TOKEN must be at least 32 characters")
  }
  const endpoint = rootTokenEndpoint(input.url)
  const headers = new Headers({
    "content-type": "application/json",
    origin: input.origin,
  })
  // A vhost (`--url` without a path) needs the app's Host. On the name
  // route (`/cinzel`) the Host must stay the loopback one: a version that
  // still has `hosts: <--host>` would otherwise take the request.
  if (endpoint.pathname === "/auth/root-token/sign-in") {
    headers.set("host", input.host)
  }
  let response: Response
  try {
    response = await (input.fetchImpl ?? fetch)(endpoint, {
      body: JSON.stringify({ token }),
      headers,
      method: "POST",
      redirect: "manual",
    })
  } catch {
    throw new Error("root-token sign-in failed")
  }
  if (response.status === 401) throw new Error("root-token sign-in denied")
  if (response.status === 404) {
    throw new Error("root-token sign-in unavailable")
  }
  if (response.status !== 200) {
    throw new Error(`root-token sign-in failed (${response.status})`)
  }
  await response.body?.cancel().catch(() => {})
  const cookies = toPlaywrightCookies(
    response.headers.getSetCookie(),
    input.host,
    input.origin,
    input.now,
  )
  if (!cookies.some((cookie) => cookie.name.endsWith("cinzel.session_token"))) {
    throw new Error("root-token sign-in returned no session cookie")
  }
  const file = writeStorageState(input.out, cookies)
  console.log(`root session written to ${file}`)
}

export function writeStorageState(
  out: string,
  cookies: readonly PlaywrightCookie[],
): string {
  mkdirSync(dirname(out), { recursive: true })
  rmSync(out, { force: true })
  writeFileSync(out, `${JSON.stringify({ cookies, origins: [] }, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  })
  chmodSync(out, 0o600)
  return out
}

export function formatRootSessionError(error: unknown, env: RedactEnv): string {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : "root-session failed"
  return redactSecrets(message, env, [env.CINZEL_ROOT_TOKEN ?? ""])
}

function isCliEntry(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

async function main(): Promise<void> {
  const args = parseRootSessionArgs(process.argv)
  await establishRootSession({
    allowRemote: args.allowRemote,
    host: args.host,
    origin: args.origin,
    out: args.out,
    token: process.env.CINZEL_ROOT_TOKEN ?? "",
    url: args.url,
  })
}

if (isCliEntry()) {
  main().catch((error: unknown) => {
    console.error(formatRootSessionError(error, process.env))
    process.exitCode = 1
  })
}
