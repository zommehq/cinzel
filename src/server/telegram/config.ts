/**
 * The runtime view of the CIN-76 bot configuration: what the scheduler needs
 * before it touches the database or the Bot API. The username rule is the
 * installer's own (`@/lib/telegram-bot-username`, shared with the settings
 * section). The token is checked against the exact shape
 * `createTelegramBotApi` format-checks before its first request
 * (`bot-api.ts`, `TOKEN_PATTERN` — a local copy, the adapter keeps its
 * pattern private), so an unusable token is a missing configuration here and
 * never reaches a query or a fetch. The persistent identity of the cursor
 * and the delivery gate is the token's public decimal prefix, the same id
 * the adapter carries in the request URL; a prefix outside the 1–20-digit
 * no-leading-zero shape (`BOT_ID_PATTERN` of `poll-updates.ts` and
 * `deliver.ts`) is likewise an unusable configuration, not a runtime error.
 *
 * The token value never leaves this record: no result, log or response
 * carries it.
 */

import { normalizeTelegramBotUsername } from "@/lib/telegram-bot-username"
import type { AppEnv } from "@/server/env"

/** Copy of `bot-api.ts`'s `TOKEN_PATTERN`: `<1–20 digits>:<1–64 base64url>`. */
const TOKEN_PATTERN = /^[0-9]{1,20}:[A-Za-z0-9_-]{1,64}$/

/** Copy of the consumers' `BOT_ID_PATTERN`: public decimal id, no leading zero. */
const BOT_ID_PATTERN = /^[1-9][0-9]{0,19}$/

export interface TelegramRuntimeConfig {
  /** The public decimal bot id: the token's validated numeric prefix. */
  botId: string
  token: string
  username: string
}

/**
 * The bot record the tick runs on, or null when the instance is not
 * configured (absent, blank, or any shape the adapter would refuse). The
 * secret that seals and opens chats is part of the configuration: without
 * it the tick could confirm nothing, and a half-configured bot must not
 * consume pending queue rows. A null here means: no database read, no Bot
 * API call.
 */
export function telegramRuntimeConfig(
  env: Pick<
    AppEnv,
    "BETTER_AUTH_SECRET" | "TELEGRAM_BOT_TOKEN" | "TELEGRAM_BOT_USERNAME"
  >,
): TelegramRuntimeConfig | null {
  const token = env.TELEGRAM_BOT_TOKEN?.trim()
  const username = normalizeTelegramBotUsername(env.TELEGRAM_BOT_USERNAME)
  if (
    !token ||
    !username ||
    typeof env.BETTER_AUTH_SECRET !== "string" ||
    env.BETTER_AUTH_SECRET.length === 0 ||
    !TOKEN_PATTERN.test(token)
  ) {
    return null
  }
  const botId = token.slice(0, token.indexOf(":"))
  if (!BOT_ID_PATTERN.test(botId)) {
    return null
  }
  return { botId, token, username }
}
