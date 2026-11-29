/**
 * The section state of the shared Anexos surface, at the consumer level:
 * the size formatted with the active locale, and an inert state before
 * `activate()` (all IO starts from the hook's effect, never during render
 * or on the server).
 */
import { build } from "esbuild"
import { chromium } from "playwright"
import { describe, expect, test } from "vitest"
import { createAttachmentPanelState } from "@/lib/attachment-panel-state"
import type { AttachmentPanelTarget } from "@/lib/attachment-panel-upload"
import { createTranslate } from "@/lib/i18n/dictionary"
import type { Locale } from "@/lib/i18n/locales"

/** The i18n value the section receives (the provider's own shape). */
function i18nFor(locale: Locale) {
  const t = createTranslate(() => locale)
  return {
    formatDateTime: (
      value: Date | number,
      options?: Intl.DateTimeFormatOptions,
    ) =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
        ...options,
      }).format(value),
    formatNumber: (value: number, options?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat(locale, options).format(value),
    locale,
    t,
  }
}

function targetA(): AttachmentPanelTarget {
  return { id: "iss-a", type: "issue", workspaceId: "ws-1" }
}

describe("section state", () => {
  test("sizes are formatted with the active locale", () => {
    const ptBR = createAttachmentPanelState(() => targetA(), i18nFor("pt-BR"))
    expect(ptBR.formatSize(50_000)).toBe("48,8 KB")
    expect(ptBR.formatSize(500)).toBe("500 B")
    expect(ptBR.formatSize(5_500_000)).toBe("5,2 MB")
    expect(ptBR.formatSize(3_500_000_000)).toBe("3,3 GB")
    const en = createAttachmentPanelState(() => targetA(), i18nFor("en"))
    expect(en.formatSize(50_000)).toBe("48.8 KB")
    expect(en.formatSize(500)).toBe("500 B")
    expect(en.formatSize(5_500_000)).toBe("5.2 MB")
    expect(en.formatSize(3_500_000_000)).toBe("3.3 GB")
  })

  test("deactivating a section that never started touches no IO and is idempotent", () => {
    const state = createAttachmentPanelState(() => targetA(), i18nFor("pt-BR"))
    // The state really works before the teardown (not a vacuous pass).
    expect(state.formatSize(50_000)).toBe("48,8 KB")
    state.deactivate()
    state.deactivate()
    expect(state.rows()).toHaveLength(0)
    expect(state.uploading()).toBe(false)
    expect(state.downloading().id).toBeNull()
  })

  test("the list stays inert before any hydration", () => {
    // No IO may have started before `activate()` (the hook's effect).
    const state = createAttachmentPanelState(() => targetA(), i18nFor("pt-BR"))
    expect(state.loadingList()).toBe(false)
    expect(state.rows()).toHaveLength(0)
    expect(state.canUpload()).toBeNull()
  })
})

/**
 * Hook-level regression (review F1): when the same component moves from
 * target A to B, the first commit for B must not carry A's data. Needs a real
 * DOM and React runtime, so it bundles a probe and runs it in headless
 * Chromium; the commit is captured in a layout effect, before the effect that
 * re-targets the state.
 */
describe("useAttachmentPanelState re-targeting", () => {
  test("the first commit of a new target renders no data of the previous one", {
    timeout: 60_000,
  }, async () => {
    const bundle = await build({
      bundle: true,
      define: { "process.env.NODE_ENV": '"development"' },
      format: "iife",
      platform: "browser",
      stdin: {
        contents: `
            import { createElement, useLayoutEffect } from "react"
            import { createRoot } from "react-dom/client"
            import { flushSync } from "react-dom"
            import { useAttachmentPanelState } from "@/lib/attachment-panel-state"
            const w = window
            w.commits = []
            window.fetch = async () =>
              new Response(
                JSON.stringify({ items: [], canUpload: true, nextCursor: null }),
                { headers: { "content-type": "application/json" } },
              )
            const i18n = { locale: "en", t: (k) => k, formatDateTime: () => "", formatNumber: String }
            function Panel({ id }) {
              const state = useAttachmentPanelState({ id, type: "issue", workspaceId: "ws" }, i18n)
              useLayoutEffect(() => {
                w.commits.push({ id, canUpload: state.canUpload, loading: state.loadingList })
                w.current = state
              })
              return null
            }
            const root = createRoot(document.getElementById("root"))
            w.renderPanel = (id) => flushSync(() => root.render(createElement(Panel, { id })))
          `,
        loader: "js",
        resolveDir: process.cwd(),
      },
      tsconfig: "tsconfig.json",
      write: false,
    })
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      await page.setContent('<div id="root"></div>')
      await page.addScriptTag({ content: bundle.outputFiles[0]?.text ?? "" })
      await page.evaluate(() =>
        (window as never as { renderPanel(id: string): void }).renderPanel("A"),
      )
      await page.waitForFunction(
        () =>
          (window as never as { current: { canUpload: boolean | null } })
            .current.canUpload === true,
      )
      await page.evaluate(() => {
        ;(window as never as { commits: unknown[] }).commits = []
        ;(window as never as { renderPanel(id: string): void }).renderPanel("B")
      })
      const commits = await page.evaluate(
        () =>
          (
            window as never as {
              commits: {
                id: string
                canUpload: boolean | null
                loading: boolean
              }[]
            }
          ).commits,
      )
      const first = commits.find((commit) => commit.id === "B")
      // Control: A's capability was known, so a leak would show `true`.
      expect(first).toEqual({ canUpload: null, id: "B", loading: false })
      await page.waitForFunction(
        () =>
          (window as never as { current: { canUpload: boolean | null } })
            .current.canUpload === true,
      )
    } finally {
      await browser.close()
    }
  })
})
