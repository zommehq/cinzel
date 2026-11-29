const MAX_CONCURRENT_CHECKS = 8

/**
 * Abandoned checks that are still pending: at this ceiling the next
 * revalidation round is skipped and logged instead of piling on more
 * checks that cannot answer.
 */
export const REVALIDATION_ABANDONED_CAP = 32

/**
 * A check that outlived its deadline is rejected with this marker. It is
 * inconclusive (the authorization question is still open), not a definite
 * refusal: the slot was freed at the deadline and the promise is abandoned.
 */
export const REVALIDATION_TIMEOUT: unique symbol = Symbol(
  "collab.revalidationTimeout",
)

interface Waiter {
  deadline: number
  reject: (reason: unknown) => void
  start: () => void
}

export interface RevalidationQueue {
  /**
   * Run `run` with at most eight checks in flight. A check that does not
   * settle within `timeoutMs` frees its slot at the deadline, its promise is
   * abandoned (rejected with `REVALIDATION_TIMEOUT`) and it is counted in
   * `abandoned` until it settles. Work whose deadline passes while it is
   * still queued is dropped without ever starting and is not counted.
   * A definite failure of `run` still rejects with that error.
   */
  check<T>(run: () => Promise<T>, timeoutMs: number): Promise<T>
  /** Abandoned checks that are still pending. */
  readonly abandoned: number
}

export function createRevalidationQueue(): RevalidationQueue {
  let active = 0
  let abandonedCount = 0
  const waiting: Waiter[] = []

  function freeSlot(): void {
    active--
    while (waiting.length > 0) {
      const next = waiting.shift()
      if (!next) continue
      if (Date.now() >= next.deadline) {
        // Expired while queued: dropped, never started, not abandoned.
        next.reject(REVALIDATION_TIMEOUT)
        continue
      }
      active++
      next.start()
      break
    }
  }

  function check<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs
    let settled = false
    const promise = new Promise<T>((resolve, reject) => {
      const begin = () => {
        let pending: Promise<unknown>
        try {
          pending = run()
        } catch (error) {
          settled = true
          reject(error)
          freeSlot()
          return
        }
        const timer = setTimeout(
          () => {
            if (settled) return
            settled = true
            abandonedCount++
            reject(REVALIDATION_TIMEOUT)
            freeSlot()
          },
          Math.max(0, deadline - Date.now()),
        )
        void Promise.resolve(pending).then(
          (value) => {
            if (settled) {
              // The deadline fired first: the slot was already freed and
              // the promise abandoned; settling only clears the count.
              abandonedCount--
              return
            }
            settled = true
            clearTimeout(timer)
            resolve(value as T)
            freeSlot()
          },
          (error) => {
            if (settled) {
              abandonedCount--
              return
            }
            settled = true
            clearTimeout(timer)
            reject(error)
            freeSlot()
          },
        )
      }
      if (active < MAX_CONCURRENT_CHECKS) {
        active++
        begin()
      } else {
        waiting.push({ deadline, reject, start: begin })
      }
    })
    return promise
  }

  return {
    check,
    get abandoned() {
      return abandonedCount
    },
  }
}
