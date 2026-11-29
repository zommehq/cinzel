import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchBuild } from "./stale-tab"

afterEach(() => vi.unstubAllGlobals())

describe("public build response contract", () => {
  it("accepts an opaque build and disables caches and credentials", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ build: "opaque" }))
    vi.stubGlobal("fetch", fetch)
    const signal = new AbortController().signal
    expect(await fetchBuild(signal)).toBe("opaque")
    expect(fetch).toHaveBeenCalledWith("/_app-build", {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    })
  })
  for (const [name, response] of [
    ["500", Response.json({ build: "other" }, { status: 500 })],
    [
      "HTML",
      new Response("<html>proxy</html>", {
        headers: { "content-type": "text/html" },
      }),
    ],
    [
      "malformed JSON",
      new Response("{", { headers: { "content-type": "application/json" } }),
    ],
    ["null", Response.json(null)],
    ["array", Response.json(["other"])],
    ["number", Response.json({ build: 42 })],
    ["empty", Response.json({ build: "" })],
    ["extra fields", Response.json({ build: "other", error: "proxy" })],
  ] as const) {
    it(`ignores ${name}`, async () => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response))
      expect(await fetchBuild(new AbortController().signal)).toBeNull()
    })
  }
  it("ignores network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network")))
    expect(await fetchBuild(new AbortController().signal)).toBeNull()
  })
})

describe("visible build probes", () => {
  afterEach(() => vi.useRealTimers())
  async function fixture() {
    vi.useFakeTimers()
    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" })
    vi.stubGlobal("document", doc)
    const fetch = vi.fn().mockResolvedValue(Response.json({ build: "test" }))
    // Each request gets its own body, as on the network.
    fetch.mockImplementation(async () => Response.json({ build: "test" }))
    vi.stubGlobal("fetch", fetch)
    const changed = vi.fn()
    const { watchBuild } = await import("./stale-tab")
    const stop = watchBuild(changed)
    const visibility = async (state: string) => {
      doc.visibilityState = state
      doc.dispatchEvent(new Event("visibilitychange"))
      await vi.advanceTimersByTimeAsync(0)
    }
    return { fetch, changed, stop, visibility }
  }
  it("does no hidden work and enforces the minute limit across visibility and timer", async () => {
    const f = await fixture()
    try {
      await vi.advanceTimersByTimeAsync(600_000)
      expect(f.fetch).toHaveBeenCalledTimes(0)
      await f.visibility("visible")
      expect(f.fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(59_999)
      await f.visibility("visible")
      expect(f.fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await f.visibility("visible")
      expect(f.fetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(540_000)
      expect(f.fetch).toHaveBeenCalledTimes(3)
      expect(f.changed).not.toHaveBeenCalled()
    } finally {
      f.stop()
    }
  })
  it("reports a rollback once without reloading, then stops polling", async () => {
    const f = await fixture()
    f.fetch.mockImplementation(async () =>
      Response.json({ build: "earlier-build" }),
    )
    try {
      await f.visibility("visible")
      expect(f.changed).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_200_000)
      expect(f.fetch).toHaveBeenCalledTimes(1)
    } finally {
      f.stop()
    }
  })
  it("cancels an in-flight probe and ignores its late result on unmount", async () => {
    const f = await fixture()
    let complete: (response: Response) => void = () => {}
    f.fetch.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          complete = resolve
        }),
    )
    try {
      await f.visibility("visible")
      const signal = f.fetch.mock.calls[0]?.[1]?.signal as AbortSignal
      f.stop()
      expect(signal.aborted).toBe(true)
      complete(Response.json({ build: "different" }))
      await vi.advanceTimersByTimeAsync(600_000)
      expect(f.changed).not.toHaveBeenCalled()
      expect(f.fetch).toHaveBeenCalledTimes(1)
    } finally {
      f.stop()
    }
  })
})
