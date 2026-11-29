import type { AppDatabase } from "@/server/commands/types"
import {
  deliverDueWebhooks,
  pruneWebhookDeliveries,
  type WebhookDeliveryEnv,
  webhookDeliveryBatch,
} from "@/server/commands/webhook-delivery"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"

/** Header EdgeR sets on its in-process cron requests (and strips from others). */
export const EDGER_INTERNAL_HEADER = "x-edger-internal"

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
 * `POST /_internal/webhooks/deliver`: one bounded delivery run
 * (`webhookDeliveryBatch` rows) plus the retention prune, answering the
 * counts only. Accepted only with `x-edger-internal: true`, which EdgeR sets
 * on its own cron requests and strips from every non-root caller; anything
 * else is a 404, like a path that does not exist, and a non-POST method a
 * 405. On a runtime that does not strip the header (Node/Docker), a forged
 * call can only make the server do what the next tick would do anyway: the
 * run is idempotent (leases, unique delivery rows) and bounded, and the
 * answer carries counts, never URLs, payloads or secrets. Failures answer
 * 500 with a constant body and one constant log line.
 */
export async function handleWebhookCronRequest(
  request: Request,
  deps: {
    db?: AppDatabase
    env?: WebhookDeliveryEnv &
      Partial<Pick<AppEnv, "DATABASE_AUTH_TOKEN" | "DATABASE_URL">>
    fetchImpl?: typeof fetch
    now?: Date
  } = {},
): Promise<Response> {
  // EdgeR's cron is an in-process request: it never carries the headers a
  // proxy adds, which every request through Traefik (or Cloudflare) has.
  // Refusing them keeps a forged internal header from the public host out
  // on runtimes that do not strip it (Node/Docker), like the root-token
  // route does.
  if (
    request.headers.get(EDGER_INTERNAL_HEADER) !== "true" ||
    PROXY_HEADERS.some((name) => request.headers.has(name))
  ) {
    return new Response(null, { status: 404 })
  }
  if (request.method !== "POST") {
    return new Response(null, { headers: { Allow: "POST" }, status: 405 })
  }
  try {
    const env = deps.env ?? getEnv()
    const db = deps.db ?? getDb(env)
    const delivered = await deliverDueWebhooks(db, env, {
      fetchImpl: deps.fetchImpl,
      limit: webhookDeliveryBatch,
      now: deps.now,
    })
    const pruned = await pruneWebhookDeliveries(db, { now: deps.now })
    return new Response(JSON.stringify({ ...delivered, pruned }), {
      headers: jsonHeaders,
      status: 200,
    })
  } catch {
    console.warn("cinzel webhook cron failed")
    return new Response('{"status":"error"}', {
      headers: jsonHeaders,
      status: 500,
    })
  }
}
