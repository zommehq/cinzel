import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  cachedLocale,
  cachedShell,
  clearLocaleCache,
  invalidateShellCache,
  SHELL_TTL_MS,
} from "@/lib/router-data-cache"

const signedIn = { authenticated: true, needsWorkspace: false, teams: [] }
const signedOut = { authenticated: false, needsWorkspace: false }
const onboarding = { authenticated: true, needsWorkspace: true }

function client() {
  vi.stubGlobal("window", {})
}

beforeEach(() => {
  clearLocaleCache()
  invalidateShellCache()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("cachedLocale", () => {
  test("loads once on the client until the language changes", async () => {
    client()
    const first = { explicit: true, locale: "en" }
    const load = vi.fn(async () => first)
    await cachedLocale(load)
    expect(await cachedLocale(load)).toBe(first)
    expect(load).toHaveBeenCalledTimes(1)

    clearLocaleCache()
    await cachedLocale(load)
    expect(load).toHaveBeenCalledTimes(2)
  })

  test("drops a response that settles after the cache was cleared", async () => {
    client()
    let resolveOld!: (value: string) => void
    const old = cachedLocale(
      () =>
        new Promise<string>((resolve) => {
          resolveOld = resolve
        }),
    )
    clearLocaleCache()
    const fresh = await cachedLocale(async () => "en")
    resolveOld("pt-BR")
    expect(await old).toBe("pt-BR")
    // The stale response must not repopulate the cache.
    expect(await cachedLocale(async () => "en")).toBe(fresh)
  })

  test("never caches during SSR", async () => {
    const load = vi.fn(async () => ({ explicit: false, locale: "pt-BR" }))
    await cachedLocale(load)
    await cachedLocale(load)
    expect(load).toHaveBeenCalledTimes(2)
  })
})

describe("cachedShell", () => {
  test("a preload reuses the same cached shell value however old it is", async () => {
    client()
    const cached = { ...signedIn, workspace: "ws-a" }
    const load = vi.fn(async () => cached)
    await cachedShell(load)
    vi.advanceTimersByTime(SHELL_TTL_MS * 10)
    expect(await cachedShell(load, { preload: true })).toBe(cached)
    expect(load).toHaveBeenCalledTimes(1)
  })

  test("a navigation reuses the same shell only while it is fresh", async () => {
    client()
    const cached = { ...signedIn, workspace: "ws-a" }
    const load = vi.fn(async () => cached)
    await cachedShell(load)
    vi.advanceTimersByTime(SHELL_TTL_MS - 1)
    expect(await cachedShell(load)).toBe(cached)
    expect(load).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)
    await cachedShell(load)
    expect(load).toHaveBeenCalledTimes(2)
  })

  test("invalidating drops the shell", async () => {
    client()
    const load = vi.fn(async () => signedIn)
    await cachedShell(load)
    invalidateShellCache()
    await cachedShell(load, { preload: true })
    expect(load).toHaveBeenCalledTimes(2)
  })

  test("drops a shell response that settles after an invalidation", async () => {
    client()
    const workspaceA = { ...signedIn, workspace: "ws-a" }
    const workspaceB = { ...signedIn, workspace: "ws-b" }
    let resolveOld!: (value: typeof workspaceA) => void
    const old = cachedShell(
      () =>
        new Promise<typeof workspaceA>((resolve) => {
          resolveOld = resolve
        }),
    )
    invalidateShellCache()
    await cachedShell(async () => workspaceB)
    resolveOld(workspaceA)
    expect(await old).toBe(workspaceA)
    // The late A must not shadow the fresh B for the next 30 s (or for
    // unlimited preloads).
    expect(await cachedShell(async () => workspaceB)).toBe(workspaceB)
    vi.advanceTimersByTime(SHELL_TTL_MS * 10)
    expect(await cachedShell(async () => workspaceB, { preload: true })).toBe(
      workspaceB,
    )
  })

  test.each([
    ["signed out", signedOut],
    ["without a workspace", onboarding],
  ])(
    "never caches a shell %s, so redirects see the next answer",
    async (_, first) => {
      client()
      const load = vi
        .fn<() => Promise<typeof signedIn | typeof first>>()
        .mockResolvedValueOnce(first)
        .mockResolvedValue(signedIn)
      expect(await cachedShell(load)).toBe(first)
      expect(await cachedShell(load)).toBe(signedIn)
      expect(load).toHaveBeenCalledTimes(2)
    },
  )

  test("never caches during SSR", async () => {
    const load = vi.fn(async () => signedIn)
    await cachedShell(load)
    await cachedShell(load, { preload: true })
    expect(load).toHaveBeenCalledTimes(2)
  })
})
