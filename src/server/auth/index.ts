import { apiKey } from "@better-auth/api-key"
import { getRequest } from "@tanstack/react-start/server"
import { APIError, betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { emailOTP } from "better-auth/plugins/email-otp"
import { eq } from "drizzle-orm"
import { fallbackLocale, type Locale } from "@/lib/i18n/locales"
import { resolveTrustedOrigins } from "@/lib/trusted-origins"
import { getDb } from "@/server/db-provider"
import { resolveLocale } from "@/server/locale"
import * as schema from "../db/schema"
import { canReceiveAuthEmail, isAgentEmail } from "./agent-auth"
import { apiKeyConfigurations } from "./api-key-config"
import { shouldUseSecureCookiesForRequest } from "./cookie-security"
import { deliverVerificationOtp, type VerificationOtpType } from "./email"
import { authRateLimit, resolveAuthIpAddressHeaders } from "./rate-limit"
import { allowRootUserCreate, rootTokenPlugin } from "./root-token"
import { resolveAuthSecret } from "./secret"
import { enforceSignupPolicy, resolveSignupPolicy } from "./signup-policy"

export interface AuthEnv {
  APP_URL?: string
  AUTH_EMAIL_FROM?: string
  AUTH_IP_HEADERS?: string
  AUTH_SIGNUP?: string
  BETTER_AUTH_SECRET?: string
  CLOUDFLARE_ACCOUNT_ID?: string
  CLOUDFLARE_EMAIL_API_TOKEN?: string
  DATABASE_URL?: string
  DATABASE_AUTH_TOKEN?: string
  ENV?: string
  CINZEL_ROOT_TOKEN?: string
  TRUSTED_ORIGINS?: string
}

function getCurrentRequestUrl(): string | undefined {
  try {
    return getRequest().url
  } catch {
    return undefined
  }
}
function getCurrentLocale(): Locale {
  try {
    return resolveLocale().locale
  } catch {
    return fallbackLocale
  }
}

export function createAuth(env: AuthEnv) {
  const ipAddressHeaders = resolveAuthIpAddressHeaders(env)
  const secret = resolveAuthSecret(env)
  const requestUrl = getCurrentRequestUrl()
  const locale = getCurrentLocale()
  const db = getDb(env)
  const appUrl = env.APP_URL ?? "http://localhost:3000"
  const useSecureCookies = shouldUseSecureCookiesForRequest(env, requestUrl)
  const trustedOrigins = resolveTrustedOrigins(env)
  const signupPolicy = resolveSignupPolicy(env)

  return betterAuth({
    advanced: {
      cookiePrefix: "cinzel",
      // Trust only the configured proxy headers for per-IP buckets.
      ipAddress: { ipAddressHeaders },
      ...(useSecureCookies !== undefined ? { useSecureCookies } : {}),
    },
    basePath: "/auth",
    baseURL: appUrl,
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const owner = await db.query.user.findFirst({
              columns: { kind: true },
              where: eq(schema.user.id, session.userId),
            })
            if (!owner || owner.kind === "agent") return false
          },
        },
      },
      // The authoritative signup gate: every user-creating endpoint (password
      // sign-up, OTP sign-in auto-create) funnels through the adapter, so a
      // hook here cannot be bypassed by another plugin route.
      user: {
        create: {
          before: async (user, context) => {
            // Reserve the namespace before either signup policy or plugin
            // route can create a human user/account. Bots use direct SQL.
            if (typeof user.email === "string" && isAgentEmail(user.email)) {
              throw APIError.from("BAD_REQUEST", {
                code: "SIGNUP_CLOSED",
                message: "errors.auth.signupClosed",
              })
            }
            await enforceSignupPolicy(
              db,
              typeof user.email === "string" ? user.email : "",
              signupPolicy,
              new Date(),
              {
                allowRootUser: allowRootUserCreate(
                  env.CINZEL_ROOT_TOKEN,
                  context?.path,
                ),
              },
            )
          },
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      // A password reset invalidates every other session: whoever reset the
      // password keeps only the session they reset it from.
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: { autoSignInAfterVerification: true },
    // Per-IP buckets on the auth HTTP surface (database storage, so every
    // instance shares them). The server-function reset path is throttled
    // per e-mail on top of this; direct HTTP hits get these buckets.
    rateLimit: authRateLimit(env),
    secret,
    session: { cookieCache: { enabled: true, maxAge: 60 * 5 } },
    plugins: [
      emailOTP({
        allowedAttempts: 3,
        // Invite-only also closes the OTP sign-in path, which would otherwise
        // mint an account for any e-mail that receives a code.
        disableSignUp: signupPolicy === "invite",
        expiresIn: 60 * 5,
        otpLength: 6,
        overrideDefaultEmailVerification: true,
        resendStrategy: "reuse",
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (!(await canReceiveAuthEmail(db, email))) return
          await deliverVerificationOtp(
            env,
            email,
            otp,
            locale,
            (type ?? "email-verification") as VerificationOtpType,
          )
        },
        storeOTP: "encrypted",
      }),
      // Agent keys. The plugin HTTP endpoints (/auth/api-key/*) are
      // blocked in `auth-http.ts`; issue/revoke go through server functions.
      apiKey(apiKeyConfigurations),
      rootTokenPlugin({ token: env.CINZEL_ROOT_TOKEN }),
    ],
    trustedOrigins,
    user: {
      additionalFields: {},
    },
  })
}
