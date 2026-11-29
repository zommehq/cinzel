import type { ApiKeyConfigurationOptions } from "@better-auth/api-key"

/**
 * API keys for AI agents (MCP clients). One configuration: the key belongs to
 * a user (`referenceId` = `user.id`) and is bound to one workspace at issue
 * time through `metadata.workspaceId`; the actor is rebuilt from the real
 * membership on every request.
 *
 * `enableSessionForAPIKeys` stays off on purpose: enabling it would let a key
 * satisfy every `requireSession`/`requireWorkspaceMember` in the app,
 * including mutations never written for a non-human caller. Key access goes
 * through `resolveApiActor`, which only reaches what a transport exposes.
 *
 * The plugin HTTP endpoints (`/auth/api-key/*`) are blocked in
 * `auth-http.ts`; issuing and revoking keys happen through server functions.
 */

export const AGENT_API_KEY_CONFIG_ID = "agent"
export const AGENT_API_KEY_PREFIX = "cnz_agent_"
export const LEGACY_AGENT_API_KEY_PREFIX = "tsk_agent_"

/**
 * Disabled on purpose: the plugin limiter only resets its counter after MORE
 * than 60 s without a successful request (`evaluateRateLimit` compares
 * against `lastRequest`, which every success moves), so a steady client under
 * 120/min still hit the ceiling — and its `RATE_LIMITED` reached
 * `resolveApiActor` as the same 401 as a bad credential (production agents
 * got 401s in continuous use and recovered only after idling, 2026-10).
 * The fixed 120-per-60 s window per key lives in `api-key-rate-limit.ts`
 * (atomic, answered as 429 with `Retry-After`). With `enabled: false` the
 * plugin still records `lastRequest` on the key row, which the settings UI
 * reads as "last used".
 */
const AGENT_RATE_LIMIT = {
  enabled: false,
}

/** Clear-text characters kept (prefix included) only to identify the key in the UI. */
const STARTING_CHARACTERS = { charactersLength: 14, shouldStore: true }

/** Same ceiling as workspace/team names; the plugin default is 32. */
export const AGENT_API_KEY_MAX_NAME_LENGTH = 80

export const apiKeyConfigurations: ApiKeyConfigurationOptions[] = [
  {
    configId: AGENT_API_KEY_CONFIG_ID,
    defaultPrefix: AGENT_API_KEY_PREFIX,
    enableMetadata: true,
    enableSessionForAPIKeys: false,
    maximumNameLength: AGENT_API_KEY_MAX_NAME_LENGTH,
    rateLimit: AGENT_RATE_LIMIT,
    references: "user",
    requireName: true,
    startingCharactersConfig: STARTING_CHARACTERS,
  },
]
