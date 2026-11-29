import type { Locale } from "@/lib/i18n/locales"
import { isAgentEmail } from "./agent-auth"
import {
  passwordResetEmailCopy,
  verificationEmailCopy,
} from "./verification-email"

export interface EmailEnv {
  AUTH_EMAIL_FROM?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
  ENV?: string
}

export type VerificationOtpType =
  | "email-verification"
  | "sign-in"
  | "forget-password"
  | "change-email"

export type FetchImpl = typeof fetch

interface CloudflareError {
  code?: unknown
  message?: unknown
}

interface CloudflareEnvelope {
  errors?: CloudflareError[]
  success?: unknown
}

/**
 * A sanitized delivery failure: only the HTTP status and the numeric
 * Cloudflare error codes survive. Log the allowlisted fields; never parse
 * the message or forward anything else.
 */
export class CloudflareEmailError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly codes: readonly number[],
  ) {
    super(message)
    this.name = "CloudflareEmailError"
  }
}

/**
 * One Cloudflare Email Service request (`POST
 * /accounts/{account_id}/email/sending/send`). Shared by every sender in
 * this module: the env check (names and the 32-hex guard only), the request
 * (bearer auth, `redirect: "error"`, 15 s timeout) and the failure message
 * (HTTP status and numeric Cloudflare error codes — never the response body
 * or the API token).
 */
export async function sendCloudflareEmail(
  env: EmailEnv,
  message: { html: string; subject: string; text: string; to: string },
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  if (isAgentEmail(message.to)) return
  const missing: string[] = []
  if (!env.CLOUDFLARE_ACCOUNT_ID) missing.push("CLOUDFLARE_ACCOUNT_ID")
  if (!env.CLOUDFLARE_EMAIL_API_TOKEN) {
    missing.push("CLOUDFLARE_EMAIL_API_TOKEN")
  }
  if (!env.AUTH_EMAIL_FROM) missing.push("AUTH_EMAIL_FROM")
  if (missing.length > 0) {
    throw new Error(`Email delivery requires ${missing.join(", ")}`)
  }
  // Cloudflare account ids are 32 hex characters; anything else would
  // rewrite the path of an authenticated request.
  if (!/^[0-9a-f]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) {
    throw new Error("CLOUDFLARE_ACCOUNT_ID must be a 32-character hex id")
  }

  const response = await fetchImpl(
    `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/email/sending/send`,
    {
      body: JSON.stringify({
        from: env.AUTH_EMAIL_FROM,
        html: message.html,
        subject: message.subject,
        text: message.text,
        to: message.to,
      }),
      headers: {
        Authorization: `Bearer ${env.CLOUDFLARE_EMAIL_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  )
  let envelope: CloudflareEnvelope = {}
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      envelope = parsed as CloudflareEnvelope
    }
  } catch {
    envelope = {}
  }
  if (!response.ok || envelope.success !== true) {
    const codes = Array.isArray(envelope.errors)
      ? envelope.errors
          .map((entry) => entry.code)
          .filter((code): code is number => typeof code === "number")
      : []
    const suffix = codes.length > 0 ? ` (code ${codes.join(", ")})` : ""
    throw new CloudflareEmailError(
      `Email delivery failed (${response.status})${suffix}`,
      response.status,
      codes,
    )
  }
}

/**
 * OTP delivery through the Cloudflare Email Service REST API. `ENV=local`
 * stays a no-op, as in every other e-mail path: local runs deliver nothing
 * and never need the Cloudflare credentials.
 */
export async function deliverVerificationOtp(
  env: EmailEnv,
  email: string,
  otp: string,
  locale: Locale,
  type: VerificationOtpType = "email-verification",
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  if (env.ENV === "local") return

  const copy =
    type === "forget-password"
      ? passwordResetEmailCopy(locale, otp)
      : verificationEmailCopy(locale, otp)
  await sendCloudflareEmail(env, { ...copy, to: email }, fetchImpl)
}
