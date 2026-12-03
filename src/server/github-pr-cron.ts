import type { AppDatabase } from "@/server/commands/types"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"
import { parseGithubAppConfig } from "./github/config"
import { runGithubPrTick } from "./github/tick"

declare const __CINZEL_EDGER_BUILD__: boolean | undefined

const isEdgerBundle =
  typeof __CINZEL_EDGER_BUILD__ !== "undefined" &&
  __CINZEL_EDGER_BUILD__ === true
const proxyHeaders = [
  "cf-connecting-ip",
  "forwarded",
  "x-forwarded-for",
  "x-real-ip",
] as const
const refreshIntervalMs = 15_000
const failureLog = "cinzel github PR refresh failed"
const responseHeaders = { "Cache-Control": "no-store" }

interface RuntimeDeps {
  env?: () => AppEnv
  fetchImpl?: typeof fetch
  getDatabase?: (env: AppEnv) => AppDatabase
  now?: () => Date
}

function refreshGithubPrs(deps: RuntimeDeps) {
  const env = (deps.env ?? getEnv)()
  return runGithubPrTick({
    config: parseGithubAppConfig(env),
    db: () => (deps.getDatabase ?? getDb)(env),
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  })
}

type Interval = number | { unref?: () => void }

/**
 * Refresh immediately after Node starts, then on its normal cadence.
 * An in-flight refresh covers any interval that elapses before it finishes.
 */
export function startGithubPrCron(
  deps: RuntimeDeps & {
    clearIntervalFn?: (timer: Interval) => void
    setIntervalFn?: (refresh: () => void, ms: number) => Interval
  } = {},
): { stop: () => void } {
  const setTimer = deps.setIntervalFn ?? setInterval
  const clearTimer =
    deps.clearIntervalFn ??
    ((timer) => clearInterval(timer as ReturnType<typeof setInterval>))
  let running = false
  let stopped = false

  async function refresh() {
    if (running || stopped) return
    running = true
    try {
      await refreshGithubPrs(deps)
    } catch {
      console.warn(failureLog)
    } finally {
      running = false
    }
  }

  const timer = setTimer(() => void refresh(), refreshIntervalMs)
  if (typeof timer !== "number") timer.unref?.()
  void refresh()
  return {
    stop: () => {
      stopped = true
      clearTimer(timer)
    },
  }
}

/**
 * EdgeR grants the internal header to its own cron and strips it from
 * public requests. The bundle marker keeps the same path closed on Node.
 */
export async function handleGithubPrCronRequest(
  request: Request,
  deps: RuntimeDeps & { edgerBundle?: boolean } = {},
): Promise<Response> {
  if (
    !(deps.edgerBundle ?? isEdgerBundle) ||
    request.headers.get("x-edger-internal") !== "true" ||
    proxyHeaders.some((name) => request.headers.has(name))
  ) {
    return new Response(null, { status: 404 })
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } })
  }
  try {
    const result = await refreshGithubPrs(deps)
    return Response.json(result, { headers: responseHeaders })
  } catch {
    console.warn(failureLog)
    return Response.json(
      { status: "error" },
      { status: 500, headers: responseHeaders },
    )
  }
}
