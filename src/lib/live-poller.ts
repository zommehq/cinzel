import {
  LIVE_HEARTBEAT_INTERVAL_MS,
  LIVE_POLL_INTERVAL_MS,
  LIVE_POLL_MAX_BACKOFF_MS,
  type LiveEvent,
  type LivePollInput,
  type LivePollResult,
  type LiveScope,
} from "./live-fields"
export interface LivePollerOptions {
  poll: (input: LivePollInput) => Promise<LivePollResult>
  isVisible: () => boolean
  now: () => number
  setTimeout: (callback: () => void, delay: number) => number
  clearTimeout: (timer: number) => void
  onResult: (
    result: LivePollResult,
    relevantEvents: LiveEvent[],
  ) => void | Promise<void>
  onStop: (reason: "denied") => void
  isRelevant: (event: LiveEvent) => boolean
  scope: LiveScope
  initialCursor: string
}
function denied(error: unknown) {
  if (!error || typeof error !== "object") return false
  const value = error as { code?: unknown; name?: unknown; message?: unknown }
  return (
    ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(String(value.code)) ||
    ["UnauthorizedError", "ForbiddenError", "NotFoundError"].includes(
      String(value.name),
    ) ||
    [
      "errors.workspace.invalid",
      "errors.workspace.notFound",
      "errors.workspace.createFirst",
      "errors.common.unauthorized",
      "errors.common.forbidden",
      "errors.common.notFound",
      "errors.workspace.forbidden",
      "errors.issue.notFound",
      "errors.project.notFound",
      "errors.team.notFound",
    ].includes(String(value.message))
  )
}
export function createLivePoller(options: LivePollerOptions) {
  let active = false,
    generation = 0,
    busy = false,
    immediate = false,
    forceHeartbeat = true
  let cursor = options.initialCursor,
    lastHeartbeat: number | null = null,
    delay = LIVE_POLL_INTERVAL_MS
  let timer: number | undefined
  const clear = () => {
    if (timer !== undefined) options.clearTimeout(timer)
    timer = undefined
  }
  function schedule(wait: number) {
    clear()
    if (active && options.isVisible())
      timer = options.setTimeout(() => {
        timer = undefined
        void tick()
      }, wait)
  }
  async function tick() {
    if (!active || !options.isVisible()) return
    if (busy) {
      immediate = true
      return
    }
    busy = true
    immediate = false
    const own = generation
    const heartbeat =
      forceHeartbeat ||
      lastHeartbeat === null ||
      options.now() - lastHeartbeat >= LIVE_HEARTBEAT_INTERVAL_MS
    try {
      const result = await options.poll({
        cursor,
        scope: options.scope,
        heartbeat,
      })
      if (!active || own !== generation) return
      if (heartbeat) {
        lastHeartbeat = options.now()
        forceHeartbeat = false
      }
      delay = LIVE_POLL_INTERVAL_MS
      if (options.isVisible())
        await options.onResult(result, result.events.filter(options.isRelevant))
      if (active && own === generation) cursor = result.cursor
    } catch (error) {
      if (!active || own !== generation) return
      if (denied(error)) {
        active = false
        generation++
        clear()
        options.onStop("denied")
        return
      }
      delay = Math.min(delay * 2, LIVE_POLL_MAX_BACKOFF_MS)
    } finally {
      busy = false
      if (active && options.isVisible()) schedule(immediate ? 0 : delay)
    }
  }
  return {
    start() {
      if (active) return
      active = true
      generation++
      forceHeartbeat = true
      void tick()
    },
    stop() {
      active = false
      generation++
      immediate = false
      clear()
    },
    visibilityChanged() {
      clear()
      if (!active) return
      if (options.isVisible()) {
        forceHeartbeat = true
        void tick()
      } else {
        generation++
        immediate = false
      }
    },
  }
}
