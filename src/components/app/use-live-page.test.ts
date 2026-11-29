import { build } from "esbuild"
import { chromium, type Page } from "playwright"
import { expect, test, vi } from "vitest"

vi.mock("@/server/fns", () => ({ pollLiveFn: vi.fn() }))

import { createLiveTextState } from "./use-live-page"

test.each(["título", "nome"])(
  "%s focado sem edição aplica remoto no blur sem save",
  () => {
    const field = createLiveTextState("original")
    expect(field.receive("remoto", true)).toBeUndefined()
    expect(field.blur()).toEqual({ value: "remoto" })
    expect(field.receive("mais novo", false)).toBe("mais novo")
  },
)
test.each(["título", "nome"])(
  "%s editado preserva intenção local e Escape aceita remoto",
  () => {
    const field = createLiveTextState("original")
    field.edit("edição local")
    expect(field.receive("remoto", true)).toBeUndefined()
    expect(field.blur()).toEqual({
      value: "edição local",
      save: "edição local",
    })
    expect(field.receive("edição local", false)).toBeUndefined()
    field.edit("cancelado")
    field.reset("remoto final")
    expect(field.blur()).toEqual({ value: "remoto final" })
  },
)

interface HookWindow {
  renderPanel(id: string, cursor: string): void
  unmount(): void
  requests: Array<{
    input: { scope: { id: string }; cursor: string }
    finish(result: unknown): void
  }>
  inflight: number
  maxInflight: number
  current: { presence: Array<{ id: string }>; liveVersion: number }
}
async function hookPage() {
  const bundle = await build({
    bundle: true,
    define: { "process.env.NODE_ENV": '"development"' },
    format: "iife",
    platform: "browser",
    write: false,
    tsconfig: "tsconfig.json",
    plugins: [
      {
        name: "live-test-stubs",
        setup(b) {
          b.onResolve(
            { filter: /^(@tanstack\/react-router|@\/server\/fns)$/ },
            (args) => ({ path: args.path, namespace: "live-test-stubs" }),
          )
          b.onLoad({ filter: /.*/, namespace: "live-test-stubs" }, (args) => ({
            contents: args.path.includes("react-router")
              ? "export function useRouter(){return window.router}"
              : 'export const pollLiveFn=()=>{throw new Error("unexpected default poll")}',
            loader: "js",
          }))
        },
      },
    ],
    stdin: {
      resolveDir: process.cwd(),
      loader: "js",
      contents: `
 import {createElement,useLayoutEffect} from "react"
 import {createRoot} from "react-dom/client"
 import {flushSync} from "react-dom"
 import {useLivePage} from "@/components/app/use-live-page"
 const w=window
 w.requests=[];w.inflight=0;w.maxInflight=0
 w.router={invalidate:async()=>{}}
 const poll=input=>new Promise(resolve=>{w.inflight++;w.maxInflight=Math.max(w.maxInflight,w.inflight);w.requests.push({input,finish:result=>{w.inflight--;resolve(result)}})})
 function Panel({id,cursor}){const state=useLivePage({scope:{type:"issue",id},initialCursor:cursor,isRelevant:()=>true,poll});useLayoutEffect(()=>{w.current=state});return null}
 const root=createRoot(document.getElementById("root"))
 w.renderPanel=(id,cursor)=>flushSync(()=>root.render(createElement(Panel,{id,cursor})))
 w.unmount=()=>flushSync(()=>root.unmount())
 `,
    },
  })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    return { browser, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}
async function renderPanel(page: Page, id: string, cursor: string) {
  await page.evaluate(
    ([id, cursor]) => (window as unknown as HookWindow).renderPanel(id, cursor),
    [id, cursor],
  )
  // Flush the passive effect of the mounted React consumer before inspecting transport.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 30)))
}
const emptyResult = {
  cursor: "next",
  events: [],
  presence: [],
  reset: false,
  overflow: false,
}
test.each(["cursor", "scope"])(
  "hook montado serializa transporte entre gerações de %s",
  { timeout: 60_000 },
  async (kind) => {
    const { browser, page } = await hookPage()
    try {
      await renderPanel(page, "A", "0")
      await page.waitForFunction(
        () => (window as unknown as HookWindow).requests.length === 1,
      )
      await renderPanel(page, kind === "cursor" ? "A" : "B", "1")
      if (kind === "scope") await renderPanel(page, "C", "2")
      expect(
        await page.evaluate(
          () => (window as unknown as HookWindow).requests.length,
        ),
      ).toBe(1)
      expect(
        await page.evaluate(
          () => (window as unknown as HookWindow).maxInflight,
        ),
      ).toBe(1)
      await page.evaluate(
        (result) =>
          (window as unknown as HookWindow).requests[0].finish({
            ...result,
            presence: [{ id: "old", name: "Old", image: null }],
          }),
        emptyResult,
      )
      await page.waitForFunction(
        () => (window as unknown as HookWindow).requests.length === 2,
      )
      expect(
        await page.evaluate(
          () => (window as unknown as HookWindow).current.presence,
        ),
      ).toEqual([])
      expect(
        await page.evaluate(
          () => (window as unknown as HookWindow).requests[1].input,
        ),
      ).toMatchObject({
        cursor: kind === "cursor" ? "1" : "2",
        scope: { id: kind === "cursor" ? "A" : "C" },
      })
      await page.evaluate(
        (result) =>
          (window as unknown as HookWindow).requests[1].finish({
            ...result,
            presence: [{ id: "new", name: "New", image: null }],
          }),
        emptyResult,
      )
      await page.waitForFunction(
        () =>
          (window as unknown as HookWindow).current.presence[0]?.id === "new",
      )
      expect(
        await page.evaluate(
          () => (window as unknown as HookWindow).maxInflight,
        ),
      ).toBe(1)
      await page.evaluate(() => (window as unknown as HookWindow).unmount())
    } finally {
      await browser.close()
    }
  },
)
