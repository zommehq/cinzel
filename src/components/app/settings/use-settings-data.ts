import { useRouter } from "@tanstack/react-router"
import { useCallback, useEffect, useRef, useState } from "react"

export type SettingsData<T> =
  | { status: "pending" }
  | { status: "ready"; data: T }
  | { status: "error"; error: unknown }

/**
 * Loads one settings section's data on mount (the modal has no route
 * loader) and loads it again whenever the router reloads the same location
 * — what every section's write already does with `router.invalidate()`, so
 * the section stays as fresh as the old route loader kept it.
 *
 * A reload keeps the current data on screen until the new answer lands;
 * only the latest request may paint, and nothing paints after unmount.
 */
export function useSettingsData<T>(load: () => Promise<T>): SettingsData<T> {
  const router = useRouter()
  const [state, setState] = useState<SettingsData<T>>({ status: "pending" })
  const loadRef = useRef(load)
  loadRef.current = load
  const request = useRef(0)
  const mounted = useRef(true)

  const run = useCallback(async () => {
    request.current += 1
    const ticket = request.current
    try {
      const data = await loadRef.current()
      if (!mounted.current || ticket !== request.current) return
      setState({ data, status: "ready" })
    } catch (error) {
      if (!mounted.current || ticket !== request.current) return
      setState({ error, status: "error" })
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void run()
    // `onResolved` with the same href is an invalidation (a navigation that
    // changes the URL, such as switching sections, has `hrefChanged`).
    const unsubscribe = router.subscribe("onResolved", (event) => {
      if (!event.hrefChanged) void run()
    })
    return () => {
      mounted.current = false
      unsubscribe()
    }
  }, [router, run])

  return state
}
