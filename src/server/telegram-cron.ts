/**
 * The CIN-76 runtime tick: one call confirms pending `/start` links through
 * `pollTelegramUpdates`, then drains the delivery queue through
 * `deliverDueTelegram` (which re-validates link version, membership and
 * opt-in per row). Both entry points run this same `runTelegramTick`:
 *
 * - EdgeR: the cron in `edger/manifest.yaml` POSTs
 *   `/_internal/telegram/tick` every 15 s; the route below is the
 *   pending-decisions boundary — the EdgeR bundle marker, the exact internal
 *   header and the proxy-header refusal are checked before any
 *   configuration read or effect, so outside the EdgeR bundle the path
 *   answers 404 even with a forged header, and inside it a non-POST is 405.
 * - Node/Docker: no public route exists to start a tick. `server/index.ts`
 *   loads the compiled entrypoint and calls `startTelegramCron` after the
 *   migration; the timer is unref'd (it never keeps the process alive),
 *   coalesces overlapping fires into the one still running, and resolves a
 *   fresh database per tick (no process-global client).
 *
 * Budgets, coherent with the 15 s cron and the leases of the integrated
 * commands: the whole tick must finish inside EdgeR's default 30 s request
 * timeout (`TICK_ROUTE_BUDGET_MS`), counting from the tick's start. One Bot
 * API call (poll or send) runs under a 4 s transport deadline (`TICK_CALL_
 * DEADLINE_MS`: a 2 s long-poll hold plus a 2 s read margin, the smallest
 * the adapter accepts); the delivery batch admits new sends only while the
 * route budget still covers that last call plus a 2 s persistence margin
 * (`TICK_PERSIST_MARGIN_MS`), so the admission cutoff is at most 24 s from
 * the tick's start minus whatever the poll already spent — a slow poll
 * narrows the batch, and rows the cutoff turns away stay pending with no
 * attempt consumed. The poll lease and the gate lease are 60 s, so a full
 * tick (route budget, 30 s) fits inside both, and two overlapping ticks
 * serialize on them (`busy`/gate, never a double send). A failed short poll
 * never stops the queue pass: the poll's own result carries the fault and
 * the delivery run follows.
 *
 * Absent or invalid configuration is `{ "status": "off" }`: the database
 * resolver is never called and no fetch leaves the process. Results, errors
 * and logs carry states and counts only — no token, chat id, activation
 * link, message text or third-party cause.
 */

import type { AppDatabase } from "@/server/commands/types"
import { getDb } from "@/server/db-provider"
import { type AppEnv, getEnv } from "@/server/env"
import { createTelegramBotApi } from "@/server/telegram/bot-api"
import { telegramRuntimeConfig } from "@/server/telegram/config"
import {
  deliverDueTelegram,
  type TelegramDeliverResult,
} from "@/server/telegram/deliver"
import { prepareTelegramMessage } from "@/server/telegram/message"
import {
  pollTelegramUpdates,
  type TelegramPollOutcome,
} from "@/server/telegram/poll-updates"

/** Header EdgeR sets on its in-process cron requests (and strips from others). */
const EDGER_INTERNAL_HEADER = "x-edger-internal"

/**
 * Build marker of the EdgeR bundle: only `vite.config.edger.ts` defines it.
 * Everywhere else (the node build, `vite dev`, vitest) it stays a free
 * variable, so read it through `typeof` and treat absence as false — the
 * fail-closed direction: no marker, no scheduler route.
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

/** One constant log line for any tick failure; carries no cause. */
const TICK_LOG = "cinzel telegram cron failed"

/** The cadence of both entry points: the EdgeR cron and the Node timer. */
export const TELEGRAM_TICK_INTERVAL_MS = 15_000

/**
 * Long-poll hold sent to `getUpdates`: short on purpose, so one tick finishes
 * well inside the leases and the next 15 s tick is never a pile-up; delivery
 * latency is bounded by the cadence, not by the hold.
 */
const TICK_POLL_TIMEOUT_SECONDS = 2

/**
 * One Bot API call (poll or send) must finish within this: the smallest
 * deadline the adapter accepts over a 2 s hold (2 s + 2 s read margin). It
 * is the tick's own transport deadline: Telegram leaves through a direct
 * `fetch` to api.telegram.org (allowed by the manifest's `allowNet` grant),
 * not through the EdgeR egress guard, which covers webhook destinations.
 */
const TICK_CALL_DEADLINE_MS = 4_000

/**
 * The whole tick — poll, batch, the adapter's last call and persistence —
 * must answer inside this: EdgeR applies its default request timeout to the
 * cron route (the manifest sets no larger `timeout`), and a tick cut at the
 * ceiling loses its response and the worker's leases with it. Everything the
 * tick does counts against it from the tick's start.
 */
const TICK_ROUTE_BUDGET_MS = 30_000

/**
 * What the tick keeps free at the end, inside the route budget, for the
 * final settle/gate writes and the response: the batch admission cutoff is
 * `TICK_ROUTE_BUDGET_MS - TICK_CALL_DEADLINE_MS - TICK_PERSIST_MARGIN_MS`
 * after the tick's start, minus whatever the poll consumed, so an admitted
 * call's own deadline and the closing writes still fit under the ceiling.
 */
const TICK_PERSIST_MARGIN_MS = 2_000

export interface TelegramTickDeps {
  /**
   * Resolves the database to run on. Called only after the configuration
   * proved usable: with no configuration this never runs, so an unconfigured
   * instance touches neither the database nor the Bot API.
   */
  db: () => AppDatabase
  env: AppEnv
  /** Test seam for the transport; production uses the global fetch. */
  fetchImpl?: typeof fetch
  /**
   * Live clock for the lease and validity instants. It is passed to the
   * poll as a function (lease checks need the reading of the moment, not a
   * value frozen at tick start); the delivery date is taken fresh, from the
   * same time source, when the queue pass begins.
   */
  now?: () => Date
  /**
   * Batch-deadline clock handed to the delivery worker. Defaults to `now`,
   * so the delivery date and the deadline that times the batch never
   * disagree about what time it is.
   */
  batchClock?: () => number
}

/**
 * What one tick did: `off` ran no effect at all; `ran` carries the two
 * aggregate results, counts and fixed codes only.
 */
export type TelegramTickResult =
  | { status: "off" }
  | {
      delivery: TelegramDeliverResult
      poll: TelegramPollOutcome
      status: "ran"
    }

/**
 * One tick over the integrated commands. The poll answer never stops the
 * queue pass: a poll that throws outside its own contract (misuse the
 * config check already rules out) counts as one read failure and the
 * delivery run goes on. The clock is never frozen for the whole tick: the
 * poll reads it live (validity and lease comparisons must see the current
 * time, not the tick's start), and the queue pass stamps its own instant
 * when it begins, after the poll has spent its seconds, from the same time
 * source that will time the batch.
 */
export async function runTelegramTick(
  deps: TelegramTickDeps,
): Promise<TelegramTickResult> {
  const config = telegramRuntimeConfig(deps.env)
  if (config === null) return { status: "off" }
  const bot = createTelegramBotApi({
    deadlineMs: TICK_CALL_DEADLINE_MS,
    fetchImpl: deps.fetchImpl,
    longPollTimeoutSeconds: TICK_POLL_TIMEOUT_SECONDS,
    token: config.token,
  })
  const db = deps.db()
  const now = deps.now ?? (() => new Date())
  const batchClock = deps.batchClock ?? (() => now().getTime())
  // The route budget counts from here, before the poll: whatever the poll
  // spends narrows the batch's admission window instead of pushing the tick
  // past the EdgeR ceiling.
  const tickStartedAt = batchClock()
  let poll: TelegramPollOutcome
  try {
    poll = await pollTelegramUpdates(db, {
      authSecret: deps.env.BETTER_AUTH_SECRET,
      bot,
      botId: config.botId,
      now,
    })
  } catch {
    poll = { confirmed: 0, failure: "read", processed: 0, status: "failed" }
  }
  // The batch admits for as much of the route budget as the poll left:
  // minus the adapter deadline of a last call and the persistence margin,
  // minus the time already spent. A batch cut by this stays exact: rows
  // left behind are pending with their attempt count intact (deliver.ts).
  const admissionBudgetMs = Math.max(
    0,
    TICK_ROUTE_BUDGET_MS -
      TICK_CALL_DEADLINE_MS -
      TICK_PERSIST_MARGIN_MS -
      (batchClock() - tickStartedAt),
  )
  const delivery = await deliverDueTelegram(db, {
    appUrl: deps.env.APP_URL,
    authSecret: deps.env.BETTER_AUTH_SECRET,
    batchDeadlineMs: admissionBudgetMs,
    bot,
    botId: config.botId,
    clock: batchClock,
    now: new Date(batchClock()),
    prepareMessage: prepareTelegramMessage,
  })
  return { delivery, poll, status: "ran" }
}

/** A timer handle as `setInterval` returns it; `unref` keeps Node honest. */
type TickTimer = { unref?: () => void }

export interface TelegramCronHandle {
  stop: () => void
}

/**
 * The Node/Docker scheduler: runs one tick now and every
 * `TELEGRAM_TICK_INTERVAL_MS`, unref'd so the timer never keeps the process
 * alive on its own. A fire that arrives while a tick is still running is
 * coalesced into it (no pile-up; the next interval re-runs the work the
 * busy leases left behind). The database is resolved per tick, never held
 * as a process global. `setIntervalFn`/`clearIntervalFn` are the test seam.
 */
export function startTelegramCron(
  deps: {
    clearIntervalFn?: (timer: TickTimer) => void
    env?: () => AppEnv
    fetchImpl?: typeof fetch
    /** Database resolver, one call per tick; the test seam for the provider. */
    getDatabase?: (env: AppEnv) => AppDatabase
    setIntervalFn?: (fire: () => void, ms: number) => TickTimer
  } = {},
): TelegramCronHandle {
  const setIntervalFn =
    deps.setIntervalFn ??
    ((fire, ms) => setInterval(fire, ms) as unknown as TickTimer)
  const clearIntervalFn =
    deps.clearIntervalFn ?? ((timer) => clearInterval(timer as never))
  let running = false
  const fire = (): void => {
    if (running) return
    running = true
    try {
      const env = deps.env ? deps.env() : getEnv()
      void runTelegramTick({
        db: () => (deps.getDatabase ?? getDb)(env),
        env,
        fetchImpl: deps.fetchImpl,
      })
        .catch(() => console.warn(TICK_LOG))
        .finally(() => {
          running = false
        })
    } catch {
      running = false
      console.warn(TICK_LOG)
    }
  }
  // The bootstrap invocation itself: one tick now, then the 15 s cadence.
  fire()
  const timer = setIntervalFn(fire, TELEGRAM_TICK_INTERVAL_MS)
  timer.unref?.()
  return {
    stop: () => {
      clearIntervalFn(timer)
    },
  }
}

/**
 * `POST /_internal/telegram/tick`: one bounded tick, answering counts and
 * the `off` state only, `Cache-Control: no-store`. The guard is the
 * pending-decisions one, ahead of any configuration read or effect: without
 * the EdgeR bundle marker — every non-EdgeR target, forged header included
 * — the route answers 404 like a missing path; inside the bundle it accepts
 * only `x-edger-internal: true` with no proxy headers (404 otherwise) and a
 * non-POST method as 405. Failures answer 500 with a constant body and one
 * constant log line; the work resumes from the queue and the cursor.
 */
export async function handleTelegramCronRequest(
  request: Request,
  deps: {
    batchClock?: () => number
    db?: AppDatabase
    /**
     * The EdgeR-bundle capability, injected locally by the discriminating
     * tests. Defaults to the build marker; the HTTP route calls this handler
     * without deps, so no request input can set it.
     */
    edgerBundle?: boolean
    env?: AppEnv
    fetchImpl?: typeof fetch
    now?: () => Date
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
    const env = deps.env ?? getEnv()
    const result = await runTelegramTick({
      batchClock: deps.batchClock,
      db: () => deps.db ?? getDb(env),
      env,
      fetchImpl: deps.fetchImpl,
      now: deps.now,
    })
    return new Response(JSON.stringify(result), {
      headers: jsonHeaders,
      status: 200,
    })
  } catch {
    console.warn(TICK_LOG)
    return new Response('{"status":"error"}', {
      headers: jsonHeaders,
      status: 500,
    })
  }
}
