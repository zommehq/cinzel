import { eq, sql } from "drizzle-orm"
import type { AppDatabase } from "@/server/commands/types"
import { generateId } from "@/server/db/id"
import { rateLimit } from "@/server/db/schema"

/**
 * Fixed window per agent API key: at most 120 requests per 60 s.
 *
 * Replaces the `@better-auth/api-key` limiter for the agent configuration,
 * which only reset its counter after MORE than 60 s without any successful
 * request (its `evaluateRateLimit` compares against `lastRequest`, and every
 * success moves `lastRequest`): a steady client under 120/min still hit the
 * ceiling, and the plugin's `RATE_LIMITED` arrived at `resolveApiActor` as
 * the same 401 as a bad credential, so clients could not tell quota from an
 * invalid key and production agents recovered only after idling (2026-10).
 */
export const API_KEY_RATE_LIMIT_MAX = 120
export const API_KEY_RATE_LIMIT_WINDOW_MS = 60_000

/**
 * The bucket key in the shared `rate_limit` table. The `api-key:` namespace
 * keeps it distinct from Better Auth's per-IP + path keys, which never
 * contain the prefix.
 */
export function apiKeyRateLimitKey(apiKeyId: string): string {
  return `api-key:${apiKeyId}`
}

export type ApiKeyRateLimitDecision = {
  allowed: boolean
  /** Seconds until the window frees a slot; only set on denial. */
  retryAfterSeconds: number | null
}

/**
 * Checks and, when allowed, reserves one slot of the key's current window.
 *
 * `lastRequest` holds the WINDOW START in epoch ms and `count` the requests
 * reserved inside that window. The check and the reservation are ONE
 * conditional upsert (`INSERT … ON CONFLICT(key) DO UPDATE … WHERE …
 * RETURNING`), the same atomic-claim shape as `otp-send-throttle.ts`: the
 * window state is re-checked against the row as the statement runs, so
 * concurrent checks cannot drive `count` past the max. A window is expired
 * when `now - lastRequest >= window` OR `now < lastRequest` (the clock went
 * backwards: the start is in the future, so a new window begins). The
 * upsert's `WHERE` is the only path that writes — a denial leaves the row
 * untouched and returns no row, and no other statement runs on the common
 * path. `now` is injected so tests are deterministic; `Date.now()` in
 * production.
 *
 * The table is migration 0017's `rate_limit` (`id`, `key` unique, `count`,
 * `lastRequest` integer); the agent key id is its `key`, never the key's
 * secret value.
 */
export async function checkApiKeyRateLimit(
  db: AppDatabase,
  apiKeyId: string,
  now: number = Date.now(),
): Promise<ApiKeyRateLimitDecision> {
  const key = apiKeyRateLimitKey(apiKeyId)
  // Expired: the window ran out, or the clock went backwards past the
  // recorded start. In both cases the request starts a new window.
  const expired = sql`(${now} - ${rateLimit.lastRequest} >= ${API_KEY_RATE_LIMIT_WINDOW_MS} OR ${now} < ${rateLimit.lastRequest})`
  const [row] = await db
    .insert(rateLimit)
    .values({ count: 1, id: generateId(), key, lastRequest: now })
    .onConflictDoUpdate({
      // Denied — the row is inside a live window at the ceiling and the
      // statement is a no-op that returns nothing:
      where: sql`(${expired} OR ${rateLimit.count} < ${API_KEY_RATE_LIMIT_MAX})`,
      set: {
        count: sql`CASE WHEN ${expired} THEN 1 ELSE ${rateLimit.count} + 1 END`,
        lastRequest: sql`CASE WHEN ${expired} THEN ${now} ELSE ${rateLimit.lastRequest} END`,
      },
      target: rateLimit.key,
    })
    .returning({ count: rateLimit.count, lastRequest: rateLimit.lastRequest })
  if (row !== undefined) {
    return { allowed: true, retryAfterSeconds: null }
  }
  // Denied: read the row once to compute the wait until the window ends.
  const current = await db
    .select({ lastRequest: rateLimit.lastRequest })
    .from(rateLimit)
    .where(eq(rateLimit.key, key))
    .get()
  const windowEnd = (current?.lastRequest ?? now) + API_KEY_RATE_LIMIT_WINDOW_MS
  // A concurrent check may open the next window between the upsert and this
  // read, moving `lastRequest` past `now`; the wait never exceeds one window.
  const maxWaitSeconds = API_KEY_RATE_LIMIT_WINDOW_MS / 1000
  return {
    allowed: false,
    retryAfterSeconds: Math.min(
      maxWaitSeconds,
      Math.max(1, Math.ceil((windowEnd - now) / 1000)),
    ),
  }
}
