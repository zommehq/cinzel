import { emitOverdueUpdateReminders } from "@/server/commands/pending-decisions"
import type { AppDatabase } from "@/server/commands/types"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"

/** Header EdgeR sets on its in-process cron requests (and strips from others). */
const EDGER_INTERNAL_HEADER = "x-edger-internal"

/**
 * Build marker of the EdgeR bundle: only `vite.config.edger.ts` defines it.
 * Everywhere else (the node build, `vite dev`, vitest) it stays a free
 * variable, so read it through `typeof` and treat absence as false — the
 * fail-closed direction: no marker, no scheduler.
 */
declare const __CINZEL_EDGER_BUILD__: boolean | undefined

const IS_EDGER_BUNDLE =
  typeof __CINZEL_EDGER_BUILD__ !== "undefined" &&
  __CINZEL_EDGER_BUILD__ === true

const PROXY_HEADERS = [
  "cf-connecting-ip",
  "forwarded",
  "x-forwarded-for",
  "x-real-ip",
] as const

const jsonHeaders = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
}

/**
 * `POST /_internal/pending-decisions/scan`: one bounded overdue-update pass
 * (CIN-133, `emitOverdueUpdateReminders`), called by the EdgeR cron hourly
 * (`edger/manifest.yaml`). The seven-day update cadence needs an hourly tick
 * only to bound how late a reminder lands and to pick up a reassignment
 * within a cycle; the write itself is idempotent per cycle.
 *
 * The scheduler identity is a property of the bundle, never of a client
 * header: this route only runs the pass inside an EdgeR build, where EdgeR
 * sets `x-edger-internal: true` on its own in-process cron calls and strips
 * it from every other request. On any other target the Bun server is
 * documented as a runtime that does not strip or authenticate the internal
 * header itself (`docs/developers/08-webhooks.adoc`, the Node/Docker note;
 * same reasoning as `webhook-cron.ts`), so a request that reaches the route
 * there can only be public and the route answers 404 like a missing path,
 * for every method.
 *
 * Inside the EdgeR bundle the guard is the one the manifest cron relies on:
 * accepted with `x-edger-internal: true` and no proxy headers, else a 404
 * like a missing path; a non-POST method is a 405. The body answers counts
 * only. Failures answer 500 with a constant body and one constant log line,
 * and the next tick retries the un-emitted cycles.
 */
export async function handlePendingDecisionsCronRequest(
  request: Request,
  deps: {
    db?: AppDatabase
    /**
     * The EdgeR-bundle capability, injected locally by the discriminating
     * tests. Defaults to the build marker; the HTTP route calls this handler
     * without deps, so no request input can set it.
     */
    edgerBundle?: boolean
    env?: AppEnv
    now?: Date
  } = {},
): Promise<Response> {
  if (
    !(deps.edgerBundle ?? IS_EDGER_BUNDLE) ||
    request.headers.get(EDGER_INTERNAL_HEADER) !== "true" ||
    PROXY_HEADERS.some((name) => request.headers.has(name))
  ) {
    return new Response(null, { status: 404 })
  }
  if (request.method !== "POST") {
    return new Response(null, { headers: { Allow: "POST" }, status: 405 })
  }
  try {
    const db = deps.db ?? getDb(deps.env ?? getEnv())
    const result = await emitOverdueUpdateReminders(db, { now: deps.now })
    return new Response(JSON.stringify(result), {
      headers: jsonHeaders,
      status: 200,
    })
  } catch {
    console.warn("cinzel pending-decisions cron failed")
    return new Response('{"status":"error"}', {
      headers: jsonHeaders,
      status: 500,
    })
  }
}
