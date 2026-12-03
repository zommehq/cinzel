/**
 * Replaces known secret env values in text that might be logged.
 *
 * Each value is removed both as stored and after `trim()`, so a token
 * with a trailing newline still matches the string the client used.
 * Empty and whitespace-only values are ignored. Longer values are
 * replaced first so a secret that contains another is removed whole.
 */

export const secretEnvNames = [
  "DATABASE_URL",
  "DATABASE_AUTH_TOKEN",
  "BETTER_AUTH_SECRET",
  "RESEND_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_EMAIL_API_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CINZEL_MCP_API_KEY",
  "OPENCODE_CINZEL_API_KEY",
  "AI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ROOT_API_KEY",
  "CINZEL_ROOT_TOKEN",
  "ATTACHMENTS_S3_ACCESS_KEY_ID",
  "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
  // CIN-89: the vault supplies this one to the worker; if the operator's own
  // environment carries the value, installer output must still mask it.
  "COLLAB_LIVE_RPC_SECRET",
  // CIN-76: same rule for the Telegram bot token — the vault carries it to
  // the worker, and a value the operator's environment happens to hold must
  // never surface in installer or subprocess logs.
  "TELEGRAM_BOT_TOKEN",
  // CIN-139: same rule for the GitHub App material — the vault carries the
  // private key and the bindings (which may name private repositories) to
  // the worker, and a value the operator's environment happens to hold must
  // never surface in installer or subprocess logs.
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_BINDINGS",
] as const

export type SecretEnvName = (typeof secretEnvNames)[number]

export type RedactEnv = {
  readonly [key: string]: string | undefined
}

function consider(values: Set<string>, raw: string | undefined): void {
  if (typeof raw !== "string") return
  const trimmed = raw.trim()
  if (trimmed.length === 0) return
  for (const value of [raw, trimmed]) {
    values.add(value)
    // A secret echoed inside a JSON body arrives escaped (quotes,
    // backslashes, control characters): mask that spelling too.
    const escaped = JSON.stringify(value).slice(1, -1)
    if (escaped !== value) values.add(escaped)
  }
}

/**
 * `extra` covers secrets that are no longer the raw env value: a trimmed
 * copy, or a key generated after the env entry was deleted.
 */
export function redactSecrets(
  message: string,
  env: RedactEnv,
  extra: readonly string[] = [],
): string {
  const values = new Set<string>()
  for (const name of secretEnvNames) consider(values, env[name])
  for (const value of extra) consider(values, value)
  const needles = [...values].sort((left, right) => right.length - left.length)
  let out = message
  for (const needle of needles) {
    out = out.split(needle).join("[redacted]")
  }
  return out
}
