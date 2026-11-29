export const BUILD_ID = __CINZEL_BUILD_ID__
export const BUILD_ENDPOINT = "/_app-build"

/** A failed probe is never evidence of a release. */
export async function fetchBuild(signal: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch(BUILD_ENDPOINT, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    })
    if (response.status !== 200) return null
    if (!response.headers.get("content-type")?.includes("application/json"))
      return null
    const data: unknown = await response.json()
    if (
      typeof data !== "object" ||
      data === null ||
      !("build" in data) ||
      typeof data.build !== "string" ||
      data.build.length === 0 ||
      Object.keys(data).length !== 1
    )
      return null
    return data.build
  } catch {
    return null
  }
}

/**
 * Whether a click on a stale tab should leave the old code behind: a link to
 * another path of the app, which the browser then follows instead of the
 * router. Navigation started by code stays with the router, because the
 * operation behind it may still have writes to make (the composer does), and
 * so do back and forward.
 */
export function opensAnotherPath(event: MouseEvent): boolean {
  if (event.defaultPrevented || !(event.target instanceof Element)) return false
  const link = event.target.closest("a[href]")
  if (!(link instanceof HTMLAnchorElement)) return false
  if (link.hasAttribute("download") || (link.target && link.target !== "_self"))
    return false
  return link.origin === location.origin && link.pathname !== location.pathname
}

/** One visible probe per minute, with a ten-minute background timer. */
export function watchBuild(onChanged: () => void): () => void {
  let lastChecked = -Infinity
  let pending: AbortController | undefined
  let stopped = false
  let changed = false
  const check = async () => {
    if (stopped || changed || document.visibilityState !== "visible" || pending)
      return
    const now = Date.now()
    if (now - lastChecked < 60_000) return
    lastChecked = now
    const controller = new AbortController()
    pending = controller
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
      const build = await fetchBuild(controller.signal)
      if (!stopped && build !== null && build !== BUILD_ID) {
        changed = true
        onChanged()
      }
    } finally {
      clearTimeout(timeout)
      pending = undefined
    }
  }
  document.addEventListener("visibilitychange", check)
  const timer = setInterval(check, 600_000)
  return () => {
    stopped = true
    clearInterval(timer)
    document.removeEventListener("visibilitychange", check)
    pending?.abort()
  }
}
