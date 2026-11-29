import { useEffect } from "react"

/*
 * `html[data-hydrated]` is the readiness signal the e2e specs wait for; no
 * product code reads it. An effect in the root fires before the matched
 * routes hydrate (React hydrates their Suspense boundaries in later passes),
 * so a key pressed at that point found no listener (⌘K). The marker waits
 * until every interactive host element is hydrated. React keeps its fiber
 * on each hydrated host element under a `__reactFiber$` key: an internal
 * detail, hence the 5 s fallback, which only makes the signal late.
 *
 * Mounted by the root component and by the router's default error
 * component, which replaces the root when the root `beforeLoad` fails.
 * Two mounted markers only set the same attribute.
 */

/** React stores its fiber on every host element it has hydrated. */
function hasFiber(element: Element): boolean {
  for (const key in element) if (key.startsWith("__reactFiber$")) return true
  return false
}

function treeHydrated(): boolean {
  const nodes = document.body.querySelectorAll(
    "button,a,input,textarea,select,form,[data-slot]",
  )
  for (const node of nodes) {
    if (node.closest("[data-slot='markdown']")) continue
    if (!hasFiber(node)) return false
  }
  return true
}

export function HydrationMarker() {
  useEffect(() => {
    let frame = 0
    const started = performance.now()
    const tick = () => {
      if (treeHydrated() || performance.now() - started > 5000) {
        document.documentElement.dataset.hydrated = "true"
        return
      }
      frame = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(frame)
  }, [])
  return null
}
