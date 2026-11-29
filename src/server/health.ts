import { requestCameThroughProxy } from "@/server/auth/root-token"
import type { GetDbOptions } from "@/server/db/client-options"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"

/**
 * Private app + database health probe (P6, contract 2026-09-30).
 *
 * `GET /_health/ready` answers whether this process can reach its own
 * database: `200 {"status":"ok"}` or `503 {"status":"unavailable"}`,
 * `no-store` JSON. It is DETECTION, not gating: nothing in the deployment
 * (kubelet, CronJob, install gate) reads this path yet, and this slice does
 * not change liveness/readiness.
 *
 * Privacy contract: the response and the log carry only fixed strings.
 * A missing variable, a SQL error, a URL, a credential or a node id never
 * reaches the body or the log — every failure collapses to a boolean and a
 * static tag (`env` | `db` | `timeout`).
 *
 * The endpoint is private by design: the public IngressRoute excludes
 * `PathPrefix(/_health)`, and as defense in depth the handler answers 404
 * (like a path that does not exist) when ANY proxy header is present,
 * including an empty value — uniform, with no `ENV=local` exception. The
 * kubelet probe and a `kubectl port-forward` carry no proxy headers.
 */

export const HEALTH_READY_OK_BODY = '{"status":"ok"}'
export const HEALTH_READY_UNAVAILABLE_BODY = '{"status":"unavailable"}'

/**
 * The exact public path. The Start router matches case-insensitively and
 * normalizes a trailing slash, so the handler re-checks the literal itself:
 * `/_HEALTH/READY` would otherwise sail past the IngressRoute's
 * case-sensitive `!PathPrefix(/_health)` and still execute the probe.
 */
export const HEALTH_READY_PATH = "/_health/ready"

/**
 * Fixed internal deadline (300–1000 ms per contract). The HTTP input cannot
 * control it: the probe always runs for at most this long and the response
 * is bounded by it (plus the settle of the in-flight request).
 */
export const HEALTH_DB_TIMEOUT_MS = 500

/**
 * The minimal db surface the probe uses. `getDbImpl` is a test seam for the
 * provider factory; production always uses the provider default (libSQL,
 * reading `DATABASE_URL`).
 */
type ProbeDb = { get: (query: string) => unknown }
type ProbeOptions = {
  timeoutMs?: number
  getDbImpl?: (env: DbEnv, options: GetDbOptions) => ProbeDb
}

/**
 * The minimal env surface the probe reads: the libSQL client only needs
 * `DATABASE_URL` (+ the optional `DATABASE_AUTH_TOKEN`). `getDb` takes the
 * same `Pick`, so no wider env is required or accepted here.
 */
type DbEnv = Pick<AppEnv, "DATABASE_URL" | "DATABASE_AUTH_TOKEN">

/**
 * Single-flight, only while the query is in flight. Scoped per database
 * (sha-256 of URL+credential) so a probe for another base never inherits
 * this one's result, and nothing is cached after settle — a stale `ok`
 * from another environment is exactly the bug this slice must not ship.
 * The scope key is a digest, never the value: URL/credential never reach
 * the map key, the log or an artifact.
 */
const inflightProbes = new Map<string, Promise<boolean>>()

async function probeScopeKey(env: DbEnv): Promise<string> {
  const material = `${env.DATABASE_URL ?? ""}\u0000${
    env.DATABASE_AUTH_TOKEN ?? ""
  }`
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  )
  return `libsql:${Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`
}

/**
 * Run one probe and remember it only while it is in flight. `true`/`false`
 * are the whole result; the caller decides the status code.
 */
export async function checkDatabaseReady(
  env: DbEnv,
  options: ProbeOptions = {},
): Promise<boolean> {
  const key = await probeScopeKey(env)
  const existing = inflightProbes.get(key)
  if (existing) return existing
  const probe = runDatabaseProbe(env, options).finally(() => {
    inflightProbes.delete(key)
  })
  inflightProbes.set(key, probe)
  return probe
}

/**
 * One probe: open the database through the provider's `getDb` (new client,
 * closed again in `finally` — the probe never leaks the native pool that a
 * `file:` URL opens at creation), issue exactly one read-only `SELECT 1`
 * with the probe's abort signal, and collapse every error to `false`.
 */
export async function runDatabaseProbe(
  env: DbEnv,
  options: ProbeOptions = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? HEALTH_DB_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let timedOut = false
  controller.signal.addEventListener(
    "abort",
    () => {
      timedOut = true
    },
    { once: true },
  )
  let db: ProbeDb | undefined
  try {
    db =
      options.getDbImpl !== undefined
        ? options.getDbImpl(env, { signal: controller.signal })
        : getDb(env, { signal: controller.signal })
    await raceWithAbort(Promise.resolve(db.get("SELECT 1")), controller.signal)
    return true
  } catch {
    // Static tag only: the error message, the SQL, the URL and the
    // credential are deliberately not part of it.
    console.error(`health-probe: unavailable (${timedOut ? "timeout" : "db"})`)
    return false
  } finally {
    clearTimeout(timer)
    if (db) {
      try {
        await closeProbeClient(db as { $client?: unknown })
      } catch {
        // closing is best effort; the response is already decided
      }
    }
  }
}

export async function handleHealthReadyRequest(
  request: Request,
): Promise<Response> {
  // Proxy guard FIRST — before any env read or SQL. No ENV=local exception:
  // the guard is uniform in every environment.
  if (requestCameThroughProxy(request.headers)) {
    return new Response(null, { status: 404 })
  }
  // Strict literal path: the router matches case-insensitively, tolerates a
  // trailing slash and percent-decodes the path, but the endpoint (and the
  // IngressRoute exclusion that protects it) is the exact lowercase
  // `/_health/ready`. Decode once — a double-escaped path decodes to
  // `%5Fhealth/ready` and 404s; a malformed escape throws and 404s too.
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname)
  } catch {
    return new Response(null, { status: 404 })
  }
  if (pathname !== HEALTH_READY_PATH) {
    return new Response(null, { status: 404 })
  }
  if (request.method !== "GET") {
    // GET only: every other method answers before touching env or the
    // database (the router already matched the literal path, so this is the
    // app's 405, not Start's 404 page).
    return new Response(null, { status: 405 })
  }
  let env: AppEnv
  try {
    env = getEnv()
  } catch {
    console.error("health-probe: unavailable (env)")
    return unavailable()
  }
  const ok = await checkDatabaseReady(env)
  return ok ? okResponse() : unavailable()
}

function okResponse(): Response {
  return new Response(HEALTH_READY_OK_BODY, {
    status: 200,
    headers: fixedHeaders(),
  })
}

function unavailable(): Response {
  return new Response(HEALTH_READY_UNAVAILABLE_BODY, {
    status: 503,
    headers: fixedHeaders(),
  })
}

function fixedHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-type": "application/json",
  }
}

/**
 * `Promise.race` backstop for the drivers the probe's signal cannot cancel
 * natively (`file:`: a synchronous native call that the busy timeout, not
 * this deadline, bounds). For the libSQL HTTP driver the injected `fetch`
 * already rejects the query when the signal aborts; the race then just
 * settles first.
 */
function raceWithAbort<T>(query: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort)
      reject(new Error("health probe deadline"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    query.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

async function closeProbeClient(db: { $client?: unknown }): Promise<void> {
  const client = db.$client as
    | { close?: () => Promise<void> | void }
    | undefined
  const close = client?.close
  if (typeof close === "function") {
    await close.call(client)
  }
}
