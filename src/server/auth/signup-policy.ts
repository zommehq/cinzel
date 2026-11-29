import { APIError } from "better-auth"
import {
  hasPendingInviteForEmail,
  normalizeInviteEmail,
} from "@/server/commands/membership"
import type { AppDatabase } from "@/server/commands/types"
import { ROOT_USER_EMAIL } from "./root-token"

export type SignupPolicy = "open" | "invite"

interface SignupPolicyEnv {
  AUTH_SIGNUP?: string
  ENV?: string
}

/**
 * `AUTH_SIGNUP` wins when set; otherwise local development stays open and
 * every other environment is invite-only. An unknown value fails closed so a
 * typo can never silently open a production host.
 */
export function resolveSignupPolicy(env: SignupPolicyEnv): SignupPolicy {
  const raw = env.AUTH_SIGNUP?.trim()
  if (!raw) return env.ENV === "local" ? "open" : "invite"
  if (raw === "open" || raw === "invite") return raw
  throw new Error('AUTH_SIGNUP must be "open" or "invite"')
}

export interface SignupPolicyOptions {
  /**
   * Set only by the root-token sign-in endpoint when `CINZEL_ROOT_TOKEN` is
   * configured. It does not open sign-up for this address.
   */
  allowRootUser?: boolean
}

function signupClosed(): never {
  throw APIError.from("BAD_REQUEST", {
    code: "SIGNUP_CLOSED",
    message: "errors.auth.signupClosed",
  })
}

/**
 * The authoritative gate, called from `databaseHooks.user.create.before` so
 * no Better Auth endpoint (password sign-up, OTP sign-in auto-create) can
 * bypass it. The refusal is a static i18n key: it never says whether the
 * e-mail exists, has an account, or was invited.
 *
 * `root@cinzel.local` is reserved. `allowRootUser` is the one exception,
 * and only the break-glass endpoint sets it. Open signup and a pending
 * invite both stay closed for that address.
 */
export async function enforceSignupPolicy(
  db: AppDatabase,
  email: string,
  policy: SignupPolicy,
  now: Date = new Date(),
  options: SignupPolicyOptions = {},
): Promise<void> {
  const normalized = normalizeInviteEmail(email)
  if (normalized === ROOT_USER_EMAIL && !options.allowRootUser) {
    signupClosed()
  }
  if (policy === "open") return
  if (options.allowRootUser && normalized === ROOT_USER_EMAIL) return
  if (normalized && (await hasPendingInviteForEmail(db, normalized, now))) {
    return
  }
  signupClosed()
}
