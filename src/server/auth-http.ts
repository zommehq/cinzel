import { createAuth } from "@/server/auth"
import {
  ROOT_TOKEN_HTTP_PATH,
  readRootToken,
  requestCameThroughProxy,
  rootTokenConfigured,
} from "@/server/auth/root-token"
import { getEnv } from "@/server/env"

/**
 * Better Auth endpoints that never reach the public HTTP surface.
 *
 * The api-key plugin ships a full CRUD under `/auth/api-key/*` that any
 * authenticated session could call, GETs included (`/list` and `/get` would
 * leak key metadata). Issuing and revoking keys go through server functions
 * with explicit authorization instead; here the whole prefix is a 404 for
 * every method, so blocked routes look exactly like routes that do not exist.
 *
 * Direct OTP sending endpoints are also blocked: public OTP generation must
 * funnel through throttled server functions (`requestPasswordResetFn`,
 * `resendVerificationOtpFn`) to prevent email bombing.
 *
 * The previous mount is also a 404. A request that still names it must not
 * reach Better Auth; the route itself is not registered.
 */
const BLOCKED_API_KEY_PREFIX = "/auth/api-key/"
const RETIRED_AUTH_PREFIX = "/api/auth"

const BLOCKED_OTP_PATHS = new Set([
  "/auth/email-otp/send-verification-otp",
  "/auth/email-otp/request-password-reset",
  "/auth/forget-password/email-otp",
  "/auth/sign-in/email-otp",
  // Core route: sends a verification OTP to any unverified account without
  // a session (the emailOTP plugin overrides the verification e-mail).
  "/auth/send-verification-email",
])

export function normalizeAuthPath(raw: string): string {
  let path = raw.split(/[?#]/)[0] ?? ""
  try {
    path = decodeURIComponent(path)
  } catch {
    // Keep raw path if percent decoding fails
  }
  path = path.toLowerCase()
  const segments: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return `/${segments.join("/")}`
}

export function isRootTokenSignInPath(pathname: string): boolean {
  return normalizeAuthPath(pathname) === ROOT_TOKEN_HTTP_PATH
}

/**
 * The break-glass route exists only for a direct connection: no proxy
 * headers at all, and a configured `CINZEL_ROOT_TOKEN`. Anything else is a
 * 404 and still uses the normal application session.
 * with an empty body, before the token is read.
 */
export function rootTokenRequestIsHidden(
  pathname: string,
  headers: Headers,
  token: string | undefined,
): boolean {
  if (!isRootTokenSignInPath(pathname)) return false
  return requestCameThroughProxy(headers) || !rootTokenConfigured(token)
}

export function isBlockedBetterAuthRequest(pathname: string): boolean {
  const normalized = normalizeAuthPath(pathname)
  if (
    normalized === "/auth/api-key" ||
    normalized.startsWith(BLOCKED_API_KEY_PREFIX)
  ) {
    return true
  }
  return BLOCKED_OTP_PATHS.has(normalized)
}

function isRetiredAuthPath(pathname: string): boolean {
  const normalized = normalizeAuthPath(pathname)
  return (
    normalized === RETIRED_AUTH_PREFIX ||
    normalized.startsWith(`${RETIRED_AUTH_PREFIX}/`)
  )
}

export async function handleAuthRequest({
  request,
}: {
  request: Request
}): Promise<Response> {
  const url = new URL(request.url)
  if (
    isBlockedBetterAuthRequest(url.pathname) ||
    isRetiredAuthPath(url.pathname)
  ) {
    return new Response(null, { status: 404 })
  }
  const env = getEnv()
  if (
    rootTokenRequestIsHidden(url.pathname, request.headers, readRootToken(env))
  ) {
    return new Response(null, { status: 404 })
  }
  const auth = createAuth(env)
  return auth.handler(request)
}
