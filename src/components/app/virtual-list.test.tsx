import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { beforeAll, describe, expect, test } from "vitest"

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
        import { VirtualList } from "@/components/app/virtual-list"
        const initial = Array.from({ length: 130 }, (_, id) => ({ id: String(id) }))
        function App() {
          const [items, setItems] = React.useState(initial)
          const [scroller, setScroller] = React.useState(null)
          return <>
            <button id="outside">Outside</button>
            <button id="reverse" onClick={() => setItems(rows => [...rows].reverse())}>Reverse</button>
            <button id="remove" onClick={() => {
              const id = document.activeElement?.getAttribute("data-key")
              setItems(rows => rows.filter(row => row.id !== id))
            }}>Remove focused</button>
            <button id="short" onClick={() => setItems(initial.slice(0, 50))}>Short</button>
            <button id="long" onClick={() => setItems(initial)}>Long</button>
            <div id="scroll" style={{ height: 200, overflow: "auto" }} ref={setScroller}>
              <VirtualList items={items} keyOf={row => row.id} estimateSize={40}
                scrollElement={scroller} renderItem={row =>
                  <button data-key={row.id} style={{ height: 40, display: "block", width: "100%", boxSizing: "border-box" }}>{row.id}</button>
                } />
            </div>
          </>
        }
        createRoot(document.getElementById("root")).render(<App />)
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  script = bundle.outputFiles[0]?.text ?? ""
})

async function withList(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<html><body><div id="root"></div></body></html>')
    await page.addScriptTag({ content: script })
    await expect
      .poll(() => page.locator("[data-index]").count())
      .toBeGreaterThan(0)
    await run(page)
  } finally {
    await browser.close()
  }
}

async function scrollTo(page: Page, top: number) {
  await page.locator("#scroll").evaluate((element, offset) => {
    element.scrollTop = offset
  }, top)
  await expect
    .poll(async () => {
      const indices = await page
        .locator("[data-index]")
        .evaluateAll((nodes) =>
          nodes.map((node) => Number(node.getAttribute("data-index"))),
        )
      return top === 0
        ? indices.includes(1)
        : indices.some((index) => index > 90)
    })
    .toBe(true)
}

async function expectGeometry(page: Page, count = 130) {
  expect(
    await page.locator("#scroll").evaluate((element) => element.scrollHeight),
  ).toBe(count * 40)
  const positions = await page.locator("[data-index]").evaluateAll((nodes) =>
    nodes.map((node) => {
      const parent = node.parentElement
      if (!parent) throw new Error("Missing row parent")
      return {
        index: Number(node.getAttribute("data-index")),
        top:
          node.getBoundingClientRect().top -
          parent.getBoundingClientRect().top +
          parent.scrollTop,
        height: node.getBoundingClientRect().height,
      }
    }),
  )
  for (const position of positions) {
    expect(position.height).toBe(40)
    expect(position.top).toBeCloseTo(position.index * 40, 1)
  }
}

describe("VirtualList focus retention in Chromium", () => {
  test("retains either end at its real position, then releases it when focus leaves", async () => {
    await withList(async (page) => {
      const first = page.locator('[data-key="0"]')
      await first.focus()
      await scrollTo(page, 4800)
      expect(
        await first.evaluate((node) => node === document.activeElement),
      ).toBe(true)
      await expectGeometry(page)
      await scrollTo(page, 0)
      expect(
        await first.evaluate((node) => node === document.activeElement),
      ).toBe(true)
      await scrollTo(page, 4800)
      const last = page.locator('[data-key="129"]')
      await last.focus()
      await scrollTo(page, 0)
      expect(
        await last.evaluate((node) => node === document.activeElement),
      ).toBe(true)
      await expectGeometry(page)
      expect(await first.count()).toBe(1)
      await page.locator("#outside").focus()
      await expect.poll(() => last.count()).toBe(0)
      await expectGeometry(page)
    })
  })

  test("follows the focused key through reorder and releases a removed row", async () => {
    await withList(async (page) => {
      const first = page.locator('[data-key="0"]')
      await first.focus()
      await page.locator("#reverse").dispatchEvent("click")
      await expect.poll(() => first.getAttribute("data-index")).toBe("129")
      expect(
        await first.evaluate((node) => node === document.activeElement),
      ).toBe(true)
      await expectGeometry(page)
      await page.locator("#remove").dispatchEvent("click")
      await expect.poll(() => first.count()).toBe(0)
      expect(
        await page.evaluate(() => document.activeElement === document.body),
      ).toBe(true)
      await expectGeometry(page, 129)
      await scrollTo(page, 4800)
      await expectGeometry(page, 129)
    })
  })

  test("keeps short-list nodes and focus while crossing the 50-row threshold", async () => {
    await withList(async (page) => {
      const first = page.locator('[data-key="0"]')
      await first.focus()
      const original = await first.elementHandle()
      if (!original) throw new Error("Missing first row")
      await page.locator("#short").dispatchEvent("click")
      await expect.poll(() => page.locator("[data-key]").count()).toBe(50)
      expect(await page.locator('[data-slot="virtual-spacer"]').count()).toBe(2)
      expect(
        await original.evaluate(
          (node) => node === document.activeElement && node.isConnected,
        ),
      ).toBe(true)
      await expectGeometry(page, 50)
      await page.locator("#long").dispatchEvent("click")
      await scrollTo(page, 4800)
      expect(
        await original.evaluate(
          (node) => node === document.activeElement && node.isConnected,
        ),
      ).toBe(true)
      await expectGeometry(page)
    })
  })
})
