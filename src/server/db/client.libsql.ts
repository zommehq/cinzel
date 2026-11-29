import { createClient } from "@libsql/client"
import { drizzle } from "drizzle-orm/libsql"
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core"
import type { AppEnv } from "@/server/env"
import { combineAbortSignals, type GetDbOptions } from "./client-options"
import * as schema from "./schema"

/**
 * Minimum sqlite database the commands accept (`AppDatabase` in
 * `commands/types.ts`). LibSQL and D1 both have to stay assignable to it.
 */
export type DB = BaseSQLiteDatabase<"async" | "sync", unknown, typeof schema>

/**
 * `http:` / `https:` / `libsql:` URLs go through the HTTP driver; `file:`
 * and `:memory:` use the native driver (which never calls `fetch`).
 */
function isRemoteUrl(url: string): boolean {
  const lowered = url.toLowerCase()
  return (
    lowered.startsWith("http://") ||
    lowered.startsWith("https://") ||
    lowered.startsWith("libsql:")
  )
}

export function getDb(
  env: Pick<AppEnv, "DATABASE_URL" | "DATABASE_AUTH_TOKEN">,
  options: GetDbOptions = {},
): DB {
  if (!env.DATABASE_URL) {
    throw new Error("Missing environment variable: DATABASE_URL")
  }
  const client = createClient({
    url: env.DATABASE_URL,
    authToken: env.DATABASE_AUTH_TOKEN || undefined,
    // The health probe (P6) passes a fixed-deadline signal. Re-issuing the
    // request through the injected `fetch` with a COMBINED signal (the
    // request's own signal plus the probe's) is the only real cancellation
    // point of the HTTP driver — `Promise.race`/`close()` would only bound
    // the response while the request to the server stays pending (review
    // T001137 F5, proven by probe). The file/native driver ignores `fetch`
    // entirely, so this is only wired for remote URLs.
    ...(isRemoteUrl(env.DATABASE_URL) && options.signal
      ? {
          fetch: (request: Request) =>
            fetch(
              new Request(request, {
                signal: combineAbortSignals(request.signal, options.signal),
              }),
            ),
        }
      : {}),
  })
  return drizzle(client, { schema })
}
