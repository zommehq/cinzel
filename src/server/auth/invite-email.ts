import { eq } from "drizzle-orm"
import { createTranslate } from "@/lib/i18n/dictionary"
import type { Locale } from "@/lib/i18n/locales"
import type { WorkspaceActor } from "@/server/commands/actor"
import type { InviteRole } from "@/server/commands/membership"
import type { AppDatabase } from "@/server/commands/types"
import { user, workspace } from "@/server/db/schema"
import { isAgentEmail } from "./agent-auth"
import {
  CloudflareEmailError,
  type EmailEnv,
  type FetchImpl,
  sendCloudflareEmail,
} from "./email"
import { claimOtpSend, inviteSendKey } from "./otp-send-throttle"

/** `EmailEnv` plus the app origin the sign-up link is built from. */
type InviteEmailEnv = EmailEnv & { APP_URL: string }

/** The user-facing facts of an invite that the message tells. */
export interface InviteEmailContent {
  expiresAt: Date
  inviterName: string
  role: InviteRole
  workspaceName: string
}

/** What `inviteMember` created: only these fields reach the message. */
export interface SendInviteEmailInput {
  actor: WorkspaceActor
  invite: { email: string; expiresAt: Date; role: InviteRole }
  locale: Locale
}

/** The sender's no-op report: the invite stands, nothing was mailed. */
export interface SendInviteEmailOutcome {
  emailSent: boolean
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

/**
 * The subject must be a single line: a CR/LF (or other control character)
 * from a user-supplied name would let the subject carry more than one line,
 * so they become spaces. The text/html bodies keep the name as-is.
 */
function subjectValue(value: string): string {
  // Intentional: the whole point is to strip C0/DEL/C1 control characters.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the rule's purpose here
  return value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
}

/** The expiry as a locale long date, UTC so every reader sees the same day. */
function formatExpiry(value: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(value)
}

/**
 * The invite e-mail copy. The subject and the plain text are not HTML, so
 * the user-input parts (inviter and workspace names) stay raw there; the
 * html is the same sentence escaped, plus one link to the bare sign-up
 * page — no e-mail, token or invite id in the URL.
 */
export function inviteEmailCopy(
  locale: Locale,
  content: InviteEmailContent,
  appUrl: string,
): { html: string; subject: string; text: string } {
  const t = createTranslate(() => locale)
  const roleLabel =
    content.role === "admin" ? t("roles.admin") : t("roles.member")
  const signupUrl = `${appUrl}/sign-up`
  const subject = t("auth.inviteEmailSubject", {
    workspace: subjectValue(content.workspaceName),
  })
  const text = t("auth.inviteEmailBody", {
    expiresAt: formatExpiry(content.expiresAt, locale),
    inviter: content.inviterName,
    role: roleLabel,
    signupUrl,
    workspace: content.workspaceName,
  })
  return {
    html:
      `<p>${escapeHtml(text)}</p>` +
      `<p><a href="${escapeHtml(signupUrl)}">${escapeHtml(
        t("auth.inviteEmailLinkLabel"),
      )}</a></p>`,
    subject,
    text,
  }
}

/**
 * Deliver the invite e-mail through the shared Cloudflare Email Service
 * request. `ENV=local` stays a no-op, as for the OTPs.
 */
export async function deliverInviteEmail(
  env: InviteEmailEnv,
  email: string,
  content: InviteEmailContent,
  locale: Locale,
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  if (env.ENV === "local") return
  const copy = inviteEmailCopy(locale, content, env.APP_URL)
  await sendCloudflareEmail(env, { ...copy, to: email }, fetchImpl)
}

/**
 * The one shared send for the invite adapters (server fn and MCP tool):
 * claim the per-address budget under the namespaced `invite:` key, mail the
 * invited person after the invite row is in, and report `emailSent`.
 *
 * Everything after the invite was persisted is best-effort: a refused claim
 * (revoked-and-resent inside the cooldown, or past the daily cap) or any
 * failure — the claim storage, the name lookups, the delivery — never
 * undoes the invite and never fails the request; the row stays pending and
 * the outcome is simply `emailSent: false`. The log line is a fixed message
 * plus, for the sender's own sanitized failure, the allowlisted numeric
 * status and Cloudflare codes — never an arbitrary error's message, stack,
 * cause or object. `ENV=local` is a no-op reported as sent.
 */
export async function sendInviteEmail(
  db: AppDatabase,
  env: InviteEmailEnv,
  input: SendInviteEmailInput,
  fetchImpl: FetchImpl = fetch,
): Promise<SendInviteEmailOutcome> {
  if (isAgentEmail(input.invite.email)) return { emailSent: false }
  if (env.ENV === "local") return { emailSent: true }
  try {
    const claim = await claimOtpSend(db, inviteSendKey(input.invite.email))
    if (!claim.allowed) return { emailSent: false }
    // The actor is a member of both rows: the lookups only defend against a
    // corrupt id, in which case the message degrades, the invite stands.
    const [inviter, ws] = await Promise.all([
      db.query.user.findFirst({ where: eq(user.id, input.actor.userId) }),
      db.query.workspace.findFirst({
        where: eq(workspace.id, input.actor.workspaceId),
      }),
    ])
    await deliverInviteEmail(
      env,
      input.invite.email,
      {
        expiresAt: input.invite.expiresAt,
        inviterName: inviter?.name ?? "",
        role: input.invite.role,
        workspaceName: ws?.name ?? "",
      },
      input.locale,
      fetchImpl,
    )
    return { emailSent: true }
  } catch (error) {
    if (error instanceof CloudflareEmailError) {
      const codes =
        error.codes.length > 0 ? ` (code ${error.codes.join(", ")})` : ""
      console.error(`invite email delivery failed (${error.status})${codes}`)
    } else {
      console.error("invite email delivery failed")
    }
    return { emailSent: false }
  }
}
