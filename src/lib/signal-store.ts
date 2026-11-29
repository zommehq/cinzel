/**
 * A framework-free observable scope used by the client-state modules
 * (attachment panel, assistant chat, board drag). A scope hands out signals
 * (`[get, set]` pairs) and one subscription for the whole scope, which is
 * what `useSyncExternalStore` needs: React subscribes to the scope and
 * re-renders when `getVersion()` changes, then reads the plain getters.
 *
 * API:
 * - `createSignalScope()` → `{ signal, subscribe, getVersion }`
 * - `signal(initial)` → `[get, set]`; `set` takes a value or an updater and
 *   notifies only when the value changed (`Object.is`).
 * - `subscribe(listener)` → unsubscribe function.
 * - `getVersion()` → a counter that grows on every change.
 *
 * Writes notify synchronously; the getters always return the latest value,
 * so async state machines can read their own state between awaits.
 */
export type Setter<T> = (value: T | ((current: T) => T)) => void

export interface SignalScope {
  getVersion: () => number
  signal: <T>(initial: T) => [() => T, Setter<T>]
  subscribe: (listener: () => void) => () => void
}

export function createSignalScope(): SignalScope {
  let version = 0
  const listeners = new Set<() => void>()
  const notify = () => {
    version += 1
    for (const listener of [...listeners]) listener()
  }
  return {
    getVersion: () => version,
    signal: <T>(initial: T): [() => T, Setter<T>] => {
      let value = initial
      return [
        () => value,
        (next) => {
          const resolved =
            typeof next === "function"
              ? (next as (current: T) => T)(value)
              : next
          if (Object.is(resolved, value)) return
          value = resolved
          notify()
        },
      ]
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
