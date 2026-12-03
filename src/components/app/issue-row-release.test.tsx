// CIN-141: the release-readiness cluster of the issue row. The SSR half
// proves the state contract (`release-pr`/`data-state`), the absence of raw
// projection fields and both locales. The browser half (esbuild + Chromium,
// the pattern of `issue-github-pr-panel.test.tsx`) proves the behavior the
// markup cannot: the decision popover opens every destination, the condensed
// 390px read opens the full CI state and the PR link, keyboard and focus
// survive, a replaced prop replaces the data, and the row issues no fetch.
// The router is a shim (both halves) that renders an <a> with the route and
// params it received, so the Inbox route grammar is asserted as passed.

import { build, type Plugin } from "esbuild"
import { chromium, type Page } from "playwright"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, expect, test, vi } from "vitest"
import { IssueRow } from "@/components/app/issue-row"
import type {
  IssueReleaseDecision,
  IssueReleaseSummaryData,
} from "@/components/app/issue-row-release"
import { I18nProvider } from "@/lib/i18n/context"
import type { GithubPrLinkView } from "@/server/commands/github-pr"

vi.mock("@tanstack/react-router", async () => {
  const { createElement: h } = await import("react")
  return {
    Link: (props: {
      children?: import("react").ReactNode
      className?: string
      params?: Record<string, string>
      to?: string
    }) =>
      h(
        "a",
        {
          className: props.className,
          "data-params": props.params
            ? JSON.stringify(props.params)
            : undefined,
          "data-route": props.to,
          href: "#",
        },
        props.children,
      ),
  }
})

const NOW = new Date("2026-12-03T00:00:00Z")

/** An available projection with the fields the row must never render. */
function linkFixture(
  overrides: Partial<GithubPrLinkView> & { quality?: string } = {},
): GithubPrLinkView {
  return {
    availability: "available",
    canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
    checkState: "succeeded",
    headSha: "abc1234deaffbbcc",
    id: "link-1",
    lastReadAt: NOW,
    nextReadAt: NOW,
    prNumber: 42,
    prState: "open",
    quality: "fresh",
    ...overrides,
  } as unknown as GithubPrLinkView
}

const issue = {
  assigneeName: null,
  id: "iss-1",
  key: "CIN-141",
  priority: "medium",
  status: "in_progress",
  title: "Publicar a versão 1.7.0",
} as const

const draft: IssueReleaseDecision = {
  id: "d-1",
  kind: "agent_draft",
  targetId: "run-7",
}
const update: IssueReleaseDecision = {
  id: "d-2",
  kind: "project_update",
  targetId: "proj-3",
}

function renderRow(
  locale: "en" | "pt-BR",
  release: IssueReleaseSummaryData,
): string {
  return renderToStaticMarkup(
    <I18nProvider locale={locale}>
      <IssueRow issue={issue} release={release} />
    </I18nProvider>,
  )
}

// ─────────────────────────────────────────────────────────────────────
// SSR: the state contract and the leak rule.
// ─────────────────────────────────────────────────────────────────────

test("os cinco estados aparecem em release-pr com data-state, e a URL só existe nos vínculos autorizados", () => {
  // Mutation captured: collapsing the state mapping, letting `none` or
  // `unavailable` open a URL, or dropping `awaiting` navigation breaks one
  // of these five renders.
  const none = renderRow("pt-BR", { decisions: [], github: null })
  expect(none).toContain('data-state="none"')
  expect(none).toContain("Sem PR")
  expect(none).not.toContain("github.com")

  const awaiting = renderRow("pt-BR", {
    decisions: [],
    github: linkFixture({ quality: "awaiting" }),
  })
  expect(awaiting).toContain('data-state="awaiting"')
  // Parity with the card: an awaiting link is authorized and opens the PR.
  expect(awaiting).toContain('href="https://github.com/zommehq/cinzel/pull/42"')
  expect(awaiting).toContain("Aguardando a primeira leitura")

  const fresh = renderRow("pt-BR", {
    decisions: [],
    github: linkFixture({ quality: "fresh" }),
  })
  expect(fresh).toContain('data-state="fresh"')
  expect(fresh).toContain('target="_blank"')
  expect(fresh).toContain("Verificações aprovadas")

  const stale = renderRow("pt-BR", {
    decisions: [],
    github: linkFixture({ checkState: "failed", quality: "stale" }),
  })
  expect(stale).toContain('data-state="stale"')
  expect(stale).toContain("Verificações com falha")
  expect(stale).toContain("Leitura desatualizada")

  const unavailable = renderRow("pt-BR", {
    decisions: [],
    github: { availability: "unavailable", linkId: "lk-7" },
  })
  expect(unavailable).toContain('data-state="unavailable"')
  expect(unavailable).toContain("Vínculo indisponível")
  expect(unavailable).not.toContain("github.com")
  // `linkId` is presentation-invisible: the row cannot use it anyway.
  expect(unavailable).not.toContain("lk-7")
})

test("linkId, SHA e timestamp não vazam; a regra de qualidade sem campo é a do painel", () => {
  // Invariant (negative): the fixture carries headSha/id/linkId/lastReadAt
  // and none may reach the markup; (control) the same fixture renders the
  // PR number. Without the server `quality`, the absence of `lastReadAt`
  // waits and its presence reads fresh — never a timestamp estimate.
  const markup = renderRow("pt-BR", {
    decisions: [],
    github: linkFixture(),
  })
  expect(markup).toContain("#42")
  expect(markup).not.toContain("abc1234deaffbbcc")
  expect(markup).not.toContain("link-1")
  expect(markup).not.toContain("2026-12-03T00")

  const { quality: _q, ...noQuality } = linkFixture()
  const freshFallback = renderRow("pt-BR", {
    decisions: [],
    github: noQuality as GithubPrLinkView,
  })
  expect(freshFallback).toContain('data-state="fresh"')
  const { lastReadAt: _r, quality: _q2, ...awaitingFallback } = linkFixture()
  expect(
    renderRow("pt-BR", {
      decisions: [],
      github: {
        ...(awaitingFallback as GithubPrLinkView),
        lastReadAt: null,
      },
    }),
  ).toContain('data-state="awaiting"')
})

test("estados de CI distintos, inclusive unknown e none, sem afirmar sucesso", () => {
  // Coverage by case: all six `githubCiStates` render the panel's own label.
  const ciLabels: Record<string, string> = {
    failed: "Verificações com falha",
    neutral: "Verificações neutras",
    none: "Sem verificações",
    pending: "Verificações pendentes",
    succeeded: "Verificações aprovadas",
    unknown: "Estado das verificações desconhecido",
  }
  for (const [state, label] of Object.entries(ciLabels)) {
    const markup = renderRow("pt-BR", {
      decisions: [],
      github: linkFixture({
        checkState: state as GithubPrLinkView["checkState"],
      }),
    })
    expect(markup).toContain(label)
    if (state !== "succeeded")
      expect(markup).not.toContain(">Verificações aprovadas")
  }
})

test("decisões: um gatilho com contagem, um link por destino na rota do Inbox; zero não pede controle", () => {
  // The mocked Link records `to`/params as attributes: the routes are the
  // pending-decision-row's, verbatim.
  const two = renderRow("pt-BR", {
    decisions: [draft, update],
    github: null,
  })
  expect(two).toContain('aria-label="2 decisões para abrir"')
  // Closed on the server: the list (and its routes, proven by the browser
  // half through the Link shim) is not in the SSR markup.
  expect(two).not.toContain('data-testid="release-pr-detail"')
  expect(two).not.toContain("Rascunho da IA para revisar")

  const zero = renderRow("pt-BR", { decisions: [], github: null })
  expect(zero).not.toContain('data-testid="release-decisions"')
  // The main issue link survives the cluster.
  expect(zero).toContain('data-route="/issues/$issueId"')
})

test("en: os rótulos novos e reaproveitados saem traduzidos", () => {
  const markup = renderRow("en", {
    decisions: [draft],
    github: { availability: "unavailable", linkId: "lk-7" },
  })
  expect(markup).toContain("Link unavailable")
  expect(markup).toContain('aria-label="1 decisions to open"')
  const none = renderRow("en", { decisions: [], github: null })
  expect(none).toContain("No PR")
})

// ─────────────────────────────────────────────────────────────────────
// Behavior in a real browser (esbuild IIFE + Chromium). `@tanstack/react-router`
// and `~icons/*` are in-bundle shims: the Link shim renders the route and
// params it was handed (navigation recorded), the icon stub is a 16px svg.
// The page ships a CSS mirror of the utilities that take part in the
// visibility proof, with the md rules after `.hidden` as Tailwind orders them.
// ─────────────────────────────────────────────────────────────────────

interface MountOptions {
  decisions?: IssueReleaseDecision[]
  github?: Record<string, unknown> | null
  locale?: "en" | "pt-BR"
  release?: boolean
}

declare global {
  interface Window {
    __fetches: number
    __linkFixture: (
      overrides?: Record<string, unknown>,
    ) => Record<string, unknown>
    __mountRow: (options: MountOptions) => void
    __nav: Array<{ href: string; to: string }>
  }
}

let rowScript = ""

beforeAll(async () => {
  const routerShim: Plugin = {
    name: "router-shim",
    setup(b) {
      b.onResolve({ filter: /^@tanstack\/react-router$/ }, () => ({
        namespace: "shim",
        path: "router",
      }))
      b.onResolve({ filter: /^~icons\// }, (args) => ({
        namespace: "shim",
        path: args.path,
      }))
      b.onLoad({ filter: /.*/, namespace: "shim" }, (args) =>
        args.path === "router"
          ? {
              contents: `
                import * as React from "react"
                export function Link(props) {
                  const href = String(props.to).replace(/\\$\\w+/g, function (seg) {
                    return encodeURIComponent(String((props.params || {})[seg.slice(1)] ?? ""))
                  })
                  return React.createElement("a", {
                    className: props.className,
                    href,
                    "data-route": props.to,
                    onClick: function (event) {
                      event.preventDefault()
                      window.__nav.push({ href, to: props.to })
                    },
                  }, props.children)
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            }
          : {
              contents: `
                import * as React from "react"
                export default function Icon(props) {
                  return React.createElement("svg", Object.assign({ width: 16, height: 16 }, props))
                }
              `,
              loader: "js",
              resolveDir: process.cwd(),
            },
      )
    },
  }
  const bundle = await build({
    absWorkingDir: process.cwd(),
    bundle: true,
    format: "iife",
    platform: "browser",
    plugins: [routerShim],
    stdin: {
      contents: `
        import * as React from "react"
        import { createRoot } from "react-dom/client"
        import { TooltipProvider } from "@/components/ui/tooltip"
        import { I18nProvider } from "@/lib/i18n/context"
        import { IssueRow } from "@/components/app/issue-row"

        window.__nav = []
        window.__fetches = 0
        window.fetch = function () {
          window.__fetches += 1
          return Promise.resolve(new Response(""))
        }

        window.__linkFixture = function (overrides) {
          const read = new Date("2026-12-03T00:00:00Z")
          return Object.assign(
            {
              availability: "available",
              canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
              checkState: "succeeded",
              headSha: "abc1234deaffbbcc",
              id: "link-1",
              lastReadAt: read,
              nextReadAt: read,
              prNumber: 42,
              prState: "open",
              quality: "fresh",
            },
            overrides,
          )
        }

        let root = null
        window.__mountRow = function (options) {
          if (!root) root = createRoot(document.getElementById("root"))
          const issue = {
            assigneeName: null,
            id: "iss-1",
            key: "CIN-141",
            priority: "medium",
            status: "in_progress",
            title: "Publicar a versão 1.7.0",
          }
          const release =
            options.release === false
              ? undefined
              : {
                  github: options.github === undefined ? null : options.github,
                  decisions: options.decisions ?? [],
                }
          root.render(
            React.createElement(
              I18nProvider,
              { locale: options.locale ?? "pt-BR" },
              React.createElement(
                TooltipProvider,
                null,
                React.createElement(IssueRow, { issue, release }),
              ),
            ),
          )
        }
      `,
      loader: "tsx",
      resolveDir: process.cwd(),
    },
    tsconfig: "tsconfig.json",
    write: false,
  })
  rowScript = bundle.outputFiles[0]?.text ?? ""
})

/** The visibility-relevant utilities, in the order Tailwind emits them. */
const harnessCss = `
  * { box-sizing: border-box; }
  body { margin: 0; }
  .contents { display: contents; }
  .flex { display: flex; }
  .inline-flex { display: inline-flex; }
  .items-center { align-items: center; }
  .gap-1 { gap: 4px; }
  .gap-1\\.5 { gap: 6px; }
  .h-7 { height: 28px; }
  .min-w-0 { min-width: 0px; }
  .size-4 { width: 16px; height: 16px; }
  .size-7 { width: 28px; height: 28px; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
  .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .text-xs\\/relaxed { font-size: 12px; line-height: 1.625; }
  .hidden { display: none; }
  @media (min-width: 768px) {
    .md\\:hidden { display: none; }
    .md\\:inline { display: inline; }
    .md\\:inline-flex { display: inline-flex; }
  }
`

async function withRow(
  options: MountOptions & { viewport?: { height: number; width: number } },
  run: (page: Page) => Promise<void>,
) {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.route("http://row.test/**", (route) =>
      route.fulfill({
        body: '<html><body><div id="root"></div></body></html>',
        contentType: "text/html",
        status: 200,
      }),
    )
    await page.goto("http://row.test/")
    if (options.viewport !== undefined) {
      await page.setViewportSize(options.viewport)
    }
    await page.addStyleTag({ content: harnessCss })
    await page.addScriptTag({ content: rowScript })
    await page.evaluate((opts) => window.__mountRow(opts), options)
    await run(page)
    if (errors.length > 0) throw new Error(errors.join(" | "))
  } finally {
    await browser.close()
  }
}

test("desktop: o resumo é âncora do PR e o gatilho abre cada destino pela rota do Inbox", async () => {
  await withRow(
    {
      decisions: [draft, update],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "failed",
        headSha: "abc1234deaffbbcc",
        id: "link-1",
        lastReadAt: "2026-12-03T00:00:00Z",
        nextReadAt: "2026-12-03T00:00:00Z",
        prNumber: 42,
        prState: "open",
        quality: "fresh",
      },
      viewport: { height: 800, width: 1280 },
    },
    async (page) => {
      // The cluster renders inline: the anchor shows number and CI state
      // (its accessible name comes from the content, the title is the
      // GitHub hint).
      const anchor = page.getByRole("link", { name: /#42/ })
      await anchor.waitFor({ state: "visible" })
      expect(await anchor.textContent()).toContain("Verificações com falha")
      await page
        .getByRole("button", { name: "2 decisões para abrir" })
        .waitFor({ state: "visible" })
      // Open the decisions group: one link per destination, routes verbatim.
      await page.getByTestId("release-decisions").click()
      const list = page.getByTestId("release-decisions-list")
      await list.waitFor({ state: "visible" })
      const runLink = list.getByRole("link", {
        name: "Rascunho da IA para revisar",
      })
      const projectLink = list.getByRole("link", {
        name: "Update do projeto atrasado",
      })
      expect(await runLink.getAttribute("href")).toBe("/assistant/runs/run-7")
      expect(await projectLink.getAttribute("href")).toBe("/projects/proj-3")
      // Choosing a destination travels there (the shim records route and
      // params, in the order clicked — a single entry, one navigation).
      await runLink.click()
      await expect
        .poll(async () => page.evaluate(() => window.__nav.length))
        .toBe(1)
      expect(await page.evaluate(() => window.__nav)).toEqual([
        { href: "/assistant/runs/run-7", to: "/assistant/runs/$runId" },
      ])
      // No duplicated PR link: one visible anchor to GitHub with the popover
      // open (the decision links point at app routes, the narrow variant is
      // display-none below `md` and the detail anchor is not mounted).
      expect(await page.locator('a[href*="github.com"]:visible').count()).toBe(
        1,
      )
      // The row makes no requests of its own.
      expect(await page.evaluate(() => window.__fetches)).toBe(0)
    },
  )
})

test("390px: o resumo condensado abre a leitura completa e o link do PR; foco por teclado volta ao gatilho", async () => {
  await withRow(
    {
      decisions: [draft],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "failed",
        headSha: "abc1234deaffbbcc",
        id: "link-1",
        lastReadAt: "2026-12-03T00:00:00Z",
        nextReadAt: "2026-12-03T00:00:00Z",
        prNumber: 42,
        prState: "open",
        quality: "stale",
      },
      viewport: { height: 800, width: 390 },
    },
    async (page) => {
      // The desktop anchor is hidden (one exists, not visible); the title
      // keeps a layout box.
      const blank = page.locator('a[target="_blank"]')
      expect(await blank.count()).toBe(1)
      expect(await blank.first().isVisible()).toBe(false)
      await page
        .locator('a[data-route="/issues/$issueId"]')
        .waitFor({ state: "visible" })
      const trigger = page.getByRole("button", {
        name: "Detalhes do pull request #42",
      })
      await trigger.waitFor({ state: "visible" })
      const box = await trigger.boundingBox()
      expect(box).not.toBeNull()
      expect(box?.height).toBeGreaterThanOrEqual(28)
      expect(box?.width).toBeGreaterThanOrEqual(28)
      // Keyboard: Enter opens, Escape returns focus to the trigger.
      await trigger.focus()
      await page.keyboard.press("Enter")
      const detail = page.getByTestId("release-pr-detail")
      await detail.waitFor({ state: "visible" })
      const detailText = (await detail.textContent()) ?? ""
      expect(detailText).toContain("Verificações com falha")
      expect(detailText).toContain("Leitura desatualizada")
      expect(detailText).toContain("Aberto")
      expect(
        await detail
          .getByRole("link", { name: "Abrir pull request no GitHub" })
          .getAttribute("href"),
      ).toBe("https://github.com/zommehq/cinzel/pull/42")
      await page.keyboard.press("Escape")
      await expect
        .poll(async () => page.getByTestId("release-pr-detail").count())
        .toBe(0)
      expect(
        await page.evaluate(() =>
          document.activeElement?.getAttribute("aria-label"),
        ),
      ).toBe("Detalhes do pull request #42")
      // No horizontal overflow past the viewport at phone width.
      expect(
        await page.evaluate(
          () =>
            document.documentElement.getBoundingClientRect().right <=
            window.innerWidth,
        ),
      ).toBe(true)
    },
  )
})

test("a nova prop substitui a antiga; sem ações o popover se retira e o foco segue utilizável", async () => {
  await withRow(
    {
      decisions: [draft, update],
      github: {
        availability: "available",
        canonicalUrl: "https://github.com/zommehq/cinzel/pull/42",
        checkState: "succeeded",
        headSha: "abc1234deaffbbcc",
        id: "link-1",
        lastReadAt: "2026-12-03T00:00:00Z",
        nextReadAt: "2026-12-03T00:00:00Z",
        prNumber: 42,
        prState: "open",
        quality: "fresh",
      },
      viewport: { height: 800, width: 1280 },
    },
    async (page) => {
      // A swap while the popover is open replaces the data in place.
      await page.getByTestId("release-decisions").click()
      await page
        .getByRole("link", { name: "Update do projeto atrasado" })
        .waitFor({ state: "visible" })
      await page.evaluate(
        (decisions) => {
          window.__mountRow({
            decisions,
            github: window.__linkFixture({
              checkState: "pending",
              quality: "stale",
            }),
          })
        },
        [update],
      )
      expect(
        await page
          .getByRole("link", { name: "Rascunho da IA para revisar" })
          .count(),
      ).toBe(0)
      expect(
        await page
          .getByRole("link", { name: "Update do projeto atrasado" })
          .count(),
      ).toBe(1)
      expect(
        await page.getByTestId("release-pr").first().getAttribute("data-state"),
      ).toBe("stale")

      // The actions stop existing: the control and the open popover retire,
      // focus is not stranded on a removed node and keyboard keeps working.
      await page.evaluate(() =>
        window.__mountRow({ decisions: [], github: null }),
      )
      expect(await page.getByTestId("release-decisions").count()).toBe(0)
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="release-decisions-list"]') ===
          null,
      )
      const stranded = await page.evaluate(
        () =>
          document.activeElement === null ||
          !document.body.contains(document.activeElement),
      )
      expect(stranded).toBe(false)
      await page.keyboard.press("Tab")
      expect(
        await page.evaluate(
          () =>
            document.activeElement !== null &&
            document.activeElement !== document.body,
        ),
      ).toBe(true)
    },
  )
})
