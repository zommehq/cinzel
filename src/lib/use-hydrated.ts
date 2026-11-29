import { useSyncExternalStore } from "react"

const subscribe = () => () => {}

/**
 * False on the server and while React hydrates the server markup; true on
 * the client afterwards, including the first render of anything mounted by
 * a client-side navigation. Server-rendered forms keep their submit disabled
 * until then, so a fast click cannot fall through to a native form submit
 * that would discard the typed values. During hydration React renders with
 * the server value and then re-renders with `true`.
 */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
}
