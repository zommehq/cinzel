/**
 * The instance bot's public username (CIN-76), one rule shared by the
 * installer (`scripts/edger-install.ts`), the settings section
 * (`telegramBotConfig` in `src/server/fns.ts`) and the runtime scheduler
 * (`src/server/telegram/config.ts`). The module is pure and takes no
 * environment: the installer runs as a standalone script and the scheduler
 * must not reach the server-function aggregate to validate the same shape
 * the installer already enforces.
 *
 * The shape is the one Telegram itself issues: one ASCII segment of letters,
 * digits and underscores, starting with a letter, 5 to 32 characters. An `@`
 * prefix, URLs, slashes, inner spaces and any YAML structure are refused.
 */

/** The accepted username shape: letter first, one segment, 5–32 characters. */
export const telegramBotUsernamePattern = /^[A-Za-z][A-Za-z0-9_]{4,31}$/

/**
 * Trim and validate in one step: returns the username to carry, or null when
 * the shape is not acceptable. Never throws, never quotes the value.
 */
export function normalizeTelegramBotUsername(
  value: string | undefined | null,
): string | null {
  if (typeof value !== "string") return null
  const name = value.trim()
  return telegramBotUsernamePattern.test(name) ? name : null
}
