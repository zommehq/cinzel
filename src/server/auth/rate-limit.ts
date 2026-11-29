/**
 * Better Auth rate limiting for the auth HTTP surface (`/auth/*`).
 *
 * Paths are matched after the `/auth` mount is stripped (the same shape as
 * the built-in special rules): no `/auth` prefix here. Buckets are per
 * IP + path. The sessionless reset flow itself is throttled per e-mail in
 * `otp-send-throttle.ts` (that one also covers the server-function
 * path, which never passes through this HTTP limiter).
 */

/** The real client IP, in order: Cloudflare, then the Traefik hop. */
export const authIpAddressHeaders = ["cf-connecting-ip", "x-forwarded-for"]
const supportedAuthIpAddressHeaders = [
  "cf-connecting-ip",
  "x-real-ip",
  "x-forwarded-for",
  "true-client-ip",
  "x-client-ip",
]

export function resolveAuthIpAddressHeaders(env: {
  AUTH_IP_HEADERS?: string
}): string[] {
  const value = env.AUTH_IP_HEADERS?.trim()
  if (!value) return [...authIpAddressHeaders]

  const headers = value.split(",").map((header) => header.trim())
  if (
    headers.some((header) => !supportedAuthIpAddressHeaders.includes(header))
  ) {
    throw new Error(
      `AUTH_IP_HEADERS must be a comma-separated list of lowercase supported headers: ${supportedAuthIpAddressHeaders.join(", ")}`,
    )
  }
  return headers
}

export type AuthRateLimitRule = { max: number; window: number }

/**
 * Tight pins on the sessionless OTP endpoints (the built-ins only cover
 * some of them, and nothing caps the OTP-guessing endpoints
 * `/email-otp/reset-password`, `/email-otp/check-verification-otp`,
 * `/email-otp/verify-email`).
 */
export const authRateLimitPaths: Record<string, AuthRateLimitRule> = {
  "/email-otp/check-verification-otp": { max: 10, window: 300 },
  "/email-otp/request-password-reset": { max: 5, window: 60 },
  "/email-otp/reset-password": { max: 10, window: 300 },
  "/email-otp/send-verification-otp": { max: 5, window: 60 },
  "/email-otp/verify-email": { max: 10, window: 300 },
  "/forget-password/email-otp": { max: 5, window: 60 },
  "/root-token/sign-in": { max: 10, window: 60 },
  "/sign-in/email": { max: 10, window: 60 },
  "/sign-up/email": { max: 10, window: 60 },
}

/**
 * Off in `local` (dev seed, e-mail and OTP fixtures plus the e2e suite
 * share one loopback IP), on everywhere else.
 */
export function authRateLimitEnabled(env: { ENV?: string }): boolean {
  return env.ENV !== "local"
}

export function authRateLimit(env: { ENV?: string }) {
  return {
    customRules: { ...authRateLimitPaths },
    enabled: authRateLimitEnabled(env),
    max: 100,
    // Multi-instance safe: buckets live in the `rateLimit` table through
    // the drizzle adapter, not in process memory.
    storage: "database" as const,
    window: 60,
  }
}
