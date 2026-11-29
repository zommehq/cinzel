import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { beforeAll, expect, test } from "vitest"

let script = ""
beforeAll(async () => {
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    stdin: {
      contents: `
        import * as React from "react"
        import { createRoot } from "react-dom/client"
        import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"
        import { useSettingsNavigation } from "@/components/app/settings/navigation"
        const history = createMemoryHistory({ initialEntries: ["/previous", "/origin"] })
        const originalBack = history.back.bind(history)
        let backs = 0
        const backQueue = []
        history.back = () => { backs++; backQueue.push(originalBack) }
        const output = document.getElementById("result")
        function show(value) { output.textContent = JSON.stringify(value) }
        let first, second, firstSettled = false, secondSettled = false
        const activeTimers = new Set()
        function showStats() {
          show({ backs, firstSettled, secondSettled, same: first === second,
            subscribers: history.subscribers.size, timers: activeTimers.size, at: history.location.href })
        }
        document.getElementById("track").onclick = () => {
          const set = window.setTimeout.bind(window), clear = window.clearTimeout.bind(window)
          window.setTimeout = (fn, ms, ...args) => {
            const id = set(() => { activeTimers.delete(id); fn(...args) }, ms)
            if (ms === 1000) activeTimers.add(id)
            return id
          }
          window.clearTimeout = id => { activeTimers.delete(id); clear(id) }
        }
        document.getElementById("stats").onclick = showStats
        document.getElementById("deliver-all").onclick = () => {
          while (backQueue.length) backQueue.shift()()
          queueMicrotask(showStats)
        }
        function App() {
          const { close, open } = useSettingsNavigation()
          return <>
            <button id="open" onClick={() => open("profile")}>Open</button>
            <button id="close" onClick={() => {
              const first = close()
              const second = close()
              show({ backs, same: first === second, settled: false })
              first.then(() => show({ backs, same: first === second, settled: true, at: history.location.href }))
            }}>Close twice</button>
            <button id="sequence" onClick={async () => {
              await close()
              await router.navigate({ to: "/destination", search: {} })
              show({ backs, at: history.location.href })
            }}>Close then navigate</button>
            {["push", "replace"].map(action => <button id={"interleave-" + action} key={action} onClick={async () => {
              let settled = false
              const promise = close()
              promise.then(() => {
                settled = true
                show({ backs, settled, at: history.location.href })
              })
              await router.navigate({ to: "/destination", search: {}, replace: action === "replace" })
              show({ backs, settled, at: history.location.href })
            }}>Close then {action} before back</button>)}
            <button id="life-close" onClick={() => {
              first = close()
              first.then(() => { firstSettled = true })
            }}>Start close</button>
            <button id="life-repeat" onClick={() => {
              second = close()
              second.then(() => { secondSettled = true })
            }}>Repeat close</button>
            <button id="life-push" onClick={async () => {
              await router.navigate({ to: "/destination", search: {} })
              await open("profile")
              second = close()
              second.then(() => { secondSettled = true })
            }}>Push, open and close</button>
            <button id="life-replace" onClick={async () => {
              await open("preferences", { replace: true })
              second = close()
              second.then(() => { secondSettled = true })
            }}>Replace section and close</button>
            <button id="release" onClick={() => backQueue.shift()?.()}>Deliver back</button>
            <button id="back" onClick={() => originalBack()}>Back</button>
            <button id="forward" onClick={() => history.forward()}>Forward</button>
            <button id="deep" onClick={() => router.navigate({ to: "/origin", search: { settings: "profile", team: "kept" }, state: {}, replace: true })}>Deep link</button>
          </>
        }
        const rootRoute = createRootRoute({ component: App })
        const routes = ["previous", "origin", "destination"].map(path => createRoute({ getParentRoute: () => rootRoute, path, validateSearch: search => search }))
        const router = createRouter({ history, routeTree: rootRoute.addChildren(routes) })
        const root = createRoot(document.getElementById("root"))
        document.getElementById("unmount").onclick = () => root.unmount()
        router.load().then(() => root.render(<RouterProvider router={router} />))
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  script = bundle.outputFiles[0]?.text ?? ""
})

async function withNavigation(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      '<div id="root"></div><output id="result"></output><button id="track">Track timers</button><button id="stats">Stats</button><button id="deliver-all">Deliver all</button><button id="unmount">Unmount</button>',
    )
    await page.addScriptTag({ content: script })
    await page.locator("#open").waitFor()
    await page.locator("#open").click()
    await run(page)
  } finally {
    await browser.close()
  }
}

test("close espera o histórico e compartilha a Promise sem voltar duas vezes", async () => {
  await withNavigation(async (page) => {
    await page.locator("#close").click()
    expect(await page.locator("#result").textContent()).toBe(
      JSON.stringify({ backs: 1, same: true, settled: false }),
    )
    await page.locator("#release").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(
        JSON.stringify({ backs: 1, same: true, settled: true, at: "/origin" }),
      )
    await page.locator("#forward").click()
    await page.locator("#close").click()
    expect(await page.locator("#result").textContent()).toBe(
      JSON.stringify({ backs: 2, same: true, settled: false }),
    )
    await page.locator("#release").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(
        JSON.stringify({ backs: 2, same: true, settled: true, at: "/origin" }),
      )
  })
})

test("close resolve após 1 s se o histórico não mudar", async () => {
  await withNavigation(async (page) => {
    await page.clock.install()
    await page.clock.pauseAt(new Date())
    await page.locator("#close").click()
    await page.clock.runFor(999)
    expect(await page.locator("#result").textContent()).toBe(
      JSON.stringify({ backs: 1, same: true, settled: false }),
    )
    await page.clock.runFor(1)
    expect(await page.locator("#result").textContent()).toBe(
      JSON.stringify({
        backs: 1,
        same: true,
        settled: true,
        at: "/origin?settings=profile",
      }),
    )
  })
})

test("await close seguido de navegação chega ao destino e Back volta à origem sem settings", async () => {
  await withNavigation(async (page) => {
    await page.locator("#sequence").click()
    expect(await page.locator("#result").textContent()).toBe("")
    await page.locator("#release").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(JSON.stringify({ backs: 1, at: "/destination" }))
    await page.locator("#back").click()
    await page.locator("#close").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(
        JSON.stringify({ backs: 1, same: false, settled: true, at: "/origin" }),
      )
  })
})

test("deep link fecha por replace preservando a query da página", async () => {
  await withNavigation(async (page) => {
    await page.locator("#deep").click()
    await page.locator("#sequence").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(JSON.stringify({ backs: 0, at: "/destination" }))
    await page.locator("#back").click()
    await page.locator("#close").click()
    await expect
      .poll(() => page.locator("#result").textContent())
      .toBe(
        JSON.stringify({
          backs: 0,
          same: false,
          settled: true,
          at: "/origin?team=kept",
        }),
      )
  })
})

test.each(["push", "replace"] as const)(
  "close ignora %s intermediário e espera a entrega do Back",
  async (action) => {
    await withNavigation(async (page) => {
      await page.clock.install()
      await page.clock.pauseAt(new Date())
      await page.locator(`#interleave-${action}`).click()
      expect(await page.locator("#result").textContent()).toBe(
        JSON.stringify({ backs: 1, settled: false, at: "/destination" }),
      )
      await page.locator("#release").click()
      await expect
        .poll(() => page.locator("#result").textContent())
        .toBe(
          JSON.stringify({
            backs: 1,
            settled: true,
            at: action === "push" ? "/origin?settings=profile" : "/origin",
          }),
        )
    })
  },
)

async function lifecycleStats(page: Page) {
  await page.locator("#stats").click()
  return JSON.parse((await page.locator("#result").textContent()) ?? "null")
}

async function trackLifecycle(page: Page) {
  await page.clock.install()
  await page.clock.pauseAt(new Date())
  // Install after the clock, as in the reviewer's lifecycle probe.
  await page.locator("#track").click()
}

test("timeout resolve a espera sem permitir outro Back na mesma entrada", async () => {
  await withNavigation(async (page) => {
    await trackLifecycle(page)
    await page.locator("#life-close").click()
    await page.clock.runFor(1001)
    expect(await lifecycleStats(page)).toMatchObject({
      backs: 1,
      firstSettled: true,
      at: "/origin?settings=profile",
      timers: 0,
    })
    await page.locator("#life-repeat").click()
    expect(await lifecycleStats(page)).toMatchObject({
      backs: 1,
      firstSettled: true,
      secondSettled: true,
      same: true,
      timers: 0,
    })
    await page.locator("#deliver-all").click()
    expect(await lifecycleStats(page)).toMatchObject({
      backs: 1,
      at: "/origin",
    })
    await page.locator("#forward").click()
    await page.locator("#life-close").click()
    expect(await lifecycleStats(page)).toMatchObject({ backs: 2, timers: 1 })
  })
})

test("REPLACE conserva a guarda e unmount encerra todas as esperas e recursos", async () => {
  await withNavigation(async (page) => {
    await trackLifecycle(page)
    await page.locator("#life-close").click()
    await page.locator("#life-replace").click()
    const before = await lifecycleStats(page)
    await page.locator("#unmount").click()
    expect(await lifecycleStats(page)).toEqual({
      backs: 1,
      firstSettled: true,
      secondSettled: true,
      same: true,
      subscribers: 0,
      timers: 0,
      at: "/origin?settings=preferences",
    })
    expect(before).toEqual({
      backs: 1,
      firstSettled: false,
      secondSettled: false,
      same: true,
      subscribers: 2,
      timers: 1,
      at: "/origin?settings=preferences",
    })
  })
})

test("PUSH libera a guarda e unmount resolve também a espera anterior", async () => {
  await withNavigation(async (page) => {
    await trackLifecycle(page)
    await page.locator("#life-close").click()
    await page.locator("#life-push").click()
    const before = await lifecycleStats(page)
    await page.locator("#unmount").click()
    expect(await lifecycleStats(page)).toEqual({
      backs: 2,
      firstSettled: true,
      secondSettled: true,
      same: false,
      subscribers: 0,
      timers: 0,
      at: "/destination?settings=profile",
    })
    expect(before).toMatchObject({
      backs: 2,
      firstSettled: false,
      secondSettled: false,
      same: false,
      subscribers: 2,
      timers: 2,
    })
  })
})
