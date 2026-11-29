/**
 * Decides whether the sidebar should reload its data (views, unread count,
 * cycles) on a trigger (navigation, visibility change, first mount).
 *
 * Reloads when any of:
 * - it is the first load (lastLoadAt is null);
 * - the invalidation generation changed since the last load (a write);
 * - the last load is 30 s or older (TTL expiry, same as the shell cache).
 *
 * Does NOT reload on a plain navigation within the TTL window with no
 * intervening write.
 */

export const SIDEBAR_TTL_MS = 30_000

export interface SidebarReloadInput {
  /** Timestamp of the last successful sidebar load, or null if none yet. */
  lastLoadAt: number | null
  /** The shell-cache generation captured at the last sidebar load. */
  lastGeneration: number
  /** Current wall-clock milliseconds. */
  now: number
  /** Current shell-cache generation (from `shellCacheGeneration()`). */
  generation: number
}

export function shouldReloadSidebar(input: SidebarReloadInput): boolean {
  if (input.lastLoadAt === null) return true
  if (input.generation !== input.lastGeneration) return true
  return input.now - input.lastLoadAt >= SIDEBAR_TTL_MS
}
