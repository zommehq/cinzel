/**
 * Client-side cache for the two `beforeLoad` server functions that every
 * navigation and every intent preload (hover/focus of a link) would
 * otherwise call again: the root locale and the `/_app` shell.
 *
 * - Locale: only the explicit choice in the settings modal (preferences) changes it,
 *   and that handler calls `clearLocaleCache()`.
 * - Shell: a preload reuses the cached shell; a navigation reuses it while
 *   it is younger than `SHELL_TTL_MS`. Only a signed-in shell with a
 *   workspace is cached, so the sign-in and onboarding redirects always
 *   see a fresh answer. `getRouter()` wraps `router.invalidate()` to drop
 *   it, so every mutation that invalidates also refreshes the shell.
 *
 * In-flight loads are guarded by a generation counter: a response that
 * settles after an invalidation belongs to a dead generation and is
 * dropped instead of repopulating the cache (e.g. a workspace switch or
 * a logout that finishes while an older preload is still in flight).
 *
 * The loaders are passed in by the routes, so this module never imports
 * the server functions. During SSR nothing is read or stored: one process
 * serves many users.
 */

export const SHELL_TTL_MS = 30_000

type ShellLike = { authenticated: boolean; needsWorkspace: boolean }

let locale: unknown = null
let localeGeneration = 0
let shell: { at: number; value: unknown } | null = null
let shellGeneration = 0

function isClient(): boolean {
  return typeof window !== "undefined"
}

export async function cachedLocale<T>(load: () => Promise<T>): Promise<T> {
  if (isClient() && locale !== null) return locale as T
  const generation = localeGeneration
  const value = await load()
  if (isClient() && generation === localeGeneration) locale = value
  return value
}

export async function cachedShell<T extends ShellLike>(
  load: () => Promise<T>,
  options: { preload?: boolean } = {},
): Promise<T> {
  if (
    isClient() &&
    shell &&
    (options.preload || Date.now() - shell.at < SHELL_TTL_MS)
  ) {
    return shell.value as T
  }
  const generation = shellGeneration
  const value = await load()
  if (isClient() && generation === shellGeneration) {
    shell =
      value.authenticated && !value.needsWorkspace
        ? { at: Date.now(), value }
        : null
  }
  return value
}

export function clearLocaleCache(): void {
  localeGeneration += 1
  locale = null
}

export function invalidateShellCache(): void {
  shellGeneration += 1
  shell = null
}

/**
 * At the auth boundary (sign-in, password reset, sign-out) drop the cached
 * shell and every cached route match, so the next user of this tab never
 * sees loader data that is still "fresh" from the previous session.
 */
export function resetSessionCaches(router: { clearCache: () => void }): void {
  invalidateShellCache()
  router.clearCache()
}

/**
 * Read-only view of the shell invalidation counter. Changes every time
 * `invalidateShellCache()` runs (i.e. every `router.invalidate()` call),
 * so consumers can detect "a write happened since my last load" without
 * subscribing to the router.
 */
export function shellCacheGeneration(): number {
  return shellGeneration
}

/**
 * After a write that navigates instead of calling `router.invalidate()`:
 * drop the cached route matches and the shell, which also bumps the
 * generation the sidebar watches, so its views, unread count and cycles
 * reload on the next resolved navigation.
 */
export function markWritten(router: { clearCache: () => void }): void {
  invalidateShellCache()
  router.clearCache()
}
