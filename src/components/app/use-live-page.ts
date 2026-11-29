import { useRouter } from "@tanstack/react-router"
import { useEffect, useRef, useState } from "react"
import type {
  LiveEvent,
  LivePollInput,
  LivePollResult,
  LivePresenceUser,
  LiveScope,
} from "@/lib/live-fields"
import { createLivePoller } from "@/lib/live-poller"
import { useHydrated } from "@/lib/use-hydrated"
import { pollLiveFn } from "@/server/fns"

const defaultPoll = (input: LivePollInput) => pollLiveFn({ data: input })

/** Track actual edits independently of remote text deferred while focused. */
export function createLiveTextState(initial: string) {
  let value = initial
  let remote = initial
  let edited = false
  return {
    edit(next: string) {
      value = next
      edited = true
    },
    receive(next: string, focused: boolean): string | undefined {
      remote = next
      if (value === remote) edited = false
      if (!edited && !focused && value !== remote) {
        value = remote
        return value
      }
      return undefined
    },
    blur(): { value: string; save?: string } {
      if (!edited || value === remote) {
        value = remote
        edited = false
        return { value }
      }
      return { value, save: value }
    },
    reset(next: string) {
      value = remote = next
      edited = false
    },
  }
}

export function useLivePage({
  scope,
  initialCursor,
  isRelevant,
  poll = defaultPoll,
}: {
  scope: LiveScope
  initialCursor: string
  isRelevant: (event: LiveEvent) => boolean
  poll?: (input: LivePollInput) => Promise<LivePollResult>
}) {
  const router = useRouter(),
    hydrated = useHydrated()
  const identity = `${scope.type}\u0000${scope.id}`
  const current = useRef({ identity, isRelevant })
  current.current = { identity, isRelevant }
  const mounted = useRef(false)
  const transport = useRef<Promise<LivePollResult> | null>(null)
  const [view, setView] = useState<{
    identity: string
    presence: LivePresenceUser[]
  }>({ identity, presence: [] })
  const [liveVersion, setLiveVersion] = useState(0)
  const queue = useRef({ identity, busy: false, pending: false })
  if (queue.current.identity !== identity)
    queue.current = { identity, busy: false, pending: false }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    if (!hydrated) return
    let stopped = false
    const activeQueue = queue.current
    const valid = () => mounted.current && current.current.identity === identity
    async function refresh() {
      if (activeQueue.busy) {
        activeQueue.pending = true
        return
      }
      activeQueue.busy = true
      try {
        do {
          activeQueue.pending = false
          await router.invalidate({ sync: true })
          if (!valid()) return
          setLiveVersion((value) => value + 1)
        } while (activeQueue.pending)
      } finally {
        activeQueue.busy = false
      }
    }
    // The ref outlives a poller generation: a cursor/scope restart must not
    // overlap the request that the previous generation is still settling.
    async function serializedPoll(input: LivePollInput) {
      while (transport.current) {
        try {
          await transport.current
        } catch {
          /* An old refusal belongs to its generation. */
        }
      }
      if (stopped || !valid() || document.visibilityState !== "visible") {
        throw new DOMException("Live poll stopped", "AbortError")
      }
      const request = Promise.resolve().then(() => poll(input))
      transport.current = request
      try {
        return await request
      } finally {
        if (transport.current === request) transport.current = null
      }
    }
    const controller = createLivePoller({
      scope: { type: scope.type, id: scope.id },
      initialCursor,
      poll: serializedPoll,
      isRelevant: (event) => current.current.isRelevant(event),
      now: () => Date.now(),
      isVisible: () => document.visibilityState === "visible",
      setTimeout: (run, ms) => window.setTimeout(run, ms),
      clearTimeout: (timer) => window.clearTimeout(timer),
      onResult: async (result, events) => {
        if (stopped || !valid()) return
        setView({ identity, presence: result.presence })
        if (events.length || result.reset || result.overflow) await refresh()
      },
      onStop: () => {
        if (!stopped && valid()) setView({ identity, presence: [] })
      },
    })
    document.addEventListener("visibilitychange", controller.visibilityChanged)
    controller.start()
    return () => {
      stopped = true
      controller.stop()
      document.removeEventListener(
        "visibilitychange",
        controller.visibilityChanged,
      )
    }
  }, [hydrated, scope.type, scope.id, initialCursor, poll, router, identity])
  return {
    presence: view.identity === identity ? view.presence : [],
    liveVersion,
  }
}
